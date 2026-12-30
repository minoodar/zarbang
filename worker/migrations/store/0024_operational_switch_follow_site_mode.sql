PRAGMA foreign_keys = ON;

-- The Owner asked for one public-access key: Coming Soon, stored as 'site_mode'. Until this file, each of the seven
-- capabilities below had to be opened by hand *in addition* to opening the site, so switching Coming Soon off left a
-- working product dark behind seven more confirmations. That is not a safety property — the safety properties are the
-- environment ceilings in worker/src/customer-flags.js, the admin authentication, the money validation and the
-- rate limits, and none of them is touched here.
--
-- From now on a row holding 'follow' means "no independent opinion: do whatever Coming Soon says". An absent row reads
-- the same way, so a database that never saw 0016 or 0023 behaves identically. A row holding 'true' or 'false' is an
-- explicit pin, which is what the panel writes when the Owner overrides one capability, and 'false' stays available as
-- the emergency close that shuts a single door while the rest of the site is open.
--
-- Only rows still carrying the seeded 'false' are converted. A switch the Owner had deliberately opened ('true') keeps
-- its value, and updated_at is left alone so the panel does not report a migration as a change the Owner made.
--
-- Applying this file changes no behaviour today. While the site is in coming_soon mode every derived capability is
-- closed, exactly as it was; the difference is what happens when the Owner turns Coming Soon off.
--
-- ops_online_payment follows too, on the Owner's directive of 2026-12-30: the site key is the only public limiter, so
-- no capability may require a second manual confirmation. Opening this stored switch does not make a payment possible.
-- Three independent things still stand between an open site and a customer paying, and none of them is a row here:
--
--   1. The only routes gated by online_payment are the two local-simulator routes, and requireLocalSimulator() in
--      worker/src/index.js refuses them unless LOCAL_PAYMENT_SIMULATOR is the exact string 'true' *and* the request
--      Origin is plain http:// from localhost, 127.0.0.1 or [::1]. That variable is declared nowhere in
--      worker/wrangler.production.toml — it exists only in the gitignored worker/.dev.vars — so in production both
--      routes answer 404 with the switch open.
--   2. No Worker payment route dispatches to the real gateway adapter. worker/src/gateways/zibal.js carries
--      ZIBAL_DOCS_VERIFIED = false, and PUT /api/admin/gateways/:key refuses an enable with 409 while it is false.
--   3. The environment ceiling layer is read first and is never outrun by a stored value.
--
-- So 'follow' here means "payment is no more open than the site is, and no less", not "payment is ready". The Owner can
-- still pin this single row to 'false' from the operations panel at any time without touching the site mode.

UPDATE site_settings SET setting_value = 'follow'
 WHERE setting_key IN (
   'ops_customer_accounts',
   'ops_customer_registration',
   'ops_auction_participation',
   'ops_entry_intake',
   'ops_purchase_settlement',
   'ops_order_fulfillment',
   'ops_online_payment'
 ) AND setting_value = 'false';

-- The same seven keys on a database where they were never seeded, so the whole control set is visible in the table
-- rather than inferred from seven missing rows.

INSERT OR IGNORE INTO site_settings(setting_key, setting_value, updated_at) VALUES
  ('ops_customer_accounts', 'follow', 0),
  ('ops_customer_registration', 'follow', 0),
  ('ops_auction_participation', 'follow', 0),
  ('ops_entry_intake', 'follow', 0),
  ('ops_purchase_settlement', 'follow', 0),
  ('ops_order_fulfillment', 'follow', 0),
  ('ops_online_payment', 'follow', 0);
