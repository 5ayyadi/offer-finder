# verschenken-finder (Telegram Serverless)

Multi-user Telegram bot that watches Kleinanzeigen: describe what you want,
an AI proposes a search and judges each listing (product quality and deal
quality), and you only get the picks worth a look. Runs on Telegram
Serverless (JavaScript, `tgcloud/`), no server of its own.

## Layout

- `tgcloud/handlers/` — message and callback_query handlers
- `tgcloud/endpoints/tick.js` — manual/scheduled tick endpoint (secret)
- `tgcloud/tasks/continueSearch.js` — background continuation of a search run
- `tgcloud/lib/` — conversation, scraping, evaluator, notify, store, taste
- `tgcloud/schema.js` — database schema
- `docs/ROADMAP.md` — where this is going

## Secrets

`tgcloud/lib/secrets.js` is **not in git**. It exports `GEMINI_API_KEY`,
`GROQ_API_KEY`, `OPENROUTER_API_KEY`, `CEREBRAS_API_KEY`, `ADMIN_IDS`, and
`TICK_SECRET`. Create it locally before deploying from a clean clone.
Never commit it.

## Deploy

```bash
npm install
npx tgcloud login   # CLI access token from BotFather → Serverless → CLI Access
npx tgcloud push    # deploy modules
npx tgcloud migrate # apply schema changes (separate, explicit)
```

## Manual check after a deploy

1. Send the bot a broad search (many listings). It should keep working on
   its own, send picks as they are evaluated, and finish without a
   ⏩ Continue tap.
2. Tap a pick number, then 👍 / 👎 / 💾 / ✅ under the offer. 💾 picks show
   up under `/saved`; a 👎 listing never comes back.
3. `/help` lists the new buttons and `/saved`.
4. `/searches`: one digest line per search (🟢/🟡/🔴). Tap 🏆 Verdict:
   ranked options, why #1, offer price, number buttons open offers.
   Reopen it: same text, no new LLM call. A pick slightly over budget
   only appears as a 💡 line / alert when it clearly beats the rest.
