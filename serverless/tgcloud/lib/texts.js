// What the bot says about itself: /start, /help, the command menu and the limit messages.
import { CONFIG } from './config.js';

/** A limit was hit: why, and whom to ask for more. */
export const newSearches = (n) => (n === 1 ? '1 new search' : `${n} new searches`);

export const limitText = (reason) => `${reason}\n\nNeed more? Message @${CONFIG.contact} on Telegram.`;

export const startText = (firstName) => `👋 Hi ${firstName ?? 'there'}! I watch Kleinanzeigen for you.

Tell me in your own words what you're looking for, for example:
• "a good 65 inch OLED TV around Mainz under 700 €"
• "Rennrad, Rahmenhöhe 56, Wiesbaden or Mainz, max 800 €"
• "Kaffeevollautomat near 68159, up to 300"

I'll ask if something is missing and show you the search. Once you tap 🔎 Search, I check it every hour. An AI judges each listing on two things, how good the product is and whether it's a good deal, and I only send you the ones worth a look, with photos and the link.

📋 /searches · your searches: pause, edit, delete
❓ /help · all commands and tips`;

export function helpText(isAdmin) {
  const { caps, recommendationThreshold } = CONFIG;
  const lines = [
    '<b>How it works</b>',
    '1. Describe what you want: the product, one or more places, a budget, a distance.',
    '2. Check the proposed search and tap 🔎 Search.',
    '3. I check it every hour and message you new picks. You never get the same listing twice.',
    '',
    '<b>Commands</b>',
    '/new · start a new search',
    '/searches · your searches, each with buttons:',
    '   ⏸ pause / ▶️ resume · 📋 current picks · 🎯 minimum score · ✏️ edit · 🗑 delete',
    '/saved · picks you saved with 💾',
    "/cancel · drop the search you're describing",
    '/help · this message',
    '',
    '<b>Good to know</b>',
    `• Minimum score (default ${recommendationThreshold}/100): lower it to see more listings, raise it to see only the best.`,
    '• Under every offer: 👍 good · 👎 not for me · 💾 save · ✅ bought. Your verdicts teach me your taste: similar listings rank higher or lower for you, and a disliked listing never comes back.',
    '• If a listing I sent you drops in price, I message you the drop.',
    "• Searches with exactly the same criteria are shared. If someone already follows yours, you get its results right away.",
    ...(isAdmin ? [] : [`• Limits: ${caps.activeSubscriptions} active searches per person; per day ${newSearches(caps.newSearchesPerDay)} and ${caps.specCallsPerDay} messages to the AI. Need more? Message @${CONFIG.contact}.`]),
    '• Scores are an AI\'s opinion based only on what the listing says. Always read the listing yourself.',
  ];
  if (isAdmin) {
    lines.push(
      '',
      '<b>Admin</b>',
      '/stats · usage numbers',
      '/tick · run the hourly check now',
      '/export · all evaluations as CSV',
      '/kill on|off · stop / allow all Kleinanzeigen requests',
      '/block &lt;id&gt; · /unblock &lt;id&gt; · a user',
    );
  }
  return lines.join('\n');
}

/** For setMyCommands (the "/" menu in Telegram). */
export const COMMANDS = [
  { command: 'new', description: 'Start a new search' },
  { command: 'searches', description: 'Your searches: pause, edit, delete' },
  { command: 'saved', description: 'Your saved picks' },
  { command: 'cancel', description: "Drop the search you're describing" },
  { command: 'help', description: 'How it works and all commands' },
];

export const ADMIN_COMMANDS = [
  ...COMMANDS,
  { command: 'stats', description: 'Usage numbers' },
  { command: 'tick', description: 'Run the hourly check now' },
  { command: 'export', description: 'All evaluations as CSV' },
  { command: 'kill', description: 'on|off: stop / allow Kleinanzeigen requests' },
];
