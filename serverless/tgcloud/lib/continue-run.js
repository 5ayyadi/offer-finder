// Running one slice of a search for a user who is watching it, and chaining
// background tasks until the run is done, so nobody has to tap ⏩ Continue.
// One invocation is cut off at 30 s and a slice evaluates at most
// CONFIG.run.llmCallsPerSlice listings, so a search with many listings needs
// several slices. The chain is tasks/continueSearch.js enqueueing itself;
// the Continue button remains only as a fallback when enqueueing fails.
import { tasks } from 'sdk';
import { createBudget } from './budget.js';
import { CONFIG } from './config.js';
import { askFeedbackDue } from './feedback.js';
import { formatSummary, plural } from './format.js';
import { sendNewPicks } from './notify.js';
import { runSearchSlice } from './runner.js';
import { services } from './services.js';
import * as store from './store.js';
import { edit, keyboard, send } from './telegram.js';

const MAX_ATTEMPTS = 40; // slices per watched run; the hourly tick takes over after that

// How long to wait before the next slice, by why this one stopped. null: do not
// chain (blocked, kill switch, providers down); the scheduled tick retries.
function chainDelayS(result) {
  switch (result?.stopped) {
    case 'time':
    case 'requests':
      return 30; // pacing for Kleinanzeigen: no sleeping inside an invocation
    case 'llm-budget':
      return 60; // the providers' per-minute budget window
    case 'llm-unavailable':
      return result.busyOnly ? 60 : null;
    case 'network':
      return 120;
    default:
      return null;
  }
}

/**
 * One slice right now, then this user's new picks so far, then either the final
 * summary or the next slice as a background task. → the slice result, or null
 * when another invocation holds the search.
 */
export async function runSliceAndReport({ userId, chatId, searchId, statusMessageId, logId = null, attempt = 0 }) {
  const search = await store.getSearch(searchId);
  if (!search) return null;
  const leased = await store.claimSearch(search.id, CONFIG.run.leaseS);
  let result = null;
  if (leased) {
    try {
      const { run } = CONFIG;
      result = await runSearchSlice(leased, {
        budget: createBudget({ ms: run.inlineSliceMs, requests: run.requestsPerSlice, llmCalls: run.llmCallsPerSlice }),
        llm: services.llm(),
        logId,
      });
    } finally {
      await store.releaseSearch(search.id);
    }
  }
  const fresh = await store.getSearch(search.id);
  const minScore = (await store.subscriptionFor(userId, search.id))?.min_score ?? CONFIG.recommendationThreshold;
  const runLogId = result?.logId ?? fresh.run_state?.log_id ?? null;
  await sendNewPicks({ userId, chatId, search: fresh, minScore, logId: runLogId });

  if (result?.done || !fresh.running) {
    const report = result?.report ?? fresh.run_state?.last ?? {};
    await edit(chatId, statusMessageId, `✅ Search done. ${formatSummary(report, minScore)}`);
    await send(chatId, "🔔 I'll check this search every hour and message you new picks. /searches to manage it.");
    await askFeedbackDue({ userId });
    return result;
  }

  const report = result?.report ?? fresh.run_state?.report;
  const progress = report
    ? `${plural(report.found, 'listing')} found, ${report.evaluated} evaluated so far`
    : 'another check of this search is running right now';
  // Not leased: another invocation is on it; retry after its lease expires.
  const delayS = leased ? chainDelayS(result) : CONFIG.run.leaseS + 5;
  if (delayS !== null && attempt < MAX_ATTEMPTS) {
    try {
      await tasks.enqueue('continueSearch',
        { userId, chatId, searchId: search.id, statusMessageId, attempt: attempt + 1 },
        { delay: delayS });
      await edit(chatId, statusMessageId,
        `⏳ Still working: ${progress}. Picks are sent as soon as they're evaluated, and I'll keep going automatically.`);
      return result;
    } catch (error) {
      console.warn(`chat ${chatId}: could not enqueue continueSearch (${error.message}); falling back to the Continue button`);
    }
  }
  const stopped = result?.stopped === 'blocked' ? ' Kleinanzeigen is refusing requests at the moment.' : '';
  await edit(chatId, statusMessageId,
    `⏳ Still working: ${progress}.${stopped} Picks are sent as soon as they're evaluated. Tap ⏩ Continue to go on now; otherwise the next scheduled check continues.`,
    keyboard([['⏩ Continue', `run:continue:${search.id}`]]));
  return result;
}
