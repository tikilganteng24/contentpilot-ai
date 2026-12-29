# Supabase backend

This folder tracks the database migrations and Edge Functions deployed to the ContentPilot AI Supabase project.

## Edge Function authentication

The function JWT settings are recorded in `config.toml`. The Midtrans webhook is the only function configured without platform JWT verification; it verifies the Midtrans signature and independently checks transaction status with Midtrans. The other functions require a valid user JWT.

## Required secrets

Set secrets in the Supabase project or through the Supabase CLI secret manager. Never commit secret values.

- `OPENAI_API_KEY` — server-side OpenAI API key used by the AI functions.
- `MIDTRANS_SERVER_KEY` — server-side Midtrans key for the selected environment.
- `MIDTRANS_SIGNATURE_KEY` — Midtrans notification Signature Secret Key.
- `MIDTRANS_IS_PRODUCTION` — keep `false` while using Sandbox; change only after Production merchant approval and a deliberate cutover.

Supabase platform credentials are supplied through the Edge Function environment. The functions support the newer publishable/secret key variables and the legacy anon/service-role variables as fallbacks.

## Deployment caution

Do not deploy Production payment settings until the Midtrans Production merchant account has been approved and the Production credentials, notification URL, and checkout flow have been independently verified. Sandbox transactions are simulations and do not move real funds.
