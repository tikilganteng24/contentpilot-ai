# ContentPilot AI

A lightweight creator workspace for writing, planning, and repurposing social content.

## Current features

- Caption, content idea, short-video script, and hashtag generators
- Language translation
- Multi-platform content repurposing for TikTok, Facebook Reels, YouTube Shorts, and Instagram Reels
- AI chat with saved conversations
- Account dashboard with plan, quota, and usage estimates
- Browser-local content calendar
- AI Image Generator interface with optional product/reference-image input

## Architecture

- **Frontend:** static single-page application in `index.html`, published through GitHub Pages.
- **Authentication and database:** Supabase Auth and PostgreSQL.
- **AI services:** Supabase Edge Functions in `supabase/functions/`.
- **Database changes:** SQL migrations in `supabase/migrations/`.
- **Quality checks:** GitHub Actions validates inline JavaScript syntax, IDs, labels, accessibility hooks, and selected safety controls.

Google, GitHub, and email-link sign-in are supported. Keep provider redirect URLs configured in Supabase Auth; do not put service-role credentials or provider secrets in frontend code.

## AI tools and quota

`ai-chat` and `ai-content-tools` authenticate the Supabase user server-side and reserve usage through the shared quota functions before calling the model. A successful request is recorded in `usage_events`; failed provider requests release their reservation.

The Content Repurposer is part of `ai-content-tools` and uses the same daily allowance as the other writing tools. It creates platform-specific hooks, captions/descriptions, hashtags, calls to action, and formatting notes while being instructed not to invent facts.

## Image generation safety

The Image Generator uses the `image-generator` Edge Function and supports text prompts and optional PNG/JPEG/WebP references.

**Image generation currently uses the free Pollinations image endpoint.** It is limited to five generations per signed-in user per Jakarta calendar day and a shared 45-second provider cooldown. The provider may add a watermark, and prompts are sent to Pollinations. This is not a paid OpenAI image integration; provider availability, privacy terms, and output quality may vary. Do not add a paid image provider or enable paid API spending without an explicit budget and approval.

The server-side quota currently allows at most five image-generation reservations per user per Jakarta calendar day, in addition to a shared 45-second provider cooldown. It uses atomic reservation completion and records usage in the existing ledger. This request ceiling is a safety layer, not a substitute for a dollar-denominated provider spending limit.

Generated images are returned to the browser as PNG downloads. This implementation does not yet provide a persistent image gallery or Supabase Storage history. Reference uploads and generated outputs are not saved by this app to a project-owned storage bucket.

## Data location and persistence

- Conversations and generated text records are stored in Supabase under the app's existing RLS policies.
- The content calendar currently uses the browser's local storage and does not sync across devices.
- Image generation history is not stored in an app-owned gallery.
- Do not add service-role keys, OpenAI API keys, Midtrans secrets, or other private credentials to this repository.

## Deployment notes

- Frontend source: `index.html`
- Edge Function configuration: `supabase/config.toml`
- Edge Function sources: `supabase/functions/<function-name>/index.ts`
- Database migrations: `supabase/migrations/*.sql`
- Quality check: `node scripts/validate-html.mjs`

Deploy Edge Functions with JWT verification enabled for user-facing authenticated functions. Keep payment/webhook functions separate from creator-tool changes. Payment configuration and Midtrans integration should only be changed through an explicitly approved payment-maintenance task.

## Operational checklist

1. Keep API secrets in Supabase Edge Function secrets, never in frontend HTML or Git.
2. Keep RLS enabled on public-schema tables and verify policies and function grants after schema changes.
3. Preserve server-side authentication, quota reservation, quota release, and usage finalization in every billable AI feature.
4. Keep image generation disabled until a per-period dollar budget and provider access are approved.
5. Run the GitHub Actions quality check after changes.
6. Verify deployed Edge Function versions and live site behavior separately from source-code validation.
