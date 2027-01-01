// Kleinanzeigen search URLs for a spec, one per location. Uses the site's own
// search-form endpoint so Kleinanzeigen resolves the PLZ to its internal location
// id. Server-side filtering is never trusted alone: price and distance are
// re-checked in code. (The isolate has no URLSearchParams, hence formEncode.)
// The price cap sent to the site is the silent stretch cap (lib/verdict.js):
// listings a bit over budget are collected too, and only surfaced when they
// clearly beat everything in budget.
import { stretchCapEur } from './verdict.js';

const SEARCH_FORM_URL = 'https://www.kleinanzeigen.de/s-suchanfrage.html';

const formEncode = (value) => encodeURIComponent(String(value)).replace(/%20/g, '+');

export function buildSearchUrl(spec, location) {
  const params = [['keywords', spec.query], ['locationStr', location.plz]];
  if (spec.radius_km !== null) params.push(['radius', spec.radius_km]);
  if (spec.min_price_eur !== null) params.push(['minPrice', spec.min_price_eur]);
  if (spec.max_price_eur !== null) params.push(['maxPrice', stretchCapEur(spec.max_price_eur)]);
  return `${SEARCH_FORM_URL}?${params.map(([k, v]) => `${k}=${formEncode(v)}`).join('&')}`;
}

export const buildSearchUrls = (spec) => spec.locations.map((location) => ({ location, url: buildSearchUrl(spec, location) }));
