// The operational switch layer (Phase P1). Seven capabilities, one row each in `site_settings`, so the Owner controls
// what the live site actually does without a redeploy and without an environment variable.
//
// This module deliberately owns only the storage and the fail-closed reading of those rows. It is not the customer
// feature gate: worker/src/customer-flags.js stays the ceiling built from environment variables and secrets, and a
// capability is live only when its ceiling and its switch both say yes. Two independent layers mean a switch cannot
// be flipped into an environment that has no email transport or no signing key, and an environment change cannot
// silently reopen a capability the Owner closed.
//
// Every read fails closed. An absent row, a NULL, a blank, 'TRUE', '1', 'yes' or a database that could not be queried
// all resolve to off, because the only safe default for a capability that might move money or hold personal data is
// closed. Where a stored value is unrecognised the reader reports it rather than throwing, so the panel can show the
// Owner that the row drifted instead of serving a 500 in the middle of a request.
import { HttpError } from './validation.js';

// API name -> `site_settings.setting_key`. The names are the public shape of /api/admin/ops and the panel; the keys are
// what lives in the database. Public site visibility is absent on purpose: it is already the managed 'site_mode'
// setting and must keep exactly one writer of each kind.
export const OPS_SWITCHES = Object.freeze({
  customer_accounts: 'ops_customer_accounts',
  customer_registration: 'ops_customer_registration',
  auction_participation: 'ops_auction_participation',
  entry_intake: 'ops_entry_intake',
  online_payment: 'ops_online_payment',
  purchase_settlement: 'ops_purchase_settlement',
  order_fulfillment: 'ops_order_fulfillment'
});

export const OPS_NAMES = Object.freeze(Object.keys(OPS_SWITCHES));

// What the operations panel and /api/admin/ops accept as capability names: the seven switches plus the public site,
// which arrives here as 'public_site' and is written to 'site_mode'. Keeping one vocabulary means the Owner sees eight
// controls in one place while only this module's seven keys are new storage.
export const OPS_PANEL_NAMES = Object.freeze(['public_site', ...OPS_NAMES]);

const ON = 'true';
const OFF = 'false';

function settingKey(name) {
  if (name === 'public_site') throw new HttpError(400, 'Public site visibility is stored as the site mode setting');
  const key = OPS_SWITCHES[name];
  if (!key) throw new HttpError(400, 'Unknown operational capability');
  return key;
}

// One confirmed request changes one or more switches. `changes` must be a non-empty object whose keys are known
// capabilities and whose values are real booleans; anything else is refused before a row is touched, so a malformed
// payload can neither half-apply a set of switches nor write a value the reader would have to guess about. The
// confirm flag is required exactly as site mode requires it: these are switches that hide a shop or stop money.
export function validateOpsRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Operational settings must be an object');
  if (Object.keys(input).some((key) => key !== 'changes' && key !== 'confirm')) throw new HttpError(400, 'Operational settings contain unsupported fields');
  const changes = input.changes;
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new HttpError(400, 'Operational changes must be an object');
  const keys = Object.keys(changes);
  if (keys.length === 0) throw new HttpError(400, 'At least one operational capability must be named');
  if (keys.length > OPS_PANEL_NAMES.length) throw new HttpError(400, 'Too many operational capabilities named');
  for (const name of keys) {
    if (!OPS_PANEL_NAMES.includes(name)) throw new HttpError(400, 'Unknown operational capability');
    if (typeof changes[name] !== 'boolean') throw new HttpError(400, 'Operational switch value must be a boolean');
  }
  if (input.confirm !== true) throw new HttpError(400, 'Changing operational switches must be confirmed');
  return { changes, confirm: true };
}

// The single place 'on' is defined. Exact string, nothing else.
function resolve(raw) {
  if (raw === undefined || raw === null) return { on: false, stored: false, unrecognized: false };
  if (raw === ON) return { on: true, stored: true, unrecognized: false };
  if (raw === OFF) return { on: false, stored: true, unrecognized: false };
  return { on: false, stored: true, unrecognized: true };
}

// All seven switches in one query. Never throws: a database that cannot be read leaves every capability closed, which is
// the same outcome as the migration never having been applied.
export async function readOpsSwitches(env) {
  const placeholders = OPS_NAMES.map(() => '?').join(', ');
  let rows;
  try {
    rows = await env.DB.prepare('SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN (' + placeholders + ')')
      .bind(...OPS_NAMES.map((name) => OPS_SWITCHES[name])).all();
  } catch (_) {
    const failed = {};
    for (const name of OPS_NAMES) failed[name] = { on: false, stored: false, unrecognized: false };
    return { switches: failed, readFailed: true };
  }
  const byKey = new Map((rows && rows.results || []).map((row) => [row.setting_key, row.setting_value]));
  const switches = {};
  for (const name of OPS_NAMES) switches[name] = resolve(byKey.get(OPS_SWITCHES[name]));
  return { switches, readFailed: false };
}

export async function opsEnabled(env, name) {
  return (await opsState(env, name)).on;
}

// The full record for one capability: resolved state, whether a row exists, whether the stored value was understood,
// and when it was last written. A failed read reports off with readFailed rather than throwing, so a caller that only
// wants the answer still gets a safe one.
export async function opsState(env, name) {
  const key = settingKey(name);
  let row;
  try {
    row = await env.DB.prepare('SELECT setting_value, updated_at FROM site_settings WHERE setting_key = ?').bind(key).first();
  } catch (_) {
    return { on: false, stored: false, unrecognized: false, updatedAt: null, readFailed: true };
  }
  const state = resolve(row ? row.setting_value : undefined);
  return {
    ...state,
    updatedAt: row && Number.isSafeInteger(row.updated_at) ? row.updated_at : null,
    readFailed: false
  };
}

// Enforcement lives in the API, not in the panel: a closed capability answers exactly as it does when its environment
// ceiling is closed, so a visitor cannot tell the two apart and no weaker route remains reachable.
export async function requireOpsEnabled(env, name) {
  const state = await opsState(env, name);
  if (!state.on) throw new HttpError(404, 'Not found');
}

// Returns the value the row held before this write so the caller can audit the transition. An unrecognised stored
// value is reported as its resolved state (off) rather than echoed back.
export async function writeOpsSwitch(env, name, on, updatedAt = Date.now()) {
  const key = settingKey(name);
  if (typeof on !== 'boolean') throw new HttpError(400, 'Operational switch value must be a boolean');
  const before = await opsState(env, name);
  await env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
    .bind(key, on ? ON : OFF, updatedAt).run();
  return { on, previousOn: before.on, changed: before.on !== on };
}

export function opsSettingKey(name) {
  return settingKey(name);
}
