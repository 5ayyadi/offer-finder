// Shared searches. A search is identified by a hash of its normalised criteria, so
// users who ask for exactly the same thing share one search: it is scraped once
// and each listing is evaluated once, whatever the number of subscribers.
// Anything material that differs (keywords, places, radius, prices, requirements,
// nice-to-haves) makes a separate search. The summary and quality guide are
// descriptive and come from whoever created the search.
import { isAdmin } from './admin.js';
import { clock } from './clock.js';
import { CONFIG } from './config.js';
import * as store from './store.js';

export class CapError extends Error {
  constructor(kind) {
    super(`limit reached: ${kind}`);
    this.kind = kind; // 'subscriptions' | 'new_searches'
  }
}

const words = (text) => text.toLowerCase().trim().replace(/\s+/g, ' ');
const wordList = (items) => [...new Set(items.map(words).filter(Boolean))].sort();

export function criteriaOf(spec) {
  return {
    query: words(spec.query),
    plzs: [...new Set(spec.locations.map((l) => l.plz))].sort(),
    radius_km: spec.radius_km,
    min_price_eur: spec.min_price_eur,
    max_price_eur: spec.max_price_eur,
    requirements: wordList(spec.requirements),
    nice_to_have: wordList(spec.nice_to_have),
  };
}

export async function criteriaHash(spec) {
  const bytes = new TextEncoder().encode(JSON.stringify(criteriaOf(spec)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Completed within its interval: a new subscriber gets these results instead of a fresh scrape. */
export const isRecent = (search, now = clock.now()) => search.last_run_at !== null && now - search.last_run_at < search.interval_s;

/**
 * Subscribe a user to the search for this spec, creating the search if nobody has it yet.
 * replacing: the id of a subscription this one will replace (an edit), so it doesn't
 * count against the active limit nor as a new search. Admins have no limits. → { outcome: 'subscribed' | 'resumed' | 'already', search, created }.
 * Throws CapError.
 */
export async function subscribeToSpec({ user, chatId, spec, replacing = null }) {
  const hash = await criteriaHash(spec);
  const existing = await store.searchByHash(hash);
  const current = existing ? await store.subscriptionFor(user.tg_id, existing.id) : null;
  if (current?.status === 'active') return { outcome: 'already', search: existing, created: false };

  const capped = !isAdmin(user.tg_id);
  const replaced = replacing ? await store.getSubscription(user.tg_id, replacing) : null;
  const active = (await store.countActiveSubscriptions(user.tg_id)) - (replaced?.status === 'active' ? 1 : 0);
  if (capped && active >= CONFIG.caps.activeSubscriptions) throw new CapError('subscriptions');

  let search = existing;
  let created = false;
  if (!search) {
    if (capped && !replaced && !(await store.takeDailyAllowance(user.tg_id, 'new_searches', CONFIG.caps.newSearchesPerDay))) throw new CapError('new_searches');
    ({ search, created } = await store.insertSearchIfNew({ hash, spec, intervalS: CONFIG.searchIntervalS, createdBy: user.tg_id }));
  }
  await store.upsertSubscription({ userId: user.tg_id, chatId, searchId: search.id, minScore: CONFIG.recommendationThreshold });
  return { outcome: current ? 'resumed' : 'subscribed', search, created };
}
