PRAGMA foreign_keys = ON;

-- Owner-approved customer data policy, Stage A (local-only). Registration stays email + password + email
-- verification, and gains exactly two things the policy requires or permits:
--
--   1. terms_accepted_at / terms_version record that the customer accepted the Terms of Service and which
--      version they saw. Both are written by the registration path in one INSERT, so no account can exist
--      without consent, and the version makes a later change of terms visible instead of silently retroactive.
--   2. display_name is the OPTIONAL public-facing handle the policy allows. It is nullable and no code path
--      treats its absence as a problem.
--
-- Nothing here adds a legal name, phone number, address, national identifier, date of birth or payment
-- credential to the customer record; those stay excluded from Stage A by policy. Delivery details belong to a
-- later stage and only after an owner-approved winner decision.
ALTER TABLE customers ADD COLUMN display_name TEXT;
ALTER TABLE customers ADD COLUMN terms_accepted_at INTEGER;
ALTER TABLE customers ADD COLUMN terms_version TEXT;

-- Mirrors the 0009 verified-email guard: the transition that matters is protected at the database, and only
-- UPDATE is guarded so any pre-existing row is left exactly as it is rather than silently rewritten. A customer
-- may not be flipped to 'active' without recorded consent.
CREATE TRIGGER IF NOT EXISTS customers_active_requires_terms_acceptance_update
BEFORE UPDATE OF status ON customers
FOR EACH ROW
WHEN NEW.status = 'active'
  AND NEW.terms_accepted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'an active customer must have accepted the terms of service');
END;
