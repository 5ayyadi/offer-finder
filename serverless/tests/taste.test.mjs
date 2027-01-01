import assert from 'node:assert/strict';
import test from 'node:test';
import { applyTaste } from '../tgcloud/lib/taste.js';

const pick = (id, title, score) => ({
  listing: { listing_id: id, title },
  evaluation: { judgment: { score } },
});

test('disliked listing is hidden, similar rank lower, liked similar rank higher', () => {
  const feedback = [
    { listing_id: '1', verdict: 'dislike', title: 'OLED TV LG C3 65 Zoll' },
    { listing_id: '2', verdict: 'save', title: 'Sony OLED TV A80L' },
  ];
  const out = applyTaste([
    pick('1', 'OLED TV LG C3', 95),
    pick('3', 'LG OLED TV B4 55', 80),
    pick('4', 'Sony OLED TV A90K', 78),
    pick('5', 'Fahrrad Rennrad', 90),
  ], feedback);
  assert.deepEqual(out.map((p) => p.listing.listing_id), ['5', '4', '3']);
});

test('no feedback leaves the order untouched', () => {
  const picks = [pick('1', 'A thing', 50), pick('2', 'B thing', 90)];
  assert.deepEqual(applyTaste(picks, []), picks);
});
