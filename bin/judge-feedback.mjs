#!/usr/bin/env node
// judge-feedback.mjs — the deterministic half of the /teach-judge skill: the owner corrects the stop judge
// from inside a session. `capture --text "<feedback>" [--back N]` finds the stop being corrected, builds a
// redacted context pack, snapshots the transcript at the ask (gold case), writes the decision-store row and a
// reclassification learning.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn as nodeSpawn } from 'node:child_process';
import { HARNESS_RE, digestTranscript } from '../lib/followup-idle-digest.mjs';
import { runHaikuOneShot, parseHaikuJson } from '../lib/model-call.mjs';
import { buildGradePrompt, parseGrade } from '../lib/stop-judge-grade.mjs';
import {
  callStore, recordSafe, screenHardLimit, idleBucket, buildInteractivePrompt, runOpusJudge, RECORD_SCRIPT, SUSPEND_SCRIPT, CONTEXT_SCRIPT,
} from '../lib/stop-judge-core.mjs';
import { guidancePaths } from '../lib/store.mjs';

const ACTION_SCRIPT = 'action';
const CLUSTER_SCRIPT = 'cluster_patterns';
const PACK_TURNS = 8;
const PACK_CAP = 6000;
const TURN_MAX = 1500;
const ASK_MAX = 600;
const IDLE_FEEDBACK_CATEGORIES = ['continue', 'close', 'owner'];

// --- redaction: nothing leaves the machine before this ---
const SECRET_NAME = '[A-Z][A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Z0-9_]*';
const REDACTIONS = [
  [/\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}/g, '[redacted-jwt]'],
  [/\bsk-[A-Za-z0-9]+(?:-[A-Za-z0-9_]+)+/g, '[redacted-key]'],
  [/\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}/g, '[redacted-token]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '[redacted-token]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[redacted-key]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]'],
  [new RegExp(`\\b(${SECRET_NAME})\\s*=\\s*\\S+`, 'g'), '$1=[redacted]'],
  [/\b[0-9a-f]{32,}\b/gi, '[redacted-hex]'],
  [/\b[A-Za-z0-9+_-]{40,}\b/g, (m) => (/[a-z]/.test(m) && /[A-Z]/.test(m) && /\d/.test(m) ? '[redacted-key]' : m)],
];

export function redact(text) {
  let out = String(text ?? '');
  for (const [re, to] of REDACTIONS) out = out.replace(re, to);
  return out;
}

// --- transcript ---
export function readTranscript(file) {
  const records = []; const raw = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); raw.push(line); } catch { /* partial line */ }
  }
  return { records, raw };
}

const blocks = (rec) => {
  const c = rec?.message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
};
const textOf = (rec) => blocks(rec).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
const isHuman = (rec) => rec?.type === 'user' && !rec.isMeta && !rec.isCompactSummary && textOf(rec) && !HARNESS_RE.test(textOf(rec));

const BOLD_AFTER = (heading) => new RegExp(`${heading}\\s*\\n+\\s*\\*\\*([\\s\\S]+?)\\*\\*`);
const YOUR_CALL = BOLD_AFTER('## ▶ Your call');
const NO_ACTION = BOLD_AFTER('## ▶ No action needed');

// Stops in order: a `## ▶ Your call` ask, an AskUserQuestion, or a `## ▶ No action needed` idle stop.
export function findStops(records) {
  const stops = [];
  records.forEach((rec, index) => {
    if (rec?.type !== 'assistant') return;
    const body = textOf(rec);
    const q = blocks(rec).find((b) => b?.type === 'tool_use' && b.name === 'AskUserQuestion');
    if (q) {
      const qs = Array.isArray(q.input?.questions) ? q.input.questions.map((x) => x?.question).filter(Boolean) : [];
      stops.push({ index, kind: 'question', ask: qs.join(' / ') || 'AskUserQuestion' });
      return;
    }
    const call = body.match(YOUR_CALL);
    if (call) { stops.push({ index, kind: 'ask', ask: call[1].trim() }); return; }
    const idle = body.match(NO_ACTION);
    if (idle) stops.push({ index, kind: 'idle', ask: idle[1].trim() });
  });
  return stops;
}

// back = 0 is the last stop; null when the transcript has none that far back.
export function selectStop(records, { back = 0 } = {}) {
  const stops = findStops(records);
  return stops[stops.length - 1 - back] ?? null;
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)} …[cut]` : s);

function turnsBefore(records, end) {
  const turns = [];
  for (const rec of records.slice(0, end)) {
    if (rec?.type === 'assistant') { const t = textOf(rec); if (t) turns.push(`[assistant] ${clip(t, TURN_MAX)}`); }
    else if (isHuman(rec)) turns.push(`[user] ${clip(textOf(rec), TURN_MAX)}`);
  }
  return turns.slice(-PACK_TURNS);
}

// The redacted context pack: up to 8 turns before the stop (ending at the stop itself), about 6 KB.
export function buildPack(records, stop, { cap = PACK_CAP } = {}) {
  const end = stop ? stop.index + 1 : records.length;
  const joined = turnsBefore(records, end).join('\n\n');
  return redact(joined.length > cap ? `…${joined.slice(-cap)}` : joined);
}

// --- locating the session ---
function newestJsonl(dir, nameHint) {
  let best = null;
  for (const proj of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (nameHint && !proj.includes(nameHint)) continue;
    for (const f of fs.readdirSync(path.join(dir, proj)).filter((x) => x.endsWith('.jsonl'))) {
      const p = path.join(dir, proj, f); const m = fs.statSync(p).mtimeMs;
      if (!best || m > best.m) best = { p, m };
    }
  }
  return best?.p ?? null;
}

export function resolveTranscript({ sessionName, home }) {
  const projects = path.join(home, '.claude', 'projects');
  let sessionId = /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(sessionName) ? sessionName : null;
  try { sessionId = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'state', 'context', `${sessionName}.json`), 'utf8')).sessionId; } catch { /* fall back */ }
  if (sessionId && fs.existsSync(projects)) {
    for (const proj of fs.readdirSync(projects)) {
      const p = path.join(projects, proj, `${sessionId}.jsonl`);
      if (fs.existsSync(p)) return { transcriptPath: p, sessionId };
    }
  }
  const p = newestJsonl(projects, sessionName);
  return p ? { transcriptPath: p, sessionId: path.basename(p, '.jsonl') } : null;
}

// The sweep's record of the judge's verdict for this very stop (done/ awaiting a grade, then graded/).
export function findJudgeVerdict({ stateDir, sessionName, ask }) {
  let best = null;
  for (const sub of ['done', 'graded']) {
    const dir = path.join(stateDir, sub);
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith('.json')) : []) {
      let d; try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      if (d.sessionName !== sessionName || d.ask !== ask || d.decisionId == null || !d.verdict) continue;
      if (!best || (d.ts ?? 0) > (best.ts ?? 0)) best = d;
    }
  }
  return best;
}

// --- capture ---
function lastHumanIndex(records) {
  for (let i = records.length - 1; i >= 0; i--) if (isHuman(records[i])) return i;
  return records.length;
}

function writeSnapshot({ raw, upto, goldDir, id }) {
  fs.mkdirSync(goldDir, { recursive: true });
  const file = path.join(goldDir, `${id}.jsonl`);
  fs.writeFileSync(file, raw.slice(0, upto).join('\n') + '\n');
  return file;
}

// Haiku, no tools: maps the owner's feedback on an idle stop to continue | close | owner.
async function haikuIdleCategory(feedback, ask) {
  const res = await runHaikuOneShot({
    timeoutMs: 60_000, parseResult: parseHaikuJson,
    systemPrompt: 'You classify an owner correction. Reply with exactly one word: continue, close or owner.',
    prompt: `A coding session stopped without asking anything. Its closing words: "${ask}"\nThe owner then said: "${feedback}"\nWhat should the session have done? continue = keep working, close = end the session (nothing left), owner = a human genuinely needed to act. One word.`,
  });
  if (res?.status !== 'ok') throw new Error(res?.error ?? 'classifier failed');
  const word = String(res.text).toLowerCase().match(/continue|close|owner/);
  if (!word) throw new Error('unrecognised classifier reply');
  return word[0];
}

const gradeOneShot = ({ prompt }) => runHaikuOneShot({
  prompt, timeoutMs: 120_000, allowedTools: 'Read', parseResult: parseHaikuJson,
});

// Runs the core judge once, synchronously, on the gold snapshot with the just-recorded lesson added to the prompt.
// Returns the third output line; never throws.
async function reanswerLine({ stop, snapshotPath, feedback, idleCategory, deps }) {
  try {
    if (!stop) return 'Opus now says: no stop to re-answer.';
    const hard = screenHardLimit(stop.ask);
    if (hard) return `Opus now says: this stop involves ${hard}, a hard limit, so no model call was made; only you decide it.`;
    const source = stop.kind === 'idle' ? 'idle' : 'interactive-ask';
    let ctx = {};
    try { ctx = await deps.loadContext(); } catch { /* the lesson alone still goes in */ }
    const lesson = `## Recent owner correction (just recorded, not yet in the synthesis above)\nOn this very stop the owner said: "${feedback}"`;
    let digest = '';
    try { digest = (await deps.digest(snapshotPath)).turns.map((t) => `[${t.role}] ${t.text}`).join('\n\n'); } catch { /* the judge reads the file */ }
    const prompt = buildInteractivePrompt({
      source, ask: stop.ask, digest, transcriptPath: snapshotPath, guidancePaths: guidancePaths(),
      rules: Array.isArray(ctx?.rules) ? ctx.rules : [], synthesis: [ctx?.synthesis, lesson].filter(Boolean).join('\n\n'),
      recentCorrections: Array.isArray(ctx?.recent_corrections) ? ctx.recent_corrections : [],
    });
    const res = await deps.judge({ prompt, source });
    if (res?.status !== 'ok') return `Opus now says: re-answer failed (${res?.error ?? res?.status ?? 'error'}).`;
    const v = res.verdict;
    let matches;
    if (source === 'idle') matches = idleBucket(v.category) === idleCategory;
    else if (v.decision === 'escalate') matches = false;
    else {
      const g = parseGrade((await deps.grade({ prompt: buildGradePrompt({ ask: stop.ask, judgeChoice: v.choice, judgeWhy: v.why, ownerAnswer: feedback }) }))?.text);
      if (g.error) throw new Error(g.error);
      matches = g.grade === 'agree' || g.grade === 'partial';
    }
    return `Opus now says: ${v.choice || 'escalate to you'} (${v.category}) — ${matches ? 'matches' : 'differs from'} your feedback`;
  } catch (err) { return `Opus now says: re-answer failed (${err.message}).`; }
}

export async function capture({ text, back = 0, reanswer = false, env = process.env, deps = {} }) {
  const home = deps.home ?? os.homedir();
  const now = deps.now ?? Date.now;
  const record = deps.record ?? ((row) => callStore(RECORD_SCRIPT, { row }));
  const learn = deps.learn ?? ((id, note) => callStore(ACTION_SCRIPT, { decision_id: id, disagree: true, note }));
  // The weekly grouping, run once now so a group that just reached 3 corrections from 2 sessions becomes a card today.
  const cluster = deps.cluster ?? (() => callStore(CLUSTER_SCRIPT, {}, { timeoutMs: 90_000 }));
  const suspend = deps.suspend ?? ((args) => callStore(SUSPEND_SCRIPT, args));
  const reDeps = {
    loadContext: deps.loadContext ?? (() => callStore(CONTEXT_SCRIPT, {})),
    digest: deps.digest ?? digestTranscript,
    judge: deps.judge ?? (({ prompt, source }) => runOpusJudge({ prompt, source, timeoutMs: 150_000 })),
    grade: deps.grade ?? gradeOneShot,
  };
  const classifyIdle = deps.classifyIdle ?? haikuIdleCategory;
  const sessionName = env.CLAUDE_SESSION_NAME || env.CLAUDE_CODE_SESSION_ID;
  if (!sessionName) throw new Error('CLAUDE_CODE_SESSION_ID is unset: run this from inside a Claude Code session');
  const located = resolveTranscript({ sessionName, home });
  if (!located) throw new Error(`no transcript found for session ${sessionName}`);
  const feedback = String(text ?? '').trim();
  if (!feedback) throw new Error('--text is required');

  const stateDir = path.join(home, '.claude', 'state', 'stop-judge');
  const { records, raw } = readTranscript(located.transcriptPath);
  const stop = selectStop(records, { back });
  const upto = stop ? stop.index + 1 : lastHumanIndex(records);
  const pack = buildPack(records, stop);
  const ask = stop ? clip(redact(stop.ask), ASK_MAX) : '';
  const warnings = []; const warn = (m) => warnings.push(m);
  const ts = now();
  const snapshotPath = writeSnapshot({ raw, upto, goldDir: path.join(stateDir, 'gold'), id: `${sessionName}-${ts}` });
  const verdict = stop ? findJudgeVerdict({ stateDir, sessionName, ask: stop.ask }) : null;
  const answerAt = new Date(ts).toISOString();
  const idle = stop?.kind === 'idle';
  let idleCategory = null;
  if (idle) {
    try { idleCategory = await classifyIdle(feedback, stop.ask); } catch (err) { warn(`judge-feedback: could not classify the idle feedback: ${err.message}`); }
    if (!IDLE_FEEDBACK_CATEGORIES.includes(idleCategory)) idleCategory = 'owner';
  }
  // Sidecar for `stop-judge-replay --gold`: the corrected stop, its redacted feedback, the snapshot to re-judge from and what the owner expected.
  if (stop) {
    try {
      fs.writeFileSync(snapshotPath.replace(/\.jsonl$/, '.json'), JSON.stringify({
        session: sessionName, ts, ask, feedback: redact(feedback), snapshotPath,
        source: idle ? 'idle' : 'interactive-ask', expect: idle ? idleCategory : 'proceed',
      }));
    } catch { /* the snapshot still stands */ }
  }
  let rowId;
  if (verdict) {
    // A live answer the owner now corrects suspends the patterns it used.
    let overridden = false;
    if (verdict.live && verdict.matchedRuleIds?.length) {
      try {
        await suspend({ ruleIds: verdict.matchedRuleIds, reason: `/judge-feedback against a live answer: ${clip(redact(feedback), 200)}`, decisionId: verdict.decisionId, session: sessionName, question: ask });
        overridden = true;
      } catch (err) { warn(`judge-feedback: could not suspend the matched patterns: ${err.message}`); }
    }
    rowId = await recordSafe(record, {
      decision_id: verdict.decisionId, owner_answer: redact(feedback), owner_answer_at: answerAt, feedback_text: redact(feedback), gold: true,
      ...(overridden ? { grade: 'overridden' } : {}),
    }, warn, 'judge-feedback');
    if (rowId === undefined) rowId = verdict.decisionId;
  } else {
    rowId = await recordSafe(record, {
      session: sessionName, source: idle ? 'idle' : 'interactive-ask', mode: 'feedback', decided_by: 'owner',
      question: stop ? ask : `Feedback context (no stop found):\n${pack}`, topic: 'owner-feedback', category: idle ? idleCategory : 'owner-only',
      answer: redact(feedback), why: stop ? `Context pack:\n${pack}` : '', owner_answer: redact(feedback), owner_answer_at: answerAt,
      feedback_text: redact(feedback), gold: true,
    }, warn, 'judge-feedback');
    if (stop) dropBlindPending({ stateDir, sessionName, located, stop, ask, snapshotPath, upto, ts, source: idle ? 'idle' : 'interactive-ask' });
  }
  if (rowId !== undefined) {
    try { await learn(rowId, redact(feedback)); } catch (err) { warn(`judge-feedback: could not record the learning: ${err.message}`); }
  }
  let proposed = 0;
  if (rowId !== undefined) {
    try { proposed = Number((await cluster())?.proposed) || 0; } catch (err) { warn(`judge-feedback: could not run the pattern grouping: ${err.message}`); }
  }

  const said = verdict ? `judge said "${verdict.verdict.choice || verdict.verdict.decision}"` : 'no judge verdict yet';
  const what = stop ? `${stop.kind} stop "${clip(ask, 80)}"` : 'the last turns (no stop found)';
  const lines = [
    `Captured: ${what}; ${said}; row ${rowId ?? 'not written'} (gold; snapshot ${snapshotPath}).`,
    verdict
      ? 'Next: the row is graded against your answer and kept as a regression case; it can back a new pattern in rules.json.'
      : stop ? 'Next: the sweep judges this stop blind (without your feedback) in shadow so a verdict exists to compare; it is kept as a regression case.'
        : 'Next: kept as a plain feedback context; there was no stop to judge.',
  ];
  if (proposed > 0) lines.push(`${proposed} new pattern card${proposed === 1 ? '' : 's'} proposed from your corrections; approve or reject in the suggestions list.`);
  if (reanswer) lines.push(await reanswerLine({ stop, snapshotPath, feedback: redact(feedback), idleCategory, deps: reDeps }));
  return { lines, warnings, rowId, snapshotPath };
}

// A gold stop with no verdict: the sweep judges it blind from the truncated snapshot. The feedback text is never written here.
function dropBlindPending({ stateDir, sessionName, located, ask, snapshotPath, upto, ts, source }) {
  try {
    const dir = path.join(stateDir, 'pending');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sessionName}-${ts}.json`), JSON.stringify({
      source, gold: true, sessionName, sessionId: located.sessionId, transcriptPath: snapshotPath,
      transcriptSize: upto, ask, tail: '', ts,
    }));
  } catch { /* the row and snapshot still stand */ }
}

// --- CLI ---
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--text') out.text = argv[++i];
    else if (argv[i] === '--back') out.back = Number(argv[++i]);
    else if (argv[i] === '--reanswer') out.reanswer = true;
    else out._.push(argv[i]);
  }
  return out;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args._[0] !== 'capture' || args.help) {
    console.error('Usage: node bin/judge-feedback.mjs capture --text "<feedback>" [--back N] [--reanswer]');
    return args.help ? 0 : 1;
  }
  if (args.back !== undefined && !(Number.isInteger(args.back) && args.back >= 0)) { console.error('--back must be a non-negative integer'); return 1; }
  try {
    const r = await capture({ text: args.text, back: args.back ?? 0, reanswer: Boolean(args.reanswer) });
    for (const w of r.warnings) console.error(`warning: ${w}`);
    console.log(r.lines.join('\n'));
    return 0;
  } catch (err) { console.error(`judge-feedback: ${err.message}`); return 1; }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
