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
  'test_payment_orders', 'setup_token_consumptions', 'admin_operation_limits',
  'customers', 'customer_sessions', 'customer_rate_limits', 'customer_audit_logs',
  'customer_email_tokens', 'customer_email_outbox', 'terms_versions'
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
    '0006_admin_security.sql',
    '0007_customer_accounts.sql',
    '0008_customer_email_auth.sql',
    '0009_customer_email_hardening.sql',
    '0010_customer_data_policy.sql',
    '0011_product_translations.sql',
    '0012_terms_versions.sql'
  ]);
  const db = new DatabaseSync(':memory:');
  try {
    await applyMigrations(db, storeUrl, names);
    const tables = tableNames(db);
    for (const table of storeTables) assert.ok(tables.has(table), `store migration must create ${table}`);
    for (const table of visitorTables) assert.equal(tables.has(table), false, `store migrations must not create ${table}`);

    const productColumns = columnNames(db, 'products');
    for (const column of ['title_fa', 'title_en', 'description_fa', 'description_en', 'specs_fa_json', 'specs_en_json']) {
      assert.ok(productColumns.has(column), '0011 must add products.' + column);
    }
    db.prepare("INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman, entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at) VALUES ('legacy-product', 'legacy-product', 'Legacy', 'Old copy', '[]', 'art-orbit', 100, 10, NULL, NULL, 'draft', 0, 0, 1, 1)").run();
    const legacyProduct = db.prepare("SELECT * FROM products WHERE id = 'legacy-product'").get();
    assert.equal(legacyProduct.title, 'Legacy', '0011 must preserve the legacy title column');
    assert.equal(legacyProduct.description, 'Old copy', '0011 must preserve the legacy description column');
    for (const column of ['title_fa', 'title_en', 'description_fa', 'description_en', 'specs_fa_json', 'specs_en_json']) {
      assert.equal(legacyProduct[column], null, '0011 must leave existing rows untranslated rather than inventing content');
    }


    const adminColumns = columnNames(db, 'admins');
    assert.ok(adminColumns.has('totp_last_used_step'), '0006 must add admins.totp_last_used_step');
    assert.deepEqual(
      [...columnNames(db, 'admin_operation_limits')].sort(),
      ['failures', 'key_hash', 'locked_until', 'window_started_at']
    );

    const customerColumns = columnNames(db, 'customers');
    assert.deepEqual([...customerColumns].sort(), [
      'created_at', 'display_name', 'email_normalized', 'email_verified_at', 'id', 'last_login_at', 'password_hash',
      'status', 'terms_accepted_at', 'terms_language', 'terms_version', 'updated_at'
    ]);
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at)
      VALUES ('customer-1', 'Alice@Example.test', 'hash', 'pending', 1, 2, NULL)`).run();
    assert.throws(() => db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at)
      VALUES ('customer-2', 'ALICE@example.test', 'other-hash', 'pending', 3, 4, NULL)`).run(), /UNIQUE constraint failed/i);
    assert.equal(db.prepare("SELECT status FROM customers WHERE id = 'customer-1'").get().status, 'pending');

    assert.deepEqual([...columnNames(db, 'customer_sessions')].sort(), [
      'absolute_expires_at', 'created_at', 'customer_id', 'id', 'last_seen_at', 'revoked_at', 'token_hash'
    ]);
    assert.deepEqual([...columnNames(db, 'customer_rate_limits')].sort(), [
      'expires_at', 'failures', 'key_hash', 'locked_until', 'window_started_at'
    ]);
    assert.deepEqual([...columnNames(db, 'customer_audit_logs')].sort(), ['action', 'created_at', 'entity_id', 'entity_type', 'id']);
    for (const index of ['customers_email_case_insensitive', 'idx_customer_sessions_token_hash', 'idx_customer_sessions_customer']) {
      assert.ok(indexNames(db).has(index), `0007 must create ${index}`);
    }

    assert.deepEqual([...columnNames(db, 'customer_email_tokens')].sort(), [
      'consumed_at', 'consumed_by', 'created_at', 'customer_id', 'expires_at', 'id', 'purpose', 'token_hash'
    ]);
    assert.deepEqual([...columnNames(db, 'customer_email_outbox')].sort(), [
      'accepted_at', 'attempt_count', 'created_at', 'customer_id', 'encrypted_payload', 'encryption_key_version',
      'id', 'idempotency_key', 'lease_until', 'next_attempt_at', 'status', 'template', 'token_hash'
    ]);
    for (const index of [
      'idx_customer_email_tokens_hash', 'idx_customer_email_tokens_active', 'idx_customer_email_tokens_expiry',
      'idx_customer_email_outbox_idempotency', 'idx_customer_email_outbox_due', 'idx_customer_email_outbox_customer',
      'idx_customer_email_outbox_token'
    ]) assert.ok(indexNames(db).has(index), `email migrations must create ${index}`);

    // 0008 must reuse the 0007 status domain (no new status column) and cascade-remove a customer's tokens and
    // queued mail, keeping no orphaned token or payload behind.
    assert.equal([...columnNames(db, 'customers')].includes('verification_status'), false, '0008 must not add a duplicate status column');
    db.exec('PRAGMA foreign_keys = ON');
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at)
      VALUES ('cascade-customer', 'cascade@example.test', 'hash', 'pending', 1, 2, NULL)`).run();
    db.prepare('INSERT INTO customer_email_tokens(id, customer_id, purpose, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('cascade-token', 'cascade-customer', 'verify_email', 'a'.repeat(64), 10, 1);
    db.prepare(`INSERT INTO customer_email_outbox(id, customer_id, template, encrypted_payload, encryption_key_version, status, attempt_count, next_attempt_at, idempotency_key, created_at)
      VALUES (?, ?, 'verify_email', 'ct', 'v1', 'pending', 0, 10, ?, 1)`).run('cascade-out', 'cascade-customer', 'verify_email:cascade');
    assert.throws(() => db.prepare('INSERT INTO customer_email_tokens(id, customer_id, purpose, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('bad-purpose', 'cascade-customer', 'session_reset', 'b'.repeat(64), 10, 1), /CHECK constraint failed/i);
    assert.throws(() => db.prepare(`INSERT INTO customer_email_outbox(id, customer_id, template, encrypted_payload, encryption_key_version, status, attempt_count, next_attempt_at, idempotency_key, created_at)
      VALUES (?, ?, 'verify_email', 'ct', 'v1', 'quasi', 0, 10, ?, 1)`).run('bad-status', 'cascade-customer', 'x:bad-status'), /CHECK constraint failed/i);
    assert.throws(() => db.prepare('INSERT INTO customer_email_tokens(id, customer_id, purpose, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('orphan-token', 'no-such-customer', 'verify_email', 'c'.repeat(64), 10, 1), /FOREIGN KEY constraint failed/i);
    db.prepare("DELETE FROM customers WHERE id = 'cascade-customer'").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM customer_email_tokens WHERE customer_id = 'cascade-customer'").get().count, 0, 'tokens cascade with the customer');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM customer_email_outbox WHERE customer_id = 'cascade-customer'").get().count, 0, 'outbox rows cascade with the customer');
    const customerEntryColumns = columnNames(db, 'entries');
    for (const forbidden of ['customer_id', 'email', 'email_hash']) {
      assert.equal(customerEntryColumns.has(forbidden), false, `0007 must not add entries.${forbidden}`);
    }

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

    // 0009: the outbox records which token a message carries (nullable, so tokenless notices are allowed), and a
    // trigger forbids flipping a customer to 'active' while email_verified_at is NULL. A legacy active+unverified
    // row is still creatable via INSERT (the trigger guards UPDATE only), and verification stamps email_verified_at
    // in the same statement that sets status, so the legal transition is never blocked.
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'customers_active_requires_email_verified_update'").get(),
      '0009 must create the verified-active trigger');
    // 0010 adds a second guard on the same transition. Each case below violates exactly one of them, so the
    // reported message stays deterministic regardless of the order SQLite chooses to fire them in.
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at,
      terms_accepted_at, terms_version) VALUES ('trig-customer', 'trig@example.test', 'hash', 'pending', 1, 2, NULL, 4, 'zarbang-terms-v1')`).run();
    assert.throws(() => db.prepare("UPDATE customers SET status = 'active' WHERE id = 'trig-customer'").run(),
      /an active customer must have a verified email address/i);
    db.prepare("UPDATE customers SET status = 'active', email_verified_at = 5 WHERE id = 'trig-customer'").run();
    assert.equal(db.prepare("SELECT status, email_verified_at FROM customers WHERE id = 'trig-customer'").get().status, 'active');

    // 0010: the consent columns are nullable (older rows keep their shape), but no row may be promoted to 'active'
    // without a recorded acceptance. INSERT is deliberately unguarded so an existing row is never rewritten, which
    // mirrors the 0009 decision, and the legal path writes consent and status together.
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'customers_active_requires_terms_acceptance_update'").get(),
      '0010 must create the terms-acceptance trigger');
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at, email_verified_at)
      VALUES ('unconsented', 'unconsented@example.test', 'hash', 'pending', 1, 2, NULL, 6)`).run();
    assert.throws(() => db.prepare("UPDATE customers SET status = 'active' WHERE id = 'unconsented'").run(),
      /an active customer must have accepted the terms of service/i);
    db.prepare("UPDATE customers SET status = 'active', terms_accepted_at = 7, terms_version = 'zarbang-terms-v1', display_name = 'زربانگی' WHERE id = 'unconsented'").run();
    const consented = db.prepare("SELECT status, terms_accepted_at, terms_version, display_name FROM customers WHERE id = 'unconsented'").get();
    assert.equal(consented.status, 'active');
    assert.equal(consented.terms_accepted_at, 7);
    assert.equal(consented.terms_version, 'zarbang-terms-v1');
    assert.equal(consented.display_name, 'زربانگی');
    // Suspension and re-activation of a row that already consented stays legal.
    db.prepare("UPDATE customers SET status = 'suspended' WHERE id = 'unconsented'").run();
    db.prepare("UPDATE customers SET status = 'active' WHERE id = 'unconsented'").run();
    assert.equal(db.prepare("SELECT status FROM customers WHERE id = 'unconsented'").get().status, 'active');
    // 0012: a published terms version is append-only. The bilingual text and its hashes live in terms_versions, and
    // the table's own triggers reject UPDATE and DELETE, so restoring is modelled as a new row rather than a rewrite.
    assert.deepEqual([...columnNames(db, 'terms_versions')].sort(), [
      'created_at', 'en_sha256', 'en_text', 'fa_sha256', 'fa_text', 'published_at', 'restored_from', 'version'
    ]);
    assert.ok(indexNames(db).has('idx_terms_versions_published_at'), '0012 must index versions by publish instant');
    db.prepare(`INSERT INTO terms_versions(version, fa_text, en_text, fa_sha256, en_sha256, published_at, created_at, restored_from)
      VALUES ('zarbang-terms-v2', 'متن فارسی', 'English text', ?, ?, 10, 10, NULL)`).run('a'.repeat(64), 'b'.repeat(64));
    assert.throws(() => db.prepare("UPDATE terms_versions SET fa_text = 'tampered' WHERE version = 'zarbang-terms-v2'").run(),
      /a published terms version is immutable/i, '0012 must refuse to edit a published version');
    assert.throws(() => db.prepare("DELETE FROM terms_versions WHERE version = 'zarbang-terms-v2'").run(),
      /a published terms version is immutable/i, '0012 must refuse to delete a published version');
    assert.throws(() => db.prepare(`INSERT INTO terms_versions(version, fa_text, en_text, fa_sha256, en_sha256, published_at, created_at, restored_from)
      VALUES ('legacy-name', 'متن', 'text', ?, ?, 11, 11, NULL)`).run('a'.repeat(64), 'b'.repeat(64)),
      /CHECK constraint failed/i, 'the version identifier pattern must be enforced at the database');
    assert.equal(db.prepare("SELECT fa_text FROM terms_versions WHERE version = 'zarbang-terms-v2'").get().fa_text, 'متن فارسی',
      'the rejected statements must leave the published row untouched');
    // terms_language is nullable, so a row that predates 0012 keeps the consent exactly as it was recorded.
    assert.equal(db.prepare("SELECT terms_language FROM customers WHERE id = 'unconsented'").get().terms_language, null);
    // No Stage A field may be a legal name, contact channel or address, and the policy adds none of them.
    assert.deepEqual(
      ['legal_name', 'phone', 'address', 'postal_code', 'national_id', 'date_of_birth', 'card_number'].filter((column) => customerColumns.has(column)),
      [], 'the customer record must stay free of Stage B/C personal data');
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
