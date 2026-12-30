// Smoke test: needs Node only. No model is called and nothing outside a temporary HOME is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fresh = () => {
  const env = { ...process.env, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'sj-smoke-')) };
  for (const k of Object.keys(env)) if (/^(STOP_JUDGE|ONESHOT|ANTHROPIC|CLAUDE)/.test(k)) delete env[k];
  return env;
};
const bin = (script, args, env) => spawnSync(process.execPath, [path.join(ROOT, 'bin', script), ...args], { env, cwd: env.HOME, encoding: 'utf8' });

test('every library module loads', async () => {
  for (const f of fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.mjs'))) {
    await import(pathToFileURL(path.join(ROOT, 'lib', f)).href);
  }
});

test('a pass with no queued stops does nothing and succeeds', () => {
  const r = bin('stop-judge.mjs', [], fresh());
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /0 judged/);
});

test('a hard-limit ask goes to the human without a model call', () => {
  // The model URL is unreachable, so a call would end as an error (6), not as an escalation (5).
  const env = { ...fresh(), ONESHOT_JUDGE: 'live', STOP_JUDGE_LLM_URL: 'http://127.0.0.1:1/v1/chat/completions' };
  const r = bin('ask-judge.mjs', ['--question', 'May I git push now?'], env);
  assert.equal(r.status, 5, `${r.stdout}${r.stderr}`);
});
