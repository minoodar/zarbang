PRAGMA foreign_keys = ON;

-- Phase P1: seven independently controllable operational capabilities.
--
-- One capability per row in the existing key/value settings table, so a switch is a data change the Owner makes in
-- the admin panel and nothing else. A deploy rewrites the [vars] block of the Worker and an environment variable can
-- only ever be the same value for every instance, which is why the switches cannot live there; these rows survive
-- both, and the audit trail names the change instead of a redeploy.
--
-- The seventh capability, public site visibility, deliberately has no new row here. It already exists as 'site_mode'
-- (managed since the Site Mode work, with its own endpoint, panel and tests). Adding a second key for the same fact
-- would create two writers of one setting that can disagree, so the operations panel reads and writes 'site_mode'
-- through the same validator and the same audit action as before.
--
-- The seeded value is 'false' for every switch, but the code does not depend on these rows existing: an absent row,
-- an unrecognised value or a failed read all mean off. The seed is here so the Owner can see the whole control set in
-- the database rather than infer six missing keys, and so enabling one is a visible act.
--
-- Nothing in this file enables a capability. Applying it to a database changes no behaviour: every switch starts off.
INSERT OR IGNORE INTO site_settings(setting_key, setting_value, updated_at) VALUES
  ('ops_customer_accounts', 'false', 0),
  ('ops_customer_registration', 'false', 0),
  ('ops_auction_participation', 'false', 0),
  ('ops_online_payment', 'false', 0),
  ('ops_purchase_settlement', 'false', 0),
  ('ops_order_fulfillment', 'false', 0);
