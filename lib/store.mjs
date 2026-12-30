// The local decision store: plain files under ~/.claude/state/stop-judge/.
//   decisions.jsonl  one row per judged stop, plus update rows (grade, your answer)
//   rules.json       your approved patterns: [{ id, rule, status: "active", scope_sources: ["interactive-ask"] }]
//   synthesis.md     optional free text added to the prompt
//   learnings.jsonl  your corrections    reports.json  weekly reports
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJsonlSink, readJsonlDecisions } from './decision-sink.mjs';

const home = () => process.env.HOME || os.homedir();
export const stateDir = () => path.join(home(), '.claude', 'state', 'stop-judge');
const file = (name) => path.join(stateDir(), name);
export const decisionsPath = () => process.env.STOP_JUDGE_SINK_PATH || file('decisions.jsonl');

// Where the turn-ending-check plugin logs its verdicts.
export const turnLogPath = () => path.join(
  process.env.TURN_CHECK_STATE_DIR
    || (process.env.RULE_TOOLKIT_STATE_DIR ? path.join(process.env.RULE_TOOLKIT_STATE_DIR, 'turn-ending') : path.join(home(), '.claude', 'state', 'turn-ending')),
  'log.jsonl');

// Files the judge is given as your standing guidance (colon-separated STOP_JUDGE_GUIDANCE).
export const guidancePaths = () => (process.env.STOP_JUDGE_GUIDANCE || path.join(home(), '.claude', 'CLAUDE.md')).split(':').filter(Boolean);

const readJson = (p, fallback) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; } };
const writeJson = (p, value) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `${JSON.stringify(value, null, 2)}\n`); };
const rules = () => { const r = readJson(file('rules.json'), []); return Array.isArray(r) ? r : []; };

const HANDLERS = {
  record: ({ row }) => createJsonlSink(decisionsPath()).record(row),
  judge_context: () => {
    let synthesis = '';
    try { synthesis = fs.readFileSync(file('synthesis.md'), 'utf8'); } catch { /* optional */ }
    const since = Date.now() - 7 * 86_400_000;
    const recent = readJsonlDecisions(decisionsPath())
      .filter((d) => d.feedback_text && Date.parse(d.owner_answer_at ?? d.ts) > since)
      .map((d) => ({ ts: d.owner_answer_at ?? d.ts, source: d.source, question: d.question, correction: d.feedback_text }));
    return { rules: rules(), synthesis, recent_corrections: recent.reverse() };
  },
  report_input: ({ previous_week: previous }) => ({
    decisions: readJsonlDecisions(decisionsPath()).map((d) => ({ ...d, id: d.decision_id })),
    rules: rules(),
    previous: readJson(file('reports.json'), {})[previous] ?? null,
  }),
  record_report: ({ week, payload }) => writeJson(file('reports.json'), { ...readJson(file('reports.json'), {}), [week]: payload }),
  action: (args) => {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.appendFileSync(file('learnings.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), ...args })}\n`);
    return {};
  },
  // Patterns are written by hand in rules.json; nothing proposes them automatically.
  cluster_patterns: () => ({ proposed: 0 }),
  suspend_rule: ({ ruleIds = [] }) => writeJson(file('rules.json'), rules().map((r) => (ruleIds.includes(r.id) ? { ...r, status: 'suspended' } : r))),
};

export async function callStore(operation, args = {}) {
  const handler = HANDLERS[operation];
  if (!handler) throw new Error(`unknown store operation: ${operation}`);
  return handler(args);
}
