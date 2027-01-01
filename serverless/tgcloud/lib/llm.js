// The LLM fallback chain: OpenAI-compatible chat completions, providers tried in
// CONFIG.llmChain order until one returns output that passes the caller's parse().
//
// Per provider, state lives in the llm_usage table so every invocation shares it:
// a per-minute request budget (claimed atomically, so concurrent invocations stay
// under the free-tier RPM) and a cooldown after rate limits and errors. Nothing
// ever sleeps (the isolate can't): a busy or cooling provider is skipped.
import { db, fetch } from 'sdk';
import { sql } from 'sdk/db';
import { clock } from './clock.js';
import { CONFIG } from './config.js';
import * as secrets from './secrets.js';

export class LlmUnavailable extends Error {
  constructor(reasons, calls = []) {
    super(`no LLM provider could answer: ${reasons.join('; ') || 'none configured'}`);
    this.reasons = reasons;
    this.calls = calls; // the requests that were made (see callRecord)
  }
}

const FENCE = /^\s*```(?:json)?\s*|\s*```\s*$/g;

// --- shared provider state --------------------------------------------------------------

/** Take one request from the provider's budget for this minute. null = go ahead, else why not. */
async function claim(provider) {
  const now = clock.now();
  const minute = now - (now % 60);
  await db.run(sql`INSERT INTO llm_usage (provider) VALUES (${provider.id}) ON CONFLICT (provider) DO NOTHING`);
  const { rows } = await db.run(sql`
    UPDATE llm_usage SET window_count = CASE WHEN window_start = ${minute} THEN window_count + 1 ELSE 1 END, window_start = ${minute}
    WHERE provider = ${provider.id} AND cooldown_until <= ${now} AND (window_start <> ${minute} OR window_count < ${provider.rpm})
    RETURNING provider`);
  if (rows.length === 1) return null;
  const state = await db.get(sql`SELECT cooldown_until, reason FROM llm_usage WHERE provider = ${provider.id}`);
  return state.cooldown_until > now ? `cooling down (${state.reason})` : 'request budget for this minute used up';
}

/** A retry on the same provider is one more request against its budget. */
const countExtraRequest = (provider) => db.run(sql`UPDATE llm_usage SET window_count = window_count + 1 WHERE provider = ${provider.id}`);

const coolDown = (provider, seconds, reason) =>
  db.run(sql`UPDATE llm_usage SET cooldown_until = ${clock.now() + seconds}, reason = ${reason} WHERE provider = ${provider.id}`);

// --- one provider -----------------------------------------------------------------------------

function requestBody(provider, mode, { system, user, schema }) {
  const body = { model: provider.model };
  let systemPrompt = system;
  if (mode === 'json_schema') {
    body.response_format = { type: 'json_schema', json_schema: { name: 'response', schema, strict: true } };
  } else {
    systemPrompt = `${system}\n\nReply with one JSON object matching this JSON schema:\n${JSON.stringify(schema)}`;
    if (mode === 'json_object') body.response_format = { type: 'json_object' };
  }
  body.messages = [{ role: 'system', content: systemPrompt }, { role: 'user', content: user }];
  return body;
}

/** One HTTP request to a provider, timed (ms). Every request of the chain goes through here. */
async function post(provider, key, body) {
  const started = clock.ms();
  const ms = () => Math.round(clock.ms() - started);
  try {
    const res = await fetch(`${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, text, ms: ms() };
  } catch (error) {
    return { networkError: error.message, ms: ms() };
  }
}

/** Seconds to wait, from a Retry-After header (seconds or date) or Gemini's RetryInfo.retryDelay. */
function retryAfterS(res) {
  const header = res.headers?.get('retry-after');
  if (header) {
    const seconds = /^\d+(\.\d+)?$/.test(header.trim()) ? Number(header) : (Date.parse(header) - clock.now() * 1000) / 1000;
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds);
  }
  const delay = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(res.text);
  return delay ? Math.ceil(Number(delay[1])) : null;
}

/** What a non-200 answer means for this provider: { error, cooldownS?, problem? }. */
function classify(res) {
  const error = `HTTP ${res.status}: ${res.text.slice(0, 200).replace(/\s+/g, ' ')}`;
  const { llm } = CONFIG;
  if (res.status === 429) {
    const daily = /quota_exceeded|PerDay|per day|daily/i.test(res.text);
    return { error, cooldownS: daily ? llm.dailyQuotaCooldownS : (retryAfterS(res) ?? llm.rateLimitCooldownS) };
  }
  if ([401, 403, 404].includes(res.status)) return { error, cooldownS: llm.badConfigCooldownS, problem: true };
  if (res.status >= 500) return { error, cooldownS: retryAfterS(res) ?? llm.transientCooldownS };
  return { error }; // another 4xx: this request, not the provider
}

function readOutput(envelope, parse) {
  if (envelope === null) throw new Error('response is not JSON');
  const content = envelope.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('no message content');
  const raw = JSON.parse(content.replace(FENCE, ''));
  return { raw, value: parse(raw) };
}

function parseEnvelope(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const tokenCount = (n) => (Number.isInteger(n) && n >= 0 ? n : null);

/**
 * Token usage as the provider reported it (null when it didn't). Cost: the provider's own
 * figure (OpenRouter's usage.cost), else from a configured `price` per million tokens,
 * else null: free tiers have no price, and nothing is guessed.
 */
function usageOf(envelope, provider) {
  const usage = envelope?.usage;
  const input = tokenCount(usage?.prompt_tokens);
  const output = tokenCount(usage?.completion_tokens);
  let cost = typeof usage?.cost === 'number' && Number.isFinite(usage.cost) ? usage.cost : null;
  if (cost === null && provider.price && input !== null && output !== null) {
    cost = (input * provider.price.inputPerMTok + output * provider.price.outputPerMTok) / 1e6;
  }
  return { input_tokens: input, output_tokens: output, cost };
}

/** One request as search_logs.llm_calls stores it. `request` is numbered by the chain. */
const callRecord = (provider, request, res, fields) => ({
  task: request.task ?? null,
  provider: provider.id,
  model: provider.model,
  request: null,
  at: clock.now(),
  ms: res.ms,
  ok: res.status === 200,
  http_status: res.status ?? null,
  error: null,
  json_valid: null,
  validation_error: null,
  input_tokens: null,
  output_tokens: null,
  cost: null,
  ...fields,
});

/**
 * Up to three requests to one provider, with no shared state (also used by the
 * model comparison): a strict-schema 400 is retried once as json_object, and
 * invalid output once more. → { value, raw, requests, calls } or
 * { error, status?, cooldownS?, problem?, requests, calls }; calls: one record per request.
 * onRetry runs before every request after the first.
 */
export async function askProvider(provider, key, request, onRetry = async () => {}) {
  let mode = provider.mode;
  let invalidRetries = 1;
  const calls = [];
  for (let requests = 1; ; requests++) {
    if (requests > 1) await onRetry();
    const res = await post(provider, key, requestBody(provider, mode, request));
    if (res.networkError) {
      const error = `network: ${res.networkError}`;
      calls.push(callRecord(provider, request, res, { error }));
      return { error, cooldownS: CONFIG.llm.transientCooldownS, requests, calls };
    }
    if (res.status === 200) {
      // the API answered: whether the output is usable is a separate question (json_valid)
      const envelope = parseEnvelope(res.text);
      const usage = usageOf(envelope, provider);
      try {
        const output = readOutput(envelope, request.parse);
        calls.push(callRecord(provider, request, res, { ...usage, json_valid: true }));
        return { ...output, requests, calls };
      } catch (error) {
        calls.push(callRecord(provider, request, res, { ...usage, json_valid: false, validation_error: error.message.slice(0, 300) }));
        if (invalidRetries-- > 0) continue;
        return { error: `invalid output: ${error.message}`, requests, calls };
      }
    }
    const outcome = classify(res);
    calls.push(callRecord(provider, request, res, { error: outcome.error }));
    if (res.status === 400 && mode === 'json_schema') {
      mode = 'json_object';
      continue;
    }
    return { ...outcome, status: res.status, requests, calls };
  }
}

// --- the chain -----------------------------------------------------------------------------------

/**
 * options: chain (provider list), keys (name → key; default lib/secrets.js), allowPaid,
 * onProblem({ provider, status, error }) for answers that need a person (bad key, retired model).
 */
export function createLlm({ chain = CONFIG.llmChain, keys = secrets, allowPaid = CONFIG.llm.allowPaid, onProblem = () => {} } = {}) {
  return {
    /**
     * request: { task, system, user, schema, parse } → { value, raw, provider, model, calls };
     * throws LlmUnavailable (with .calls). calls: a record of every HTTP request made, in order.
     */
    async complete(request) {
      const reasons = [];
      const calls = [];
      const numbered = () => calls.map((call, i) => ({ ...call, request: i + 1 }));
      for (const provider of chain) {
        const key = keys[provider.key];
        if (!key || (provider.paid && !allowPaid)) continue;
        const busy = await claim(provider);
        if (busy) {
          reasons.push(`${provider.id}: ${busy}`);
          continue;
        }
        const result = await askProvider(provider, key, request, () => countExtraRequest(provider));
        calls.push(...result.calls);
        if ('value' in result) return { value: result.value, raw: result.raw, provider: provider.id, model: provider.model, calls: numbered() };

        reasons.push(`${provider.id}: ${result.error}`);
        console.warn(`llm ${provider.id}: ${result.error}`);
        if (result.cooldownS) await coolDown(provider, result.cooldownS, result.error.slice(0, 120));
        if (result.problem) await onProblem({ provider: provider.id, status: result.status, error: result.error });
      }
      throw new LlmUnavailable(reasons, numbered());
    },
  };
}
