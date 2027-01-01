# Deploying

Two routes, same result. The PR merge into the `serverless` branch is the
approval gate for both.

## CI (GitHub Actions)

`.github/workflows/deploy-serverless.yml` runs on every push to the
`serverless` branch that touches `serverless/`, and manually from the
Actions tab. It tests, generates `tgcloud/lib/secrets.js`, pushes the
modules to Telegram Serverless, and applies safe (additive) schema changes.

### Secrets

GitHub stores Actions secrets encrypted and masks them in logs; they are
never in git and cannot be read back through the UI or API. Add these in
**Settings → Secrets and variables → Actions** (or on the `production`
environment, which can also require a manual approval before deploying):

| Secret | What it is |
|---|---|
| `TGCLOUD_TOKEN` | Telegram Serverless CLI access token (`app<id>:<secret>`, from BotFather → Serverless → CLI Access) |
| `GEMINI_API_KEY` | LLM provider key |
| `GROQ_API_KEY` | LLM provider key |
| `OPENROUTER_API_KEY` | LLM provider key |
| `CEREBRAS_API_KEY` | LLM provider key |
| `TICK_SECRET` | Shared secret for the tick endpoint |
| `ADMIN_IDS` | Comma-separated Telegram user ids of the admins |

Security notes:

- Anyone who can edit workflows on the `serverless` branch can make CI
  print or send these secrets. Keep write access to people you trust, and
  review workflow changes in PRs like code.
- Fork PRs do not get secrets, and this workflow never runs on PRs — only
  on the merged `serverless` branch and manual dispatch.
- The generated `secrets.js` exists only on the CI runner and on Telegram
  (as a deployed module, same as a local deploy). It is gitignored.

## Manual

```bash
cd serverless
npm install
npx tgcloud login   # CLI access token from BotFather → Serverless → CLI Access
npx tgcloud push
npx tgcloud migrate # apply schema changes (separate, explicit)
```

`tgcloud/lib/secrets.js` must exist locally for a manual deploy; it is
gitignored. Create it from the secret list above.
