// Phase F5: the Owner's activity report.
//
// The audit trail is the one read this admin already had and never showed. `worker/src/audit.js` has carried a fixed
// vocabulary of actions since the first security round, every mutation in every panel writes into it, and
// GET /api/admin/audit has answered with those rows — for a panel that did not exist. So this round is not a new data
// model: it is the missing consumer, plus the one thing the route owed anyway, an honest statement of its own window.
//
// What these tests hold fixed: the trail is an Owner read and nothing else, it is bounded and says so, it carries
// opaque ids rather than the personal data the actions were about, and the panel names every action the writer can
// actually emit — an unlabelled action would render as a raw English string inside a Persian report.
//
// Local evidence only: in-memory SQLite from the real store migrations, no network, no deployed D1, no publish, no push.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker/src/index.js';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { createSession } from '../worker/src/auth.js';
import { audit, AUDIT_READ_LIMIT } from '../worker/src/audit.js';

const root = 'https://zarbang.test';
const storeMigrationUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeMigrationNames = (await readdir(storeMigrationUrl)).filter((name) => name.endsWith('.sql')).sort();
const storeMigrationSql = new Map(await Promise.all(storeMigrationNames.map(async (name) =>
  [name, await readFile(new URL(name, storeMigrationUrl), 'utf8')])));

function createEnv() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const name of storeMigrationNames) db.exec(storeMigrationSql.get(name));
  return {
    db,
    env: {
      DB: createSqliteD1(db),
      HASH_KEY: 'reports-test-key-0123456789abcdef',
      CUSTOMER_PASSWORD_PEPPER: 'reports-test-pepper-0123456789abcdefg',
      PUBLIC_ORIGIN: root,
      ENVIRONMENT: 'local',
      CREDENTIAL_KEYS_JSON: JSON.stringify({ v1: 'Q29tcGxldGVseSBmYWtlIHJlcG9ydHMga2V5IHZhbHVl' }),
      ENCRYPTION_KEY_VERSION: 'v1',
      EMAIL_KEYS_JSON: JSON.stringify({ v1: 'Q29tcGxldGVseSBmYWtlIHJlcG9ydHMga2V5IHZhbHVl' }),
      EMAIL_KEY_VERSION: 'v1',
      EMAIL_MODE: 'stub',
      ASSETS: { fetch: async () => new Response('{"error":"Not found"}', { status: 404 }) }
    }
  };
}

async function call(path, env, { method = 'GET', session, origin = root, csrf } = {}) {
  const headers = { Origin: origin };
  if (session) headers.Cookie = '__Host-zarbang_session=' + session.token + '; __Host-zarbang_csrf=' + (csrf || session.csrf);
  if (csrf) headers['X-CSRF-Token'] = csrf;
  const response = await worker.fetch(new Request(root + path, { method, headers }), env);
  const text = await response.text();
  let payload;
  try { payload = JSON.parse(text); } catch (_) { payload = text; }
  return { status: response.status, payload, text, headers: response.headers };
}

const readTrail = (env, session) => call('/api/admin/audit', env, { session });

// ---------------------------------------------------------------- the read itself

test('the activity trail is an Owner read: anonymous is refused, and it is not a write surface', async () => {
  const { env } = createEnv();
  const session = await createSession(env);

  const anon = await call('/api/admin/audit', env);
  assert.equal(anon.status, 401, 'a visitor cannot read what the Owner did');
  assert.equal(anon.payload.error, 'Authentication required');

  const posted = await call('/api/admin/audit', env, { method: 'POST', session, csrf: session.csrf });
  assert.equal(posted.status, 404, 'the trail is read-only; there is no route to write an event through');

  const listed = await readTrail(env, session);
  assert.equal(listed.status, 200, listed.text);
  assert.equal(Array.isArray(listed.payload.events), true);
  assert.equal(listed.headers.get('Cache-Control'), 'no-store', 'an activity log is never a cacheable answer');
});

test('the trail reports its own window instead of implying it is the whole history', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  for (let i = 0; i < AUDIT_READ_LIMIT + 5; i += 1) await audit(env, 'settings.update', 'settings', 'set_' + i);

  const listed = await readTrail(env, session);
  assert.equal(listed.status, 200, listed.text);
  assert.equal(listed.payload.events.length, listed.payload.limit, 'the read never returns more than the limit it names');
  assert.equal(listed.payload.limit, AUDIT_READ_LIMIT, 'the window the route states is the one the writer shares');
  assert.equal(listed.payload.truncated, true, 'the events exist and only the window was read; the report has to know');
  assert.equal(listed.payload.events[0].entity_id, 'set_' + (AUDIT_READ_LIMIT + 4), 'newest first');
  assert.equal(listed.payload.events.some((row) => row.entity_id === 'set_0'), false, 'the oldest event is outside the window');

  const small = await createEnv();
  const smallSession = await createSession(small.env);
  await audit(small.env, 'settings.update', 'settings', 'set_only');
  const whole = await readTrail(small.env, smallSession);
  assert.equal(whole.payload.truncated, false, 'a trail that fits says so');
  assert.equal(whole.payload.events.length, 1);
  assert.deepEqual(Object.keys(whole.payload.events[0]).sort(), ['action', 'created_at', 'entity_id', 'entity_type', 'id', 'source']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n, AUDIT_READ_LIMIT + 5, 'the reads wrote nothing');
});

// The trail has two halves: `audit_log` for what the Owner did in this panel, and `customer_audit_logs` (migration
// 0007) for what an account did to itself. A report over only the first would show an Owner a half history and label
// it «تاریخچهٔ فعالیت».
test('the account half of the trail is merged into the same window, and every row says where it came from', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const now = Date.now();
  const client = db.prepare('INSERT INTO customer_audit_logs(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)');
  await audit(env, 'customer.status.update', 'customer', 'cus_merged');
  client.run('customer.login', 'customer', 'cus_merged', now + 2_000);
  client.run('customer.register', 'customer', 'cus_merged', now - 2_000);

  const listed = await readTrail(env, session);
  assert.equal(listed.status, 200, listed.text);
  assert.equal(listed.payload.accountAvailable, true);
  const merged = listed.payload.events.filter((row) => String(row.action).indexOf('customer.') === 0);
  assert.deepEqual(merged.map((row) => [row.action, row.source]),
    [['customer.login', 'account'], ['customer.status.update', 'panel'], ['customer.register', 'account']],
    'the two tables interleave by time, not by which table a row came from');
  assert.equal(listed.payload.events.filter((row) => row.source === 'panel').length, listed.payload.events.length - 2);

  // The window is one number across both tables, so a busy account side cannot push the Owner's own acts off the report.
  const busy = await createEnv();
  const busySession = await createSession(busy.env);
  for (let i = 0; i < AUDIT_READ_LIMIT; i += 1) busy.db
    .prepare('INSERT INTO customer_audit_logs(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)')
    .run('customer.login', 'customer', 'cus_busy', now - 1000 - i);
  await audit(busy.env, 'settings.update', 'settings', 'set_newest');
  const cut = await readTrail(busy.env, busySession);
  assert.equal(cut.payload.events.length, AUDIT_READ_LIMIT, 'the window is the window, whichever table the rows come from');
  assert.equal(cut.payload.truncated, true);
  assert.equal(cut.payload.events[0].action, 'settings.update', 'the newest act is on screen even when the other table is full');
  assert.equal(cut.payload.events.some((row) => row.created_at === now - 1199), false, 'the oldest account event fell outside');
});

test('a store without the account trail table answers with the panel trail and says the other half is absent', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  await audit(env, 'product.create', 'product', 'prd_unmigrated');
  db.exec('DROP TABLE customer_audit_logs');

  const listed = await readTrail(env, session);
  assert.equal(listed.status, 200, 'a missing companion table never fails the read the Owner came for');
  assert.equal(listed.payload.accountAvailable, false);
  assert.ok(String(listed.payload.accountReason).includes('customer_audit_logs'), listed.payload.accountReason);
  assert.deepEqual(listed.payload.events.map((row) => row.action), ['product.create']);
  assert.equal(listed.payload.events.every((row) => row.source === 'panel'), true);
});

test('neither half of the trail can carry the personal data its acts were about', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const now = Date.now();
  db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at,
    email_verified_at, terms_accepted_at, terms_version, terms_language)
    VALUES ('cus_both', 'trail.subject@example.invalid', ?, 'active', ?, ?, ?, ?, 'zarbang-terms-v1', 'fa')`)
    .run('pbkdf2-sha256-customer-pepper-v1$100000$aW52YWxpZA$deadbeef', now - 900_000, now - 60_000, now - 800_000, now - 700_000);
  db.prepare('INSERT INTO customer_audit_logs(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)')
    .run('customer.password.reset', 'customer', 'cus_both', now - 30_000);
  await audit(env, 'customer.email.reveal', 'customer', 'cus_both');

  const listed = await readTrail(env, session);
  assert.equal(listed.payload.events.length, 2, listed.text);
  for (const leak of ['trail.subject', 'example.invalid', '@', 'pbkdf2', 'pepper']) {
    assert.ok(!listed.text.includes(leak), 'the merged trail must not carry ' + leak);
  }
});

test('an event names the record it touched and never the data that record holds', async () => {
  const { env, db } = createEnv();
  const session = await createSession(env);
  const now = Date.now();
  db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at,
    email_verified_at, terms_accepted_at, terms_version, terms_language)
    VALUES ('cus_reported', 'owner-review.subject@example.invalid', ?, 'active', ?, ?, ?, ?, 'zarbang-terms-v1', 'fa')`)
    .run('pbkdf2-sha256-customer-pepper-v1$100000$aW52YWxpZA$deadbeef', now - 900_000, now - 60_000, now - 800_000, now - 700_000);

  await audit(env, 'customer.email.reveal', 'customer', 'cus_reported');
  await audit(env, 'customer.status.update', 'customer', 'cus_reported');

  const listed = await readTrail(env, session);
  const rows = listed.payload.events.filter((row) => row.entity_type === 'customer');
  assert.deepEqual(rows.map((row) => row.action), ['customer.status.update', 'customer.email.reveal']);
  assert.deepEqual(rows.map((row) => row.entity_id), ['cus_reported', 'cus_reported']);
  for (const leak of ['owner-review.subject', 'example.invalid', '@', 'password', 'pbkdf2', 'pepper']) {
    assert.ok(!listed.text.includes(leak), 'the trail must not carry ' + leak);
  }
  for (const row of listed.payload.events) {
    assert.ok(row.entity_id === null || /^[A-Za-z0-9_-]{1,80}$/.test(row.entity_id),
      'every subject an event names is an opaque internal id');
  }
});

test('the two customer acts are recorded apart, so a report can tell a reading from a writing', async () => {
  const { env } = createEnv();
  await audit(env, 'customer.email.reveal', 'customer', 'cus_pair');
  await audit(env, 'customer.status.update', 'customer', 'cus_pair');
  const session = await createSession(env);
  const listed = await readTrail(env, session);
  const actions = listed.payload.events.map((row) => row.action);
  assert.equal(actions.includes('customer.email.reveal'), true);
  assert.equal(actions.includes('customer.status.update'), true);
  assert.notEqual(actions[0], actions[1], 'one visit and one write are two events, not one merged line');
});

// ---------------------------------------------------------------------------
// The panel.
//
// The shipped admin.js runs in a vm against a document of fake nodes and a scripted fetch, the way a browser runs it.
// A source-text assertion can prove a label map exists in the file; only executing the render can prove the panel
// clears its previous rows when the read comes back wrong, keeps filtering local, and sends nothing that writes.
//
// No Worker, database or network is involved below, and every value is a fictional fixture.
// ---------------------------------------------------------------------------

const adminScriptSource = await readFile(new URL('../worker/_public/admin/admin.js', import.meta.url), 'utf8');
const adminMarkupSource = await readFile(new URL('../worker/_public/admin/index.html', import.meta.url), 'utf8');
const adminStyleSource = await readFile(new URL('../worker/_public/admin/admin.css', import.meta.url), 'utf8');
const auditWriterSource = await readFile(new URL('../worker/src/audit.js', import.meta.url), 'utf8');
const customerAuthSource = await readFile(new URL('../worker/src/customer-auth.js', import.meta.url), 'utf8');

const reportsBlock = adminScriptSource.slice(
  adminScriptSource.indexOf('Phase F5 — the Owner\'s activity report'),
  adminScriptSource.indexOf('Read-only email outbox counts (audit item 11)')
);
const reportsMarkupMatch = adminMarkupSource.match(/<section class="page-panel" id="panel-reports"[\s\S]*?\n {8}<\/section>/);
assert.ok(reportsMarkupMatch, 'the reports panel must be a closed page-panel section');
const reportsMarkup = reportsMarkupMatch[0];

// Every element the panel can reach, from both sides of the seam: the ids the document ships and the ids the script
// asks for by literal or through its status-line helper. A lookup missing from the document fails here, not hours
// later in a browser.
const REPORT_PANEL_IDS = [...new Set([]
  .concat([...reportsMarkup.matchAll(/id="([^"]+)"/g)].map((match) => match[1]))
  .concat([...reportsBlock.matchAll(/getElementById\('([^']+)'\)/g)].map((match) => match[1]))
  .concat([...reportsBlock.matchAll(/setReportStatus\('([^']+)'/g)].map((match) => match[1])))];

// The writer's own vocabulary, read out of the module that enforces it. This is the list the report has to be able to
// name; a new action shipped without a label would print a raw English string inside a Persian report.
const writerActions = [...auditWriterSource.slice(
  auditWriterSource.indexOf('const ACTIONS = new Set(['),
  auditWriterSource.indexOf(']);')
).matchAll(/'([a-z_][a-z_.]+)'/g)].map((match) => match[1]);
const typesStart = auditWriterSource.indexOf('const TYPES = new Set([');
const writerTypes = [...auditWriterSource.slice(
  typesStart,
  auditWriterSource.indexOf(']);', typesStart)
).matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);

// The account-side vocabulary, from the module that enforces it. Both halves of the trail reach the same report, so
// both vocabularies have to be nameable, and no name may appear in both — that is what makes the source tag mean
// something rather than being decoration.
const clientStart = customerAuthSource.indexOf('const CUSTOMER_AUDIT_ACTIONS = new Set([');
const clientActions = [...customerAuthSource.slice(
  clientStart,
  customerAuthSource.indexOf(']);', clientStart)
).matchAll(/'([a-z_.]+)'/g)].map((match) => match[1]);
assert.ok(clientActions.length >= 8, 'the account vocabulary was parsed, found ' + clientActions.length);

// The action keys are quoted (they contain dots) and the area and subject keys are bare identifiers, so both spellings
// have to be read out of the shipped literal.
function mapEntries(source, name) {
  const start = source.indexOf(name + ' = {');
  assert.notEqual(start, -1, name + ' must exist in the shipped panel');
  const body = source.slice(start, source.indexOf('};', start));
  const found = [...body.matchAll(/(?:(['"])([a-z_.]+)\1|([a-z_]+))\s*:\s*'([^']*)'/g)];
  return found.map((match) => [match[2] || match[3], match[4]]);
}

function reportNode(id, extra = {}) {
  const node = {
    id,
    isRoot: true,
    value: '',
    textContent: '',
    hidden: false,
    className: '',
    parentNode: null,
    children: [],
    attributes: {},
    handlers: {},
    classList: { toggle() {}, add() {}, remove() {} },
    get firstChild() { return this.children.length ? this.children[0] : null; },
    // A select's option list is derived from its children, so appendChild and remove behave as the browser's do.
    get options() { return this.children.filter((child) => child.id === 'option'); },
    addEventListener(name, handler) { this.handlers[name] = handler; },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child; },
    removeChild(child) {
      const index = this.children.indexOf(child);
      if (index >= 0) this.children.splice(index, 1);
      child.parentNode = null;
      return child;
    },
    remove(index) {
      const target = this.options[index || 0];
      if (target) this.removeChild(target);
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    focus() {},
    scrollIntoView() {}
  };
  return Object.assign(node, extra);
}

function reportText(node) {
  let text = `${node.textContent || ''} ${typeof node.value === 'string' ? node.value : ''}`;
  Object.keys(node.attributes || {}).forEach((name) => { text += ` ${node.attributes[name]}`; });
  node.children.forEach((child) => { text += ` ${reportText(child)}`; });
  return text.replace(/\s+/g, ' ').trim();
}

const BASE_TIME = 1_700_000_000_000;
const fa = (value) => new Intl.NumberFormat('fa-IR').format(Number(value));
const event = (action, type, id, offset = 0, source = 'panel') =>
  ({ id: 10 + offset, action, entity_type: type, entity_id: id, created_at: BASE_TIME + offset * 60_000, source });

function reportPanel(fixture = {}) {
  const elements = Object.create(null);
  // The shipped document starts these closed; the harness mirrors the document, not its own defaults.
  const SHIPPED_HIDDEN = ['report-table-wrap', 'report-empty'];
  REPORT_PANEL_IDS.forEach((id) => { elements[id] = reportNode(id, { hidden: SHIPPED_HIDDEN.includes(id) }); });
  elements['report-area'].appendChild(reportNode('option', { isRoot: false, value: '' }));
  const tab = reportNode('nav-reports', {
    attributes: { 'data-tab': 'reports', 'aria-controls': 'panel-reports', 'aria-selected': 'true' }
  });
  const created = [];
  const document = {
    readyState: 'complete',
    getElementById(id) { return elements[id] || null; },
    createElement(tag) { const node = reportNode(tag, { isRoot: false }); created.push(node); return node; },
    querySelector() { return null; },
    querySelectorAll(selector) { return selector === '[data-tab][aria-controls]' ? [tab] : []; },
    addEventListener() {}
  };
  const calls = [];
  // Flipped partway through a scenario, so a test can show the panel a good trail and then take the read away under it.
  let fault = null;
  const ok = (data) => ({ status: 200, ok: true, json: async () => data });
  const fetchImpl = (url, init) => {
    const method = (init && init.method) || 'GET';
    calls.push(`${method} ${url}`);
    if (url === '/api/auth/me') return Promise.resolve(ok({ authenticated: true, csrfToken: 'csrf-report-panel' }));
    if (method === 'GET' && url === '/api/admin/audit') {
      if (fault !== null) {
        return Promise.resolve({
          status: fault === 'Not found' ? 404 : 500,
          ok: false,
          json: async () => ({ error: fault })
        });
      }
      if (fixture.listShape) return Promise.resolve(ok({ unexpected: true }));
      return Promise.resolve(ok({
        events: fixture.events || [],
        limit: AUDIT_READ_LIMIT,
        truncated: fixture.truncated === true,
        accountAvailable: fixture.accountAvailable !== false
      }));
    }
    throw new Error(`unexpected report panel fetch: ${method} ${url}`);
  };
  const window = { fetch: fetchImpl, setTimeout, clearTimeout, location: { replace() {} }, console, addEventListener() {} };
  vm.runInNewContext(adminScriptSource, {
    window, document, fetch: fetchImpl, Promise, Intl, Date, Number, String, Object, Array, Boolean, Error,
    URLSearchParams, setTimeout, clearTimeout, console, isFinite, isNaN, encodeURIComponent
  });
  return {
    calls,
    elements,
    breakStore(message) { fault = message || 'Internal error'; },
    mendStore() { fault = null; },
    settle: () => new Promise((resolve) => setTimeout(resolve, 0)),
    el: (id) => elements[id],
    text: (id) => (elements[id] ? elements[id].textContent : ''),
    rows: () => elements['report-rows'].children.map((tr) => reportText(tr)),
    tally: () => elements['report-tally'].children.map((li) => reportText(li)),
    areaOptions: () => elements['report-area'].options.map((option) => option.value),
    refresh() { elements['report-refresh'].handlers.click(); },
    search(value) { elements['report-search'].value = value; elements['report-search'].handlers.input(); },
    filterArea(value) { elements['report-area'].value = value; elements['report-area'].handlers.change(); },
    filterSource(value) { elements['report-source'].value = value; elements['report-source'].handlers.change(); },
    domText() { return REPORT_PANEL_IDS.map((id) => reportText(elements[id])).join(' '); }
  };
}

async function settled(panel, rounds = 6) {
  for (let index = 0; index < rounds; index += 1) await panel.settle();
  return panel;
}

test('the report tab exists because the read behind it does, and nothing wider is claimed', () => {
  assert.match(adminMarkupSource, /id="nav-reports"[^>]*aria-controls="panel-reports"[^>]*data-tab="reports"/,
    'the tab and the panel must stay paired for assistive tech');
  assert.match(adminMarkupSource, /<section class="page-panel" id="panel-reports"[^>]*role="tabpanel"[^>]*hidden/,
    'the panel ships closed like every other section');
  assert.ok(adminMarkupSource.indexOf('id="panel-reports"') < adminMarkupSource.indexOf('id="panel-studio-pages"'),
    'the report sits with the operational sections, before the studio region the panel tests slice out');
  assert.equal((reportsMarkup.match(/<section/g) || []).length, (reportsMarkup.match(/<\/section>/g) || []).length,
    'the section tags inside the panel balance');
  assert.match(adminScriptSource, /reports: \['عملیات و وضعیت', 'گزارش‌ها'\]/,
    'the breadcrumb names the group the sidebar shows');
  assert.match(adminScriptSource, /if \(selectedName === 'reports'\) loadAdminReports\(\);/,
    'opening the tab reads the trail, like every other panel');
  assert.match(adminScriptSource, /initializeAdminReportsPanel\(\);/, 'and its controls are bound at boot');
  // Read-only in the document as well as in the code: a form element here would be a promise this panel does not keep.
  assert.equal(/<form/.test(reportsMarkup), false, 'the report holds no form');
  assert.equal(/type="submit"/.test(reportsMarkup), false, 'and no submit control');
  for (const id of ['report-table-wrap', 'report-empty']) {
    assert.match(reportsMarkup, new RegExp('id="' + id + '"[^>]*hidden'), id + ' must ship hidden');
  }
  // Three filters, all local, and the source filter is the one that keeps the two halves of the trail apart.
  assert.match(reportsMarkup, /<select id="report-source"><option value="">[^<]*<\/option><option value="panel">/,
    'the source filter ships its own options in the document');
  assert.match(reportsMarkup, /<option value="account">/, 'and offers the account side as a choice');
  assert.match(reportsMarkup, /این فهرست دو نیمه دارد/, 'the card says up front that the trail has two halves');
  const scoped = [...adminStyleSource.matchAll(/#panel-reports [^{]*\{[^}]*\}/g)].map((match) => match[0]);
  assert.ok(scoped.length >= 15, 'the report styles are scoped and present, found ' + scoped.length);
  const unscoped = adminStyleSource.replace(/#panel-reports [^{]*\{[^}]*\}/g, '');
  assert.equal(/(^|[^-\w])\.report-/.test(unscoped), false, 'no report class may be styled outside the panel');
});

test('every action and every subject the writer can emit is one the report can name', () => {
  assert.ok(writerActions.length >= 60, 'the writer vocabulary was parsed, found ' + writerActions.length);
  const actionEntries = mapEntries(reportsBlock, 'AUDIT_ACTION_LABELS');
  const areaEntries = mapEntries(reportsBlock, 'AUDIT_AREA_LABELS');
  const typeEntries = mapEntries(reportsBlock, 'AUDIT_TYPE_LABELS');
  const labels = actionEntries.map((entry) => entry[0]);
  const areas = areaEntries.map((entry) => entry[0]);
  const types = typeEntries.map((entry) => entry[0]);
  const everyAction = writerActions.concat(clientActions);
  assert.equal(new Set(everyAction).size, everyAction.length,
    'an action name shared by the two tables would make the source tag meaningless');
  assert.deepEqual(labels.slice().sort(), everyAction.slice().sort(),
    'an unlabelled action would print a raw English string inside a Persian report');
  assert.deepEqual(types.slice().sort(), writerTypes.slice().sort(), 'every subject kind needs a Persian word too');
  assert.deepEqual(areas.slice().sort(), [...new Set(everyAction.map((action) => action.split('.')[0]))].sort(),
    'the areas offered as filters are exactly the ones that can appear');
  for (const [name, keys] of [['actions', labels], ['areas', areas], ['types', types]]) {
    assert.equal(new Set(keys).size, keys.length, 'no duplicate key among the ' + name);
  }
  for (const [key, value] of actionEntries.concat(areaEntries, typeEntries)) {
    assert.ok(/[؀-ۿ]/.test(value), 'the label for ' + key + ' must be Persian');
    assert.equal(value, value.trim(), 'the label for ' + key + ' has stray whitespace');
    assert.ok(!/[A-Za-z]{3,}/.test(value), 'the label "' + value + '" must not carry a raw English word');
  }
});

// Audit item 6: the vocabulary above is read out of the allowlist, which is only half the story. The enamad restore
// route swaps two settings rows and records the act in the same D1 batch, so it binds its action literally instead of
// calling audit() — and settings.restore had been drifting there ever since it shipped: absent from ACTIONS (where a
// later call through the helper would throw) and absent from the Persian labels. The written half of the vocabulary
// has to be read from the routes, or the two lists can only ever agree by luck.
const workerSourceNames = (await readdir(new URL('../worker/src/', import.meta.url))).filter((name) => name.endsWith('.js'));
const workerSources = await Promise.all(workerSourceNames.map(async (name) =>
  [name, await readFile(new URL('../worker/src/' + name, import.meta.url), 'utf8')]));

test('every audit action the routes write is one the writer allowlists and the report names', () => {
  const written = new Map();
  const note = (action, file) => { if (!written.has(action)) written.set(action, file); };
  for (const [file, source] of workerSources) {
    if (file === 'audit.js') continue;
    for (const match of source.matchAll(/INSERT INTO audit_log[^;]*?\.bind\(\s*'([a-z_.]+)'/gs)) note(match[1], file);
    for (const match of source.matchAll(/auditAction\(\s*[A-Za-z_.]+\s*,\s*'([a-z_.]+)'/g)) note(match[1], file);
    for (const match of source.matchAll(/[^A-Za-z]audit\(\s*[A-Za-z_.]+\s*,\s*'([a-z_.]+)'/g)) note(match[1], file);
  }
  assert.ok(written.size >= 40, 'the scan reached the routes, found ' + written.size + ' written actions');
  const unlisted = [...written].filter(([action]) => writerActions.indexOf(action) === -1)
    .map(([action, file]) => action + ' written in ' + file);
  assert.deepEqual(unlisted, [],
    'an action outside ACTIONS throws in audit(), so a route that writes it directly is outside its own vocabulary');
  const shared = [...written.keys()].filter((action) => clientActions.indexOf(action) !== -1);
  assert.deepEqual(shared, [], 'the two halves of the trail keep disjoint names, or the source tag stops meaning anything');
  const labels = mapEntries(reportsBlock, 'AUDIT_ACTION_LABELS').map((entry) => entry[0]);
  assert.deepEqual([...written.keys()].filter((action) => labels.indexOf(action) === -1).sort(), [],
    'every action that can appear in the trail is one the Persian report can name');
});

test('the trail is painted in Persian, with the machine name kept where it can still be read', async () => {
  const panel = await settled(reportPanel({
    events: [
      event('customer.status.update', 'customer', 'cus_one', 2),
      event('product.update', 'product', 'prd_two', 1),
      event('admin.login', 'admin', '1', 0)
    ]
  }));
  assert.deepEqual(panel.calls, ['GET /api/auth/me', 'GET /api/admin/audit'], panel.calls.join(' | '));
  assert.equal(panel.rows().length, 3);
  assert.ok(panel.rows()[0].includes('تغییر وضعیت حساب مشتری'), panel.rows()[0]);
  assert.ok(panel.rows()[0].includes('customer.status.update'), 'the machine name stays readable beside the label');
  assert.ok(panel.rows()[0].includes('مشتریان') && panel.rows()[0].includes('موضوع: حساب مشتری'), panel.rows()[0]);
  assert.ok(panel.rows()[0].includes('cus_one') && panel.rows()[0].includes('ltr'), panel.rows()[0]);
  assert.ok(panel.rows()[1].includes('ویرایش اثر') && panel.rows()[2].includes('ورود مدیر'));
  assert.ok(panel.rows()[2].includes(new Date(BASE_TIME).toLocaleString('fa-IR')), 'the time is the fa-IR instant');

  assert.equal(panel.text('report-summary'), '۳ رخداد', panel.text('report-summary'));
  assert.equal(panel.el('report-table-wrap').hidden, false);
  assert.equal(panel.el('report-empty').hidden, true);
  assert.deepEqual(panel.tally(), ['مشتریان ۱ رخداد', 'آثار هنری ۱ رخداد', 'مدیریت و امنیت ۱ رخداد'], panel.tally());
});

test('the window the server reported is stated on screen rather than implied', async () => {
  const cut = await settled(reportPanel({ events: [event('settings.update', 'settings', 'set_a', 1)], truncated: true }));
  assert.ok(cut.text('report-status').includes('کران سرور'), cut.text('report-status'));
  assert.ok(cut.text('report-status').includes(fa(AUDIT_READ_LIMIT)), 'the limit shown is the server\'s own number');

  const whole = await settled(reportPanel({ events: [event('settings.update', 'settings', 'set_a', 1)] }));
  assert.equal(whole.text('report-status').includes('کران'), false, 'a trail that fits must not claim a cutoff');
  assert.ok(whole.text('report-status').includes('آخرین ۱ رخداد خوانده شد'), whole.text('report-status'));
});

test('filtering happens where the events already are, without a second read', async () => {
  const panel = await settled(reportPanel({
    events: [
      event('media.attach', 'media', 'med_1', 3),
      event('group.create', 'group', 'grp_1', 2),
      event('media.import', 'media', 'med_2', 1)
    ]
  }));
  const reads = panel.calls.length;
  assert.deepEqual(panel.areaOptions(), ['', 'media', 'group'],
    'the filter offers only the areas inside the window that was read, busiest first');

  panel.filterArea('media');
  assert.equal(panel.rows().length, 2, panel.rows().length);
  assert.equal(panel.text('report-summary'), '۲ رخداد از ۳', panel.text('report-summary'));
  assert.deepEqual(panel.tally(), ['کتابخانهٔ تصویرها ۲ رخداد', 'مجموعه‌ها و دسته‌ها ۱ رخداد'],
    'the tally counts the whole window, not the filtered slice');

  panel.search('grp_1');
  assert.equal(panel.rows().length, 0, 'the id is outside the area filter');
  assert.equal(panel.el('report-table-wrap').hidden, true);
  assert.equal(panel.el('report-empty').hidden, false);
  assert.ok(panel.text('report-empty-title').includes('با این فیلتر'), panel.text('report-empty-title'));
  assert.ok(panel.text('report-empty-note').includes('پنجرهٔ خوانده‌شده'), panel.text('report-empty-note'));

  panel.filterArea('');
  panel.search('دسته');
  assert.equal(panel.rows().length, 1, panel.rows());
  assert.ok(panel.rows()[0].includes('ساخت مجموعه یا دسته'), panel.rows()[0]);
  assert.equal(panel.calls.length, reads, 'not one request left the panel while filtering');
});

test('a trail that cannot be read is answered in Persian and takes its old rows with it', async () => {
  const panel = await settled(reportPanel({ events: [event('product.delete', 'product', 'prd_gone', 1)] }));
  assert.equal(panel.rows().length, 1);
  assert.ok(panel.domText().includes('prd_gone'));

  // The stale-build case: an older Worker has no audit route at all, and its English sentence must not reach the screen.
  panel.breakStore('Not found');
  panel.refresh();
  await settled(panel);
  assert.equal(panel.rows().length, 0, 'a failed read must not leave the last good trail on screen');
  assert.equal(panel.domText().includes('prd_gone'), false, 'hiding the wrapper is not enough; the rows must be gone');
  assert.equal(panel.el('report-table-wrap').hidden, true);
  assert.equal(panel.el('report-empty').hidden, false);
  assert.ok(panel.text('report-empty-title').includes('تاریخچه خوانده نشد'), panel.text('report-empty-title'));
  assert.ok(panel.text('report-status').includes('نسخهٔ تازه‌تری از Worker'), panel.text('report-status'));

  // A read that works again has to put the trail back, which means the failure flag is cleared, not inherited.
  panel.mendStore();
  panel.refresh();
  await settled(panel);
  assert.equal(panel.rows().length, 1, panel.rows());
  assert.equal(panel.el('report-empty').hidden, true);
  assert.equal(panel.text('report-status').includes('نسخهٔ تازه‌تری'), false);
});

test('a response that is not a trail is refused instead of rendered as an empty history', async () => {
  const panel = await settled(reportPanel({ listShape: true }));
  assert.equal(panel.rows().length, 0);
  assert.equal(panel.tally().length, 0);
  assert.ok(panel.text('report-status').includes('شکل تاریخچه'), panel.text('report-status'));
  assert.ok(panel.text('report-empty-title').includes('تاریخچه خوانده نشد'), panel.text('report-empty-title'));
  assert.equal(panel.text('report-empty-title').includes('رخدادی ثبت نشده است'), false,
    'an unusable answer is not the same statement as an empty trail');
});

test('a malformed event is counted and shown by what it is, never invented', async () => {
  const panel = await settled(reportPanel({
    events: [
      { action: 'brand.new.thing', entity_type: 'unknown_kind', entity_id: 'weird_1', created_at: BASE_TIME + 900_000 },
      { action: 'media.import', entity_type: 'media' },
      { action: '', entity_type: 'admin', created_at: BASE_TIME },
      { entity_type: 'admin', created_at: BASE_TIME }
    ]
  }));
  assert.equal(panel.rows().length, 1, 'three rows arrived without the shape of an event');
  assert.ok(panel.text('report-status').includes('۳ رکورد بدون شکل معتبر نادیده گرفته شد'), panel.text('report-status'));
  assert.ok(panel.rows()[0].includes('brand.new.thing'), 'an unknown action keeps its raw name rather than a blank');
  assert.ok(panel.rows()[0].includes('در فهرست برچسب‌های پنل نیست'), panel.rows()[0]);
  assert.ok(panel.rows()[0].includes('unknown_kind'), 'the unlabelled subject kind is shown as the string it is');
  assert.ok(panel.tally()[0].includes('brand'), 'the unknown area is listed by its raw prefix, not hidden');
});

test('an empty trail says the history is empty, and never that the read failed', async () => {
  const panel = await settled(reportPanel({ events: [] }));
  assert.equal(panel.rows().length, 0);
  assert.ok(panel.text('report-empty-title').includes('رخدادی ثبت نشده است'), panel.text('report-empty-title'));
  assert.ok(panel.text('report-status').includes('خالی است'), panel.text('report-status'));
  assert.equal(panel.text('report-status').includes('کران'), false);
});

test('the report keeps what the Owner did apart from what the account did', async () => {
  const panel = await settled(reportPanel({
    events: [
      event('customer.status.update', 'customer', 'cus_one', 2),
      event('customer.login', 'customer', 'cus_one', 1, 'account'),
      event('customer.register', 'customer', 'cus_two', 0, 'account')
    ]
  }));
  assert.equal(panel.rows().length, 3);
  assert.equal(panel.rows()[0].includes('اقدام از سمت حساب'), false, 'a panel act carries no badge');
  assert.ok(panel.rows()[1].includes('اقدام از سمت حساب'), panel.rows()[1]);
  assert.ok(panel.rows()[1].includes('ورود مشتری') && panel.rows()[2].includes('ثبت‌نام حساب مشتری'), panel.rows()[2]);
  assert.ok(panel.text('report-status').includes('۱ در همین پنل انجام شده و ۲ از سمت حساب مشتری'), panel.text('report-status'));
  assert.ok(panel.text('report-status').includes('علامت منبع ندارد پنلی است'),
    'the silence of an unbadged row is stated, not assumed');
  assert.equal(panel.tally()[0], 'مشتریان ۳ رخداد', panel.tally()[0]);

  const reads = panel.calls.length;
  panel.filterSource('account');
  assert.equal(panel.rows().length, 2, panel.rows().length);
  assert.equal(panel.text('report-summary'), '۲ رخداد از ۳', panel.text('report-summary'));
  panel.filterSource('panel');
  assert.equal(panel.rows().length, 1, panel.rows());
  assert.ok(panel.rows()[0].includes('تغییر وضعیت حساب مشتری'), panel.rows()[0]);
  panel.filterSource('');
  panel.search('از سمت حساب');
  assert.equal(panel.rows().length, 2, 'the source is searchable by its Persian words too');
  assert.equal(panel.calls.length, reads, 'and none of it cost a request');
});

test('a store without the account trail is half a history, and says so rather than falling silent', async () => {
  const quiet = await settled(reportPanel({ events: [], accountAvailable: false }));
  assert.equal(quiet.rows().length, 0);
  assert.ok(quiet.text('report-empty-title').includes('تاریخچهٔ پنل خالی است'), quiet.text('report-empty-title'));
  assert.ok(quiet.text('report-empty-note').includes('جدول تاریخچهٔ سمت حساب'), quiet.text('report-empty-note'));
  assert.ok(quiet.text('report-status').includes('وجود ندارد'), quiet.text('report-status'));
  assert.equal(quiet.text('report-status').includes('تاریخچهٔ فعالیت این پایگاه‌داده خالی است'), false,
    'a missing table is never reported as a shop that has done nothing');

  const panel = await settled(reportPanel({
    events: [event('product.hide', 'product', 'prd_hidden', 1)],
    accountAvailable: false
  }));
  assert.equal(panel.rows().length, 1);
  assert.ok(panel.text('report-status').includes('پس هیچ رخداد مشتری در این فهرست نمی‌آید'), panel.text('report-status'));
});

test('the report reads one endpoint and sends nothing that writes', async () => {
  const panel = await settled(reportPanel({
    events: [event('auction.bid', 'auction', 'bid_1', 1), event('customer.login', 'customer', 'cus_1', 0, 'account')]
  }));
  panel.refresh();
  await settled(panel);
  panel.search('پیشنهاد');
  panel.filterArea('auction');
  panel.filterSource('account');
  await settled(panel);
  assert.equal(panel.rows().length, 0, 'both filters apply at once, locally');
  panel.filterArea('');
  panel.filterSource('');
  panel.search('');
  await settled(panel);
  assert.equal(panel.rows().length, 2, panel.rows());
  assert.deepEqual([...new Set(panel.calls.map((line) => line.split(' ')[0]))], ['GET'],
    'a report must not be able to change anything');
  assert.deepEqual([...new Set(panel.calls.map((line) => line.split(' ')[1]))], ['/api/auth/me', '/api/admin/audit'],
    'and it must not reach for any other surface while doing its job');
});
