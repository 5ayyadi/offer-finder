// The dialogue that turns a wish into a confirmed search, and what happens on
// 🔎 Search: subscribe (joining a shared search if one exists), then either send the
// shared search's recent picks right away or run its first slice inline.
// State lives in the conversations table: every update is a separate invocation.
// The conversation's search_logs row (conversations.log_id, lib/search-log.js) collects
// the spec calls and becomes the row of the run its 🔎 Search starts (or a join).
import { isAdmin } from './admin.js';
import { createBudget } from './budget.js';
import { CONFIG } from './config.js';
import { clock } from './clock.js';
import { askFeedbackDue } from './feedback.js';
import { formatSummary, plural } from './format.js';
import { sendNewPicks, sendSearchPicks } from './notify.js';
import { runSearchSlice } from './runner.js';
import * as searchLog from './search-log.js';
import { CapError, isRecent, subscribeToSpec } from './searches.js';
import { services } from './services.js';
import { describe, logLine, nextTurn, placesText } from './spec.js';
import * as store from './store.js';
import { ago, edit, editButtons, keyboard, send, typing } from './telegram.js';
import { limitText, newSearches } from './texts.js';

const MAX_HISTORY = 20;

const proposalKeyboard = keyboard([['🔎 Search', 'spec:search'], ['✏️ Change', 'spec:change'], ['✖️ Cancel', 'spec:cancel']]);

function failureText(error) {
  if (error.cause?.reasons) return 'The AI service is busy right now, so I couldn\'t build the search. Please try again in a minute.';
  return "Sorry, I couldn't turn that into a search. Could you rephrase it?";
}

export async function onText(user, chatId, text) {
  const conv = await store.getConversation(chatId);
  await searchLog.cancel(conv.expired_log_id, 'conversation expired');
  if (conv.pending_spec) {
    // typed instead of pressing a button: a change request to the proposal
    conv.history.push({ role: 'assistant', text: `Proposed search:\n${describe(conv.pending_spec)}` });
    conv.pending_spec = null;
  }
  if (!isAdmin(user.tg_id) && !(await store.takeDailyAllowance(user.tg_id, 'spec_calls', CONFIG.caps.specCallsPerDay))) {
    await send(chatId, limitText(`You've reached today's limit of ${CONFIG.caps.specCallsPerDay} messages to the AI. Please try again tomorrow; your searches keep running.`));
    return;
  }
  conv.history.push({ role: 'user', text });
  conv.history = conv.history.slice(-MAX_HISTORY);
  if (conv.log_id) await searchLog.extendQuery(conv.log_id, text);
  else conv.log_id = await searchLog.startConversation(user.tg_id, text);
  await typing(chatId);

  const startMs = clock.ms();
  let turn;
  try {
    turn = await nextTurn(conv.history, services.llm(), { maxQuestions: CONFIG.maxQuestions, defaultRadiusKm: CONFIG.defaultRadiusKm });
  } catch (error) {
    console.warn(`chat ${chatId}: ${error.message}`);
    await searchLog.recordTurn(conv.log_id, { calls: error.calls, startMs, error: `spec: ${error.message}`.slice(0, 500) });
    conv.history.pop();
    await store.saveConversation(chatId, conv);
    await send(chatId, failureText(error));
    return;
  }

  await searchLog.recordTurn(conv.log_id, { calls: turn.calls, startMs });
  if (turn.question) {
    conv.history.push({ role: 'assistant', text: turn.question });
    await store.saveConversation(chatId, conv);
    await send(chatId, turn.question);
    return;
  }
  console.info(`chat ${chatId}: proposed ${logLine(turn.spec)}`);
  conv.pending_spec = turn.spec;
  await store.saveConversation(chatId, conv);
  const question = conv.edit_of ? 'Update your search to this?' : 'Search Kleinanzeigen for this?';
  await send(chatId, `${describe(turn.spec)}\n\n${question}`, { reply_markup: proposalKeyboard });
}

/** /start, /new, /cancel: forget the conversation; a row still building is closed with `reason`. */
export async function dropConversation(chatId, reason) {
  const conv = await store.getConversation(chatId);
  await searchLog.cancel(conv.log_id ?? conv.expired_log_id, reason);
  await store.clearConversation(chatId);
}

/** Start editing a subscription: the conversation begins from its current search. */
export async function startEdit(chatId, subscription) {
  const previous = await store.getConversation(chatId);
  await searchLog.cancel(previous.log_id ?? previous.expired_log_id, 'replaced by an edit');
  await store.saveConversation(chatId, {
    history: [{ role: 'assistant', text: `Current search:\n${describe(subscription.spec)}` }],
    pending_spec: null,
    edit_of: subscription.id,
  });
  await send(chatId, '✏️ What should I change? For example "up to 900 €", "also around Frankfurt" or "within 50 km".');
}

/** The buttons under a proposal: spec:search | spec:change | spec:cancel */
export async function onSpecButton(user, chatId, messageId, action) {
  const conv = await store.getConversation(chatId);
  if (!conv.pending_spec) {
    await send(chatId, "That proposal has expired. Tell me again what you're looking for.");
    return;
  }
  await editButtons(chatId, messageId, null);
  if (action === 'change') {
    conv.history.push({ role: 'assistant', text: `Proposed search:\n${describe(conv.pending_spec)}` });
    conv.pending_spec = null;
    await store.saveConversation(chatId, conv);
    await send(chatId, 'What should I change?');
    return;
  }
  await store.clearConversation(chatId);
  if (action === 'cancel') {
    await searchLog.cancel(conv.log_id, 'cancelled by the user');
    await send(chatId, 'Cancelled.');
    return;
  }
  await confirm(user, chatId, conv);
}

async function confirm(user, chatId, conv) {
  const spec = conv.pending_spec;
  const logId = conv.log_id;
  let result;
  try {
    result = await subscribeToSpec({ user, chatId, spec, replacing: conv.edit_of });
  } catch (error) {
    if (!(error instanceof CapError)) throw error;
    await searchLog.cancel(logId, `limit: ${error.kind}`);
    await send(chatId, limitText(error.kind === 'subscriptions'
      ? `You already have ${CONFIG.caps.activeSubscriptions} active searches, the maximum. Pause or delete one in /searches first.`
      : `You've created ${newSearches(CONFIG.caps.newSearchesPerDay)} today, the daily limit. Please try again tomorrow.`));
    return;
  }
  const { search, outcome } = result;
  if (conv.edit_of) {
    const old = await store.getSubscription(user.tg_id, conv.edit_of);
    if (old && old.search_id !== search.id) await store.deleteSubscription(user.tg_id, old.id);
  }
  console.info(`chat ${chatId}: ${outcome} search ${search.id}`);
  if (outcome === 'already') {
    await searchLog.cancel(logId, 'already subscribed');
    await send(chatId, conv.edit_of ? 'Nothing changed: that is the search you already have.' : 'You already follow this search. /searches shows it.');
    return;
  }

  const minScore = CONFIG.recommendationThreshold;
  if (!search.running && isRecent(search)) {
    await searchLog.attach(logId, { searchId: search.id, kind: 'join' });
    await send(chatId, `✅ Subscribed. This search is shared and was checked ${ago(clock.now() - search.last_run_at)}, so here are its picks right away.`);
    if ((await sendSearchPicks({ userId: user.tg_id, chatId, search, minScore, logId })) === 0) {
      await send(chatId, "Nothing worth a look so far. I'll check every hour and message you when something good shows up.");
    }
    await searchLog.completeJoin(logId, { listingsFound: search.run_state?.last?.found ?? null });
    await askFeedbackDue({ userId: user.tg_id });
    return;
  }

  // a run of this shared search is in flight: this user joins it (its row is the run's), no run of their own
  const joinsRun = search.running === 1;
  await searchLog.attach(logId, { searchId: search.id, kind: joinsRun ? 'join' : 'first_run' });
  if (joinsRun) await searchLog.completeJoin(logId);
  const status = await send(chatId, `🔎 Searching Kleinanzeigen for "${search.spec.query}" · ${placesText(search.spec)}…`);
  await runInline(user, chatId, search, status.message_id, joinsRun ? null : logId);
}

/**
 * One slice of a search's run right now, in this invocation (after 🔎 Search, or ⏩ Continue),
 * then this user's new picks so far. The status message says how far the run is; while
 * it isn't done it carries a ⏩ Continue button, so finishing never depends on the scheduler.
 */
async function runInline(user, chatId, search, statusMessageId, logId = null) {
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
  const minScore = (await store.subscriptionFor(user.tg_id, search.id))?.min_score ?? CONFIG.recommendationThreshold;
  const runLogId = result?.logId ?? (await store.getSearch(search.id)).run_state?.log_id ?? null;
  await sendNewPicks({ userId: user.tg_id, chatId, search, minScore, logId: runLogId });

  if (result?.done) {
    await edit(chatId, statusMessageId, `✅ Search done. ${formatSummary(result.report, minScore)}`);
    await send(chatId, "🔔 I'll check this search every hour and message you new picks. /searches to manage it.");
    await askFeedbackDue({ userId: user.tg_id });
    return;
  }
  const report = result?.report ?? (await store.getSearch(search.id)).run_state?.report;
  const progress = leased && report
    ? `${plural(report.found, 'listing')} found, ${report.evaluated} evaluated so far`
    : 'another check of this search is running right now';
  const stopped = result?.stopped === 'blocked' ? ' Kleinanzeigen is refusing requests at the moment.' : '';
  await edit(chatId, statusMessageId,
    `⏳ Still working: ${progress}.${stopped} Picks are sent as soon as they're evaluated. Tap ⏩ Continue to go on now; otherwise the next scheduled check continues.`,
    keyboard([['⏩ Continue', `run:continue:${search.id}`]]));
}

/** The ⏩ Continue button: run:continue:<search id>, for a subscriber of that search. */
export async function onContinue(user, chatId, messageId, searchId) {
  const sub = await store.subscriptionFor(user.tg_id, searchId);
  if (!sub) {
    await send(chatId, 'That search was not found (maybe deleted). /searches shows your current ones.');
    return;
  }
  const search = await store.getSearch(searchId);
  if (!search.running) {
    await edit(chatId, messageId, `✅ Search done. ${formatSummary(search.run_state?.last ?? {}, sub.min_score)}`);
    await sendNewPicks({ userId: user.tg_id, chatId, search, minScore: sub.min_score, logId: search.run_state?.log_id ?? null });
    await askFeedbackDue({ userId: user.tg_id });
    return;
  }
  await edit(chatId, messageId, `🔎 Continuing "${search.spec.query}"…`);
  await runInline(user, chatId, search, messageId);
}
