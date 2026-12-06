# ZARBANG

Zarbang is a quiet, galaxy-themed home for a small collection of special 3D-printed objects offered through participation auctions. This public prototype is a single static HTML page with CSS and vanilla JavaScript. It has no backend, payment integration, analytics or build step.

## Site structure

- index.html — the scrollable landing page, sample product cards, hash-addressable in-page details, join preview, process strip and legal placeholders.
- auctions.json — three clearly labeled fictional sample objects, loaded over HTTP. The page uses matching embedded sample data when opened directly as a local file.
- style.css and public.css — galaxy landing visuals and responsive page styles.
- site.js — renders cards and detail sections from auction data and validates the form preview. The form sends and stores nothing.
- assets/logo-dots-inline.html — preserved source fragment for the SVG embedded in the landing disc. logo-dots.svg is the standalone copy.
- admin-prototype/ — local-only Persian RTL prototype, marked noindex and not linked from public pages.

## Adding a product

Add an item to the auctions array in auctions.json with a unique slug id, name, status, sample flag, prices, description, specifications and an artwork type. The shared renderer creates its card and detail section at #object-{id}. For a new artwork type, add its visual style to public.css and its shape mapping to site.js. Update the embedded fallback array in site.js to match the JSON so direct-file viewing stays representative. The current products are fictional samples; the owner must supply real product and auction details.

## Run locally

Serve this folder over HTTP with any simple static server to load auctions.json. The page also works when opened directly, using its embedded sample data.
