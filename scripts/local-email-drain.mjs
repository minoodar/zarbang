// LOCAL-ONLY customer email outbox drain. This is a developer CLI, NOT an HTTP route and NOT part of the
// Worker. It opens the local wrangler D1 SQLite file directly, runs the very same processCustomerEmailOutbox()
// the Worker would run, and prints each rendered message (recipient + the verification/reset link with its
// one-time token fragment) to the terminal so the local customer flow can be completed end to end.
//
// Safety:
//   * It refuses to run unless EMAIL_MODE=stub is configured, so it can never contact a real provider. The stub
//     delivery path in customer-email.js performs no network I/O by construction.
//   * It reads the encrypted payload only to decrypt it for LOCAL display; nothing is sent anywhere.
//   * It has no server, port, or endpoint — there is no way to trigger it remotely or unauthenticated.
//   * It is git-ignored tooling that only touches worker/.dev.vars and worker/.wrangler, never production.
//
// Usage:
//   node scripts/local-email-drain.mjs            # auto-locate the local D1 file, drain due messages
//   node scripts/local-email-drain.mjs --limit 10 # choose the per-run batch size (1..25)
//   node scripts/local-email-drain.mjs --db <path># point at a specific .sqlite file
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteD1 } from './lib/sqlite-d1.mjs';
import { EMAIL_OUTBOX_POLICY, processCustomerEmailOutbox } from '../worker/src/customer-email.js';

const BANNER = 'LOCAL ONLY — this tool never sends real email. Never enable it in a deployed environment.';
const args = process.argv.slice(2);
const argValue = (flag) => {
  const i = args.indexOf(flag);
  return i === -1 ? null : args[i + 1];
};
const dbOverride = argValue('--db');
const limit = Number(argValue('--limit') || 25);
if (!Number.isSafeInteger(limit) || limit < 1 || limit > EMAIL_OUTBOX_POLICY.batch) {
  console.error('--limit must be an integer between 1 and ' + EMAIL_OUTBOX_POLICY.batch + '.');
  process.exit(1);
}

function parseDevVars(path) {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!key || key.startsWith('#')) continue;
    out[key] = line.slice(eq + 1).trim();
  }
  return out;
}

const workerDir = resolve(fileURLToPath(new URL('../worker', import.meta.url)));
const vars = parseDevVars(resolve(workerDir, '.dev.vars'));

if (vars.EMAIL_MODE !== 'stub') {
  console.error('Refusing to drain: EMAIL_MODE must be "stub" in worker/.dev.vars (found: ' + JSON.stringify(vars.EMAIL_MODE) + ').');
  console.error('This tool only works against the local stub and cannot deliver real email.');
  process.exit(1);
}
if (!vars.EMAIL_KEYS_JSON || !vars.EMAIL_KEY_VERSION) {
  console.error('Refusing to drain: EMAIL_KEYS_JSON and EMAIL_KEY_VERSION must be set in worker/.dev.vars.');
  console.error('Run "node scripts/enable-local-customer.mjs" to provision the local email key ring.');
  process.exit(1);
}

function findLocalD1() {
  if (dbOverride) return dbOverride;
  const dir = resolve(workerDir, '.wrangler/state/v3/d1/miniflare-D1DatabaseObject');
  if (!existsSync(dir)) return null;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.sqlite')) continue;
    const full = resolve(dir, name);
    let probe;
    try {
      probe = new DatabaseSync(full, { readOnly: true });
      const hit = probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='customer_email_outbox' LIMIT 1").get();
      if (hit) return full;
    } catch (_) {
      /* another file may be locked or not a D1 database; keep scanning */
    } finally {
      try { probe?.close(); } catch (_) { /* ignore */ }
    }
  }
  return null;
}

const dbPath = findLocalD1();
if (!dbPath) {
  console.error('Could not locate a local D1 file containing customer_email_outbox under worker/.wrangler.');
  console.error('Start the Worker once with "npm run dev" so the local database exists, or pass --db <path>.');
  process.exit(1);
}

console.log(BANNER);
console.log('Local D1 database: ' + dbPath);

const db = new DatabaseSync(dbPath);
const sink = [];
const env = {
  DB: createSqliteD1(db),
  ENVIRONMENT: 'local',
  CUSTOMER_EMAIL_ENABLED: 'true',
  EMAIL_MODE: 'stub',
  EMAIL_KEYS_JSON: vars.EMAIL_KEYS_JSON,
  EMAIL_KEY_VERSION: vars.EMAIL_KEY_VERSION,
  PUBLIC_ORIGIN: vars.PUBLIC_ORIGIN || 'http://localhost:8787',
  CUSTOMER_EMAIL_ORIGIN: vars.CUSTOMER_EMAIL_ORIGIN,
  CUSTOMER_EMAIL_TEST_SINK: sink
};

let summary;
try {
  summary = await processCustomerEmailOutbox(env, { limit });
} catch (error) {
  console.error('Drain failed: ' + (error && error.message ? error.message : String(error)));
  db.close();
  process.exit(1);
}

if (sink.length === 0) {
  console.log('No due messages were delivered. (They may be pending a later retry, already consumed, superseded, or their token may have expired.)');
} else {
  console.log('Delivered ' + sink.length + ' local message(s):');
  for (const item of sink) {
    console.log('\n--- ' + item.template + ' ---');
    console.log('to:    ' + item.message.to);
    console.log('subj:  ' + item.message.subject);
    console.log('link:  ' + (item.message.link || '(none)'));
  }
}
console.log('\nOutbox summary: delivered=' + summary.delivered + ' retried=' + summary.retried + ' failed=' + summary.failed);
db.close();
