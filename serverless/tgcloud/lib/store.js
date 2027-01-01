// All SQL. Raw `sql` queries only (no query builder), so rows come back unconverted:
// JSON columns are parsed here, booleans are 0/1, times are unix seconds.
// No foreign keys on this platform: integrity is kept here (parents first, ownership
// checked in every user-facing write).
import { db } from 'sdk';
import { sql } from 'sdk/db';
import { clock, dayInGermany } from './clock.js';

const json = (text, fallback = null) => (text === null || text === undefined ? fallback : JSON.parse(text));

// --- users -------------------------------------------------------------------------------

export const getUser = (tgId) => db.get(sql`SELECT * FROM users WHERE tg_id = ${tgId}`);

/** Insert or refresh a Telegram user. isNew: this is the first time we see them. */
export async function registerUser(from, chatId) {
  const firstName = from.first_name ?? null;
  const username = from.username ?? null;
  const { rows } = await db.run(sql`
    INSERT INTO users (tg_id, chat_id, first_name, username, created_at)
    VALUES (${from.id}, ${chatId}, ${firstName}, ${username}, ${clock.now()})
    ON CONFLICT (tg_id) DO NOTHING RETURNING tg_id`);
  const isNew = rows.length === 1;
  if (!isNew) {
    await db.run(sql`UPDATE users SET chat_id = ${chatId}, first_name = ${firstName}, username = ${username} WHERE tg_id = ${from.id}`);
  }
  return { user: await getUser(from.id), isNew };
}

export const setBlocked = (tgId, blocked) => db.run(sql`UPDATE users SET blocked = ${blocked ? 1 : 0} WHERE tg_id = ${tgId}`);

const COUNTERS = { spec_calls: sql.raw('spec_calls'), new_searches: sql.raw('new_searches') };

/**
 * Count one use of a daily allowance, atomically: false (and nothing counted)
 * once the user reached `cap` today. Counters restart on each German day: all of them
 * together, since they share the `day` column.
 */
export async function takeDailyAllowance(tgId, counter, cap) {
  const column = COUNTERS[counter];
  if (!column) throw new Error(`unknown counter ${counter}`);
  const today = dayInGermany(clock.now());
  const step = (name) => (name === counter ? 1 : 0);
  const { rows } = await db.run(sql`
    UPDATE users SET
      spec_calls = CASE WHEN day = ${today} THEN spec_calls ELSE 0 END + ${step('spec_calls')},
      new_searches = CASE WHEN day = ${today} THEN new_searches ELSE 0 END + ${step('new_searches')},
      day = ${today}
    WHERE tg_id = ${tgId} AND (day IS NOT ${today} OR ${column} < ${cap}) RETURNING tg_id`);
  return rows.length === 1;
}

// --- searches -------------------------------------------------------------------------------

const toSearch = (row) => row && { ...row, spec: json(row.spec), run_state: json(row.run_state) };

export const getSearch = async (id) => toSearch(await db.get(sql`SELECT * FROM searches WHERE id = ${id}`));
export const searchByHash = async (hash) => toSearch(await db.get(sql`SELECT * FROM searches WHERE criteria_hash = ${hash}`));

/** A new search is due at once. created: false when the hash already existed (also under a race). */
export async function insertSearchIfNew({ hash, spec, intervalS, createdBy }) {
  const now = clock.now();
  const { rows } = await db.run(sql`
    INSERT INTO searches (criteria_hash, spec, interval_s, next_run_at, created_by, created_at)
    VALUES (${hash}, ${JSON.stringify(spec)}, ${intervalS}, ${now}, ${createdBy}, ${now})
    ON CONFLICT (criteria_hash) DO NOTHING RETURNING id`);
  return { search: await searchByHash(hash), created: rows.length === 1 };
}

// --- subscriptions ------------------------------------------------------------------------------

export const subscriptionFor = (userId, searchId) =>
  db.get(sql`SELECT * FROM subscriptions WHERE user_id = ${userId} AND search_id = ${searchId}`);

export async function countActiveSubscriptions(userId) {
  const row = await db.get(sql`SELECT count(*) AS n FROM subscriptions WHERE user_id = ${userId} AND status = 'active'`);
  return row.n;
}

/** Subscribe, or reactivate a paused subscription of the same user and search. */
export async function upsertSubscription({ userId, chatId, searchId, minScore }) {
  await db.run(sql`
    INSERT INTO subscriptions (user_id, chat_id, search_id, status, min_score, created_at)
    VALUES (${userId}, ${chatId}, ${searchId}, 'active', ${minScore}, ${clock.now()})
    ON CONFLICT (user_id, search_id) DO UPDATE SET status = 'active', chat_id = excluded.chat_id`);
  return subscriptionFor(userId, searchId);
}

/** A user's subscriptions with their searches' specs, oldest first. */
export async function subscriptionsOf(userId) {
  const rows = await db.all(sql`
    SELECT s.*, se.spec, se.last_run_at, se.running FROM subscriptions s JOIN searches se ON se.id = s.search_id
    WHERE s.user_id = ${userId} ORDER BY s.id`);
  return rows.map((row) => ({ ...row, spec: json(row.spec) }));
}

/** Only the owner can change a subscription; false if it isn't theirs (or is gone). */
export async function setSubscriptionStatus(userId, subscriptionId, status) {
  const { rowsAffected } = await db.run(sql`
    UPDATE subscriptions SET status = ${status} WHERE id = ${subscriptionId} AND user_id = ${userId}`);
  return rowsAffected === 1;
}

export async function deleteSubscription(userId, subscriptionId) {
  const { rowsAffected } = await db.run(sql`DELETE FROM subscriptions WHERE id = ${subscriptionId} AND user_id = ${userId}`);
  return rowsAffected === 1;
}

export const activeSubscribers = (searchId) =>
  db.all(sql`SELECT * FROM subscriptions WHERE search_id = ${searchId} AND status = 'active' ORDER BY id`);

/** Pause everything of a user who blocked the bot (Telegram answers 403). */
export const pauseAllOf = (userId) => db.run(sql`UPDATE subscriptions SET status = 'paused' WHERE user_id = ${userId}`);

export const setMinScore = async (userId, subscriptionId, minScore) =>
  (await db.run(sql`UPDATE subscriptions SET min_score = ${minScore} WHERE id = ${subscriptionId} AND user_id = ${userId}`)).rowsAffected === 1;

// --- scheduling runs ------------------------------------------------------------------------------

/**
 * Lease up to `limit` searches that need work: a run in flight, or due and followed by
 * at least one active subscription. Atomic, so concurrent invocations never share one.
 */
export async function claimDueSearches(limit, leaseS) {
  const now = clock.now();
  const { rows } = await db.run(sql`
    UPDATE searches SET lease_until = ${now + leaseS}
    WHERE lease_until <= ${now} AND id IN (
      SELECT se.id FROM searches se
      WHERE se.lease_until <= ${now} AND (se.running = 1 OR se.next_run_at <= ${now})
        AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.search_id = se.id AND s.status = 'active')
      ORDER BY se.running DESC, se.next_run_at LIMIT ${limit})
    RETURNING *`);
  return rows.map(toSearch);
}

export const releaseSearch = (id) => db.run(sql`UPDATE searches SET lease_until = 0 WHERE id = ${id}`);

export const saveRunState = (id, state) =>
  db.run(sql`UPDATE searches SET running = 1, run_state = ${JSON.stringify(state)} WHERE id = ${id}`);

/** The run is complete: picks can go out, and the next run is due one interval later. */
export async function finishRun(search, report, logId = null) {
  const now = clock.now();
  // log_id stays: picks of this run sent later still count for its search_logs row
  await db.run(sql`
    UPDATE searches SET running = 0, run_state = ${JSON.stringify({ phase: 'idle', last: report, log_id: logId })},
      last_run_at = ${now}, next_run_at = ${now + search.interval_s}
    WHERE id = ${search.id}`);
}

// --- listings ---------------------------------------------------------------------------------------

const toListing = (row) => row && { ...row, image_urls: json(row.image_urls, []), attributes: json(row.attributes, {}) };

/**
 * A card from a search's results page. The listing is stored once for everyone; the
 * link to this search remembers whether the card was in its price/radius range.
 * → { newListing, newForSearch }
 */
export async function addCard(searchId, card, inRange, cardPriceEur = null) {
  const now = clock.now();
  const before = await db.get(sql`SELECT price_eur, price_raw FROM listings WHERE listing_id = ${card.listing_id}`);
  const listing = await db.run(sql`
    INSERT INTO listings (listing_id, url, title, status, price_raw, price_eur, location_text, posted_at_raw, first_seen_at, updated_at)
    VALUES (${card.listing_id}, ${card.url}, ${card.title}, 'discovered', ${card.price_raw}, ${cardPriceEur}, ${card.location_text}, ${card.posted_at_raw}, ${now}, ${now})
    ON CONFLICT (listing_id) DO NOTHING RETURNING listing_id`);
  if (before && cardPriceEur !== null && before.price_eur !== cardPriceEur) {
    // the card price moved since we last saw this listing: remember the new one
    await db.run(sql`UPDATE listings SET price_raw = ${card.price_raw}, price_eur = ${cardPriceEur}, updated_at = ${now}
      WHERE listing_id = ${card.listing_id}`);
  }
  const link = await db.run(sql`
    INSERT INTO search_listings (search_id, listing_id, in_range, first_seen_at)
    VALUES (${searchId}, ${card.listing_id}, ${inRange ? 1 : 0}, ${now})
    ON CONFLICT (search_id, listing_id) DO NOTHING RETURNING listing_id`);
  if (link.rows.length === 0 && inRange) {
    // seen before outside the range (e.g. the old card price); now it qualifies
    await db.run(sql`UPDATE search_listings SET in_range = 1 WHERE search_id = ${searchId} AND listing_id = ${card.listing_id}`);
  }
  return {
    newListing: listing.rows.length === 1,
    newForSearch: link.rows.length === 1,
    previousPriceEur: before?.price_eur ?? null,
  };
}

export async function listingsToFetch(searchId, limit, maxPriceEur = null) {
  const rows = await db.all(sql`
    SELECT l.* FROM search_listings sl JOIN listings l ON l.listing_id = sl.listing_id
    WHERE sl.search_id = ${searchId} AND sl.in_range = 1 AND l.status = 'discovered'
    ORDER BY CASE WHEN ${maxPriceEur} IS NOT NULL AND l.price_eur > ${maxPriceEur} THEN 1 ELSE 0 END,
      sl.first_seen_at, l.listing_id LIMIT ${limit}`);
  return rows.map(toListing);
}

export async function markFetched(listingId, page) {
  await db.run(sql`
    UPDATE listings SET status = 'fetched', title = ${page.title}, description = ${page.description},
      price_raw = ${page.price_raw}, price_eur = ${page.price_eur}, location_text = ${page.location_text}, plz = ${page.plz},
      posted_at_raw = ${page.posted_at_raw}, image_urls = ${JSON.stringify(page.image_urls)},
      attributes = ${JSON.stringify(page.attributes)}, updated_at = ${clock.now()}
    WHERE listing_id = ${listingId}`);
}

export const markFetchFailed = (listingId) =>
  db.run(sql`UPDATE listings SET status = 'fetch_failed', updated_at = ${clock.now()} WHERE listing_id = ${listingId}`);

/** A network error on a detail page; after `maxAttempts` the listing is given up. → true if given up. */
export async function countFetchAttempt(listingId, maxAttempts) {
  const { rows } = await db.run(sql`
    UPDATE listings SET attempts = attempts + 1,
      status = CASE WHEN attempts + 1 >= ${maxAttempts} THEN 'fetch_failed' ELSE status END, updated_at = ${clock.now()}
    WHERE listing_id = ${listingId} RETURNING status`);
  return rows[0]?.status === 'fetch_failed';
}

// --- evaluations ----------------------------------------------------------------------------------

export async function listingsToEvaluate(searchId, promptVersion, limit, maxPriceEur = null) {
  const rows = await db.all(sql`
    SELECT l.* FROM search_listings sl JOIN listings l ON l.listing_id = sl.listing_id
    WHERE sl.search_id = ${searchId} AND sl.in_range = 1 AND l.status = 'fetched'
      AND NOT EXISTS (SELECT 1 FROM evaluations e
        WHERE e.listing_id = l.listing_id AND e.search_id = sl.search_id AND e.prompt_version = ${promptVersion})
    ORDER BY CASE WHEN ${maxPriceEur} IS NOT NULL AND l.price_eur > ${maxPriceEur} THEN 1 ELSE 0 END,
      sl.first_seen_at, l.listing_id LIMIT ${limit}`);
  return rows.map(toListing);
}

/** Store one evaluation (a concurrent duplicate is ignored). → its id */
export async function saveEvaluation(e) {
  const j = e.judgment;
  await db.run(sql`
    INSERT INTO evaluations (listing_id, search_id, prompt_version, score, eligible, recommended, tier, product_verdict,
      deal_verdict, input, judgment, raw_response, provider, model, created_at)
    VALUES (${e.listing_id}, ${e.search_id}, ${e.prompt_version}, ${j.score}, ${e.eligible ? 1 : 0}, ${e.recommended ? 1 : 0},
      ${j.product_assessment.tier}, ${j.product_assessment.verdict}, ${j.deal_assessment.verdict},
      ${JSON.stringify({ facts: e.facts, checks: e.checks, user_prompt: e.user_prompt })}, ${JSON.stringify(j)},
      ${JSON.stringify(e.raw_response)}, ${e.provider}, ${e.model}, ${clock.now()})
    ON CONFLICT (listing_id, search_id, prompt_version) DO NOTHING`);
  const row = await db.get(sql`SELECT id FROM evaluations
    WHERE listing_id = ${e.listing_id} AND search_id = ${e.search_id} AND prompt_version = ${e.prompt_version}`);
  return row.id;
}

/** An evaluation with its listing, as the offer card needs it: { listing, evaluation: { judgment, checks } } or null. */
export async function getOffer(evaluationId) {
  const row = await db.get(sql`SELECT judgment, input, listing_id FROM evaluations WHERE id = ${evaluationId}`);
  if (!row) return null;
  const listing = toListing(await db.get(sql`SELECT * FROM listings WHERE listing_id = ${row.listing_id}`));
  return { listing, evaluation: { judgment: json(row.judgment), checks: json(row.input).checks } };
}

// --- picks and notifications ------------------------------------------------------------------------

const PICK_COLUMNS = sql.raw(`e.id AS evaluation_id, e.search_id, e.score, e.judgment, e.input,
  l.listing_id, l.url, l.title, l.price_raw, l.price_eur, l.location_text, l.image_urls, l.attributes`);

const toPick = (row) => ({
  ...row,
  listing: toListing({ listing_id: row.listing_id, url: row.url, title: row.title, price_raw: row.price_raw, price_eur: row.price_eur, location_text: row.location_text, image_urls: row.image_urls, attributes: row.attributes }),
  evaluation: { judgment: json(row.judgment), checks: json(row.input).checks },
  evaluationId: row.evaluation_id,
});

/**
 * Picks waiting to be sent, for every active subscription: eligible, at least the
 * subscriber's min_score, and never sent to that user (from any search). Picks go out as
 * soon as they are evaluated, also while the run is still in flight. Ordered by user,
 * search, score.
 */
export async function pendingPicks(promptVersion, limit) {
  const rows = await db.all(sql`
    SELECT s.user_id, s.chat_id, ${PICK_COLUMNS}
    FROM subscriptions s
    JOIN evaluations e ON e.search_id = s.search_id AND e.prompt_version = ${promptVersion} AND e.eligible = 1 AND e.score >= s.min_score
    JOIN listings l ON l.listing_id = e.listing_id
    WHERE s.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = s.user_id AND n.listing_id = e.listing_id)
    ORDER BY s.user_id, s.search_id, e.score DESC, e.id LIMIT ${limit}`);
  return rows.map(toPick);
}

/** All picks of one search for one subscriber (for a joined search's results), with seen_before. */
export async function picksForSearch(searchId, userId, minScore, promptVersion) {
  const rows = await db.all(sql`
    SELECT ${PICK_COLUMNS},
      EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = ${userId} AND n.listing_id = e.listing_id) AS seen_before
    FROM evaluations e JOIN listings l ON l.listing_id = e.listing_id
    WHERE e.search_id = ${searchId} AND e.prompt_version = ${promptVersion} AND e.eligible = 1 AND e.score >= ${minScore}
    ORDER BY e.score DESC, e.id`);
  return rows.map((row) => ({ ...toPick(row), seenBefore: row.seen_before === 1 }));
}

export const recordNotification = ({ userId, listingId, evaluationId, searchId }) => db.run(sql`
  INSERT INTO notifications (user_id, listing_id, evaluation_id, search_id, sent_at)
  VALUES (${userId}, ${listingId}, ${evaluationId}, ${searchId}, ${clock.now()})
  ON CONFLICT (user_id, listing_id) DO NOTHING`);

// --- conversations -----------------------------------------------------------------------------------------

const CONVERSATION_TTL_S = 24 * 3600; // an abandoned conversation starts over

/** The chat's conversation; an expired one starts over (expired_log_id: its search_logs row, to close). */
export async function getConversation(chatId) {
  const row = await db.get(sql`SELECT * FROM conversations WHERE chat_id = ${chatId}`);
  if (!row || clock.now() - row.updated_at > CONVERSATION_TTL_S) {
    return { history: [], pending_spec: null, edit_of: null, log_id: null, expired_log_id: row?.log_id ?? null };
  }
  return { history: json(row.history, []), pending_spec: json(row.pending_spec), edit_of: row.edit_of, log_id: row.log_id, expired_log_id: null };
}

export const saveConversation = (chatId, { history, pending_spec, edit_of, log_id }) => db.run(sql`
  INSERT INTO conversations (chat_id, history, pending_spec, edit_of, log_id, updated_at)
  VALUES (${chatId}, ${JSON.stringify(history)}, ${pending_spec ? JSON.stringify(pending_spec) : null}, ${edit_of ?? null}, ${log_id ?? null}, ${clock.now()})
  ON CONFLICT (chat_id) DO UPDATE SET history = excluded.history, pending_spec = excluded.pending_spec,
    edit_of = excluded.edit_of, log_id = excluded.log_id, updated_at = excluded.updated_at`);

export const clearConversation = (chatId) => db.run(sql`DELETE FROM conversations WHERE chat_id = ${chatId}`);

// --- subscription details ------------------------------------------------------------------------------------

/** One of the user's subscriptions with its search (or null: not theirs, or gone). */
export async function getSubscription(userId, subscriptionId) {
  const row = await db.get(sql`
    SELECT s.*, se.spec, se.last_run_at, se.running FROM subscriptions s JOIN searches se ON se.id = s.search_id
    WHERE s.id = ${subscriptionId} AND s.user_id = ${userId}`);
  return row && { ...row, spec: json(row.spec) };
}

export async function countPicks(searchId, minScore, promptVersion) {
  const row = await db.get(sql`SELECT count(*) AS n FROM evaluations
    WHERE search_id = ${searchId} AND prompt_version = ${promptVersion} AND eligible = 1 AND score >= ${minScore}`);
  return row.n;
}

/** Lease one particular search (the first run right after it was confirmed). → the search, or null if busy. */
export async function claimSearch(id, leaseS) {
  const now = clock.now();
  const { rows } = await db.run(sql`
    UPDATE searches SET lease_until = ${now + leaseS} WHERE id = ${id} AND lease_until <= ${now} RETURNING *`);
  return rows.length ? toSearch(rows[0]) : null;
}

// --- search logs --------------------------------------------------------------------------------------------
// Written through lib/search-log.js, which keeps a logging failure from breaking the bot.

const toLog = (row) => row && { ...row, llm_calls: json(row.llm_calls, []) };

export const getSearchLog = async (id) => toLog(await db.get(sql`SELECT * FROM search_logs WHERE id = ${id}`));

/** → the new row's id */
export async function insertSearchLog({ userId = null, userQuery = null, searchId = null, kind, status }) {
  const { rows } = await db.run(sql`
    INSERT INTO search_logs (user_id, user_query, search_id, kind, status, started_at)
    VALUES (${userId}, ${userQuery}, ${searchId}, ${kind}, ${status}, ${clock.now()}) RETURNING id`);
  return rows[0].id;
}

/** Replace the call list and its totals (computed by lib/search-log.js summarize). */
export const saveLogCalls = (id, calls, t) => db.run(sql`
  UPDATE search_logs SET llm_calls = ${JSON.stringify(calls)}, provider = ${t.provider}, model_id = ${t.model_id},
    llm_task_count = ${t.llm_task_count}, llm_duration_ms = ${t.llm_duration_ms}, input_tokens = ${t.input_tokens},
    output_tokens = ${t.output_tokens}, estimated_cost = ${t.estimated_cost}, json_valid = ${t.json_valid},
    validation_error = ${t.validation_error}
  WHERE id = ${id}`);

export const appendLogQuery = (id, text) => db.run(sql`
  UPDATE search_logs SET user_query = CASE WHEN user_query IS NULL THEN ${text} ELSE user_query || ' · ' || ${text} END WHERE id = ${id}`);

/** Active time spent on the row (a run slice, a spec turn); error: replaces the latest problem if given. */
export const addLogTime = (id, ms, error = null) => db.run(sql`
  UPDATE search_logs SET total_duration_ms = total_duration_ms + ${ms}, error = COALESCE(${error}, error) WHERE id = ${id}`);

/** A building row ends without a search (cancelled, expired, already subscribed, a limit). */
export const cancelSearchLog = (id, reason) => db.run(sql`
  UPDATE search_logs SET status = 'cancelled', error = ${reason}, completed_at = ${clock.now()} WHERE id = ${id} AND status = 'building'`);

/** The conversation's row gets its confirmed search. */
export const attachSearchLog = (id, { searchId, kind, status }) => db.run(sql`
  UPDATE search_logs SET search_id = ${searchId}, kind = ${kind}, status = ${status} WHERE id = ${id}`);

export const setLogStatus = (id, status, error = null) => db.run(sql`
  UPDATE search_logs SET status = ${status}, error = COALESCE(${error}, error) WHERE id = ${id}`);

/** A slice ended without a problem: a run marked failed by an earlier slice is going again. */
export const clearLogFailure = (id) => db.run(sql`UPDATE search_logs SET status = 'running' WHERE id = ${id} AND status = 'failed'`);

export const completeSearchLog = (id, { status, listingsFound }) => db.run(sql`
  UPDATE search_logs SET status = ${status}, listings_found = ${listingsFound}, completed_at = ${clock.now()} WHERE id = ${id}`);

/** One pick-list delivery: sent picks add up; any failure or template problem sticks (0) and keeps its latest text. */
export const recordLogDelivery = (id, { sent, delivered, telegramError, templateValid, templateError }) => db.run(sql`
  UPDATE search_logs SET listings_sent = listings_sent + ${sent},
    telegram_sent = CASE WHEN ${delivered ? 1 : 0} = 1 THEN COALESCE(telegram_sent, 1) ELSE 0 END,
    telegram_error = COALESCE(${telegramError}, telegram_error),
    template_valid = CASE WHEN ${templateValid ? 1 : 0} = 1 THEN COALESCE(template_valid, 1) ELSE 0 END,
    template_error = COALESCE(${templateError}, template_error)
  WHERE id = ${id}`);

// --- feedback (rating + comment, lib/feedback.js) -------------------------------------------------------------

/**
 * Finished user searches nobody asked to rate yet: first runs, and joins that sent a
 * search's earlier results (a join of a run in flight has listings_found null: its
 * results come with that run). With the user's chat and the search's spec.
 */
export async function feedbackDue({ userId = null, since, limit = 10 }) {
  const rows = await db.all(sql`
    SELECT sl.id, sl.user_id, u.chat_id, se.spec FROM search_logs sl
    JOIN users u ON u.tg_id = sl.user_id JOIN searches se ON se.id = sl.search_id
    WHERE sl.feedback_token IS NULL AND sl.status IN ('completed', 'partial') AND sl.completed_at >= ${since}
      AND (sl.kind = 'first_run' OR (sl.kind = 'join' AND sl.listings_found IS NOT NULL))
      AND (${userId} IS NULL OR sl.user_id = ${userId})
    ORDER BY sl.id LIMIT ${limit}`);
  return rows.map((row) => ({ ...row, spec: json(row.spec) }));
}

/** Give the row its feedback token, once: false if it already had one (asked before). */
export async function claimFeedbackToken(id, token) {
  const { rows } = await db.run(sql`UPDATE search_logs SET feedback_token = ${token} WHERE id = ${id} AND feedback_token IS NULL RETURNING id`);
  return rows.length === 1;
}

export const logByFeedbackToken = (token) =>
  db.get(sql`SELECT id, user_id, rating, feedback_text, comment_until FROM search_logs WHERE feedback_token = ${token}`);

/** The first rating counts: false if this row was rated already (or isn't this user's). */
export async function rateSearchLog(token, userId, rating) {
  const { rows } = await db.run(sql`
    UPDATE search_logs SET rating = ${rating}, rated_at = ${clock.now()}
    WHERE feedback_token = ${token} AND user_id = ${userId} AND rating IS NULL RETURNING id`);
  return rows.length === 1;
}

/** 💬 Add a comment: the user's next text until `until` is the comment (rated, no comment yet). */
export const awaitComment = (token, userId, until) => db.run(sql`
  UPDATE search_logs SET comment_until = ${until}
  WHERE feedback_token = ${token} AND user_id = ${userId} AND rating IS NOT NULL AND feedback_text IS NULL`);

/** Store a text as the comment the user was asked for; false when no comment is awaited now. */
export async function takeComment(userId, text) {
  const now = clock.now();
  const { rows } = await db.run(sql`
    UPDATE search_logs SET feedback_text = ${text}, comment_until = NULL
    WHERE id = (SELECT id FROM search_logs WHERE user_id = ${userId} AND comment_until > ${now} AND feedback_text IS NULL
      ORDER BY comment_until DESC LIMIT 1)
    RETURNING id`);
  return rows.length === 1;
}

/** Skip, or a command instead of a comment: stop waiting for one. */
export const stopAwaitingComment = (userId) =>
  db.run(sql`UPDATE search_logs SET comment_until = NULL WHERE user_id = ${userId} AND comment_until IS NOT NULL`);

// --- admin ---------------------------------------------------------------------------------------------------

export async function stats() {
  const one = async (query) => (await db.get(query)).n;
  const now = clock.now();
  return {
    users: await one(sql`SELECT count(*) AS n FROM users`),
    blockedUsers: await one(sql`SELECT count(*) AS n FROM users WHERE blocked = 1`),
    activeSubscriptions: await one(sql`SELECT count(*) AS n FROM subscriptions WHERE status = 'active'`),
    pausedSubscriptions: await one(sql`SELECT count(*) AS n FROM subscriptions WHERE status = 'paused'`),
    searches: await one(sql`SELECT count(*) AS n FROM searches`),
    runningSearches: await one(sql`SELECT count(*) AS n FROM searches WHERE running = 1`),
    dueSearches: await one(sql`SELECT count(*) AS n FROM searches se WHERE se.next_run_at <= ${now}
      AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.search_id = se.id AND s.status = 'active')`),
    listings: await db.all(sql`SELECT status, count(*) AS n FROM listings GROUP BY status ORDER BY status`),
    evaluations: await one(sql`SELECT count(*) AS n FROM evaluations`),
    eligible: await one(sql`SELECT count(*) AS n FROM evaluations WHERE eligible = 1`),
    notifications: await one(sql`SELECT count(*) AS n FROM notifications`),
    llm: await db.all(sql`SELECT provider, window_start, window_count, cooldown_until, reason FROM llm_usage ORDER BY provider`),
  };
}

/** One row per evaluation, with an empty my_label column for hand-labelling. */
export const exportRows = () => db.all(sql`
  SELECT e.id AS evaluation_id, e.listing_id, e.search_id, l.title, l.price_eur, l.url, e.score, e.recommended, e.eligible,
    e.tier, e.product_verdict, e.deal_verdict, e.provider, e.model, e.prompt_version, e.created_at, '' AS my_label
  FROM evaluations e JOIN listings l ON l.listing_id = e.listing_id ORDER BY e.id`);

// --- app state --------------------------------------------------------------------------------------------

export const getState = async (key) => (await db.get(sql`SELECT value FROM app_state WHERE key = ${key}`))?.value ?? null;

export const setState = (key, value) =>
  db.run(sql`INSERT INTO app_state (key, value) VALUES (${key}, ${value}) ON CONFLICT (key) DO UPDATE SET value = excluded.value`);

// --- per-listing feedback and price alerts ----------------------------------------------------------

/** The offer behind a feedback button, with its search, or null. */
export const evaluationRef = (evaluationId) =>
  db.get(sql`SELECT id, listing_id, search_id FROM evaluations WHERE id = ${evaluationId}`);

/** Record (or replace) one user's verdict on a listing. */
export async function recordListingFeedback({ userId, listingId, evaluationId, searchId, verdict }) {
  const now = clock.now();
  await db.run(sql`
    INSERT INTO listing_feedback (user_id, listing_id, evaluation_id, search_id, verdict, created_at, updated_at)
    VALUES (${userId}, ${listingId}, ${evaluationId ?? null}, ${searchId ?? null}, ${verdict}, ${now}, ${now})
    ON CONFLICT (user_id, listing_id) DO UPDATE SET
      evaluation_id = excluded.evaluation_id, search_id = excluded.search_id,
      verdict = excluded.verdict, updated_at = excluded.updated_at`);
}

/** Every verdict of one user, with the listing title: the taste profile input. */
export const feedbackOf = (userId) => db.all(sql`
  SELECT f.listing_id, f.verdict, l.title
  FROM listing_feedback f JOIN listings l ON l.listing_id = f.listing_id
  WHERE f.user_id = ${userId} ORDER BY f.updated_at DESC LIMIT 200`);

/** The user's saved picks, newest first, in pick shape for the pick list. */
export async function savedPicks(userId, promptVersion) {
  const rows = await db.all(sql`
    SELECT ${PICK_COLUMNS}, 1 AS seen_before
    FROM listing_feedback f
    JOIN evaluations e ON e.id = f.evaluation_id AND e.prompt_version = ${promptVersion}
    JOIN listings l ON l.listing_id = f.listing_id
    WHERE f.user_id = ${userId} AND f.verdict = 'save'
    ORDER BY f.updated_at DESC LIMIT 50`);
  return rows.map((row) => ({ ...toPick(row), seenBefore: true }));
}

/**
 * Users who should hear about a price drop on this listing: everyone it was
 * sent to, plus everyone who saved or liked it. → [{ user_id, chat_id }]
 */
export const priceDropRecipients = (listingId) => db.all(sql`
  SELECT user_id, chat_id FROM (
    SELECT n.user_id AS user_id, u.chat_id AS chat_id
    FROM notifications n JOIN users u ON u.tg_id = n.user_id
    WHERE n.listing_id = ${listingId}
    UNION
    SELECT f.user_id, u.chat_id
    FROM listing_feedback f JOIN users u ON u.tg_id = f.user_id
    WHERE f.listing_id = ${listingId} AND f.verdict IN ('save', 'like')
  )`);

/** Queue one price-drop alert per recipient; the same drop is queued once. */
export async function queuePriceAlerts({ listingId, oldPriceEur, newPriceEur, recipients }) {
  const now = clock.now();
  let queued = 0;
  for (const { user_id, chat_id } of recipients) {
    const { rows } = await db.run(sql`
      INSERT INTO price_alerts (user_id, chat_id, listing_id, old_price_eur, new_price_eur, created_at)
      VALUES (${user_id}, ${chat_id}, ${listingId}, ${oldPriceEur}, ${newPriceEur}, ${now})
      ON CONFLICT (user_id, listing_id, new_price_eur) DO NOTHING RETURNING user_id`);
    queued += rows.length;
  }
  return queued;
}

/** Pending price-drop alerts with their listing, oldest first. */
export async function pendingPriceAlerts(limit) {
  const rows = await db.all(sql`
    SELECT a.user_id, a.chat_id, a.old_price_eur, a.new_price_eur,
      l.listing_id, l.url, l.title, l.price_raw, l.location_text, l.image_urls, l.attributes
    FROM price_alerts a JOIN listings l ON l.listing_id = a.listing_id
    WHERE a.sent_at IS NULL ORDER BY a.created_at LIMIT ${limit}`);
  return rows.map((row) => ({ ...row, listing: toListing(row) }));
}

export const markPriceAlertSent = ({ userId, listingId, newPriceEur }) => db.run(sql`
  UPDATE price_alerts SET sent_at = ${clock.now()}
  WHERE user_id = ${userId} AND listing_id = ${listingId} AND new_price_eur = ${newPriceEur}`);

// --- verdict view and stretch picks -------------------------------------------------------------------

/** Best eligible pick of a search ({ score, price_eur }) or null: the /searches digest input. */
export const bestPick = (searchId, promptVersion) => db.get(sql`
  SELECT e.score, l.price_eur FROM evaluations e JOIN listings l ON l.listing_id = e.listing_id
  WHERE e.search_id = ${searchId} AND e.prompt_version = ${promptVersion} AND e.eligible = 1
  ORDER BY e.score DESC, e.id LIMIT 1`);

/**
 * Evaluated listings of one search priced over budget but inside the stretch cap,
 * best first. They are ineligible by construction (over budget is a hard fail), so
 * normal pick notifications never include them; lib/notify.js decides if one is
 * clearly worth surfacing. Requirements mismatches are filtered by the caller.
 */
export async function stretchPicksForSearch(searchId, promptVersion, maxPriceEur, capEur, limit = 5) {
  const rows = await db.all(sql`
    SELECT ${PICK_COLUMNS}
    FROM evaluations e JOIN listings l ON l.listing_id = e.listing_id
    WHERE e.search_id = ${searchId} AND e.prompt_version = ${promptVersion}
      AND l.price_eur > ${maxPriceEur} AND l.price_eur <= ${capEur} AND e.score >= 70
    ORDER BY e.score DESC, e.id LIMIT ${limit}`);
  return rows.map(toPick);
}

/**
 * Stretch candidates waiting for a possible alert: active subscriptions, strong
 * evaluations priced over that search's budget (cap checked by the caller, who
 * knows the spec), never sent to that user. Best first.
 */
export async function stretchCandidates(promptVersion, limit = 200) {
  const rows = await db.all(sql`
    SELECT s.user_id, s.chat_id, s.min_score, se.spec, ${PICK_COLUMNS}
    FROM subscriptions s
    JOIN searches se ON se.id = s.search_id
    JOIN evaluations e ON e.search_id = s.search_id AND e.prompt_version = ${promptVersion} AND e.score >= 70
    JOIN listings l ON l.listing_id = e.listing_id
    WHERE s.status = 'active' AND l.price_eur IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.user_id = s.user_id AND n.listing_id = e.listing_id)
    ORDER BY e.score DESC, e.id LIMIT ${limit}`);
  return rows.map((row) => ({ ...toPick(row), user_id: row.user_id, chat_id: row.chat_id, min_score: row.min_score, spec: json(row.spec) }));
}
