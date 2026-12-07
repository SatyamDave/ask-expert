# Hosted expert tier (design + reference build, NOT live)

Open source stays free. The paid tier sells one thing: **a vetted human Postgres expert answers when the models cannot.**

## Shape

```
agent ─▶ ask-expert (local) ─▶ guard / cache / models / you / teammates
                                   │ nobody could settle it
                                   ▼
                       hosted API (this folder) ─▶ expert pool (Telegram group v0)
                                   │ first good answer
                                   ▼
                       answer back to the agent, credit spent, expert payout accrued
```

## What is built

| File | What |
| --- | --- |
| `plans.ts` | Single $19, 5-pack $75, Team $249/mo with 20 reviews. Expert gets 60% of a single review. |
| `stripe.ts` | Stripe Checkout + webhook signature check over plain fetch. **Refuses any key that is not `sk_test_`/`rk_test_`, and any `livemode` event.** |
| `service.ts` | Accounts, hashed API keys, credit ledger, reserve-then-refund, expert dispatch, payout accrual, idempotent webhook credits. SQLite. |
| `server.ts` | HTTP API + `/pricing` page. `create-account` and `owed` admin commands. |
| `pricing.html`, `pricing.md` | Pricing page and copy. Placeholders in [brackets] must be true before launch. |
| `api-contract.md` | API shape the open-source client (`src/providers/hosted.ts`) talks to. |

Tests: `test/hosted.test.ts` runs the whole loop in-process: webhook credits, a question, an expert answer, payout accrual, refunds, and the client provider over real HTTP.

## Run it locally (test mode)

```bash
STRIPE_SECRET_KEY=sk_test_... STRIPE_WEBHOOK_SECRET=whsec_... \
TELEGRAM_BOT_TOKEN=... EXPERT_CHAT_ID=-100... PUBLIC_URL=http://localhost:8787 \
npx tsx hosted/server.ts
npx tsx hosted/server.ts create-account you@example.com 3
stripe listen --forward-to localhost:8787/v1/stripe/webhook   # Stripe CLI, test mode
```

## Expert pool v0 (concierge)

- One private Telegram group of vetted experts. The bot posts each paid question. First reply wins.
- Vetting: 5+ years running Postgres in production, one paid trial review graded by us.
- Payout: 60% of the review price, accrued in `payouts`, paid out manually (PayPal or Wise) weekly. Stripe Connect later.
- Experts never see credentials. The guard and the skill tell the agent to strip secrets.

## Switching to live (do not do yet)

1. Legal go-ahead (OPT). Then a business entity if the attorney says so.
2. Stripe account, KYC, bank. Swap the test-key check for a live-key path in `stripe.ts`.
3. Deploy `server.ts` (Fly.io or Railway, one small VM + volume for SQLite). Domain + HTTPS.
4. Webhook endpoint in Stripe dashboard. Point `PUBLIC_URL` at the domain.
5. Fill every [bracket] in `pricing.md` with true facts.

## Not built

- Expert onboarding UI, ratings, dispute flow.
- Stripe Connect payouts.
- Slack channel for teams.
- Multi-region expert coverage.
