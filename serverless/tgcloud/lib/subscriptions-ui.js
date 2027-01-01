// /searches: one card per subscription with buttons to pause/resume, see the
// current picks, set the minimum score, edit the criteria, or delete it. Every
// button carries the subscription id and is checked against its owner.
import { isAdmin } from './admin.js';
import { CONFIG } from './config.js';
import { clock } from './clock.js';
import { startEdit } from './conversation.js';
import { EVALUATOR_PROMPT_VERSION } from './evaluator.js';
import { sendVerdictView } from './notify.js';
import { digestLine } from './verdict.js';
import { placesText } from './spec.js';
import * as store from './store.js';
import { ago, edit, editButtons, keyboard, send } from './telegram.js';
import { limitText } from './texts.js';

const SCORES = [50, 60, 70, 80, 90];

function lastChecked(sub) {
  if (sub.running) return 'checking now';
  return sub.last_run_at === null ? 'not checked yet' : `checked ${ago(clock.now() - sub.last_run_at)}`;
}

async function card(sub) {
  const cached = await store.getState(`verdict:${sub.search_id}`)
    .then((v) => (v ? JSON.parse(v).verdict : null)).catch(() => null);
  const best = cached ? null : await store.bestPick(sub.search_id, EVALUATOR_PROMPT_VERSION);
  const digest = digestLine({ spec: sub.spec, cached, best, threshold: CONFIG.recommendationThreshold });
  const notes = [placesText(sub.spec), lastChecked(sub)];
  if (sub.status !== 'active') notes.unshift('⏸ paused');
  const text = [digest, notes.join(' · ')].join('\n');
  const toggle = sub.status === 'active' ? ['⏸ Pause', `sub:pause:${sub.id}`] : ['▶️ Resume', `sub:resume:${sub.id}`];
  const markup = keyboard(
    [toggle, ['🏆 Verdict', `sub:results:${sub.id}`], ['🎯 Min score', `sub:score:${sub.id}`]],
    [['✏️ Edit', `sub:edit:${sub.id}`], ['🗑 Delete', `sub:del:${sub.id}`]],
  );
  return { text, markup };
}

export async function listSearches(user, chatId) {
  const subs = await store.subscriptionsOf(user.tg_id);
  if (subs.length === 0) {
    await send(chatId, "You don't follow any searches yet. Just tell me what you're looking for!");
    return;
  }
  const active = subs.filter((s) => s.status === 'active').length;
  const of = isAdmin(user.tg_id) ? '' : ` of ${CONFIG.caps.activeSubscriptions}`;
  await send(chatId, `📋 Your searches (${active}${of} active):`);
  for (const sub of subs) {
    const { text, markup } = await card(sub);
    await send(chatId, text, { reply_markup: markup });
  }
}

async function rerender(user, chatId, messageId, id) {
  const sub = await store.getSubscription(user.tg_id, id);
  if (!sub) return;
  const { text, markup } = await card(sub);
  await edit(chatId, messageId, text, markup);
}

/** sub:<action>:<id>[:<arg>] */
export async function onSubButton(user, chatId, messageId, action, id, arg) {
  const sub = await store.getSubscription(user.tg_id, id);
  if (!sub) {
    await send(chatId, 'That search was not found (maybe deleted). /searches shows your current ones.');
    return;
  }
  switch (action) {
    case 'pause':
      await store.setSubscriptionStatus(user.tg_id, id, 'paused');
      return rerender(user, chatId, messageId, id);
    case 'resume':
      if (sub.status !== 'active' && !isAdmin(user.tg_id) && (await store.countActiveSubscriptions(user.tg_id)) >= CONFIG.caps.activeSubscriptions) {
        await send(chatId, limitText(`You already have ${CONFIG.caps.activeSubscriptions} active searches, the maximum. Pause another one first.`));
        return;
      }
      await store.setSubscriptionStatus(user.tg_id, id, 'active');
      return rerender(user, chatId, messageId, id);
    case 'results': {
      const sent = await sendVerdictView({ userId: user.tg_id, chatId, search: { id: sub.search_id, spec: sub.spec } });
      if (sent === 0) {
        await send(chatId, sub.last_run_at === null ? "This search hasn't finished its first check yet." : '🟡 Nothing evaluated yet. Wait for the next check.');
      }
      return;
    }
    case 'score':
      return editButtons(chatId, messageId, keyboard(
        SCORES.map((n) => [n === sub.min_score ? `• ${n} •` : String(n), `sub:setscore:${id}:${n}`]),
        [['« Back', `sub:back:${id}`]],
      ));
    case 'setscore': {
      const score = Number(arg);
      if (Number.isInteger(score) && score >= 0 && score <= 100) await store.setMinScore(user.tg_id, id, score);
      return rerender(user, chatId, messageId, id);
    }
    case 'back':
    case 'keep':
      return rerender(user, chatId, messageId, id);
    case 'edit':
      return startEdit(chatId, sub);
    case 'del': {
      const { text } = await card(sub);
      return edit(chatId, messageId, `Delete this search?\n\n${text}`, keyboard([['🗑 Yes, delete', `sub:delok:${id}`], ['« Keep', `sub:keep:${id}`]]));
    }
    case 'delok':
      await store.deleteSubscription(user.tg_id, id);
      return edit(chatId, messageId, `🗑 Deleted: "${sub.spec.query}" · ${placesText(sub.spec)}`);
    default:
      return undefined;
  }
}
