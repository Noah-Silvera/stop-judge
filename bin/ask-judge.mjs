// ask-judge.mjs: an agent asks the judge before it stops for its human. The judge can only unblock: anything that is
// not a clear "proceed" (timeout, error, bad reply, hard limit) exits non-zero. Set ONESHOT_JUDGE=live.
// Exit codes: 0 proceed, 5 escalate, 6 error/timeout/unparseable (treat as escalate).
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { locate, listSteps, sectionText } from '../lib/plan-stub.mjs';
import { defaultRoot } from '../lib/plan-stub.mjs';
import {
  screenHardLimit, screenVerdictHardLimit, parseVerdict, escalation, buildPrompt as buildCorePrompt, runOpusJudge, recordSafe, callStore,
  RECORD_SCRIPT, CONTEXT_SCRIPT,
} from '../lib/stop-judge-core.mjs';
import { sinkFromEnv } from '../lib/decision-sink.mjs';

const defaultSink = () => sinkFromEnv(process.env);

export { screenHardLimit, parseVerdict, callStore };
export const EXIT = { PROCEED: 0, ESCALATE: 5, ERROR: 6 };
// One-shot mode: at most this many proceeds per session (counted from logs/slice-judge/), then the owner decides.
export const ONESHOT_CAP = 3;
const TASK_CAP = 2048;

const slug = (s) => s.toLowerCase().replace(/^idea:\s*/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

// The slice-specific context block: the entry, the step, the session's question, options and findings.
const sliceContext = ({ sectionMd, stepText, step, question, options, findings }) => `## The entry
${sectionMd}

## The step being executed (step ${step})
${stepText}

## The session's question
${question}

## Options
${JSON.stringify(options ?? [])}

## What the session found
${findings || '(nothing supplied)'}`;

// The one-shot context when there is no plan entry: the head of the session's own prompt, then the ask.
const oneshotContext = ({ taskText, question, options, findings }) => `## The one-shot session's task (first part of its prompt)
${String(taskText || '(not supplied)').slice(0, TASK_CAP)}

## The session's question
${question}

## Options
${JSON.stringify(options ?? [])}

## What the session found
${findings || '(nothing supplied)'}`;

export function buildPrompt({ sectionMd, stepText, step, question, options, findings, taskText, rules = [], synthesis = '', blocked = false }) {
  const context = step === undefined ? oneshotContext({ taskText, question, options, findings }) : sliceContext({ sectionMd, stepText, step, question, options, findings });
  return buildCorePrompt({ source: 'slice', context, rules, synthesis, blocked });
}

// Proceeds already granted to this session, counted from the per-call logs.
export function countProceeds(root, session) {
  if (!session) return 0;
  const dir = path.join(root, 'logs', 'slice-judge');
  let n = 0;
  try {
    for (const f of fs.readdirSync(dir)) {
      try {
        const r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (r.session === session && r.exit === EXIT.PROCEED) n += 1;
      } catch { /* an unreadable log never counts */ }
    }
  } catch { /* no log dir yet */ }
  return n;
}

const launcherUsageOk = async () => true;

// A blocked-step verdict may only defer to a valid spot or escalate; anything else is an escalation.
export function checkBlockedVerdict(v, step, steps) {
  if (v.decision === 'escalate') return v;
  if (v.category !== 'defer' || v.choice !== 'defer') return escalation('owner-only', `Blocked-step verdicts may only defer or escalate (got ${v.category}/${v.choice}).`);
  const m = v.moveTo;
  const open = (n) => Number.isInteger(n) && n > step && n <= steps.length && !steps[n - 1].checked;
  if (m?.to === 'end' && m.before === undefined) return v;
  if (m && m.to === undefined && open(m.before)) return v;
  return escalation('owner-only', `Blocked-step defer has no valid target (${JSON.stringify(m)}): ${v.why}`);
}

const moveAnswer = (m) => (m?.to === 'end' ? 'defer → end' : `defer → before step ${m?.before}`);

function writeLog(root, heading, step, record) {
  try {
    const dir = path.join(root, 'logs', 'slice-judge');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${heading ? `${slug(heading)}-s${step ?? 0}` : `oneshot-${slug(record.session || 'anon') || 'anon'}`}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    return file;
  } catch {
    return null; // a logging failure never blocks the session
  }
}

export async function recordOwner({ decisionId, answer, note = '', call = callStore, warn = console.warn }) {
  return recordSafe(
    () => call(RECORD_SCRIPT, { row: { decision_id: decisionId, decided_by: 'owner', answer, owner_note: note } }),
    undefined, warn,
  );
}

export async function judge({
  heading, step, question, options = [], findings = '', root = defaultRoot(),
  spawn = nodeSpawn, claudeBin = 'claude', timeoutMs = 240000,
  session = process.env.CLAUDE_SESSION_NAME || '', warn = console.warn,
  record = (row) => defaultSink().record(row),
  blocked = false,
  loadContext = () => callStore(CONTEXT_SCRIPT, {}),
  source = 'slice', taskText = '', mode = process.env.ONESHOT_JUDGE, usageOk = launcherUsageOk,
}) {
  const oneshot = source === 'oneshot';
  const shadow = oneshot && mode === 'shadow';
  const finish = async (exit, verdict, extra = {}) => {
    const logFile = writeLog(root, heading, step, { ts: new Date().toISOString(), heading, step, session, source: oneshot ? 'oneshot-ask' : 'slice', question, options, exit, verdict, ...extra });
    const proceed = exit === EXIT.PROCEED || (shadow && verdict.decision === 'proceed');
    const decisionId = await recordSafe(record, {
      session, heading: heading ?? '', step: step ?? 0, source: oneshot ? 'oneshot-ask' : 'slice', ...(shadow ? { mode: 'shadow' } : {}),
      question, options, topic: verdict.topic, category: verdict.category,
      decided_by: proceed ? 'opus' : 'owner', answer: proceed ? (verdict.moveTo ? moveAnswer(verdict.moveTo) : verdict.choice) : '', why: verdict.why,
      ...(verdict.ruleIds?.length ? { ruleIds: verdict.ruleIds } : {}),
    }, warn);
    // The log is written before the row exists, so stamp the decision id back for the close handler's receipts.
    if (logFile && decisionId !== undefined) {
      try { fs.writeFileSync(logFile, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(logFile, 'utf8')), decisionId }, null, 2)}\n`); } catch { /* best effort */ }
    }
    return { exit, verdict, logFile, decisionId };
  };

  // Off is the default, and an unknown value reads as off: no model call, the session asks the owner as before.
  if (oneshot && !['shadow', 'live'].includes(mode)) {
    return { exit: EXIT.ESCALATE, verdict: escalation('owner-only', 'ONESHOT_JUDGE is off.'), logFile: null, decisionId: undefined };
  }

  // Blocked mode only reorders: a blocked step's own `confirm <nonce>` wording is not the judge doing it.
  const hard = blocked ? null : screenHardLimit(`${question}\n${JSON.stringify(options)}`);
  if (hard) return await finish(EXIT.ESCALATE, escalation('hard-limit', `Question involves ${hard}; only the owner decides.`));

  if (oneshot) {
    if (countProceeds(root, session) >= ONESHOT_CAP) return await finish(EXIT.ESCALATE, escalation('owner-only', 'cap'));
    if (!(await usageOk())) return await finish(EXIT.ERROR, escalation('owner-only', 'usage is over the cap; not spending an Opus call'));
  }

  let ctx = { rules: [], synthesis: '' };
  try {
    const c = await loadContext();
    ctx = { rules: Array.isArray(c?.rules) ? c.rules : [], synthesis: String(c?.synthesis ?? '') };
  } catch (err) {
    warn(`ask-judge: could not load rules/synthesis, continuing without: ${err.message}`);
  }

  const extra = {};
  let prompt;
  let steps = [];
  let entry = 'ok';
  let sectionMd = '(the entry no longer resolves; judge on the question and findings alone)';
  try {
    if (!heading) throw new Error('no heading');
    const loc = locate('__root__', heading, root);
    steps = listSteps(loc.text.split('\n'), loc.section);
    sectionMd = sectionText(loc.text, loc.section);
  } catch (err) {
    if (heading) {
      entry = 'missing';
      warn(`ask-judge: could not load the entry, judging on question and findings: ${err.message}`);
    } else {
      entry = 'none'; // a one-shot ask with no plan entry: the task text is the context
    }
  }
  prompt = buildPrompt({
    sectionMd, stepText: steps[step - 1]?.text ?? '(unknown step)', step: heading ? step ?? 0 : undefined, question, options, findings, taskText, blocked, ...ctx,
  });
  if (entry === 'missing') extra.entry = entry;

  const res = await runOpusJudge({ spawn, claudeBin, cwd: root, prompt, timeoutMs });
  if (res.status !== 'ok') return await finish(EXIT.ERROR, escalation('owner-only', `Judge ${res.status}: ${res.error}`), extra);
  const verdict = blocked ? checkBlockedVerdict(res.verdict, step, steps) : screenVerdictHardLimit(res.verdict);
  // Shadow mode records what the judge would have done but never lets the session act on it.
  return await finish(verdict.decision === 'proceed' && !shadow ? EXIT.PROCEED : EXIT.ESCALATE, verdict, { ...extra, usage: res.usage });
}

function parseCli(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--blocked') { a.blocked = 'true'; i -= 1; continue; }
    a[argv[i].replace(/^--/, '')] = argv[i + 1];
  }
  return a;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === 'record-owner') {
  const a = parseCli(process.argv.slice(3));
  if (!a['decision-id'] || !a.answer) {
    console.error('usage: ask-judge.mjs record-owner --decision-id <id> --answer … [--note …]');
    process.exit(2);
  }
  const id = await recordOwner({ decisionId: Number(a['decision-id']), answer: a.answer, note: a.note });
  console.error(id ? `ask-judge: recorded owner answer on decision ${id}` : 'ask-judge: owner answer NOT recorded (warning above)');
  process.exit(0);
} else if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = parseCli(process.argv.slice(2));
  const oneshot = true;
  if ((!oneshot && (!a.heading || !a.step)) || !a.question) {
    console.error('usage: ask-judge.mjs --question <text> [--options \'<json>\'] [--findings-file <path>] [--task-file <path>]');
    process.exit(2);
  }
  let options = [];
  try { options = a.options ? JSON.parse(a.options) : []; } catch { /* treated as no options */ }
  let findings = '';
  try { if (a['findings-file']) findings = fs.readFileSync(a['findings-file'], 'utf8'); } catch { /* findings are optional */ }
  let taskText = '';
  try { if (a['task-file']) taskText = fs.readFileSync(a['task-file'], 'utf8'); } catch { /* the task file is optional */ }
  const r = await judge({
    heading: a.heading, step: a.step ? Number(a.step) : undefined, question: a.question, options, findings, blocked: a.blocked === 'true',
    ...(oneshot ? { source: 'oneshot', taskText } : {}),
  });
  console.log(JSON.stringify({ ...r.verdict, decisionId: r.decisionId }));
  const v = r.verdict;
  console.error(r.exit === EXIT.PROCEED
    ? `ask-judge: PROCEED (${v.category}): ${v.choice} — ${v.why}`
    : `ask-judge: ${r.exit === EXIT.ERROR ? 'ERROR, ask the owner' : 'ESCALATE, ask the owner'} (${v.category}): ${v.why}`);
  process.exit(r.exit);
}
