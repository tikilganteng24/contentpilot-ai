# ContentPilot AI payment certification plan

## Providers and market routing
- Indonesia: Midtrans, IDR settlement, USD list price converted using the server-side Frankfurter USD/IDR observation.
- International: PayPal Checkout, USD capture.
- PayPal remains disabled until sandbox credentials and webhook registration are configured and verified.
- No production credentials or live payments are used during certification.

## Six required plan/market paths
| Market | Provider | Plan | Expected base amount |
|---|---|---|---:|
| International | PayPal | Starter | USD 3.99 |
| International | PayPal | Pro | USD 9.99 |
| International | PayPal | Business | USD 19.99 |
| Indonesia | Midtrans | Starter | USD 3.99 converted to IDR |
| Indonesia | Midtrans | Pro | USD 9.99 converted to IDR |
| Indonesia | Midtrans | Business | USD 19.99 converted to IDR |

## Repetition target
Complete five independent successful sandbox cycles for each of the six paths: 30 successful cycles total. Each cycle must use a fresh order ID. Record the provider order ID, local order ID, expected base price, exact charged amount/currency, provider status, webhook delivery, database payment status, subscription plan, and period end.

## Negative and resilience tests
- unauthenticated checkout request is rejected
- unsupported plan and malformed request are rejected
- disabled provider is rejected
- missing/invalid provider credentials fail closed
- FX service timeout, invalid rate, or invalid observation date fails closed
- provider amount/currency mismatch never grants access
- declined, cancelled, expired, pending, refunded, and reversed payment states do not incorrectly grant access
- partial refunds and partial chargebacks record the provider-reported refunded amount without exceeding the original charge
- full refunds and chargebacks record the full/refunded amount and revoke the associated subscription
- invalid, negative, fractional, or over-original refund amounts are rejected
- webhook and manual status-sync paths apply the same strict currency, exact amount, and refund validation
- duplicate webhook deliveries are idempotent
- delayed webhook and browser-return race do not create duplicate subscriptions
- user cannot capture another user's order
- provider API timeout and retry do not double-capture
- existing Midtrans payment history remains unchanged

## Release gates
- all six paths pass five successful sandbox cycles
- all negative/resilience tests pass
- browser UI shows the correct market currency and clearly labels the IDR estimate as indicative
- provider API amount and database amount match exactly
- one completed payment creates exactly one 30-day subscription
- webhook signature verification and idempotency are demonstrated
- exact IDR currency and amount checks are verified on both webhook and manual status-sync paths
- refund amount persistence and access revocation are verified using rollback-only database tests
- production credentials are added only after sandbox sign-off
- live mode is not enabled as part of sandbox testing
