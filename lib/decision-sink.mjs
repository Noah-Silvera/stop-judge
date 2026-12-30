// decision-sink.mjs — where the stop judge writes its decision records. A sink is { kind, record(row) -> id }.
//   jsonl        the default: one JSON object per line; a row carrying a decision_id updates that decision
//   suggestions  adapter that hands each row to the AI-suggestions framework's `slice-decisions` module
// A row with `decision_id` (grade check, owner answer) is an update; any other row is a new decision.
import fs from 'node:fs';
import path from 'node:path';

// Every line is either a decision (first line for its id) or an update merged over it by readJsonlDecisions.
export function readJsonlDecisions(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return []; }
  const byId = new Map();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    byId.set(o.decision_id, { ...(byId.get(o.decision_id) ?? {}), ...o });
  }
  return [...byId.values()];
}

export function createJsonlSink(file, { now = Date.now } = {}) {
  const lastId = () => fs.existsSync(file) ? readJsonlDecisions(file).reduce((m, d) => Math.max(m, Number(d.decision_id) || 0), 0) : 0;
  return {
    kind: 'jsonl',
    async record(row) {
      const isUpdate = row.decision_id !== undefined && row.decision_id !== null;
      const id = isUpdate ? row.decision_id : lastId() + 1;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `${JSON.stringify({ ...(isUpdate ? {} : { ts: new Date(now()).toISOString() }), ...row, decision_id: id })}\n`);
      return id;
    },
  };
}

// `submit({ module, row })` is the suggestions framework's entry point; its return value is the decision id.
export function createSuggestionsSink({ submit }) {
  return { kind: 'suggestions', record: (row) => submit({ module: 'slice-decisions', row }) };
}

// STOP_JUDGE_SINK = jsonl (default) (path in STOP_JUDGE_SINK_PATH) | suggestions (needs deps.submit).
export function sinkFromEnv(env = process.env, deps = {}) {
  const kind = env.STOP_JUDGE_SINK || 'jsonl';
  if (kind === 'jsonl') return createJsonlSink(env.STOP_JUDGE_SINK_PATH || path.join(env.HOME || '.', '.claude', 'state', 'stop-judge', 'decisions.jsonl'));
  if (kind === 'suggestions') {
    if (!deps.submit) throw new Error('STOP_JUDGE_SINK=suggestions needs a submit function');
    return createSuggestionsSink({ submit: deps.submit });
  }
  throw new Error(`unknown STOP_JUDGE_SINK: ${kind}`);
}
