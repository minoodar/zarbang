# Zarbang media storage — platform review and recommendation

**Status: a comparison prepared for an Owner decision. No decision has been taken, and nothing in this file has been provisioned.**
Written 2026-12-26 for Phase E4. No bucket, KV namespace, Images subscription, R2 binding, secret, DNS record or Worker setting was created, read back or changed in the course of this review. Every figure below is quoted from Cloudflare's public documentation as published on that date; pricing and limits change, so each number must be re-checked in the dashboard before it is acted on. This document authorizes nothing — `AGENTS.md` still governs, and a storage choice needs its own explicit approval.

## 1. What the library already fixes in place

Phase E4 built the media library around one decision that was already true: **the database describes images; it does not hold them.** That shape constrains every option below, and it is deliberate rather than provisional.

- A `media_assets` row is a digest, a format, real pixel dimensions, a byte length, and editable text (label, two alt strings). Migration `worker/migrations/store/0021_media_library.sql` makes the file facts unchangeable after the row exists (`media_assets_bytes_are_final`) and derives the object key from the digest in the database itself (`media_assets_object_key_is_derived`). A key is always `media/<sha256>.<ext>`.
- Because the key is the digest, nothing in any request can name a path, a filename, a bucket or a URL. There is no code path where a caller-supplied string reaches storage.
- Content-addressed keys are immutable by construction: two different files cannot share a key, and re-filing the same bytes is an idempotent no-op. Any backend selected later inherits that property instead of having to enforce it.
- `worker/src/media/contract.js` gives a backend exactly three members — `key`, `production`, `delivery(env, asset)` — and `worker/src/media/registry.js` looks it up by the exact value of `MEDIA_BACKEND`, with no default. `MEDIA_BACKEND` is absent from every checked-in Wrangler config and from `worker/.dev.vars`, so today every lookup resolves to `null` and `importAssets` refuses writes with a named reason. The only registered backend, `local-sample`, holds no bytes and contains no network, filesystem or SDK call at all.
- There is deliberately **no upload route**. `worker/src/media-api.js` serves status, list, search, detail, metadata edit, attach, detach, links, and dependency-guarded delete. Accepting bytes with nowhere verified to put them is how a library begins to lie about what it holds.
- The library's own ceilings already fit every candidate: `MEDIA_MAX_BYTES` is 26,214,400 (exactly 25 MiB), and `MEDIA_MAX_EDGE` / `MEDIA_MAX_PIXELS` cap what the header sniffer will accept.

So the question this document answers is narrow: **where do the bytes live, and who hands them to a visitor?**

## 2. The limits that decide it

All values from Cloudflare's published platform-limits pages as of 2026-12-26.

| Constraint | Number | Consequence for Zarbang |
| --- | --- | --- |
| D1 max string / BLOB / row size | 2,000,000 bytes (2 MB) | A 25 MiB ceiling cannot be stored. Even a 4 MB master cannot be stored. |
| D1 max SQL statement length | 100,000 bytes (100 KB) | A literal byte payload cannot even be sent, let alone stored. |
| D1 max database size | 10 GB (Workers Paid) / 500 MB (Free), not increasable | A few hundred artwork files exhaust the store that also holds orders, bids, sessions and audit rows. |
| D1 storage price | first 5 GB included, then $0.75 / GB-month | Storage in D1 costs ~40× the R2 rate per GB. |
| Static asset (Pages / Worker assets) file size | 25 MiB | Fits the ceiling, but see §3.2 — the fit is coincidental, not useful. |
| Static asset file count | 20,000 (Free) / 100,000 (Paid) per Worker version | Every image is a deploy artifact. |
| Worker inbound request body | 100 MB (Free, Pro) / 200 MB (Business) / up to 5 GB (Enterprise) — zone plan, not Workers plan | Any upload through the Worker is bounded by the DNS zone's plan. |
| Worker memory / CPU | 128 MB isolate; 10 ms CPU (Free), 5 min (Paid, default 30 s) | An upload handler cannot buffer 25 MiB and decode it comfortably. |
| Workers KV value size | 25 MiB | Fits the ceiling exactly. |
| Workers KV free allowance | 1 GB storage, 100,000 reads/day, 1,000 writes/day | Paid: $0.50 / GB-month, $5 / M writes, $0.50 / M reads. |
| Workers KV consistency | eventually consistent, up to 60 s; ~1 write/second per key | A just-uploaded or just-deleted image can read stale, or be served after deletion. |
| Cloudflare Images (hosted) | Free plan is transformations only; storage needs a Paid plan | $5 / 100,000 images stored / month, $1 / 100,000 delivered, $0.50 / 1,000 unique transformations beyond 5,000. |
| Cloudflare R2 | Standard $0.0185 / GB-month (from 2027-01-01; $0.015 until 2027-03-15 on existing pay-as-you-go) | Free: 10 GB-month storage, 1M Class A (writes) and 10M Class B (reads) operations per month. **Egress is free.** Class A $4.50 / M, Class B $0.36 / M, deletes free. |
| Cloudflare R2 limits | strong consistency; unlimited objects per bucket; key ≤ 1,024 bytes; 5 GiB single PUT / 5 TiB multipart; 100 custom domains per bucket | The digest-key is 64 + ~11 bytes — orders of magnitude inside every limit. |

R2's key length limit deserves the arithmetic: `media/` + 64 hex characters + `.jpg` is 74 bytes against a 1,024-byte ceiling. The design chosen in 0021 fits the recommended backend with no compromise, which is the best possible sign about a schema.

## 3. The options

### 3.1 Option A — the status quo: describe images, serve none

**What it is.** Migration 0021 is not applied to any deployed database, `MEDIA_BACKEND` is unset, and the public site keeps the three generative SVG plates as its artwork image model. The library exists in code, is inert in production, and reports its own inertness honestly (`delivery.reason` is shown in the panel instead of a broken `<img>`).

- **Security:** nothing new. No bytes, no bucket, no credentials, no new origin in the CSP, no upload surface to attack. This is strictly the safest state, and it is the state production is in today.
- **Cost:** zero.
- **Backup:** nothing extra to back up; the metadata is inside the D1 export that already covers the store.
- **Scalability:** irrelevant — there is nothing to scale.
- **Verdict:** correct for now, and the only state that is compatible with every other rule in `AGENTS.md` without a new approval. It is not a launch state for a gallery-driven site, because an artwork page cannot show the artwork.

### 3.2 Option B — bytes in D1

**Rejected on arithmetic, not preference.** A 2 MB per-value ceiling against a 25 MiB per-file ceiling and 4 MB typical masters means the store cannot hold the file; the 100 KB statement limit means it cannot even be transported by SQL; a 500 MB free database already shared with orders, bids, sessions, audit rows, terms versions and translations means it cannot hold the collection; and the 50 MB query-result ceiling (enforced since 2026-11-04) plus D1's single-threaded per-database execution means serving a picture would queue behind, and be counted as, transactional work. Storing artwork bytes in D1 would put the auction and fulfilment surfaces at risk to buy a worse image host. **Not viable.**

### 3.3 Option C — static assets (the Pages bundle, or Worker assets)

Files committed to the repository and shipped with a deployment.

- **Security:** good — no credentials in a Worker, no new origin, immutable URLs, CDN-cached.
- **Cost:** free within 25 MiB/file and the file-count limits; egress through the CDN at no extra charge.
- **Backup:** excellent — the files are in Git, and the Git history *is* the backup.
- **Scalability:** this is where it fails for this use case. Every image added, renamed or replaced is a deploy: **an Owner upload from the admin panel would require the production Worker or Pages project to be republished**, which crosses the boundary in `AGENTS.md` (no publishing, no Pages change, no deployment without separate approval) on every single artwork. Asset lists are frozen per version; the file count limit is a hard ceiling; and Pages output in this project is governed by an explicit allowlist that a runtime-generated file cannot satisfy.
- **Verdict:** right answer for the site's own logos and fonts, which is what it is used for today. Structurally wrong for Owner-uploaded artwork. **Rejected for the media library.**

### 3.4 Option D — Workers KV

- **Security:** a Worker binding, no public bucket, no S3 credentials, keys are opaque strings. Acceptable.
- **Cost:** the worst per-GB of the candidates that work: $0.50 / GB-month is ~27× R2's Standard rate, and $5 / M writes is well above R2's $4.50 / M *plus* a free tier 1,000× smaller (1,000 writes/day). A 20 GB collection is ~$10/month versus ~$0.19 in R2.
- **Backup:** no versioning and no per-namespace snapshot. A bulk delete or a key collision is unrecoverable except by re-uploading, and the library's own immutability rules do not protect a bucket you can wipe by key pattern.
- **Scalability:** 25 MiB per value and unlimited keys, but eventual consistency up to 60 s is a functional mismatch for an Owner-facing editor: attach an image, reload the artwork, and the panel may not see it yet; delete a picture an artwork was using and it can still be served elsewhere for a minute.
- **Verdict:** technically capable, economically and operationally inferior on every axis the Owner asked about. **Not recommended.**

### 3.5 Option E — Cloudflare Images, hosted

- **Security:** Cloudflare-managed delivery domain, no bucket to expose, and the platform does the format negotiation.
- **Cost:** a real floor: storage is sold as $5 per 100,000 images per month, so a few hundred artwork files cost the same as a hundred thousand. At 5,000 images with modest traffic, expect roughly $5–6/month against R2's ~$0.20.
- **Backup:** weaker control — the copies live in a managed bucket you cannot mount, sync or mirror with your own tooling; you export by downloading originals through the API.
- **Scalability:** excellent at delivery, and its built-in transforms are the single genuinely attractive part.
- **Verdict:** a convenience product priced for volume. **Not the store.** It reappears below as an optional *transformation layer on top of* R2, which is exactly what Cloudflare's own guidance recommends for a custom pipeline.

### 3.6 Option F — R2 (recommended)

- **Security:** objects are private by default; nothing about creating a bucket makes it world-readable, and the recommended delivery path (§4) keeps the bucket behind the Worker. The digest-derived key means a compromised or replayed request can only ever name `media/<64 hex>.<ext>` — a shape the schema already enforces. Access is granted by a bucket **binding** on one Worker, not by a long-lived S3 secret in an environment file; the S3-compatible API stays unused unless a presigned-upload design is separately approved. R2 also offers bucket locks (write/delete protection that outranks lifecycle rules) and event notifications to a Queue.
- **Cost:** free at Zarbang's realistic scale, and near-free beyond it. 10 GB-month, 1M writes and 10M reads per month are included; egress is free, which is the whole reason to put images here rather than on a VPS.
- **Backup:** this is the one genuine caveat, stated plainly rather than glossed. R2 gives lifecycle rules and bucket locks, but **no automatic off-region copy** and no export-and-restore ritual comparable to `wrangler d1 export`. If the Owner selects R2, a copy policy must be part of the same decision, not an afterthought: enable object versioning if it is available in the chosen jurisdiction, and either replicate the `media/` prefix to a second bucket or schedule a download-and-archive job outside Cloudflare. Artwork masters are irreplaceable in a way that no row in D1 is.
- **Scalability:** unlimited objects per bucket, 5 GiB single PUT against a 25 MiB ceiling, strong consistency so the panel sees what it just wrote, 100 custom domains per bucket, and per-account bandwidth of 100 Gbps by default. There is no realistic growth path for this site that exhausts it.
- **One irreversible detail the Owner must decide before creation:** an R2 bucket's jurisdiction is fixed at creation and cannot be changed later. Jurisdictional buckets also lose some features (Data Access Logs are not available). Since the audience is Persian-speaking and the masters are the Owner's irreplaceable originals, *where the bytes physically rest* is a data-residency decision only the Owner can make — and choosing it wrongly means creating a second bucket and migrating.

### 3.7 Option G — off-platform (VPS / any S3-compatible store)

Cheapest at very large scale, maximum control, and no vendor ceiling. For this project it costs more than it saves: egress becomes a real line item (which is precisely what R2's free egress removes), a second credential has to be held and rotated, TLS and caching become the Owner's operational load, delivery leaves Cloudflare's edge and the existing `zarbang.ir` routing story, and any remote object store falls outside every authorization currently in `AGENTS.md`. **Not recommended at this scale.**

## 4. Recommended target architecture (for approval, not implemented)

Owner uploads only — no customer ever writes a byte.

1. **Master upload through the Worker.** A new `POST /api/admin/media/assets/upload` on the existing authenticated surface (it inherits `handleAdmin`'s session, Origin and CSRF checks). Stream the body, enforce `MEDIA_MAX_BYTES` while reading, run `sniffImageHeader` on the real header before anything is stored, and compute the SHA-256 as it streams. Format is decided by magic bytes, never by extension or `Content-Type`; an SVG, a document or a script wearing a picture's extension is refused by the sniffer that already exists and is already tested.
2. **Write the object first, then the row.** `PUT media/<digest>.<ext>` with `httpMetadata.contentType` set from the sniffed format, then the same `importAssets` path the CLI uses today. If the row insert fails, an orphan object costs nothing and is collectable; if the reverse order were used, a row could describe a file that does not exist — the exact lie the library is built to prevent.
3. **Serving through a Worker route, not a public bucket.** `GET /artwork/<digest>.<ext>`, restricted to the four accepted extensions, answered with `Cache-Control: public, max-age=31536000, immutable`, `X-Content-Type-Options: nosniff`, a `Content-Security-Policy: default-src 'none'` sandbox header, and `referrer-policy: no-referrer`. Immutable content-addressed names make the CDN cache free and correct. `img-src` in the shipped CSP must name that origin explicitly — a strict CSP cannot be relaxed implicitly, and that edit is part of this decision, not a detail after it.
4. **Deletion becomes a two-phase reconcile.** The 0021 triggers already refuse to drop an attached asset, so the row can only go when nothing references it. With bytes in a bucket, the object then needs removing, and a bucket delete and a D1 delete cannot share one transaction. The project already has a reconciler pattern — the email outbox and its `scheduled()` drainer — and a `media_object_sweeps` table plus the same drain would let "delete" stay atomic-looking from the panel without pretending cross-system atomicity exists. Until that exists, deleting an asset must leave the object in place, which is safe (unreferenced, unreachable-by-name cost of a few MB) but must be recorded as a known gap rather than discovered later.
5. **Renditions are a separate, later decision.** Workers has no image codec: `sharp` needs a container, and a WASM encoder would mean vendoring a binary into a repository whose approved stack is plain HTML/CSS/vanilla JS with no runtime npm dependencies. The three workable paths are (a) serve masters only, (b) resize in the browser with `<canvas>` before upload and file both sets of bytes as ordinary digest-keyed assets, or (c) put Cloudflare Images' transformations in front of R2 at $0.50 per 1,000 unique transformations beyond 5,000 free ones. (a) or (b) now, (c) only if gallery traffic actually justifies it.

**What changes in code if the Owner approves R2:** one new file `worker/src/media/r2.js` implementing the existing three-member contract, one line in `worker/src/media/registry.js`, an R2 bucket binding plus `MEDIA_BACKEND=r2` on the production Worker, and — nothing in `media-store.js`, `media-schema.js`, migration 0021, or the panel's read model. That separation is the reason this phase was worth doing before the bucket question was answered.

## 5. Side-by-side

| | Status quo | D1 | Static assets | KV | Images hosted | **R2** | VPS/S3 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Holds a 4 MB master | n/a | **no** | yes | yes | yes | yes | yes |
| Owner can upload without a deploy | n/a | yes | **no** | yes | yes | yes | yes |
| Storage at 20 GB | $0 | ~$11.25 | $0 | ~$10 | ~$5 | **~$0.19** | depends |
| Egress at 100 GB | n/a | yes | free | billed | billed | **free** | **billed** |
| Read-after-write for the panel | n/a | yes | yes | **≤60 s stale** | yes | **strong** | yes |
| Owner-side backup story | n/a | export | **Git** | weak | managed | **needs an explicit policy** | needs an explicit policy |
| New secret / credential | none | none | none | binding | subscription | **binding** | key + endpoint |
| Needs a `AGENTS.md` exception | no | no | no | yes | yes | **yes** | yes |

## 6. Three decisions the Owner must make

None of these is implied by the code being ready, and none is exercised by anything in this phase.

**① Which byte store, in which jurisdiction, under what cost ceiling.** Recommended: R2, Standard class, with a stated monthly ceiling and a stated backup/replication policy agreed *at the same time*, because jurisdiction cannot be changed after the bucket exists and the masters cannot be re-created. Declining this decision leaves Option A in force and the public artwork model unchanged.

**② The upload transport and its limits.** Recommended: Worker-mediated upload of a single file per request through the existing admin auth surface, `MEDIA_MAX_BYTES` enforced while streaming, magic-byte validation before storage, and the zone's plan-based inbound body ceiling treated as an outer bound the code never relies on. The alternative — presigned PUTs straight from the browser to the bucket — needs S3 credentials or a signing path and moves validation after the fact, so it must not be adopted casually.

**③ Renditions and master retention.** Recommended initially: store and serve masters, no new dependency, no new cost; decide about transforms only after the gallery is live and measurable. Alongside it, the Owner must say how long an unattached master survives in the bucket, since the library already tells them exactly which rows are unattached (`--list`, and the usage filter in the panel).

## 7. Explicitly out of scope for this document

No bucket, namespace or subscription is created; no Worker binding, secret or variable is set; no DNS record, route or custom domain is touched; no migration is applied to any deployed database; the Pages bundle, the `coming_soon` site mode, the registration/auction/payment/operational gates and the public constellation design are unchanged. Nothing in this file lifts or narrows any restriction in `AGENTS.md`.
