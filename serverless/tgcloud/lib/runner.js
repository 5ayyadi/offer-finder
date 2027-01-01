// One search run, cut into resumable slices. A run walks three phases and saves
// its progress after every step, so any slice can stop (out of time, requests, LLM
// calls, or a problem) and the next one carries on:
//
//   results   one results page per place → every card stored once (listings) and
//             linked to this search, with whether it is in this search's price/radius
//   details   detail pages of in-range listings nobody has fetched yet (fetched once
//             for all searches)
//   evaluate  each fetched in-range listing not yet evaluated for this search and
//             prompt version (the cache every subscriber shares)
//
// When all three are done the run is finished and the next one is due an interval later.
// The run's search_logs row (lib/search-log.js) travels in run_state.log_id: every
// evaluation adds its LLM calls, every slice its time and stop reason.
import { CONFIG } from './config.js';
import { clock } from './clock.js';
import { extractFacts, extractPlz, extractPriceEur, parseDetailPage, parseSearchResults } from './parse.js';
import { computeChecks, nearestLocation } from './checks.js';
import { EVALUATOR_PROMPT_VERSION, evaluate } from './evaluator.js';
import { emptyReport } from './format.js';
import { fetchPage, killSwitchOn, PageFailed, StopSlice } from './kleinanzeigen.js';
import * as searchLog from './search-log.js';
import { buildSearchUrls } from './search-url.js';
import { stretchCapEur } from './verdict.js';
import * as store from './store.js';

function inPriceRange(price, spec) {
  if (price === null) return true; // unknown on the card: the detail page decides
  if (spec.min_price_eur !== null && price < spec.min_price_eur) return false;
  // up to the silent stretch cap; over-budget picks stay ineligible (hard fail
  // in lib/checks.js), so they are never notified unless clearly worth it
  return spec.max_price_eur === null || price <= stretchCapEur(spec.max_price_eur);
}

/** Kleinanzeigen appends results from outside the radius; skip those before spending a fetch and an LLM call. */
function inRadius(plz, spec) {
  if (plz === null || spec.radius_km === null) return true;
  const nearest = nearestLocation(plz, spec.locations);
  return nearest === null || nearest.km <= spec.radius_km;
}

async function collectResults(search, state, budget) {
  const pages = buildSearchUrls(search.spec);
  while (state.place < pages.length) {
    let html;
    try {
      html = await fetchPage(pages[state.place].url, budget);
    } catch (error) {
      if (error instanceof PageFailed && error.transient) throw new StopSlice('network', error.message);
      if (error instanceof PageFailed) {
        state.report.stopped_reason = `a results page failed (${error.message})`;
        state.place++;
        continue;
      }
      throw error;
    }
    let cards = [];
    try {
      cards = parseSearchResults(html);
    } catch (error) {
      state.report.stopped_reason = error.message; // layout change: admins will see it in the run report
    }
    for (const card of cards) {
      const cardPriceEur = extractPriceEur(card.price_raw ?? '').value;
      const inRange = inPriceRange(cardPriceEur, search.spec) && inRadius(extractPlz(card.location_text ?? '').value, search.spec);
      const { newListing, newForSearch, previousPriceEur } = await store.addCard(search.id, card, inRange, cardPriceEur);
      // A real drop (at least 5% and 10 €) on a listing people already saw:
      // queue an alert for them; the tick sends it (lib/notify.js).
      if (previousPriceEur !== null && cardPriceEur !== null
        && previousPriceEur - cardPriceEur >= 10
        && cardPriceEur <= previousPriceEur * 0.95) {
        const recipients = await store.priceDropRecipients(card.listing_id);
        if (recipients.length) {
          await store.queuePriceAlerts({
            listingId: card.listing_id, oldPriceEur: previousPriceEur,
            newPriceEur: cardPriceEur, recipients,
          });
          console.info(`search ${search.id}: price drop ${previousPriceEur} → ${cardPriceEur} € on ${card.listing_id}, ${recipients.length} alert(s) queued`);
        }
      }
      if (!state.seen.includes(card.listing_id)) {
        state.seen.push(card.listing_id);
        state.report.found++;
        if (!inRange) state.report.out_of_range++;
      }
      if (newListing && newForSearch) state.report.new++;
    }
    state.place++;
    await store.saveRunState(search.id, state);
  }
}

async function fetchDetails(search, state, budget) {
  const skipped = new Set(); // network errors this slice: retried in a later one
  for (;;) {
    const batch = (await store.listingsToFetch(search.id, skipped.size + 10, search.spec.max_price_eur)).filter((l) => !skipped.has(l.listing_id));
    if (batch.length === 0) return skipped.size === 0;
    for (const listing of batch) {
      let page;
      try {
        page = parseDetailPage(await fetchPage(listing.url, budget));
      } catch (error) {
        if (error instanceof PageFailed && error.transient) {
          skipped.add(listing.listing_id);
          if (await store.countFetchAttempt(listing.listing_id, CONFIG.run.maxFetchAttempts)) state.report.fetch_failed++;
          continue;
        }
        if (error instanceof StopSlice) throw error;
        await store.markFetchFailed(listing.listing_id); // gone, refused, or not a listing page we can read
        state.report.fetch_failed++;
        continue;
      }
      const priceRaw = page.price_raw ?? listing.price_raw;
      const locationText = page.location_text ?? listing.location_text;
      await store.markFetched(listing.listing_id, {
        ...page,
        price_raw: priceRaw,
        price_eur: extractPriceEur(priceRaw ?? '').value,
        location_text: locationText,
        plz: extractPlz(locationText ?? '').value,
        posted_at_raw: page.posted_raw ?? listing.posted_at_raw,
      });
      state.report.fetched++;
    }
    await store.saveRunState(search.id, state);
  }
}

async function evaluatePending(search, state, budget, llm) {
  for (;;) {
    const batch = await store.listingsToEvaluate(search.id, EVALUATOR_PROMPT_VERSION, 5, search.spec.max_price_eur);
    if (batch.length === 0) return;
    for (const listing of batch) {
      if (budget.llmCalls <= 0) throw new StopSlice('llm-budget');
      if (budget.timeLeft() < CONFIG.run.minLlmMs) throw new StopSlice('time');
      budget.llmCalls--;
      const facts = extractFacts(listing);
      const checks = computeChecks(facts, search.spec);
      let evaluation;
      try {
        evaluation = await evaluate({ listing, spec: search.spec, searchId: search.id, facts, checks, llm, threshold: CONFIG.recommendationThreshold });
      } catch (error) {
        await searchLog.addCalls(state.log_id, error.calls);
        // every provider is busy or failing: the listing stays pending for a later slice
        const reasons = error.cause?.reasons ?? [];
        const stop = new StopSlice('llm-unavailable', error.message);
        stop.busyOnly = reasons.length > 0 && reasons.every((r) => r.includes('budget for this minute'));
        throw stop;
      }
      await store.saveEvaluation(evaluation);
      await searchLog.addCalls(state.log_id, evaluation.llm_calls);
      const { report } = state;
      report.evaluated++;
      report.recommended += evaluation.recommended ? 1 : 0;
      report.best_score = Math.max(report.best_score ?? 0, evaluation.judgment.score);
    }
    await store.saveRunState(search.id, state);
  }
}

/**
 * Work on one (leased) search until its run is done or the budget/a problem stops it.
 * logId: the search_logs row a new run goes on (a user's 🔎 Search); otherwise a new run gets
 * a scheduled row. → { done, report, logId, stopped? (StopSlice reason), message? }
 */
export async function runSearchSlice(search, { budget, llm, logId = null }) {
  const startMs = clock.ms();
  if (await killSwitchOn()) {
    if (search.running) await searchLog.recordSlice(search.run_state?.log_id, { startMs, stopped: 'kill-switch', message: 'the kill switch is on' });
    return { done: false, stopped: 'kill-switch', report: search.run_state?.last ?? emptyReport() };
  }
  const state = search.running
    ? search.run_state
    : { phase: 'results', place: 0, seen: [], started_at: clock.now(), report: emptyReport(), log_id: null };
  if (!search.running) {
    state.log_id = await searchLog.startRun(search, logId);
    await store.saveRunState(search.id, state);
  }

  try {
    if (state.phase === 'results') {
      await collectResults(search, state, budget);
      state.phase = 'details';
      await store.saveRunState(search.id, state);
    }
    if (state.phase === 'details') {
      if (!(await fetchDetails(search, state, budget))) throw new StopSlice('network', 'some listing pages failed on the network; retrying next time');
      state.phase = 'evaluate';
      await store.saveRunState(search.id, state);
    }
    await evaluatePending(search, state, budget, llm);
  } catch (error) {
    if (!(error instanceof StopSlice)) {
      await searchLog.recordSlice(state.log_id, { startMs, error });
      throw error;
    }
    await store.saveRunState(search.id, state);
    const busyOnly = error.busyOnly ?? false;
    await searchLog.recordSlice(state.log_id, { startMs, stopped: error.reason, message: error.message, busyOnly });
    return { done: false, stopped: error.reason, message: error.message, busyOnly, report: state.report, logId: state.log_id };
  }

  await store.finishRun(search, state.report, state.log_id);
  await searchLog.recordSlice(state.log_id, { startMs });
  await searchLog.finishRun(state.log_id, state.report);
  return { done: true, report: state.report, logId: state.log_id };
}
