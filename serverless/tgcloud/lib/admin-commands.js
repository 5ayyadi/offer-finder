// Admin-only commands (ADMIN_IDS). For anyone else they don't exist.
import { api, InputFile } from 'sdk';
import { isAdmin } from './admin.js';
import { clock } from './clock.js';
import { CONFIG } from './config.js';
import { runTick } from './scheduler.js';
import * as store from './store.js';
import { edit, keyboard, send } from './telegram.js';

async function statsText() {
  const s = await store.stats();
  const now = clock.now();
  const listings = s.listings.map((r) => `${r.status} ${r.n}`).join(', ') || 'none';
  const llm = s.llm.map((p) => {
    const thisMinute = p.window_start === now - (now % 60) ? p.window_count : 0;
    const cooling = p.cooldown_until > now ? `, cooling ${Math.ceil((p.cooldown_until - now) / 60)} min (${p.reason})` : '';
    return `• ${p.provider}: ${thisMinute} this minute${cooling}`;
  });
  return [
    '📊 Stats',
    `Users: ${s.users} (blocked: ${s.blockedUsers})`,
    `Active subscriptions: ${s.activeSubscriptions} · paused: ${s.pausedSubscriptions}`,
    `Searches: ${s.searches} (running: ${s.runningSearches}, due: ${s.dueSearches})`,
    `Listings: ${listings}`,
    `Evaluations: ${s.evaluations} (could be picks: ${s.eligible}) · picks sent: ${s.notifications}`,
    `Kill switch: ${(await store.getState('kill_switch')) === 'on' || CONFIG.killSwitch ? 'ON' : 'off'}`,
    ...(llm.length ? ['LLM providers:', ...llm] : []),
  ].join('\n');
}

const csvCell = (value) => {
  const text = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

async function exportCsv(chatId) {
  const rows = await store.exportRows();
  if (rows.length === 0) return send(chatId, 'No evaluations yet.');
  const header = Object.keys(rows[0]);
  const csv = [header.join(','), ...rows.map((row) => header.map((key) => csvCell(row[key])).join(','))].join('\n');
  return api.sendDocument({
    chat_id: chatId,
    document: new InputFile(new TextEncoder().encode(`${csv}\n`), 'evaluations.csv', { type: 'text/csv' }),
    caption: `${rows.length} evaluations`,
  });
}

export async function setBlocked(tgId, blocked) {
  await store.setBlocked(tgId, blocked);
  if (blocked) await store.pauseAllOf(tgId);
}

/** → true if it was an admin command and handled. */
export async function runAdminCommand(user, chatId, command, args) {
  if (!isAdmin(user.tg_id)) return false;
  switch (command) {
    case '/stats':
      await send(chatId, await statsText());
      return true;
    case '/tick': {
      const report = await runTick();
      const finished = report.slices.filter((s) => s.done).length;
      const stopped = report.slices.filter((s) => s.stopped).map((s) => `search ${s.search}: ${s.stopped}`);
      await send(chatId, [`Tick: ${report.slices.length} search slice(s), ${finished} finished, ${report.notified} pick(s) sent.`, ...stopped].join('\n'));
      return true;
    }
    case '/export':
      await exportCsv(chatId);
      return true;
    case '/kill':
      if (!['on', 'off'].includes(args[0])) {
        await send(chatId, 'Usage: /kill on  or  /kill off');
        return true;
      }
      await store.setState('kill_switch', args[0]);
      await send(chatId, args[0] === 'on' ? '🛑 Kill switch ON: no Kleinanzeigen requests.' : '✅ Kill switch off.');
      return true;
    case '/block':
    case '/unblock': {
      const target = Number(args[0]);
      if (!Number.isInteger(target) || !(await store.getUser(target))) {
        await send(chatId, `Usage: ${command} <telegram user id of someone who used the bot>`);
        return true;
      }
      await setBlocked(target, command === '/block');
      await send(chatId, command === '/block' ? `🚫 Blocked ${target}; their searches are paused.` : `✅ Unblocked ${target}.`);
      return true;
    }
    default:
      return false;
  }
}

/** The Block/Unblock button under a new-user notice: user:block:<id> | user:unblock:<id> */
export async function onUserButton(user, chatId, messageId, action, target) {
  if (!isAdmin(user.tg_id) || !(await store.getUser(target))) return;
  const blocked = action === 'block';
  await setBlocked(target, blocked);
  await edit(chatId, messageId, blocked ? `🚫 User ${target} blocked.` : `✅ User ${target} unblocked.`,
    keyboard([blocked ? ['Unblock', `user:unblock:${target}`] : ['Block', `user:block:${target}`]]));
}
