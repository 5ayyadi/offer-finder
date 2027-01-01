// Every inline-button press. Button data: spec:<search|change|cancel>,
// offer:<evaluation id>, sub:<action>:<subscription id>[:<arg>], user:<block|unblock>:<id>,
// run:continue:<search id>, fb:<rate|comment|skip>:<feedback token>[:<rating>].
// Each one is answered at once (so Telegram stops the spinner), then checked against
// who pressed it.
import { api } from 'sdk';
import { welcomeUser } from '../lib/admin.js';
import { onUserButton } from '../lib/admin-commands.js';
import { onContinue, onSpecButton } from '../lib/conversation.js';
import { onFeedbackButton } from '../lib/feedback.js';
import { onPickFeedback, sendOffer } from '../lib/notify.js';
import { onSubButton } from '../lib/subscriptions-ui.js';
import { send } from '../lib/telegram.js';

export default async function (query) {
  const chatId = query.message?.chat?.id ?? query.from.id;
  const messageId = query.message?.message_id;
  await api.answerCallbackQuery({ callback_query_id: query.id }).catch(() => {});
  const { user } = await welcomeUser(query.from, chatId);
  if (user.blocked) return;

  const [kind, action, id, arg] = (query.data ?? '').split(':');
  switch (kind) {
    case 'spec':
      return onSpecButton(user, chatId, messageId, action);
    case 'offer':
      if (!(await sendOffer(chatId, Number(action)))) await send(chatId, 'That offer is no longer available.');
      return undefined;
    case 'pick':
      return onPickFeedback(user, chatId, action, Number(id));
    case 'sub':
      return onSubButton(user, chatId, messageId, action, Number(id), arg);
    case 'user':
      return onUserButton(user, chatId, messageId, action, Number(id));
    case 'run':
      return action === 'continue' ? onContinue(user, chatId, messageId, Number(id)) : undefined;
    case 'fb':
      return onFeedbackButton(user, chatId, messageId, action, id, arg);
    default:
      return undefined;
  }
}
