// One model call, no tools. Default: the Anthropic Messages API (ANTHROPIC_API_KEY, optional ANTHROPIC_BASE_URL).
// With STOP_JUDGE_LLM_URL set: that OpenAI-compatible chat completions URL (key in STOP_JUDGE_LLM_KEY).
import { LATEST_MODEL_IDS } from './models.mjs';

const MAX_TOKENS = 16000;

// The reply travels as a small JSON envelope so every caller parses one shape -> { text, usage } | { error }.
export function parseHaikuJson(stdout) {
  let parsed;
  try { parsed = JSON.parse(stdout); } catch { return { error: 'unparseable output' }; }
  if (typeof parsed?.result !== 'string' || !parsed.result.trim()) return { error: 'empty result' };
  return { text: parsed.result, usage: parsed.usage };
}

function anthropicRequest({ model, prompt, systemPrompt, effort }) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('set ANTHROPIC_API_KEY, or STOP_JUDGE_LLM_URL for an OpenAI-compatible endpoint');
  // A declined request is retried server-side on a fallback model.
  const fallback = model.startsWith('claude-opus-5-6');
  return {
    url: `${process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'}/v1/messages`,
    headers: {
      'x-api-key': key, 'anthropic-version': '2023-06-01',
      ...(fallback ? { 'anthropic-beta': 'server-side-fallback-2026-07-01' } : {}),
    },
    body: {
      model, max_tokens: MAX_TOKENS, output_config: { effort }, messages: [{ role: 'user', content: prompt }],
      ...(systemPrompt ? { system: systemPrompt } : {}), ...(fallback ? { fallbacks: 'default' } : {}),
    },
    read: (r) => {
      if (r.stop_reason !== 'end_turn' && r.stop_reason !== 'stop_sequence') throw new Error(`stop_reason ${r.stop_reason}`);
      return {
        text: (r.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n'),
        usage: { inputTokens: r.usage?.input_tokens ?? 0, outputTokens: r.usage?.output_tokens ?? 0 },
      };
    },
  };
}

function openAiRequest({ model, prompt, systemPrompt }) {
  const key = process.env.STOP_JUDGE_LLM_KEY;
  return {
    url: process.env.STOP_JUDGE_LLM_URL,
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    body: {
      model, max_tokens: MAX_TOKENS,
      messages: [...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []), { role: 'user', content: prompt }],
    },
    read: (r) => {
      const choice = r.choices?.[0];
      if (choice?.finish_reason === 'length') throw new Error('reply cut off at max_tokens');
      return {
        text: choice?.message?.content ?? '',
        usage: { inputTokens: r.usage?.prompt_tokens ?? 0, outputTokens: r.usage?.completion_tokens ?? 0 },
      };
    },
  };
}

// Resolves { status: 'ok'|'error'|'timeout', ...parseResult fields, error? } and never rejects.
export async function runHaikuOneShot({ prompt, systemPrompt, timeoutMs = 240000, parseResult, model = LATEST_MODEL_IDS.haiku, effort = 'low' }) {
  try {
    const req = (process.env.STOP_JUDGE_LLM_URL ? openAiRequest : anthropicRequest)({ model, prompt, systemPrompt, effort });
    const res = await fetch(req.url, {
      method: 'POST', headers: { 'content-type': 'application/json', ...req.headers }, body: JSON.stringify(req.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { status: 'error', error: `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` };
    const { text, usage } = req.read(await res.json());
    const out = parseResult(JSON.stringify({ result: text, usage }));
    if (!out || out.error) return { status: 'error', error: out?.error || 'unparseable output' };
    return { status: 'ok', ...out };
  } catch (err) {
    return { status: err.name === 'TimeoutError' ? 'timeout' : 'error', error: err.message };
  }
}
