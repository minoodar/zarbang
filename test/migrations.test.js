import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { matchesGlob } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const configUrl = new URL('../worker/wrangler.toml', import.meta.url);
const migrationsUrl = new URL('../worker/migrations/', import.meta.url);
const storeUrl = new URL('store/', migrationsUrl);
const visitorUrl = new URL('visitor/', migrationsUrl);

const storeTables = [
  'admins', 'recovery_codes', 'sessions', 'login_limits', 'login_challenges',
  'totp_pending', 'public_entry_rate_limits', 'products', 'site_pages', 'site_settings',
  'gateways', 'entries', 'idempotency_keys', 'audit_log', 'gateway_payments',
  'test_payment_orders', 'setup_token_consumptions', 'admin_operation_limits'
];
const visitorTables = ['public_visitors', 'public_visitor_rate_limits'];

async function migrationNames(directoryUrl) {
  return (await readdir(directoryUrl)).filter((name) => name.endsWith('.sql')).sort();
}

async function applyMigrations(db, directoryUrl, names) {
  for (const name of names) db.exec(await readFile(new URL(name, directoryUrl), 'utf8'));
}

function tableNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name));
}

function columnNames(db, table) {
  return new Set(db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all().map((row) => row.name));
}

function indexNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_autoindex_%' ORDER BY name").all().map((row) => row.name));
}

function storeSchema(db) {
  return db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master
    WHERE name NOT LIKE 'public_visitor%' AND name NOT LIKE 'idx_public_visitor%'
      AND tbl_name NOT LIKE 'public_visitor%'
    ORDER BY type, name`).all().map((row) => ({ ...row }));
}

function d1Blocks(config) {
  return [...config.matchAll(/\[\[d1_databases\]\]([\s\S]*?)(?=\n\[\[|\n\[vars\]|$)/g)].map((match) => match[1]);
}

function field(block, name) {
  const match = block.match(new RegExp('^\\s*' + name + '\\s*=\\s*"([^"]*)"', 'm'));
  return match ? match[1] : null;
}

test('fresh store migrations apply and create the expected schema', async () => {
  const names = await migrationNames(storeUrl);
  assert.deepEqual(names, [
    '0001_initial.sql',
    '0002_local_payment_simulator.sql',
    '0003_payment_workflow.sql',
    '0004_setup_token_consumption.sql',
    '0006_admin_security.sql'
  ]);
  const db = new DatabaseSync(':memory:');
  try {
    await applyMigrations(db, storeUrl, names);
    const tables = tableNames(db);
    for (const table of storeTables) assert.ok(tables.has(table), `store migration must create ${table}`);
    for (const table of visitorTables) assert.equal(tables.has(table), false, `store migrations must not create ${table}`);

    const adminColumns = columnNames(db, 'admins');
    assert.ok(adminColumns.has('totp_last_used_step'), '0006 must add admins.totp_last_used_step');
    assert.deepEqual(
      [...columnNames(db, 'admin_operation_limits')].sort(),
      ['failures', 'key_hash', 'locked_until', 'window_started_at']
    );

    const gatewayColumns = columnNames(db, 'gateways');
    assert.ok(gatewayColumns.has('live_approved_at'));
    assert.ok(gatewayColumns.has('live_approved_by'));

    const paymentColumns = columnNames(db, 'gateway_payments');
    for (const column of [
      'attempt_no', 'request_idempotency_hash', 'callback_key_hash', 'provider_result_code',
      'provider_status', 'callback_received_at', 'verification_attempts', 'failure_code', 'updated_at'
    ]) assert.ok(paymentColumns.has(column), `0003 must add gateway_payments.${column}`);

    assert.ok(indexNames(db).has('gateway_payments_entry_attempt'));
    assert.ok(indexNames(db).has('gateway_payments_callback_key_hash'));
    const trigger = db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'entries_paid_requires_verified_payment'").get();
    assert.equal(trigger && trigger.name, 'entries_paid_requires_verified_payment');
  } finally {
    db.close();
  }
});

test('visitor migration applies independently and creates no store tables', async () => {
  const names = await migrationNames(visitorUrl);
  assert.deepEqual(names, ['0005_public_visitor_stats.sql']);
  const db = new DatabaseSync(':memory:');
  try {
    await applyMigrations(db, visitorUrl, names);
    const tables = tableNames(db);
    assert.deepEqual([...tables].sort(), [...visitorTables].sort());
    for (const table of storeTables) assert.equal(tables.has(table), false, `visitor migration must not create ${table}`);

    assert.deepEqual([...columnNames(db, 'public_visitors')].sort(), ['active_until', 'first_seen_at', 'last_heartbeat_at', 'visitor_hash']);
    assert.deepEqual([...columnNames(db, 'public_visitor_rate_limits')].sort(), ['expires_at', 'rate_key_hash', 'request_count', 'window_started_at']);
    const indexes = indexNames(db);
    assert.ok(indexes.has('idx_public_visitors_active_until'));
    assert.ok(indexes.has('idx_public_visitors_first_seen_at'));
    assert.ok(indexes.has('idx_public_visitor_rate_limits_expires_at'));
  } finally {
    db.close();
  }
});

test('applying the visitor migration leaves every store table and index unchanged', async () => {
  const storeNames = await migrationNames(storeUrl);
  const visitorNames = await migrationNames(visitorUrl);
  const db = new DatabaseSync(':memory:');
  try {
    await applyMigrations(db, storeUrl, storeNames);
    const before = storeSchema(db);
    await applyMigrations(db, visitorUrl, visitorNames);
    assert.deepEqual(storeSchema(db), before);
  } finally {
    db.close();
  }
});

test('Wrangler selects only store migrations for DB and only the visitor migration for VISITOR_DB', async () => {
  const config = await readFile(configUrl, 'utf8');
  const blocks = d1Blocks(config);
  assert.equal(blocks.length, 2);
  const byBinding = Object.fromEntries(blocks.map((block) => [field(block, 'binding'), block]));
  assert.ok(byBinding.DB);
  assert.ok(byBinding.VISITOR_DB);
  assert.equal(field(byBinding.DB, 'migrations_dir'), 'migrations/store');
  assert.equal(field(byBinding.DB, 'migrations_pattern'), 'migrations/store/*.sql');
  assert.equal(field(byBinding.VISITOR_DB, 'migrations_dir'), 'migrations/visitor');
  assert.equal(field(byBinding.VISITOR_DB, 'migrations_pattern'), 'migrations/visitor/*.sql');
  assert.notEqual(field(byBinding.DB, 'database_id'), field(byBinding.VISITOR_DB, 'database_id'));
  assert.notEqual(field(byBinding.DB, 'database_name'), field(byBinding.VISITOR_DB, 'database_name'));

  const storePattern = field(byBinding.DB, 'migrations_pattern');
  const visitorPattern = field(byBinding.VISITOR_DB, 'migrations_pattern');
  const storeFiles = (await migrationNames(storeUrl)).map((name) => 'migrations/store/' + name);
  const visitorFiles = (await migrationNames(visitorUrl)).map((name) => 'migrations/visitor/' + name);
  for (const file of storeFiles) {
    assert.ok(matchesGlob(file, storePattern), `store pattern must match ${file}`);
    assert.equal(matchesGlob(file, visitorPattern), false, `visitor pattern must not match ${file}`);
  }
  for (const file of visitorFiles) {
    assert.ok(matchesGlob(file, visitorPattern), `visitor pattern must match ${file}`);
    assert.equal(matchesGlob(file, storePattern), false, `store pattern must not match ${file}`);
  }

  const rootEntries = await readdir(migrationsUrl, { withFileTypes: true });
  assert.equal(rootEntries.filter((entry) => entry.isFile() && entry.name.endsWith('.sql')).length, 0, 'migrations must not remain at the shared root');
});
