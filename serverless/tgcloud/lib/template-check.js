// Checks of the messages we build before they go to Telegram (pure code, no LLM):
// markup that parse_mode "HTML" accepts, values that leaked into the text, the length
// limits, and the sections the pick list and the offer card must have. Each check
// returns a list of problems ([] = fine); search_logs records them.

const BYTES = new TextEncoder();
const CALLBACK_LIMIT = 64; // bytes

// Telegram's HTML subset (Bot API "HTML style"), and which attributes each tag may carry
const TAGS = {
  b: [], strong: [], i: [], em: [], u: [], ins: [], s: [], strike: [], del: [],
  'tg-spoiler': [], blockquote: ['expandable'], pre: [], code: ['class'],
  a: ['href'], span: ['class'], 'tg-emoji': ['emoji-id'],
};
const REQUIRED_ATTRIBUTE = { a: 'href', span: 'class', 'tg-emoji': 'emoji-id' };

// a tag, a bare '<', an entity Telegram knows, or a bare '&'
const TOKEN = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s[^<>]*)?)>|<|&(?:#\d+|#x[0-9a-fA-F]+|lt|gt|amp|quot);|&/g;
const ATTRIBUTE = /([a-zA-Z-]+)(?:\s*=\s*"([^"]*)")?/g;

// values code should never print: a missing field shows up as one of these
const LEAKS = /\bundefined\b|\bNaN\b|\[object Object\]|\bnull\b/;

/** Markup problems for parse_mode HTML: unknown or unbalanced tags, unescaped < and &. */
export function checkMarkup(text) {
  const problems = [];
  const open = [];
  for (const match of text.matchAll(TOKEN)) {
    const [token, closing, rawName, rawAttributes] = match;
    if (token === '<') {
      problems.push(`unescaped < at ${match.index}`);
      continue;
    }
    if (token === '&') {
      problems.push(`unescaped & at ${match.index}`);
      continue;
    }
    if (!rawName) continue; // an entity
    const name = rawName.toLowerCase();
    if (!(name in TAGS)) {
      problems.push(`tag <${name}> is not allowed`);
      continue;
    }
    if (closing) {
      if (open.at(-1) !== name) problems.push(`</${name}> does not close ${open.length ? `<${open.at(-1)}>` : 'anything'}`);
      else open.pop();
      continue;
    }
    const attributes = [...rawAttributes.matchAll(ATTRIBUTE)].map(([, key, value]) => [key.toLowerCase(), value]);
    for (const [key] of attributes) {
      if (!TAGS[name].includes(key)) problems.push(`<${name}> may not have ${key}`);
    }
    const required = REQUIRED_ATTRIBUTE[name];
    if (required && !attributes.some(([key, value]) => key === required && value)) problems.push(`<${name}> needs ${required}`);
    open.push(name);
  }
  for (const name of open.reverse()) problems.push(`<${name}> is never closed`);
  return problems;
}

/** Text problems in any parse mode: empty, too long, or a leaked undefined/null/NaN. */
export function checkText(text, limit) {
  if (typeof text !== 'string' || !text.trim()) return ['empty message'];
  const problems = [];
  if (text.length > limit) problems.push(`${text.length} characters, over the limit of ${limit}`);
  const leak = LEAKS.exec(text);
  if (leak) problems.push(`"${leak[0]}" in the text`);
  return problems;
}

const entryHeading = (html) => new RegExp(`^${html ? '<b>' : ''}(\\d+)\\. (\\d{1,3})/100 · \\S.* — \\S.*${html ? '</b>' : ''}$`);

/**
 * One message of a pick list (lib/format.js formatPickList): { text, buttons: [[number, evaluationId]] }.
 * first: the first message, which starts with the header. Checks the markup (html), the
 * text, that every entry has its heading (number, score, title, price), place line and
 * both summaries, and that the entries match the number buttons.
 */
export function checkPickListChunk(chunk, { html = true, first = true, limit = 4096 } = {}) {
  const problems = [...(html ? checkMarkup(chunk.text) : []), ...checkText(chunk.text, limit)];
  const blocks = chunk.text.split('\n\n');
  const heading = entryHeading(html);
  const entries = blocks.filter((block) => heading.test(block.split('\n')[0]));
  if (first && (blocks.length === 0 || heading.test(blocks[0].split('\n')[0]))) problems.push('the header is missing');
  if (entries.length !== chunk.buttons.length) problems.push(`${entries.length} entries but ${chunk.buttons.length} buttons`);
  entries.forEach((entry, i) => {
    const lines = entry.split('\n');
    const [, number, score] = heading.exec(lines[0]);
    if (Number(score) > 100) problems.push(`entry ${number}: score ${score} is over 100`);
    if (chunk.buttons[i] && Number(number) !== chunk.buttons[i][0]) problems.push(`entry ${number} has button ${chunk.buttons[i][0]}`);
    if (lines.length < 4 || lines.slice(1, 4).some((line) => !line.trim())) problems.push(`entry ${number}: place or summaries missing`);
  });
  for (const [number, evaluationId] of chunk.buttons) {
    if (!Number.isInteger(evaluationId)) problems.push(`button ${number}: evaluation id ${evaluationId}`);
    if (BYTES.encode(`offer:${evaluationId}`).length > CALLBACK_LIMIT) problems.push(`button ${number}: callback data over ${CALLBACK_LIMIT} bytes`);
  }
  return problems;
}

/** The offer card (formatOffer): score header, verdict line and the link. */
export function checkOffer(text, { html = true, limit = 4096 } = {}) {
  const problems = [...(html ? checkMarkup(text) : []), ...checkText(text, limit)];
  if (!new RegExp(`^${html ? '<b>' : ''}\\d{1,3}/100 — `).test(text)) problems.push('the score header is missing');
  if (!text.includes(html ? '<b>Verdict:</b> ' : 'Verdict: ')) problems.push('the verdict is missing');
  if (!(html ? /<a href="https:\/\/[^"]+">View listing<\/a>/ : /https:\/\/\S+$/).test(text)) problems.push('the link is missing');
  return problems;
}

/** Callback data Telegram accepts: at most 64 bytes. */
export const callbackFits = (data) => BYTES.encode(data).length <= CALLBACK_LIMIT;
