// Regex-first extraction of structured fields from Kleinanzeigen HTML/text.
//
// Every extractor returns a field value { value, source, confidence } so a
// missing field stays explicitly unknown (value null, source 'none') instead of
// being silently defaulted.

import { clock, dayInGermany } from './clock.js';
import { hints } from './redflags.js';

const unknown = () => ({ value: null, source: 'none', confidence: 0 });
const found = (value, confidence) => ({ value, source: 'regex', confidence });

// --- fields ------------------------------------------------------------------------

export function extractPriceEur(text) {
  const match = /(\d{1,3}(?:\.\d{3})*)(?:,(\d{1,2}))?\s*€/.exec(text);
  return match ? found(Number(match[1].replaceAll('.', '')), 0.95) : unknown();
}

export function extractPlz(text) {
  const match = /\b(\d{5})\b/.exec(text);
  return match ? found(match[1], 0.9) : unknown();
}

const CONDITION_PHRASES = ['neuwertig', 'sehr guter Zustand', 'guter Zustand', 'gebrauchsspuren', 'defekt', 'gebraucht'];

export function extractConditionText(text) {
  const lowered = text.toLowerCase();
  const phrase = CONDITION_PHRASES.find((p) => lowered.includes(p.toLowerCase()));
  return phrase ? found(phrase, 0.7) : unknown();
}

/** Today's date in Germany as 'YYYY-MM-DD' (listing dates are German local dates). */
export const todayInGermany = () => dayInGermany(clock.now());

function dayNumber(year, month, day) {
  const time = Date.UTC(year, month - 1, day);
  const check = new Date(time);
  // Date.UTC rolls 31.02. over into March; an impossible date is not a date
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return null;
  return time / 86_400_000;
}

/** today: 'YYYY-MM-DD' (default: today in Germany). */
export function extractPostedDaysAgo(text, today = todayInGermany()) {
  const lowered = text.toLowerCase();
  if (lowered.includes('heute')) return found(0, 0.9);
  if (lowered.includes('gestern')) return found(1, 0.9);

  const relative = /vor\s+(\d+)\s+Tag/.exec(text);
  if (relative) return found(Number(relative[1]), 0.85);

  const absolute = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(text);
  if (absolute) {
    const posted = dayNumber(Number(absolute[3]), Number(absolute[2]), Number(absolute[1]));
    const [y, m, d] = today.split('-').map(Number);
    if (posted !== null) return found(dayNumber(y, m, d) - posted, 0.9);
  }
  return unknown();
}

// --- HTML ------------------------------------------------------------------------------

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  auml: 'ä', ouml: 'ö', uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß',
  euro: '€', ndash: '–', mdash: '—', hellip: '…', bdquo: '„', ldquo: '“', rdquo: '”',
  sbquo: '‚', lsquo: '‘', rsquo: '’', laquo: '«', raquo: '»', deg: '°', sup2: '²', sup3: '³',
  middot: '·', bull: '•', times: '×', copy: '©', reg: '®', trade: '™', eacute: 'é', egrave: 'è',
};

export function unescapeHtml(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (entity, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : Number(body.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return NAMED_ENTITIES[body] ?? entity;
  });
}

export function cleanHtmlText(raw) {
  return unescapeHtml(raw.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

const ARTICLE_RE = /data-adid="(\d+)"\s+data-href="(\/s-anzeige\/[^"]+)"/g;
const TITLE_JSON_RE = /"title":"((?:[^"\\]|\\.)*)"/;
const LOCATION_RE = /locationOutline.*?<\/svg><span>([^<]+)<\/span>/s;
const DATE_RE = /calendarOutline.*?<\/svg><span>([^<]+)<\/span>/s;
const CARD_PRICE_RE = />([0-9][0-9.,]*\s*€[^<]*)</;
const RESULTS_CONTAINER_MARKER = 'id="srchrslt-';

/** Listing cards of a search results page: { listing_id, url, title, price_raw, location_text, posted_at_raw }. */
export function parseSearchResults(html) {
  const matches = [...html.matchAll(ARTICLE_RE)];
  if (matches.length === 0) {
    if (html.includes(RESULTS_CONTAINER_MARKER)) return []; // a real results page that just has zero hits
    throw new Error('no listing cards found on search-results page — layout may have changed');
  }
  return matches.map((match, i) => {
    const [, listingId, path] = match;
    const chunk = html.slice(match.index, i + 1 < matches.length ? matches[i + 1].index : html.length);
    const title = TITLE_JSON_RE.exec(chunk);
    const parts = path.split('/');
    return {
      listing_id: listingId,
      url: `https://www.kleinanzeigen.de${path}`,
      title: title ? unescapeHtml(title[1]) : parts.at(-2),
      price_raw: CARD_PRICE_RE.exec(chunk)?.[1].trim() ?? null,
      location_text: LOCATION_RE.exec(chunk)?.[1].trim() ?? null,
      posted_at_raw: DATE_RE.exec(chunk)?.[1].trim() ?? null,
    };
  });
}

const DETAIL_TITLE_RE = /<h1[^>]*>(.*?)<\/h1>/s;
const DETAIL_DESCRIPTION_RE = /id="viewad-description-text"[^>]*>(.*?)<\/p>/s;
const DETAIL_LOCALITY_RE = /id="viewad-locality"[^>]*>(.*?)</s;
const DETAIL_PRICE_RE = /id="viewad-price"[^>]*>(.*?)</s;
const DETAIL_POSTED_RE = /icon-calendar-gray-simple"[^>]*><\/i><span>([^<]+)<\/span>/;
const ATTRIBUTE_RE = /<li class="addetailslist--detail">\s*(.*?)<span class="addetailslist--detail--value"[^>]*>\s*(.*?)\s*<\/span>/gs;
const SHIPPING_RE = /class="boxedarticle--details--shipping"[^>]*>\s*([^<]+)/;
const GALLERY_IMAGE_RE = /data-imgsrc="(https:\/\/img\.kleinanzeigen\.de\/[^"?]+)/g;
const LARGE_IMAGE_RULE = '?rule=$_59.JPG';

const cleanOrNull = (match) => (match ? cleanHtmlText(match[1]) : null);

/** A listing's detail page: { title, description, location_text, price_raw, posted_raw, image_urls, attributes }. */
export function parseDetailPage(html) {
  const title = DETAIL_TITLE_RE.exec(html);
  const description = DETAIL_DESCRIPTION_RE.exec(html);
  if (!title || !description) {
    throw new Error('could not find title/description on detail page — layout may have changed');
  }
  return {
    title: cleanHtmlText(title[1]),
    description: cleanHtmlText(description[1]),
    location_text: cleanOrNull(DETAIL_LOCALITY_RE.exec(html)),
    price_raw: cleanOrNull(DETAIL_PRICE_RE.exec(html)),
    posted_raw: cleanOrNull(DETAIL_POSTED_RE.exec(html)),
    image_urls: [...new Set([...html.matchAll(GALLERY_IMAGE_RE)].map((m) => m[1]))].map((base) => base + LARGE_IMAGE_RULE),
    attributes: attributes(html),
  };
}

/** Kleinanzeigen's structured listing fields (Art, Zustand, ...) plus the shipping line. */
function attributes(html) {
  const result = {};
  for (const [, key, value] of html.matchAll(ATTRIBUTE_RE)) {
    const k = cleanHtmlText(key);
    const v = cleanHtmlText(value);
    if (k && v) result[k] = v;
  }
  const shipping = SHIPPING_RE.exec(html);
  if (shipping && cleanHtmlText(shipping[1])) result.Versand = cleanHtmlText(shipping[1]);
  return result;
}

// --- facts (layer 1 of evaluation) ---------------------------------------------------------

/**
 * Only what the listing itself states. The asking price comes from the price
 * field alone — a number in the description may be the Neupreis.
 */
export function extractFacts(listing, today = todayInGermany()) {
  const { description } = listing;
  const attrs = listing.attributes ?? {};
  return {
    title: listing.title,
    description,
    price_raw: listing.price_raw,
    price_eur: extractPriceEur(listing.price_raw ?? ''),
    plz: extractPlz(listing.location_text ?? ''),
    location_text: listing.location_text,
    condition: attrs.Zustand ? found(attrs.Zustand, 0.95) : extractConditionText(description ?? ''),
    posted_days_ago: extractPostedDaysAgo(listing.posted_at_raw ?? '', today),
    image_count: listing.image_urls.length,
    redflag_hints: hints(`${listing.title} ${description ?? ''} ${attrs.Versand ?? ''}`),
    attributes: attrs,
  };
}
