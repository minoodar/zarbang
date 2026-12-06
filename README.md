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

The Persian RTL admin interface lives under `worker/_public/admin/` and is served only by the Worker after authentication. It is not in `docs/`, is not linked from the public page, returns `noindex`, and has no localStorage prototype. Its data comes from the Worker API and local D1. During local development, serve `docs/` on port 8000 and run the Worker on its default local port 8787; the public catalog API allows read-only CORS from local development origins.

Approved stages on `phase-b-admin` are B1 (admin interface), B2 (Worker, local D1, authentication and secret management), then B3 (public site API). B4 remains paused until the owner supplies saved official Zibal request, verification, callback and result-code documentation. The supplied request example alone does not verify the adapter; its methods remain disabled. B5 is the owner go-live checklist. B6 is product artwork.

Wrangler is a development tool only. Start with:

1. `npm install` installs Wrangler `4.171.0` as the only direct development dependency. The Worker has no runtime npm dependencies. Wrangler's installed transitive development packages include `esbuild 0.28.2` and `workerd 1.20261201.1`.
2. `node scripts/init-local.mjs` creates ignored local-only values in `worker/.dev.vars`, including a random setup token that expires after 30 minutes. Read that token from the local file and use it only for first-run setup.
3. Apply the schema to local D1: `npx wrangler d1 migrations apply zarbang-local --local --config worker/wrangler.toml`.
4. Run `npm run dev`. Wrangler development uses local mode and local D1; do not add `--remote`, run `wrangler login`, or use deploy commands.
5. Run unit tests with `npm test`.

The local entry API is disabled by default. There is no live gateway connection or payment configuration. Gateway credentials are write-only in the API, encrypted with AES-GCM using local Worker keys, and represented in responses only as set/not set. Keep `worker/.dev.vars` out of Git and do not reuse its values outside local development.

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
