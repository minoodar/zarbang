// The operational switch layer (Phase P1, single-key model 2026-12-29). Seven capabilities, one row each in
// `site_settings`, so the Owner controls what the live site actually does without a redeploy and without an
// environment variable.
//
// This module deliberately owns only the storage and the reading of those rows. It is not the customer feature gate:
// worker/src/customer-flags.js stays the ceiling built from environment variables and secrets, and a capability is
// live only when its ceiling and this layer both say yes. Two independent layers mean a switch cannot be flipped
// into an environment that has no email transport or no signing key.
//
// Single-key model: the Owner's one public-access switch is Coming Soon, stored as `site_mode`. A capability row that
// is absent, or holds the sentinel 'follow', derives from that switch: open when the site is open, closed when it is
// coming soon. A row holding 'true' or 'false' is an explicit pin, which is what the panel writes when the Owner
// deliberately overrides one capability, and 'false' remains an emergency close that works while the site is open.
// Deriving from `site_mode` rather than requiring seven separate confirmations means turning Coming Soon off opens the
// product as designed; pinning a row still closes exactly one door, and every answer keeps failing closed.
//
// Every read fails closed. A site that cannot be read is treated as coming soon, so an unreadable settings table or a
// value the build does not recognise, including a differently cased one, leaves every capability closed rather than
// throwing in the middle of a request, and the panel is told the row drifted.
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

// The stored value that means "no independent opinion: do whatever Coming Soon says". Migration
// worker/migrations/store/0024_operational_switch_follow_site_mode.sql moves all seven seeded rows onto it, online
// payment included, on the Owner's directive of 2026-12-30 that the site key is the only public limiter. That is safe
// for payment because the switch is not a route: the two it gates sit behind requireLocalSimulator(), which needs
// LOCAL_PAYMENT_SIMULATOR='true' and a plain-http localhost Origin, and no Worker route reaches the real gateway while
// ZIBAL_DOCS_VERIFIED is false. An absent row reads the same way so a database that never saw the seed migrations
// behaves identically.
export const OPS_FOLLOW = 'follow';

// The only public value this layer accepts besides a boolean pin.
export const OPS_VALUES = Object.freeze([ON, OFF, OPS_FOLLOW]);

// `site_mode` belongs to the site-mode module: this reads it, never writes it, so one key keeps one writer. The exact
// string 'full_site' is the only open answer, matching how readSiteMode fails a missing or unrecognised row closed.
// The result is memoised per request object because a single request consults several capabilities.
const SITE_MODE_KEY = 'site_mode';
const SITE_MODE_OPEN = 'full_site';
const siteModeMemo = new WeakMap();

export async function siteModeIsOpen(env) {
  if (!env || typeof env.DB?.prepare !== 'function') return false;
  if (siteModeMemo.has(env)) return siteModeMemo.get(env);
  let open = false;
  try {
    const row = await env.DB.prepare('SELECT setting_value FROM site_settings WHERE setting_key = ?').bind(SITE_MODE_KEY).first();
    open = Boolean(row) && row.setting_value === SITE_MODE_OPEN;
  } catch (_) {
    open = false;
  }
  siteModeMemo.set(env, open);
  return open;
}

function settingKey(name) {
  if (name === 'public_site') throw new HttpError(400, 'Public site visibility is stored as the site mode setting');
  const key = OPS_SWITCHES[name];
  if (!key) throw new HttpError(400, 'Unknown operational capability');
  return key;
}

// One confirmed request changes one or more switches. `changes` must be a non-empty object whose keys are known
// capabilities and whose values are real booleans or the string 'follow'; anything else is refused before a row is
// touched, so a malformed payload can neither half-apply a set of switches nor write a value the reader would have to
// guess about. The confirm flag is required exactly as site mode requires it: these are switches that hide a shop or
// stop money.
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
    if (!isOpsValue(changes[name])) throw new HttpError(400, 'Operational switch value must be a boolean or "follow"');
  }
  if (input.confirm !== true) throw new HttpError(400, 'Changing operational switches must be confirmed');
  return { changes, confirm: true };
}

function isOpsValue(value) {
  return typeof value === 'boolean' || value === OPS_FOLLOW;
}

// Normalises an accepted panel value to what the row stores, and says which kind of control it is.
function toStored(value) {
  if (value === OPS_FOLLOW) return OPS_FOLLOW;
  if (typeof value === 'boolean') return value ? ON : OFF;
  return null;
}

// The single place an answer is defined. 'follow' and an absent row both derive from the site mode; a boolean row is
// the Owner's explicit pin and overrides it in both directions, which is what keeps a per-capability emergency close
// available without making the Owner flip seven switches to open the site.
function resolve(raw, siteOpen) {
  if (raw === undefined || raw === null) return { on: siteOpen, stored: false, unrecognized: false, source: 'follow' };
  if (raw === ON) return { on: true, stored: true, unrecognized: false, source: 'pinned' };
  if (raw === OFF) return { on: false, stored: true, unrecognized: false, source: 'pinned' };
  if (raw === OPS_FOLLOW) return { on: siteOpen, stored: true, unrecognized: false, source: 'follow' };
  return { on: false, stored: true, unrecognized: true, source: 'unrecognized' };
}

// All seven switches and the site mode in one query. Never throws: a database that cannot be read leaves the site
// closed, which is the same outcome as the mode never having been set, so every capability stays closed with it.
export async function readOpsSwitches(env) {
  const keys = OPS_NAMES.map((name) => OPS_SWITCHES[name]);
  const placeholders = [...keys, SITE_MODE_KEY].map(() => '?').join(', ');
  let rows;
  try {
    rows = await env.DB.prepare('SELECT setting_key, setting_value, updated_at FROM site_settings WHERE setting_key IN (' + placeholders + ')')
      .bind(...keys, SITE_MODE_KEY).all();
  } catch (_) {
    const failed = {};
    for (const name of OPS_NAMES) failed[name] = { on: false, stored: false, unrecognized: false, source: 'follow', updatedAt: null };
    return { switches: failed, readFailed: true, siteModeOpen: false };
  }
  const found = new Map((rows && rows.results || []).map((row) => [row.setting_key, row]));
  const siteOpen = found.get(SITE_MODE_KEY)?.setting_value === SITE_MODE_OPEN;
  const switches = {};
  for (const name of OPS_NAMES) {
    const row = found.get(OPS_SWITCHES[name]);
    const state = resolve(row ? row.setting_value : undefined, siteOpen);
    state.updatedAt = row && Number.isSafeInteger(row.updated_at) ? row.updated_at : null;
    switches[name] = state;
  }
  return { switches, readFailed: false, siteModeOpen: siteOpen };
}

export async function opsEnabled(env, name) {
  return (await opsState(env, name)).on;
}

// The full record for one capability: resolved state, whether a row exists, whether the stored value was understood,
// how it was decided, and when it was last written. A failed read reports off with readFailed rather than throwing, so
// a caller that only wants the answer still gets a safe one.
export async function opsState(env, name) {
  const key = settingKey(name);
  let row;
  try {
    row = await env.DB.prepare('SELECT setting_value, updated_at FROM site_settings WHERE setting_key = ?').bind(key).first();
  } catch (_) {
    return { on: false, stored: false, unrecognized: false, source: 'follow', updatedAt: null, readFailed: true };
  }
  const state = resolve(row ? row.setting_value : undefined, await siteModeIsOpen(env));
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
// value is reported as its resolved state (off) rather than echoed back. `value` is a boolean pin or 'follow'.
export async function writeOpsSwitch(env, name, value, updatedAt = Date.now()) {
  const key = settingKey(name);
  const stored = toStored(value);
  if (stored === null) throw new HttpError(400, 'Operational switch value must be a boolean or "follow"');
  const before = await opsState(env, name);
  await env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
    .bind(key, stored, updatedAt).run();
  clearSiteModeCache(env);
  return {
    value: stored,
    on: resolve(stored, await siteModeIsOpen(env)).on,
    previousOn: before.on,
    changed: before.on !== resolve(stored, await siteModeIsOpen(env)).on
  };
}

// A request that changes the site mode must not answer from a memo taken before the change.
export function clearSiteModeCache(env) {
  if (env) siteModeMemo.delete(env);
}

export function opsSettingKey(name) {
  return settingKey(name);
}
