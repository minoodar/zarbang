import { OPS_SWITCHES } from '../../worker/src/ops-switches.js';

// Shared harness helper for the Phase P1 operational switches. Tests that exercise a capability surface have to state
// that the Owner switched it on, exactly the way they have to state that the environment ceiling holds 'true'; this
// writes the stored row directly, because a test that reached the admin endpoint to enable a switch could not then use
// the same fixture to prove the switch controls anything.
//
// Deliberately not part of worker/src: production code never calls it, and keeping it under scripts/ means `node
// --test` never mistakes it for a test file.

export function setOps(db, name, value) {
  const key = OPS_SWITCHES[name];
  if (!key) throw new Error(`Unknown operational capability in test: ${name}`);
  const stored = value === 'follow' ? 'follow' : (value ? 'true' : 'false');
  db.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
    .run(key, stored, 1700000000000);
}

export function openOps(db, ...names) {
  for (const name of names) setOps(db, name, true);
}

export function closeOps(db, ...names) {
  for (const name of names) setOps(db, name, false);
}

// The single-key model: the capability has no opinion of its own and answers from the site mode.
export function followOps(db, ...names) {
  for (const name of names) setOps(db, name, 'follow');
}

// Writes a stored value verbatim, for the cases the reader has to survive: a row holding something this build does not
// recognise, which must read as closed and be reported as drift rather than applied or thrown over.
export function setOpsRaw(db, key, value) {
  db.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
    .run(key, value, 1700000000000);
}
