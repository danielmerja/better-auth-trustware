# Changelog

## 0.2.1

- Fixed: `npm install` failed with `ERESOLVE` alongside current Better Auth releases, because `better-call` was pinned to exactly `1.4.4`. The peer range is now `^1.4.4`. Versions 0.1.0 and 0.2.0 are affected.

## 0.2.0

**Behaviour change:** `verifyPayment` returning `true` now waits for Trustware to verify the landed amount. Return `{ creditedUnits }` to vouch for an amount yourself.

Webhook support has been tested against Trustware's published signature test vector, not yet against live deliveries.

- Webhooks: `POST /trustware/webhook` with Standard Webhooks signature verification, `webhook` and `onWebhookEvent` options, `verifyTrustwareWebhook`, and `signTrustwareWebhook` for tests. No schema change.
- Credits payments Trustware committed on its own that the payer never reported (via webhook).
- Fixed: concurrent status checks could report a failed payment twice or overwrite a settled one.
- Fixed: a payment that paid an invoice could be reported to `onOverpayment` in full.
- Fixed: `verifyPayment` returning `true` no longer credits an amount Trustware hasn't verified; return `{ creditedUnits }` to vouch for one.
- Fixed: `providers_failed` is reported as temporary, and a refused receipt returns `PAYMENT_RECEIPT_REJECTED` instead of suggesting another payment.
- `invoice/pay` returns the route's `expiresAt`.
- Polling no longer follows Trustware's `next_poll_at`.
- Handles the `expired` status, records refunded failures as `refunded`, and treats retryable receipt refusals as temporary.

## 0.1.0

Initial release.

- Plans, subscriptions, one-time products and invoices, with USD pricing settled in a stablecoin through Trustware.
- Checkout, route creation, receipt submission and server-side settlement polling.
- Renewal invoices, grace periods, trials, free plans, prorated plan changes, scheduled changes, cancel and restore.
- Access control endpoints (`access`, `access/check`) with plan features and limits.
- Organization billing through `authorizeReference`.
- `reconcile` heartbeat, server-only and as a bearer-protected HTTP hook.
- Client plugin and `waitForInvoice` helper; `better-auth-trustware/testing` mock.

Not yet verified against the live Trustware API. See README "Verification status".
