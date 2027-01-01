// Comparing a search's options against each other: the verdict view (buy /
// wait / skip per pick, why #1, what to offer) and the silent stretch budget
// (listings a bit over budget, only surfaced when clearly worth it).
// Pure functions; the LLM call and sending live in lib/notify.js.
import { validate } from './validate.js';
import { escapeHtml, shorten } from './format.js';

export const VERDICT_MARKS = { buy: '🟢', wait: '🟡', skip: '🔴' };
const MEDALS = ['🥇', '🥈', '🥉'];

// --- stretch budget ------------------------------------------------------------------

/** How far over budget we silently look: +20%, at least 20 €, at most 150 €. null = no budget. */
export function stretchCapEur(maxPriceEur) {
  if (maxPriceEur === null || maxPriceEur === undefined) return null;
  return maxPriceEur + Math.min(150, Math.max(20, Math.round(maxPriceEur * 0.2)));
}

/** Over the user's budget but inside the silent stretch. */
export function isStretchPrice(priceEur, maxPriceEur) {
  return priceEur !== null && priceEur !== undefined && maxPriceEur !== null && maxPriceEur !== undefined
    && priceEur > maxPriceEur && priceEur <= stretchCapEur(maxPriceEur);
}

/**
 * A stretch pick earns a notification only when it clearly beats the best
 * in-budget pick (+8), or there is no in-budget pick and it is strong (85+).
 */
export function stretchWorthIt(stretchScore, bestInBudgetScore) {
  return bestInBudgetScore === null || bestInBudgetScore === undefined
    ? stretchScore >= 85
    : stretchScore >= bestInBudgetScore + 8;
}

// --- verdict (LLM comparison, with a no-LLM fallback) ----------------------------------

export const VERDICT_SYSTEM_PROMPT = `You compare second-hand listings for one buyer and rank them against each other. The options are already scored; your job is the comparison, not re-scoring.

For each option give a verdict:
- "buy": worth contacting now
- "wait": fine, but a better option here beats it, or the price should drop first
- "skip": not worth it next to the others (defects, risks, bad value)

Also give:
- why: ONE short line (max 15 words) why option 1 is the best of these, naming what it beats the others on. If none is worth buying, say so plainly.
- offer_eur: what to offer the seller of option 1 (below asking, realistic for Kleinanzeigen)
- walk_away_eur: the most to pay for option 1, at most the asking price

Use only the data given. No market-value claims. Keep it very short.`;

export const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdicts: { type: 'array', items: { type: 'string', enum: ['buy', 'wait', 'skip'] } },
    why: { type: 'string' },
    offer_eur: { type: ['integer', 'null'] },
    walk_away_eur: { type: ['integer', 'null'] },
  },
  required: ['verdicts', 'why', 'offer_eur', 'walk_away_eur'],
  additionalProperties: false,
};

const round5 = (n) => Math.max(5, Math.round(n / 5) * 5);

/** Offer 90% of asking, walk away at 95%, both rounded to 5 € and never above asking. */
export function fallbackPrices(priceEur) {
  if (!priceEur) return { offer_eur: null, walk_away_eur: null };
  const walk = Math.min(priceEur, round5(priceEur * 0.95));
  return { offer_eur: Math.min(walk, round5(priceEur * 0.9)), walk_away_eur: walk };
}

/**
 * No-LLM verdict from scores alone. picks: ranked best first, each with
 * evaluation.judgment.score and listing.price_eur. → { verdicts, why, offer_eur, walk_away_eur }
 */
export function fallbackVerdict(picks, threshold) {
  const verdicts = picks.map((pick, i) => {
    const score = pick.evaluation.judgment.score;
    if (i === 0 && score >= threshold) return 'buy';
    return score >= 60 ? 'wait' : 'skip';
  });
  const best = picks[0];
  const why = best.evaluation.judgment.score >= threshold
    ? `Best of ${picks.length}: ${best.evaluation.judgment.score}/100, nothing here beats it.`
    : `Nothing strong yet — best is ${best.evaluation.judgment.score}/100.`;
  return { verdicts, why, ...fallbackPrices(best.listing.price_eur) };
}

/** The model's answer, checked and clamped; throws on anything unusable (caller falls back). */
export function parseVerdict(raw, picks) {
  const verdict = validate(VERDICT_SCHEMA, raw);
  if (verdict.verdicts.length !== picks.length) {
    throw new Error(`verdict for ${verdict.verdicts.length} of ${picks.length} picks`);
  }
  const asking = picks[0].listing.price_eur;
  const fallback = fallbackPrices(asking);
  const clamp = (value, fallbackValue) =>
    (Number.isInteger(value) && value > 0 ? Math.min(value, asking ?? value) : fallbackValue);
  const walk = clamp(verdict.walk_away_eur, fallback.walk_away_eur);
  const offer = clamp(verdict.offer_eur, fallback.offer_eur);
  return {
    verdicts: verdict.verdicts,
    why: shorten(verdict.why.trim(), 140),
    offer_eur: offer !== null && walk !== null ? Math.min(offer, walk) : offer,
    walk_away_eur: walk,
  };
}

/** Cache key: regenerate when the compared picks or their prices change. */
export const verdictKey = (picks, stretchPick = null) =>
  [...picks, ...(stretchPick ? [stretchPick] : [])]
    .map((pick) => `${pick.evaluationId}:${pick.listing.price_eur ?? '?'}`).join(',');

// --- text --------------------------------------------------------------------------------

const priceOf = (pick) => (pick.listing.price_eur ? `${pick.listing.price_eur} €` : pick.listing.price_raw || '? €');

function pickLine(pick, index, verdict) {
  const { judgment, checks } = pick.evaluation;
  const rank = MEDALS[index] ?? `${index + 1}.`;
  const bits = [priceOf(pick)];
  const condition = judgment.product_assessment.tier;
  if (condition && condition !== 'unknown') bits.push(condition.replace('_', ' '));
  if (checks.distance_km !== null && checks.distance_km !== undefined) bits.push(`${checks.distance_km} km`);
  return `${rank} ${shorten(pick.listing.title, 40)} · ${bits.join(' · ')} ${VERDICT_MARKS[verdict] ?? ''}`.trimEnd();
}

/**
 * The verdict view as { text, plain, buttons }: header, BUY line + why + offer,
 * ranked options, optional 💡 stretch line. buttons: [[number, evaluationId]]
 * for offerKeyboard. verdict covers the first verdict.verdicts.length picks;
 * the rest get score-based marks.
 */
export function formatVerdictView({ spec, picks, total, verdict, stretchPick = null }) {
  const budget = spec.max_price_eur !== null ? ` ≤${spec.max_price_eur} €` : '';
  const lines = [`🔎 ${spec.query}${budget} · ${total} option${total === 1 ? '' : 's'}`];
  const buttons = [];
  if (picks.length) {
    const best = picks[0];
    const bestVerdict = verdict.verdicts[0] ?? 'wait';
    lines.push('', `${VERDICT_MARKS[bestVerdict]} ${bestVerdict.toUpperCase()} #1 ${shorten(best.listing.title, 44)} — ${priceOf(best)}`);
    if (verdict.why) lines.push(`Why: ${verdict.why}`);
    if (verdict.offer_eur) {
      lines.push(`💬 Offer ${verdict.offer_eur} €${verdict.walk_away_eur ? `, walk away at ${verdict.walk_away_eur} €` : ''}`);
    }
    lines.push('');
    picks.forEach((pick, i) => {
      const mark = verdict.verdicts[i]
        ?? (pick.evaluation.judgment.score >= 60 ? 'wait' : 'skip');
      lines.push(pickLine(pick, i, mark));
      buttons.push([i + 1, pick.evaluationId]);
    });
  }
  if (stretchPick) {
    const over = stretchPick.listing.price_eur - spec.max_price_eur;
    lines.push('', `💡 +${over} € over budget, worth it: ${shorten(stretchPick.listing.title, 40)} — ${priceOf(stretchPick)}`);
    buttons.push([buttons.length + 1, stretchPick.evaluationId]);
  }
  const plain = lines.join('\n');
  return { text: escapeHtml(plain, false), plain, buttons };
}

/** One digest line for /searches. cached: a stored verdict or null; best: { score, price_eur } or null. */
export function digestLine({ spec, cached, best, threshold }) {
  const budget = spec.max_price_eur !== null ? ` ≤${spec.max_price_eur} €` : '';
  const head = `🔎 ${spec.query}${budget}`;
  if (cached?.verdicts?.length) {
    const mark = VERDICT_MARKS[cached.verdicts[0]];
    const word = cached.verdicts[0] === 'buy' ? `buy now${cached.best_price_eur ? `: ${cached.best_price_eur} €` : ''}`
      : cached.verdicts[0] === 'wait' ? 'wait' : 'skip all';
    return `${head} · ${mark} ${word}`;
  }
  if (!best) return `${head} · 🟡 wait, nothing yet`;
  if (best.score >= threshold) return `${head} · 🟢 buy now${best.price_eur ? `: ${best.price_eur} €` : ''}`;
  if (best.score >= 60) return `${head} · 🟡 wait`;
  return `${head} · 🔴 skip all`;
}
