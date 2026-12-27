PRAGMA foreign_keys = ON;

-- One more row in the Owner's control set: the entry intake switch, added because the public entry form had no
-- operational control at all. The form writes a real record carrying a name, a phone number and a postal address, and
-- until now the only thing that stopped it was the ENTRY_API_ENABLED Worker variable. A variable needs a redeploy to
-- move and is identical on every instance, so closing intake meant cutting a release; that is the wrong tool for a
-- decision the Owner may want to make in the middle of an evening. Migration 0016 made the same argument for the six
-- capabilities it seeded and left this one out because the intake surface was not yet written.
--
-- This row adds a control, it removes none. The variable stays the ceiling: a capability is live only when the ceiling
-- and the switch both say yes, so an environment with ENTRY_API_ENABLED unset takes no entries however this row reads.
--
-- The value seeded is 'false' and nothing else. The code does not depend on the row existing — an absent key, an
-- unrecognised value or a failed read all mean closed — but the seed is here so the whole control set is visible in the
-- database and so turning intake on is a deliberate, auditable act rather than the absence of a row.
--
-- Applying this file to a database changes no behaviour. Every switch it touches starts closed.

INSERT OR IGNORE INTO site_settings(setting_key, setting_value, updated_at) VALUES
  ('ops_entry_intake', 'false', 0);
