// Learning from per-listing feedback, per user, without touching the shared
// evaluations: a pick's effective score for one user moves by how much its
// title resembles titles they liked/saved (+), disliked (−), and a listing
// they disliked or bought is never sent to them again. Pure functions.

const STOP = new Set([
  'der', 'die', 'das', 'und', 'mit', 'für', 'von', 'in', 'im', 'zu', 'gebraucht',
  'verkaufe', 'verkaufen', 'neu', 'neuwertig', 'gut', 'guter', 'zustand', 'top',
  'the', 'and', 'with', 'for', 'used', 'sale',
]);

export function titleTokens(title) {
  return new Set((title ?? '').toLowerCase()
    .split(/[^a-z0-9äöüß]+/)
    .filter((token) => token.length >= 3 && !STOP.has(token) && !/^\d+$/.test(token)));
}

const overlap = (a, b) => [...a].filter((token) => b.has(token)).length;

/**
 * feedback: [{ listing_id, verdict, title }] (store.feedbackOf).
 * → { hidden: Set<listingId>, adjust(pick) → effective score }
 */
export function tasteProfile(feedback) {
  const hidden = new Set();
  const liked = [];
  const disliked = [];
  for (const row of feedback) {
    if (row.verdict === 'dislike' || row.verdict === 'bought') hidden.add(row.listing_id);
    if (row.verdict === 'like' || row.verdict === 'save') liked.push(titleTokens(row.title));
    if (row.verdict === 'dislike') disliked.push(titleTokens(row.title));
  }
  const adjust = (pick) => {
    const tokens = titleTokens(pick.listing.title);
    let delta = 0;
    for (const seen of liked) if (overlap(tokens, seen) >= 2) delta += 6;
    for (const seen of disliked) if (overlap(tokens, seen) >= 2) delta -= 12;
    return pick.evaluation.judgment.score + Math.max(-24, Math.min(12, delta));
  };
  return { hidden, adjust };
}

/** Picks for one user: hidden ones out, the rest ranked by effective score. */
export function applyTaste(picks, feedback) {
  if (!feedback?.length) return picks;
  const { hidden, adjust } = tasteProfile(feedback);
  return picks
    .filter((pick) => !hidden.has(pick.listing.listing_id))
    .map((pick) => ({ pick, effective: adjust(pick) }))
    .sort((a, b) => b.effective - a.effective)
    .map(({ pick }) => pick);
}
