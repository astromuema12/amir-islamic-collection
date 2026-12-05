<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

## Deployment
- Before deploying to Vercel, ensure `git config user.email` matches your GitHub account email (`musauedwin2004@gmail.com`).
- Commits with unmatched emails will be blocked by Vercel.
- Run `npm run db:migrate`, `npm run db:enable-rls`, then `npm run db:harden` against the target database before deploying schema/security changes. `db:harden` is idempotent.

## Row Level Security
- `withRLS()` in `src/lib/db/rls.ts` switches the transaction to the restricted `app_rls` role (`NOLOGIN NOINHERIT NOBYPASSRLS`) created by `npm run db:harden`. Without that switch, the owner connection's `BYPASSRLS` makes policies no-ops.
- `RLS_DB_ROLE` overrides the role name; an empty value disables the switch (not recommended). It defaults to `app_rls`.
- Cross-owner writes used by checkout/cancel go through `app.adjust_product_stock(uuid, integer)` (SECURITY DEFINER) instead of direct `products` updates.
- Order visibility uses `app.order_visible_to_current_user(uuid)` / `app.order_owned_by_current_user(uuid)` to avoid recursive RLS policies.
- If you add a new user-owned table: enable + force RLS in `rls-policies.sql`, add policies, and grant `app_rls` access via the default privileges in `security-hardening.sql`.

## Two-Factor Authentication
- TOTP implementation is dependency-free in `src/lib/totp.ts` (SHA-1, 6 digits, 30s period, ±1 window).
- `users.two_factor_secret` is nullable and only trusted when `two_factor_enabled` is true.
- Login returns `{ requiresTwoFactor: true }` after a correct password; `verifyTwoFactor()` reads a short-lived HMAC-signed `mfa_challenge` cookie (requires `AUTH_SECRET`) before creating the session.
- Setup/enable/disable actions live in `src/lib/actions/auth-actions.ts`; UI is in the settings page security card. Disabling accepts the account password or a current TOTP code.

## Legal Pages
- `/terms` (existing), `/privacy` (existing), `/account-deletion` (added) — all follow the same pattern: server component, `sections` array with `{id, title, icon, content}`, two-column layout with sticky sidebar nav on desktop, hero with gradient bg and breadcrumbs.
- SEO metadata is exported from each page (title, description, openGraph with canonical URL).
- Add new legal pages by copying the pattern from `src/app/account-deletion/page.tsx`.

## Category Icons
- `CATEGORIES` in `src/lib/constants.ts` uses emoji strings by default, but any entry can have an image URL as `icon`.
- Renderers in `featured-categories.tsx` and `mobile-nav.tsx` detect `startsWith("http")` to render `<Image>`/`<img>` instead of emoji text.
- Remote image domains must be listed in `next.config.ts` `images.remotePatterns`.
- Niqab icon switched from `🧣👁️` to an image URL from `imgproxy.attic.sh`.

## Account Deletion
- Server action in `src/lib/actions/auth-actions.ts`: `deleteAccount()` — no arguments (uses session).
- Anonymizes the user record (clears PII, randomizes email, removes password) instead of hard-deleting, so order FK references remain intact. Orders retain `userId` pointing to anonymized user.
- Deletes cascade-able data: sessions, notifications, wishlists, reviews, seller profiles, cart, addresses.
- Clears session cookie, revalidates `/`, returns `{ success: true }` or `{ error: string }`.
- Settings page at `src/app/(dashboard)/settings/page.tsx` triggers it via `handleDeleteAccount` → `router.push("/")` on success.
- The danger-zone dialog shows deleted vs retained data and links to `/account-deletion`.

## Env Variables (Vercel)
- Set in Vercel Production: `DATABASE_URL`, `NEXT_PUBLIC_APP_URL`, `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`.
- Still missing in Vercel: `PAYSTACK_SECRET_KEY`, `NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY`, `RESEND_API_KEY` — Vercel picks up local `.env` during deploy as fallback (triggers the "strongly recommended to use Vercel's env handling" warning).
- Add missing env vars at https://vercel.com/astromuema12s-projects/amir-islamic-collection/settings/environment-variables
- Changing env vars requires a redeploy (`vercel redeploy <production-url>`) to take effect.
