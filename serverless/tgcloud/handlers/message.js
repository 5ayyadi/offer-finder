// Every message to the bot. Private chats only; blocked users are ignored.
// Commands are handled here; any other text is the comment the user was asked for
// (lib/feedback.js), or goes to the search conversation.
import { isAdmin, welcomeUser } from '../lib/admin.js';
import { CONFIG } from '../lib/config.js';
import { runTick } from '../lib/scheduler.js';
import { runAdminCommand } from '../lib/admin-commands.js';
import { dropConversation, onText } from '../lib/conversation.js';
import { stopAwaitingComment, takeComment } from '../lib/feedback.js';
import { listSaved } from '../lib/notify.js';
import { listSearches } from '../lib/subscriptions-ui.js';
import { send } from '../lib/telegram.js';
import { helpText, startText } from '../lib/texts.js';

async function onCommand(user, chatId, text) {
  const [first, ...args] = text.split(/\s+/);
  const command = first.split('@')[0].toLowerCase(); // "/help@SomeBot" in menus
  switch (command) {
    case '/start':
      await dropConversation(chatId, '/start');
      return send(chatId, startText(user.first_name));
    case '/help':
      return send(chatId, helpText(isAdmin(user.tg_id)), { parse_mode: 'HTML' });
    case '/new':
      await dropConversation(chatId, '/new');
      return send(chatId, 'What are you looking for? Tell me the product, where, and your budget.');
    case '/cancel':
      await dropConversation(chatId, '/cancel');
      return send(chatId, 'Cancelled.');
    case '/searches':
    case '/subscriptions':
      return listSearches(user, chatId);
    case '/saved':
      return listSaved(user, chatId);
    default:
      if (await runAdminCommand(user, chatId, command, args)) return undefined;
      return send(chatId, "I don't know that command. /help lists what I can do.");
  }
}

export default async function (message) {
  if (message.chat?.type !== 'private' || !message.from) return;
  if (message.from.is_bot) {
    // Only the scheduler's ticker bot gets through, and only its /tick. Bots never get an
    // answer, so two bots can't end up messaging each other in a loop.
    if (message.from.id === CONFIG.tickerBotId && /^\/tick\b/.test(message.text ?? '')) await runTick();
    return;
  }
  const chatId = message.chat.id;
  const { user } = await welcomeUser(message.from, chatId);
  if (user.blocked) return;
  if (typeof message.text !== 'string' || !message.text.trim()) {
    await send(chatId, "Please describe what you're looking for in a text message.");
    return;
  }
  const text = message.text.trim();
  if (text.startsWith('/')) {
    await stopAwaitingComment(user); // a command is never the comment
    await onCommand(user, chatId, text);
  } else if (!(await takeComment(user, chatId, text))) {
    await onText(user, chatId, text);
  }
}
