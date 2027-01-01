// Admins (ADMIN_IDS in lib/secrets.js): told about new users and operational
// problems, and allowed the admin commands.
import { api } from 'sdk';
import { clock } from './clock.js';
import { CONFIG } from './config.js';
import { ADMIN_IDS } from './secrets.js';
import * as store from './store.js';

export const isAdmin = (tgId) => ADMIN_IDS.includes(tgId);

/** Message every admin; one admin's chat failing (never started the bot, blocked it) doesn't stop the rest. */
export async function notifyAdmins(text, replyMarkup) {
  for (const chatId of ADMIN_IDS) {
    try {
      await api.sendMessage({ chat_id: chatId, text, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) });
    } catch (error) {
      console.warn(`admin ${chatId}: notice not delivered`, error.description ?? error.message);
    }
  }
}

/** An operational problem; the same `kind` reaches the admins at most once per CONFIG.alertEveryS. */
export async function alertAdmins(kind, text) {
  const key = `alert:${kind}`;
  const now = clock.now();
  if (now - Number((await store.getState(key)) ?? 0) < CONFIG.alertEveryS) return false;
  await store.setState(key, String(now));
  console.warn(`alert ${kind}: ${text}`);
  await notifyAdmins(text);
  return true;
}

const displayName = (from) => `${from.first_name ?? 'someone'}${from.username ? ` (@${from.username})` : ''}`;

/** Register the sender of an update; the first time, tell the admins (with a Block button). */
export async function welcomeUser(from, chatId) {
  const result = await store.registerUser(from, chatId);
  if (result.isNew && !isAdmin(from.id)) {
    console.info(`user ${from.id}: new`);
    await notifyAdmins(`👤 New user: ${displayName(from)} · id ${from.id}`, {
      inline_keyboard: [[{ text: 'Block', callback_data: `user:block:${from.id}` }]],
    });
  }
  return result;
}
