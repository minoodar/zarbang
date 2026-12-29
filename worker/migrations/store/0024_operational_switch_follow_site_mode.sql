PRAGMA foreign_keys = ON;

-- The Owner asked for one public-access key: Coming Soon, stored as 'site_mode'. Until this file, each of the six
-- capabilities below had to be opened by hand *in addition* to opening the site, so switching Coming Soon off left a
-- working product dark behind six more confirmations. That is not a safety property — the safety properties are the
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

UPDATE site_settings SET setting_value = 'follow'
 WHERE setting_key IN (
   'ops_customer_accounts',
   'ops_customer_registration',
   'ops_auction_participation',
   'ops_entry_intake',
   'ops_purchase_settlement',
   'ops_order_fulfillment'
 ) AND setting_value = 'false';

-- The same six keys on a database where they were never seeded, so the whole control set is visible in the table
-- rather than inferred from six missing rows.
--
-- ops_online_payment is deliberately NOT set to 'follow' and stays pinned 'false': there is no verified payment
-- gateway in this build (worker/src/gateways/zibal.js carries ZIBAL_DOCS_VERIFIED = false and only the local
-- simulator in worker/src/gateways/simulator.js is implemented), so opening the site must not imply that a customer
-- can pay. It becomes a follow row on the day the Owner verifies a real gateway and opens it from the operations
-- panel.
INSERT OR IGNORE INTO site_settings(setting_key, setting_value, updated_at) VALUES
  ('ops_customer_accounts', 'follow', 0),
  ('ops_customer_registration', 'follow', 0),
  ('ops_auction_participation', 'follow', 0),
  ('ops_entry_intake', 'follow', 0),
  ('ops_purchase_settlement', 'follow', 0),
  ('ops_order_fulfillment', 'follow', 0),
  ('ops_online_payment', 'false', 0);
