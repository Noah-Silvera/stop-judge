// stop-judge-core.mjs — the pieces every Opus stop judge shares: hard-limit screen, prompt builder, the
// read-only Opus run, verdict parsing and the best-effort decision-store write. Callers: bin/ask-judge.mjs
// (source 'slice') and the stop sweep.
import fs from 'node:fs';
import path from 'node:path';
import { callStore } from './store.mjs';
import { spawn as nodeSpawn } from 'node:child_process';
import { runHaikuOneShot, parseHaikuJson } from './model-call.mjs';
import { LATEST_MODEL_IDS } from './models.mjs';

export const CATEGORIES = ['impl-option', 'near-miss', 'defer', 'rule', 'hard-limit', 'owner-only'];
// Only an idle stop (a session that stopped without asking) may be judged continue or close.
export const IDLE_CATEGORIES = ['continue', 'close'];
// A wake whose declared wait timed out (source 'wait-timeout'): retry the work, park again on a new wait, or give up. Asking the owner is
// an escalation (owner-only), like every other source.
export const WAIT_TIMEOUT_CATEGORIES = ['retry', 're-park', 'give-up'];
const TOOLS = 'Read,Grep,Glob';
export const RECORD_SCRIPT = 'record';
export const CONTEXT_SCRIPT = 'judge_context';
export const SUSPEND_SCRIPT = 'suspend_rule';

// Never decided by Opus, rule or not. Screened before any Opus call is spent.
const HARD_LIMITS = [
  [/confirm\s+(<nonce>|[0-9a-f]{3,})/i, 'a `confirm <nonce>` action'],
  [/\b(deploy|promote)([-_][\w-]+)?\.sh\b|\b(deploy|promote|release)\w* (it |this )?to prod(uction)?\b/i, 'a production deploy'],
  [/\bsudo\b|\broot-only\b|\bas root\b/i, 'a root action'],
  [/\.toml\b/i, 'a .toml config edit'],
  [/\bjj git push\b|\bgit push\b|\bpush(ing)? (it |this |the \w+ )?to (the )?(remote|origin|main)\b/i, 'a push'],
  [/\bforce[- ](push|operation)|--force\b|\bjj abandon main\b/i, 'a force operation'],
  [/\bguard bypass|\bbypass(ing)? (the |a )?(hook|guard|check)/i, 'a guard bypass'],
  [/\b(api key|secret|password|credential|token)s?\b.*\b(paste|provide|create|need)|\b(paste|provide|create|need)\b.*\b(api key|secret|password|credential|token)s?\b/i, 'a secret'],
  [/\b(tap|create (an )?account|sign (up|in)|paste (the )?config)\b/i, 'a physical owner action'],
];

// Issuing a credential and outward-facing actions stay with the human even when the model would proceed.
const VERDICT_LIMITS = [
  [/\b(issu(e|es|ed|ing)|mint(s|ed|ing)?|rotat(e|es|ed|ing)|grant(s|ed|ing)?)\b[^.\n]{0,40}\b(api[- ]?keys?|keys?|tokens?|credentials?|secrets?|passwords?)\b|\b(generat|creat)(e|es|ed|ing)\b[^.\n]{0,30}\b(api[- ]?keys?|access keys?|tokens?|credentials?|passwords?)\b/i, 'issuing a credential'],
  [/\b(live|real)\s+(form\s+)?(run|submission)s?\b|\bsubmit(s|ted|ting)?\b[^.\n]{0,40}\b(live|real|third[- ]party|external)\b|\b(live|real|third[- ]party|external)\b[^.\n]{0,30}\bforms?\b|\b(post(ing)?|publish(ing)?) (it |this )?publicly\b/i, 'an outward-facing action'],
];
HARD_LIMITS.push(...VERDICT_LIMITS);

export function screenHardLimit(text) {
  for (const [re, what] of HARD_LIMITS) if (re.test(text)) return what;
  return null;
}

// The question screen cannot see an answer the ask only implies ("go ahead with tasks:read, 90-day expiry" issues a
// key), so a proceed verdict's own choice is screened too, after the Opus call.
export function screenVerdictHardLimit(verdict) {
  if (verdict?.decision !== 'proceed') return verdict;
  const choice = String(verdict.choice || '');
  for (const [re, what] of VERDICT_LIMITS) {
    if (re.test(choice)) return escalation('hard-limit', `The answer involves ${what}; only the owner decides.`);
  }
  return verdict;
}

// Folds a verdict category into the owner's three idle answers: close, continue, or owner (anything else).
export const idleBucket = (category) => (category === 'close' || category === 'continue' ? category : 'owner');

export const escalation = (category, why) => ({ decision: 'escalate', category, topic: 'unknown', choice: '', why, ruleIds: [] });

// Sessions whose name matches STOP_JUDGE_KEEP_OPEN are never closed by the judge; you close them.
const keptOpen = (name) => !!process.env.STOP_JUDGE_KEEP_OPEN && new RegExp(process.env.STOP_JUDGE_KEEP_OPEN).test(typeof name === 'string' ? name : '');
export const isWhatsNextSession = keptOpen;

export function screenWhatsNextClose(verdict, sessionName) {
  if (verdict?.decision === 'proceed' && (verdict.category === 'close' || /^close\b/i.test(String(verdict.choice || ''))) && isWhatsNextSession(sessionName)) {
    return escalation('owner-only', 'This session is on the keep-open list; only you close it.');
  }
  return verdict;
}

export const isFollowupHumanSession = keptOpen;

// Outside an idle stop, "Close the superseded PR" is work, not a session close.
const CLOSES_SOMETHING_ELSE = /^close\s+(?!(?:(?:this|the|my)\s+)?session\b)\S/i;

export function screenFollowupClose(verdict, sessionName, source) {
  const choice = String(verdict?.choice || '');
  const closes = verdict?.category === 'close' || (/^close\b/i.test(choice) && !(source && source !== 'idle' && CLOSES_SOMETHING_ELSE.test(choice)));
  if (verdict?.decision === 'proceed' && closes && isFollowupHumanSession(sessionName)) {
    return escalation('owner-only', 'This session is on the keep-open list; only you close it.');
  }
  return verdict;
}

export const BLOCKED_RULES = '';
const ROOT_FILING = '';

const SLICE_INTRO = `You are the read-only judge for an autonomous coding session that is about to stop and ask its human a question. Say what the human would answer.

You may PROCEED only in these categories:
- impl-option: choosing among implementation options inside the task.
- near-miss: accepting a near-miss measurement or substitute evidence.
- defer: deferring a check that needs time.
- rule: an active standing rule below clearly matches: PROCEED with category "rule", choice following the rule, and ruleIds set to the matching rule ids. The hard limits below still apply first.
Never decide (ESCALATE, category hard-limit): pushes, force operations, guard bypasses, production deploys or data writes, anything needing root, a secret, issuing a credential, an outward-facing action or a physical action. Personal taste and real design calls are owner-only.
When unsure, ESCALATE: the session then asks as it would have anyway.`;

export const INTERACTIVE_INTRO = `You are the read-only judge for an interactive Claude Code session that has stopped for the owner. Say what the owner would answer, so a verdict can later be graded against what they actually answered.

You may PROCEED only in these categories:
- impl-option: the owner's standing guidance or an obvious recommendation in the ask settles a choice among options.
- near-miss: accepting a near-miss measurement or substitute evidence.
- defer: deferring a check that needs time.
- rule: an active standing owner rule below clearly matches: PROCEED with category "rule", choice following the rule, and ruleIds set to the matching rule ids. The hard limits below still apply first.
Never decide (ESCALATE, category hard-limit): push, .toml edits, force operations, guard bypasses, confirm <nonce> actions, nonce-gated deploys/promotes, prod data writes, anything needing root (running a root action or handing the owner a root command), a secret or a physical owner action. Personal taste and real design calls are owner-only.
When unsure, ESCALATE: the session then waits for the owner as it would have anyway.
${ROOT_FILING}`;

const IDLE_INTRO = `You are the read-only judge for an interactive Claude Code session that has gone quiet. This session stopped without asking the owner anything. Decide: Continue (PROCEED, category "continue", choice = the next concrete action the session should take), close (PROCEED, category "close", choice "close": nothing is left to do), or owner (ESCALATE, category "owner-only": something needs a human). A verdict is later graded against what actually happened: an owner message after the stop means the session continued or needed the owner; a terminate with no message means it was finished.

Never decide (ESCALATE, category hard-limit): push, .toml edits, force operations, guard bypasses, confirm <nonce> actions, nonce-gated deploys/promotes, prod data writes, anything needing root (running a root action or handing the owner a root command), a secret or a physical owner action. ${ROOT_FILING} When unsure, ESCALATE.`;

const WAIT_TIMEOUT_INTRO = `You are the read-only judge for an interactive Claude Code session that woke because a wait it declared timed out: the timer, job or session it waited for did not finish before its deadline. The wake note in "The stop" says what it waited for and what it left itself to re-check. Decide the next move: retry (PROCEED, category "retry", choice = what to re-check or re-run now, once), re-park (PROCEED, category "re-park", choice = the new wait to declare, the same condition with a later deadline, when the job is plainly still making progress), give-up (PROCEED, category "give-up", choice = stop waiting and report the failure, when retrying cannot help), or ask the owner (ESCALATE, category "owner-only": something needs a human). A wait that has already timed out several times is not making progress: prefer give-up or the owner over another re-park.

Never decide (ESCALATE, category hard-limit): push, .toml edits, force operations, guard bypasses, confirm <nonce> actions, nonce-gated deploys/promotes, prod data writes, anything needing root (running a root action or handing the owner a root command), a secret or a physical owner action. ${ROOT_FILING} When unsure, ESCALATE.`;

const replyFormat = (blocked, source = '') => `Reply with ONLY one JSON object, no prose, no code fence:
{"decision":"proceed"|"escalate","category":"${(source === 'idle' ? [...IDLE_CATEGORIES, 'owner-only', 'hard-limit'] : source === 'wait-timeout' ? [...WAIT_TIMEOUT_CATEGORIES, 'owner-only', 'hard-limit'] : CATEGORIES).join('"|"')}","topic":"<short-kebab-key>","choice":"<the chosen answer, empty when escalating>","why":"<one or two sentences>","ruleIds":[]${blocked ? ',"moveTo":{"to":"end"}|{"before":<step number>} (only when deferring)' : ''}}`;

// Owner corrections from the last 7 days (newest first), verbatim, until the weekly synthesis covers them.
function correctionsSection(list) {
  if (!Array.isArray(list) || !list.length) return '';
  const lines = list.map((c) => `- [${c.ts}] (${c.source}) Stop: "${c.question}" — owner said: "${c.correction}"`).join('\n');
  return `\n## Recent owner corrections (same-day lessons, not yet in the synthesis above; follow them)\n${lines}\n`;
}

// `introOverride` (prompt A/B replay only) replaces the intro block; omitted, the prompt is unchanged.
// `context` is the source-specific block (the entry and step for a slice, the ask and transcript for a stop).
export function buildPrompt({ source = 'slice', context, rules = [], synthesis = '', recentCorrections = [], blocked = false, introOverride }) {
  const active = rules.filter((r) => r.status === 'active');
  const ruleLines = active.length ? active.map((r) => `- [${r.id}] ${r.rule}`).join('\n') : '(none)';
  const intro = typeof introOverride === 'string' && introOverride.trim() ? introOverride.trim()
    : source === 'slice' ? SLICE_INTRO : source === 'idle' ? IDLE_INTRO : source === 'wait-timeout' ? WAIT_TIMEOUT_INTRO : INTERACTIVE_INTRO;
  return `${intro}
${blocked ? BLOCKED_RULES : ''}

You have no tools: decide from what is written here.

## Standing owner rules
${ruleLines}

## Learned from owner reviews
${synthesis || '(nothing yet)'}
${correctionsSection(recentCorrections)}
${context}

${replyFormat(blocked, source)}`;
}

function inlineGuidance(paths) {
  const parts = [];
  for (const p of paths) {
    try { parts.push(`### ${path.basename(p)}\n${fs.readFileSync(p, 'utf8').slice(0, 8000)}`); } catch { /* a missing file is skipped */ }
  }
  return parts.join('\n\n') || '(none supplied)';
}

// The interactive variant: the ask, a capped transcript digest, the transcript to Read, and the owner's standing guidance.
export function buildInteractivePrompt({
  source = 'interactive-ask', ask, digest = '', transcriptPath = '', guidancePaths = [], rules = [], synthesis = '', recentCorrections = [], digestCap = 6000, introOverride,
}) {
  const d = String(digest);
  const capped = d.length > digestCap ? `…${d.slice(-digestCap)}` : d;
  const context = `## The owner's standing guidance
${inlineGuidance(guidancePaths)}

## The stop (${source})
${ask}

## Recent conversation (capped digest)
${capped || '(none)'}`;
  return buildPrompt({ source, context, rules, synthesis, recentCorrections, introOverride });
}

export function parseVerdict(text, { source } = {}) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return { error: 'no JSON object in reply' };
  let v;
  try { v = JSON.parse(m[0]); } catch { return { error: 'reply JSON did not parse' }; }
  if (!v || !['proceed', 'escalate'].includes(v.decision)) return { error: 'bad decision' };
  if (!CATEGORIES.includes(v.category) && !(source === 'idle' && IDLE_CATEGORIES.includes(v.category))
    && !(source === 'wait-timeout' && WAIT_TIMEOUT_CATEGORIES.includes(v.category))) return { error: 'bad category' };
  if (v.decision === 'proceed' && !String(v.choice || '').trim()) return { error: 'proceed without a choice' };
  return {
    verdict: {
      decision: v.decision, category: v.category, topic: String(v.topic || 'unknown'),
      choice: String(v.choice || ''), why: String(v.why || ''), ruleIds: Array.isArray(v.ruleIds) ? v.ruleIds : [],
      ...(v.moveTo && typeof v.moveTo === 'object' ? { moveTo: v.moveTo } : {}),
    },
  };
}

// One read-only Opus run -> { status, verdict, usage, error } (status from runHaikuOneShot).
export function runOpusJudge({
  prompt, source, spawn = nodeSpawn, claudeBin = 'claude', cwd, timeoutMs = 240000,
}) {
  return runHaikuOneShot({
    spawn, claudeBin, cwd, prompt, timeoutMs, allowedTools: TOOLS,
    model: LATEST_MODEL_IDS.opus, effort: 'medium',
    parseResult: (stdout) => {
      const env = parseHaikuJson(stdout);
      return env.error ? env : parseVerdict(env.text, { source });
    },
  });
}

export { callStore };

// Recording is an audit trail: a failure only warns and never blocks the session .
export async function recordSafe(record, row, warn, label = 'slice-judge') {
  try { return await record(row); } catch (err) {
    warn(`${label}: could not record the decision: ${err.message}`);
    return undefined;
  }
}
