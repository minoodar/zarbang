import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { matchesGlob } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OPS_PANEL_NAMES, OPS_SWITCHES } from '../worker/src/ops-switches.js';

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
  'customer_email_tokens', 'customer_email_outbox', 'terms_versions',
  'auction_tariffs', 'auction_participation', 'auction_bids', 'auction_results', 'settlements', 'settlement_ledger',
  'fulfilment_orders', 'fulfilment_delivery', 'fulfilment_events', 'fulfilment_erasure',
  'studio_pages', 'studio_revisions', 'auction_payment_attempts',
  'media_assets', 'media_product_links', 'work_groups', 'work_group_items'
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
    '0012_terms_versions.sql',
    '0013_auction_cycle.sql',
    '0014_auction_notifications.sql',
    '0015_bid_status_one_way.sql',
    '0016_operational_switches.sql',
    '0017_order_fulfilment.sql',
    '0018_fulfilment_delivery_erasure.sql',
    '0019_studio_pages.sql',
    '0020_auction_payment_attempts.sql',
    '0021_media_library.sql',
    '0022_work_groups.sql',
    '0023_operational_switch_entry_intake.sql',
    '0024_operational_switch_follow_site_mode.sql'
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

    // 0013: the auction cycle. A tariff is pinned at join time and frozen, one lot keeps one live leader, a
    // decided owner outcome cannot be reopened, an entry fee is never refundable, and a deposit is never
    // refunded beyond what was held. Each of those is asserted against the database, not against the caller.
    const auctionProductColumns = columnNames(db, 'products');
    for (const column of ['tariff_id', 'auction_state', 'minimum_bid_toman', 'bid_increment_toman', 'reserve_price_toman', 'anti_snipe_seconds']) {
      assert.ok(auctionProductColumns.has(column), '0013 must add products.' + column);
    }
    const untouchedLot = db.prepare("SELECT auction_state, anti_snipe_seconds, tariff_id FROM products WHERE id = 'legacy-product'").get();
    assert.equal(untouchedLot.auction_state, 'draft', 'an existing lot must stay in draft rather than becoming live');
    assert.equal(untouchedLot.tariff_id, null, 'an existing lot must not inherit a tariff it never agreed');

    db.prepare(`INSERT INTO auction_tariffs(tariff_id, rules_json, fingerprint, created_at, created_by)
      VALUES ('tariff-2026-1', '{"entryFeeToman":500000,"depositToman":2000000}', ?, 1, NULL)`).run('c'.repeat(64));
    assert.throws(() => db.prepare("UPDATE auction_tariffs SET rules_json = '{\"entryFeeToman\":1}' WHERE tariff_id = 'tariff-2026-1'").run(),
      /a published auction tariff is immutable/i, '0013 must refuse to edit a pinned tariff retroactively');
    assert.throws(() => db.prepare(`INSERT INTO auction_participation(id, product_id, customer_id, tariff_id, joined_at, updated_at)
      VALUES ('part-x', 'legacy-product', 'customer-1', 'tariff-unseen', 1, 1)`).run(),
      /FOREIGN KEY constraint failed/i, 'participation must pin a tariff that exists');

    db.prepare(`INSERT INTO auction_participation(id, product_id, customer_id, tariff_id, status, deposit_status, entry_fee_rial, deposit_rial, joined_at, updated_at)
      VALUES ('part-1', 'legacy-product', 'customer-1', 'tariff-2026-1', 'active', 'held', 5000000, 20000000, 1, 1)`).run();
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at)
      VALUES ('customer-bob', 'bob@example.test', 'hash', 'pending', 1, 1, NULL)`).run();
    db.prepare(`INSERT INTO auction_participation(id, product_id, customer_id, tariff_id, status, deposit_status, entry_fee_rial, deposit_rial, joined_at, updated_at)
      VALUES ('part-2', 'legacy-product', 'customer-bob', 'tariff-2026-1', 'active', 'held', 5000000, 20000000, 2, 2)`).run();
    assert.throws(() => db.prepare(`INSERT INTO auction_participation(id, product_id, customer_id, tariff_id, joined_at, updated_at)
      VALUES ('part-3', 'legacy-product', 'customer-1', 'tariff-2026-1', 3, 3)`).run(),
      /UNIQUE constraint failed/i, 'one customer may join a lot only once');
    assert.throws(() => db.prepare("DELETE FROM auction_tariffs WHERE tariff_id = 'tariff-2026-1'").run(),
      /cannot be deleted/i, 'a tariff that pins a live entry cannot be removed');

    db.prepare(`INSERT INTO auction_bids(id, product_id, customer_id, participation_id, amount_rial, status, placed_at)
      VALUES ('bid-1', 'legacy-product', 'customer-1', 'part-1', 200000000, 'active', 3)`).run();
    assert.throws(() => db.prepare(`INSERT INTO auction_bids(id, product_id, customer_id, participation_id, amount_rial, status, placed_at)
      VALUES ('bid-2', 'legacy-product', 'customer-bob', 'part-2', 210000000, 'active', 4)`).run(),
      /UNIQUE constraint failed/i, 'a lot may not hold two live leaders at once');
    assert.throws(() => db.prepare("INSERT INTO auction_bids(id, product_id, customer_id, participation_id, amount_rial, status, placed_at) VALUES ('bid-fraction', 'legacy-product', 'customer-bob', 'part-2', 0, 'withdrawn', 5)").run(),
      /CHECK constraint failed/i, 'a bid must be a positive whole rial amount');
    db.prepare("UPDATE auction_bids SET status = 'outbid' WHERE id = 'bid-1'").run();
    db.prepare(`INSERT INTO auction_bids(id, product_id, customer_id, participation_id, amount_rial, status, placed_at)
      VALUES ('bid-2', 'legacy-product', 'customer-bob', 'part-2', 210000000, 'active', 5)`).run();
    db.prepare(`INSERT INTO auction_bids(id, product_id, customer_id, participation_id, amount_rial, status, placed_at)
      VALUES ('bid-3', 'legacy-product', 'customer-bob', 'part-2', 205000000, 'withdrawn', 6)`).run();
    assert.throws(() => db.prepare("UPDATE auction_bids SET status = 'active' WHERE id = 'bid-3'").run(),
      /cannot be revived/i, 'a withdrawn bid may not be put back into the running');

    // The top bid only proposes a winner: an invoice is refused until the owner records a decision, and once a
    // decision exists neither the verdict nor the bidder it was about can be changed under it.
    db.prepare(`INSERT INTO auction_results(product_id, state, proposed_bid_id, proposed_customer_id, proposed_amount_rial, proposed_at, decided_at, revision)
      VALUES ('legacy-product', 'awaiting_owner_decision', 'bid-2', 'customer-bob', 210000000, 7, NULL, 1)`).run();
    assert.throws(() => db.prepare(`INSERT INTO settlements(id, product_id, customer_id, participation_id, tariff_id, engine_version, stage, inputs_json, record_json, record_fingerprint, buyer_payable_rial, refundable_rial, final_invoice, created_at)
      VALUES ('set-early', 'legacy-product', 'customer-bob', 'part-2', 'tariff-2026-1', '1.0.0', 'confirmed', '{}', '{}', ?, 191200000, 0, 1, 8)`).run('d'.repeat(64)),
      /final invoice requires a confirmed auction outcome/i, 'a proposal must not be billable before the owner decides');
    db.prepare("UPDATE auction_results SET state = 'confirmed', decided_at = 9 WHERE product_id = 'legacy-product'").run();
    db.prepare(`INSERT INTO settlements(id, product_id, customer_id, participation_id, tariff_id, engine_version, stage, inputs_json, record_json, record_fingerprint, buyer_payable_rial, refundable_rial, seller_net_rial, final_invoice, created_at)
      VALUES ('set-1', 'legacy-product', 'customer-bob', 'part-2', 'tariff-2026-1', '1.0.0', 'confirmed', '{"hammerPriceToman":21000000}', '{"buyerPayableRial":"191200000"}', ?, 191200000, 0, 189000000, 1, 10)`).run('d'.repeat(64));
    assert.throws(() => db.prepare(`INSERT INTO settlements(id, product_id, customer_id, participation_id, tariff_id, engine_version, stage, inputs_json, record_json, record_fingerprint, buyer_payable_rial, final_invoice, created_at)
      VALUES ('set-2', 'legacy-product', 'customer-bob', 'part-2', 'tariff-2026-1', '1.0.0', 'confirmed', '{}', '{}', ?, 191200000, 1, 11)`).run('e'.repeat(64)),
      /UNIQUE constraint failed/i, 'a lot may carry one final invoice per customer');
    assert.throws(() => db.prepare("UPDATE settlements SET buyer_payable_rial = 1 WHERE id = 'set-1'").run(),
      /a settlement record is immutable/i, '0013 must refuse to rewrite a settlement calculation');
    assert.throws(() => db.prepare("DELETE FROM settlements WHERE id = 'set-1'").run(),
      /a settlement record is immutable/i, '0013 must refuse to erase a settlement calculation');
    assert.throws(() => db.prepare("UPDATE auction_results SET state = 'rejected', decided_at = 12 WHERE product_id = 'legacy-product'").run(),
      /owner decision is final/i, 'a recorded verdict may not be quietly reopened');
    assert.throws(() => db.prepare("UPDATE auction_results SET proposed_bid_id = 'bid-3' WHERE product_id = 'legacy-product'").run(),
      /proposal behind a decided outcome is immutable/i, 'the decided verdict must stay attached to the same bid');

    db.prepare(`INSERT INTO settlement_ledger(id, settlement_id, product_id, customer_id, kind, direction, amount_rial, provider_reference, idempotency_key_hash, recorded_at)
      VALUES ('led-1', 'set-1', 'legacy-product', 'customer-bob', 'entry', 'capture', 5000000, 'loc-1', 'k1', 12)`).run();
    assert.throws(() => db.prepare(`INSERT INTO settlement_ledger(id, product_id, customer_id, kind, direction, amount_rial, idempotency_key_hash, recorded_at)
      VALUES ('led-2', 'legacy-product', 'customer-bob', 'entry', 'refund', 5000000, 'k2', 13)`).run(),
      /entry fee is not refundable/i, 'the database must refuse to return an entry fee');
    db.prepare(`INSERT INTO settlement_ledger(id, product_id, customer_id, kind, direction, amount_rial, idempotency_key_hash, recorded_at)
      VALUES ('led-3', 'legacy-product', 'customer-bob', 'deposit', 'refund', 20000000, 'k3', 14)`).run();
    assert.throws(() => db.prepare(`INSERT INTO settlement_ledger(id, product_id, customer_id, kind, direction, amount_rial, idempotency_key_hash, recorded_at)
      VALUES ('led-4', 'legacy-product', 'customer-bob', 'deposit', 'refund', 1000, 'k4', 15)`).run(),
      /cannot be refunded beyond the amount held/i, 'a second deposit refund must be refused');
    assert.throws(() => db.prepare(`INSERT INTO settlement_ledger(id, product_id, customer_id, kind, direction, amount_rial, idempotency_key_hash, recorded_at)
      VALUES ('led-5', 'legacy-product', 'customer-bob', 'entry', 'capture', 5000000, 'k1', 16)`).run(),
      /UNIQUE constraint failed/i, 'a replayed ledger write must be refused');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM settlement_ledger").get().n, 2, 'the rejected ledger writes must leave nothing behind');
  } finally {
    db.close();
  }
});

// The repair migration has to be safe to apply to a database that already has it, and it has to be removable without
// disturbing the rules 0013 shipped. Both halves are proven here because the file will be run against a real database
// by the Owner, where a half-applied or irreversible change is the expensive failure.
test('0015 applies twice unchanged and drops back to the 0013 rules alone', async () => {
  const names = await migrationNames(storeUrl);
  const db = new DatabaseSync(':memory:');
  const repairTriggers = ['auction_bids_active_is_terminal', 'auction_bids_proposed_leader_immutable',
    'auction_results_proposal_matches_bid', 'auction_results_proposal_matches_bid_update'];
  const seed = () => {
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at)
      VALUES ('c-1', 'c1@example.test', 'hash', 'active', 1, 1, NULL)`).run();
    db.prepare(`INSERT INTO auction_participation(id, product_id, customer_id, tariff_id, status, deposit_status,
      entry_fee_rial, deposit_rial, joined_at, updated_at)
      VALUES ('part-1', 'legacy-product', 'c-1', 'tariff-2026-1', 'active', 'held', 5000000, 20000000, 1, 1)`).run();
    db.prepare(`INSERT INTO auction_bids(id, product_id, customer_id, participation_id, amount_rial, status, placed_at)
      VALUES ('bid-1', 'legacy-product', 'c-1', 'part-1', 200000000, 'outbid', 2)`).run();
  };
  try {
    await applyMigrations(db, storeUrl, names);
    db.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman,
      entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
      VALUES ('legacy-product', 'legacy-product', 'Legacy', 'Old copy', '[]', 'art-orbit', 100, 10, NULL, NULL, 'draft', 0, 0, 1, 1)`).run();
    db.prepare('INSERT INTO auction_tariffs(tariff_id, rules_json, fingerprint, created_at) VALUES (?, ?, ?, 1)')
      .run('tariff-2026-1', '{}', 'f'.repeat(64));
    seed();
    const before = storeSchema(db);
    await applyMigrations(db, storeUrl, ['0015_bid_status_one_way.sql']);
    assert.deepEqual(storeSchema(db), before, 're-applying 0015 must be a no-op');

    assert.throws(() => db.prepare("UPDATE auction_bids SET status = 'active' WHERE id = 'bid-1'").run(),
      /cannot be made active again/i, '0015 closes the revival door 0013 left open');
    for (const name of repairTriggers) db.exec('DROP TRIGGER ' + name);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name = 'auction_bids_terminal_status_immutable'").get().n, 1,
      'the 0013 triggers must still be in place after the rollback');
    db.prepare("UPDATE auction_bids SET status = 'active' WHERE id = 'bid-1'").run();
    assert.equal(db.prepare("SELECT status FROM auction_bids WHERE id = 'bid-1'").get().status, 'active',
      'removing 0015 restores exactly the behaviour 0013 had, no more');
    db.prepare("UPDATE auction_bids SET status = 'withdrawn' WHERE id = 'bid-1'").run();
    assert.throws(() => db.prepare("UPDATE auction_bids SET status = 'active' WHERE id = 'bid-1'").run(), /cannot be revived/i,
      'and the 0013 rule against reviving a withdrawn bid is untouched by the rollback');
  } finally {
    db.close();
  }
});

// 0018 closes the one asymmetry 0017 left: fulfilment_delivery had no delete rule, so contact data could vanish
// silently at any point in the lifecycle. Here the coupling is proven against the database rather than against the
// store code — an unrecorded deletion, a tombstone for a live order, a tombstone with nothing behind it and a
// rewritten or removed tombstone all have to be refused, and the order row with its event history has to survive the
// erasure untouched. The file also has to add objects without editing 0017 and be safe to apply twice, because it
// will eventually run against a real database.
test('0018 makes a delivery record erasable only through its tombstone', async () => {
  const allNames = await migrationNames(storeUrl);
  const erasureObjects = [
    'fulfilment_erasure',
    'fulfilment_erasure_append_only_delete', 'fulfilment_erasure_append_only_update',
    'fulfilment_erasure_needs_closed_order', 'fulfilment_erasure_needs_delivery_row',
    'fulfilment_delivery_delete_needs_erasure', 'fulfilment_delivery_delete_needs_closed_order'
  ];
  const db = new DatabaseSync(':memory:');
  try {
    await applyMigrations(db, storeUrl, allNames.filter((name) => name !== '0018_fulfilment_delivery_erasure.sql'));
    assert.equal(tableNames(db).has('fulfilment_erasure'), false, '0018 must be the only source of the tombstone table');
    const before = storeSchema(db);

    // 1. Additive and idempotent: every 0017 object keeps its exact definition, and applying the file twice changes
    //    nothing the second time.
    await applyMigrations(db, storeUrl, ['0018_fulfilment_delivery_erasure.sql']);
    const after = storeSchema(db);
    const beforeByName = new Map(before.map((row) => [row.name, row.sql]));
    const added = [];
    for (const row of after) {
      if (row.name.startsWith('sqlite_autoindex_')) continue;
      if (beforeByName.has(row.name)) {
        assert.equal(row.sql, beforeByName.get(row.name), `${row.name} must not be rewritten by 0018`);
      } else {
        added.push(row.name);
      }
    }
    assert.deepEqual(added.sort(), [...erasureObjects].sort(), '0018 must add exactly its own objects');
    const withErasure = storeSchema(db);
    await applyMigrations(db, storeUrl, ['0018_fulfilment_delivery_erasure.sql']);
    assert.deepEqual(storeSchema(db), withErasure, 're-applying 0018 must be a no-op');
    assert.deepEqual([...columnNames(db, 'fulfilment_erasure')].sort(),
      ['actor', 'delivery_revision', 'erased_at', 'order_id']);
    for (const column of ['recipient_name', 'phone', 'address', 'postal_code', 'city', 'note']) {
      assert.equal(columnNames(db, 'fulfilment_erasure').has(column), false,
        `the tombstone must not carry a personal column such as ${column}`);
    }

    // 2. Seed a legal confirmed winner with an order whose address was saved while the order was still open.
    db.exec('PRAGMA foreign_keys = ON');
    db.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman,
      entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
      VALUES ('lot-1', 'lot-1', 'Lot', 'Copy', '[]', 'art-orbit', 100, 10, NULL, NULL, 'draft', 0, 0, 1, 1)`).run();
    db.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman,
      entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
      VALUES ('lot-2', 'lot-2', 'Lot two', 'Copy', '[]', 'art-orbit', 100, 10, NULL, NULL, 'draft', 0, 0, 2, 2)`).run();
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at)
      VALUES ('buyer-1', 'buyer1@example.test', 'hash', 'active', 1, 1, NULL)`).run();
    db.prepare('INSERT INTO auction_tariffs(tariff_id, rules_json, fingerprint, created_at) VALUES (?, ?, ?, 1)')
      .run('tariff-1', '{}', 'c'.repeat(64));
    db.prepare(`INSERT INTO auction_participation(id, product_id, customer_id, tariff_id, status, deposit_status,
      entry_fee_rial, deposit_rial, joined_at, updated_at)
      VALUES ('part-1', 'lot-1', 'buyer-1', 'tariff-1', 'active', 'held', 5000000, 20000000, 1, 1)`).run();
    db.prepare(`INSERT INTO auction_participation(id, product_id, customer_id, tariff_id, status, deposit_status,
      entry_fee_rial, deposit_rial, joined_at, updated_at)
      VALUES ('part-2', 'lot-2', 'buyer-1', 'tariff-1', 'active', 'held', 5000000, 20000000, 2, 2)`).run();
    db.prepare(`INSERT INTO auction_bids(id, product_id, customer_id, participation_id, amount_rial, status, placed_at)
      VALUES ('bid-1', 'lot-1', 'buyer-1', 'part-1', 200000000, 'active', 3)`).run();
    db.prepare(`INSERT INTO auction_results(product_id, state, proposed_bid_id, proposed_customer_id,
      proposed_amount_rial, proposed_at, decided_at, revision)
      VALUES ('lot-1', 'awaiting_owner_decision', 'bid-1', 'buyer-1', 200000000, 4, NULL, 1)`).run();
    db.prepare(`INSERT INTO auction_results(product_id, state, proposed_bid_id, proposed_customer_id,
      proposed_amount_rial, proposed_at, decided_at, revision)
      VALUES ('lot-2', 'awaiting_owner_decision', NULL, 'buyer-1', 200000000, 4, NULL, 1)`).run();
    db.prepare("UPDATE auction_results SET state = 'confirmed', decided_at = 5 WHERE product_id = 'lot-1'").run();
    db.prepare("UPDATE auction_results SET state = 'confirmed', decided_at = 5 WHERE product_id = 'lot-2'").run();
    db.prepare(`INSERT INTO settlements(id, product_id, customer_id, participation_id, tariff_id, engine_version,
      stage, inputs_json, record_json, record_fingerprint, buyer_payable_rial, refundable_rial, final_invoice, created_at)
      VALUES ('set-1', 'lot-1', 'buyer-1', 'part-1', 'tariff-1', '1.0.0', 'confirmed', '{}', '{}', ?, 191200000, 0, 1, 6)`).run('d'.repeat(64));
    db.prepare(`INSERT INTO settlements(id, product_id, customer_id, participation_id, tariff_id, engine_version,
      stage, inputs_json, record_json, record_fingerprint, buyer_payable_rial, refundable_rial, final_invoice, created_at)
      VALUES ('set-2', 'lot-2', 'buyer-1', 'part-2', 'tariff-1', '1.0.0', 'confirmed', '{}', '{}', ?, 191200000, 0, 1, 6)`).run('e'.repeat(64));
    const newOrder = (id, productId, settlementId, fingerprint) => db.prepare(`INSERT INTO fulfilment_orders(id,
      product_id, customer_id, settlement_id, record_fingerprint, state, created_at, updated_at)
      VALUES (?, ?, 'buyer-1', ?, ?, 'created', 7, 7)`).run(id, productId, settlementId, fingerprint);
    newOrder('ful-1', 'lot-1', 'set-1', 'd'.repeat(64));
    newOrder('ful-2', 'lot-2', 'set-2', 'e'.repeat(64));
    db.prepare(`INSERT INTO fulfilment_delivery(order_id, recipient_name, phone, address, postal_code, city, note,
      source, created_at, updated_at, revision)
      VALUES ('ful-1', 'Maryam Nakhi', '09120000000', 'No. 12, Orchid Lane, Tehran', '1234567890', 'Tehran', NULL, 'customer', 8, 8, 3)`).run();
    db.prepare(`INSERT INTO fulfilment_events(id, order_id, actor, kind, state_from, state_to, tracking_code, created_at)
      VALUES ('ev-1', 'ful-1', 'owner', 'order.created', NULL, 'created', NULL, 7)`).run();

    // 3. While the shipment is open, neither half of the erasure is reachable. Both BEFORE DELETE triggers on the
    //    delivery table can refuse here, and SQLite does not document which fires first, so this asserts only that a
    //    delete is refused; the precise "no tombstone" message is proven in step 5, where the order state is legal.
    assert.throws(() => db.prepare("DELETE FROM fulfilment_delivery WHERE order_id = 'ful-1'").run(),
      /can only be erased/i, 'an address cannot be dropped while the shipment is running');
    assert.throws(() => db.prepare('INSERT INTO fulfilment_erasure(order_id, actor, erased_at, delivery_revision) VALUES (?, ?, ?, ?)')
      .run('ful-1', 'owner', 9, 3), /once the order is delivered or cancelled/i,
      'a tombstone cannot be queued for a shipment that is still running');

    // 4. A tombstone for an order that has nothing to erase is a claim the database cannot support.
    db.prepare("UPDATE fulfilment_orders SET state = 'cancelled', updated_at = 10 WHERE id = 'ful-2'").run();
    assert.throws(() => db.prepare('INSERT INTO fulfilment_erasure(order_id, actor, erased_at, delivery_revision) VALUES (?, ?, ?, ?)')
      .run('ful-2', 'owner', 11, 1), /there is no delivery record to erase/i);

    // 5. Once the parcel is delivered the erasure becomes legal, and it goes in both statements or neither.
    db.prepare("UPDATE fulfilment_orders SET state = 'preparing', updated_at = 12 WHERE id = 'ful-1'").run();
    db.prepare("UPDATE fulfilment_orders SET state = 'shipped', shipped_at = 13, updated_at = 13 WHERE id = 'ful-1'").run();
    db.prepare("UPDATE fulfilment_orders SET state = 'delivered', delivered_at = 14, updated_at = 14 WHERE id = 'ful-1'").run();
    assert.throws(() => db.prepare("DELETE FROM fulfilment_delivery WHERE order_id = 'ful-1'").run(),
      /can only be erased/i, 'a closed order still cannot lose its address without a tombstone');
    // The column checks are asserted now rather than earlier because SQLite evaluates a BEFORE INSERT trigger before
    // the row's constraints, so while the order was open the trigger message was the only one reachable.
    assert.throws(() => db.prepare('INSERT INTO fulfilment_erasure(order_id, actor, erased_at, delivery_revision) VALUES (?, ?, ?, ?)')
      .run('ful-1', 'someone-else', 15, 3), /CHECK constraint failed/i, 'only the owner role may be recorded as the actor');
    assert.throws(() => db.prepare('INSERT INTO fulfilment_erasure(order_id, actor, erased_at, delivery_revision) VALUES (?, ?, ?, ?)')
      .run('ful-1', 'owner', 15, 0), /CHECK constraint failed/i, 'the destroyed revision must be a real revision number');
    db.prepare('INSERT INTO fulfilment_erasure(order_id, actor, erased_at, delivery_revision) VALUES (?, ?, ?, ?)').run('ful-1', 'owner', 15, 3);
    db.prepare("DELETE FROM fulfilment_delivery WHERE order_id = 'ful-1'").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM fulfilment_delivery WHERE order_id = 'ful-1'").get().n, 0);
    assert.equal(db.prepare("SELECT state, delivered_at, revision FROM fulfilment_orders WHERE id = 'ful-1'").get().state, 'delivered',
      'erasing an address must not touch the order row');
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM fulfilment_events WHERE order_id = 'ful-1'").get().n, 1,
      'erasing an address must not touch the history the Owner relies on');

    // 6. The tombstone is permanent, and the destroyed revision is the only thing it remembers.
    assert.throws(() => db.prepare('UPDATE fulfilment_erasure SET delivery_revision = 1 WHERE order_id = \'ful-1\'').run(),
      /cannot be changed/i);
    assert.throws(() => db.prepare("DELETE FROM fulfilment_erasure WHERE order_id = 'ful-1'").run(),
      /cannot be removed/i);
    const tombstone = db.prepare('SELECT actor, erased_at, delivery_revision FROM fulfilment_erasure WHERE order_id = ?').get('ful-1');
    assert.equal(tombstone.actor, 'owner');
    assert.equal(tombstone.erased_at, 15);
    assert.equal(tombstone.delivery_revision, 3, 'the tombstone remembers which revision was destroyed and nothing else');
  } finally {
    db.close();
  }
});

// 0019 gives the studio its storage. The properties that matter are the ones the panel cannot enforce by itself: a
// published revision must survive every later edit, so the history table rejects UPDATE and DELETE at the database;
// a slug must not be able to escape into a path a route would mis-parse; and the file must be additive and re-appliable,
// because it will one day run against a real database alongside 0001-0018.
test('0019 stores studio pages with an append-only publish history', async () => {
  const allNames = await migrationNames(storeUrl);
  const studioObjects = [
    'studio_pages', 'studio_revisions',
    'studio_pages_public', 'studio_pages_kind', 'studio_revisions_page_revision', 'studio_revisions_created',
    'studio_revisions_immutable_update', 'studio_revisions_immutable_delete'
  ];
  const db = new DatabaseSync(':memory:');
  const page = (overrides = {}) => ({
    id: 'page-1', slug: 'home', status: 'draft', kind: 'page',
    title_fa: '', title_en: '', summary_fa: '', summary_en: '',
    seo_title_fa: '', seo_title_en: '', meta_description_fa: '', meta_description_en: '',
    draft_doc: '{"blocks":[]}', published_doc: null, published_revision: null, published_at: null,
    rev: 1, created_at: 1, updated_at: 2, ...overrides
  });
  try {
    await applyMigrations(db, storeUrl, allNames.filter((name) => name !== '0019_studio_pages.sql'));
    assert.equal(tableNames(db).has('studio_pages'), false, '0019 must be the only source of the studio tables');
    const before = storeSchema(db);
    const gatesBefore = JSON.stringify(db.prepare('SELECT setting_key, setting_value FROM site_settings ORDER BY setting_key').all());

    // 1. Additive and idempotent: every earlier object keeps its exact definition and a second apply changes nothing.
    await applyMigrations(db, storeUrl, ['0019_studio_pages.sql']);
    const after = storeSchema(db);
    const beforeByName = new Map(before.map((row) => [row.name, row.sql]));
    const added = [];
    for (const row of after) {
      if (row.name.startsWith('sqlite_autoindex_')) continue;
      if (beforeByName.has(row.name)) {
        assert.equal(row.sql, beforeByName.get(row.name), `${row.name} must not be rewritten by 0019`);
      } else {
        added.push(row.name);
      }
    }
    assert.deepEqual(added.sort(), [...studioObjects].sort(), '0019 must add exactly its own objects');
    await applyMigrations(db, storeUrl, ['0019_studio_pages.sql']);
    assert.deepEqual(storeSchema(db), after, 're-applying 0019 must be a no-op');

    // 2. Shape. No blob, no customer reference, no money column: the studio stores documents, so it cannot quietly
    //    become a second source of assets or commercial state.
    assert.deepEqual([...columnNames(db, 'studio_pages')].sort(), [
      'created_at', 'draft_doc', 'id', 'kind', 'meta_description_en', 'meta_description_fa', 'published_at',
      'published_doc', 'published_revision', 'rev', 'seo_title_en', 'seo_title_fa', 'slug', 'status',
      'summary_en', 'summary_fa', 'title_en', 'title_fa', 'updated_at'
    ]);
    assert.deepEqual([...columnNames(db, 'studio_revisions')].sort(), [
      'block_count', 'created_at', 'doc', 'doc_sha256', 'id', 'page_id', 'revision', 'source'
    ]);
    for (const column of columnNames(db, 'studio_pages')) {
      assert.equal(/customer|email|price|toman|deposit|amount|phone/.test(column), false,
        `studio_pages.${column} must not hold customer or money data`);
    }
    const insertPage = db.prepare(`INSERT INTO studio_pages(id, slug, status, kind, title_fa, title_en, summary_fa, summary_en,
      seo_title_fa, seo_title_en, meta_description_fa, meta_description_en, draft_doc, published_doc, published_revision,
      published_at, rev, created_at, updated_at)
      VALUES (@id, @slug, @status, @kind, @title_fa, @title_en, @summary_fa, @summary_en, @seo_title_fa, @seo_title_en,
      @meta_description_fa, @meta_description_en, @draft_doc, @published_doc, @published_revision, @published_at,
      @rev, @created_at, @updated_at)`);

    // 3. A slug is a path segment, so it is constrained to the lowercase form the route matcher accepts.
    insertPage.run(page());
    let rejected = 0;
    for (const bad of ['Home', 'has space', 'slash/es', '../../etc', '-leading', 'ünïcode', 'x'.repeat(81)]) {
      assert.throws(() => insertPage.run(page({ id: 'bad-' + rejected++, slug: bad })),
        /CHECK constraint failed/i, `slug "${bad}" must be refused`);
    }
    assert.throws(() => insertPage.run(page({ id: 'page-empty', draft_doc: '' })), /CHECK constraint failed/i);
    assert.throws(() => insertPage.run(page({ id: 'page-huge', draft_doc: 'x'.repeat(60001) })), /CHECK constraint failed/i);
    assert.throws(() => insertPage.run(page({ id: 'page-dup-slug', slug: 'home' })), /UNIQUE constraint failed/i);
    assert.throws(() => insertPage.run(page({ id: 'page-status', status: 'live' })), /CHECK constraint failed/i);
    assert.throws(() => insertPage.run(page({ id: 'page-kind', kind: 'system' })), /CHECK constraint failed/i,
      'a system page must never be creatable as editable content');
    assert.throws(() => insertPage.run(page({ id: 'page-rev', rev: 0 })), /CHECK constraint failed/i);
    assert.ok(insertPage.run(page({ id: 'page-art', kind: 'artwork', slug: 'art-piece' })), 'an artwork document has the same shape');

    const insertRevision = db.prepare(`INSERT INTO studio_revisions(page_id, revision, doc, doc_sha256, block_count, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`);
    // 4. Publishing is a pointer move plus one history row, and the published text is a copy of the draft.
    insertRevision.run('page-1', 1, '{"blocks":[]}', 'a'.repeat(64), 0, 'publish', 3);
    db.prepare('UPDATE studio_pages SET published_doc = draft_doc, published_revision = 1, published_at = 3, status = \'published\' WHERE id = \'page-1\'').run();
    const published = db.prepare('SELECT draft_doc, published_doc, published_revision, status FROM studio_pages WHERE id = ?').get('page-1');
    assert.equal(published.published_revision, 1);
    assert.equal(published.status, 'published');
    assert.equal(published.published_doc, published.draft_doc, 'a publish copies the draft text into the published slot');

    // 5. The history is append-only at the database level, not by convention in the store code.
    assert.throws(() => db.prepare('UPDATE studio_revisions SET doc = \'{}\' WHERE page_id = \'page-1\' AND revision = 1').run(),
      /a published studio revision is immutable/i);
    assert.throws(() => db.prepare('DELETE FROM studio_revisions WHERE page_id = \'page-1\'').run(),
      /a published studio revision is immutable/i);
    assert.throws(() => insertRevision.run('page-1', 1, '{}', 'b'.repeat(64), 0, 'publish', 4), /UNIQUE constraint failed/i,
      'one revision number may be written once');
    assert.throws(() => insertRevision.run('page-1', 2, '{}', 'short', 0, 'publish', 4), /CHECK constraint failed/i,
      'a revision must carry a full digest');
    assert.throws(() => insertRevision.run('page-1', 2, '{}', 'c'.repeat(64), 0, 'restore', 4), /CHECK constraint failed/i,
      'only a publish may enter the history, because a restore never leaves the draft slot');
    assert.throws(() => insertRevision.run('page-1', 0, '{}', 'c'.repeat(64), 0, 'publish', 4), /CHECK constraint failed/i);
    assert.throws(() => insertRevision.run('page-1', 2, '{}', 'c'.repeat(64), -1, 'publish', 4), /CHECK constraint failed/i);
    insertRevision.run('page-1', 2, '{"blocks":[]}', 'd'.repeat(64), 0, 'publish', 5);
    assert.deepEqual(db.prepare('SELECT revision, source FROM studio_revisions WHERE page_id = ? ORDER BY revision').all('page-1')
      .map((row) => row.revision + ':' + row.source), ['1:publish', '2:publish'],
      'the history is the ordered list of what was served');

    // 6. A retired page leaves its history readable, which is why page_id is not a foreign key.
    db.prepare('UPDATE studio_pages SET status = \'disabled\', published_doc = NULL, published_revision = NULL WHERE id = \'page-1\'').run();
    db.prepare('DELETE FROM studio_pages WHERE id = \'page-1\'').run();
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM studio_revisions WHERE page_id = ?').get('page-1').count, 2,
      'deleting a page must not erase the record of what was served');

    // 7. No gate moves: a studio row never writes the site mode, an operational switch or any commercial table.
    assert.equal(JSON.stringify(db.prepare('SELECT setting_key, setting_value FROM site_settings ORDER BY setting_key').all()), gatesBefore,
      '0019 must not add or change a site-mode or operational-switch row');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM entries').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM products').get().count, 0, 'a studio document is not a product');
  } finally {
    db.close();
  }
});

// 0020 gives the auction cycle its "failed" state. The invariant it has to hold at the database level, and not only in
// store code, is that an attempt is an intent and never money: it cannot be reopened once resolved, it cannot claim
// success without the capture it names, and it cannot be made to disappear while it is still outstanding.
test('0020 makes a payment attempt one-way and unable to assert money', async () => {
  const allNames = await migrationNames(storeUrl);
  const attemptObjects = [
    'auction_payment_attempts',
    'auction_payment_attempts_lot', 'auction_payment_attempts_pair',
    'auction_payment_attempts_one_way', 'auction_payment_attempts_resolved_needs_moment',
    'auction_payment_attempts_failed_needs_reason', 'auction_payment_attempts_succeeded_needs_capture',
    'auction_payment_attempts_undeletable'
  ];
  const db = new DatabaseSync(':memory:');
  const insertAttempt = (overrides = {}) => db.prepare(`INSERT INTO auction_payment_attempts(id, product_id, customer_id,
      participation_id, kind, state, amount_rial, provider, provider_reference, failure_reason, idempotency_key_hash,
      started_at, resolved_at)
    VALUES (@id, @product_id, @customer_id, @participation_id, @kind, @state, @amount_rial, @provider,
      @provider_reference, @failure_reason, @idempotency_key_hash, @started_at, @resolved_at)`)
    .run({ id: 'att-1', product_id: 'lot-1', customer_id: 'buyer-1', participation_id: 'part-1', kind: 'deposit',
      state: 'pending', amount_rial: 20000000, provider: 'zibal-sim', provider_reference: 'auth-9', failure_reason: null,
      idempotency_key_hash: 'a'.repeat(64), started_at: 1, resolved_at: null, ...overrides });
  try {
    await applyMigrations(db, storeUrl, allNames.filter((name) => name !== '0020_auction_payment_attempts.sql'));
    assert.equal(tableNames(db).has('auction_payment_attempts'), false, '0020 must be the only source of the attempt table');
    const before = storeSchema(db);
    const gatesBefore = JSON.stringify(db.prepare('SELECT setting_key, setting_value FROM site_settings ORDER BY setting_key').all());

    // 1. Additive and idempotent, with exactly its own objects.
    await applyMigrations(db, storeUrl, ['0020_auction_payment_attempts.sql']);
    const after = storeSchema(db);
    const beforeByName = new Map(before.map((row) => [row.name, row.sql]));
    const added = [];
    for (const row of after) {
      if (row.name.startsWith('sqlite_autoindex_')) continue;
      if (beforeByName.has(row.name)) {
        assert.equal(row.sql, beforeByName.get(row.name), `${row.name} must not be rewritten by 0020`);
      } else {
        added.push(row.name);
      }
    }
    assert.deepEqual(added.sort(), [...attemptObjects].sort(), '0020 must add exactly its own objects');
    await applyMigrations(db, storeUrl, ['0020_auction_payment_attempts.sql']);
    assert.deepEqual(storeSchema(db), after, 're-applying 0020 must be a no-op');

    // 2. Shape: an attempt holds no personal data and no balance, only what was asked for and what was decided.
    assert.deepEqual([...columnNames(db, 'auction_payment_attempts')].sort(), [
      'amount_rial', 'customer_id', 'failure_reason', 'id', 'idempotency_key_hash', 'kind', 'participation_id',
      'product_id', 'provider', 'provider_reference', 'resolved_at', 'started_at', 'state'
    ]);
    for (const column of columnNames(db, 'auction_payment_attempts')) {
      assert.equal(/email|phone|address|name|postal|city/.test(column), false,
        `auction_payment_attempts.${column} must not hold a contact field`);
    }

    // 3. Seed the minimum legal parent chain, fictional rows only.
    db.exec('PRAGMA foreign_keys = ON');
    db.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman,
      entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
      VALUES ('lot-1', 'lot-1', 'Lot', 'Copy', '[]', 'art-orbit', 100, 10, NULL, NULL, 'draft', 0, 0, 1, 1)`).run();
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at)
      VALUES ('buyer-1', 'buyer1@example.test', 'hash', 'active', 1, 1, NULL)`).run();
    db.prepare('INSERT INTO auction_tariffs(tariff_id, rules_json, fingerprint, created_at) VALUES (?, ?, ?, 1)')
      .run('tariff-1', '{}', 'c'.repeat(64));
    db.prepare(`INSERT INTO auction_participation(id, product_id, customer_id, tariff_id, status, deposit_status,
      entry_fee_rial, deposit_rial, joined_at, updated_at)
      VALUES ('part-1', 'lot-1', 'buyer-1', 'tariff-1', 'pending', 'none', 0, 0, 1, 1)`).run();
    const resolveAttempt = (id, state, extra = {}) => db.prepare('UPDATE auction_payment_attempts SET state = ?, failure_reason = ?, resolved_at = ? WHERE id = ?')
    .run(state, extra.reason ?? null, extra.resolvedAt === undefined ? 2 : extra.resolvedAt, id);

    // 4. Column constraints: kind, state, a positive amount, and only a digest of the caller's key.
    assert.throws(() => insertAttempt({ id: 'att-bad-kind', kind: 'shipping' }), /CHECK constraint failed/i);
    assert.throws(() => insertAttempt({ id: 'att-bad-state', state: 'retrying' }), /CHECK constraint failed/i);
    assert.throws(() => insertAttempt({ id: 'att-zero', amount_rial: 0 }), /CHECK constraint failed/i);
    assert.throws(() => insertAttempt({ id: 'att-short-key', idempotency_key_hash: 'abc' }), /CHECK constraint failed/i,
      'a stored key must be a full digest');
    assert.throws(() => insertAttempt({ id: 'att-upper-key', idempotency_key_hash: 'A'.repeat(64) }), /CHECK constraint failed/i);
    assert.throws(() => insertAttempt({ id: 'att-no-part', participation_id: 'part-missing' }), /FOREIGN KEY constraint failed/i,
      'an attempt belongs to a real entry');
    insertAttempt();
    insertAttempt({ id: 'att-2', kind: 'entry', amount_rial: 500000, idempotency_key_hash: 'b'.repeat(64) });
    assert.throws(() => insertAttempt({ id: 'att-dup-key', idempotency_key_hash: 'a'.repeat(64) }), /UNIQUE constraint failed/i,
      'one idempotency key opens one attempt');

    // 5. Money does not live here: writing an attempt leaves the ledger untouched, so a failed collection can never
    //    appear as a payment in a balance or a reconciliation.
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM settlement_ledger').get().count, 0);
    assert.equal(db.prepare('SELECT deposit_status FROM auction_participation WHERE id = ?').get('part-1').deposit_status, 'none',
      '0020 must not move the participation state by itself');

    // 6. Success is only a label on a capture that exists. With no ledger row, the attempt cannot claim it.
    assert.throws(() => resolveAttempt('att-1', 'failed', { reason: null }), /states why it failed/i);
    // 'abandoned' is the one closing that needs no other rule, so it isolates the requirement to stamp a moment.
    assert.throws(() => db.prepare("UPDATE auction_payment_attempts SET state = 'abandoned' WHERE id = 'att-1'").run(),
      /records the moment it resolved/i, 'a resolution carries its own moment');
    assert.throws(() => resolveAttempt('att-1', 'succeeded'), /can only succeed against the captured payment it names/i);
    // A capture of a different amount, or another kind, is not the payment this attempt named.
    db.prepare(`INSERT INTO settlement_ledger(id, product_id, customer_id, kind, direction, amount_rial,
      provider_reference, idempotency_key_hash, recorded_at)
      VALUES ('led-other', 'lot-1', 'buyer-1', 'deposit', 'capture', 18000000, 'auth-9', ?, 2)`).run('a'.repeat(64));
    assert.throws(() => resolveAttempt('att-1', 'succeeded'), /can only succeed against the captured payment it names/i);
    db.prepare('DELETE FROM settlement_ledger WHERE id = ?').run('led-other');
    db.prepare(`INSERT INTO settlement_ledger(id, product_id, customer_id, kind, direction, amount_rial,
      provider_reference, idempotency_key_hash, recorded_at)
      VALUES ('led-1', 'lot-1', 'buyer-1', 'deposit', 'capture', 20000000, 'auth-9', ?, 2)`).run('a'.repeat(64));
    resolveAttempt('att-1', 'succeeded');
    assert.equal(db.prepare('SELECT state, resolved_at FROM auction_payment_attempts WHERE id = ?').get('att-1').state, 'succeeded');

    // 7. One-way and undeletable, so the Owner's statement about a payment cannot be rewritten or lost.
    assert.throws(() => resolveAttempt('att-1', 'failed', { reason: 'changed my mind' }), /a resolved payment attempt is final/i);
    assert.throws(() => db.prepare("UPDATE auction_payment_attempts SET state = 'pending', resolved_at = NULL WHERE id = 'att-1'").run(),
      /a resolved payment attempt is final/i);
    assert.throws(() => db.prepare("UPDATE auction_payment_attempts SET failure_reason = 'x' WHERE id = 'att-1'").run(),
      /a resolved payment attempt is final/i, 'a resolved row cannot be edited around the state column either');
    assert.throws(() => db.prepare('DELETE FROM auction_payment_attempts WHERE id = ?').run('att-1'),
      /cannot be removed from the auction record/i);

    // 8. Abandoning needs no reason, and invents none.
    db.prepare("UPDATE auction_payment_attempts SET state = 'abandoned', resolved_at = 3 WHERE id = 'att-2'").run();
    assert.equal(db.prepare('SELECT state, failure_reason FROM auction_payment_attempts WHERE id = ?').get('att-2').failure_reason, null,
      'an abandoned attempt invents no reason');

    // 9. No gate moves and no other surface changes.
    assert.equal(JSON.stringify(db.prepare('SELECT setting_key, setting_value FROM site_settings ORDER BY setting_key').all()), gatesBefore,
      '0020 must not add or change a site-mode or operational-switch row');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM fulfilment_orders').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM studio_pages').get().count, 0);
  } finally {
    db.close();
  }
});

// 0021 is the media library, and the library is only a description: it records where a picture lives and what it is,
// never the picture. The invariants that have to hold in the schema rather than in store code are that the storage
// address is read off the digest so no caller-supplied string can become a path, that a row cannot be made to deny
// the bytes it names, that an image an artwork is still using cannot be dropped, and that no bucket is implied.
test('0021 describes an image without ever holding one', async () => {
  const allNames = await migrationNames(storeUrl);
  const mediaObjects = [
    'media_assets', 'media_product_links',
    'media_assets_added', 'media_product_links_product',
    'media_product_links_single_main', 'media_product_links_single_cover',
    'media_product_links_single_asset', 'media_product_links_gallery_order',
    'media_assets_object_key_is_derived', 'media_assets_moment_is_recorded', 'media_assets_bytes_are_final',
    'media_assets_revision_advances', 'media_assets_moment_moves_forward', 'media_assets_undeleted_while_in_use',
    'media_product_links_position_is_gallery_only', 'media_product_links_immutable'
  ];
  const db = new DatabaseSync(':memory:');
  const digest = (c) => c.repeat(64);
  const insertAsset = (overrides = {}) => db.prepare(`INSERT INTO media_assets(id, label, alt_en, alt_fa, format,
      byte_length, width_px, height_px, sha256, object_key, added_at, updated_at, revision)
    VALUES (@id, @label, @alt_en, @alt_fa, @format, @byte_length, @width_px, @height_px, @sha256,
      @object_key, @added_at, @updated_at, @revision)`)
    .run({ id: 'med-1', label: 'Orbit plate', alt_en: null, alt_fa: null, format: 'png', byte_length: 4096,
      width_px: 3840, height_px: 2160, sha256: digest('a'), object_key: 'media/' + digest('a') + '.png',
      added_at: 1, updated_at: 1, revision: 1, ...overrides });
  const insertLink = (overrides = {}) => db.prepare(`INSERT INTO media_product_links(id, asset_id, product_id, slot,
      position, created_at) VALUES (@id, @asset_id, @product_id, @slot, @position, @created_at)`)
    .run({ id: 'lnk-1', asset_id: 'med-1', product_id: 'lot-1', slot: 'main', position: 0, created_at: 1, ...overrides });
  try {
    await applyMigrations(db, storeUrl, allNames.filter((name) => name !== '0021_media_library.sql'));
    assert.equal(tableNames(db).has('media_assets'), false, '0021 must be the only source of the asset table');
    assert.equal(tableNames(db).has('media_product_links'), false, '0021 must be the only source of the link table');
    const before = storeSchema(db);
    const gatesBefore = JSON.stringify(db.prepare('SELECT setting_key, setting_value FROM site_settings ORDER BY setting_key').all());

    // 1. Additive and idempotent, with exactly its own objects.
    await applyMigrations(db, storeUrl, ['0021_media_library.sql']);
    const after = storeSchema(db);
    const beforeByName = new Map(before.map((row) => [row.name, row.sql]));
    const added = [];
    for (const row of after) {
      if (row.name.startsWith('sqlite_autoindex_')) continue;
      if (beforeByName.has(row.name)) {
        assert.equal(row.sql, beforeByName.get(row.name), `${row.name} must not be rewritten by 0021`);
      } else {
        added.push(row.name);
      }
    }
    assert.deepEqual(added.sort(), [...mediaObjects].sort(), '0021 must add exactly its own objects');
    assert.deepEqual([...indexNames(db)].filter((name) => name.startsWith('media_')).sort(), [
      'media_assets_added', 'media_product_links_gallery_order', 'media_product_links_product',
      'media_product_links_single_asset', 'media_product_links_single_cover', 'media_product_links_single_main'
    ], '0021 must declare exactly these indexes');
    await applyMigrations(db, storeUrl, ['0021_media_library.sql']);
    assert.deepEqual(storeSchema(db), after, 're-applying 0021 must be a no-op');

    // 2. Shape: nothing in either table can hold a file. The store names bytes it does not contain.
    assert.deepEqual([...columnNames(db, 'media_assets')].sort(), [
      'added_at', 'alt_en', 'alt_fa', 'byte_length', 'format', 'height_px', 'id', 'label', 'object_key', 'revision',
      'sha256', 'updated_at', 'width_px'
    ]);
    assert.deepEqual([...columnNames(db, 'media_product_links')].sort(),
      ['asset_id', 'created_at', 'id', 'position', 'product_id', 'slot']);
    for (const table of ['media_assets', 'media_product_links']) {
      for (const column of columnNames(db, table)) {
        assert.equal(/blob|_data|content|base64|payload|buffer|mimeType|mime/.test(column), false,
          `${table}.${column} must not claim to carry file contents`);
        assert.equal(/email|phone|address|postal|city|token|secret|key_json/.test(column), false,
          `${table}.${column} must not hold a contact or credential field`);
      }
      const decl = db.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get('table', table).sql;
      assert.equal(/BLOB/i.test(decl), false, `${table} must store no binary column`);
    }

    // 3. The object key is derived, so it cannot name somebody else's storage or become a path.
    insertAsset();
    assert.equal(db.prepare('SELECT object_key FROM media_assets WHERE id = ?').get('med-1').object_key,
      'media/' + digest('a') + '.png');
    assert.throws(() => insertAsset({ id: 'med-key', sha256: digest('b'), object_key: 'media/' + digest('c') + '.png' }),
      /the digest of the bytes it names/i, 'a key must be the digest it is filed under');
    assert.throws(() => insertAsset({ id: 'med-path', sha256: digest('b'), object_key: 'media/../../etc/passwd' }),
      /the digest of the bytes it names/i);
    assert.throws(() => insertAsset({ id: 'med-ext', format: 'jpeg', sha256: digest('b'), object_key: 'media/' + digest('b') + '.png' }),
      /the digest of the bytes it names/i, 'the extension follows the declared format');
    insertAsset({ id: 'med-jpg', format: 'jpeg', sha256: digest('b'), object_key: 'media/' + digest('b') + '.jpg' });
    assert.throws(() => insertAsset({ id: 'med-dup', label: 'Same picture, new label', sha256: digest('a'),
      object_key: 'media/' + digest('a') + '.png' }), /UNIQUE constraint failed/i,
      'a duplicate is the same bytes and therefore the same row');

    // 4. Only a picture the project can show, at a size the platform can serve. Each case carries its own digest so
    //    the rejection being observed is the one named.
    const keyed = (c, format = 'png') => ({ sha256: digest(c), object_key: 'media/' + digest(c) + '.' + (format === 'jpeg' ? 'jpg' : format) });
    assert.throws(() => insertAsset({ id: 'med-gif', format: 'gif', ...keyed('d', 'gif') }),
      /CHECK constraint failed/i, 'an unfathomable format is not filed');
    assert.throws(() => insertAsset({ id: 'med-huge', byte_length: 26214401, ...keyed('e') }),
      /CHECK constraint failed/i);
    assert.throws(() => insertAsset({ id: 'med-edge', width_px: 8193, ...keyed('f') }),
      /CHECK constraint failed/i);
    assert.throws(() => insertAsset({ id: 'med-dense', width_px: 8000, height_px: 5100, ...keyed('0') }),
      /CHECK constraint failed/i, 'dimensions within each cap can still be an unreasonable canvas');
    assert.throws(() => insertAsset({ id: 'med-long', label: 'x'.repeat(81), ...keyed('1') }),
      /CHECK constraint failed/i, 'a label has a length');
    assert.throws(() => insertAsset({ id: 'med-upper', sha256: 'A'.repeat(64), object_key: 'media/' + 'A'.repeat(64) + '.png' }),
      /CHECK constraint failed/i, 'a digest is lowercase hex');
    assert.throws(() => insertAsset({ id: 'med-time', added_at: 300, updated_at: 200, ...keyed('2') }),
      /cannot be updated before it was added/i);
    insertAsset({ id: 'med-3', ...keyed('c', 'webp'), format: 'webp' });

    // 5. What the row says about the file is a claim about bytes that do not change, so it cannot be rewritten in
    //    place even by a writer that obeys the revision rule.
    assert.throws(() => db.prepare('UPDATE media_assets SET sha256 = ?, object_key = ?, revision = revision + 1, updated_at = 900 WHERE id = ?')
      .run(digest('e'), 'media/' + digest('e') + '.png', 'med-1'), /cannot be rewritten in place/i);
    assert.throws(() => db.prepare('UPDATE media_assets SET width_px = ?, revision = revision + 1, updated_at = 900 WHERE id = ?')
      .run(1024, 'med-1'), /cannot be rewritten in place/i);
    assert.throws(() => db.prepare('UPDATE media_assets SET format = ?, revision = revision + 1, updated_at = 900 WHERE id = ?')
      .run('webp', 'med-1'), /cannot be rewritten in place/i);
    assert.throws(() => db.prepare('UPDATE media_assets SET added_at = ?, revision = revision + 1, updated_at = 900 WHERE id = ?')
      .run(2, 'med-1'), /cannot be rewritten in place/i);

    // 6. The Owner's own words (label, alt text) are editable, versioned, and only forward.
    assert.throws(() => db.prepare("UPDATE media_assets SET label = 'Renamed', updated_at = 900 WHERE id = 'med-1'").run(),
      /advances its revision by exactly one/i, 'an edit without its version bump is a stale window overwriting a newer one');
    assert.throws(() => db.prepare("UPDATE media_assets SET label = 'Renamed', updated_at = 900, revision = revision + 2 WHERE id = 'med-1'").run(),
      /advances its revision by exactly one/i);
    assert.throws(() => db.prepare("UPDATE media_assets SET label = 'Renamed', updated_at = 0, revision = revision + 1 WHERE id = 'med-1'").run(),
      /cannot be back-stamped/i);
    db.prepare("UPDATE media_assets SET label = 'Renamed', alt_fa = 'مدار', updated_at = 900, revision = revision + 1 WHERE id = 'med-1'").run();
    assert.deepEqual({ ...db.prepare('SELECT label, alt_fa, revision, updated_at FROM media_assets WHERE id = ?').get('med-1') },
      { label: 'Renamed', alt_fa: 'مدار', revision: 2, updated_at: 900 });

    // 7. One main, one cover, one slot per picture per artwork, and a gallery that is actually ordered.
    db.exec('PRAGMA foreign_keys = ON');
    db.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman,
      entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
      VALUES ('lot-1', 'lot-1', 'Lot', 'Copy', '[]', 'art-orbit', 100, 10, NULL, NULL, 'draft', 0, 0, 1, 1)`).run();
    db.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman,
      entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
      VALUES ('lot-2', 'lot-2', 'Lot two', 'Copy', '[]', 'art-fold', 100, 10, NULL, NULL, 'draft', 0, 0, 1, 1)`).run();
    insertLink();
    assert.throws(() => insertLink({ id: 'lnk-main2', asset_id: 'med-jpg' }), /UNIQUE constraint failed/i,
      'an artwork has one main image');
    insertLink({ id: 'lnk-cover', asset_id: 'med-jpg', slot: 'cover' });
    assert.throws(() => insertLink({ id: 'lnk-again', slot: 'gallery' }), /UNIQUE constraint failed/i,
      'one picture occupies one slot per artwork');
    assert.throws(() => insertLink({ id: 'lnk-pos', product_id: 'lot-2', asset_id: 'med-3', slot: 'cover', position: 1 }),
      /only gallery images carry a position/i);
    insertLink({ id: 'lnk-g0', product_id: 'lot-2', slot: 'gallery', position: 0 });
    assert.throws(() => insertLink({ id: 'lnk-g0b', asset_id: 'med-jpg', product_id: 'lot-2', slot: 'gallery', position: 0 }),
      /UNIQUE constraint failed/i, 'two gallery images cannot share a position');
    insertLink({ id: 'lnk-g1', asset_id: 'med-jpg', product_id: 'lot-2', slot: 'gallery', position: 1 });
    assert.throws(() => insertLink({ id: 'lnk-g9', product_id: 'lot-2', asset_id: 'med-3', slot: 'gallery', position: 25 }),
      /CHECK constraint failed/i, 'the gallery has a bound');
    assert.throws(() => insertLink({ id: 'lnk-bad-asset', asset_id: 'med-nope', product_id: 'lot-2', slot: 'cover' }),
      /FOREIGN KEY constraint failed/i, 'a link names a real image');
    assert.throws(() => insertLink({ id: 'lnk-bad-lot', product_id: 'lot-nope', asset_id: 'med-3', slot: 'cover' }), /FOREIGN KEY constraint failed/i,
      'a link names a real artwork');
    assert.throws(() => db.prepare("UPDATE media_product_links SET slot = 'gallery' WHERE id = 'lnk-1'").run(),
      /replaced rather than rewritten/i, 'a join row is a decision, not a draft');

    // 8. Dependency-aware removal: detaching a join row is allowed and is the only way in, and an artwork's deletion
    //    never eats the library.
    assert.throws(() => db.prepare('DELETE FROM media_assets WHERE id = ?').run('med-1'),
      /must be detached first/i);
    db.prepare('DELETE FROM media_product_links WHERE id = ?').run('lnk-1');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM media_assets WHERE id = ?').get('med-1').count, 1,
      'detaching one link leaves the description of the file in place');
    assert.throws(() => db.prepare('DELETE FROM media_assets WHERE id = ?').run('med-1'),
      /must be detached first/i, 'another artwork still names this picture');
    db.prepare('DELETE FROM media_product_links WHERE asset_id = ?').run('med-1');
    db.prepare('DELETE FROM media_assets WHERE id = ?').run('med-1');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM media_assets WHERE id = ?').get('med-1').count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM media_product_links WHERE asset_id = ?').get('med-1').count, 0);
    db.prepare('DELETE FROM products WHERE id = ?').run('lot-2');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM media_product_links WHERE product_id = ?').get('lot-2').count, 0,
      'deleting an artwork detaches its images');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM media_assets WHERE id = ?').get('med-jpg').count, 1,
      'deleting an artwork must not destroy the picture it used');
    assert.equal(tableNames(db).has('media_assets'), true, 'emptying a table must not remove the library');

    // 9. No gate moves and no other surface changes: the library is not a capability switch and seeds nothing.
    assert.equal(JSON.stringify(db.prepare('SELECT setting_key, setting_value FROM site_settings ORDER BY setting_key').all()), gatesBefore,
      '0021 must not add or change a site-mode or operational-switch row');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM site_settings WHERE setting_key LIKE 'media_%'").get().count, 0,
      '0021 must not invent a media switch');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM entries').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM gateway_payments').get().count, 0);
  } finally {
    db.close();
  }
});

// 0022 is the collection/category relation, and the rules that matter there are rules about sets rather than about
// text: a group must be filled before it goes live, a work carries one category, an order has one row per position,
// and a membership is replaced rather than edited. Each is a trigger, so a writer this file has never met still
// cannot get one of them wrong.
test('0022 relates works to groups without owning anything else', async () => {
  const allNames = await migrationNames(storeUrl);
  const groupObjects = [
    'work_groups', 'work_group_items', 'work_groups_list', 'work_group_items_group', 'work_group_items_product',
    'work_group_items_order', 'work_groups_created_as_draft', 'work_groups_published_needs_a_work',
    'work_groups_revision_advances', 'work_groups_moment_moves_forward', 'work_group_items_one_category_per_work',
    'work_group_items_replaced_not_rewritten'
  ];
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const insertProduct = (id, overrides = {}) => db.prepare(`INSERT INTO products(id, slug, title, description, specs_json,
      artwork_key, base_price_toman, entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
    VALUES (@id, @slug, @title, '', '[]', 'art-orbit', 100, 10, NULL, NULL, @status, @hidden, 0, 1, 1)`)
    .run({ id, slug: id, title: 'Work ' + id, status: 'open', hidden: 0, ...overrides });
  const insertGroup = (id, overrides = {}) => db.prepare(`INSERT INTO work_groups(id, kind, slug, title_fa, title_en,
      summary_fa, summary_en, status, position, created_at, updated_at, revision)
    VALUES (@id, @kind, @slug, @title_fa, @title_en, '', '', @status, @position, @created_at, @updated_at, @revision)`)
    .run({ id, kind: 'collection', slug: id, title_fa: 'مجموعه', title_en: 'Collection', status: 'draft',
      position: 0, created_at: 1, updated_at: 1, revision: 1, ...overrides });
  const insertItem = (groupId, productId, position, overrides = {}) => db.prepare(
    'INSERT INTO work_group_items(group_id, product_id, position, added_at) VALUES (?, ?, ?, ?)')
    .run(groupId, productId, position, overrides.addedAt || 1);
  try {
    await applyMigrations(db, storeUrl, allNames.filter((name) => name !== '0022_work_groups.sql'));
    assert.equal(tableNames(db).has('work_groups'), false, '0022 must be the only source of the group table');
    assert.equal(tableNames(db).has('work_group_items'), false, '0022 must be the only source of the membership table');
    const before = storeSchema(db);
    const gatesBefore = JSON.stringify(db.prepare('SELECT setting_key, setting_value FROM site_settings ORDER BY setting_key').all());
    insertProduct('w-1'); insertProduct('w-2'); insertProduct('w-hidden', { status: 'draft', hidden: 1 });

    await applyMigrations(db, storeUrl, ['0022_work_groups.sql']);
    const after = storeSchema(db);
    const beforeByName = new Map(before.map((row) => [row.name, row.sql]));
    const added = [];
    for (const row of after) {
      if (row.name.startsWith('sqlite_autoindex_')) continue;
      if (beforeByName.has(row.name)) {
        assert.equal(row.sql, beforeByName.get(row.name), `${row.name} must not be rewritten by 0022`);
      } else {
        added.push(row.name);
      }
    }
    assert.deepEqual(added.sort(), [...groupObjects].sort(), '0022 must add exactly its own objects');
    await applyMigrations(db, storeUrl, ['0022_work_groups.sql']);
    assert.deepEqual(storeSchema(db), after, 're-applying 0022 must be a no-op');

    // Shape: a group holds the Owner's words about their own works and nothing else. No price, no contact, no byte.
    assert.deepEqual([...columnNames(db, 'work_groups')].sort(), [
      'created_at', 'id', 'kind', 'position', 'revision', 'slug', 'status', 'summary_en', 'summary_fa',
      'title_en', 'title_fa', 'updated_at'
    ]);
    assert.deepEqual([...columnNames(db, 'work_group_items')].sort(), ['added_at', 'group_id', 'position', 'product_id']);
    for (const table of ['work_groups', 'work_group_items']) {
      for (const column of columnNames(db, table)) {
        assert.equal(/blob|_data|content|base64|payload|price|toman|rial|email|phone|address|postal|token|secret/.test(column), false,
          `${table}.${column} must not hold a price, a contact or a byte`);
      }
    }
    assert.throws(() => insertGroup('g-cap', { slug: 'X'.repeat(5) }), /CHECK constraint failed/i,
      'a public name is a lowercase slug, in the database as well as in the panel');

    // Publication: a group is filled, then published, and never the other way round.
    assert.throws(() => insertGroup('g-live', { status: 'published' }), /created as a draft/i);
    insertGroup('g-1');
    assert.throws(() => db.prepare("UPDATE work_groups SET status = 'published', revision = 2, updated_at = 2 WHERE id = 'g-1'").run(),
      /no works cannot be published/i);
    insertItem('g-1', 'w-1', 0);
    db.prepare("UPDATE work_groups SET status = 'published', revision = 2, updated_at = 2 WHERE id = 'g-1'").run();
    assert.equal(db.prepare('SELECT status FROM work_groups WHERE id = ?').get('g-1').status, 'published');

    // Optimistic locking, forward-only dating, and one row per position.
    assert.throws(() => db.prepare("UPDATE work_groups SET title_fa = 'سوم' WHERE id = 'g-1'").run(),
      /advances its revision by exactly one/i, 'a write that forgets the revision cannot slip past the collision check');
    db.prepare("UPDATE work_groups SET title_fa = 'سوم', revision = 3, updated_at = 3 WHERE id = 'g-1'").run();
    assert.throws(() => db.prepare('UPDATE work_groups SET revision = 4, updated_at = 2 WHERE id = ?').run('g-1'),
      /cannot be back-stamped/i);
    assert.throws(() => insertItem('g-1', 'w-2', 0), /UNIQUE constraint failed: work_group_items.group_id, work_group_items.position/i,
      'two works cannot claim one position');
    insertItem('g-1', 'w-2', 1);
    assert.throws(() => insertItem('g-1', 'w-2', 2), /UNIQUE constraint failed: work_group_items\.group_id, work_group_items\.product_id|UNIQUE constraint failed: work_group_items\.product_id, work_group_items\.group_id|UNIQUE constraint failed: work_group_items.group_id, work_group_items.product_id/i,
      'the same work is in a collection once');
    assert.throws(() => db.prepare('UPDATE work_group_items SET position = 5 WHERE group_id = ? AND product_id = ?').run('g-1', 'w-1'),
      /replaced rather than rewritten/i, 'a reorder replaces the set instead of editing rows');

    // One category per work, and a collection free to hold the same work many times over.
    insertGroup('g-c1', { kind: 'category', slug: 'g-c1', title_en: 'Oil' });
    insertGroup('g-c2', { kind: 'category', slug: 'g-c2', title_en: 'Minimal' });
    insertGroup('g-col', { kind: 'collection', slug: 'g-col', title_en: 'Winter' });
    insertItem('g-c1', 'w-1', 0);
    assert.throws(() => insertItem('g-c2', 'w-1', 0), /at most one category/i);
    // A work with no facet still takes one, and taking it is allowed again the moment the first one is released —
    // which is exactly the shape of replaceGroupWorks, a set removed and a set inserted.
    insertItem('g-c2', 'w-2', 0);
    db.prepare('DELETE FROM work_group_items WHERE group_id = ? AND product_id = ?').run('g-c1', 'w-1');
    insertItem('g-c2', 'w-1', 1);
    assert.throws(() => insertItem('g-c1', 'w-1', 0), /at most one category/i, 'the released slot is not a second category');
    db.prepare('DELETE FROM work_group_items WHERE group_id = ? AND product_id = ?').run('g-c2', 'w-1');
    insertItem('g-c1', 'w-1', 0);
    insertItem('g-col', 'w-1', 0);
    insertItem('g-col', 'w-2', 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM work_group_items WHERE group_id = ?').get('g-col').count, 2,
      'a work may sit in any number of curated collections');

    // Referential edges: membership follows the work and the group, and neither deletion reaches anything else.
    assert.throws(() => insertItem('g-col', 'w-nope', 2), /FOREIGN KEY constraint failed/i, 'a collection names a real work');
    assert.throws(() => insertItem('g-nope', 'w-1', 0), /FOREIGN KEY constraint failed/i, 'a membership names a real group');
    db.prepare('DELETE FROM products WHERE id = ?').run('w-2');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM work_group_items WHERE product_id = ?').get('w-2').count, 0,
      'deleting a work leaves the group with one fewer work');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM work_groups WHERE id = ?').get('g-col').count, 1,
      'deleting a work must not remove the collection it was in');
    db.prepare('DELETE FROM work_groups WHERE id = ?').run('g-1');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM work_group_items WHERE group_id = ?').get('g-1').count, 0,
      'removing a group removes only its own memberships');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM products').get().count, 2,
      'and removing a group touches no work');

    // 0022 moves no gate and seeds no row anywhere else.
    assert.equal(JSON.stringify(db.prepare('SELECT setting_key, setting_value FROM site_settings ORDER BY setting_key').all()), gatesBefore,
      '0022 must not add or change a site-mode or operational-switch row');
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM site_settings WHERE setting_key LIKE 'group%'").get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM audit_log').get().count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM customers').get().count, 0);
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

// The Owner's ruling of 2026-12-30 on migration 0024 removed its `PRAGMA` line and its `INSERT OR IGNORE` backfill and
// replaced both with a guard, because creating a row in Production is not authorized. These assertions are the standing
// form of that ruling: a later edit that reintroduces a write of any other kind fails here rather than in the window.
test('0024 moves the seven seeded switches to follow and cannot write anything else', async () => {
  const name = '0024_operational_switch_follow_site_mode.sql';
  const sql = await readFile(new URL(name, storeUrl), 'utf8');
  const body = sql.replace(/^\s*--.*$/gm, '');
  const keys = Object.values(OPS_SWITCHES);
  const settingsDump = (db) => db.prepare('SELECT setting_key, setting_value, updated_at FROM site_settings ORDER BY setting_key').all();

  // The seed inventory the Owner's ruling depends on, folded in from the ops-switches suite where it duplicated this file:
  // exactly these seven capability names, each stored key written by one and only one of the two seeding migrations, and
  // none of them seeded open. Without this, the guard below could pass on a set of rows the shipped code never names.
  assert.deepEqual(Object.keys(OPS_SWITCHES), [
    'customer_accounts', 'customer_registration', 'auction_participation', 'entry_intake',
    'online_payment', 'purchase_settlement', 'order_fulfillment'
  ]);
  assert.deepEqual(OPS_PANEL_NAMES.slice(), ['public_site', ...Object.keys(OPS_SWITCHES)]);
  const seeded = new Map();
  for (const file of ['0016_operational_switches.sql', '0023_operational_switch_entry_intake.sql']) {
    for (const match of (await readFile(new URL(file, storeUrl), 'utf8')).matchAll(/'(ops_\w+)',\s*'(\w+)'/g)) {
      assert.equal(seeded.has(match[1]), false, `${match[1]}: a stored key is seeded by exactly one migration`);
      seeded.set(match[1], match[2]);
    }
  }
  assert.deepEqual([...seeded.entries()].sort(), keys.map((key) => [key, 'false']).sort(),
    'every stored key is seeded once by the original migrations, and nothing is seeded open');

  assert.deepEqual((await migrationNames(storeUrl)).filter((file) => file.startsWith('0024')), [name], 'exactly one 0024 file exists');
  assert.match(body, /^\s*SELECT CASE/, 'the guard is the first statement');
  assert.match(body, /COUNT\(DISTINCT setting_key\)/, 'the guard rejects a duplicated key as well as a missing one');
  assert.equal((body.match(/COUNT\(\*\) FROM site_settings/g) || []).length, 2, 'the guard and the UPDATE each count the seven rows themselves');
  assert.match(body, /abs\(-9223372036854775808\)/, 'the guard aborts with the only conditional error plain SQLite offers without DDL');
  assert.match(body, /ZARBANG_0024_GUARD_FAIL/, 'the failing column names itself in the log');
  assert.equal(/\bpragma\b/i.test(body), false, 'the Owner ruled the PRAGMA line out of scope');
  for (const banned of ['insert', 'delete', 'create', 'drop', 'alter', 'begin', 'commit']) {
    assert.equal(new RegExp(`\\b${banned}\\b`, 'i').test(body), false, `0024 must not ${banned} anything`);
  }
  assert.equal((body.match(/\bUPDATE\b/gi) || []).length, 1, 'exactly one UPDATE statement');
  assert.equal(/UPDATE\s+(?!site_settings)/i.test(body), false, 'site_settings is the only assignment target');
  assert.equal(/\bsite_mode\b/i.test(body), false, 'the file never names the master switch, so it cannot move it');
  assert.deepEqual([...new Set([...body.matchAll(/'(ops_[a-z_]+)'/g)].map((match) => match[1]))].sort(), keys.slice().sort(),
    'the file names exactly the shipped switch keys, no more and no fewer');
  assert.match(body, /AND setting_value = 'false'/, 'only a row still holding the seeded value is converted, so a pin survives');

  const chain = (await migrationNames(storeUrl)).filter((file) => file !== name);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    await applyMigrations(db, storeUrl, chain);
    const seeded = db.prepare("SELECT setting_key, setting_value FROM site_settings WHERE setting_key LIKE 'ops_%' ORDER BY setting_key").all();
    assert.deepEqual(seeded.map((row) => `${row.setting_key}=${row.setting_value}`).sort(), keys.map((key) => `${key}=false`).sort(),
      'the chain reaches 0024 with every switch present once and still seeded false');
    db.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?)').run('site_mode', 'coming_soon', 1797506569415);
    const before = settingsDump(db);
    const writesBefore = db.prepare('SELECT total_changes() AS n').get().n;
    db.exec(sql);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n - writesBefore, 7, 'seven row-level writes, which is every existing row and nothing else');
    assert.deepEqual(settingsDump(db).filter((row) => row.setting_key.startsWith('ops_')).map((row) => `${row.setting_key}=${row.setting_value}@${row.updated_at}`).sort(),
      keys.map((key) => `${key}=follow@0`).sort(), 'all seven follow the site mode and a migration is not recorded as an Owner edit');
    assert.deepEqual(settingsDump(db).length, before.length, 'no row is created or destroyed');
    const modeRow = db.prepare("SELECT setting_value, updated_at FROM site_settings WHERE setting_key = 'site_mode'").get();
    assert.equal(`${modeRow.setting_value}@${modeRow.updated_at}`, 'coming_soon@1797506569415', 'the master switch keeps its value and its timestamp');
    const idempotentFrom = db.prepare('SELECT total_changes() AS n').get().n;
    db.exec(sql);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n - idempotentFrom, 0, 'applying the file a second time writes nothing');
  } finally { db.close(); }

  const broken = new DatabaseSync(':memory:');
  try {
    await applyMigrations(broken, storeUrl, chain);
    broken.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?)').run('site_mode', 'coming_soon', 1797506569415);
    broken.prepare('DELETE FROM site_settings WHERE setting_key = ?').run('ops_entry_intake');
    const beforeBroken = settingsDump(broken);
    const writesBeforeBroken = broken.prepare('SELECT total_changes() AS n').get().n;
    assert.throws(() => broken.exec(sql), /integer overflow/, 'a missing switch row stops the file instead of being papered over');
    assert.equal(broken.prepare('SELECT total_changes() AS n').get().n - writesBeforeBroken, 0, 'and it stops before writing a single row');
    assert.deepEqual(settingsDump(broken), beforeBroken, 'nothing else in the settings table moved');
    assert.deepEqual(broken.prepare("SELECT setting_key, setting_value FROM site_settings WHERE setting_key LIKE 'ops_%' ORDER BY setting_key")
      .all().map((row) => `${row.setting_key}=${row.setting_value}`).sort(),
      keys.filter((key) => key !== 'ops_entry_intake').sort().map((key) => `${key}=false`), 'the remaining six still carry the seeded value');
  } finally { broken.close(); }
});
