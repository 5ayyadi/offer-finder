// Settings that aren't secret. Secrets (API keys, admin ids) are in lib/secrets.js.

const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/openai/';
const GROQ = 'https://api.groq.com/openai/v1';

export const CONFIG = {
  // A listing scoring at least this (0-100), with no hard fail and no requirements
  // mismatch, is a pick. Each subscription starts with this as its min_score.
  recommendationThreshold: 70,
  // Distance around each named place when the user gives none.
  defaultRadiusKm: 20,
  // Follow-up questions before the spec builder must propose a search.
  maxQuestions: 3,
  // How often a shared search is re-run (while it has active subscribers). The tick
  // only decides which searches are due; this is the actual cadence.
  searchIntervalS: 3600,

  // Per-user limits (the bot is open to everyone). Admins have none. Whoever hits one is
  // told to message `contact` (a Telegram username) for more.
  contact: 'NichtAli',
  caps: {
    activeSubscriptions: 3,
    newSearchesPerDay: 1,
    specCallsPerDay: 30,
  },

  // LLM fallback chain (lib/llm.js), tried in this order. `key` names the export in
  // lib/secrets.js; a provider without a key is skipped. `rpm` is our own per-minute
  // budget for it (free-tier limits: AI Studio quota page 2026-10-17; Groq's free tier
  // is bound by 8K tokens/minute, ~2.5K per evaluation, hence rpm 3). `mode`:
  // json_schema (strict structured output), json_object (schema in the prompt) or
  // prompt (no response_format at all). `paid` providers only run with allowPaid.
  // Model ids move: run `npm run probe:llm` after changing them.
  llmChain: [
    // Order from the model comparison on 14 labelled listings (eval/results/2026-10-17.md).
    // Gemma 4 (500/503, slow) and OpenRouter's free models (429/timeouts) failed it and are
    // left out; re-test them with `npm run probe:llm` before adding them back.
    { id: 'gemini-3.5-flash-lite', baseUrl: GEMINI, model: 'gemini-3.5-flash-lite', key: 'GEMINI_API_KEY', mode: 'json_schema', rpm: 15 },
    { id: 'gemini-3.1-flash-lite', baseUrl: GEMINI, model: 'gemini-3.1-flash-lite', key: 'GEMINI_API_KEY', mode: 'json_schema', rpm: 15 },
    { id: 'groq-gpt-oss-120b', baseUrl: GROQ, model: 'openai/gpt-oss-120b', key: 'GROQ_API_KEY', mode: 'json_schema', rpm: 3 },
    // excellent but slow (~6 s) and only 20 requests a day on the free tier
    { id: 'gemini-3-flash', baseUrl: GEMINI, model: 'gemini-3-flash-preview', key: 'GEMINI_API_KEY', mode: 'json_schema', rpm: 4 },
    { id: 'groq-gpt-oss-20b', baseUrl: GROQ, model: 'openai/gpt-oss-20b', key: 'GROQ_API_KEY', mode: 'json_schema', rpm: 3 },
    { id: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', model: 'gpt-oss-120b', key: 'CEREBRAS_API_KEY', mode: 'json_schema', rpm: 5, paid: true },
  ],
  // One invocation is cut off at 30 s (gate G2), so work runs in budgeted, resumable
  // slices. Nothing new is started without enough time left for it: a failing
  // Kleinanzeigen request takes ~5 s; Gemini answers in 1.5–3 s (p95 in the model
  // comparison), slower fallbacks up to ~12 s, so the last call ends well before 30 s.
  run: {
    sliceMs: 18_000, // a tick's working time
    inlineSliceMs: 18_000, // the slice right after 🔎 Search, or a ⏩ Continue
    minRequestMs: 6_000,
    minLlmMs: 6_000,
    requestsPerSlice: 15, // Kleinanzeigen requests (no sleeping: pacing comes from small slices)
    llmCallsPerSlice: 8,
    maxConsecutiveFailures: 3, // bad answers in a row = being blocked: stop and alert
    maxFetchAttempts: 3, // network errors on one listing before giving up on it
    leaseS: 60, // a claimed search belongs to one invocation for this long
  },
  killSwitch: false, // true stops all Kleinanzeigen requests (also: admin /kill on)
  // The scheduler: cron-job.org makes this bot (@ticker_scheduler_bot) send "/tick" to ours
  // every 15 min (Bot-to-Bot Communication Mode on both bots). Bot ids can't be spoofed.
  tickerBotId: 8684208856,
  alertEveryS: 3600, // the same kind of admin alert at most this often

  llm: {
    allowPaid: false,
    rateLimitCooldownS: 60, // a 429 without a retry hint
    transientCooldownS: 60, // 5xx, network errors
    dailyQuotaCooldownS: 4 * 3600, // the provider's daily quota is used up
    badConfigCooldownS: 6 * 3600, // 401/403/404: bad key or retired model; admins are alerted
  },
};
