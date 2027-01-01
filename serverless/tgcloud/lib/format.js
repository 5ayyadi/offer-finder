// Telegram texts: the offer card, the ranked pick list with its number buttons,
// and the run summary. Telegram HTML (parse_mode "HTML"), or plain text as the
// fallback when Telegram rejects the markup. Only verified claims are shown; the
// long summaries stay in the database.

export const MESSAGE_LIMIT = 4096;
export const CAPTION_LIMIT = 1024;
export const OFFER_CALLBACK_PREFIX = 'offer:';

const MAX_CLAIMS = 3;
const TITLE_MAX = 42;
const CLAIM_MAX = 80;
const UNKNOWN_MAX = 40;
const LIST_TITLE_MAX = 50;
const SUMMARY_MAX = 160;
const BUTTONS_PER_ROW = 5;
const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };
const VERDICT_WORDS = { good: 'good', ok: 'OK', poor: 'poor', unclear: 'unclear' };
const MATCH_NOTES = { partial: ' · partly matches', unclear: ' · match unclear', mismatch: " · doesn't match" };
const TIER_WORDS = { top: 'top tier', upper_mid: 'upper mid', mid: 'mid tier', budget: 'budget', unknown: null };

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' };
export const escapeHtml = (text, quote = true) => text.replace(quote ? /[&<>"']/g : /[&<>]/g, (c) => ESCAPES[c]);

export const shorten = (text, limit) => (text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`);
export const plural = (n, noun) => `${n} ${noun}${n === 1 ? '' : 's'}`;

/** '67819 Rheinland-Pfalz - Kriegsfeld' → 'Kriegsfeld', '55118 Mainz' → 'Mainz'. */
export function town(locationText) {
  if (!locationText) return 'location unknown';
  return locationText.split(' - ').at(-1).replace(/^\d{5}\s+/, '').trim() || locationText;
}

// --- the offer card -----------------------------------------------------------------------

/** evaluation: { judgment, checks }. */
export function formatOffer(listing, evaluation, { limit = MESSAGE_LIMIT, html = true } = {}) {
  const { judgment, checks } = evaluation;
  const product = judgment.product_assessment;
  const deal = judgment.deal_assessment;
  const text = (value) => (html ? escapeHtml(value) : value);
  const bold = (value) => (html ? `<b>${value}</b>` : value);

  const header = bold(text(`${judgment.score}/100 — ${shorten(listing.title, TITLE_MAX)} — ${listing.price_raw || 'price unknown'}`));
  let place = town(listing.location_text);
  if (checks.distance_km !== null) place += ` · ${checks.distance_km} km`;
  const highlights = judgment.highlights.filter((c) => c.verified).map((c) => c.claim);
  const concerns = [...judgment.concerns]
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .filter((c) => c.verified)
    .map((c) => c.claim);
  const unknowns = judgment.unknowns.slice(0, MAX_CLAIMS).map((u) => shorten(u, UNKNOWN_MAX)).join(', ');
  const verdict = `${bold('Verdict:')} ${VERDICT_WORDS[deal.verdict]} deal · ${VERDICT_WORDS[product.verdict]} product${MATCH_NOTES[product.requirements_match] ?? ''}`;
  const link = html ? `<a href="${escapeHtml(listing.url)}">View listing</a>` : listing.url;

  const build = (claims, withUnknowns) => {
    const blocks = [[header, text(place)]];
    for (const [title, items] of [['Matches', highlights], ['Concerns', concerns]]) {
      if (items.slice(0, claims).length) blocks.push([bold(title), ...items.slice(0, claims).map((item) => `• ${text(shorten(item, CLAIM_MAX))}`)]);
    }
    if (withUnknowns && unknowns) {
      const line = text(`Unknown: ${unknowns}`);
      blocks.push([html ? `<i>${line}</i>` : line]);
    }
    blocks.push([verdict, link]);
    return blocks.map((block) => block.join('\n')).join('\n\n');
  };

  // Drop detail (never cut through markup) until it fits the limit.
  for (const [claims, withUnknowns] of [[MAX_CLAIMS, true], [MAX_CLAIMS, false], [2, false], [1, false]]) {
    const message = build(claims, withUnknowns);
    if (message.length <= limit) return message;
  }
  return build(0, false);
}

// --- the pick list -----------------------------------------------------------------------------

/** pick: { listing, evaluation: { judgment, checks }, evaluationId, seenBefore }. */
function listEntry(number, pick, html) {
  const { judgment, checks } = pick.evaluation;
  const text = (value) => (html ? escapeHtml(value) : value);
  const heading = text(`${number}. ${judgment.score}/100 · ${shorten(pick.listing.title, LIST_TITLE_MAX)} — ${pick.listing.price_raw || 'price unknown'}`);
  let place = town(pick.listing.location_text);
  if (checks.distance_km !== null) {
    place += ` · ${checks.distance_km} km`;
    if (checks.nearest_location) place += ` from ${checks.nearest_location}`;
  }
  const details = [place];
  const tier = TIER_WORDS[judgment.product_assessment.tier];
  if (tier) details.push(tier);
  if (pick.seenBefore) details.push('seen before');
  return [
    html ? `<b>${heading}</b>` : heading,
    text(details.join(' · ')),
    text(shorten(judgment.product_assessment.summary, SUMMARY_MAX)),
    text(shorten(judgment.deal_assessment.summary, SUMMARY_MAX)),
  ].join('\n');
}

/** The ranked list as messages that each fit the limit: [{ text, buttons: [[number, evaluationId]] }]. */
export function formatPickList(picks, header, { limit = MESSAGE_LIMIT, html = true } = {}) {
  const chunks = [];
  let blocks = [html ? escapeHtml(header, false) : header];
  let buttons = [];
  picks.forEach((pick, i) => {
    const entry = listEntry(i + 1, pick, html);
    if (buttons.length && [...blocks, entry].join('\n\n').length > limit) {
      chunks.push({ text: blocks.join('\n\n'), buttons });
      blocks = [];
      buttons = [];
    }
    blocks.push(entry);
    buttons.push([i + 1, pick.evaluationId]);
  });
  chunks.push({ text: blocks.join('\n\n'), buttons });
  return chunks;
}

export function offerKeyboard(buttons) {
  const keys = buttons.map(([n, evaluationId]) => ({ text: String(n), callback_data: `${OFFER_CALLBACK_PREFIX}${evaluationId}` }));
  const rows = [];
  for (let i = 0; i < keys.length; i += BUTTONS_PER_ROW) rows.push(keys.slice(i, i + BUTTONS_PER_ROW));
  return { inline_keyboard: rows };
}

// --- run summary -----------------------------------------------------------------------------------

export const emptyReport = () => ({
  found: 0, new: 0, out_of_range: 0, fetched: 0, fetch_failed: 0,
  evaluated: 0, evaluation_failed: 0, recommended: 0, best_score: null, stopped_reason: null,
});

export function formatSummary(report, threshold) {
  const lines = report.found === 0
    ? ['No listings found for this search.']
    : [`Checked ${report.found} listings: ${report.evaluated} evaluated, ${report.recommended} recommended.`];
  if (report.recommended === 0 && report.best_score !== null) lines.push(`Nothing reached ${threshold}/100 — best was ${report.best_score}/100.`);
  if (report.out_of_range) lines.push(`${report.out_of_range} were outside your price range or radius.`);
  if (report.fetch_failed) lines.push(`${report.fetch_failed} detail page(s) could not be loaded.`);
  if (report.evaluation_failed) lines.push(`${report.evaluation_failed} could not be evaluated (will retry next time).`);
  if (report.stopped_reason) lines.push(`Stopped early: ${report.stopped_reason}`);
  return lines.join('\n');
}
