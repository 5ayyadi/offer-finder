// Feedback on a finished search: a 1–5 rating with inline buttons, then an optional
// free-text comment. It's stored on the search's search_logs row. The buttons carry the
// row's random feedback_token (fb:<rate|comment|skip>:<token>[:<n>]); a press only counts
// from the row's own user. The first rating is final. Only after 💬 Add a comment is the
// user's next plain-text message (within COMMENT_WINDOW_S) taken as the comment; a command
// in between cancels that, and any other text goes to the normal conversation.
import { api } from 'sdk';
import { clock } from './clock.js';
import * as store from './store.js';
import { edit, editButtons, keyboard, send } from './telegram.js';

export const COMMENT_WINDOW_S = 600;
const COMMENT_MAX = 1000;
const ASK_WITHIN_S = 24 * 3600; // a search finished longer ago than this is not asked about any more

const newToken = () => crypto.randomUUID().replaceAll('-', '');

export const ratingKeyboard = (token) => keyboard([1, 2, 3, 4, 5].map((n) => [`${n} ⭐`, `fb:rate:${token}:${n}`]));

const ratedText = (rating) => `Thanks, you rated the results ${rating}/5.`;

/**
 * Ask about every finished user search that wasn't asked yet (one user's, or everyone's).
 * Each row is claimed (its token set) before the message goes out, so nobody is asked
 * twice. Never throws. → how many were asked
 */
export async function askFeedbackDue({ userId = null } = {}) {
  let asked = 0;
  try {
    for (const row of await store.feedbackDue({ userId, since: clock.now() - ASK_WITHIN_S })) {
      const token = newToken();
      if (!(await store.claimFeedbackToken(row.id, token))) continue;
      try {
        await api.sendMessage({
          chat_id: row.chat_id,
          text: `How useful were the results for "${row.spec.query}"? Rate them from 1 (useless) to 5 (spot on).`,
          reply_markup: ratingKeyboard(token),
        });
        asked++;
      } catch (error) {
        console.warn(`search log ${row.id}: rating request not delivered: ${error.description ?? error.message}`);
      }
    }
  } catch (error) {
    console.warn(`feedback: asking failed: ${error.message}`);
  }
  return asked;
}

/** The rating buttons and what follows them: fb:rate:<token>:<n> | fb:comment:<token> | fb:skip:<token> */
export async function onFeedbackButton(user, chatId, messageId, action, token, arg) {
  const row = token ? await store.logByFeedbackToken(token) : null;
  if (!row || row.user_id !== user.tg_id) {
    await send(chatId, 'That rating request is not yours or has expired.');
    return;
  }
  switch (action) {
    case 'rate': {
      const rating = Number(arg);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) return;
      if (!(await store.rateSearchLog(token, user.tg_id, rating))) {
        await edit(chatId, messageId, `Already rated ${row.rating}/5. Thanks!`);
        return;
      }
      await edit(chatId, messageId, `${ratedText(rating)} Anything you'd like to add?`,
        keyboard([['💬 Add a comment', `fb:comment:${token}`], ['Skip', `fb:skip:${token}`]]));
      return;
    }
    case 'comment':
      if (row.rating === null || row.feedback_text !== null) {
        await editButtons(chatId, messageId, null);
        return;
      }
      await store.awaitComment(token, user.tg_id, clock.now() + COMMENT_WINDOW_S);
      await edit(chatId, messageId, ratedText(row.rating));
      await send(chatId, `💬 Send your comment as one message (within ${COMMENT_WINDOW_S / 60} minutes). /cancel to skip.`);
      return;
    case 'skip':
      await store.stopAwaitingComment(user.tg_id);
      if (row.rating !== null) await edit(chatId, messageId, ratedText(row.rating));
      else await editButtons(chatId, messageId, null);
      return;
    default:
      return;
  }
}

/** A plain-text message: the comment the user was asked for? Then it's stored. Never throws. → stored */
export async function takeComment(user, chatId, text) {
  let stored = false;
  try {
    stored = await store.takeComment(user.tg_id, text.slice(0, COMMENT_MAX));
  } catch (error) {
    console.warn(`feedback: reading a comment failed: ${error.message}`);
    return false;
  }
  if (stored) await send(chatId, '🙏 Thanks, your comment is saved.');
  return stored;
}

/** Any command: whatever it is, it isn't the comment. Never throws. */
export async function stopAwaitingComment(user) {
  try {
    await store.stopAwaitingComment(user.tg_id);
  } catch (error) {
    console.warn(`feedback: clearing a comment request failed: ${error.message}`);
  }
}
