import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256 } from '../worker/src/security.js';
import worker from '../worker/src/index.js';

const sessionToken = 'mock-store-session-token';
const csrfToken = 'mock-store-csrf-token';
const sessionId = 'mock-store-session-id';

function product(id, overrides) {
  return Object.assign({
    id, slug: id, title: 'Product ' + id, description: '', specs_json: '[]', artwork_key: 'art-orbit',
    base_price_toman: 1000, entry_fee_toman: 200, opens_at: null, closes_at: null,
    status: 'open', hidden: 0, display_order: 0, created_at: 1, updated_at: 1
  }, overrides);
}

async function createStoreEnv() {
  const now = Date.now();
  const state = {
    session: {
      id: sessionId,
      token_hash: await sha256(sessionToken),
      csrf_hash: await sha256(csrfToken),
      created_at: now,
      last_seen_at: now,
      absolute_expires_at: now + 60 * 60 * 1000,
      revoked_at: null
    },
    products: [product('p1', { title: 'عینک', slug: 'glasses' }), product('p2', { title: 'ساعت' })],
    entries: [],
    testOrders: [],
    payments: [],
    duplicateSlug: false,
    audit: [],
    queries: [],
    summary: { products: 2, entries: 3, paid: 1, paidToman: 250000 }
  };

  function findTestOrder(id) {
    return state.testOrders.find((order) => order.id === id) || null;
  }

  async function first(sql, bindings) {
    if (sql.includes('FROM sessions WHERE token_hash')) {
      return bindings[0] === state.session.token_hash ? state.session : null;
    }
    if (sql.includes('FROM products WHERE hidden = 0')) return { count: state.summary.products };
    if (sql.includes('SELECT slug FROM products WHERE id = ?')) {
      const found = state.products.find((item) => item.id === bindings[0]);
      return found ? { slug: found.slug } : null;
    }
    if (sql.includes('FROM entries WHERE payment_status = \'paid\'')) return { count: state.summary.paid };
    if (sql.includes('FROM gateway_payments WHERE status = \'paid\'')) return { sum: state.summary.paidToman };
    if (sql.includes('SELECT count(*) AS count FROM entries WHERE product_id')) {
      return { count: state.entries.filter((entry) => entry.product_id === bindings[0]).length };
    }
    if (sql.includes('count(*) AS count FROM test_payment_orders WHERE product_id')) {
      return { count: state.testOrders.filter((order) => order.product_id === bindings[0]).length };
    }
    if (sql.includes('SELECT count(*) AS count FROM entries')) return { count: state.summary.entries };
    if (sql.includes('count(*) AS count FROM gateway_payments WHERE entry_id')) {
      return { count: state.payments.filter((payment) => payment.entry_id === bindings[0]).length };
    }
    if (sql.includes('SELECT id FROM entries WHERE id = ?')) {
      return state.entries.find((entry) => entry.id === bindings[0]) || null;
    }
    if (sql.includes('COUNT(*) AS total') && sql.includes('FROM test_payment_orders')) {
      const statusMatch = sql.includes('o.status = ?') ? bindings[0] : '';
      return { total: state.testOrders.filter((order) => !statusMatch || order.status === statusMatch).length };
    }
    if (sql.includes('COUNT(*) AS total') && sql.includes('FROM entries AS e')) return { total: state.entries.length };
    if (sql.includes('WHERE o.id = ?')) return findTestOrder(bindings[0]);
    if (sql.includes('WHERE e.id = ?')) {
      const entry = state.entries.find((item) => item.id === bindings[0]);
      return entry ? entry.detail : null;
    }
    throw new Error(`Unexpected store-test first() query: ${sql}`);
  }

  async function all(sql, bindings) {
    // Phase F1 reads the studio reverse index before a rename or a delete. This file tests the record guards, so the
    // studio answers "no page names this work" and the write proceeds to the constraint actually under test.
    if (sql.includes('FROM studio_pages')) return { results: [] };
    if (sql.includes('FROM test_payment_orders AS o JOIN products AS p')) {
      const statusMatch = sql.includes('o.status = ?') ? bindings[0] : '';
      return {
        results: state.testOrders
          .filter((order) => !statusMatch || order.status === statusMatch)
          .map((order) => ({
            id: order.id, product_id: order.product_id, product_title: order.product_title,
            amount_toman: order.amount_toman, gateway_key: 'simulator', status: order.status,
            provider_reference: order.provider_reference, created_at: order.created_at, verified_at: order.verified_at
          }))
      };
    }
    if (sql.includes('SELECT e.id AS id')) {
      return { results: state.entries.map((entry) => entry.list) };
    }
    if (sql.includes('FROM gateway_payments WHERE entry_id = ?')) {
      return { results: state.payments.filter((payment) => payment.entry_id === bindings[0]) };
    }
    if (sql.includes('SELECT e.id, e.product_id, e.full_name')) {
      return {
        results: state.entries.map((entry) => ({
          id: entry.id, product_id: entry.product_id, full_name: entry.full_name,
          contact_method: entry.contact_method, entry_status: entry.entry_status,
          payment_status: entry.payment_status, payment_reference: entry.payment_reference,
          created_at: entry.created_at, product_slug: entry.product_slug, product_title: entry.product_title
        }))
      };
    }
    if (sql.includes('SELECT e.full_name, e.phone')) {
      // The export orders newest-first and asks for one row past its cap, so the mock honours both. Without the sort
      // and the slice, a test could not tell which rows the Worker chose to drop.
      const cap = Number((sql.match(/LIMIT (\d+)/) || [])[1] || Infinity);
      return {
        results: state.entries
          .slice()
          .sort((a, b) => b.created_at - a.created_at)
          .slice(0, cap)
          .map((entry) => ({
            full_name: entry.full_name, phone: entry.phone, contact_method: entry.contact_method,
            postal_address: 'address', postal_code: '12345', product_title: entry.product_title,
            entry_status: entry.entry_status, payment_status: entry.payment_status,
            created_at: entry.created_at, payment_reference: entry.payment_reference
          }))
      };
    }
    throw new Error(`Unexpected store-test all() query: ${sql}`);
  }

  async function run(sql, bindings) {
    if (sql.includes('INSERT INTO products')) {
      if (state.duplicateSlug) throw new Error('D1_ERROR: UNIQUE constraint failed: products.slug: SQLITE_CONSTRAINT');
      return { meta: { changes: 1 } };
    }
    if (sql.includes('UPDATE products SET slug')) {
      if (state.duplicateSlug) throw new Error('D1_ERROR: UNIQUE constraint failed: products.slug: SQLITE_CONSTRAINT');
      return { meta: { changes: 1 } };
    }
    if (sql.includes('DELETE FROM products')) return { meta: { changes: 1 } };
    if (sql.includes('UPDATE entries SET entry_status')) {
      const entry = state.entries.find((item) => item.id === bindings[1]);
      if (!entry) return { meta: { changes: 0 } };
      entry.entry_status = bindings[0];
      return { meta: { changes: 1 } };
    }
    if (sql.includes('DELETE FROM idempotency_keys')) return { meta: { changes: 1 } };
    if (sql.includes('DELETE FROM entries')) {
      state.entries = state.entries.filter((entry) => entry.id !== bindings[0]);
      return { meta: { changes: 1 } };
    }
    if (sql.includes('INSERT INTO audit_log')) {
      state.audit.push({ action: bindings[0], entityType: bindings[1], entityId: bindings[2] });
      return { meta: { changes: 1 } };
    }
    if (sql.includes('UPDATE sessions SET last_seen_at')) return { meta: { changes: 1 } };
    if (sql.includes('UPDATE sessions SET revoked_at')) { state.session.revoked_at = bindings[0]; return { meta: { changes: 1 } }; }
    throw new Error(`Unexpected store-test run() query: ${sql}`);
  }

  const env = {
    DB: {
      prepare(sql) {
        state.queries.push(sql);
        return {
          sql,
          bindings: [],
          bind(...bindings) { this.bindings = bindings; return this; },
          async first() { return first(sql, this.bindings); },
          async all() { return all(sql, this.bindings); },
          async run() { return run(sql, this.bindings); }
        };
      },
      async batch(statements) {
        const results = [];
        for (const statement of statements) results.push(await run(statement.sql, statement.bindings));
        return results;
      }
    }
  };
  return { env, state };
}

function request(path, { method = 'GET', body, origin = 'https://zarbang.test', csrf = true } = {}) {
  const headers = {
    Cookie: `__Host-zarbang_session=${sessionToken}; __Host-zarbang_csrf=${csrfToken}`,
    'Content-Type': 'application/json'
  };
  if (origin) headers.Origin = origin;
  if (csrf) headers['X-CSRF-Token'] = csrfToken;
  return new Request('https://zarbang.test' + path, {
    method,
    headers,
    body: method === 'GET' ? undefined : JSON.stringify(body || {})
  });
}

function productBody(slug) {
  return { title: 'محصول آزمایشی', slug: slug || 'test-product', basePriceToman: 1000, entryFeeToman: 200, status: 'open' };
}

test('duplicate product slugs return a clear 409 instead of a generic server error', async () => {
  const { env, state } = await createStoreEnv();
  state.duplicateSlug = true;

  const created = await worker.fetch(request('/api/admin/products', { method: 'POST', body: productBody('glasses') }), env);
  assert.equal(created.status, 409);
  assert.deepEqual(await created.json(), { error: 'This slug is already in use' });

  const updated = await worker.fetch(request('/api/admin/products/p1', { method: 'PUT', body: productBody('taken-slug') }), env);
  assert.equal(updated.status, 409);
  assert.deepEqual(await updated.json(), { error: 'This slug is already in use' });
  assert.deepEqual(state.audit, [], 'a rejected write must not create audit records');
});

test('product deletion is blocked while related records exist and succeeds only when clean', async () => {
  const { env, state } = await createStoreEnv();
  state.entries.push({
    id: 'e1', product_id: 'p1', full_name: 'شرکت‌کننده', phone: '+989120000000', contact_method: 'phone',
    entry_status: 'active', payment_status: 'pending', payment_reference: null, created_at: 10,
    product_slug: 'glasses', product_title: 'عینک'
  });

  const blockedByEntries = await worker.fetch(request('/api/admin/products/p1', { method: 'DELETE' }), env);
  assert.equal(blockedByEntries.status, 409);
  assert.match((await blockedByEntries.json()).error, /entries/);

  state.testOrders.push({
    id: 'sim1', product_id: 'p2', product_title: 'ساعت', amount_toman: 200, gateway_key: 'simulator',
    status: 'paid', provider_reference: 'SIM-sim1', created_at: 11, verified_at: 12
  });
  const blockedBySimulator = await worker.fetch(request('/api/admin/products/p2', { method: 'DELETE' }), env);
  assert.equal(blockedBySimulator.status, 409);
  assert.match((await blockedBySimulator.json()).error, /test payment/);

  state.products.push(product('p3', { title: 'پاک' }));
  const removed = await worker.fetch(request('/api/admin/products/p3', { method: 'DELETE' }), env);
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { ok: true });
  assert.deepEqual(state.audit.map((event) => event.action), ['product.delete']);
});

test('simulator orders are served from their real source and clearly marked as simulated', async () => {
  const { env, state } = await createStoreEnv();
  state.testOrders.push(
    { id: 'sim_paid_1', product_id: 'p1', product_title: 'عینک', amount_toman: 200, gateway_key: 'simulator', status: 'paid', provider_reference: 'SIM-sim_paid_1', created_at: 20, verified_at: 21 },
    { id: 'sim_pending_1', product_id: 'p1', product_title: 'عینک', amount_toman: 200, gateway_key: 'simulator', status: 'pending', provider_reference: 'SIM-sim_pending_1', created_at: 10, verified_at: null }
  );

  const filtered = await worker.fetch(request('/api/admin/orders?gateway=simulator&status=paid'), env);
  assert.equal(filtered.status, 200);
  const data = await filtered.json();
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].id, 'sim_paid_1');
  assert.equal(data.items[0].simulated, true);
  assert.equal(data.items[0].gateway_key, 'simulator');
  assert.equal(data.items[0].payment_status, 'paid');
  assert.equal(data.items[0].participant_name, null, 'simulator orders never carry personal data');
  assert.deepEqual(data.pagination, { page: 1, limit: 20, total: 1, total_pages: 1 });
  assert.ok(state.queries.some((sql) => sql.includes('FROM test_payment_orders AS o JOIN products AS p')));

  const refunded = await worker.fetch(request('/api/admin/orders?gateway=simulator&status=refunded'), env);
  assert.equal(refunded.status, 200);
  assert.deepEqual((await refunded.json()).items, [], 'simulator orders cannot be refunded');

  const invalid = await worker.fetch(request('/api/admin/orders?gateway=paypal'), env);
  assert.equal(invalid.status, 400);
});

test('real order list filters gateway and reference across every attempt', async () => {
  const { env, state } = await createStoreEnv();
  state.entries.push({
    id: 'e1', product_id: 'p1', full_name: 'شرکت‌کننده', phone: '+989120000000', contact_method: 'phone',
    entry_status: 'active', payment_status: 'paid', payment_reference: null, created_at: 30,
    product_slug: 'glasses', product_title: 'عینک',
    list: {
      id: 'e1', product_id: 'p1', product_title: 'عینک', participant_name: 'شرکت‌کننده', payment_status: 'paid',
      amount_toman: 200, gateway_key: 'zibal', attempt_status: 'paid', provider_reference: 'ZB-1',
      attempt_created_at: 30, created_at: 30
    }
  });

  const listed = await worker.fetch(request('/api/admin/orders?gateway=zibal&q=ZB-1'), env);
  assert.equal(listed.status, 200);
  const data = await listed.json();
  assert.equal(data.items[0].simulated, false);
  assert.equal(data.items[0].payment_status, 'paid');

  const listQuery = state.queries.find((sql) => sql.includes('SELECT e.id AS id'));
  assert.match(listQuery, /EXISTS \(SELECT 1 FROM gateway_payments AS g WHERE g\.entry_id = e\.id AND g\.gateway_key = \?\)/);
  assert.match(listQuery, /EXISTS \(SELECT 1 FROM gateway_payments AS g2 WHERE g2\.entry_id = e\.id/);
  assert.doesNotMatch(listQuery, /AND gp\.gateway_key = \?/, 'gateway filtering must not be limited to the latest attempt');
});

test('order detail returns every supported attempt field and simulator details', async () => {
  const { env, state } = await createStoreEnv();
  state.entries.push({
    id: 'e1', product_id: 'p1', full_name: 'شرکت‌کننده', phone: '+989121234567', contact_method: 'phone',
    entry_status: 'active', payment_status: 'pending', payment_reference: null, created_at: 40,
    product_slug: 'glasses', product_title: 'عینک',
    detail: {
      id: 'e1', product_id: 'p1', product_title: 'عینک', participant_name: 'شرکت‌کننده', phone: '+989121234567',
      contact_method: 'phone', payment_status: 'pending', entry_status: 'active', amount_toman: 200,
      gateway_key: 'zibal', provider_reference: 'ZB-9', created_at: 40
    }
  });
  state.payments.push({
    id: 'gp1', entry_id: 'e1', gateway_key: 'zibal', amount_toman: 200, status: 'pending', provider_reference: 'ZB-9',
    attempt_no: 2, provider_result_code: -1, provider_status: 0, failure_code: 'provider_unavailable',
    verification_attempts: 3, callback_received_at: 41, created_at: 40, verified_at: null, updated_at: 42
  });
  state.testOrders.push({
    id: 'sim_detail_1', product_id: 'p1', product_title: 'عینک', amount_toman: 200, gateway_key: 'simulator',
    status: 'paid', provider_reference: 'SIM-sim_detail_1', created_at: 50, verified_at: 51
  });

  const real = await worker.fetch(request('/api/admin/orders/e1'), env);
  assert.equal(real.status, 200);
  const realData = await real.json();
  assert.equal(realData.order.simulated, false);
  assert.equal(realData.order.phone, undefined);
  assert.match(realData.order.phone_masked, /4567$/);
  assert.doesNotMatch(realData.order.phone_masked, /9121234/);
  assert.equal(realData.attempts[0].attempt_no, 2);
  assert.equal(realData.attempts[0].failure_code, 'provider_unavailable');
  assert.equal(realData.attempts[0].callback_received_at, 41);
  const attemptQuery = state.queries.find((sql) => sql.includes('FROM gateway_payments WHERE entry_id = ?'));
  for (const field of ['attempt_no', 'provider_result_code', 'provider_status', 'failure_code', 'verification_attempts', 'callback_received_at']) {
    assert.match(attemptQuery, new RegExp(`\\b${field}\\b`));
  }

  const simulated = await worker.fetch(request('/api/admin/orders/sim_detail_1'), env);
  assert.equal(simulated.status, 200);
  const simulatedData = await simulated.json();
  assert.equal(simulatedData.simulated, true);
  assert.equal(simulatedData.order.simulated, true);
  assert.equal(simulatedData.order.phone_masked, null);
  assert.deepEqual(simulatedData.attempts, []);

  const missing = await worker.fetch(request('/api/admin/orders/does-not-exist'), env);
  assert.equal(missing.status, 404);
});

test('participant list omits unused personal fields and CSV applies the payment filter', async () => {
  const { env, state } = await createStoreEnv();
  state.entries.push({
    id: 'e1', product_id: 'p1', full_name: 'شرکت‌کننده', phone: '+989120000000', contact_method: 'phone',
    entry_status: 'active', payment_status: 'paid', payment_reference: 'ZB-1', created_at: 60,
    product_slug: 'glasses', product_title: 'عینک'
  });

  const listed = await worker.fetch(request('/api/admin/entries?payment=paid'), env);
  assert.equal(listed.status, 200);
  const entryQuery = state.queries.find((sql) => sql.includes('SELECT e.id, e.product_id, e.full_name'));
  assert.ok(entryQuery);
  assert.doesNotMatch(entryQuery, /\be\.phone\b/);
  assert.doesNotMatch(entryQuery, /\be\.postal_address\b/);
  assert.doesNotMatch(entryQuery, /\be\.postal_code\b/);
  assert.match(entryQuery, /e\.contact_method/);

  const csv = await worker.fetch(request('/api/admin/entries.csv?payment=paid&status=active'), env);
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('Content-Type'), /text\/csv/);
  const csvQuery = state.queries.find((sql) => sql.includes('SELECT e.full_name, e.phone'));
  assert.match(csvQuery, /e\.payment_status=\?/);
  assert.match(csvQuery, /e\.entry_status=\?/);
  const text = await csv.text();
  assert.match(text, /شرکت‌کننده/);

  const invalid = await worker.fetch(request('/api/admin/entries.csv?payment=bogus'), env);
  assert.equal(invalid.status, 400);
});

// Audit item 11. The export silently stopped at five thousand rows, so a file from a busy lot looked exactly like a
// complete one. The cap stays — it is what bounds the Worker's memory — but it is now reported.
function seedEntries(state, count) {
  for (let i = 1; i <= count; i += 1) {
    state.entries.push({
      id: 'e' + i, product_id: 'p1', full_name: 'شرکت‌کننده ' + i, phone: '+98912000000' + i, contact_method: 'phone',
      entry_status: 'active', payment_status: 'paid', payment_reference: 'ZB-' + i, created_at: i,
      product_slug: 'glasses', product_title: 'عینک'
    });
  }
}

// The byte-order mark and CRLF joins are what make the file open correctly in a spreadsheet, so every case below
// reads the bytes back the way Excel would rather than as plain text.
async function csvDataRows(response) {
  const bytes = new Uint8Array(await response.arrayBuffer());
  // Response.text() removes a leading BOM as part of UTF-8 decoding, so the mark a spreadsheet relies on is checked
  // in the bytes themselves rather than in the decoded string.
  assert.deepEqual(Array.from(bytes.slice(0, 3)), [0xEF, 0xBB, 0xBF], 'the export keeps the byte-order mark');
  return new TextDecoder().decode(bytes).split('\r\n').slice(1);
}

test('an export below the row cap reports that nothing was truncated', async () => {
  const { env, state } = await createStoreEnv();
  seedEntries(state, 3);
  const csv = await worker.fetch(request('/api/admin/entries.csv'), env);
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get('X-Export-Limit'), '5000');
  assert.equal(csv.headers.get('X-Export-Truncated'), 'false');
  assert.equal(csv.headers.get('Content-Disposition'), 'attachment; filename="zarbang-entries.csv"');
  assert.equal((await csvDataRows(csv)).length, 3);
});

test('an export of exactly the cap is not reported as truncated', async () => {
  const { env, state } = await createStoreEnv();
  seedEntries(state, 5000);
  const csv = await worker.fetch(request('/api/admin/entries.csv'), env);
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get('X-Export-Truncated'), 'false');
  assert.equal((await csvDataRows(csv)).length, 5000);
});

test('an export past the cap keeps the newest rows and says so in its headers', async () => {
  const { env, state } = await createStoreEnv();
  seedEntries(state, 5002);
  const csv = await worker.fetch(request('/api/admin/entries.csv'), env);
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get('X-Export-Truncated'), 'true');
  assert.equal(csv.headers.get('X-Export-Limit'), '5000');
  const rows = await csvDataRows(csv);
  assert.equal(rows.length, 5000);
  // Every cell is quoted, so the last column is matched as a quoted value rather than as bare text.
  const exported = (reference) => rows.some((row) => row.endsWith(',"' + reference + '"'));
  assert.ok(exported('ZB-5002'), 'the newest row is exported');
  assert.ok(exported('ZB-3'), 'the row at the cap boundary is exported');
  assert.ok(!exported('ZB-2'), 'the rows dropped past the cap are the oldest ones');
  const csvQuery = state.queries.find((sql) => sql.includes('SELECT e.full_name, e.phone'));
  assert.match(csvQuery, /LIMIT 5001/, 'the query asks for one row past the cap so truncation is provable');
});

test('participant status changes and deletion keep related records consistent', async () => {
  const { env, state } = await createStoreEnv();
  state.entries.push({
    id: 'e1', product_id: 'p1', full_name: 'شرکت‌کننده', phone: '+989120000000', contact_method: 'phone',
    entry_status: 'active', payment_status: 'pending', payment_reference: null, created_at: 70,
    product_slug: 'glasses', product_title: 'عینک'
  });

  const cancelled = await worker.fetch(request('/api/admin/entries/e1', { method: 'PATCH', body: { status: 'cancelled' } }), env);
  assert.equal(cancelled.status, 200);
  assert.equal(state.entries[0].entry_status, 'cancelled');
  assert.deepEqual(state.audit.map((event) => event.action), ['entry.status.update']);

  const invalid = await worker.fetch(request('/api/admin/entries/e1', { method: 'PATCH', body: { status: 'deleted' } }), env);
  assert.equal(invalid.status, 400);

  const removed = await worker.fetch(request('/api/admin/entries/e1', { method: 'DELETE' }), env);
  assert.equal(removed.status, 200);
  assert.equal(state.entries.length, 0);
  assert.ok(state.queries.some((sql) => sql.includes('DELETE FROM idempotency_keys')), 'idempotency records must be removed with the entry');
  assert.deepEqual(state.audit.map((event) => event.action), ['entry.status.update', 'entry.delete']);

  state.entries.push({
    id: 'e2', product_id: 'p1', full_name: 'دیگری', phone: '+989120000001', contact_method: 'phone',
    entry_status: 'active', payment_status: 'paid', payment_reference: 'ZB-2', created_at: 71,
    product_slug: 'glasses', product_title: 'عینک'
  });
  state.payments.push({ id: 'gp2', entry_id: 'e2', status: 'paid' });
  const blocked = await worker.fetch(request('/api/admin/entries/e2', { method: 'DELETE' }), env);
  assert.equal(blocked.status, 409);
  assert.equal(state.entries.length, 1, 'paid entries must never be deleted');
});

test('dashboard summary separates paid entries, paid totals and test orders', async () => {
  const { env, state } = await createStoreEnv();
  const response = await worker.fetch(request('/api/admin/summary'), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { products: 2, entries: 3, paid: 1, paidToman: 250000 });
  const paidEntriesSql = state.queries.find((sql) => sql.includes('FROM entries WHERE payment_status'));
  assert.ok(paidEntriesSql);
  assert.doesNotMatch(paidEntriesSql, /JOIN gateway_payments/, 'counting paid entries must not multiply rows through payment joins');
  const paidSumSql = state.queries.find((sql) => sql.includes('FROM gateway_payments WHERE status'));
  assert.ok(paidSumSql);
});
