# ZARBANG

Zarbang is a quiet, galaxy-themed home for a small collection of special 3D-printed objects offered through participation auctions. This public prototype is a single static HTML page with CSS and vanilla JavaScript. It has no backend, payment integration, analytics or build step.

## One-page structure

- index.html holds the galaxy hero, products, hash-addressable item details, join form preview, four-step process, legal placeholders and footer links.
- auctions.json is used by the page: site.js loads it over HTTP and creates the product cards and matching detail sections. When opened directly as a file, the page uses the embedded sample fallback in site.js.
- style.css and public.css hold the hero and responsive page styles; site.js renders the data and validates the preview form. The form sends and stores nothing.
- assets/logo-dots-inline.html preserves the SVG source used inline in the landing disc. logo-dots.svg is the standalone logo source.
- admin-prototype/ is the B1 Persian RTL admin interface preview. It uses an in-memory mock API only; refreshing clears its preview changes. It has no localStorage, sends no requests, is marked noindex and is not linked from the public page. B2 will move it behind the authenticated Worker API so it is not served as a public static asset.

## Adding an auction item

Use this checklist when the owner supplies a real product:

- [ ] Add one object to the auctions array in auctions.json. Give it a unique slug id, name, description, sample flag, status, basePriceIRR, entryFeeIRR, opensAt, closesAt, specifications, and artwork. Use owner-supplied values; keep sample true and status not-open for fictional examples.
- [ ] Choose an existing artwork type (art-orbit, art-fold, or art-still), or add the new shape mapping to site.js and its styles to public.css.
- [ ] Update the embedded fallback array in site.js to match auctions.json so direct-file viewing shows the same products.
- [ ] Check the generated card and the shareable #object-{id} detail section, including its prices, status, times, description and specifications.

Cards and detail sections use the same renderer; a new product does not need a separate HTML page.

## Removed legacy routes

The branch removes these standalone pages as part of the one-page design: auctions.html, item-orbit.html, item-fold.html, join.html, how-it-works.html, rules.html, privacy.html, refunds.html, and contact.html. They were never deployed as public site routes, so no redirects were added.

## Run locally

Serve the repository folder over HTTP with a simple static server to load auctions.json. The page also works when opened directly, using its embedded sample fallback.

## Admin development stages

- B1 builds the admin interface against an in-memory mock API. The mock is deliberately non-persistent and is not an authentication or security boundary.
- B2 adds the Worker, local D1 schema, authentication, content API and encrypted gateway-secret storage. Run only in local Wrangler mode with local D1; do not use Wrangler login, remote mode or deploy commands.
- B3 connects the public page to the Worker API with its embedded fallback.
- B4 gateway implementation waits for the owner's saved copies of the official provider documentation. Until then, endpoint assumptions remain unverified.
- B5 is an owner-run go-live checklist. B6 handles owner-supplied product artwork.

The admin preview currently has no real API or authentication. It must be served only by the Worker after B2 and must not be left reachable as a static public file.
