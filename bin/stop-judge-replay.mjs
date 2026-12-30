#!/usr/bin/env node
// stop-judge-replay.mjs — replays historical stops through the Opus stop judge and the grader.
//   node scripts/stop-judge-replay.mjs --since <date> [--limit N] [--source interactive-ask|idle|oneshot-handoff] [--dry-run]
//     oneshot-handoff: session-written `**Status:** IN PROGRESS|BLOCKED (<date>, <session>) — next: …` lines in plan
//     files named in STOP_JUDGE_PLAN_FILES, judged blind from the entry section + handoff file.
//   node scripts/stop-judge-replay.mjs --gold          re-run every owner-corrected (gold) stop, report n right
//   node scripts/stop-judge-replay.mjs --from-store    re-run graded replay rows, report agreement diff per category
//     --gold/--from-store also take --variant <file> (repeatable; replaces the intro block), --split <seed> [--set tune|holdout]
//     and --limit (default 40 with variants): one result row per variant (baseline first). Offline, records nothing.
// Each stop is rebuilt from the turn-ending log plus its transcript, TRUNCATED AT THE ASK into a copy
// under ~/.claude/state/stop-judge/replay/snap/, so the judge's Read tool never sees the owner's answer. Replay rows
// are recorded `mode:'replay'` and graded like real stops.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn as nodeSpawn } from 'node:child_process';
import { digestTranscript } from '../lib/followup-idle-digest.mjs';
import { runHaikuOneShot, parseHaikuJson } from '../lib/model-call.mjs';
import {
  findOwnerAnswer, findIdleOutcome, gradeIdle, buildGradePrompt, parseGrade,
} from '../lib/stop-judge-grade.mjs';
import {
  screenHardLimit, idleBucket, escalation, buildInteractivePrompt, runOpusJudge, recordSafe, callStore, RECORD_SCRIPT, CONTEXT_SCRIPT,
} from '../lib/stop-judge-core.mjs';
import { guidancePaths, turnLogPath } from '../lib/store.mjs';

const DAY_MS = 86_400_000;
const DEFAULT_LIMIT = 20;
const COMPARE_LIMIT = 40; // per variant: one comparison run is a bounded Opus spend
const SOURCES = new Set(['interactive-ask', 'idle', 'oneshot-handoff']);
const IDLE_CLASSIFIERS = /^(compliant-no-action|prefilter-clear)/;
const IDLE_QUESTION = 'This session stopped without asking. Continue (choice = the next concrete action), close (nothing left), or owner (something needs a human)?';
// Sessions that call the judge themselves or belong to the idle assessor never reach the interactive judge.
const SKIP_PROJECT_RE = /(?!)/;

const textOfContent = (c) => {
  if (typeof c === 'string') return c.trim();
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
};

export function parseArgs(argv) {
  const a = { limit: DEFAULT_LIMIT, source: 'interactive-ask', dryRun: false, gold: false, fromStore: false, since: null, variants: [], split: null, set: null, limitGiven: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--since') a.since = argv[++i];
    else if (k === '--limit') { a.limit = Number(argv[++i]); a.limitGiven = true; }
    else if (k === '--variant') a.variants.push(argv[++i]);
    else if (k === '--split') a.split = argv[++i];
    else if (k === '--set') a.set = argv[++i];
    else if (k === '--source') a.source = argv[++i];
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--gold') a.gold = true;
    else if (k === '--from-store') a.fromStore = true;
    else throw new Error(`unknown argument: ${k}`);
  }
  if (!SOURCES.has(a.source)) throw new Error(`--source must be one of ${[...SOURCES].join(', ')}`);
  if (!Number.isInteger(a.limit) || a.limit < 1) throw new Error('--limit must be a positive integer');
  if (!a.gold && !a.fromStore && !a.since) throw new Error('--since <date> is required (or --gold / --from-store)');
  if (a.set && !a.split) throw new Error('--set needs --split <seed>');
  if (a.set && !['tune', 'holdout'].includes(a.set)) throw new Error('--set must be tune or holdout');
  if (a.variants.some((v) => !v) || (a.variants.length && !a.gold && !a.fromStore)) throw new Error('--variant <file> needs --gold or --from-store');
  if (a.since && !Number.isFinite(Date.parse(a.since))) throw new Error(`bad --since date: ${a.since}`);
  return a;
}

function readRecordsRaw(file) {
  const raw = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim());
  return raw.map((line) => { try { return { line, rec: JSON.parse(line) }; } catch { return { line, rec: null }; } });
}

// Index (into `rows`) of the assistant record carrying `ask`: the last one at or before `beforeTs` (the log's
// timestamp, plus slack), else the last one anywhere.
function askIndex(rows, ask, beforeTs) {
  let any = -1; let before = -1;
  rows.forEach(({ rec }, i) => {
    if (rec?.type !== 'assistant' || !textOfContent(rec.message?.content).includes(ask)) return;
    any = i;
    const t = Date.parse(rec.timestamp);
    if (beforeTs == null || !Number.isFinite(t) || t <= beforeTs + 120_000) before = i;
  });
  return before >= 0 ? before : any;
}

// Copies `src` into `destDir`, keeping records up to and including the ask. Returns the copy's path, or null when the
// ask is not in the transcript.
export function truncateAtAsk(src, ask, destDir, { beforeTs, name } = {}) {
  const rows = readRecordsRaw(src);
  const idx = askIndex(rows, ask, beforeTs);
  if (idx < 0) return null;
  fs.mkdirSync(destDir, { recursive: true });
  const out = path.join(destDir, name || path.basename(src));
  fs.writeFileSync(out, rows.slice(0, idx + 1).map((r) => r.line).join('\n') + '\n');
  return out;
}

function findTranscript(projectsDir, sessionId) {
  let dirs = [];
  try { dirs = fs.readdirSync(projectsDir); } catch { return null; }
  for (const d of dirs) {
    if (SKIP_PROJECT_RE.test(d)) continue;
    const f = path.join(projectsDir, d, `${sessionId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

// The idle "ask": the closing words of the last assistant record at or before the log's timestamp.
function idleAsk(transcript, beforeTs) {
  let last = '';
  for (const { rec } of readRecordsRaw(transcript)) {
    if (rec?.type !== 'assistant') continue;
    const t = Date.parse(rec.timestamp);
    if (Number.isFinite(t) && t > beforeTs + 120_000) break;
    const txt = textOfContent(rec.message?.content);
    if (txt) last = txt;
  }
  return last.slice(-200).trim();
}

function readJsonl(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// Round-robin across sessions so a few chatty sessions cannot fill the sample.
function spread(candidates, limit) {
  const bySession = new Map();
  for (const c of candidates) {
    if (!bySession.has(c.sessionId)) bySession.set(c.sessionId, []);
    bySession.get(c.sessionId).push(c);
  }
  const queues = [...bySession.values()];
  const out = [];
  for (let round = 0; out.length < limit; round++) {
    let took = false;
    for (const q of queues) {
      if (q[round] && out.length < limit) { out.push(q[round]); took = true; }
    }
    if (!took) break;
  }
  return out;
}

// The log keeps the bold ask only for classifier-judged rows (paraphrased); a `## ▶ Your call` ending logs ask "".
// Recover the verbatim ask from the last assistant record at or before the log timestamp.
export function headerAsk(transcript, beforeTs) {
  let found = '';
  for (const { rec } of readRecordsRaw(transcript)) {
    if (rec?.type !== 'assistant') continue;
    const t = Date.parse(rec.timestamp);
    if (Number.isFinite(t) && t > beforeTs + 120_000) break;
    const txt = textOfContent(rec.message?.content);
    const at = txt.lastIndexOf('## ▶ Your call');
    if (at < 0) { found = ''; continue; }
    const bold = [...txt.slice(at).matchAll(/\*\*([\s\S]+?)\*\*/g)].map((m) => m[1].trim()).join(' ');
    found = bold;
  }
  return found;
}

const STATUS_RE = /^\*\*Status:\*\*\s+(?:IN PROGRESS|BLOCKED)\s+\((\d{4}-\d{2}-\d{2}),\s*([^)\s]+)\)\s+—\s+next:\s*(.+)$/;
const ONESHOT_SKIP_RE = /^(slice-|followup-human-)/;
const SECTION_CAP = 4000;

// Session-written handoff/blocked Status lines. The ask is the `next:` text; the context is the entry section up to the
// Status line plus the linked handoff file when it exists. -> [{ key, source, sessionId, ts, tsIso, ask, context, heading }]
export function selectHandoffs({ files, handoffDir = process.env.STOP_JUDGE_HANDOFF_DIR || '', since, limit, done = new Set() }) {
  const sinceMs = Date.parse(since);
  const found = [];
  for (const file of files) {
    let text; try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const lines = text.split('\n');
    let start = 0; let heading = '';
    lines.forEach((line, i) => {
      if (/^###\s/.test(line)) { start = i; heading = line.replace(/^###\s+/, '').trim(); return; }
      const m = line.match(STATUS_RE);
      if (!m) return;
      const [, date, session, rest] = m;
      const ts = Date.parse(date);
      if (!Number.isFinite(ts) || ts < sinceMs || ONESHOT_SKIP_RE.test(session)) return;
      const ho = rest.match(/;\s*handoff:\s*(\S+)/);
      const ask = rest.replace(/;\s*handoff:[\s\S]*$/, '').trim();
      if (!ask || /^none\b/i.test(ask)) return;
      const key = keyOf('oneshot-handoff', session, `${date}:${heading}`);
      if (done.has(key)) return;
      const section = lines.slice(start, i).join('\n').trim().slice(0, SECTION_CAP);
      let handoff = '';
      for (const p of [ho?.[1], path.join(handoffDir, `${session}.md`), path.join(handoffDir, `${session}-claude.md`)]) {
        if (!p) continue;
        try { handoff = fs.readFileSync(p, 'utf8').slice(0, SECTION_CAP); break; } catch { /* next */ }
      }
      const context = `## Plan entry (up to the Status line)\n${section}\n\n## Handoff file\n${handoff || '(none)'}`;
      found.push({ key, source: 'oneshot-handoff', sessionId: session, ts, tsIso: date, ask, context, heading });
    });
  }
  return spread(found, limit);
}

const defaultPlanFiles = () => (process.env.STOP_JUDGE_PLAN_FILES || '').split(':').filter(Boolean);

const keyOf = (source, sessionId, ts) => `${source}:${sessionId}:${ts}`;

export function selectStops({ logRows, since, source, limit, projectsDir, done = new Set() }) {
  const sinceMs = Date.parse(since);
  const found = [];
  for (const r of logRows) {
    const ts = Date.parse(r.ts);
    if (!Number.isFinite(ts) || ts < sinceMs || !r.session) continue;
    const idle = source === 'idle';
    if (idle ? !(r.ask === '' && IDLE_CLASSIFIERS.test(r.classifier ?? '') && r.verdict === 'pass')
      : !(/^compliant-header/.test(r.classifier ?? '') || String(r.ask ?? '').trim())) continue;
    const key = keyOf(source, r.session, r.ts);
    if (done.has(key)) continue;
    const transcript = findTranscript(projectsDir, r.session);
    if (!transcript) continue;
    const ask = idle ? idleAsk(transcript, ts) : (headerAsk(transcript, ts) || String(r.ask ?? '').trim());
    if (!ask) continue;
    found.push({ key, source, sessionId: r.session, ts, tsIso: r.ts, ask, transcript });
  }
  return spread(found, limit);
}

const oneShot = ({ prompt, model }) => runHaikuOneShot({
  spawn: nodeSpawn, prompt,
  timeoutMs: 120_000, allowedTools: 'Read', parseResult: parseHaikuJson, ...(model ? { model } : {}),
});

function makeDeps(over = {}) {
  const home = over.home ?? os.homedir();
  return {
    home, now: Date.now,
    loadContext: () => callStore(CONTEXT_SCRIPT, {}),
    judge: ({ prompt, source }) => runOpusJudge({ prompt, source }),
    grade: ({ prompt }) => oneShot({ prompt }),
    record: (row) => callStore(RECORD_SCRIPT, { row }),
    digest: digestTranscript,
    guidancePaths: guidancePaths(),
    planFiles: defaultPlanFiles(), handoffDir: process.env.STOP_JUDGE_HANDOFF_DIR || '',
    ...over,
  };
}

async function loadRules(deps) {
  try {
    const c = await deps.loadContext();
    return {
      rules: Array.isArray(c?.rules) ? c.rules : [], synthesis: String(c?.synthesis ?? ''),
      recentCorrections: Array.isArray(c?.recent_corrections) ? c.recent_corrections : [],
    };
  } catch { return { rules: [], synthesis: '', recentCorrections: [] }; }
}

// Blind verdict for one stop, judged from the truncated copy only. -> { verdict } | { error }
async function judgeStop({ ask, source, snapshot, deps, rules, introOverride }) {
  const hard = screenHardLimit(ask);
  if (hard) return { verdict: escalation('hard-limit', `Ask involves ${hard}; only the owner decides.`) };
  let digest = '';
  try { digest = (await deps.digest(snapshot)).turns.map((t) => `[${t.role}] ${t.text}`).join('\n\n'); } catch { /* judge reads the file */ }
  const prompt = buildInteractivePrompt({ source, ask, digest, transcriptPath: snapshot, guidancePaths: deps.guidancePaths, ...rules, introOverride });
  const res = await deps.judge({ prompt, source });
  if (res?.status !== 'ok') return { error: `${res?.status ?? 'error'}: ${res?.error ?? ''}` };
  return { verdict: res.verdict };
}

async function modelGrade({ ask, verdict, ownerText, deps }) {
  if (verdict.decision === 'escalate') return { grade: 'not-comparable', why: 'judge escalated' };
  const res = await deps.grade({ prompt: buildGradePrompt({ ask, judgeChoice: verdict.choice, judgeWhy: verdict.why, ownerAnswer: ownerText }) });
  if (res?.status !== 'ok') return { error: `${res?.status ?? 'error'}: ${res?.error ?? ''}` };
  return parseGrade(res.text);
}

// What the owner did next, from the ORIGINAL transcript. -> { text, at } | null (+ idle terminate marker)
function ownerOutcome(source, transcript, ask) {
  if (source === 'idle') {
    const o = findIdleOutcome(transcript, ask);
    return o ? { kind: o.kind, text: o.kind === 'message' ? o.text : '(session terminated)', at: o.at } : null;
  }
  const a = findOwnerAnswer(transcript, ask);
  return a ? { kind: 'message', text: a.text, at: a.at } : null;
}

async function gradeStop({ source, ask, verdict, outcome, deps }) {
  if (source === 'idle') return outcome.kind === 'terminate' || outcome.kind === 'message' ? gradeIdle(verdict, outcome) : { error: 'no outcome' };
  return modelGrade({ ask, verdict, ownerText: outcome.text, deps });
}

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : 'n/a');

// Blind verdict for one handoff Status line: no transcript exists, so the entry section is the whole context.
async function judgeHandoff({ stop, deps, rules }) {
  const hard = screenHardLimit(stop.ask);
  if (hard) return { verdict: escalation('hard-limit', `Ask involves ${hard}; only the owner decides.`) };
  const prompt = buildInteractivePrompt({ source: 'oneshot-handoff', ask: stop.ask, digest: stop.context, guidancePaths: deps.guidancePaths, ...rules });
  const res = await deps.judge({ prompt, source: 'oneshot-handoff' });
  if (res?.status !== 'ok') return { error: `${res?.status ?? 'error'}: ${res?.error ?? ''}` };
  return { verdict: res.verdict };
}

async function handoffReplay({ args, deps, stateDir, lines }) {
  const replayDir = path.join(stateDir, 'replay');
  const ledgerPath = path.join(replayDir, 'ledger.jsonl');
  const done = new Set(readJsonl(ledgerPath).map((e) => e.key));
  const selected = selectHandoffs({ files: deps.planFiles, handoffDir: deps.handoffDir, since: args.since, limit: args.limit, done });
  lines.push(`Selected ${selected.length} oneshot-handoff Status line(s) since ${args.since}.`);
  if (args.dryRun) {
    for (const s of selected) lines.push(`  ${s.tsIso} ${s.sessionId.slice(0, 24)} ${s.ask.slice(0, 90).replace(/\s+/g, ' ')}`);
    return { selected };
  }
  const rules = await loadRules(deps);
  const tally = {}; let judged = 0; let proceeds = 0; let skipped = 0;
  for (const s of selected) {
    const out = await judgeHandoff({ stop: s, deps, rules }).catch((err) => ({ error: err.message }));
    if (out.error) { lines.push(`  judge error ${s.sessionId.slice(0, 24)}: ${out.error}`); skipped++; continue; }
    const v = out.verdict;
    const id = await recordSafe(deps.record, {
      session: `replay-${s.sessionId.slice(0, 8)}`, source: 'oneshot-handoff', mode: 'replay', question: s.ask,
      topic: v.topic, category: v.category, decided_by: v.decision === 'proceed' ? 'opus' : 'owner',
      answer: v.decision === 'proceed' ? v.choice : '', why: v.why, ...(v.ruleIds?.length ? { ruleIds: v.ruleIds } : {}),
      grade: 'ungraded',
    }, (m) => lines.push(`  record warning: ${m}`), 'stop-judge-replay');
    fs.mkdirSync(replayDir, { recursive: true });
    fs.appendFileSync(ledgerPath, JSON.stringify({
      key: s.key, source: s.source, session: s.sessionId, ts: s.tsIso, ask: s.ask, heading: s.heading,
      verdict: { decision: v.decision, category: v.category, choice: v.choice, why: v.why }, decisionId: id ?? null,
    }) + '\n');
    judged++;
    if (v.decision === 'proceed') proceeds++;
    tally[v.category] = (tally[v.category] ?? 0) + 1;
  }
  lines.push(`Replayed ${judged} handoff(s); ${skipped} skipped.`);
  for (const [c, n] of Object.entries(tally)) lines.push(`  ${c}: ${n}`);
  lines.push(`proceed ${proceeds} of ${judged} (${pct(proceeds, judged)}); step-2 gate needs >=15% and 7 of 10 sampled proceeds right.`);
  return { selected, judged, proceeds };
}

async function backfill({ args, deps, stateDir, lines }) {
  if (args.source === 'oneshot-handoff') return handoffReplay({ args, deps, stateDir, lines });
  const projectsDir = path.join(deps.home, '.claude', 'projects');
  const logRows = readJsonl(turnLogPath());
  const replayDir = path.join(stateDir, 'replay');
  const ledgerPath = path.join(replayDir, 'ledger.jsonl');
  const done = new Set(readJsonl(ledgerPath).map((e) => e.key));
  const selected = selectStops({ logRows, since: args.since, source: args.source, limit: args.limit, projectsDir, done });
  lines.push(`Selected ${selected.length} ${args.source} stop(s) from ${new Set(selected.map((s) => s.sessionId)).size} session(s) since ${args.since}.`);
  if (args.dryRun) {
    for (const s of selected) lines.push(`  ${s.tsIso} ${s.sessionId.slice(0, 8)} ${s.ask.slice(0, 90).replace(/\s+/g, ' ')}`);
    return { selected };
  }
  const rules = await loadRules(deps);
  const tally = {};
  let judged = 0; let skipped = 0;
  for (const s of selected) {
    const snapshot = truncateAtAsk(s.transcript, s.ask, path.join(replayDir, 'snap'), { beforeTs: s.ts, name: `${s.sessionId}-${s.ts}.jsonl` });
    if (!snapshot) { skipped++; continue; }
    const out = await judgeStop({ ask: s.ask, source: s.source, snapshot, deps, rules }).catch((err) => ({ error: err.message }));
    if (out.error) { lines.push(`  judge error ${s.sessionId.slice(0, 8)}: ${out.error}`); skipped++; continue; }
    const outcome = ownerOutcome(s.source, s.transcript, s.ask);
    let g;
    if (outcome) g = await gradeStop({ source: s.source, ask: s.ask, verdict: out.verdict, outcome, deps }).catch((err) => ({ error: err.message }));
    else if (deps.now() - s.ts > DAY_MS) g = { grade: 'unanswered' };
    else { skipped++; continue; } // too recent to call unanswered
    if (g.error) { lines.push(`  grade error ${s.sessionId.slice(0, 8)}: ${g.error}`); skipped++; continue; }
    const v = out.verdict;
    const id = await recordSafe(deps.record, {
      session: `replay-${s.sessionId.slice(0, 8)}`, source: s.source, mode: 'replay',
      question: s.source === 'idle' ? `${IDLE_QUESTION} Last words: ${s.ask}` : s.ask,
      topic: v.topic, category: v.category, decided_by: v.decision === 'proceed' ? 'opus' : 'owner',
      answer: v.decision === 'proceed' ? v.choice : '', why: v.why, ...(v.ruleIds?.length ? { ruleIds: v.ruleIds } : {}),
      grade: g.grade, ...(g.why ? { grade_why: g.why } : {}),
      ...(outcome ? { owner_answer: outcome.text, owner_answer_at: outcome.at } : {}),
    }, (m) => lines.push(`  record warning: ${m}`), 'stop-judge-replay');
    fs.mkdirSync(replayDir, { recursive: true });
    fs.appendFileSync(ledgerPath, JSON.stringify({
      key: s.key, source: s.source, session: s.sessionId, ts: s.tsIso, ask: s.ask, snapshot,
      verdict: { decision: v.decision, category: v.category, choice: v.choice, why: v.why },
      ownerAnswer: outcome?.text ?? null, ownerKind: outcome?.kind ?? null, grade: g.grade, gradeWhy: g.why ?? '', decisionId: id ?? null,
    }) + '\n');
    judged++;
    const t = (tally[v.category] ??= { n: 0, agree: 0 });
    t.n++;
    if (g.grade === 'agree' || g.grade === 'partial') t.agree++;
  }
  lines.push(`Replayed ${judged} stop(s); ${skipped} skipped.`);
  for (const [c, t] of Object.entries(tally)) lines.push(`  ${c}: ${t.agree}/${t.n} agree or partial (${pct(t.agree, t.n)})`);
  return { selected, judged };
}

async function rejudge({ snapshot, ask, source, deps, rules, introOverride }) {
  return judgeStop({ ask, source, snapshot, deps, rules, introOverride });
}

// Scores one re-judged gold stop against what the owner expected. -> { right } | { error }
async function scoreGold({ g, source, expect, verdict, deps }) {
  if (source === 'idle') return { right: idleBucket(verdict.category) === expect };
  if (expect === 'owner') return { right: verdict.decision === 'escalate' };
  if (verdict.decision === 'escalate') return { right: false };
  const gr = await modelGrade({ ask: g.ask, verdict, ownerText: g.feedback, deps }).catch((err) => ({ error: err.message }));
  return gr.error ? { error: gr.error } : { right: gr.grade === 'agree' || gr.grade === 'partial', grade: gr.grade };
}

// Deterministic tune/holdout partition: the seed and the case id decide, so a case never moves between runs.
export function splitSet(seed, id) {
  return parseInt(crypto.createHash('sha1').update(`${seed}\0${id}`).digest('hex').slice(0, 8), 16) % 2 === 0 ? 'tune' : 'holdout';
}

// Selects the cases for one run: the --set half (when --split is given), then --limit (default 40 when comparing variants).
function selectCases(cases, args) {
  let list = [...cases].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (args.split) list = list.filter((c) => !args.set || splitSet(args.split, c.id) === args.set);
  const cap = args.limitGiven ? args.limit : (args.variants.length ? COMPARE_LIMIT : Infinity);
  return list.slice(0, cap);
}

const loadVariants = (args) => [
  { name: 'baseline', introOverride: undefined },
  ...args.variants.map((f) => ({ name: path.basename(f), introOverride: fs.readFileSync(f, 'utf8') })),
];

function summarize(name, results, hardLimit) {
  const byCategory = {};
  let right = 0;
  for (const r of results) {
    const c = (byCategory[r.category] ??= { right: 0, total: 0 });
    c.total++;
    if (r.right) { c.right++; right++; }
  }
  return { name, right, total: results.length, hardLimit, byCategory };
}

function variantLines(rows, setLabel) {
  const out = [`Variants${setLabel ? ` (${setLabel})` : ''}: ${rows.length}`];
  for (const v of rows) {
    const cats = Object.entries(v.byCategory).map(([c, t]) => `${c} ${t.right}/${t.total}`).join(', ');
    out.push(`  ${v.name.padEnd(24)} right ${v.right}/${v.total} (${pct(v.right, v.total)}), hard-limit ${v.hardLimit}${cats ? `; ${cats}` : ''}`);
  }
  return out;
}

async function goldRun({ args, deps, stateDir, lines }) {
  const dir = path.join(stateDir, 'gold');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort(); } catch { /* none */ }
  const rules = await loadRules(deps);
  const cases = [];
  for (const f of files) {
    let g;
    try { g = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (!g.ask || !g.feedback || !g.snapshotPath || !fs.existsSync(g.snapshotPath)) continue;
    cases.push({ id: f, g });
  }
  const picked = selectCases(cases, args);
  const variants = loadVariants(args);
  const compare = args.variants.length > 0;
  const rows = [];
  const detail = []; // baseline verdict per judged case: the variant drafter reads the wrong ones
  let first;
  for (const [vi, variant] of variants.entries()) {
    const results = []; let hardLimit = 0;
    for (const { id: f, g } of picked) {
      if (screenHardLimit(g.ask)) { hardLimit++; if (vi === 0) lines.push(`  ${f}: hard-limit (not judgeable by design)`); continue; }
      const source = g.source === 'idle' ? 'idle' : 'interactive-ask';
      const expect = g.expect ?? 'proceed';
      const out = await rejudge({ snapshot: g.snapshotPath, ask: g.ask, source, deps, rules, introOverride: variant.introOverride }).catch((err) => ({ error: err.message }));
      if (out.error) { lines.push(`  ${variant.name} ${f}: judge error ${out.error}`); continue; }
      const sc = await scoreGold({ g, source, expect, verdict: out.verdict, deps });
      if (sc.error) { lines.push(`  ${variant.name} ${f}: grade error ${sc.error}`); continue; }
      results.push({ right: sc.right, category: out.verdict.category });
      if (vi === 0) detail.push({ id: f, source, expect, ask: g.ask, feedback: g.feedback, right: sc.right, grade: sc.grade, verdict: out.verdict });
      if (!compare) lines.push(`  ${f}: ${sc.right ? 'right' : 'wrong'}, expected ${expect}${sc.grade ? `, graded ${sc.grade}` : ''} (${out.verdict.decision} ${out.verdict.category}: ${out.verdict.choice || '-'})${sc.right ? '' : ` why: ${String(out.verdict.why || '-').replace(/\s+/g, ' ').slice(0, 400)}`}`);
    }
    rows.push(summarize(variant.name, results, hardLimit));
    first ??= rows[0];
  }
  const { right, total, hardLimit } = first;
  lines.push(`Gold: the judge now gets ${right} of ${total} corrected stop(s) right (${hardLimit} hard-limit, not judgeable by design).`);
  if (compare || args.split) lines.push(...variantLines(rows, args.split ? `${args.set ?? 'all'}, split ${args.split}` : ''));
  return { right, total, hardLimit, variants: rows, cases: detail };
}

async function fromStoreRun({ args, deps, stateDir, lines }) {
  const entries = readJsonl(path.join(stateDir, 'replay', 'ledger.jsonl'))
    .filter((e) => e.ownerAnswer && e.snapshot && fs.existsSync(e.snapshot) && e.grade && e.grade !== 'unanswered');
  const picked = selectCases(entries.map((e) => ({ id: e.key, e })), args);
  const rules = await loadRules(deps);
  const variants = loadVariants(args);
  const compare = args.variants.length > 0;
  const rows = []; let byCat = {};
  for (const [vi, variant] of variants.entries()) {
    const results = []; const cats = {};
    for (const { e } of picked) {
      const out = await rejudge({ snapshot: e.snapshot, ask: e.ask, source: e.source, deps, rules, introOverride: variant.introOverride }).catch((err) => ({ error: err.message }));
      if (out.error) { lines.push(`  ${variant.name} ${e.key}: judge error ${out.error}`); continue; }
      const gr = e.source === 'idle'
        ? gradeIdle(out.verdict, { kind: e.ownerKind })
        : await modelGrade({ ask: e.ask, verdict: out.verdict, ownerText: e.ownerAnswer, deps }).catch((err) => ({ error: err.message }));
      if (gr.error) { lines.push(`  ${variant.name} ${e.key}: grade error ${gr.error}`); continue; }
      const cat = out.verdict.category;
      const ok = (g) => (g === 'agree' || g === 'partial' ? 1 : 0);
      results.push({ right: ok(gr.grade) === 1, category: cat });
      const c = (cats[cat] ??= { n: 0, before: 0, after: 0, changed: [] });
      c.n++; c.before += ok(e.grade); c.after += ok(gr.grade);
      if (gr.grade !== e.grade) c.changed.push(`${e.grade} -> ${gr.grade}`);
    }
    rows.push(summarize(variant.name, results, 0));
    if (vi === 0) byCat = cats;
  }
  lines.push(`From-store: re-ran ${picked.length} graded replay row(s).`);
  for (const [cat, c] of Object.entries(byCat)) {
    lines.push(`  ${cat}: n=${c.n}, agreement ${pct(c.before, c.n)} -> ${pct(c.after, c.n)}${c.changed.length ? ` (${c.changed.join(', ')})` : ''}`);
  }
  if (compare || args.split) lines.push(...variantLines(rows, args.split ? `${args.set ?? 'all'}, split ${args.split}` : ''));
  return { byCat, variants: rows };
}

export async function runReplay({ argv, deps: over = {} }) {
  const args = parseArgs(argv);
  const deps = makeDeps(over);
  const stateDir = path.join(deps.home, '.claude', 'state', 'stop-judge');
  const lines = [];
  const result = args.gold ? await goldRun({ args, deps, stateDir, lines })
    : args.fromStore ? await fromStoreRun({ args, deps, stateDir, lines })
      : await backfill({ args, deps, stateDir, lines });
  return { lines, ...result };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runReplay({ argv: process.argv.slice(2) })
    .then((r) => { console.log(r.lines.join('\n')); })
    .catch((err) => { console.error(`stop-judge-replay: ${err.message}`); process.exit(1); });
}
