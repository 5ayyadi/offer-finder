// Small Bot API helpers shared by the handlers.
import { api } from 'sdk';

export const send = (chatId, text, extra = {}) => api.sendMessage({ chat_id: chatId, text, ...extra });

/** Edit a message; "not modified" or a message that can't be edited any more is not an error here. */
export async function edit(chatId, messageId, text, replyMarkup) {
  try {
    await api.editMessageText({ chat_id: chatId, message_id: messageId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });
  } catch (error) {
    if (error.code !== 400) throw error;
  }
}

export async function editButtons(chatId, messageId, replyMarkup) {
  try {
    await api.editMessageReplyMarkup({ chat_id: chatId, message_id: messageId, reply_markup: replyMarkup ?? { inline_keyboard: [] } });
  } catch (error) {
    if (error.code !== 400) throw error;
  }
}

/** Best effort: a "typing…" indicator while the LLM works. */
export const typing = (chatId) => api.sendChatAction({ chat_id: chatId, action: 'typing' }).catch(() => {});

export const keyboard = (...rows) => ({ inline_keyboard: rows.map((row) => row.map(([text, data]) => ({ text, callback_data: data }))) });

/** '12 min ago', '3 h ago', '2 days ago' */
export function ago(seconds) {
  if (seconds < 90) return 'just now';
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 36 * 3600) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} days ago`;
}
