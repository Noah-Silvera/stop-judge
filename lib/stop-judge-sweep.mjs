import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs';
import { spawn as nodeSpawn } from 'child_process';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { digestTranscript } from './followup-idle-digest.mjs';
import { runHaikuOneShot, parseHaikuJson } from './model-call.mjs';
import { LATEST_MODEL_IDS } from './models.mjs';
import { writeSessionDirective } from './directive-stub.mjs';
import { deliverDirective } from './stop-delivery.mjs';
import { classifySession } from './session-class.mjs';
import { findOwnerAnswer, findIdleOutcome, progressedAfter, gradeIdle, buildGradePrompt, parseGrade } from './stop-judge-grade.mjs';
import {
  screenHardLimit, screenVerdictHardLimit, screenWhatsNextClose, screenFollowupClose, escalation, buildInteractivePrompt, runOpusJudge, recordSafe, callStore, RECORD_SCRIPT, CONTEXT_SCRIPT, SUSPEND_SCRIPT,
} from './stop-judge-core.mjs';
import { sinkFromEnv } from './decision-sink.mjs';
import { guidancePaths as defaultGuidance } from './store.mjs';

// The decision sink is picked per call from STOP_JUDGE_SINK (a local JSONL file by default).
const defaultSink = () => sinkFromEnv(process.env);

const MODES = new Set(['off', 'shadow', 'live']);
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_GRADE_ATTEMPTS = 3;
const MAX_GRADE_DEFERRALS = 25; // stops still awaiting an owner reply skipped per tick (each costs a transcript read)
const WARM_SESSION_RE = /^assist-warm-/; // warm-waiting assistant sessions: their idle stop has no question an owner can answer
const IDLE_JUDGE_CAP = 2;
// Timeouts of ONE wait (session + wait ref) the judge answers before it stops answering and leaves the next to the owner. Per wait, not per
// session name for life like IDLE_JUDGE_CAP: a retry loop on a fresh wait must not inherit the failures of an earlier one.
const WAIT_TIMEOUT_CAP = 5;
const USAGE_RETRY_MS = 6 * 3_600_000; // a usage-held answer older than this is stale; the owner has moved on
const DEFAULT_IDLE_MS = 60_000; // one tick of quiet; the unchanged-transcript check still drops a stop the owner answered
const GRADE_TIMEOUT_MS = 120_000;
const STATE_DIR = join(process.env.HOME || homedir(), '.claude', 'state', 'stop-judge');
const ACTION_SCRIPT = 'action';
const BREAKER_OVERRIDES = 2;
// Under the state dir, not /tmp: a reboot wipes /tmp.
const DEFAULT_LOG = join(STATE_DIR, 'judge.log');
const envMode = () => {
  const m = process.env.STOP_JUDGE_MODE;
  return MODES.has(m) ? m : 'shadow';
};

const gradeOneShot = ({ prompt, cwd, model }) => runHaikuOneShot({
  spawn: nodeSpawn, cwd, prompt,
  timeoutMs: GRADE_TIMEOUT_MS, allowedTools: 'Read', parseResult: parseHaikuJson, ...(model ? { model } : {}),
});

const IDLE_QUESTION = 'This session stopped without asking. Continue (choice = the next concrete action), close (nothing left), or owner (something needs a human)?';
// 'idle' | 'ask-question' (AskUserQuestion, shadow-only: no way into an open tool call) | 'wait-timeout' (a wake whose declared wait
// timed out, filed by the park waker) | 'interactive-ask'.
const sourceOf = (item) => (['idle', 'ask-question', 'wait-timeout'].includes(item.source) ? item.source : 'interactive-ask');
// The PostToolUse hook stores the owner's chosen labels and notes on the record; no transcript scan needed.
const askQuestionAnswer = (item) => (item.ownerAnswer?.text
  ? { text: item.ownerAnswer.text, at: new Date(item.ownerAnswer.at ?? item.ts).toISOString() } : null);
// Live delivery reaches only stops the owner is waiting on; AskUserQuestion has no path into an open tool call.
const LIVE_SOURCES = new Set(['interactive-ask', 'idle', 'wait-timeout']);
// A judge choice that means "end this session": "self terminate", "close this session", "end the session". Anchored so
// "Close the superseded PR" or "terminate the stale worker" never match.
const SELF_CLOSE = /^(?:self[- ]?terminate\b|(?:close|end|terminate)\s+(?:this\s+|the\s+|my\s+)?session\b)/i;
const scopeOf = (r) => {
  if (Array.isArray(r.scope_sources)) return r.scope_sources;
  try { const a = JSON.parse(r.scope_sources); return Array.isArray(a) ? a : []; } catch { return []; }
};
const oneLine = (t, n = 200) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const STATUS_WEBHOOK_URL = () => process.env.STATUS_WEBHOOK_URL || '';
// Throws on failure: a receipt that did not post must abort the live answer.
const postReceipt = async (text) => {
  const url = STATUS_WEBHOOK_URL();
  if (!url) throw new Error('STATUS_WEBHOOK_URL unset');
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  if (!res.ok) throw new Error(`status webhook ${res.status}`);
};
const moveAnswer = (verdict) => (verdict.decision === 'proceed' ? verdict.choice : '');

// A getter or a plain value; anything outside the allowed set falls back.
const resolveSetting = (setting, valid, fallback) => { const m = typeof setting === 'function' ? setting() : setting; return valid(m) ? m : fallback(); };
const validFollowup = (m) => m === 'off' || m === 'dry-run';

// The last hour of skips and deliveries, rebuilt from the sweep log so stats() survives a restart.
function parseLogLine(l) {
  if (!l) return null;
  try { return JSON.parse(l); } catch { return null; }
}
function logEventOf(o, nowMs) {
  if (!o) return null;
  const at = Date.parse(o.ts);
  if (!(at > nowMs - HOUR_MS)) return null;
  if (o.outcome === 'skipped' && o.reason) return { at, outcome: 'skipped', reason: o.reason };
  return o.outcome === 'live-delivered' ? { at, outcome: 'delivered' } : null;
}
function replayLogEvents(logPath, nowMs) {
  try {
    const raw = readFileSync(logPath, 'utf8');
    return raw.slice(-1_000_000).split('\n').map((l) => logEventOf(parseLogLine(l), nowMs)).filter(Boolean);
  } catch { return []; /* no log yet */ }
}

// A close reaches the session as `Session directive (stop)`. The follow-up resolver prompt authorizes self-terminate
// only on that message, so a judge close worded "self terminate" must not go out as judge-decision: the auto-mode
// classifier then denies the session's own terminate call as an unwanted action. A choice that only starts with
// "close" ("Close the superseded PR") is not a session close outside an idle stop, which is a close by definition.
const isIdleClose = (item, v) => item.source === 'idle' && (/^close\b/i.test(v.choice) || v.category === 'close' || SELF_CLOSE.test(v.choice));
const isCloseDirective = (item, v, followup) => isIdleClose(item, v) || (followup && SELF_CLOSE.test(v.choice));

function directiveText(v, close, matched) {
  if (!close) {
    return `Opus decided (${v.category}): ${v.choice} — ${v.why}. Start your reply with the visible line "🤖 Opus judge answered: ${v.choice} — ${v.why}" before acting, then act on it and list it as "Opus decided: …" in your summary; the owner may override.`;
  }
  return `The stop judge decided nothing is left for a human (${oneLine(v.why)})${matched.length ? ', matching an owner-approved pattern' : ''}. Start your reply with the visible line "🤖 Opus judge closed this session: ${oneLine(v.why)}", then run the self-terminate skill now.`;
}

const isOwnerFirst = (r) => r.stage === 'restat' && r.reason === 'owner-first';

// Judges the `## ▶ Your call` stops the Stop hook queued in pendingDir. It records what the model would have answered. Every failure leaves the stop
// with the owner, exactly as without the judge.
export function createStopJudgeSweep({
  pendingDir = join(STATE_DIR, 'pending'), doneDir = join(STATE_DIR, 'done'), gradedDir = join(STATE_DIR, 'graded'), logPath, now = Date.now, mode,
  isPaused = () => false, followupMode = () => 'live', triageLog = null, digest = digestTranscript, guidancePaths = defaultGuidance(), cwd = process.cwd(),
  loadContext = () => callStore(CONTEXT_SCRIPT, {}),
  runJudge = ({ prompt, source }) => runOpusJudge({ prompt, source, cwd }),
  record = (row) => defaultSink().record(row),
  runGrade = ({ prompt }) => gradeOneShot({ prompt, cwd }),
  runSecondGrade = ({ prompt }) => gradeOneShot({ prompt, cwd, model: LATEST_MODEL_IDS.opus }),
  idleMs = Number(process.env.STOP_JUDGE_IDLE_MS) || DEFAULT_IDLE_MS, fileSize = (p) => statSync(p).size,
  findAnswer = findOwnerAnswer, sampleRate = 0.1, random = Math.random,
  sendReceipt = postReceipt, writeDirective = (name, d) => writeSessionDirective(name, d),
  suspendRules = (args) => callStore(SUSPEND_SCRIPT, args),
  // Gates for a pattern-less live answer: a waiting session, usage headroom and at most `answerCap` answers in a row.
  hasSleeper = () => false, usageOk = () => true, answerCap = 3, env = process.env,
  // Host adapter hooks for parked sessions; unused without live delivery.
  parkedRecord = () => null, writeParkedDirective = null, isParking = () => false, delivering = null,
  // A contradicted live answer is recorded as a learning; two of one category in 7 days hold that category.
  learn = (args) => callStore(ACTION_SCRIPT, args), holdDir = STATE_DIR, overridesPath = join(STATE_DIR, 'overrides.jsonl'),
} = {}) {
  const resolvedMode = () => resolveSetting(mode, (m) => MODES.has(m), envMode);
  // Mode for follow-up sessions: off|dry-run|live, anything else is live.
  const resolvedFollowup = () => resolveSetting(followupMode, validFollowup, () => 'live');
  const isFollowup = (item) => classifySession({ name: item.sessionName }) === 'followup';
  const resolvedLog = logPath || process.env.STOP_JUDGE_LOG_PATH || DEFAULT_LOG;
  const events = replayLogEvents(resolvedLog, now()); // { at, outcome } for stats()
  let inFlight = null;

  function log(line) {
    try { mkdirSync(dirname(resolvedLog), { recursive: true }); appendFileSync(resolvedLog, JSON.stringify({ ts: new Date(now()).toISOString(), mode: resolvedMode(), ...line }) + '\n'); } catch { /* best effort */ }
  }
  // The shared stop-triage view (stop-triage-log.mjs); this sweep's own log stays as it was.
  const triage = (fields) => { try { triageLog?.append({ judge: 'opus', mode: resolvedMode(), ...fields }); } catch { /* best effort */ } };

  function readJson(dir, f) {
    try { return JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { return null; }
  }

  // Idle judgements already made for a session (done/ and graded/ items that carry a verdict).
  function idleJudgedFor(session) {
    const out = [];
    for (const dir of [doneDir, gradedDir]) {
      let files = [];
      try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { continue; }
      for (const f of files) {
        const d = readJson(dir, f);
        if (d?.source === 'idle' && d.sessionName === session && d.verdict) out.push(d);
      }
    }
    return out;
  }

  // A parked record carrying `wait` (session-park.mjs waitProblem): the session declared the timer, job or session it waits for.
  const declaredWait = (name) => { try { return !!parkedRecord(name)?.wait; } catch { return false; } };

  // Timeouts of this wait already judged (done/ and graded/), counted by session and wait ref.
  function waitTimeoutsFor(item) {
    let n = 0;
    for (const dir of [doneDir, gradedDir]) {
      let files = [];
      try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { continue; }
      for (const f of files) {
        const d = readJson(dir, f);
        if (d?.source === 'wait-timeout' && d.sessionName === item.sessionName && (d.waitRef ?? '') === (item.waitRef ?? '') && d.verdict) n += 1;
      }
    }
    return n;
  }

  // Why an idle candidate must not be judged now: 'wait' (still inside the quiet window) or a reason to drop it.
  function idleSkip(item) {
    if (WARM_SESSION_RE.test(item.sessionName ?? '')) return 'warm-idle';
    if (/^(compliant-waiting|waiting-unbacked)/.test(item.classifier ?? '')) return 'waiting-ending';
    if (now() - item.ts < idleMs) return 'wait';
    try {
      if (fileSize(item.transcriptPath) !== item.transcriptSize && progressedAfter(item.transcriptPath, item.ask)) return 'stale';
    } catch { return 'stale'; }
    const prior = idleJudgedFor(item.sessionName);
    if (prior.length >= IDLE_JUDGE_CAP) return 'cap';
    if (prior.some((p) => p.transcriptSize === item.transcriptSize)) return 'same-size';
    return null;
  }

  // The oldest pending file that is ready: asks always, idle stops once quiet. Dropped idle items move to done/.
  function nextPending() {
    let files = [];
    try { files = readdirSync(pendingDir).filter((f) => f.endsWith('.json')).sort(); } catch { return null; }
    for (const f of files) {
      const item = readJson(pendingDir, f);
      if (item && isFollowup(item) && resolvedFollowup() === 'off') { // kill switch: never judged
        events.push({ at: now(), outcome: 'skipped', reason: 'followup-off' });
        log({ file: f, session: item.sessionName, outcome: 'skipped', reason: 'followup-off' });
        moveToDone(f);
        continue;
      }
      if (item && declaredWait(item.sessionName)) { // a session that said what it waits for is neither judged nor closed
        events.push({ at: now(), outcome: 'skipped', reason: 'declared-wait' });
        log({ file: f, session: item.sessionName, outcome: 'idle-skipped', reason: 'declared-wait' });
        moveToDone(f);
        continue;
      }
      if (!item || item.source !== 'idle') return f; // unreadable items are moved by judgeOne
      const why = idleSkip(item);
      if (why === 'wait') continue;
      if (why) {
        log({ file: f, session: item.sessionName, outcome: `idle-skipped`, reason: why });
        moveToDone(f);
        continue;
      }
      return f;
    }
    return null;
  }

  function moveToDone(file) {
    try {
      mkdirSync(doneDir, { recursive: true });
      renameSync(join(pendingDir, file), join(doneDir, file));
    } catch { /* an unmovable file is retried next tick */ }
  }

  async function loadRules() {
    try {
      const c = await loadContext();
      return {
        rules: Array.isArray(c?.rules) ? c.rules : [], synthesis: String(c?.synthesis ?? ''),
        recentCorrections: Array.isArray(c?.recent_corrections) ? c.recent_corrections : [],
      };
    } catch (err) {
      // Judging carries on without rules, but a silent empty set would hide a week of 0% coverage: leave a trace.
      log({ outcome: 'rules-load-failed', error: String(err?.message ?? err).slice(0, 200) });
      return { rules: [], synthesis: '', recentCorrections: [] };
    }
  }

  async function digestText(item) {
    try {
      const d = await digest(item.transcriptPath);
      return d.turns.map((t) => `[${t.role}] ${t.text}`).join('\n\n');
    } catch { return ''; }
  }

  async function verdictFor(item) {
    const idle = item.source === 'idle';
    const hard = screenHardLimit(item.ask);
    if (hard) return { verdict: escalation('hard-limit', `Ask involves ${hard}; only the owner decides.`), usage: null };
    if (item.source === 'wait-timeout') {
      const prior = waitTimeoutsFor(item);
      if (prior >= WAIT_TIMEOUT_CAP) return { verdict: escalation('owner-only', `This wait has timed out ${prior + 1} times (attempt cap ${WAIT_TIMEOUT_CAP}); the owner decides what happens next.`), usage: null };
    }
    const ctx = await loadRules();
    const prompt = buildInteractivePrompt({
      source: sourceOf(item), ask: item.ask, digest: await digestText(item), transcriptPath: item.transcriptPath,
      guidancePaths, ...ctx,
    });
    const res = await runJudge({ prompt, source: sourceOf(item) });
    if (res?.status !== 'ok') return { error: `${res?.status ?? 'error'}: ${res?.error ?? ''}` };
    return { verdict: screenFollowupClose(screenWhatsNextClose(screenVerdictHardLimit(res.verdict), item.sessionName), item.sessionName, sourceOf(item)), usage: res.usage ?? null, rules: ctx.rules };
  }

  // The active, in-scope patterns a rule verdict cites; null unless every cited id qualifies. Independent of mode and
  // delivery, so the row records the citation even when nothing was delivered (weekly coverage counts it).
  function citedRules(item, v, rules) {
    if (item.gold) return null;
    if (v.decision !== 'proceed' || v.category !== 'rule' || !v.ruleIds?.length) return null;
    const src = sourceOf(item);
    const hit = v.ruleIds.map((id) => (rules ?? []).find((r) => r.id === id && r.status === 'active' && scopeOf(r).includes(src)));
    return hit.every(Boolean) ? hit : null;
  }

  // The live delivery gate's pattern path: the cited patterns, only in live mode and for a live source.
  function matchedRules(item, v, rules) {
    if (resolvedMode() !== 'live' || !LIVE_SOURCES.has(sourceOf(item))) return null;
    return citedRules(item, v, rules);
  }

  // Delivered answers for a session since the owner last spoke (newest first, stops at the first one the owner answered).
  function answersSinceOwner(item) {
    const mine = [];
    for (const dir of [doneDir, gradedDir]) {
      let files = [];
      try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { continue; }
      for (const f of files) {
        const d = readJson(dir, f);
        if (d?.live && d.sessionName === item.sessionName && LIVE_SOURCES.has(sourceOf(d))) mine.push(d);
      }
    }
    mine.sort((a, b) => b.ts - a.ts);
    let n = 0;
    for (const d of mine) {
      let answered = null;
      try {
        answered = !d.transcriptPath ? null : d.source === 'idle' ? progressedAfter(d.transcriptPath, d.ask) : findAnswer(d.transcriptPath, d.ask);
      } catch { /* count it */ }
      if (answered) break;
      n += 1;
    }
    return n;
  }

  const holdFileFor = (c) => join(holdDir, `live-hold.${String(c).replace(/[^A-Za-z0-9_-]/g, '_')}`);
  const isHeld = (c) => { try { return existsSync(holdFileFor(c)); } catch { return false; } };

  // The live gate (replaces matchedRules() alone): the cited patterns when they all qualify (any source in
  // LIVE_SOURCES), else [] for a pattern-less `proceed` answer to an interactive Your-call stop, else null.
  // Hard limits and escalations never reach it: they are not `proceed` verdicts.
  let usageDeferred = false; // set by deliverable() when the usage gate was the only thing holding a proceed back
  function deliverable(item, v, rules) {
    usageDeferred = false;
    if (v.decision !== 'proceed') return null;
    // Every proceed that is not delivered says why, in the log and in stats().skipped.
    const skip = (reason) => {
      if (reason === 'usage') usageDeferred = true;
      events.push({ at: now(), outcome: 'skipped', reason });
      log({ session: item.sessionName, outcome: 'skipped', reason, category: v.category });
      return null;
    };
    if (resolvedMode() !== 'live') return skip('mode-shadow');
    if (item.gold) return skip('gold');
    if (isHeld(v.category)) return skip('held');
    const src = sourceOf(item);
    if (!LIVE_SOURCES.has(src)) return skip('shadow-source');
    if (isFollowup(item) && resolvedFollowup() !== 'live') return skip(`followup-${resolvedFollowup()}`);
    if (isParking(item.sessionName)) return skip('parking');
    if (declaredWait(item.sessionName)) return skip('declared-wait');
    const parked = parkedRecord(item.sessionName);
    const toParked = parked?.mode === 'idle' && !!writeParkedDirective;
    // A close is a self-terminate directive for a process; a parked session has none, and its record is not the judge's to end.
    if (toParked && isCloseDirective(item, v, isFollowup(item))) return skip('parked-close');
    if (!toParked && !hasSleeper(item.sessionName)) return skip('no-sleeper');
    const matched = matchedRules(item, v, rules);
    if (matched) return matched;
    if (env.STOP_JUDGE_LIVE_ANY === 'off') return skip('kill-switch');
    if (!usageOk()) return skip('usage');
    if (answersSinceOwner(item) >= answerCap) return skip('cap');
    return [];
  }

  // Fixed order: re-stat, receipt (abort if it fails), directive, then the caller records. Returns the row overrides.
  async function deliver(item, v, matched, base) {
    const close = isCloseDirective(item, v, isFollowup(item));
    const patterns = matched.length ? matched.map((r) => `[${r.id}] ${oneLine(r.rule)}`).join('; ') : 'none (judged on the merits)';
    const r = await deliverDirective({
      name: item.sessionName,
      action: close ? 'stop' : 'judge-decision',
      text: directiveText(v, close, matched),
      restat: () => ((item.source === 'idle' ? progressedAfter(item.transcriptPath, item.ask) : findAnswer(item.transcriptPath, item.ask)) ? 'owner-first' : null),
      receipt: () => sendReceipt(`Stop judge answered ${item.sessionName} (${sourceOf(item)}): ${oneLine(v.choice)} — ${oneLine(v.why)}. Pattern: ${patterns}. To override, reply in the session or run /teach-judge; a contradicting reply suspends the pattern.`),
      write: parkedRecord(item.sessionName)?.mode === 'idle' && writeParkedDirective ? writeParkedDirective : writeDirective,
    });
    if (!r.ok) {
      const ownerFirst = isOwnerFirst(r);
      log({ ...base, outcome: 'live-aborted', reason: ownerFirst ? 'owner-first' : `${r.stage}: ${r.reason}` });
      return ownerFirst ? { grade: 'owner-first', skipGrade: true } : {};
    }
    log({ ...base, outcome: 'live-delivered', ruleIds: matched.map((r_) => r_.id) });
    events.push({ at: now(), outcome: 'delivered' });
    return { live: true, matchedRuleIds: matched.map((r_) => r_.id) };
  }

  // Reads a pending item; an unreadable one is logged, counted and moved to done (null).
  function readPending(file) {
    try { return JSON.parse(readFileSync(join(pendingDir, file), 'utf8')); } catch (err) {
      log({ file, outcome: 'unreadable', error: err.message });
      events.push({ at: now(), outcome: 'error' });
      moveToDone(file);
      return null;
    }
  }

  function recordedRow(item, v, d, matchedIds) {
    return {
      session: item.sessionName, source: sourceOf(item), mode: d.live ? 'live' : 'shadow',
      ...(matchedIds.length ? { matched_rule_ids: matchedIds } : {}), ...(d.grade ? { grade: d.grade } : {}),
      question: item.source === 'idle' ? `${IDLE_QUESTION} Last words: ${item.ask}` : item.ask,
      options: item.source === 'ask-question' && Array.isArray(item.options) ? item.options : [],
      topic: v.topic, category: v.category, decided_by: v.decision === 'proceed' ? 'opus' : 'owner',
      answer: moveAnswer(v), why: v.why, ...(v.ruleIds?.length ? { ruleIds: v.ruleIds } : {}),
      ...(item.gold ? { gold: true } : {}), // /teach-judge case: judged blind from the truncated snapshot
    };
  }

  function doneItem(file, item, v, d, matched, id, cited) {
    // The PostToolUse hook may have added ownerAnswer while the judge ran (it was never in the prompt): keep it.
    const fresh = item.source === 'ask-question' ? readJson(pendingDir, file)?.ownerAnswer : null;
    return {
      ...item, ...(fresh ? { ownerAnswer: fresh } : {}), ...(d.live ? { live: true, matchedRuleIds: d.matchedRuleIds } : {}),
      ...(d.skipGrade || item.source === 'wait-timeout' ? { skipGrade: true } : {}), ...(!matched && usageDeferred ? { usageDeferred: true } : {}),
      decisionId: id ?? null, verdict: { decision: v.decision, category: v.category, choice: v.choice, why: v.why, ...cited }, judgedAt: now(),
    };
  }

  function failJudge(file, item, base, error, start) {
    log({ ...base, outcome: 'error', error, latencyMs: now() - start });
    triage({ sessionName: item.sessionName, gate: 'error', latencyMs: now() - start, reason: error });
    events.push({ at: now(), outcome: 'error' });
    moveToDone(file); // one attempt per stop: a broken judge must not loop
  }

  async function deliverTracked(item, v, matched, base) {
    delivering?.begin(item.sessionName);
    try { return await deliver(item, v, matched, base); } finally { delivering?.end(item.sessionName); }
  }

  // matched_rule_ids is the pattern coverage figure: the delivered patterns on a live row, else the qualifying citation.
  function coverageIds(item, v, d, rules) {
    if (d.live && d.matchedRuleIds.length) return d.matchedRuleIds;
    return (citedRules(item, v, rules) ?? []).map((r_) => r_.id);
  }

  // Logs, triages and counts a judged item; returns what the judge cited, qualifying or not.
  function noteJudged(item, v, d, base, id, start, usage) {
    const cited = v.ruleIds?.length ? { ruleIds: v.ruleIds } : {};
    log({ ...base, outcome: 'judged', decision: v.decision, category: v.category, ...cited, decisionId: id ?? null, latencyMs: now() - start, usage });
    triage({ sessionName: item.sessionName, mode: d.live ? 'live' : resolvedMode(), verdict: v.decision, gate: v.category, delivered: !!d.live, latencyMs: now() - start, reason: oneLine(v.why, 300) });
    events.push({ at: now(), outcome: 'judged', decision: v.decision });
    return cited;
  }

  async function judgeOne(file) {
    const start = now();
    const item = readPending(file);
    if (!item) return;
    const base = { file, session: item.sessionName };
    const out = await verdictFor(item).catch((err) => ({ error: err.message }));
    if (out.error) return failJudge(file, item, base, out.error, start);
    const v = out.verdict;
    const matched = deliverable(item, v, out.rules);
    const d = matched ? await deliverTracked(item, v, matched, base) : {};
    const matchedIds = coverageIds(item, v, d, out.rules);
    const id = await recordSafe(record, recordedRow(item, v, d, matchedIds), (m) => log({ ...base, outcome: 'record-failed', error: m }), 'stop-judge');
    const cited = noteJudged(item, v, d, base, id, start, out.usage);
    writeDone(file, doneItem(file, item, v, d, matched, id, cited));
  }

  // Writes the judged item (with the verdict) into done/ and drops the pending file.
  function writeDone(file, data) {
    try {
      mkdirSync(doneDir, { recursive: true });
      writeFileSync(join(doneDir, file), JSON.stringify(data));
      unlinkSync(join(pendingDir, file));
    } catch { moveToDone(file); }
  }

  function moveToGraded(file) {
    try {
      mkdirSync(gradedDir, { recursive: true });
      renameSync(join(doneDir, file), join(gradedDir, file));
    } catch { /* retried next tick */ }
  }

  // Judged items only: error/unreadable items have no verdict and are never graded.
  function doneJudged() {
    let files = [];
    try { files = readdirSync(doneDir).filter((f) => f.endsWith('.json')).sort(); } catch { return []; }
    const out = [];
    for (const f of files) {
      try {
        const data = JSON.parse(readFileSync(join(doneDir, f), 'utf8'));
        if (data?.verdict) out.push({ file: f, data });
      } catch { /* skip */ }
    }
    return out;
  }

  async function modelGrade(item, answer) {
    const res = await runGrade({ prompt: buildGradePrompt({ ask: item.ask, judgeChoice: item.verdict.choice, judgeWhy: item.verdict.why, ownerAnswer: answer.text }) });
    if (res?.status !== 'ok') return { error: `${res?.status ?? 'error'}: ${res?.error ?? ''}` };
    return parseGrade(res.text);
  }

  async function crossCheck(item, answer, base) {
    try {
      const res = await runSecondGrade({ prompt: buildGradePrompt({ ask: item.ask, judgeChoice: item.verdict.choice, judgeWhy: item.verdict.why, ownerAnswer: answer.text }) });
      const g = res?.status === 'ok' ? parseGrade(res.text) : { error: res?.error ?? 'second grade failed' };
      if (g.error) throw new Error(g.error);
      await record({ decision_id: item.decisionId, grade_check: `${g.grade}: ${g.why}` });
      log({ ...base, outcome: 'grade-check', gradeCheck: g.grade });
    } catch (err) { log({ ...base, outcome: 'grade-check-error', error: err.message }); }
  }

  // A live answer the owner contradicted suspends every pattern it used and is graded overridden.
  async function suspendIfOverridden(item, row, answerText) {
    if (!item.live || row.grade !== 'disagree') return;
    if (item.matchedRuleIds?.length) {
      await suspendRules({
        ruleIds: item.matchedRuleIds, reason: `Owner contradicted a live answer in ${item.sessionName}: ${oneLine(answerText)}`,
        decisionId: item.decisionId, session: item.sessionName, question: item.ask,
      });
    }
    await learn({ decision_id: item.decisionId, disagree: true, note: oneLine(answerText, 500) });
    row.grade = 'overridden';
  }

  // After the overridden row is recorded: count it, and hold the category once it reaches the breaker.
  async function noteOverride(item) {
    events.push({ at: now(), outcome: 'overridden' });
    const category = item.verdict?.category;
    if (!category) return;
    // Followup-human overrides are owner quick replies and self-terminate typing, not judge contradictions. Counting
    // them would hold the category for every other session class.
    if (isFollowup(item)) return;
    try {
      mkdirSync(dirname(overridesPath), { recursive: true });
      appendFileSync(overridesPath, JSON.stringify({ at: now(), category, session: item.sessionName }) + '\n');
      const since = now() - 7 * DAY_MS;
      const n = readFileSync(overridesPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((r) => r && r.category === category && r.at > since).length;
      if (n < BREAKER_OVERRIDES || isHeld(category)) return;
      mkdirSync(holdDir, { recursive: true });
      writeFileSync(holdFileFor(category), JSON.stringify({ at: now(), overrides: n }));
      log({ outcome: 'live-hold', category, overrides: n });
      await Promise.resolve(sendReceipt(`Stop judge live answers for category '${category}' are on hold: ${n} overridden in 7 days. Delete ${holdFileFor(category)} to resume.`)).catch(() => {});
    } catch (err) { log({ outcome: 'override-note-failed', error: err.message }); }
  }

  async function failAttempt(file, item, base, outcome, error) {
    const gradeAttempts = (item.gradeAttempts ?? 0) + 1;
    log({ ...base, outcome, error, gradeAttempts });
    if (gradeAttempts >= MAX_GRADE_ATTEMPTS) { moveToGraded(file); return; }
    try { writeFileSync(join(doneDir, file), JSON.stringify({ ...item, gradeAttempts })); } catch { /* best effort */ }
  }

  // Idle rule, no model: an owner message after the stop = continue/owner; a terminate with no message = close.
  async function gradeIdleItem(file, item, base) {
    const outcome = item.transcriptPath ? findIdleOutcome(item.transcriptPath, item.ask) : null;
    let row;
    if (!outcome) {
      if (now() - item.ts <= DAY_MS) return 'deferred';
      row = { decision_id: item.decisionId, grade: 'unanswered' };
    } else {
      const g = gradeIdle(item.verdict, outcome);
      row = { decision_id: item.decisionId, grade: g.grade, grade_why: g.why, owner_answer: outcome.kind === 'message' ? outcome.text : '(session terminated)', owner_answer_at: outcome.at };
    }
    try { await suspendIfOverridden(item, row, row.owner_answer); } catch (err) { return failAttempt(file, item, base, 'suspend-failed', err.message); }
    try { await record(row); } catch (err) { return failAttempt(file, item, base, 'record-failed', err.message); }
    if (row.grade === 'overridden') await noteOverride(item);
    log({ ...base, outcome: 'graded', grade: row.grade });
    events.push({ at: now(), outcome: 'graded' });
    moveToGraded(file);
  }

  // Grades judged stops, oldest first, against the owner's reply; records via decision_id. Never writes to the session.
  // A stop still awaiting an owner reply (under 24 h old) is skipped, not waited on, so it cannot hold up the stops behind it.
  async function gradeOne() {
    const judged = doneJudged();
    for (const j of judged) if (j.data.decisionId == null || j.data.gold || j.data.skipGrade) moveToGraded(j.file); // gold items are compared by the replay step, not graded here
    const candidates = judged.filter((j) => j.data.decisionId != null && !j.data.gold && !j.data.skipGrade).sort((a, b) => (a.data.ts ?? 0) - (b.data.ts ?? 0));
    for (const [i, { file, data }] of candidates.entries()) {
      if (i >= MAX_GRADE_DEFERRALS) return;
      if ((await gradeItem(file, data)) !== 'deferred') return; // one graded (or failed) stop per tick
    }
  }

  // Grades one judged stop. Returns 'deferred' when it still awaits an owner reply, so gradeOne can try the next stop.
  async function gradeItem(file, item) {
    const base = { file, session: item.sessionName, decisionId: item.decisionId };
    if (item.source === 'idle') return gradeIdleItem(file, item, base);
    const answer = item.source === 'ask-question' ? askQuestionAnswer(item) : item.transcriptPath ? findAnswer(item.transcriptPath, item.ask) : null;
    let row;
    let modelGraded = false;
    if (!answer) {
      if (now() - item.ts <= DAY_MS) return 'deferred';
      row = { decision_id: item.decisionId, grade: 'unanswered' };
    } else {
      let g;
      if (item.verdict.decision === 'escalate') g = { grade: 'not-comparable', why: 'judge escalated' };
      else {
        g = await modelGrade(item, answer).catch((err) => ({ error: err.message }));
        modelGraded = !g.error;
      }
      if (g.error) return failAttempt(file, item, base, 'grade-error', g.error);
      row = { decision_id: item.decisionId, grade: g.grade, grade_why: g.why, owner_answer: answer.text, owner_answer_at: answer.at };
    }
    try { await suspendIfOverridden(item, row, answer?.text); } catch (err) { return failAttempt(file, item, base, 'suspend-failed', err.message); }
    try { await record(row); } catch (err) { return failAttempt(file, item, base, 'record-failed', err.message); }
    if (row.grade === 'overridden') await noteOverride(item);
    log({ ...base, outcome: 'graded', grade: row.grade });
    events.push({ at: now(), outcome: 'graded' });
    moveToGraded(file);
    if (modelGraded && random() < sampleRate) await crossCheck(item, answer, base);
  }

  // A proceed held back only by the usage gate is delivered on a later tick once usage is under the cap, unless the
  // owner spoke first (deliver()'s re-stat aborts) or the answer is older than USAGE_RETRY_MS. One attempt per record.
  async function retryUsageDeferred() {
    let files = [];
    try { files = readdirSync(doneDir).filter((f) => f.endsWith('.json')).sort(); } catch { return; }
    for (const f of files) {
      const item = readJson(doneDir, f);
      if (!item?.usageDeferred || item.live) continue;
      const base = { file: f, session: item.sessionName, decisionId: item.decisionId };
      const settle = (extra) => { try { writeFileSync(join(doneDir, f), JSON.stringify({ ...item, usageDeferred: false, ...extra })); } catch { /* retried */ } };
      if (now() - (item.judgedAt ?? item.ts) > USAGE_RETRY_MS) { log({ ...base, outcome: 'usage-deferred-expired' }); settle({}); continue; }
      if (!usageOk()) return; // still closed: wait, quietly
      const v = { ...item.verdict, decision: 'proceed', ruleIds: [] };
      const matched = deliverable(item, v, []);
      if (!matched) { settle({}); continue; } // another gate now holds it (skip already logged)
      const d = await deliver(item, v, matched, base);
      settle(d.live ? { live: true, matchedRuleIds: d.matchedRuleIds } : d.grade ? { skipGrade: true } : {});
      return; // one delivery per tick
    }
  }

  async function sweep() {
    if (resolvedMode() === 'off' || isPaused()) return;
    await retryUsageDeferred().catch(() => {});
    const file = nextPending();
    if (file) await judgeOne(file); // one judge per tick
    await gradeOne(); // and one graded item per tick
  }

  function tick() {
    if (inFlight) return inFlight;
    inFlight = sweep().catch(() => {}).finally(() => { inFlight = null; });
    return inFlight;
  }

  function stats() {
    const recent = events.filter((x) => x.at > now() - HOUR_MS);
    const judged = recent.filter((x) => x.outcome === 'judged');
    let pending = 0;
    try { pending = readdirSync(pendingDir).filter((f) => f.endsWith('.json')).length; } catch { /* none */ }
    const graded = recent.filter((x) => x.outcome === 'graded').length;
    return {
      mode: resolvedMode(), graded, ungraded: doneJudged().length, judged: judged.length, proceed: judged.filter((x) => x.decision === 'proceed').length,
      errors: recent.filter((x) => x.outcome === 'error').length, pending,
      delivered: recent.filter((x) => x.outcome === 'delivered').length,
      skipped: recent.filter((x) => x.outcome === 'skipped').reduce((a, x) => ({ ...a, [x.reason]: (a[x.reason] || 0) + 1 }), {}),
      overridden: recent.filter((x) => x.outcome === 'overridden').length,
    };
  }

  return { tick, stats };
}
