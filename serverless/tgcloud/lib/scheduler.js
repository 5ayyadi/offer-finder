// One tick of the periodic checker (endpoints/tick, triggered from outside: there
// is no cron on the platform). Within the invocation's budget it leases due searches
// one at a time and runs a slice of each, then sends whatever picks are waiting.
// A search is due when its interval has passed and someone actively follows it, or
// while a run of it is in flight. Users whose first run a tick finished are then asked
// to rate it.
import { alertAdmins } from './admin.js';
import { createBudget } from './budget.js';
import { CONFIG } from './config.js';
import { askFeedbackDue } from './feedback.js';
import { notifyPending } from './notify.js';
import { runSearchSlice } from './runner.js';
import { services } from './services.js';
import * as store from './store.js';

export async function tick({ llm, budget }) {
  const slices = [];
  while (budget.timeLeft() > CONFIG.run.minRequestMs) {
    const [search] = await store.claimDueSearches(1, CONFIG.run.leaseS);
    if (!search) break;
    let result;
    try {
      result = await runSearchSlice(search, { budget, llm });
    } finally {
      await store.releaseSearch(search.id);
    }
    slices.push({ search: search.id, done: result.done, stopped: result.stopped ?? null });
    console.info(`search ${search.id}: ${result.done ? 'run finished' : `stopped (${result.stopped})`}`);
    if (result.stopped === 'blocked') await alertAdmins('blocked', `⚠️ ${result.message}. Runs continue on later ticks.`);
    // every provider just being out of its per-minute budget is normal load, not an alert
    if (result.stopped === 'llm-unavailable' && !result.busyOnly) {
      await alertAdmins('llm', `⚠️ No LLM could evaluate listings: ${result.message.slice(0, 600)}`);
    }
    if (!result.done) break; // out of budget, or a problem that the next search would hit too
  }
  const notified = await notifyPending({ budget });
  const askedForFeedback = budget.timeLeft() > 2000 ? await askFeedbackDue() : 0;
  return { slices, notified, askedForFeedback };
}

/** One tick with the standard budget and the app's LLM chain (ticker bot, endpoint, admin /tick). */
export function runTick() {
  const { run } = CONFIG;
  return tick({ llm: services.llm(), budget: createBudget({ ms: run.sliceMs, requests: run.requestsPerSlice, llmCalls: run.llmCallsPerSlice }) });
}
