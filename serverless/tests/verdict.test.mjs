import assert from 'node:assert/strict';
import test from 'node:test';
import {
  digestLine, fallbackPrices, fallbackVerdict, formatVerdictView,
  isStretchPrice, parseVerdict, stretchCapEur, stretchWorthIt, verdictKey,
} from '../tgcloud/lib/verdict.js';

const pick = (id, price, score, title = `Thing ${id}`) => ({
  evaluationId: id,
  listing: { listing_id: String(id), title, price_eur: price, price_raw: `${price} €` },
  evaluation: {
    judgment: { score, product_assessment: { tier: 'upper_mid' } },
    checks: { distance_km: 3 },
  },
});

test('stretch cap: +20%, at least 20 €, at most 150 €, none without budget', () => {
  assert.equal(stretchCapEur(250), 300);
  assert.equal(stretchCapEur(50), 70);
  assert.equal(stretchCapEur(2000), 2150);
  assert.equal(stretchCapEur(null), null);
  assert.equal(isStretchPrice(280, 250), true);
  assert.equal(isStretchPrice(250, 250), false);
  assert.equal(isStretchPrice(301, 250), false);
  assert.equal(isStretchPrice(null, 250), false);
});

test('stretch notify rule: beats best by 8, or 85+ with no in-budget pick', () => {
  assert.equal(stretchWorthIt(88, 80), true);
  assert.equal(stretchWorthIt(87, 80), false);
  assert.equal(stretchWorthIt(85, null), true);
  assert.equal(stretchWorthIt(84, null), false);
});

test('fallback verdict: buy top over threshold, wait mid, skip low, offer 90%', () => {
  const verdict = fallbackVerdict([pick(1, 280, 92), pick(2, 300, 75), pick(3, 180, 40)], 70);
  assert.deepEqual(verdict.verdicts, ['buy', 'wait', 'skip']);
  assert.equal(verdict.offer_eur, 250);
  assert.equal(verdict.walk_away_eur, 265);
  const weak = fallbackVerdict([pick(1, 100, 65)], 70);
  assert.deepEqual(weak.verdicts, ['wait']);
  assert.deepEqual(fallbackPrices(null), { offer_eur: null, walk_away_eur: null });
  assert.deepEqual(fallbackPrices(45), { offer_eur: 40, walk_away_eur: 45 });
});

test('parseVerdict clamps prices to asking and rejects wrong lengths', () => {
  const picks = [pick(1, 280, 92), pick(2, 300, 75)];
  const verdict = parseVerdict(
    { verdicts: ['buy', 'wait'], why: 'Best state, closest.', offer_eur: 400, walk_away_eur: 350 }, picks);
  assert.equal(verdict.walk_away_eur, 280);
  assert.equal(verdict.offer_eur, 280);
  assert.throws(() => parseVerdict({ verdicts: ['buy'], why: 'x', offer_eur: null, walk_away_eur: null }, picks));
});

test('verdict view and digest stay short; key tracks ids and prices', () => {
  const picks = [pick(1, 280, 92, 'Cube Touring'), pick(2, 300, 75, 'Bulls')];
  const spec = { query: 'Fahrrad', max_price_eur: 250 };
  const view = formatVerdictView({
    spec, picks, total: 2, threshold: 70,
    verdict: { verdicts: ['buy', 'wait'], why: 'Best state, closest.', offer_eur: 250, walk_away_eur: 270 },
    stretchPick: pick(3, 290, 95, 'Stevens'),
  });
  assert.match(view.plain, /🟢 BUY #1 Cube Touring — 280 €/);
  assert.match(view.plain, /💬 Offer 250 €, walk away at 270 €/);
  assert.match(view.plain, /💡 \+40 € over budget/);
  assert.deepEqual(view.buttons, [[1, 1], [2, 2], [3, 3]]);
  assert.equal(verdictKey(picks), '1:280,2:300');
  assert.equal(digestLine({ spec, cached: null, best: { score: 92, price_eur: 280 }, threshold: 70 }),
    '🔎 Fahrrad ≤250 € · 🟢 buy now: 280 €');
  assert.equal(digestLine({ spec, cached: { verdicts: ['skip'] }, best: null, threshold: 70 }),
    '🔎 Fahrrad ≤250 € · 🔴 skip all');
  assert.equal(digestLine({ spec, cached: null, best: null, threshold: 70 }),
    '🔎 Fahrrad ≤250 € · 🟡 wait, nothing yet');
});
