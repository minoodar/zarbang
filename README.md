# ZARBANG

Zarbang is a quiet, galaxy-themed home for a small collection of special 3D-printed objects offered through participation auctions. The public site remains a static, one-page experience. The admin Worker and D1 work on this branch is for local development only.

## Public page and auction data

- `docs/index.html` contains the hero, products, hash-addressable item details, join form preview, four-step process, legal placeholders and footer links.
- `docs/site.js` renders an embedded fictional catalog immediately, then replaces it with a valid response from the public Worker API when configured and available. Direct-file, offline, timeout and unavailable-API views keep the embedded samples.
- `docs/auctions.json` is retained as an editable static sample/reference shape; the page does not fetch it. The API-backed cards read the Worker catalog.
- `docs/style.css`, `docs/public.css`, `docs/logo-dots.css` and `docs/trust-mark.css` contain the public styles. The join form sends and stores nothing.
- Public logo and trust-mark source files are in `docs/assets/`.

GitHub Pages is not enabled or configured by this B3 work. The proposed future Pages source is the repository's `/docs` folder on `main`, after visual review and separate owner confirmation.

### Adding an auction item

- [ ] For a static preview, add one object to the `auctions` array in `docs/auctions.json`, with a unique `id`, name, description, `sample` flag, status, `basePriceToman`, `entryFeeToman`, `opensAt`, `closesAt`, specifications and artwork key. Keep fictional examples marked `sample: true` and `status: "not-open"`.
- [ ] For the API-backed catalog, create the product through the authenticated admin panel/API. Enter prices in Toman, matching the D1 schema and public labels.
- [ ] Use an existing artwork type (`art-orbit`, `art-fold` or `art-still`), or add its shape mapping to `docs/site.js` and styles to `docs/public.css`.
- [ ] Update the embedded fallback array in `docs/site.js` only when the static sample/reference data is intentionally changed; the public page does not load `auctions.json` at runtime.
- [ ] Check the card and the shareable `#object-{id}` detail section, including status, prices, times, description and specifications.

Cards and detail sections share one renderer; a product does not need a separate HTML page. Product images are deferred to B6.

## Admin and local development

The Persian RTL admin interface lives under `worker/_public/admin/` and is served only by the Worker after authentication. It is not in `docs/`, is not linked from the public page, returns `noindex`, and has no localStorage prototype. Its data comes from the Worker API and local D1. During local development, serve `docs/` on port 8000 and run the Worker on its default local port 8787; local-origin CORS is allowed only when `ENVIRONMENT=local` and the page origin is listed explicitly in `LOCAL_DEV_ORIGINS`.

Approved stages on `phase-b-admin` are B1 (admin interface), B2 (Worker, local D1, authentication and secret management), B3 (public site API), B4 (local payment architecture and simulator), B5 (owner go-live checklist), and B6 (product artwork).

Wrangler is a development tool only. Start with:

1. `npm install` installs Wrangler `4.171.0` as the only direct development dependency. The Worker has no runtime npm dependencies. Wrangler's installed transitive development packages include `esbuild 0.28.2` and `workerd 1.20261201.1`.
2. `node scripts/init-local.mjs` creates ignored local-only values in `worker/.dev.vars`, including a random setup token that expires after 30 minutes. Read that token from the local file and use it only for first-run setup.
3. Apply the store schema (0001-0004, 0006, 0007 and 0008) to local D1: `npx wrangler d1 migrations apply zarbang-local --local --config worker/wrangler.toml`.
4. Apply the visitor schema (0005) to its separate local D1: `npx wrangler d1 migrations apply zarbang-visitor-local --local --config worker/wrangler.toml`.
5. Run `npm run dev`. Wrangler development uses local mode and local D1; do not add `--remote`, run `wrangler login`, or use deploy commands.
6. Run unit tests with `npm test`.

Store migrations live in `worker/migrations/store/` and use the `DB` binding. Visitor-statistics migrations live in `worker/migrations/visitor/` and use the separate `VISITOR_DB` binding. The checked-in Wrangler configuration is local-only: `ENVIRONMENT=local` enables the explicit loopback origins in `LOCAL_DEV_ORIGINS` (`http://localhost:8000` and `http://127.0.0.1:8000`). A production configuration must not set `ENVIRONMENT=local` or `LOCAL_DEV_ORIGINS`; production continues to allow only `PUBLIC_ORIGIN`.

The local entry API is disabled by default. No live gateway payment route or transaction is implemented. The common adapter contract is `createPayment`, `parseCallback`, and `verifyPayment`; the local simulator is only enabled by `LOCAL_PAYMENT_SIMULATOR=true` in ignored `worker/.dev.vars`. The public local flow creates a synthetic order from an open product's entry fee (Toman only), then lets the tester simulate success or failure. It accepts no personal data, and the admin's Participants panel separately lists these synthetic test orders. The simulator is not configured in Wrangler's checked-in vars and is unavailable when its local-only flag is absent. Gateway credentials are write-only in the API, encrypted with AES-GCM using local Worker keys, and represented in responses only as set/not set. Keep `worker/.dev.vars` out of Git and do not reuse its values outside local development.

Visitor statistics use only the separate `VISITOR_DB` binding and its `0005` migration; they never write to the store `DB`. The public site's local origin must be listed explicitly in `LOCAL_DEV_ORIGINS` while `ENVIRONMENT=local`; this list is ignored in every other environment.

### Local customer accounts

Migration `0007_customer_accounts.sql` adds the Phase A customer tables (`customers`, `customer_sessions`, `customer_rate_limits`, `customer_audit_logs`) to the store `DB` only, and `0008_customer_email_auth.sql` extends them with `customer_email_tokens`, `customer_email_outbox` and a nullable `customers.email_verified_at`. Customer accounts are entirely separate from the administrator: separate tables, separate `__Host-zarbang_customer_session` and `__Host-zarbang_customer_csrf` cookies (both `HttpOnly`, `Secure`, `SameSite=Strict`), separate PBKDF2 algorithm and pepper context, separate CSRF namespace, separate rate-limit keys, and separate audit records. Neither cookie authenticates the other surface. The routes are `/api/customer/csrf`, `/register`, `/login`, `/me`, `/logout`, `/sessions`, `/sessions/logout-all` and the email lifecycle routes `/verify-email/request`, `/verify-email/confirm`, `/password/forgot`, `/password/reset`. New accounts stay `pending` and cannot sign in until an email verification token activates them. Administrator customer management is not implemented in this stage.

The `ENVIRONMENT=local` check in [worker/src/customer-auth.js](worker/src/customer-auth.js) is only the first gate: `/api/customer/*` returns `404` unless `CUSTOMER_AUTH_ENABLED=true` is also set, and it fails closed with `500 Customer authentication is unavailable` when `HASH_KEY` or `CUSTOMER_PASSWORD_PEPPER` (32 characters minimum) is missing or too short. Registration and the email lifecycle have their **own independent flags** (`CUSTOMER_REGISTRATION_ENABLED`, `CUSTOMER_EMAIL_ENABLED`) that each fail closed with `404` when unset, so authentication, account creation and email delivery can be enabled separately. `worker/wrangler.production.toml` defines none of these keys and is not allowed to; do not add customer variables or secrets to a deployed environment. To prepare local development, run `node scripts/enable-local-customer.mjs` after `node scripts/init-local.mjs`. It appends the five local keys (pepper, `CUSTOMER_AUTH_ENABLED`, `CUSTOMER_REGISTRATION_ENABLED`, `CUSTOMER_EMAIL_ENABLED`, and `EMAIL_MODE=stub`) to the ignored `worker/.dev.vars` with a generated local-only pepper, prints no values, never overwrites existing lines, and is safe to re-run. Because `scripts/init-local.mjs` rewrites that file, always run it first. Restart `npm run dev` afterwards.

Customer routes require the request `Origin` to equal the Worker origin, unlike the public API. Exercise them from the Worker's own dev origin (`http://localhost:8787` by default) and serve any customer page from `worker/_public/`, the same way `/login/` and `/admin/` are served. `LOCAL_DEV_ORIGINS` and CORS do not apply to `/api/customer/*`; no cross-origin access is granted to customer endpoints by design. Throttling is IP- and account-scoped and stored only as HMAC digests, never as raw addresses or emails: five failed logins per address lock that address for fifteen minutes; per account there is deliberately no tight lock (the key is derived from any submitted email, so a lock that is easy to trigger is a denial-of-service vector) — instead each failed login adds a bounded progressive delay (250ms doubling up to 2s) to slow guessing, and a hard account lock engages only after twenty-five failures within six hours, initially fifteen minutes and escalating up to a one-hour ceiling, with identical status, body and timing for existing and non-existent emails; five duplicate registrations per address lock registration for fifteen minutes; and the five-successful-registrations-per-address daily sign-up quota is reserved atomically before any customer row is written (a single `INSERT ... ON CONFLICT ... WHERE failures <= 5` statement whose change-count is the only proof a slot was taken), so concurrent requests cannot exceed the cap. Expired or long-revoked sessions and stale rate rows are pruned during successful registration and login, and stale rate rows are additionally pruned on the failed-authentication path; the split session cleanup uses the `idx_customer_sessions_expires` index instead of a full scan. Customer audit logs are kept until an explicit retention policy is approved. No customer data is written to `VISITOR_DB` and nothing is stored in `localStorage`.

### Customer email verification and recovery (local stub only)

This is a **local-only implementation of email verification and password recovery. No real email provider, external email delivery, DNS, sender-domain configuration, production activation, or deployment is wired or authorized in this stage.** The only delivery mode implemented is `EMAIL_MODE=stub`; any other value (including unset) makes [worker/src/customer-email.js](worker/src/customer-email.js) fail closed with `500` before it touches the outbox, so no non-stub transport path can be reached. The stub cannot contact an external service: it writes the rendered message only into an injected in-memory sink (`CUSTOMER_EMAIL_TEST_SINK`) and performs no network I/O, and the module contains no `fetch`, SMTP client, provider SDK, or `require`.

- **Verification.** A successful registration mints a 24-hour `verify_email` token and queues an encrypted message whose link is `https://api.zarbang.ir/account/verify#token=...` (configurable via `CUSTOMER_EMAIL_ORIGIN`/`PUBLIC_ORIGIN`). The raw token appears only in the emailed link fragment and the encrypted payload — never in a token row, log, or response. Confirmation is a **POST-only** action requiring an explicit click on the `/account/` page; a GET or an email-scanner prefetch never consumes the token. Confirmation atomically claims the token (a guarded `UPDATE ... WHERE consumed_at IS NULL AND expires_at > ?` whose `meta.changes` is the sole proof of winning) and activates only that customer if it is still `pending`, stamping `email_verified_at`. Re-sending supersedes any still-open token, so the previous link stops working; resend, forgot and reset each have their own IP-scoped rate namespaces (`verify-request-ip`, `forgot-ip`, `reset-ip`) that never share a key with login.
- **Recovery.** `password/forgot` returns one uniform `{ok:true}` for existing, pending, disabled and unknown addresses and never creates a login-account lock or locks the account. A 30-minute `password_reset` token is queued only for `active` accounts. `password/reset` bounds PBKDF2 by checking for a live token before hashing, reuses the existing peppered customer password hash, then in one batch consumes the token, writes the new hash, and revokes **all** of that customer's sessions. It never auto-signs-in and queues a `password_changed` notice. Tokens are bound to a single purpose; a verify token cannot be spent on reset and vice versa, a token cannot activate a different customer, and an already-active account is never downgraded by a stale token.
- **Outbox.** `customer_email_outbox` stores the rendered message **encrypted** with the AES-GCM `CREDENTIAL_KEYS_JSON` / `ENCRYPTION_KEY_VERSION` key ring (the same ring as gateway credentials — deliberately **not** `CUSTOMER_PASSWORD_PEPPER`), plus `status`, `attempt_count`, `next_attempt_at`, a `lease_until` and a unique `idempotency_key`. The lifecycle is pending → processing → accepted/failed/expired. A guarded claim `UPDATE` gives each worker an exclusive lease so two workers never deliver the same row; retries reuse the stored message and its idempotency key (a retry never mints a new verification or recovery token) with backoff up to eight attempts; accepted and expired rows have their ciphertext erased while sanitized metadata is kept. A message that reaches `accepted` means the local stub took it, **not** that any inbox received it.

Run just this surface with `node --test test/customer-auth.test.js test/migrations.test.js test/local-customer-setup.test.js`. The concurrency and atomic-claim tests run against the real in-memory SQLite/D1-compatible harness (`node:sqlite`); they are local-SQLite evidence and are not verification against a real Cloudflare D1 database, which was not contacted. The `/account/` page, its assets, and the customer email endpoints must never be copied into the public `docs/` Pages site, stay `noindex`, and remain disabled in production because the flags are absent there.

An owner-supplied saved Zibal specification is present at `docs/specs/api-1.json`. It has not been independently verified against the provider. The adapter contains request, callback-parsing, and verification logic exercised with injected mock transports; it refuses to use global `fetch` implicitly. `ZIBAL_DOCS_VERIFIED` remains false, and no Worker payment route dispatches to this adapter. Do not treat it as production-ready or enable it for live payments. Do not set live gateway credentials or use live status.

### Local payment simulator

Apply the local migration with the existing local-only migration command, then run `npm run dev` and serve `docs/` on port 8000. For a real product test, create a product in the admin panel with status `open`, a current opening/closing window, and an entry fee in whole Toman. Open its detail on `http://localhost:8000`, start the local test checkout, and choose simulated success or failure. The resulting order appears under **Participants → Test orders** in the authenticated local admin panel. Test orders are synthetic, do not create participant records, and never call a payment provider. Do not expose the local simulator flag in a deployed environment.

Future live activation requires owner approval and a separate review of saved official provider documentation, adapter-specific request/callback/verification tests, credential rotation, production Origin/CSP configuration, gateway state transitions, and the B5 go-live checklist. The local simulator is not evidence that a provider integration is production-ready.

### Owner recovery and D1 backup

There is no email reset flow. For a password reset, the owner runs `node scripts/recover-admin.mjs` in a private terminal, then applies its generated SQL using the owner-controlled D1 console. The script changes only the password hash and revokes sessions; TOTP remains mandatory. Treat the generated SQL as secret material and discard it after use.

For an owner-approved deployment, export D1 from the Cloudflare dashboard before changes and keep the backup encrypted in owner-controlled storage. Keep the matching Worker Secret encryption keys separately in the approved secret manager; a D1 backup without those keys cannot decrypt stored gateway credentials. Test restoration against a separate D1 database before relying on a backup. No remote command or Cloudflare resource operation is part of this branch work.

## Contact settings seed

The editable site settings are seeded with phone `+98-28-33322811`, English address `Qazvin, Ferdowsi St., Alley 24, No. 251`, and Persian address `قزوین، خیابان فردوسی، کوچه ۲۴، پلاک ۲۵۱`.

## Security and data handling

- First-run setup token is short-lived and setup closes permanently when an admin exists. The admin must use TOTP; recovery codes are shown once.
- Sessions use idle and absolute expiry. State-changing requests require same-origin checks and CSRF validation. Login limits and lockout are stored in D1.
- Public entries are rejected when the product is hidden, ended, not open yet or past its end time. The endpoint uses a client idempotency key, an eight-attempt-per-hour hashed-IP/product limit and one entry per phone hash per product.
- CSV output prefixes formula-leading cells with an apostrophe. Audit events contain allowlisted action names and opaque IDs, never personal data or secrets.
- Amounts are stored in Toman; Rial conversion is reserved for the future payment adapter. No card data is stored.
- Files use UTF-8 without BOM. `npm test` includes a Persian address round-trip test.

The Worker has a strict CSP with no inline scripts. The audit log intentionally excludes personal data and secrets.
