# Zarbang visitor statistics

The public visitor widget sends a same-origin, CSRF-protected heartbeat to `POST /api/public/visitor-stats`. It receives only two aggregate values: the approximate active visitor count and the total unique anonymous browser identifiers.

Each browser receives a signed, random, HttpOnly, Secure, SameSite=Strict cookie with a one-year lifetime. The Worker verifies its HMAC-SHA-256 signature and expiry before accepting it, then stores only a separate HMAC-SHA-256 identity hash using Zarbang's existing `HASH_KEY`. Missing, malformed, forged, or expired cookies are treated as new identifiers. The Worker does not store raw IP addresses, user-agent strings, page paths, referrers, or page-hit records. Clearing or expiring a cookie can cause the same person to be counted again, so the total is an approximate browser count, not a people count.

The page sends an initial heartbeat and then one every 90 seconds. The Worker accepts at most one database update per visitor in each 90-second interval. A visitor is considered active until five minutes after the last accepted heartbeat. Obvious automated user agents and Cloudflare-verified bots are excluded; user-agent filtering is heuristic and can be evaded.

New visitor rows are limited to 500 per trusted edge IP in each fixed UTC hour. The Worker uses Cloudflare's `CF-Connecting-IP` only as input to an HMAC-SHA-256 key and stores that hash, not the address, in the dedicated `public_visitor_rate_limits` table. Outside Cloudflare, requests without that header share one limiter bucket. This high per-hour threshold is intended to avoid burdening ordinary households and shared networks, but a very large shared network can still reach it. Anonymous visitors have no guaranteed identity: clearing cookies is allowed within the source-IP quota, and attackers with many source IPs can distribute requests. A signed cookie prevents inventing identifiers, but a cookie can still be copied and replayed; that can preserve one identifier or make it appear active. The limiter controls one-source growth; it is not a complete bot or distributed-denial-of-service defense. The fixed-hour window can also permit a burst across an hour boundary.

Visitor hashes are retained for a rolling 365-day reporting window. Older identities are excluded from `totalUniqueVisitors` as soon as they cross the cutoff and are physically pruned when a new visitor row is recorded. Thus the number means distinct browser identifiers first seen in the trailing 365 days, not an all-time count or a count of people. Rate-limit hashes expire after two hours and are pruned when a new visitor row is recorded; an idle system may retain expired rows until the next new visitor arrives.

Migration `worker/migrations/visitor/0005_public_visitor_stats.sql` creates the independent visitor and rate-limit tables and the indexes needed for active counts, retention cleanup, and rate-record expiry. Store migrations (0001-0004 and 0006) live in `worker/migrations/store/` and are applied only to the store `DB` binding. The visitor migration is applied only to the separate local `VISITOR_DB` database:

```text
npx wrangler d1 migrations apply zarbang-visitor-local --local --config worker/wrangler.toml
```

The Worker reads and writes these tables only through `env.VISITOR_DB`; it does not use them from the store database. No production D1 database was created or changed. Creating a production visitor database and applying this migration there require separate owner approval.

The current Cloudflare routing is unresolved. The static website needs `/api/public/csrf` and `/api/public/visitor-stats` to reach this Worker for the widget to show live counts. No routes, DNS, Worker settings, or deployment configuration were changed as part of this feature.
