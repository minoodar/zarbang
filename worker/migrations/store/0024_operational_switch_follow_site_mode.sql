-- Zarbang migration 0024 — the seven operational switches follow the site mode. FINAL form, Owner ruling of 2026-12-30.
--
-- The Owner ruled on clause item 8 the same day: this file carries no `PRAGMA` statement, and it must not create rows.
-- The `INSERT OR IGNORE` backfill of the earlier draft is therefore gone, and in its place the guard below refuses to let
-- the UPDATE run when any of the seven keys is missing or duplicated. A missing row is an unexpected state on this
-- database and papering over it with a new row would be exactly the silent write the authorization forbids.
--
-- What changes: the seven named rows move from the seeded 'false' to 'follow'. Nothing else. No row is inserted, no row
-- is deleted, no other setting is touched, and no schema object is created or dropped.
--
-- 'follow' means "no independent opinion: do whatever Coming Soon says", and it is read by worker/src/ops-switches.js.
-- Because this site is in 'coming_soon', applying this file changes no public behaviour today: all seven capabilities
-- stay closed until the Owner turns Coming Soon off, which this migration neither performs nor authorises.
--
-- site_mode is not written here. The row keeps its value and its updated_at, so the panel does not report a migration as
-- an Owner change, and the single public limiter stays the single public limiter.
--
-- ops_online_payment follows too, on the Owner directive of 2026-12-30 that the site key is the only public limiter.
-- That opens a stored switch, not a route: requireLocalSimulator() in worker/src/index.js still needs
-- LOCAL_PAYMENT_SIMULATOR='true' *and* a plain-http localhost Origin, that variable is declared nowhere in
-- worker/wrangler.production.toml, and no route reaches the real adapter while ZIBAL_DOCS_VERIFIED=false in
-- worker/src/gateways/zibal.js. Payment readiness stays a separate Owner decision.
--
-- The guard uses abs(-9223372036854775808) because SQLite 3.54 raises "integer overflow" only when that branch is
-- evaluated, which is the only way to abort conditionally from plain SQL without a trigger or any DDL. Measured in
-- .release/version-2026-12-29/offline/probe-sql-guard.mjs: RAISE() is refused outside a trigger-program, 1/0 and
-- zeroblob(-1) do not error, and an unknown table or function errors unconditionally.

SELECT CASE
         WHEN (SELECT COUNT(*) FROM site_settings
                WHERE setting_key IN (
                  'ops_customer_accounts',
                  'ops_customer_registration',
                  'ops_auction_participation',
                  'ops_entry_intake',
                  'ops_purchase_settlement',
                  'ops_order_fulfillment',
                  'ops_online_payment'
                )) = 7
              AND (SELECT COUNT(DISTINCT setting_key) FROM site_settings
                    WHERE setting_key IN (
                      'ops_customer_accounts',
                      'ops_customer_registration',
                      'ops_auction_participation',
                      'ops_entry_intake',
                      'ops_purchase_settlement',
                      'ops_order_fulfillment',
                      'ops_online_payment'
                    )) = 7
         THEN 'zarbang 0024 guard passed: seven operational switch rows present'
         ELSE abs(-9223372036854775808)
       END AS ZARBANG_0024_GUARD_FAIL_MISSING_OR_DUPLICATE_OPERATIONAL_SWITCH_ROW;

-- Why the UPDATE repeats the guard instead of trusting the statement above it: measured in
-- .release/version-2026-12-29/rehearse-0024-r4-final.mjs, a file whose first statement errors can still reach its second
-- statement if the runner reports the error and continues. The subquery below is constant for the whole statement, so if
-- the seven rows are not all present the WHERE clause matches nothing and the UPDATE writes zero rows. The migration is
-- inert without the guard, and the guard is what turns that into a visible failure.

UPDATE site_settings SET setting_value = 'follow'
 WHERE setting_key IN (
   'ops_customer_accounts',
   'ops_customer_registration',
   'ops_auction_participation',
   'ops_entry_intake',
   'ops_purchase_settlement',
   'ops_order_fulfillment',
   'ops_online_payment'
 ) AND setting_value = 'false'
   AND (SELECT COUNT(*) FROM site_settings
         WHERE setting_key IN (
           'ops_customer_accounts',
           'ops_customer_registration',
           'ops_auction_participation',
           'ops_entry_intake',
           'ops_purchase_settlement',
           'ops_order_fulfillment',
           'ops_online_payment'
         )) = 7;
