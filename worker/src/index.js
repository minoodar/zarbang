import { audit } from './audit.js';
import {
  assertLoginNotLocked, buildSessionResponse, changePassword, confirmTotpSetup,
  consumePublicCsrf, createFirstAdmin, createRecoveryCodes, createSession,
  expiredCookie, finishLogin, getAdminSession, issueCsrf, listSessions,
  logoutAll, readCookies, recordLoginFailure, requireDoubleSubmitCsrf,
  requireOrigin, requireSessionCsrf, startLogin, validateSetupToken, cookie,
  beginTotpSetup
} from './auth.js';
import { getGatewayAdapter, listGatewayAdapters } from './gateways/registry.js';
import { simulatorAdapter } from './gateways/simulator.js';
import { toPublicProduct } from './public-catalog.js';
import { ZIBAL_DOCS_VERIFIED } from './gateways/zibal.js';
import {
  constantTimeEqual, decryptSecret, encryptSecret, hashRecoveryCode, keyedHash, newTotpSecret,
  randomToken, sha256, totpUri, verifyTotp
} from './security.js';
import {
  HttpError, parseCsvCell, requireString, validateEntry, validateGateway,
  validateMarkdown, validatePageKey, validateProduct, validateSettings
} from './validation.js';

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' https://zarbang.ir; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests"
};
const ENTRY_WINDOW_MS = 60 * 60 * 1000;
const ENTRY_LIMIT = 8;

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers) });
}

function applySecurity(response, isAdmin = false) {
  const headers = new Headers(response.headers);
  Object.entries(SECURITY_HEADERS).forEach(([key, value]) => headers.set(key, value));
  headers.set('Vary', appendVary(headers.get('Vary'), 'Origin'));
  if (isAdmin) headers.set('X-Robots-Tag', 'noindex, nofollow');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function appendVary(existing, value) {
  const list = (existing || '').split(',').map((item) => item.trim()).filter(Boolean);
  if (!list.some((item) => item.toLowerCase() === value.toLowerCase())) list.push(value);
  return list.join(', ');
}

function withCors(response, request, env) {
  const headers = new Headers(response.headers);
  const origin = request.headers.get('Origin');
  const url = new URL(request.url);
  let allowedOrigin = origin === env.PUBLIC_ORIGIN ? env.PUBLIC_ORIGIN : null;
  if (!allowedOrigin && env.LOCAL_PAYMENT_SIMULATOR === 'true') {
    try {
      const parsedOrigin = new URL(origin);
      if (parsedOrigin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsedOrigin.hostname)) allowedOrigin = origin;
    } catch (_) { /* Invalid origin is not allowed. */ }
  }
  if (!allowedOrigin && request.method === 'GET' && ['/api/public/site', '/api/public/products', '/api/public/csrf'].includes(url.pathname)) {
    try {
      const parsedOrigin = new URL(origin);
      if (parsedOrigin.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsedOrigin.hostname)) allowedOrigin = origin;
    } catch (_) { /* An absent or malformed Origin is not allowed for CORS. */ }
  }
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type, Idempotency-Key, X-CSRF-Token');
    headers.set('Access-Control-Max-Age', '300');
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Vary', appendVary(headers.get('Vary'), 'Origin'));
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

async function readJson(request, maxBytes = 32 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) throw new HttpError(415, 'Content-Type must be application/json');
  const statedLength = Number(request.headers.get('Content-Length') || 0);
  if (statedLength > maxBytes) throw new HttpError(413, 'Request body is too large');
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new HttpError(413, 'Request body is too large');
  let body;
  try { body = JSON.parse(text); } catch (_) { throw new HttpError(400, 'Request body is invalid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Request body must be an object');
  return body;
}

function productFromRow(row) {
  let specs = [];
  try { specs = JSON.parse(row.specs_json || '[]'); } catch (_) { specs = []; }
  return {
    id: row.id, slug: row.slug, title: row.title, description: row.description, specs,
    artworkKey: row.artwork_key, basePriceToman: row.base_price_toman, entryFeeToman: row.entry_fee_toman,
    opensAt: row.opens_at, closesAt: row.closes_at, status: row.status,
    hidden: Boolean(row.hidden), displayOrder: row.display_order
  };
}

async function listProducts(env, publicOnly = false) {
  const sql = publicOnly
    ? "SELECT * FROM products WHERE hidden = 0 AND status IN ('open','ended') ORDER BY display_order ASC, created_at DESC"
    : 'SELECT * FROM products ORDER BY display_order ASC, created_at DESC';
  const result = await env.DB.prepare(sql).all();
  return (result.results || []).map(productFromRow);
}

async function auditAction(env, action, type, id) {
  await audit(env, action, type, id == null ? null : id);
}

async function handlePublic(request, env, url) {
  const path = url.pathname;
  if (request.method === 'GET' && path === '/api/public/site') {
    const products = (await listProducts(env, true)).map((product) => toPublicProduct(product));
    const [pageRows, settingRows] = await Promise.all([
      env.DB.prepare('SELECT page_key, title, markdown FROM site_pages ORDER BY page_key').all(),
      env.DB.prepare('SELECT setting_key, setting_value FROM site_settings').all()
    ]);
    const pages = Object.create(null), settings = Object.create(null);
    (pageRows.results || []).forEach((row) => { pages[row.page_key] = { title: row.title, markdown: row.markdown }; });
    (settingRows.results || []).forEach((row) => { settings[row.setting_key] = row.setting_value; });
    return json({ products, pages, settings, apiVersion: 1 });
  }
  if (request.method === 'GET' && path === '/api/public/products') return json({ products: (await listProducts(env, true)).map((product) => toPublicProduct(product)) });
  if (request.method === 'GET' && path.startsWith('/api/public/pages/')) {
    const key = validatePageKey(path.slice('/api/public/pages/'.length));
    const row = await env.DB.prepare('SELECT page_key, title, markdown FROM site_pages WHERE page_key = ?').bind(key).first();
    if (!row) throw new HttpError(404, 'Page not found');
    return json({ key: row.page_key, title: row.title, markdown: row.markdown });
  }
  if (request.method === 'GET' && path === '/api/public/csrf') return issueCsrf(request, env);
  if (request.method === 'POST' && path === '/api/public/entries') return createPublicEntry(request, env);
  if (request.method === 'POST' && path === '/api/public/test-payments') return createTestPayment(request, env);
  const testPaymentMatch = path.match(/^\/api\/public\/test-payments\/([A-Za-z0-9_-]{20,40})\/complete$/);
  if (request.method === 'POST' && testPaymentMatch) return completeTestPayment(request, env, testPaymentMatch[1]);
  return json({ error: 'Not found' }, 404);
}

function requireLocalSimulator(request, env) {
  if (env.LOCAL_PAYMENT_SIMULATOR !== 'true') throw new HttpError(404, 'Test payment simulator is unavailable');
  const origin = request.headers.get('Origin') || '';
  let parsed;
  try { parsed = new URL(origin); } catch (_) { throw new HttpError(403, 'Origin check failed'); }
  if (parsed.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) throw new HttpError(403, 'Origin check failed');
  return origin;
}

async function createTestPayment(request, env) {
  requireLocalSimulator(request, env);
  await consumePublicCsrf(request, env);
  const body = await readJson(request, 4 * 1024);
  const slug = typeof body.productSlug === 'string' ? body.productSlug : '';
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new HttpError(400, 'Product slug is invalid');
  const idem = request.headers.get('Idempotency-Key') || '';
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(idem)) throw new HttpError(400, 'A valid Idempotency-Key is required');
  await rateLimitEntry(request, env, 'test-payment:' + slug);
  const now = Date.now();
  const product = await env.DB.prepare("SELECT id, entry_fee_toman, hidden, status, opens_at, closes_at FROM products WHERE slug=? LIMIT 1").bind(slug).first();
  if (!product || product.hidden || product.status !== 'open' || (product.opens_at != null && product.opens_at > now) || (product.closes_at != null && product.closes_at <= now)) throw new HttpError(409, 'This auction is not accepting test payments');
  const idemHash = await keyedHash(env.HASH_KEY, 'test-payment:' + product.id + ':' + idem);
  const existing = await env.DB.prepare('SELECT id, amount_toman, status, provider_reference FROM test_payment_orders WHERE idempotency_key_hash=?').bind(idemHash).first();
  if (existing) return json({ orderId: existing.id, amountToman: existing.amount_toman, status: existing.status, reference: existing.provider_reference, replay: true });
  const id = randomToken(18), callbackToken = randomToken(32);
  const payment = await simulatorAdapter.createPayment({ orderId: id, amountToman: product.entry_fee_toman, callbackToken });
  await env.DB.prepare(`INSERT INTO test_payment_orders(id, product_id, amount_toman, status, provider_reference, callback_token_hash, idempotency_key_hash, created_at)
    VALUES(?,?,?,'pending',?,?,?,?)`).bind(id, product.id, payment.amountToman, payment.reference, await sha256(callbackToken), idemHash, now).run();
  return json({ orderId: id, amountToman: payment.amountToman, status: 'pending', reference: payment.reference, callbackToken, simulator: true }, 201);
}

async function completeTestPayment(request, env, orderId) {
  requireLocalSimulator(request, env);
  await consumePublicCsrf(request, env);
  const body = await readJson(request, 4 * 1024);
  const callback = simulatorAdapter.parseCallback(body);
  const order = await env.DB.prepare('SELECT id, status, callback_token_hash FROM test_payment_orders WHERE id=?').bind(orderId).first();
  if (!order) throw new HttpError(404, 'Test order not found');
  if (order.status !== 'pending') return json({ orderId, status: order.status, replay: true });
  if (await sha256(callback.callbackToken) !== order.callback_token_hash) throw new HttpError(403, 'Test callback token is invalid');
  const verified = await simulatorAdapter.verifyPayment({ callback, expectedToken: callback.callbackToken });
  const now = Date.now();
  await env.DB.prepare("UPDATE test_payment_orders SET status=?, verified_at=? WHERE id=? AND status='pending'").bind(verified.status, now, orderId).run();
  const current = await env.DB.prepare('SELECT status FROM test_payment_orders WHERE id=?').bind(orderId).first();
  return json({ orderId, status: current.status, verified: true });
}

async function rateLimitEntry(request, env, slug) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local-development';
  const keyHash = await keyedHash(env.HASH_KEY, 'entry-rate:' + ip + ':' + slug);
  const now = Date.now();
  const row = await env.DB.prepare('SELECT window_started_at, request_count, blocked_until FROM public_entry_rate_limits WHERE key_hash = ?').bind(keyHash).first();
  if (row && row.blocked_until && row.blocked_until > now) throw new HttpError(429, 'Too many entry attempts. Try again later.');
  if (row && row.window_started_at + ENTRY_WINDOW_MS > now && row.request_count >= ENTRY_LIMIT) {
    await env.DB.prepare('UPDATE public_entry_rate_limits SET blocked_until = ? WHERE key_hash = ?').bind(now + ENTRY_WINDOW_MS, keyHash).run();
    throw new HttpError(429, 'Too many entry attempts. Try again later.');
  }
  await env.DB.prepare(`INSERT INTO public_entry_rate_limits(key_hash, window_started_at, request_count, blocked_until)
    VALUES (?, ?, 1, NULL)
    ON CONFLICT(key_hash) DO UPDATE SET
      request_count = CASE WHEN public_entry_rate_limits.window_started_at + ? <= ? THEN 1 ELSE public_entry_rate_limits.request_count + 1 END,
      window_started_at = CASE WHEN public_entry_rate_limits.window_started_at + ? <= ? THEN ? ELSE public_entry_rate_limits.window_started_at END,
      blocked_until = NULL`)
    .bind(keyHash, now, ENTRY_WINDOW_MS, now, ENTRY_WINDOW_MS, now, now).run();
}

async function createPublicEntry(request, env) {
  requireOrigin(request, env, true);
  const body = await readJson(request, 16 * 1024);
  const entry = validateEntry(body);
  const idempotencyKey = request.headers.get('Idempotency-Key') || '';
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey)) throw new HttpError(400, 'A valid Idempotency-Key is required');
  await consumePublicCsrf(request, env);
  if (env.ENTRY_API_ENABLED !== 'true') throw new HttpError(503, 'Entries are not open yet');

  const now = Date.now();
  const product = await env.DB.prepare('SELECT id, entry_fee_toman, hidden, status, opens_at, closes_at FROM products WHERE slug = ? LIMIT 1').bind(entry.productSlug).first();
  if (!product) throw new HttpError(409, 'This auction is not accepting entries');

  const keyHash = await keyedHash(env.HASH_KEY, idempotencyKey);
  const payloadHash = await sha256(JSON.stringify(entry));
  const previous = await env.DB.prepare('SELECT payload_hash, entry_id FROM idempotency_keys WHERE product_id = ? AND key_hash = ?').bind(product.id, keyHash).first();
  if (previous) {
    if (previous.payload_hash !== payloadHash) throw new HttpError(409, 'Idempotency key was already used with different entry details');
    const existing = await env.DB.prepare('SELECT id, payment_status, entry_status, created_at FROM entries WHERE id = ?').bind(previous.entry_id).first();
    return json({ entryId: previous.entry_id, paymentStatus: existing && existing.payment_status, entryStatus: existing && existing.entry_status, createdAt: existing && existing.created_at, replay: true }, 200);
  }

  if (product.hidden || product.status !== 'open' || product.closes_at == null || product.closes_at <= now || (product.opens_at != null && product.opens_at > now)) {
    throw new HttpError(409, 'This auction is not accepting entries');
  }

  await rateLimitEntry(request, env, entry.productSlug);
  const phoneHash = await keyedHash(env.HASH_KEY, 'phone:' + entry.phone);
  const duplicate = await env.DB.prepare('SELECT id FROM entries WHERE product_id = ? AND phone_hash = ? LIMIT 1').bind(product.id, phoneHash).first();
  if (duplicate) throw new HttpError(409, 'One entry per phone number is allowed for this auction');
  const entryId = randomToken(16);
  const statements = [
    env.DB.prepare(`INSERT INTO entries(id, product_id, full_name, phone, phone_hash, contact_method, postal_address, postal_code, entry_status, payment_status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', 'pending', ?)`)
      .bind(entryId, product.id, entry.fullName, entry.phone, phoneHash, entry.contactMethod, entry.postalAddress, entry.postalCode, now),
    env.DB.prepare('INSERT INTO idempotency_keys(product_id, key_hash, payload_hash, entry_id, created_at) VALUES (?, ?, ?, ?, ?)').bind(product.id, keyHash, payloadHash, entryId, now)
  ];
  try { await env.DB.batch(statements); }
  catch (_) { throw new HttpError(409, 'Entry could not be created; check for a duplicate submission'); }
  return json({ entryId, paymentStatus: 'pending', entryStatus: 'active', createdAt: now, paymentFlow: 'not_configured' }, 201);
}

async function handleAuth(request, env, url, session) {
  const path = url.pathname, method = request.method;
  if (method === 'GET' && path === '/api/auth/status') {
    const admin = await env.DB.prepare('SELECT id FROM admins WHERE id = 1').first();
    return json({ hasAdmin: Boolean(admin), setupOpen: !admin && await validateSetupToken(env, env.ADMIN_SETUP_TOKEN || '') });
  }
  if (method === 'GET' && path === '/api/auth/csrf') return issueCsrf(request, env);
  if (method === 'POST' && path === '/api/auth/setup/totp') {
    requireOrigin(request, env); const csrf = requireDoubleSubmitCsrf(request); void csrf;
    const body = await readJson(request, 8 * 1024);
    const hasAdmin = await env.DB.prepare('SELECT id FROM admins WHERE id = 1').first();
    if (hasAdmin || !await validateSetupToken(env, body.setupToken)) throw new HttpError(403, 'First-run setup is unavailable');
    const secret = newTotpSecret();
    return json({ secret, otpauthUrl: totpUri(secret), note: 'Store this authenticator secret only in your authenticator app.' });
  }
  if (method === 'POST' && path === '/api/auth/setup') {
    requireOrigin(request, env); const csrf = requireDoubleSubmitCsrf(request);
    const body = await readJson(request, 12 * 1024);
    if (!await validateSetupToken(env, body.setupToken)) throw new HttpError(403, 'Setup token is invalid or expired');
    const hasAdmin = await env.DB.prepare('SELECT id FROM admins WHERE id = 1').first();
    if (hasAdmin) throw new HttpError(409, 'Initial setup is already complete');
    const codes = await createFirstAdmin(env, body);
    const issued = await buildSessionResponse(env, csrf);
    const response = json({ ok: true, recoveryCodes: codes, recoveryCodesShownOnce: true }, 201);
    issued.headers.forEach((value) => response.headers.append('Set-Cookie', value));
    return response;
  }
  if (method === 'POST' && path === '/api/auth/login') {
    requireOrigin(request, env); requireDoubleSubmitCsrf(request);
    const body = await readJson(request, 8 * 1024);
    const challenge = await startLogin(request, env, body);
    const response = json({ totpRequired: true, expiresAt: challenge.expiresAt });
    response.headers.append('Set-Cookie', cookie('__Host-zarbang_challenge', challenge.challenge, 300));
    return response;
  }
  if (method === 'POST' && path === '/api/auth/login/verify') {
    requireOrigin(request, env); const csrf = requireDoubleSubmitCsrf(request);
    const body = await readJson(request, 8 * 1024);
    const issued = await finishLogin(request, env, body, csrf);
    const response = json({ ok: true, csrfToken: issued.csrf });
    issued.headers.forEach((value) => response.headers.append('Set-Cookie', value));
    return response;
  }
  if (!session) throw new HttpError(401, 'Authentication required');
  if (method === 'GET' && path === '/api/auth/me') {
    const csrf = readCookies(request)['__Host-zarbang_csrf'] || '';
    if (!csrf || !constantTimeEqual(await sha256(csrf), session.csrf_hash)) throw new HttpError(403, 'CSRF session token is invalid');
    return json({ authenticated: true, csrfToken: csrf, idleExpiresInSeconds: 1800, absoluteExpiresAt: session.absolute_expires_at });
  }
  if (method === 'POST' && path === '/api/auth/logout') {
    requireOrigin(request, env); await requireSessionCsrf(request, session);
    await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').bind(Date.now(), session.id).run();
    const response = json({ ok: true }); response.headers.append('Set-Cookie', expiredCookie('__Host-zarbang_session')); return response;
  }
  return null;
}

async function handleAdmin(request, env, url, session) {
  const method = request.method, path = url.pathname;
  if (method === 'GET' && path === '/api/admin/summary') {
    const [products, entries, paid] = await Promise.all([
      env.DB.prepare('SELECT count(*) AS count FROM products WHERE hidden = 0').first(),
      env.DB.prepare('SELECT count(*) AS count FROM entries').first(),
      env.DB.prepare("SELECT count(*) AS count, COALESCE(sum(p.amount_toman),0) AS sum FROM entries e LEFT JOIN gateway_payments p ON p.entry_id=e.id AND p.status='paid'").first()
    ]);
    return json({ products: products.count, entries: entries.count, paid: paid.count, paidToman: paid.sum });
  }
  if (method === 'GET' && path === '/api/admin/products') return json({ products: await listProducts(env) });
  if (method === 'POST' && path === '/api/admin/products') {
    const body = validateProduct(await readJson(request));
    const id = randomToken(16), now = Date.now();
    await env.DB.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman, entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, body.slug, body.title, body.description, JSON.stringify(body.specs), body.artworkKey, body.basePriceToman, body.entryFeeToman, body.opensAt, body.closesAt, body.status, body.hidden ? 1 : 0, body.displayOrder, now, now).run();
    await auditAction(env, 'product.create', 'product', id);
    const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
    return json({ product: productFromRow(row) }, 201);
  }
  const productMatch = path.match(/^\/api\/admin\/products\/([A-Za-z0-9_-]{1,80})$/);
  if (productMatch && method === 'PUT') {
    const body = validateProduct(await readJson(request)); const id = productMatch[1]; const now = Date.now();
    const result = await env.DB.prepare(`UPDATE products SET slug=?, title=?, description=?, specs_json=?, artwork_key=?, base_price_toman=?, entry_fee_toman=?, opens_at=?, closes_at=?, status=?, hidden=?, display_order=?, updated_at=? WHERE id=?`)
      .bind(body.slug, body.title, body.description, JSON.stringify(body.specs), body.artworkKey, body.basePriceToman, body.entryFeeToman, body.opensAt, body.closesAt, body.status, body.hidden ? 1 : 0, body.displayOrder, now, id).run();
    if (!result.meta || result.meta.changes !== 1) throw new HttpError(404, 'Product not found');
    await auditAction(env, body.hidden ? 'product.hide' : 'product.update', 'product', id);
    const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first(); return json({ product: productFromRow(row) });
  }
  if (productMatch && method === 'DELETE') {
    const id = productMatch[1];
    const entries = await env.DB.prepare('SELECT count(*) AS count FROM entries WHERE product_id = ?').bind(id).first();
    if (entries.count) throw new HttpError(409, 'Product has entries. Hide it instead of deleting it.');
    const result = await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
    if (!result.meta || result.meta.changes !== 1) throw new HttpError(404, 'Product not found');
    await auditAction(env, 'product.delete', 'product', id); return json({ ok: true });
  }
  if (method === 'GET' && path.startsWith('/api/admin/pages/')) {
    const key = validatePageKey(path.slice('/api/admin/pages/'.length));
    const row = await env.DB.prepare('SELECT page_key, title, markdown, updated_at FROM site_pages WHERE page_key = ?').bind(key).first();
    if (!row) throw new HttpError(404, 'Page not found'); return json({ key: row.page_key, title: row.title, markdown: row.markdown, updatedAt: row.updated_at });
  }
  if (method === 'PUT' && path.startsWith('/api/admin/pages/')) {
    const key = validatePageKey(path.slice('/api/admin/pages/'.length)); const body = await readJson(request);
    const markdown = validateMarkdown(body.markdown); const now = Date.now();
    const titles = { rules: 'Rules', privacy: 'Privacy', refunds: 'Refunds', contact: 'Contact' };
    await env.DB.prepare('UPDATE site_pages SET markdown = ?, updated_at = ? WHERE page_key = ?').bind(markdown, now, key).run();
    await auditAction(env, 'page.update', 'page', key); return json({ key, title: titles[key], markdown, updatedAt: now });
  }
  if (method === 'GET' && path === '/api/admin/settings') return json({ settings: await readSettings(env) });
  if (method === 'PUT' && path === '/api/admin/settings') {
    const settings = validateSettings(await readJson(request)); const now = Date.now();
    const statements = Object.entries({ phone: settings.phone, address_en: settings.addressEn, address_fa: settings.addressFa, default_gateway: settings.defaultGateway, visitors_choose_gateway: settings.visitorsChooseGateway ? '1' : '0' })
      .map(([key, value]) => env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at').bind(key, value, now));
    await env.DB.batch(statements); await auditAction(env, 'settings.update', 'settings', 'site'); return json({ settings });
  }
  if (method === 'GET' && path === '/api/admin/gateways') return json({ gateways: await listGateways(env) });
  if (method === 'GET' && path === '/api/admin/test-payments') {
    const result = await env.DB.prepare(`SELECT o.id, p.slug AS product_slug, p.title AS product_title, o.amount_toman, o.gateway_key, o.status, o.provider_reference, o.created_at, o.verified_at
      FROM test_payment_orders o JOIN products p ON p.id=o.product_id ORDER BY o.created_at DESC LIMIT 200`).all();
    return json({ orders: result.results || [] });
  }
  const gatewayMatch = path.match(/^\/api\/admin\/gateways\/([a-z0-9_-]{1,40})$/);
  if (gatewayMatch && method === 'PUT') {
    const input = validateGateway(Object.assign({ gatewayKey: gatewayMatch[1] }, await readJson(request)));
    const current = await env.DB.prepare('SELECT credential_set FROM gateways WHERE gateway_key = ?').bind(input.key).first();
    if (!current) throw new HttpError(404, 'Gateway not found');
    if (input.enabled && !ZIBAL_DOCS_VERIFIED) throw new HttpError(409, 'This gateway remains disabled until official documentation is reviewed in B4');
    const hasCredential = Boolean(input.credentials) || Boolean(current.credential_set);
    if (input.enabled && !hasCredential) throw new HttpError(400, 'Set gateway credentials before enabling it');
    const encrypted = input.credentials ? await encryptSecret(env, input.credentials) : null; const now = Date.now();
    if (encrypted) {
      await env.DB.prepare('UPDATE gateways SET display_name=?, enabled=?, mode=?, priority=?, credential_set=1, credentials_ciphertext=?, credentials_key_version=?, updated_at=? WHERE gateway_key=?')
        .bind(input.displayName, input.enabled ? 1 : 0, input.mode, input.priority, encrypted.ciphertext, encrypted.keyVersion, now, input.key).run();
    } else {
      await env.DB.prepare('UPDATE gateways SET display_name=?, enabled=?, mode=?, priority=?, updated_at=? WHERE gateway_key=?')
        .bind(input.displayName, input.enabled ? 1 : 0, input.mode, input.priority, now, input.key).run();
    }
    await auditAction(env, 'gateway.update', 'gateway', input.key); return json({ gateway: await readGateway(env, input.key) });
  }
  if (method === 'GET' && path === '/api/admin/entries') {
    const product = url.searchParams.get('product') || ''; const payment = url.searchParams.get('payment') || ''; const state = url.searchParams.get('status') || '';
    if (payment && !['pending','paid','failed','refunded'].includes(payment)) throw new HttpError(400, 'Payment filter is invalid');
    if (state && !['active','cancelled'].includes(state)) throw new HttpError(400, 'Entry status filter is invalid');
    const rows = await env.DB.prepare(`SELECT e.id, e.product_id, e.full_name, e.phone, e.contact_method, e.postal_address, e.postal_code, e.entry_status, e.payment_status, e.payment_reference, e.created_at, p.slug AS product_slug, p.title AS product_title
      FROM entries e JOIN products p ON p.id=e.product_id WHERE (?='' OR e.product_id=?) AND (?='' OR e.payment_status=?) AND (?='' OR e.entry_status=?) ORDER BY e.created_at DESC LIMIT 500`)
      .bind(product, product, payment, payment, state, state).all();
    return json({ entries: rows.results || [] });
  }
  if (method === 'GET' && path === '/api/admin/entries.csv') return exportEntries(env, url);
  const entryMatch = path.match(/^\/api\/admin\/entries\/([A-Za-z0-9_-]{1,80})$/);
  if (entryMatch && method === 'PATCH') {
    const body = await readJson(request); if (!['active', 'cancelled'].includes(body.status)) throw new HttpError(400, 'Entry status is invalid');
    const result = await env.DB.prepare('UPDATE entries SET entry_status = ? WHERE id = ?').bind(body.status, entryMatch[1]).run();
    if (!result.meta || result.meta.changes !== 1) throw new HttpError(404, 'Entry not found');
    await auditAction(env, 'entry.status.update', 'entry', entryMatch[1]); return json({ ok: true });
  }
  if (entryMatch && method === 'DELETE') {
    const entry = await env.DB.prepare('SELECT id FROM entries WHERE id = ?').bind(entryMatch[1]).first();
    if (!entry) throw new HttpError(404, 'Entry not found');
    const payments = await env.DB.prepare('SELECT count(*) AS count FROM gateway_payments WHERE entry_id = ?').bind(entryMatch[1]).first();
    if (payments.count) throw new HttpError(409, 'Entry has payment records and cannot be deleted');
    await env.DB.prepare('DELETE FROM entries WHERE id = ?').bind(entryMatch[1]).run();
    await auditAction(env, 'entry.delete', 'entry', entryMatch[1]); return json({ ok: true });
  }
  if (method === 'GET' && path === '/api/admin/sessions') return json({ sessions: await listSessions(env, session.id) });
  if (method === 'POST' && path === '/api/admin/password') {
    const body = await readJson(request, 8 * 1024); await changePassword(env, body);
    const response = json({ ok: true, signedOutEverywhere: true }); response.headers.append('Set-Cookie', expiredCookie('__Host-zarbang_session')); return response;
  }
  if (method === 'POST' && path === '/api/admin/totp/start') {
    const body = await readJson(request, 4 * 1024);
    const admin = await env.DB.prepare('SELECT totp_ciphertext, totp_key_version FROM admins WHERE id=1').first();
    const currentSecret = await decryptSecret(env, admin.totp_key_version, admin.totp_ciphertext);
    if (!await verifyTotp(currentSecret, body.currentTotpCode)) throw new HttpError(401, 'Authenticator code is invalid');
    const result = await beginTotpSetup(env, session.id); return json(result);
  }
  if (method === 'POST' && path === '/api/admin/totp/confirm') {
    const body = await readJson(request, 4 * 1024); const codes = await confirmTotpSetup(env, session.id, body.code); return json({ recoveryCodes: codes, shownOnce: true });
  }
  if (method === 'POST' && path === '/api/admin/recovery/regenerate') {
    const body = await readJson(request, 4 * 1024); const admin = await env.DB.prepare('SELECT totp_ciphertext, totp_key_version FROM admins WHERE id=1').first();
    const secret = await decryptSecret(env, admin.totp_key_version, admin.totp_ciphertext);
    if (!await verifyTotp(secret, body.totpCode)) throw new HttpError(401, 'Authenticator code is invalid');
    const codes = await createRecoveryCodes(env); return json({ recoveryCodes: codes, shownOnce: true });
  }
  if (method === 'POST' && path === '/api/admin/sessions/logout-all') {
      const body = await readJson(request, 4 * 1024); const admin = await env.DB.prepare('SELECT totp_ciphertext, totp_key_version FROM admins WHERE id=1').first();
      const secret = await decryptSecret(env, admin.totp_key_version, admin.totp_ciphertext);
      if (!await verifyTotp(secret, body.totpCode)) throw new HttpError(401, 'Authenticator code is invalid');
    await logoutAll(env); await auditAction(env, 'admin.session.logout_all', 'session', session.id);
    const response = json({ ok: true }); response.headers.append('Set-Cookie', expiredCookie('__Host-zarbang_session')); return response;
  }
  if (method === 'GET' && path === '/api/admin/audit') {
    const result = await env.DB.prepare('SELECT id, action, entity_type, entity_id, created_at FROM audit_log ORDER BY id DESC LIMIT 200').all(); return json({ events: result.results || [] });
  }
  return null;
}

async function readSettings(env) {
  const rows = await env.DB.prepare('SELECT setting_key, setting_value FROM site_settings').all(); const values = Object.create(null);
  (rows.results || []).forEach((row) => { values[row.setting_key] = row.setting_value; });
  return { phone: values.phone || '', addressEn: values.address_en || '', addressFa: values.address_fa || '', defaultGateway: values.default_gateway || 'zibal', visitorsChooseGateway: values.visitors_choose_gateway === '1' };
}

async function readGateway(env, key) {
  const row = await env.DB.prepare('SELECT gateway_key, display_name, enabled, mode, priority, credential_set, credentials_key_version FROM gateways WHERE gateway_key=?').bind(key).first();
  if (!row) return null;
  return { gatewayKey: row.gateway_key, displayName: row.display_name, enabled: Boolean(row.enabled), mode: row.mode, priority: row.priority, credentialSet: Boolean(row.credential_set), credentialKeyVersion: row.credentials_key_version || null, verified: row.gateway_key === 'zibal' && ZIBAL_DOCS_VERIFIED };
}

async function listGateways(env) {
  const rows = await env.DB.prepare('SELECT gateway_key FROM gateways ORDER BY priority ASC').all();
  return Promise.all((rows.results || []).map((row) => readGateway(env, row.gateway_key)));
}

async function exportEntries(env, url) {
  const product = url.searchParams.get('product') || ''; const status = url.searchParams.get('status') || '';
  if (status && !['active', 'cancelled'].includes(status)) throw new HttpError(400, 'Entry status filter is invalid');
  const rows = await env.DB.prepare(`SELECT e.full_name, e.phone, e.contact_method, e.postal_address, e.postal_code, p.title AS product_title, e.entry_status, e.payment_status, e.created_at, e.payment_reference
    FROM entries e JOIN products p ON p.id=e.product_id WHERE (?='' OR e.product_id=?) AND (?='' OR e.entry_status=?) ORDER BY e.created_at DESC LIMIT 5000`).bind(product, product, status, status).all();
  const headers = ['نام', 'تلفن', 'روش تماس', 'نشانی پستی', 'کد پستی', 'محصول', 'وضعیت ورودی', 'وضعیت پرداخت', 'زمان ثبت', 'کد پیگیری'];
  const lines = [headers.map(parseCsvCell).join(',')];
  for (const row of rows.results || []) lines.push([row.full_name, row.phone, row.contact_method, row.postal_address, row.postal_code, row.product_title, row.entry_status, row.payment_status, new Date(row.created_at).toISOString(), row.payment_reference || ''].map(parseCsvCell).join(','));
  return new Response('\ufeff' + lines.join('\r\n'), { headers: { 'Content-Type': 'text/csv;charset=utf-8', 'Content-Disposition': 'attachment; filename="zarbang-entries.csv"', 'Cache-Control': 'no-store' } });
}

async function handleApi(request, env) {
  const url = new URL(request.url), path = url.pathname;
  if (request.method === 'OPTIONS') {
    const origin = request.headers.get('Origin') || '';
    let allowed = origin === env.PUBLIC_ORIGIN;
    if (!allowed && env.LOCAL_PAYMENT_SIMULATOR === 'true') {
      try { const parsed = new URL(origin); allowed = parsed.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname); } catch (_) { allowed = false; }
    }
    if (!allowed) return json({ error: 'Origin not allowed' }, 403);
    return withCors(new Response(null, { status: 204 }), request, env);
  }
  const isPublic = path.startsWith('/api/public/');
  if (isPublic) return withCors(await handlePublic(request, env, url), request, env);
  if (!path.startsWith('/api/')) return json({ error: 'Not found' }, 404);
  const session = await getAdminSession(request, env);
  if (path.startsWith('/api/auth/')) {
    const response = await handleAuth(request, env, url, session);
    if (response) return response;
  }
  if (!session) throw new HttpError(401, 'Authentication required');
  if (request.method !== 'GET') {
    requireOrigin(request, env);
    await requireSessionCsrf(request, session);
  }
  const response = await handleAdmin(request, env, url, session);
  return response || json({ error: 'Not found' }, 404);
}

async function serveAssets(request, env) {
  const path = new URL(request.url).pathname;
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'Method not allowed' }, 405);
  if (path === '/' || path === '/admin') return Response.redirect(new URL('/admin/', request.url), 302);
  if (path === '/login') return Response.redirect(new URL('/login/', request.url), 302);
  if (path === '/login/' || path.startsWith('/login/')) {
    const allowed = new Set(['/login/index.html', '/login/login.css', '/login/login.js']);
    const assetPath = path === '/login/' ? '/login/' : path;
    if (path !== '/login/' && !allowed.has(assetPath)) return json({ error: 'Not found' }, 404);
    const assetRequest = new Request(new URL(assetPath, request.url), request);
    const asset = await env.ASSETS.fetch(assetRequest);
    const response = new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers: new Headers(asset.headers) });
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    return response;
  }
  if (path === '/admin/' || path.startsWith('/admin/')) {
    const session = await getAdminSession(request, env);
    if (!session) return Response.redirect(new URL('/login/', request.url), 302);
    const allowed = new Set(['/admin/index.html', '/admin/admin.css', '/admin/admin.js']);
    const assetPath = path === '/admin/' ? '/admin/' : path;
    if (path !== '/admin/' && !allowed.has(assetPath)) return json({ error: 'Not found' }, 404);
    const assetRequest = new Request(new URL(assetPath, request.url), request);
    const asset = await env.ASSETS.fetch(assetRequest);
    const response = new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers: new Headers(asset.headers) });
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    return response;
  }
  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request, env) {
    let response, adminSurface = false;
    try {
      const path = new URL(request.url).pathname;
      if (path.startsWith('/api/')) response = await handleApi(request, env);
      else { adminSurface = true; response = await serveAssets(request, env); }
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : 'Request could not be completed';
      response = json({ error: message }, status);
    }
    if (new URL(request.url).pathname.startsWith('/api/public/')) response = withCors(response, request, env);
    return applySecurity(response, adminSurface || new URL(request.url).pathname.startsWith('/api/admin/'));
  }
};
