# Zarbang project instructions

- Repository: https://github.com/minoodar/zarbang.
- Keep all project work inside this workspace.
- Git and GitHub are allowed only for this repository.
- Do not create other repositories or deployments.
- Do not access or modify the Void or Void-Galaxy projects.
- Keep the approved, published static one-page public site and its design. Do not redesign it without separate owner approval.
- Keep the project lightweight. Plain HTML, CSS, vanilla JavaScript and a Cloudflare Worker with D1 are approved for stages B1-B4, with B4 limited to a local-only payment simulator and unverified provider adapter interfaces. Wrangler may be used only as a local development tool with local D1 and local mode. No runtime npm dependencies; use Node's built-in test runner.
- Use responsive, accessible HTML and CSS that work in older Chromium browsers. Public language is English; the admin is Persian RTL. Store all files as UTF-8 without BOM.
- The owner has approved coding for B1 (admin UI against a local mock API), B2 (Worker, D1 schema, authentication, content API and secret management), B3 (public site API), and B4 (local-only payment adapter architecture and simulator) on branch `phase-b-admin` only. No live payment adapter or transaction is authorized by this approval.
- After relevant tests pass and a secret scan confirms no secrets or personal data are staged, `git commit` and `git push` are permitted only for branch `phase-b-admin` in this repository. This permission does not authorize pushing or merging to `main`, publishing or changing GitHub Pages, any Cloudflare remote command/resource/setting change, DNS/domain changes, production Worker secrets, payment configuration, or live payments; those require separate explicit owner approval. Wrangler remains strictly local (`wrangler dev --local` with local D1/local mode); never log in or use remote mode.
- Never commit secrets, payment merchant codes, keys, tokens, passwords, personal data, or real recovery codes. Zibal endpoint details must wait for owner-supplied copies of the official documentation; until then only an interface, registry and clearly marked unverified adapter skeleton are allowed.
- Admin UI must be served only by the Worker after the API exists, must not be linked from public pages, and must be noindex. Do not leave the former localStorage prototype reachable. Do not store admin or public form data in localStorage.
- Keep security rules: PBKDF2 password hashes, mandatory TOTP and one-time recovery codes, secure HttpOnly SameSite=Strict sessions, idle and absolute expiry, Origin and CSRF checks on state changes, D1 login throttling/lockout, strict CSP without inline scripts, validated inputs, parameterized D1 queries, minimal personal data, and audit records without personal data or secrets. Payment amounts come from server-side product records; callbacks are idempotent and card data is never stored.
- Git and GitHub are allowed only for this repository. Do not create other repositories or deployments. Do not access or modify the Void or Void-Galaxy projects or Workers.
- Keep all project work inside this workspace. The current approval covers only `phase-b-admin`; it does not authorize changes outside this repository.
