# Roadmap (agreed direction, 2027-01-01)

Step by step, one feature at a time. Nothing here is deployed without the
owner's confirmation.

## Where the bot stands

Current user story: describe a wish in your own words → AI proposes a search
(with a quality guide) → tap 🔎 Search → hourly checks → ranked picks with
photos → rate the results 1–5. Shared searches, pause/edit/delete, min score.

Weak points in that story:

- First run can stall on the ⏩ Continue button; empty results give little trust.
- Feedback is per search, not per listing, so the evaluator cannot learn taste.
- No price-drop, sold, or relist detection; no watchlist.
- The story ends at "here is a pick". Contacting the seller is unaided.
- One source only, and the schema assumes it: `listings.listing_id` is the
  Kleinanzeigen id, there is no `source` column.

## Phase 1: make the current story better (Kleinanzeigen only)

1. Per-listing feedback buttons on each pick: 👍 good / 👎 not for me /
   💾 save / ✅ bought. Store it; feed recent dislikes into the evaluator
   prompt for that user; saved picks get a /saved list.
   - 2027-01-01: implemented locally, not yet deployed. Buttons on the offer
     card, `listing_feedback` table, `/saved`, and `lib/taste.js`: disliked
     or bought listings are hidden for that user, similar titles rank lower
     (dislike) or higher (like/save). Shared evaluations stay untouched.
2. Price-drop and gone detection: re-check notified listings, message on a
   price drop, mark sold ones in /searches picks.
   - 2027-01-01: price drops implemented locally, not yet deployed. Card
     prices are compared on every run; a drop of at least 5% and 10 € queues
     a `price_alerts` row for everyone who was sent or saved the listing,
     and the tick sends it. Gone/sold detection is still open.
3. Verdict view + silent stretch budget (user design, 2027-01-01):
   - Implemented on `feature/verdict-view`, not yet deployed. /searches is a
     one-line digest per search (🟢 buy now: price / 🟡 wait / 🔴 skip all).
     🏆 Verdict shows all options ranked, verdict first: 🟢/🟡/🔴 per pick,
     one-line why for #1, suggested offer + walk-away price. One LLM call
     over the top 5, cached in app_state until picks/prices change;
     score-based fallback if the LLM fails. No schema change, no migrate.
   - Backend also collects/evaluates up to budget +20% (min +20 €, max
     +150 €), in-budget first. Stretch picks are never notified normally;
     only when one beats the best in-budget pick by 8+ (or 85+ with none)
     does a 💡 alert go out, and it shows as a 💡 line in the verdict view.
4. Seller message draft: one tap writes a polite German message to the seller
   (availability, condition questions from the evaluation, pickup time).
5. First-run polish: progress that finishes without Continue where possible,
   and a useful "nothing yet, here is what I checked" summary.
   - 2027-01-01: implemented locally, not yet deployed. Root cause: 30 s
     invocation cap, slices of 18 s / 15 requests / 8 LLM calls, so a search
     with many listings needs several slices and only the manual Continue
     button (or the 15-minute tick) chained them. Fix: `lib/continue-run.js`
     plus `tasks/continueSearch.js` chain background tasks automatically
     (30 s pacing, 60 s after LLM budget, no chain when blocked), picks are
     sent after every slice, Continue remains only as a fallback.

## Phase 2: second source

5. Source abstraction first: `source` column on listings (namespaced ids),
   a source interface (search URL, parse results, parse detail), per-source
   budget and block handling. Kleinanzeigen becomes source #1 unchanged.
6. Vinted as source #2. Note the differences: shipping instead of pickup
   (radius logic changes), fashion-heavy categories, different anti-bot
   behaviour. Cross-source dedupe by title/price/photo hash where possible.
7. Later candidates: eBay (auction vs fixed price), refurbished shops,
   supermarket offers. Supermarkets are a different product (weekly flyers,
   no listings or sellers) and probably a separate bot reusing the
   conversation, evaluator, and notify layers.

## Phase 3: generalise

8. Extract the reusable core (conversation → spec → sources → evaluator →
   notify) so a new vertical is config plus a source adapter, not a rewrite.
