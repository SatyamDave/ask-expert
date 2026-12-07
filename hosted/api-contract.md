# Hosted tier API (v1)

Auth: `Authorization: Bearer aek_...` (one key per account, stored hashed).

| Method | Path | Body | Returns |
| --- | --- | --- | --- |
| GET | `/v1/plans` | | plan list |
| GET | `/v1/account` | | `{ id, credits }` |
| POST | `/v1/checkout` | `{ plan }` | `{ url }` Stripe Checkout (test mode) |
| POST | `/v1/requests` | `{ question, context?, category?, urgency?, options?, client_request_id? }` | `201` request row, one credit reserved. `402` if no credits |
| GET | `/v1/requests/:id` | | `{ id, status: queued \| answered \| refunded \| cancelled, answer?, expert? }` |
| POST | `/v1/requests/:id/cancel` | | row, credit refunded if not answered |
| POST | `/v1/stripe/webhook` | Stripe event | credits added on `checkout.session.completed` and renewal `invoice.paid`. Idempotent by event id. Live events rejected |

Client: `experts: { enabled: true, provider: hosted }` plus `ASK_EXPERT_API_KEY` and `ASK_EXPERT_HOSTED_URL`.
