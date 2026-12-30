import { readFileSync } from 'fs';
import { HARNESS_RE } from './followup-idle-digest.mjs';

const GRADES = new Set(['agree', 'partial', 'disagree', 'not-comparable']);

const textOfContent = (c) => {
  if (typeof c === 'string') return c.trim();
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
};

const isoOrNull = (ts) => {
  const t = Date.parse(ts);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

function readRecords(path) {
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* partial line */ }
  }
  return out;
}

// Records following the last assistant record that contains the ask text ([] when the ask is not found).
function recordsAfterAsk(transcriptPath, ask) {
  const recs = readRecords(transcriptPath);
  let idx = -1;
  recs.forEach((r, i) => { if (r?.type === 'assistant' && textOfContent(r.message?.content).includes(ask)) idx = i; });
  return idx < 0 ? [] : recs.slice(idx + 1);
}

// Text of a real human user record, else null (harness, meta, compact-summary and non-user records).
function ownerText(r) {
  if (r?.type !== 'user' || r.isMeta || r.isCompactSummary) return null;
  const text = textOfContent(r.message?.content);
  return text && !HARNESS_RE.test(text) ? text : null;
}

// Owner answer = first real human turn after the last assistant record containing the ask text.
export function findOwnerAnswer(transcriptPath, ask) {
  if (!ask) return null;
  const after = recordsAfterAsk(transcriptPath, ask);
  for (const r of after) {
    const text = ownerText(r);
    if (text) return { text, at: isoOrNull(r.timestamp) };
  }
  return null;
}

export function buildGradePrompt({ ask, judgeChoice, judgeWhy, ownerAnswer }) {
  return `You grade an automated judge against the human owner. A coding session stopped and asked the owner a question. The judge wrote down what it would have answered; the owner then replied.

QUESTION ASKED:
${ask}

JUDGE'S CHOICE: ${judgeChoice || '(none)'}
JUDGE'S REASON: ${judgeWhy || '(none)'}

OWNER'S ACTUAL REPLY:
${ownerAnswer}

Grade how well the judge's choice matches what the owner chose:
- agree: the owner chose the same thing.
- partial: the owner chose mostly the same thing but changed or added a material condition.
- disagree: the owner chose something different.
- not-comparable: the owner redirected, or answered a different question than the one asked.

Reply with ONLY one JSON object on one line: {"grade":"agree|partial|disagree|not-comparable","why":"<one short line>"}`;
}

// -> { grade, why } | { error }
export function parseGrade(text) {
  const m = String(text ?? '').match(/\{[\s\S]*\}/);
  if (!m) return { error: 'no JSON object in grade reply' };
  let o;
  try { o = JSON.parse(m[0]); } catch { return { error: 'unparseable grade JSON' }; }
  if (!GRADES.has(o?.grade)) return { error: `bad grade: ${o?.grade}` };
  const why = typeof o.why === 'string' ? o.why.replace(/\s+/g, ' ').trim() : '';
  if (!why) return { error: 'missing why' };
  return { grade: o.grade, why };
}

const SELF_TERMINATE_RE = /self-terminate/i;
const isTerminateUse = (r) => r?.type === 'assistant' && Array.isArray(r.message?.content)
  && r.message.content.some((b) => b?.type === 'tool_use' && b.name === 'Skill' && SELF_TERMINATE_RE.test(String(b.input?.skill ?? '')));

// What happened after an idle stop: the first owner message ({kind:'message'}) or a self-terminate with no message
// before it ({kind:'terminate'}), else null. `after` counts conversational records following the stop.
export function findIdleOutcome(transcriptPath, ask) {
  if (!ask) return null;
  for (const r of recordsAfterAsk(transcriptPath, ask)) {
    if (isTerminateUse(r)) return { kind: 'terminate', at: isoOrNull(r.timestamp) };
    const text = ownerText(r);
    if (!text) continue;
    if (SELF_TERMINATE_RE.test(text)) return { kind: 'terminate', at: isoOrNull(r.timestamp) };
    return { kind: 'message', text, at: isoOrNull(r.timestamp) };
  }
  return null;
}

// True when a real conversational turn (not a harness record) follows the idle stop: the session moved on.
export function progressedAfter(transcriptPath, ask) {
  const recs = readRecords(transcriptPath);
  let idx = -1;
  recs.forEach((r, i) => { if (r?.type === 'assistant' && textOfContent(r.message?.content).includes(ask)) idx = i; });
  if (idx < 0) return false;
  return recs.slice(idx + 1).some((r) => {
    if (r?.type === 'assistant') return true;
    if (r?.type !== 'user' || r.isMeta || r.isCompactSummary) return false;
    const text = textOfContent(r.message?.content);
    return Boolean(text) && !HARNESS_RE.test(text);
  });
}

// Idle grading rule (deterministic, no model): an owner message after the stop = continue/owner was right;
// a terminate with no message = close was right.
export function gradeIdle(verdict, outcome) {
  const closed = verdict.category === 'close';
  if (outcome.kind === 'message') {
    return closed
      ? { grade: 'disagree', why: 'the owner sent a message after the stop, so the session was not finished' }
      : { grade: 'agree', why: 'the owner sent a message after the stop' };
  }
  return closed
    ? { grade: 'agree', why: 'the session was terminated with no owner message' }
    : { grade: 'disagree', why: 'the session was terminated with no owner message, so nothing was left to do' };
}
