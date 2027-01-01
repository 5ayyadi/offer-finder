// Sending picks. A pick list goes out per user and search; each part of it is
// recorded as notified only after Telegram accepted it, keyed (user, listing), so a
// listing reaches a user once whichever of their searches found it, and a failed
// send is simply retried by the next tick.
import { api } from 'sdk';
import { CONFIG } from './config.js';
import { services } from './services.js';
import {
  VERDICT_SCHEMA, VERDICT_SYSTEM_PROMPT, fallbackVerdict, formatVerdictView,
  isStretchPrice, parseVerdict, stretchCapEur, stretchWorthIt, verdictKey,
} from './verdict.js';
import { EVALUATOR_PROMPT_VERSION } from './evaluator.js';
import { CAPTION_LIMIT, escapeHtml, formatOffer, formatPickList, offerKeyboard, plural, shorten, town } from './format.js';
import * as searchLog from './search-log.js';
import { placesText } from './spec.js';
import * as store from './store.js';
import { applyTaste } from './taste.js';
import { keyboard, send } from './telegram.js';
import { checkMarkup, checkOffer, checkPickListChunk } from './template-check.js';

const MAX_IMAGES = 3;
const TAP_HINT = 'Tap a number for photos and the link.';

/** The verdict buttons under an offer card: pick:<verdict>:<evaluation id>. */
export const pickFeedbackKeyboard = (evaluationId) => keyboard([
  ['👍 Good', `pick:like:${evaluationId}`],
  ['👎 Not for me', `pick:dislike:${evaluationId}`],
  ['💾 Save', `pick:save:${evaluationId}`],
  ['✅ Bought', `pick:bought:${evaluationId}`],
]);

/** This user's taste applied to a pick list: disliked/bought hidden, ranking adjusted. */
async function tasted(userId, picks) {
  if (picks.length === 0) return picks;
  return applyTaste(picks, await store.feedbackOf(userId));
}

/** Send HTML; if its markup fails our check, or Telegram rejects it (400), the plain version instead. */
export async function sendWithFallback(params, plainText) {
  const broken = checkMarkup(params.text);
  if (broken.length) {
    console.warn(`chat ${params.chat_id}: markup problems (${broken.join('; ')}), sending plain text`);
    return api.sendMessage({ ...params, text: plainText });
  }
  try {
    return await api.sendMessage({ ...params, parse_mode: 'HTML' });
  } catch (error) {
    if (error.code !== 400) throw error;
    console.warn(`chat ${params.chat_id}: HTML rejected (${error.description}), sending plain text`);
    return api.sendMessage({ ...params, text: plainText });
  }
}

/**
 * Check, send one pick list and record what Telegram accepted; logId: the search_logs row
 * the delivery counts for. → { sent, outcome: 'ok' | 'rate-limited' | 'blocked-by-user' |
 * 'failed', templateProblems, error }: templateProblems from the check before sending (a
 * message is sent anyway), error from Telegram.
 */
export async function sendPickList({ logId = null, ...list }) {
  const result = await deliverPickList(list);
  await searchLog.recordDelivery(logId, result);
  return result;
}

async function deliverPickList({ userId, chatId, searchId, picks, header }) {
  const html = formatPickList(picks, header);
  const plain = formatPickList(picks, header, { html: false });
  const templateProblems = html.flatMap((chunk, i) =>
    checkPickListChunk(chunk, { first: i === 0 }).map((problem) => (html.length > 1 ? `message ${i + 1}: ${problem}` : problem)));
  if (templateProblems.length) console.warn(`chat ${chatId}: pick list template problems: ${templateProblems.join('; ')}`);
  let sent = 0;
  for (const [i, chunk] of html.entries()) {
    try {
      await sendWithFallback({ chat_id: chatId, text: chunk.text, reply_markup: offerKeyboard(chunk.buttons) }, plain[i].text);
    } catch (error) {
      const failure = `${error.code ?? ''} ${error.description ?? error.message}`.trim();
      console.warn(`chat ${chatId}: pick list not delivered: ${failure}`);
      if (error.code === 403) {
        await store.pauseAllOf(userId); // they blocked the bot
        return { sent, outcome: 'blocked-by-user', templateProblems, error: failure };
      }
      return { sent, outcome: error.code === 429 ? 'rate-limited' : 'failed', templateProblems, error: failure };
    }
    for (const pick of picks.slice(sent, sent + chunk.buttons.length)) {
      await store.recordNotification({ userId, listingId: pick.listing.listing_id, evaluationId: pick.evaluationId, searchId: pick.search_id ?? searchId });
    }
    sent += chunk.buttons.length;
  }
  return { sent, outcome: 'ok', templateProblems, error: null };
}

/** Everything waiting to be sent, to every subscriber. Stops when time runs out or Telegram rate-limits. → picks sent */
export async function notifyPending({ budget, limit = 200 }) {
  const pending = await store.pendingPicks(EVALUATOR_PROMPT_VERSION, limit);
  const groups = new Map(); // `${user}:${search}` → { userId, chatId, searchId, picks }
  const listed = new Set(); // `${user}:${listing}`: the same listing from two searches goes out once
  for (const pick of pending) {
    const listingKey = `${pick.user_id}:${pick.listing.listing_id}`;
    if (listed.has(listingKey)) continue;
    listed.add(listingKey);
    const key = `${pick.user_id}:${pick.search_id}`;
    if (!groups.has(key)) groups.set(key, { userId: pick.user_id, chatId: pick.chat_id, searchId: pick.search_id, picks: [] });
    groups.get(key).picks.push(pick);
  }

  let total = await sendPriceAlerts({ budget });
  total += await sendStretchAlerts({ budget });
  const skippedUsers = new Set();
  for (const group of groups.values()) {
    if (budget.timeLeft() < 2000) break;
    if (skippedUsers.has(group.userId)) continue;
    group.picks = await tasted(group.userId, group.picks);
    if (group.picks.length === 0) continue;
    const search = await store.getSearch(group.searchId);
    const header = `🔔 ${plural(group.picks.length, 'new pick')} for "${search.spec.query}" · ${placesText(search.spec)}\n${TAP_HINT}`;
    const { sent, outcome } = await sendPickList({ ...group, header, logId: search.run_state?.log_id ?? null });
    total += sent;
    if (outcome === 'rate-limited') break;
    if (outcome !== 'ok') skippedUsers.add(group.userId);
  }
  return total;
}

/** All picks of a search for someone who just joined it (earlier ones marked "seen before"). → picks listed */
export async function sendSearchPicks({ userId, chatId, search, minScore, logId = null }) {
  const picks = await tasted(userId, await store.picksForSearch(search.id, userId, minScore, EVALUATOR_PROMPT_VERSION));
  if (picks.length === 0) return 0;
  const header = `🔎 ${plural(picks.length, 'pick')} for "${search.spec.query}" · ${placesText(search.spec)}\n${TAP_HINT}`;
  return (await sendPickList({ userId, chatId, searchId: search.id, picks, header, logId })).sent;
}

/** Picks of one search this user hasn't been sent yet (during or after a run they're watching). → picks listed */
export async function sendNewPicks({ userId, chatId, search, minScore, logId = null }) {
  const picks = await tasted(userId,
    (await store.picksForSearch(search.id, userId, minScore, EVALUATOR_PROMPT_VERSION)).filter((p) => !p.seenBefore));
  if (picks.length === 0) return 0;
  const header = `🔎 ${plural(picks.length, 'new pick')} for "${search.spec.query}" · ${placesText(search.spec)}\n${TAP_HINT}`;
  return (await sendPickList({ userId, chatId, searchId: search.id, picks, header, logId })).sent;
}

/** The card behind a list button: photos (album) with the text as caption, or text alone. → false if gone */
export async function sendOffer(chatId, evaluationId) {
  const offer = await store.getOffer(evaluationId);
  if (!offer) return false;
  const { listing, evaluation } = offer;
  const images = listing.image_urls.slice(0, MAX_IMAGES);
  const text = formatOffer(listing, evaluation);
  const problems = checkOffer(text);
  if (problems.length) console.warn(`offer ${evaluationId}: template problems: ${problems.join('; ')}`);
  if (images.length) {
    let caption = formatOffer(listing, evaluation, { limit: CAPTION_LIMIT });
    let parseMode = { parse_mode: 'HTML' };
    if (checkMarkup(caption).length) {
      caption = formatOffer(listing, evaluation, { limit: CAPTION_LIMIT, html: false }); // broken markup: plain caption
      parseMode = {};
    }
    try {
      if (images.length === 1) {
        await api.sendPhoto({ chat_id: chatId, photo: images[0], caption, ...parseMode, reply_markup: pickFeedbackKeyboard(evaluationId) });
      } else {
        await api.sendMediaGroup({
          chat_id: chatId,
          media: images.map((url, i) => (i === 0 ? { type: 'photo', media: url, caption, ...parseMode } : { type: 'photo', media: url })),
        });
        await send(chatId, 'Your verdict? It teaches me your taste.', { reply_markup: pickFeedbackKeyboard(evaluationId) });
      }
      return true;
    } catch (error) {
      if (error.code !== 400) throw error;
      console.info(`offer ${evaluationId}: images rejected (${error.description}), sending text`);
    }
  }
  await sendWithFallback(
    { chat_id: chatId, text, reply_markup: pickFeedbackKeyboard(evaluationId) },
    formatOffer(listing, evaluation, { html: false }));
  return true;
}

const VERDICT_TEXT = {
  like: '👍 Noted. More like this, then.',
  dislike: '👎 Noted. I will not send this one again, and similar ones rank lower for you.',
  save: '💾 Saved. /saved shows your saved picks.',
  bought: '✅ Congrats! I will not send this one again. Pause the search in /searches if you are done.',
};

/** A verdict button on an offer card: pick:<verdict>:<evaluation id>. */
export async function onPickFeedback(user, chatId, verdict, evaluationId) {
  if (!VERDICT_TEXT[verdict]) return;
  const ref = await store.evaluationRef(evaluationId);
  if (!ref) {
    await send(chatId, 'That offer is no longer available.');
    return;
  }
  await store.recordListingFeedback({
    userId: user.tg_id, listingId: ref.listing_id,
    evaluationId: ref.id, searchId: ref.search_id, verdict,
  });
  await send(chatId, VERDICT_TEXT[verdict]);
}

/** /saved: the user's saved picks as a pick list. */
export async function listSaved(user, chatId) {
  const picks = await store.savedPicks(user.tg_id, EVALUATOR_PROMPT_VERSION);
  if (picks.length === 0) {
    await send(chatId, 'Nothing saved yet. Tap 💾 Save under an offer and it lands here.');
    return;
  }
  const header = `💾 ${plural(picks.length, 'saved pick')}\n${TAP_HINT}`;
  await sendPickList({ userId: user.tg_id, chatId, searchId: picks[0].search_id, picks, header });
}

/** Pending price-drop alerts, oldest first. → alerts sent */
export async function sendPriceAlerts({ budget, limit = 50 }) {
  let sent = 0;
  for (const alert of await store.pendingPriceAlerts(limit)) {
    if (budget.timeLeft() < 2000) break;
    const { listing } = alert;
    const text = `📉 <b>Price drop: ${alert.old_price_eur} € → ${alert.new_price_eur} €</b>\n`
      + `${escapeHtml(shorten(listing.title, 80))} · ${escapeHtml(town(listing.location_text))}\n`
      + `<a href="${escapeHtml(listing.url)}">View listing</a>`;
    const plain = `Price drop: ${alert.old_price_eur} € → ${alert.new_price_eur} €\n${listing.title}\n${listing.url}`;
    try {
      await sendWithFallback({ chat_id: alert.chat_id, text }, plain);
    } catch (error) {
      console.warn(`chat ${alert.chat_id}: price alert not delivered: ${error.description ?? error.message}`);
      if (error.code === 429) break;
      continue;
    }
    await store.markPriceAlertSent({
      userId: alert.user_id, listingId: alert.listing_id, newPriceEur: alert.new_price_eur,
    });
    sent++;
  }
  return sent;
}

// --- verdict view ---------------------------------------------------------------------------------------

const MAX_VERDICT_PICKS = 8; // shown ranked
const MAX_COMPARED_PICKS = 5; // sent to the LLM

const notMismatch = (pick) => pick.evaluation.judgment.product_assessment.requirements_match !== 'mismatch';

/** The best stretch pick of a search, if it clearly beats the best in-budget score. */
async function qualifyingStretch(search, bestInBudgetScore) {
  const max = search.spec.max_price_eur;
  if (max === null) return null;
  const candidates = await store.stretchPicksForSearch(
    search.id, EVALUATOR_PROMPT_VERSION, max, stretchCapEur(max));
  return candidates.find((pick) => notMismatch(pick)
    && stretchWorthIt(pick.evaluation.judgment.score, bestInBudgetScore)) ?? null;
}

function verdictPrompt(search, picks) {
  const options = picks.map((pick, i) => ({
    n: i + 1,
    title: pick.listing.title,
    price_eur: pick.listing.price_eur,
    score: pick.evaluation.judgment.score,
    tier: pick.evaluation.judgment.product_assessment.tier,
    product: pick.evaluation.judgment.product_assessment.summary,
    deal: pick.evaluation.judgment.deal_assessment.summary,
    concerns: pick.evaluation.judgment.concerns.filter((c) => c.verified).map((c) => c.claim),
    distance_km: pick.evaluation.checks.distance_km,
  }));
  return `SEARCH: ${search.spec.query}, budget ${search.spec.max_price_eur ?? 'any'} €\nOPTIONS (ranked):\n${JSON.stringify(options, null, 2)}`;
}

/**
 * One LLM comparison of the top picks, cached in app_state per search until the
 * picks or prices change. LLM failure → score-based fallback, not cached.
 */
async function verdictFor(search, compared, stretchPick) {
  const key = verdictKey(compared, stretchPick);
  const cacheKey = `verdict:${search.id}`;
  const cached = await store.getState(cacheKey).then((v) => (v ? JSON.parse(v) : null)).catch(() => null);
  if (cached?.key === key) return cached.verdict;
  let verdict;
  try {
    const answer = await services.llm().complete({
      task: 'verdict',
      system: VERDICT_SYSTEM_PROMPT,
      user: verdictPrompt(search, compared),
      schema: VERDICT_SCHEMA,
      parse: (raw) => parseVerdict(raw, compared),
    });
    verdict = answer.value;
  } catch (error) {
    console.warn(`search ${search.id}: verdict LLM failed (${error.message}), using fallback`);
    return fallbackVerdict(compared, CONFIG.recommendationThreshold);
  }
  const stored = { ...verdict, best_price_eur: compared[0]?.listing.price_eur ?? null };
  await store.setState(cacheKey, JSON.stringify({ key, verdict: stored })).catch(() => {});
  return stored;
}

/**
 * Tapping a search: all current options ranked, verdict first, plus a 💡 line
 * when a stretch pick clearly wins. → options shown (0 = nothing evaluated yet)
 */
export async function sendVerdictView({ userId, chatId, search }) {
  const all = await tasted(userId,
    await store.picksForSearch(search.id, userId, 0, EVALUATOR_PROMPT_VERSION));
  const picks = all.slice(0, MAX_VERDICT_PICKS);
  const bestScore = picks[0]?.evaluation.judgment.score ?? null;
  const stretchPick = await qualifyingStretch(search, bestScore);
  if (picks.length === 0 && !stretchPick) return 0;

  const compared = picks.slice(0, MAX_COMPARED_PICKS);
  const verdict = compared.length
    ? await verdictFor(search, compared, stretchPick)
    : { verdicts: [], why: null, offer_eur: null, walk_away_eur: null };
  const view = formatVerdictView({
    spec: search.spec, picks, total: all.length, verdict, stretchPick,
  });
  await sendWithFallback(
    { chat_id: chatId, text: view.text, reply_markup: offerKeyboard(view.buttons) }, view.plain);
  for (const pick of [...picks, ...(stretchPick ? [stretchPick] : [])]) {
    await store.recordNotification({
      userId, listingId: pick.listing.listing_id, evaluationId: pick.evaluationId, searchId: search.id,
    });
  }
  return picks.length + (stretchPick ? 1 : 0);
}

// --- stretch alerts ----------------------------------------------------------------------------------------

/**
 * Silent stretch budget: an over-budget pick is announced only when it clearly
 * beats the best in-budget pick (lib/verdict.js stretchWorthIt). One per user
 * and search per tick. → alerts sent
 */
export async function sendStretchAlerts({ budget }) {
  let sent = 0;
  const bestBySearch = new Map();
  const alerted = new Set();
  for (const candidate of await store.stretchCandidates(EVALUATOR_PROMPT_VERSION)) {
    if (budget.timeLeft() < 2000) break;
    const { spec } = candidate;
    if (!isStretchPrice(candidate.listing.price_eur, spec.max_price_eur)) continue;
    if (!notMismatch(candidate)) continue;
    const score = candidate.evaluation.judgment.score;
    if (score < candidate.min_score) continue;
    const groupKey = `${candidate.user_id}:${candidate.search_id}`;
    if (alerted.has(groupKey)) continue;
    if (!bestBySearch.has(candidate.search_id)) {
      const best = await store.bestPick(candidate.search_id, EVALUATOR_PROMPT_VERSION);
      bestBySearch.set(candidate.search_id, best?.score ?? null);
    }
    if (!stretchWorthIt(score, bestBySearch.get(candidate.search_id))) continue;
    const hidden = (await store.feedbackOf(candidate.user_id))
      .some((f) => f.listing_id === candidate.listing.listing_id && (f.verdict === 'dislike' || f.verdict === 'bought'));
    if (hidden) continue;
    const over = candidate.listing.price_eur - spec.max_price_eur;
    const why = shorten(candidate.evaluation.judgment.deal_assessment.summary, 80);
    const text = `💡 +${over} € over budget, worth it: ${shorten(candidate.listing.title, 50)} ${candidate.listing.price_eur} € — ${why}`;
    try {
      await sendWithFallback(
        { chat_id: candidate.chat_id, text: escapeHtml(text, false), reply_markup: keyboard([['👀 View', `offer:${candidate.evaluationId}`]]) },
        text);
    } catch (error) {
      console.warn(`chat ${candidate.chat_id}: stretch alert not delivered: ${error.description ?? error.message}`);
      if (error.code === 429) break;
      continue;
    }
    await store.recordNotification({
      userId: candidate.user_id, listingId: candidate.listing.listing_id,
      evaluationId: candidate.evaluationId, searchId: candidate.search_id,
    });
    alerted.add(groupKey);
    sent++;
  }
  return sent;
}
