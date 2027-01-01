// Layer 3 of evaluation: the LLM's judgment, grounded in layers 1 and 2.
//
// The model sees the listing text, the regex facts (null = not stated) and the
// deterministic checks. It must back each highlight/concern with a verbatim
// quote or a `fact:<name>` citation; verifyEvidence() checks that in code, so
// unsupported claims never reach a user. Everything the model saw is stored with
// the result so it can be replayed against a hand-labelled set later.
//
// Changing the prompt or the schema? Bump EVALUATOR_PROMPT_VERSION: evaluations
// are cached per (listing, search, prompt version).
import { validate } from './validate.js';

export const EVALUATOR_PROMPT_VERSION = '2026-10-17.1';

export const SYSTEM_PROMPT = `You evaluate one Kleinanzeigen.de listing (German classifieds) for a buyer. Judge two things separately:

The buyer always wants the best product their budget can buy: second-hand makes top products affordable, so a top-tier product at a fair price beats a budget product at a low price.

1. product_assessment: the product itself, ignoring the price. Does it match the buyer's requirements (requirements_match)? A product that clearly lacks a stated requirement is "mismatch"; if the listing doesn't say, use "unclear". And where does it sit in its category (tier), judged against the spec's quality_guide (if there is one) and your general product knowledge:
   - "top": flagship or best-in-class of its category (e.g. an LG C1 OLED TV)
   - "upper_mid": clearly above average, a strong choice
   - "mid": ordinary, nothing wrong with it but nothing special
   - "budget": entry-level, low-end, or so outdated that it is no longer a good buy
   - "unknown": the listing doesn't say enough to tell what the product is
   Infer the product from the title, description and attributes; the exact model does not have to be named, but don't go beyond what they support.
2. deal_assessment: this listing as a purchase, ignoring how good the product is in general. Consider the price against the buyer's budget, condition, defects, completeness (accessories, cables, remote, ...), missing information, seller or listing red flags (shipping only, unusual payment methods, vague or copied text, too good to be true), and distance.

A great product at a bad price is product "good" / deal "poor". A mediocre product at a great price can be product "ok" / deal "good".

Grounding rules:
- Use only the listing text, facts and checks given to you. You know nothing else about this listing or seller.
- General product knowledge (what a model series is known for) is allowed in product_assessment.summary, phrased as general knowledge, never as something the listing says.
- There is no market price data. Never claim a price is below or above "market value", "typical price" or similar. Judge the price only against the buyer's budget and what the listing itself states (condition, included items, a stated Neupreis).
- Never turn missing information into a fact. Anything not stated goes into unknowns. Do not guess age, condition or included items.
- Every highlight and every concern needs evidence: either a short exact quote copied verbatim from the title or description, or "fact:<name>" citing one of the provided facts or checks by its key (for example "fact:over_budget_eur").
- Trust the deterministic checks. Do not redo distance or price arithmetic.
- Red-flag hints are keyword matches and can be false positives. Read the text yourself.

score (0-100): how worthwhile it is for this buyer to contact the seller. 80+ strong candidate, 60-79 worth a look, below 60 not worth it. A clear requirements mismatch or a serious red flag belongs below 40. Product tier weighs heavily: a "top" or "upper_mid" product in fine condition at an acceptable price deserves 80+; scores of "mid" products are capped at 70 and "budget" products at 55 afterwards.
confidence: how sure you can be, given how much the listing says.
Write in English and keep it short, it is read on a phone:
- each highlight and concern claim: a phrase of at most 6 words, like "Remote included" or "Small pixel defect on the edge"
- each unknown: at most 4 words, like "model year" or "power cable included"
- each summary: one short sentence.`;

const VERDICT = { type: 'string', enum: ['good', 'ok', 'poor', 'unclear'] };
const CLAIM_PROPERTIES = { claim: { type: 'string' }, evidence: { type: 'string' } };

export const JUDGMENT_SCHEMA = {
  type: 'object',
  properties: {
    product_assessment: {
      type: 'object',
      properties: {
        verdict: VERDICT,
        requirements_match: { type: 'string', enum: ['match', 'partial', 'mismatch', 'unclear'] },
        tier: { type: 'string', enum: ['top', 'upper_mid', 'mid', 'budget', 'unknown'] },
        summary: { type: 'string' },
      },
      required: ['verdict', 'requirements_match', 'tier', 'summary'],
      additionalProperties: false,
    },
    deal_assessment: {
      type: 'object',
      properties: { verdict: VERDICT, summary: { type: 'string' } },
      required: ['verdict', 'summary'],
      additionalProperties: false,
    },
    highlights: {
      type: 'array',
      items: { type: 'object', properties: CLAIM_PROPERTIES, required: ['claim', 'evidence'], additionalProperties: false },
    },
    concerns: {
      type: 'array',
      items: {
        type: 'object',
        properties: { ...CLAIM_PROPERTIES, severity: { type: 'string', enum: ['low', 'medium', 'high'] } },
        required: ['claim', 'evidence', 'severity'],
        additionalProperties: false,
      },
    },
    unknowns: { type: 'array', items: { type: 'string' } },
    score: { type: 'integer', minimum: 0, maximum: 100 },
    confidence: { type: 'string', enum: ['low', 'medium', 'high'] },
  },
  required: ['product_assessment', 'deal_assessment', 'highlights', 'concerns', 'unknowns', 'score', 'confidence'],
  additionalProperties: false,
};

export class EvaluationError extends Error {
  // The listing couldn't be evaluated this time; it stays pending and is retried on the next run.
  // .calls: the LLM request records that were made (search_logs).
}

/** The model's raw answer as a judgment: lists default to [], tier to 'unknown'; anything else missing throws. */
export function parseJudgment(raw) {
  const judgment = { highlights: [], concerns: [], unknowns: [], ...raw };
  if (judgment.product_assessment && typeof judgment.product_assessment === 'object') {
    judgment.product_assessment = { tier: 'unknown', ...judgment.product_assessment };
  }
  return validate(JUDGMENT_SCHEMA, judgment);
}

function factsForPrompt(facts) {
  return {
    price_eur: facts.price_eur.value,
    price_field: facts.price_raw,
    plz: facts.plz.value,
    location: facts.location_text,
    condition: facts.condition.value,
    posted_days_ago: facts.posted_days_ago.value,
    image_count: facts.image_count,
    attributes: facts.attributes,
    redflag_hints: facts.redflag_hints,
  };
}

const specForPrompt = (spec) => ({
  query: spec.query,
  product_summary: spec.product_summary,
  requirements: spec.requirements,
  nice_to_have: spec.nice_to_have,
  min_price_eur: spec.min_price_eur,
  max_price_eur: spec.max_price_eur,
  locations: spec.locations.map(({ name, plz }) => ({ name, plz })),
  radius_km: spec.radius_km,
  quality_guide: spec.quality_guide,
});

const checksForPrompt = (checks) => ({
  distance_km: checks.distance_km,
  nearest_location: checks.nearest_location,
  within_radius: checks.within_radius,
  price_within_budget: checks.price_within_budget,
  over_budget_eur: checks.over_budget_eur,
  missing_fields: checks.missing_fields,
  hard_fail_reasons: checks.hard_fail_reasons,
});

export function buildUserPrompt(facts, checks, spec) {
  const listingText =
    `Title: ${facts.title}\n` +
    `Price field: ${facts.price_raw || '(none)'}\n` +
    `Location: ${facts.location_text || '(none)'}\n` +
    `Description:\n${facts.description || '(no description)'}`;
  return (
    `BUYER'S SEARCH SPEC\n${JSON.stringify(specForPrompt(spec), null, 2)}\n\n` +
    `LISTING TEXT\n${listingText}\n\n` +
    `FACTS (regex-extracted from the listing, null = not stated)\n${JSON.stringify(factsForPrompt(facts), null, 2)}\n\n` +
    `DETERMINISTIC CHECKS (exact, trust these)\n${JSON.stringify(checksForPrompt(checks), null, 2)}`
  );
}

// --- evidence ----------------------------------------------------------------------------

const QUOTE_EDGES = /^["'„“”‚‘’«»]+|["'„“”‚‘’«»]+$/g;
const MIN_QUOTE_LENGTH = 3;

// casefold (ß → ss), drop surrounding quote marks, collapse whitespace
const normalize = (text) =>
  text.toLowerCase().replaceAll('ß', 'ss').trim().replace(QUOTE_EDGES, '').trim().split(/\s+/).filter(Boolean).join(' ');

function isEmpty(value) {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  return typeof value === 'object' && Object.keys(value).length === 0;
}

function isSupported(evidence, listingText, citeable) {
  const trimmed = evidence.trim();
  if (trimmed.startsWith('fact:')) {
    const key = trimmed.slice('fact:'.length).trim();
    return Object.hasOwn(citeable, key) && !isEmpty(citeable[key]);
  }
  const fragments = trimmed.split(/\.\.\.|…/).map(normalize).filter(Boolean);
  return fragments.length > 0 && fragments.every((part) => part.length >= MIN_QUOTE_LENGTH && listingText.includes(part));
}

/** Sets `verified` on every highlight and concern; whatever the model said about it is ignored. */
export function verifyEvidence(judgment, facts, checks) {
  const listingText = normalize(`${facts.title} ${facts.description ?? ''}`);
  const citeable = { ...factsForPrompt(facts), ...checks };
  const check = (claim) => ({ ...claim, verified: isSupported(claim.evidence, listingText, citeable) });
  return { ...judgment, highlights: judgment.highlights.map(check), concerns: judgment.concerns.map(check) };
}

// --- verdict ----------------------------------------------------------------------------------

export const TIER_SCORE_CAPS = { mid: 70, budget: 55 };

/** The buyer wants the best: lower tiers can't score high, whatever the model said. */
export function capScore(judgment) {
  const cap = TIER_SCORE_CAPS[judgment.product_assessment.tier];
  return cap === undefined || judgment.score <= cap ? judgment : { ...judgment, score: cap };
}

/** Could be shown to someone at all: no hard fail and not a requirements mismatch. */
export const isEligible = (judgment, checks) =>
  checks.hard_fail_reasons.length === 0 && judgment.product_assessment.requirements_match !== 'mismatch';

export const isRecommended = (judgment, checks, threshold) => isEligible(judgment, checks) && judgment.score >= threshold;

/**
 * llm: lib/llm.js (or a test fake) — complete({ system, user, schema, parse }) →
 * { value, raw, provider, model }, throwing when no provider could answer.
 */
export async function evaluate({ listing, spec, searchId, facts, checks, llm, threshold }) {
  const userPrompt = buildUserPrompt(facts, checks, spec);
  let answer;
  try {
    answer = await llm.complete({ task: 'evaluate', system: SYSTEM_PROMPT, user: userPrompt, schema: JUDGMENT_SCHEMA, parse: parseJudgment });
  } catch (error) {
    const failed = new EvaluationError(`evaluating ${listing.listing_id} failed: ${error.message}`, { cause: error });
    failed.calls = error.calls ?? [];
    throw failed;
  }
  const judgment = capScore(verifyEvidence(answer.value, facts, checks));
  return {
    listing_id: listing.listing_id,
    search_id: searchId,
    facts,
    checks,
    judgment,
    eligible: isEligible(judgment, checks),
    recommended: isRecommended(judgment, checks, threshold),
    provider: answer.provider,
    model: answer.model,
    prompt_version: EVALUATOR_PROMPT_VERSION,
    user_prompt: userPrompt,
    raw_response: answer.raw,
    llm_calls: answer.calls ?? [],
  };
}
