# ContentPilot AI payment certification

## Current configuration snapshot

Last reviewed: 2026-12-31.

- Supabase project: `contentpilot-ai`, Free plan, project status `ACTIVE_HEALTHY`.
- Midtrans provider setting: enabled, IDR. The checkout and webhook functions select Sandbox or Production from the `MIDTRANS_IS_PRODUCTION` Edge Function secret. Its current value could not be inspected through the available connection, so the active Midtrans environment is **not independently verified**.
- PayPal provider setting: enabled, USD. The deployed PayPal order, capture, and webhook functions are explicitly pinned to **Sandbox**. No PayPal Live requests are made by these functions.
- One successful PayPal Sandbox Pro payment has been recorded. This is a smoke test, not full certification.
- Existing Midtrans payment rows are present, but database rows alone do not prove merchant settlement or production readiness.
- All 14 public application tables have Row Level Security enabled; client policies restrict customer data to its owner and deny direct access to payment-provider settings, webhook events, and quota-reservation tables.
- Security Advisor reports no critical findings. Its only current warning is leaked-password protection, which requires a paid Supabase tier and is intentionally skipped.
- All nine active Supabase Edge Functions were rechecked and their deployed source matched the GitHub repository exactly.
- Seven local Midtrans refund-helper logic checks passed, including unconfirmed, partial, full, mixed, malformed, and over-original refund cases.
- GitHub Actions quality validation passed after the payment-function and migration source synchronization.
- Supabase Security Advisor still reports leaked-password protection disabled. Supabase documents this as Pro-plan-and-above; the project is Free, so this gate is intentionally skipped rather than upgrading or claiming it is enabled.
- No live payment or refund test was initiated during this review.

## Market and plan paths

| Market | Provider | Plan | Expected base amount |
|---|---|---|---:|
| International | PayPal Sandbox | Starter | USD 3.99 |
| International | PayPal Sandbox | Pro | USD 9.99 |
| International | PayPal Sandbox | Business | USD 19.99 |
| Indonesia | Midtrans | Starter | USD 3.99 converted to IDR |
| Indonesia | Midtrans | Pro | USD 9.99 converted to IDR |
| Indonesia | Midtrans | Business | USD 19.99 converted to IDR |

## Required certification tests

Complete five independent successful Sandbox cycles for each of the six paths: 30 successful cycles total. Each cycle must use a fresh order ID. Record the provider order ID, local order ID, expected base price, exact charged amount/currency, provider status, webhook delivery, database payment status, subscription plan, and period end.

Negative and resilience tests:

- Unauthenticated checkout request is rejected.
- Unsupported plan and malformed request are rejected.
- Disabled provider is rejected.
- Missing/invalid provider credentials fail closed.
- FX timeout, invalid rate, or invalid observation date fails closed.
- Provider amount/currency mismatch never grants access.
- Declined, cancelled, expired, pending, refunded, and reversed payment states do not incorrectly grant access.
- Partial refunds and partial chargebacks persist the provider-reported cumulative amount without exceeding the original charge.
- Full refunds and chargebacks revoke the associated subscription.
- Invalid, negative, fractional, or over-original refund amounts are rejected.
- Webhook and manual status-sync paths apply the same strict currency, exact amount, and refund validation.
- Duplicate webhook deliveries are idempotent.
- Delayed webhook and browser-return race do not create duplicate subscriptions.
- User cannot capture another user's order.
- Provider API timeout and retry do not double-capture.
- Existing Midtrans payment history remains unchanged.

## Deployed hardening

- PayPal order creation, capture, and webhook handlers are pinned to Sandbox.
- PayPal capture requests use a shared idempotency key across browser-return and webhook paths.
- PayPal refund events are signature-verified, bound to the original capture, restricted to USD, deduplicated by refund ID, and accumulated against the original amount.
- Midtrans webhook and manual status-sync paths tolerate an omitted optional currency field but reject a supplied non-IDR currency.
- Midtrans refund accounting treats `refund_amount` as a cumulative amount and prevents stale notifications from lowering the recorded total.
- Midtrans webhook and manual status-sync paths calculate refunds only from individual refund records carrying `bank_confirmed_at`; an initial unconfirmed refund notification is acknowledged without revoking access.
- Payment-processing RPCs remain service-role-only; payment, subscription, provider-settings, and webhook tables have RLS enabled.

## Release gates still open

- Confirm the Midtrans environment setting and merchant readiness without initiating a real charge.
- Complete the Sandbox test matrix and refund/reversal integration tests, including both Midtrans refund notifications (initial request and later `bank_confirmed_at` confirmation).
- Verify the latest GitHub Pages deployment in a browser; GitHub quality validation passing does not itself prove Pages has published the latest commit.
- Reconcile Midtrans records against the merchant settlement report before treating them as revenue.
- Configure leaked-password protection only if the project is later upgraded to Pro or above. Do not upgrade solely to clear this warning while the project must remain on the Free plan.
- Add production credentials only after Sandbox sign-off and an explicit launch decision.

## Safety boundary

Do not switch PayPal to Live, do not initiate live charges or refunds during certification, do not delete or rewrite historical payment rows, and do not upgrade paid infrastructure without a separate informed decision.
