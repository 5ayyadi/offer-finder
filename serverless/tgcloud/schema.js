// Database tables. Deploying this file registers the schema; `npx tgcloud migrate`
// applies it. No foreign keys on this platform: relations are plain id columns,
// integrity is kept in lib/store.js, and dedup lives in unique keys.
// All access is raw SQL (lib/store.js), so JSON columns are TEXT parsed by hand
// and times are INTEGER unix seconds.
import { table, integer, real, text, index, uniqueIndex, primaryKey, check, sql } from 'sdk/db';

/** Everyone who has talked to the bot. Daily counters back the per-user caps. */
export const users = table('users', {
  tgId: integer('tg_id').primaryKey(),
  chatId: integer('chat_id').notNull(),
  firstName: text('first_name'),
  username: text('username'),
  blocked: integer('blocked').notNull().default(0),
  day: text('day'), // YYYY-MM-DD the counters below belong to
  specCalls: integer('spec_calls').notNull().default(0),
  newSearches: integer('new_searches').notNull().default(0),
  createdAt: integer('created_at').notNull(),
});

/** The open dialogue per chat (handlers are stateless invocations). */
export const conversations = table('conversations', {
  chatId: integer('chat_id').primaryKey(),
  history: text('history').notNull().default('[]'), // [{ role, text }]
  pendingSpec: text('pending_spec'), // proposed spec waiting for Search/Change/Cancel
  editOf: integer('edit_of'), // subscription being edited: replaced when the new spec is confirmed
  logId: integer('log_id'), // the search_logs row (status 'building') this conversation's LLM calls go to
  updatedAt: integer('updated_at').notNull(),
});

/** Shared search criteria. One row per distinct criteria hash, whoever subscribes. */
export const searches = table('searches', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  criteriaHash: text('criteria_hash').notNull().unique(),
  spec: text('spec').notNull(), // full spec JSON (criteria + the first creator's summary and quality guide)
  intervalS: integer('interval_s').notNull(),
  nextRunAt: integer('next_run_at').notNull().default(0),
  lastRunAt: integer('last_run_at'), // last completed run; null = never
  leaseUntil: integer('lease_until').notNull().default(0), // a tick owns the search until then
  running: integer('running').notNull().default(0), // 1 while a run is in flight (picks are sent after it)
  runState: text('run_state'), // progress of the run in flight, or { phase: 'idle', last: report }, JSON
  createdBy: integer('created_by'),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  dueIdx: index('idx_searches_due').on(t.nextRunAt),
}));

/** A user following a search, with their own notification preferences. */
export const subscriptions = table('subscriptions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id').notNull(),
  chatId: integer('chat_id').notNull(),
  searchId: integer('search_id').notNull(),
  status: text('status').notNull().default('active'),
  minScore: integer('min_score').notNull(),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  userSearch: uniqueIndex('uidx_subscriptions_user_search').on(t.userId, t.searchId),
  bySearch: index('idx_subscriptions_search').on(t.searchId, t.status),
  statusCheck: check('chk_subscriptions_status', sql`${t.status} IN ('active', 'paused')`),
}));

/** Every listing ever seen, by Kleinanzeigen ad id. A detail page is fetched once, for all searches. */
export const listings = table('listings', {
  listingId: text('listing_id').primaryKey(),
  url: text('url').notNull(),
  title: text('title').notNull(),
  status: text('status').notNull(), // discovered → fetched | fetch_failed
  description: text('description'),
  priceRaw: text('price_raw'),
  priceEur: integer('price_eur'),
  locationText: text('location_text'),
  plz: text('plz'),
  postedAtRaw: text('posted_at_raw'),
  imageUrls: text('image_urls').notNull().default('[]'),
  attributes: text('attributes').notNull().default('{}'),
  attempts: integer('attempts').notNull().default(0), // detail fetches that failed on the network
  firstSeenAt: integer('first_seen_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  byStatus: index('idx_listings_status').on(t.status),
  statusCheck: check('chk_listings_status', sql`${t.status} IN ('discovered', 'fetched', 'fetch_failed')`),
}));

/** Which search found which listing; in_range = 0 when its card was outside price/radius (never fetched for it). */
export const searchListings = table('search_listings', {
  searchId: integer('search_id').notNull(),
  listingId: text('listing_id').notNull(),
  inRange: integer('in_range').notNull(),
  firstSeenAt: integer('first_seen_at').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.searchId, t.listingId] }),
}));

/** One LLM evaluation per listing per search per prompt version: the cache every subscriber shares. */
export const evaluations = table('evaluations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  listingId: text('listing_id').notNull(),
  searchId: integer('search_id').notNull(),
  promptVersion: text('prompt_version').notNull(),
  score: integer('score').notNull(),
  eligible: integer('eligible').notNull(), // no hard fail, not a requirements mismatch
  recommended: integer('recommended').notNull(), // eligible and score ≥ the default threshold
  tier: text('tier').notNull(),
  productVerdict: text('product_verdict').notNull(),
  dealVerdict: text('deal_verdict').notNull(),
  input: text('input').notNull(), // facts + checks + the exact user prompt, for replay
  judgment: text('judgment').notNull(),
  rawResponse: text('raw_response').notNull(),
  provider: text('provider').notNull(),
  model: text('model').notNull(),
  createdAt: integer('created_at').notNull(),
}, (t) => ({
  slot: uniqueIndex('uidx_evaluations_slot').on(t.listingId, t.searchId, t.promptVersion),
  picks: index('idx_evaluations_picks').on(t.searchId, t.eligible, t.score),
}));

/** A listing a user has been sent, whichever search it came from: never twice. Written after Telegram accepted the message. */
export const notifications = table('notifications', {
  userId: integer('user_id').notNull(),
  listingId: text('listing_id').notNull(),
  evaluationId: integer('evaluation_id').notNull(),
  searchId: integer('search_id').notNull(),
  sentAt: integer('sent_at').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.listingId] }),
}));

/** Per LLM provider: requests in the current minute (its RPM budget) and a cooldown after errors. */
export const llmUsage = table('llm_usage', {
  provider: text('provider').primaryKey(),
  windowStart: integer('window_start').notNull().default(0), // unix minute start of the counted window
  windowCount: integer('window_count').notNull().default(0),
  cooldownUntil: integer('cooldown_until').notNull().default(0),
  reason: text('reason'), // why the last cooldown started
});

/** Small global switches and markers (kill switch, last admin alert per kind). */
export const appState = table('app_state', {
  key: text('key').primaryKey(),
  value: text('value'),
});

/**
 * One row per search run or user search request (docs/LOGGING.md): its LLM calls (llm_calls,
 * one entry per HTTP request) and their totals, whether its messages passed the template check
 * and reached Telegram, and the user's rating and comment. kind: first_run (a user's 🔎 Search
 * that starts a run, with that conversation's spec calls), join (a recently checked shared
 * search, no run of its own), scheduled (a later run, no user).
 */
export const searchLogs = table('search_logs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  userId: integer('user_id'), // null for scheduled runs
  userQuery: text('user_query'),
  searchId: integer('search_id'), // null until the search is confirmed
  kind: text('kind').notNull().default('scheduled'),
  provider: text('provider'), // the most-used provider/model; every call's own is in llm_calls
  modelId: text('model_id'),
  llmTaskCount: integer('llm_task_count').notNull().default(0),
  llmDurationMs: integer('llm_duration_ms').notNull().default(0),
  totalDurationMs: integer('total_duration_ms').notNull().default(0), // active time: run slices + spec turns
  inputTokens: integer('input_tokens'), // null: no call reported usage
  outputTokens: integer('output_tokens'),
  estimatedCost: real('estimated_cost'), // null: no cost reported or configured
  jsonValid: integer('json_valid'), // 0/1; null: no answer to validate
  validationError: text('validation_error'),
  templateValid: integer('template_valid'), // 0/1; null: nothing sent
  templateError: text('template_error'),
  telegramSent: integer('telegram_sent'), // 0/1; null: nothing sent
  telegramError: text('telegram_error'),
  listingsFound: integer('listings_found'),
  listingsSent: integer('listings_sent').notNull().default(0),
  status: text('status').notNull().default('running'),
  error: text('error'),
  rating: integer('rating'), // 1-5, the first one counts
  feedbackText: text('feedback_text'),
  feedbackToken: text('feedback_token'), // in the rating buttons' callback data; set = the user was asked
  ratedAt: integer('rated_at'),
  commentUntil: integer('comment_until'), // after 💬 Add a comment: the next text until then is the comment
  llmCalls: text('llm_calls').notNull().default('[]'), // JSON [{ task, provider, model, ms, ok, json_valid, ... }]
  startedAt: integer('started_at').notNull(),
  completedAt: integer('completed_at'),
}, (t) => ({
  feedbackToken: uniqueIndex('uidx_search_logs_feedback_token').on(t.feedbackToken),
  awaitingComment: index('idx_search_logs_comment').on(t.userId, t.commentUntil),
  kindCheck: check('chk_search_logs_kind', sql`${t.kind} IN ('first_run', 'join', 'scheduled')`),
  statusCheck: check('chk_search_logs_status', sql`${t.status} IN ('building', 'running', 'completed', 'partial', 'failed', 'cancelled')`),
  ratingCheck: check('chk_search_logs_rating', sql`${t.rating} IS NULL OR ${t.rating} BETWEEN 1 AND 5`),
}));

/** Per-user verdict on one listing (the buttons on an offer card). One row per
 * user and listing; the latest verdict wins. Feeds lib/taste.js. */
export const listingFeedback = table('listing_feedback', {
  userId: integer('user_id').notNull(),
  listingId: text('listing_id').notNull(),
  evaluationId: integer('evaluation_id'),
  searchId: integer('search_id'),
  verdict: text('verdict').notNull(), // like | dislike | save | bought
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.listingId] }),
  byUser: index('idx_listing_feedback_user').on(t.userId, t.verdict),
  verdictCheck: check('chk_listing_feedback_verdict', sql`${t.verdict} IN ('like', 'dislike', 'save', 'bought')`),
}));

/** A price drop worth telling one user about. One row per user, listing and new
 * price, so the same drop is never announced twice. sent_at null = pending. */
export const priceAlerts = table('price_alerts', {
  userId: integer('user_id').notNull(),
  chatId: integer('chat_id').notNull(),
  listingId: text('listing_id').notNull(),
  oldPriceEur: integer('old_price_eur').notNull(),
  newPriceEur: integer('new_price_eur').notNull(),
  createdAt: integer('created_at').notNull(),
  sentAt: integer('sent_at'),
}, (t) => ({
  pk: primaryKey({ columns: [t.userId, t.listingId, t.newPriceEur] }),
  pending: index('idx_price_alerts_pending').on(t.sentAt),
}));
