#!/usr/bin/env node
// stop-judge.mjs: judges the stops the turn-ending hook queued, and grades earlier ones against your replies.
//   node bin/stop-judge.mjs             one pass (at most one stop judged and one graded)
//   node bin/stop-judge.mjs --watch 60  a pass every 60 seconds until stopped
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStopJudgeSweep } from '../lib/stop-judge-sweep.mjs';
import { createJsonlSink, createSuggestionsSink } from '../lib/decision-sink.mjs';
import { decisionsPath } from '../lib/store.mjs';

// STOP_JUDGE_SUGGESTIONS_MODULE: a module exporting submit({ module, row }). Every row is kept locally first.
async function buildRecord() {
  const local = createJsonlSink(decisionsPath());
  const modulePath = process.env.STOP_JUDGE_SUGGESTIONS_MODULE;
  if (!modulePath) return local.record;
  const { submit } = await import(pathToFileURL(path.resolve(modulePath)).href);
  const adapter = createSuggestionsSink({ submit });
  return async (row) => {
    const id = await local.record(row);
    try { await adapter.record({ ...row, decision_id: id }); } catch (err) { console.error(`stop-judge: suggestions adapter failed: ${err.message}`); }
    return id;
  };
}

const args = process.argv.slice(2);
const at = args.indexOf('--watch');
const every = at >= 0 ? Number(args[at + 1] ?? 60) : 0;
if (at >= 0 && !(every > 0)) { console.error('usage: stop-judge.mjs [--watch <seconds>]'); process.exit(2); }

const sweep = createStopJudgeSweep({ record: await buildRecord() });
for (;;) {
  await sweep.tick();
  if (!every) break;
  await new Promise((r) => setTimeout(r, every * 1000));
}
const s = sweep.stats();
console.log(`stop-judge: ${s.judged} judged, ${s.graded} graded, ${s.errors} error(s), ${s.pending} waiting (see ~/.claude/state/stop-judge/judge.log)`);
if (s.errors) process.exitCode = 1;
