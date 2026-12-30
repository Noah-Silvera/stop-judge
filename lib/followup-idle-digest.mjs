import { openSync, readSync, closeSync, fstatSync } from 'fs';

const DEFAULT_MAX_CHARS = 12000;
const WINDOW_ALL = 1_000_000; // files up to this size are read whole
const HEAD_BYTES = 128 * 1024;
const TAIL_BYTES = 600 * 1024;
const TOOL_LINE_MAX = 280;
const TURN_MAX = 4000;
const ITEM_MAX = 1500;
const MIN_TURN_BUDGET = 60; // below this a clipped turn is noise
// User records the harness injects (keepalive wakes, directives, reminders): never human turns.
// Local-command records (a /rename to "[✅] <name>" on idle, /clear, ...) are not a human turn.
export const HARNESS_RE = /^(Cache keepalive \(idle|Session directive \(|<system-reminder|<task-notification|<local-command-caveat>|<command-name>|<local-command-stdout>)/;
const KEEPALIVE_RE = /^Cache keepalive \(idle/;
const ACK_RE = /^(ok|🕦\uFE0F?)\.?$/iu; // 🕦 is the current reply; "ok" stays for sleepers armed before the change
const MARKERS = [['your-call', /^## ▶ Your call\b/m], ['no-action', /^## ▶ No action needed\b/m],
  ['waiting', /^## ▶ Waiting for background task\b/m]];

function readRange(fd, start, len) {
  const buf = Buffer.alloc(len);
  const n = readSync(fd, buf, 0, len, start);
  return buf.toString('utf8', 0, n);
}

// Returns { text, size }; for big files head + tail with the partial lines at the cuts dropped.
function readWindow(path) {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd);
    if (size <= WINDOW_ALL) return { text: readRange(fd, 0, size), size };
    const head = readRange(fd, 0, HEAD_BYTES);
    const tail = readRange(fd, size - TAIL_BYTES, TAIL_BYTES);
    const headLines = head.slice(0, head.lastIndexOf('\n') + 1);
    const tailLines = tail.slice(tail.indexOf('\n') + 1);
    return { text: headLines + tailLines, size };
  } finally {
    closeSync(fd);
  }
}

function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* partial/corrupt line */ }
  }
  return out;
}

const blocksOf = (rec) => {
  const c = rec?.message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
};
const textOf = (blocks) => blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim();
const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim().slice(0, TOOL_LINE_MAX);

function toolResultLine(block) {
  const c = block.content;
  const s = typeof c === 'string' ? c : Array.isArray(c) ? textOf(c) : '';
  return oneLine(`result: ${s}`);
}

function toolUseLine(block) {
  let input = '';
  try { input = JSON.stringify(block.input ?? {}); } catch { /* ignore */ }
  return oneLine(`${block.name}: ${input}`);
}

function clip(text, max) {
  if (text.length <= max) return text;
  const keepTail = Math.floor(max * 0.75);
  return `${text.slice(0, max - keepTail - 12)} …[cut]… ${text.slice(-keepTail)}`;
}

const isTurnRecord = (rec) => !rec?.isMeta && !rec?.isCompactSummary && (rec?.type === 'user' || rec?.type === 'assistant');

// Visits one user/assistant record; returns true when it was skipped (harness noise, keepalive ack).
function visitRecord(rec, turns, answered, state) {
  const blocks = blocksOf(rec);
  if (rec.type === 'user') return visitUser(rec, blocks, turns, answered, state) === 'skipped';
  if (isKeepaliveAck(blocks, state)) return true;
  visitAssistant(blocks, turns, state);
  return false;
}

// Flattens records into [{role,text}] turns plus the bookkeeping the gates need.
function walk(records) {
  const turns = [];
  const answered = new Set();
  const state = {
    lastRole: null, lastAssistantText: '', humanAfter: 0, lastAt: null, itemText: null, pendingAsk: false,
    lastHumanAt: null, lastToolIds: [], skipOk: false,
  };
  for (const rec of records) {
    if (!isTurnRecord(rec) || visitRecord(rec, turns, answered, state)) continue;
    const at = Date.parse(rec.timestamp);
    if (Number.isFinite(at)) state.lastAt = at;
  }
  state.pendingAsk = state.pendingAsk && !answered.has(state.askId);
  state.pendingToolUse = !state.pendingAsk && state.lastToolIds.some(id => !answered.has(id));
  return { turns, state };
}

function visitUser(rec, blocks, turns, answered, state) {
  for (const b of blocks) {
    if (b?.type !== 'tool_result') continue;
    answered.add(b.tool_use_id);
    turns.push({ role: 'tool', text: toolResultLine(b) });
  }
  const text = textOf(blocks);
  if (!text) return null;
  if (HARNESS_RE.test(text)) {
    state.skipOk = KEEPALIVE_RE.test(text);
    return 'skipped';
  }
  turns.push({ role: 'user', text: clip(text, TURN_MAX) });
  if (state.itemText === null) state.itemText = text;
  state.humanAfter++;
  state.lastRole = 'user';
  const at = Date.parse(rec.timestamp);
  if (Number.isFinite(at)) state.lastHumanAt = at;
  return null;
}

// The assistant's reply to a keepalive wake (bare "🕦" or legacy "ok", possibly thinking-only records first) is not a real turn.
function isKeepaliveAck(blocks, state) {
  if (!state.skipOk) return false;
  if (blocks.some(b => b?.type === 'tool_use')) { state.skipOk = false; return false; }
  const text = textOf(blocks);
  if (!text) return true;
  state.skipOk = false;
  return ACK_RE.test(text);
}

function visitAssistant(blocks, turns, state) {
  state.humanAfter = 0;
  state.lastRole = 'assistant';
  state.pendingAsk = false;
  state.lastToolIds = [];
  const text = textOf(blocks);
  if (text) {
    turns.push({ role: 'assistant', text: clip(text, TURN_MAX) });
    state.lastAssistantText = text;
  }
  for (const b of blocks) {
    if (b?.type !== 'tool_use') continue;
    turns.push({ role: 'tool', text: toolUseLine(b) });
    if (b.id) state.lastToolIds.push(b.id);
    if (b.name === 'AskUserQuestion') { state.pendingAsk = true; state.askId = b.id; }
  }
}

function endMarkerOf(state) {
  if (state.pendingAsk) return 'ask-user-question';
  for (const [name, re] of MARKERS) if (re.test(state.lastAssistantText)) return name;
  return null;
}

// Keeps the first (item) turn plus as many trailing turns as fit in the budget.
function capTurns(turns, maxChars) {
  const first = turns[0]?.role === 'user' ? [{ role: 'user', text: clip(turns[0].text, ITEM_MAX) }] : [];
  const rest = first.length ? turns.slice(1) : turns;
  let budget = maxChars - first.reduce((n, t) => n + t.text.length, 0);
  const kept = [];
  for (let i = rest.length - 1; i >= 0 && budget >= MIN_TURN_BUDGET; i--) {
    const t = rest[i];
    const text = t.text.length > budget ? clip(t.text, budget) : t.text;
    kept.unshift({ role: t.role, text });
    budget -= text.length;
  }
  return [...first, ...kept];
}

// Pure-ish transcript digest for the idle assessor (reads the file, capped).
export async function digestTranscript(jsonlPath, { maxChars = DEFAULT_MAX_CHARS } = {}) {
  const { text, size } = readWindow(jsonlPath);
  const { turns, state } = walk(parseLines(text));
  return {
    itemText: state.itemText ?? '',
    turns: capTurns(turns, maxChars),
    lastRole: state.lastRole,
    lastAssistantText: state.lastAssistantText,
    endMarker: endMarkerOf(state),
    humanTurnsAfterLastAssistant: state.humanAfter,
    lastRecordAt: state.lastAt,
    lastHumanAt: state.lastHumanAt,
    pendingToolUse: state.pendingToolUse,
    size,
  };
}
