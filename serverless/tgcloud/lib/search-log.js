// search_logs: one row per search run or user search request (docs/LOGGING.md). The row of a
// user's search starts with their first message (status building, collecting the spec
// calls) and becomes the row of the run their 🔎 Search starts; later runs get their own
// (scheduled) rows. A run's row id travels in searches.run_state.log_id across slices.
//
// Logging must never break the bot: every function here catches its own errors, warns,
// and returns null. A null log id (logging failed earlier) makes every call a no-op.
import { clock } from './clock.js';
import * as store from './store.js';

/** Totals of a call list (lib/llm.js records). Unknown tokens and costs stay null; nothing is guessed. */
export function summarize(calls) {
  const sum = (key) => {
    const known = calls.map((call) => call[key]).filter((value) => typeof value === 'number');
    return known.length ? known.reduce((a, b) => a + b, 0) : null;
  };
  // the most-used model among usable answers; on a tie, the one that answered first
  const counts = new Map();
  for (const call of calls.filter((c) => c.json_valid === true)) {
    const key = JSON.stringify([call.provider, call.model]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let top = null;
  for (const [key, n] of counts) if (!top || n > top.n) top = { key, n };
  const [provider, model] = top ? JSON.parse(top.key) : [null, null];
  const validated = calls.filter((call) => call.json_valid !== null && call.json_valid !== undefined);
  return {
    provider,
    model_id: model,
    llm_task_count: calls.filter((call) => call.request === 1).length,
    llm_duration_ms: calls.reduce((total, call) => total + (call.ms ?? 0), 0),
    input_tokens: sum('input_tokens'),
    output_tokens: sum('output_tokens'),
    estimated_cost: sum('cost'),
    json_valid: validated.length ? (validated.every((call) => call.json_valid) ? 1 : 0) : null,
    validation_error: [...calls].reverse().find((call) => call.validation_error)?.validation_error ?? null,
  };
}

/** Wrap a logging step: errors are logged, never thrown; no log id → nothing to do. */
const safe = (name, fn) => async (logId, ...args) => {
  if (!logId) return null;
  try {
    return await fn(logId, ...args);
  } catch (error) {
    console.warn(`search log ${logId}: ${name} failed: ${error.message}`);
    return null;
  }
};

const elapsedSince = (startMs) => Math.max(0, Math.round(clock.ms() - startMs));

/** A user's first message to the spec builder: a building row. → its id, or null */
export async function startConversation(userId, text) {
  try {
    return await store.insertSearchLog({ userId, userQuery: text, kind: 'first_run', status: 'building' });
  } catch (error) {
    console.warn(`search log: starting one for user ${userId} failed: ${error.message}`);
    return null;
  }
}

/** Append LLM request records and recompute the row's totals. */
export const addCalls = safe('adding calls', async (logId, calls = []) => {
  if (calls.length === 0) return;
  const row = await store.getSearchLog(logId);
  if (!row) return;
  const all = [...row.llm_calls, ...calls];
  await store.saveLogCalls(logId, all, summarize(all));
});

/** A further message of the same conversation. */
export const extendQuery = safe('extending the query', (logId, text) => store.appendLogQuery(logId, text));

/** One spec turn: its calls, its duration, and what went wrong if it did. */
export const recordTurn = safe('recording a spec turn', async (logId, { calls = [], startMs, error = null }) => {
  await addCalls(logId, calls);
  await store.addLogTime(logId, elapsedSince(startMs), error);
});

/** The conversation ended without a search of its own (cancel, /new, expiry, already subscribed, a limit). */
export const cancel = safe('cancelling', (logId, reason) => store.cancelSearchLog(logId, reason));

/** 🔎 Search: the conversation's row belongs to this search now (kind first_run or join). */
export const attach = safe('attaching', (logId, { searchId, kind }) =>
  store.attachSearchLog(logId, { searchId, kind, status: kind === 'join' ? 'completed' : 'running' }));

/** A join: picks were sent from the search's earlier results, no run. */
export const completeJoin = safe('completing a join', (logId, { listingsFound = null } = {}) =>
  store.completeSearchLog(logId, { status: 'completed', listingsFound }));

/**
 * A new run of a search starts: on the user's first_run row (logId), or a new scheduled one.
 * → the row id for run_state.log_id, or null
 */
export async function startRun(search, logId = null) {
  if (logId) {
    await safe('starting a run', (id) => store.setLogStatus(id, 'running'))(logId);
    return logId;
  }
  try {
    return await store.insertSearchLog({ searchId: search.id, userQuery: search.spec.query, kind: 'scheduled', status: 'running' });
  } catch (error) {
    console.warn(`search log: starting one for search ${search.id} failed: ${error.message}`);
    return null;
  }
}

// a slice stopped by these is worth noting on the row; time/requests/llm-budget stops are normal
const PROBLEM_STOPS = new Set(['blocked', 'network', 'kill-switch', 'llm-unavailable']);

/**
 * One slice of the run is over: its active time, and its stop reason (a problem goes to
 * `error`) or the unexpected error that ended it (status failed until a later slice succeeds).
 */
export const recordSlice = safe('recording a slice', async (logId, { startMs, stopped = null, message = null, busyOnly = false, error = null }) => {
  const problem = error
    ? `error: ${error.message ?? error}`
    : PROBLEM_STOPS.has(stopped) && !(stopped === 'llm-unavailable' && busyOnly) ? `${stopped}: ${message ?? ''}`.trim() : null;
  await store.addLogTime(logId, elapsedSince(startMs), problem?.slice(0, 500) ?? null);
  if (error) await store.setLogStatus(logId, 'failed');
  else await store.clearLogFailure(logId);
});

/** completed, or partial when the report shows listings or pages that couldn't be handled. */
export function runStatus(report) {
  return report.fetch_failed > 0 || report.evaluation_failed > 0 || report.stopped_reason ? 'partial' : 'completed';
}

/** The run is complete. */
export const finishRun = safe('finishing the run', (logId, report) =>
  store.completeSearchLog(logId, { status: runStatus(report), listingsFound: report.found }));

/** A pick list went out (or didn't): lib/notify.js sendPickList's result. */
export const recordDelivery = safe('recording a delivery', (logId, { sent, outcome, templateProblems = [], error = null }) =>
  store.recordLogDelivery(logId, {
    sent,
    delivered: outcome === 'ok',
    telegramError: error,
    templateValid: templateProblems.length === 0,
    templateError: templateProblems.length ? templateProblems.join('; ').slice(0, 500) : null,
  }));
