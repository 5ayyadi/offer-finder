// Turn a short conversation into a search spec. The user confirms the spec
// before anything is searched, which is also where a wrong PLZ gets caught (the
// PLZ table has no place names, so the LLM proposes one per place). The spec
// also carries the LLM's quality guide for the category, so every listing of the
// search is judged against the same idea of "the best".
import { validate } from './validate.js';

export const SYSTEM_PROMPT = `You help a buyer turn a wish into a search on Kleinanzeigen.de (German classifieds). Any product category.

The buyer is always after the best product they can get for their budget: buying second-hand makes good products affordable (e.g. a used LG C1 OLED for the price of a new budget TV). So the buyer usually names only a category ("a router", "a 65 inch TV"). Never ask which brand or model they want, and don't turn brands into requirements unless the buyer named one.

From the conversation, fill in a search spec:
- query: 1-4 German search keywords for the category, as a seller would write them in a listing title (e.g. "WLAN Router", "OLED 65 Zoll", "Rennrad 56"). No brands or models unless the buyer named one. No filler words.
- product_summary: one short sentence describing what the buyer wants.
- requirements: hard requirements the buyer stated or clearly implied.
- nice_to_have: preferences the buyer mentioned that are not hard requirements.
- min_price_eur / max_price_eur: only if the buyer gave a budget. "under 700" or "around 700" means max_price_eur 700.
- locations: every place the buyer named, each with name (as written) and plz (a 5-digit German postal code for that place, the buyer will confirm it). [] if no place was named.
- radius_km: only if the buyer gave a distance, otherwise null. One radius applies around every place.
- quality_guide: 2-3 short sentences from your general product knowledge on what to look for in this category at this budget on the second-hand market: which model families or specs are top tier, which are solid mid-range, and which to avoid (outdated, budget, known problems). Name examples, not a complete list. Write it in English.

Never invent requirements, budgets or places the buyer did not state or clearly imply. Use null or [] for anything unknown.
If something essential is missing (what product it is, or the search would be far too broad to be useful), set ready=false and ask ONE short question. Write the question in the language the buyer writes in (English if they write English), even though the search keywords are German. Otherwise set ready=true and question=null. Prefer ready=true; do not ask about things that are merely nice to know.`;

/** Asked by code, not the model: with many users there is no home postcode to fall back to. */
export const PLACE_QUESTION = 'Where should I search? Name one or more cities or postcodes.';

const NULLABLE_STRING = { type: ['string', 'null'] };
const NULLABLE_INT = { type: ['integer', 'null'] };
const STRING_LIST = { type: 'array', items: { type: 'string' } };

export const SPEC_SCHEMA = {
  type: 'object',
  properties: {
    ready: { type: 'boolean' },
    question: NULLABLE_STRING,
    query: NULLABLE_STRING,
    product_summary: NULLABLE_STRING,
    requirements: STRING_LIST,
    nice_to_have: STRING_LIST,
    min_price_eur: NULLABLE_INT,
    max_price_eur: NULLABLE_INT,
    locations: {
      type: 'array',
      items: {
        type: 'object',
        properties: { name: NULLABLE_STRING, plz: NULLABLE_STRING },
        required: ['name', 'plz'],
        additionalProperties: false,
      },
    },
    radius_km: NULLABLE_INT,
    quality_guide: NULLABLE_STRING,
  },
  required: ['ready', 'question', 'query', 'product_summary', 'requirements', 'nice_to_have', 'min_price_eur', 'max_price_eur', 'locations', 'radius_km', 'quality_guide'],
  additionalProperties: false,
};

export class SpecError extends Error {
  // The conversation couldn't be turned into a spec. .calls: the LLM request records (search_logs).
  constructor(message, { cause, calls = [] } = {}) {
    super(message, { cause });
    this.calls = calls;
  }
}

const SPEC_DEFAULTS = {
  question: null, query: null, product_summary: null, requirements: [], nice_to_have: [],
  min_price_eur: null, max_price_eur: null, locations: [], radius_km: null, quality_guide: null,
};

/** Only `ready` is required; everything else defaults to null / [] like the old pydantic model. */
export function parseSpecResponse(raw) {
  const parsed = { ...SPEC_DEFAULTS, ...raw };
  if (Array.isArray(parsed.locations)) {
    parsed.locations = parsed.locations.map((place) => ({ name: null, plz: null, ...place }));
  }
  return validate(SPEC_SCHEMA, parsed);
}

function userPrompt(history, asked, maxQuestions) {
  const transcript = history.map(({ role, text }) => `${role}: ${text}`).join('\n');
  let prompt = `Conversation so far:\n${transcript}\n\nQuestions asked so far: ${asked} of at most ${maxQuestions}.`;
  if (asked >= maxQuestions) {
    prompt += '\nDo not ask another question: set ready=true and fill in the spec with what is known.';
  }
  return prompt;
}

/**
 * history: [{ role: 'user' | 'assistant', text }]. Resolves to { question, calls } or { spec, calls }
 * (calls: the LLM request records, for search_logs). Throws SpecError (with .calls).
 * llm: complete({ task, system, user, schema, parse }) → { value, calls, ... } (see lib/llm.js).
 */
export async function nextTurn(history, llm, { maxQuestions = 3, defaultRadiusKm = 20 } = {}) {
  const asked = history.filter(({ role }) => role === 'assistant').length;
  let parsed;
  let calls;
  try {
    ({ value: parsed, calls = [] } = await llm.complete({
      task: 'spec',
      system: SYSTEM_PROMPT,
      user: userPrompt(history, asked, maxQuestions),
      schema: SPEC_SCHEMA,
      parse: parseSpecResponse,
    }));
  } catch (error) {
    throw new SpecError(`could not build a search spec: ${error.message}`, { cause: error, calls: error.calls ?? [] });
  }

  if (!parsed.ready && parsed.question && asked < maxQuestions) return { question: parsed.question, calls };
  if (!parsed.query) {
    // valid JSON, but unusable: the API call succeeded, the output failed validation
    const message = 'model returned neither a question nor a search query';
    const last = calls.length - 1;
    if (last >= 0) calls[last] = { ...calls[last], json_valid: false, validation_error: message };
    throw new SpecError(message, { calls });
  }

  const locations = parsed.locations
    .filter((place) => place.plz && /^\d{5}$/.test(place.plz))
    .map(({ name, plz }) => ({ name, plz }));
  if (locations.length === 0) return { question: PLACE_QUESTION, calls };

  return {
    calls,
    spec: {
      query: parsed.query,
      product_summary: parsed.product_summary || parsed.query,
      requirements: parsed.requirements,
      nice_to_have: parsed.nice_to_have,
      min_price_eur: parsed.min_price_eur,
      max_price_eur: parsed.max_price_eur,
      locations,
      radius_km: parsed.radius_km ?? defaultRadiusKm,
      quality_guide: parsed.quality_guide,
    },
  };
}

// --- text for people and logs --------------------------------------------------------------

export function priceText(spec) {
  const { min_price_eur: min, max_price_eur: max } = spec;
  if (min !== null && max !== null) return `€${min}–€${max}`;
  if (max !== null) return `up to €${max}`;
  if (min !== null) return `from €${min}`;
  return 'any price';
}

const distanceText = (spec) => (spec.radius_km !== null ? `within ${spec.radius_km} km` : 'any distance');
const label = (location) => location.name || `PLZ ${location.plz}`;

/** 'Wiesbaden, Mainz within 20 km': short, for logs and the result list. */
export const placesText = (spec) => `${spec.locations.map(label).join(', ')} ${distanceText(spec)}`;

/** The spec on one line, for the logs. */
export const logLine = (spec) => `"${spec.query}", ${priceText(spec)}, ${placesText(spec)}`;

export function describe(spec) {
  const places = spec.locations.map((l) => (l.name ? `${l.name} (PLZ ${l.plz})` : `PLZ ${l.plz}`)).join(', ');
  const distance = distanceText(spec) + (spec.locations.length > 1 && spec.radius_km !== null ? ' of each' : '');
  const lines = [
    `Search: "${spec.query}"`,
    `Looking for: ${spec.product_summary}`,
    `Must have: ${spec.requirements.join(', ') || '-'}`,
    `Nice to have: ${spec.nice_to_have.join(', ') || '-'}`,
    `Price: ${priceText(spec)}`,
    `Location: ${places}, ${distance}`,
  ];
  if (spec.quality_guide) lines.push(`Best looks like: ${spec.quality_guide}`);
  return lines.join('\n');
}
