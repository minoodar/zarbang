import { audit } from './audit.js';
import {
  assertAdminOperationNotLocked, beginTotpSetup, buildSessionResponse,
  changePassword, clearAdminOperationFailures, confirmTotpSetup, consumePublicCsrf,
  consumeTotpStep, createFirstAdmin, createRecoveryCodes, expiredCookie,
  finishLogin, getAdminSession, isAllowedPublicOrigin, issueCsrf, listSessions, logoutAll,
  readCookies, recordAdminOperationFailure, recordLoginFailure, requireDoubleSubmitCsrf,
  requireOrigin, requireSessionCsrf, startLogin, validateSetupToken, cookie
} from './auth.js';
import { getGatewayAdapter, listGatewayAdapters } from './gateways/registry.js';
import { handleCustomer } from './customer-auth.js';
import { customerSurfaceLive } from './customer-flags.js';
import { drainCustomerEmailOutbox } from './customer-email.js';
import { simulatorAdapter } from './gateways/simulator.js';
import { toPublicProduct } from './public-catalog.js';
import { ZIBAL_DOCS_VERIFIED } from './gateways/zibal.js';
import {
  constantTimeEqual, decryptSecret, encryptSecret, hashRecoveryCode, keyedHash, newTotpSecret,
  randomToken, sha256, totpUri
} from './security.js';
import {
  HttpError, parseCsvCell, requireString, validateEntry, validateGateway,
  validateContactSettings, validateEnamadSettings, validateMarkdown, validatePageKey, validateProduct, validateSettings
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
const VISITOR_HEARTBEAT_MS = 90 * 1000;
const VISITOR_ACTIVE_WINDOW_MS = 5 * 60 * 1000;
const VISITOR_COOKIE_MAX_AGE = 365 * 24 * 60 * 60;
const VISITOR_RETENTION_MS = 365 * 24 * 60 * 60 * 1000;
const VISITOR_RATE_WINDOW_MS = 60 * 60 * 1000;
const VISITOR_NEW_ID_LIMIT = 500;
const ENAMAD_DEFAULT = Object.freeze({ id: '26727', code: 'qnBLcFM2jMY3t8TbLl1y', enabled: true });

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
  const allowedOrigin = isAllowedPublicOrigin(origin, env) ? origin : null;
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

async function runAdminSecurityOperation(env, operation, handler) {
  const key = await assertAdminOperationNotLocked(env, operation);
  try {
    const result = await handler();
    await clearAdminOperationFailures(key, env);
    return result;
  } catch (error) {
    if (error instanceof HttpError && (error.status === 400 || error.status === 401)) {
      await recordAdminOperationFailure(key, env);
      try { await auditAction(env, 'admin.security.failed', 'admin', operation); } catch (_) {}
      try {
        const state = await env.DB.prepare('SELECT locked_until FROM admin_operation_limits WHERE key_hash = ?').bind(key).first();
        if (state && state.locked_until && state.locked_until > Date.now()) {
          await auditAction(env, 'admin.security.throttled', 'admin', operation);
        }
      } catch (_) {}
    }
    throw error;
  }
}

function maskPhone(phone) {
  let digitsToMask = Math.max(0, Array.from(String(phone || '')).filter((char) => /[0-9۰-۹٠-٩]/.test(char)).length - 4);
  return Array.from(String(phone || ''), (char) => {
    if (!/[0-9۰-۹٠-٩]/.test(char)) return char;
    if (digitsToMask > 0) { digitsToMask -= 1; return '•'; }
    return char;
  }).join('');
}

async function handlePublic(request, env, url) {
  const path = url.pathname;
  if (request.method === 'GET' && path === '/api/public/enamad') {
    const { id, code, enabled } = await readEnamadSettings(env);
    return json({ id, code, enabled });
  }
  if (request.method === 'GET' && path === '/api/public/site') {
    const products = (await listProducts(env, true)).map((product) => toPublicProduct(product));
    const [pageRows, settingRows] = await Promise.all([
      env.DB.prepare('SELECT page_key, title, markdown FROM site_pages ORDER BY page_key').all(),
      env.DB.prepare("SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN ('phone','address_en','address_fa')").all()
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
  if (request.method === 'GET' && path === '/api/public/csrf') return issueCsrf(request, env, { setCookie: false });
  if (request.method === 'POST' && path === '/api/public/visitor-stats') return recordVisitorPresence(request, env);
  if (request.method === 'POST' && path === '/api/public/entries') return createPublicEntry(request, env);
  if (request.method === 'POST' && path === '/api/public/test-payments') return createTestPayment(request, env);
  const testPaymentMatch = path.match(/^\/api\/public\/test-payments\/([A-Za-z0-9_-]{20,40})\/complete$/);
  if (request.method === 'POST' && testPaymentMatch) return completeTestPayment(request, env, testPaymentMatch[1]);
  return json({ error: 'Not found' }, 404);
}

function isAutomatedVisitor(request) {
  if (request.cf && request.cf.botManagement && request.cf.botManagement.verifiedBot === true) return true;
  const userAgent = request.headers.get('User-Agent') || '';
  return !userAgent || /(?:bot|crawler|spider|scraper|headless|phantom|curl|wget|python-requests|go-http-client|httpclient|java\/)/i.test(userAgent);
}

function visitorCookieValue(request) {
  const cookies = request.headers.get('Cookie') || '';
  const matches = Array.from(cookies.matchAll(/(?:^|;\s*)__Host-zarbang_visitor=([^;]*)/g));
  return matches.length === 1 ? matches[0][1] : '';
}

async function verifyVisitorIdentifier(value, env, now) {
  const match = String(value || '').match(/^v1\.([0-9]{1,12})\.([A-Za-z0-9_-]{32})\.([a-f0-9]{64})$/);
  if (!match) return null;
  const expiresAt = Number(match[1]);
  const nowSeconds = Math.floor(now / 1000);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= nowSeconds || expiresAt > nowSeconds + VISITOR_COOKIE_MAX_AGE + 1) return null;
  const unsigned = 'v1.' + match[1] + '.' + match[2];
  const expected = await keyedHash(env.HASH_KEY, 'public-visitor-cookie-signature:' + unsigned);
  if (!constantTimeEqual(expected, match[3])) return null;
  return keyedHash(env.HASH_KEY, 'public-visitor-identity:' + match[2]);
}

async function issueVisitorIdentifier(env, now) {
  const expiresAt = Math.floor(now / 1000) + VISITOR_COOKIE_MAX_AGE;
  const unsigned = 'v1.' + expiresAt + '.' + randomToken(24);
  const signature = await keyedHash(env.HASH_KEY, 'public-visitor-cookie-signature:' + unsigned);
  return unsigned + '.' + signature;
}

async function allowNewVisitor(request, env, now) {
  // Cloudflare supplies CF-Connecting-IP at its edge. Outside Cloudflare, a
  // shared bucket is used so a missing header cannot bypass this control.
  const ip = request.headers.get('CF-Connecting-IP') || 'unavailable';
  const rateKeyHash = await keyedHash(env.HASH_KEY, 'public-visitor-rate:' + ip);
  const windowStart = Math.floor(now / VISITOR_RATE_WINDOW_MS) * VISITOR_RATE_WINDOW_MS;
  const result = await env.VISITOR_DB.prepare(`INSERT INTO public_visitor_rate_limits(rate_key_hash, window_started_at, request_count, expires_at)
    VALUES (?, ?, 1, ?)
    ON CONFLICT(rate_key_hash) DO UPDATE SET
      request_count = CASE WHEN public_visitor_rate_limits.window_started_at = ? THEN public_visitor_rate_limits.request_count + 1 ELSE 1 END,
      window_started_at = excluded.window_started_at,
      expires_at = excluded.expires_at
    WHERE public_visitor_rate_limits.window_started_at <> ? OR public_visitor_rate_limits.request_count < ?`)
    .bind(rateKeyHash, windowStart, windowStart + VISITOR_RATE_WINDOW_MS * 2,
      windowStart, windowStart, VISITOR_NEW_ID_LIMIT).run();
  if (!result || !result.meta || Number(result.meta.changes) !== 1) {
    throw new HttpError(429, 'Visitor statistics are temporarily rate limited');
  }
}

async function recordVisitorPresence(request, env) {
  requireOrigin(request, env, true);
  await consumePublicCsrf(request, env);
  const body = await readJson(request, 1024);
  if (Object.keys(body).length) throw new HttpError(400, 'Visitor presence request must be empty');
  if (isAutomatedVisitor(request)) throw new HttpError(404, 'Not found');

  const now = Date.now();
  const suppliedToken = visitorCookieValue(request);
  let visitorHash = await verifyVisitorIdentifier(suppliedToken, env, now);
  let issuedToken = '';
  if (!visitorHash) {
    issuedToken = await issueVisitorIdentifier(env, now);
    visitorHash = await verifyVisitorIdentifier(issuedToken, env, now);
  }
  const row = await env.VISITOR_DB.prepare('SELECT last_heartbeat_at FROM public_visitors WHERE visitor_hash = ?').bind(visitorHash).first();
  if (!row) await allowNewVisitor(request, env, now);
  if (!row || Number(row.last_heartbeat_at) <= now - VISITOR_HEARTBEAT_MS) {
    if (!row) {
      await env.VISITOR_DB.prepare('DELETE FROM public_visitors WHERE first_seen_at < ?').bind(now - VISITOR_RETENTION_MS).run();
      await env.VISITOR_DB.prepare('DELETE FROM public_visitor_rate_limits WHERE expires_at <= ?').bind(now).run();
    }
    await env.VISITOR_DB.prepare(`INSERT INTO public_visitors(visitor_hash, first_seen_at, last_heartbeat_at, active_until)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(visitor_hash) DO UPDATE SET last_heartbeat_at = excluded.last_heartbeat_at, active_until = excluded.active_until
      WHERE public_visitors.last_heartbeat_at <= ?`)
      .bind(visitorHash, now, now, now + VISITOR_ACTIVE_WINDOW_MS, now - VISITOR_HEARTBEAT_MS).run();
  }

  const counts = await env.VISITOR_DB.prepare(`SELECT COUNT(*) AS total_unique_visitors,
      COALESCE(SUM(CASE WHEN active_until > ? THEN 1 ELSE 0 END), 0) AS active_visitors
    FROM public_visitors WHERE first_seen_at >= ?`).bind(now, now - VISITOR_RETENTION_MS).first();
  const response = json({
    activeVisitors: Number(counts && counts.active_visitors) || 0,
    totalUniqueVisitors: Number(counts && counts.total_unique_visitors) || 0
  });
  if (issuedToken) response.headers.append('Set-Cookie', cookie('__Host-zarbang_visitor', issuedToken, VISITOR_COOKIE_MAX_AGE));
  return response;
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
    const hasAdmin = await env.DB.prepare('SELECT id FROM admins WHERE id = 1').first();
    if (hasAdmin) throw new HttpError(409, 'Initial setup is already complete');
    if (!await validateSetupToken(env, body.setupToken)) throw new HttpError(403, 'Setup token is invalid or expired');
    const codes = await createFirstAdmin(env, body, body.setupToken);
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
    await auditAction(env, 'admin.login', 'admin', '1');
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
    await auditAction(env, 'admin.logout', 'session', session.id);
    const response = json({ ok: true });
    [expiredCookie('__Host-zarbang_session'), expiredCookie('__Host-zarbang_csrf', false), expiredCookie('__Host-zarbang_challenge')]
      .forEach((value) => response.headers.append('Set-Cookie', value));
    return response;
  }
  return null;
}

function isDuplicateSlugError(error) {
  return /UNIQUE constraint failed: products\.slug/i.test(String((error && error.message) || ''));
}

async function handleAdmin(request, env, url, session) {
  const method = request.method, path = url.pathname;
  if (method === 'GET' && path === '/api/admin/summary') {
    const [products, entries, paidEntries, paidSum] = await Promise.all([
      env.DB.prepare('SELECT count(*) AS count FROM products WHERE hidden = 0').first(),
      env.DB.prepare('SELECT count(*) AS count FROM entries').first(),
      env.DB.prepare("SELECT count(*) AS count FROM entries WHERE payment_status = 'paid'").first(),
      env.DB.prepare("SELECT COALESCE(sum(amount_toman), 0) AS sum FROM gateway_payments WHERE status = 'paid'").first()
    ]);
    return json({ products: products.count, entries: entries.count, paid: paidEntries.count, paidToman: paidSum.sum });
  }
  if (method === 'GET' && path === '/api/admin/products') return json({ products: await listProducts(env) });
  if (method === 'POST' && path === '/api/admin/products') {
    const body = validateProduct(await readJson(request));
    const id = randomToken(16), now = Date.now();
    try {
      await env.DB.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman, entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, body.slug, body.title, body.description, JSON.stringify(body.specs), body.artworkKey, body.basePriceToman, body.entryFeeToman, body.opensAt, body.closesAt, body.status, body.hidden ? 1 : 0, body.displayOrder, now, now).run();
    } catch (error) {
      if (isDuplicateSlugError(error)) throw new HttpError(409, 'This slug is already in use');
      throw error;
    }
    await auditAction(env, 'product.create', 'product', id);
    const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
    return json({ product: productFromRow(row) }, 201);
  }
  const productMatch = path.match(/^\/api\/admin\/products\/([A-Za-z0-9_-]{1,80})$/);
  if (productMatch && method === 'PUT') {
    const body = validateProduct(await readJson(request)); const id = productMatch[1]; const now = Date.now();
    let result;
    try {
      result = await env.DB.prepare(`UPDATE products SET slug=?, title=?, description=?, specs_json=?, artwork_key=?, base_price_toman=?, entry_fee_toman=?, opens_at=?, closes_at=?, status=?, hidden=?, display_order=?, updated_at=? WHERE id=?`)
        .bind(body.slug, body.title, body.description, JSON.stringify(body.specs), body.artworkKey, body.basePriceToman, body.entryFeeToman, body.opensAt, body.closesAt, body.status, body.hidden ? 1 : 0, body.displayOrder, now, id).run();
    } catch (error) {
      if (isDuplicateSlugError(error)) throw new HttpError(409, 'This slug is already in use');
      throw error;
    }
    if (!result.meta || result.meta.changes !== 1) throw new HttpError(404, 'Product not found');
    await auditAction(env, body.hidden ? 'product.hide' : 'product.update', 'product', id);
    const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first(); return json({ product: productFromRow(row) });
  }
  if (productMatch && method === 'DELETE') {
    const id = productMatch[1];
    const [entries, testOrders] = await Promise.all([
      env.DB.prepare('SELECT count(*) AS count FROM entries WHERE product_id = ?').bind(id).first(),
      env.DB.prepare('SELECT count(*) AS count FROM test_payment_orders WHERE product_id = ?').bind(id).first()
    ]);
    if (entries.count) throw new HttpError(409, 'Product has entries. Hide it instead of deleting it.');
    if (testOrders.count) throw new HttpError(409, 'Product has test payment records and cannot be deleted');
    let result;
    try {
      result = await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
    } catch (_) {
      throw new HttpError(409, 'Product has related records and cannot be deleted');
    }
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
  if (method === 'PUT' && path === '/api/admin/settings/contact') {
    const settings = validateContactSettings(await readJson(request)); const now = Date.now();
    const statements = Object.entries({ phone: settings.phone, address_en: settings.addressEn, address_fa: settings.addressFa })
      .map(([key, value]) => env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at').bind(key, value, now));
    await env.DB.batch(statements);
    await auditAction(env, 'settings.update', 'settings', 'site');
    return json({ settings });
  }
  if (method === 'GET' && path === '/api/admin/settings') return json({ settings: await readSettings(env) });
  if (method === 'PUT' && path === '/api/admin/settings') {
    const settings = validateSettings(await readJson(request)); const now = Date.now();
    const statements = Object.entries({ phone: settings.phone, address_en: settings.addressEn, address_fa: settings.addressFa, default_gateway: settings.defaultGateway, visitors_choose_gateway: settings.visitorsChooseGateway ? '1' : '0' })
      .map(([key, value]) => env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at').bind(key, value, now));
    await env.DB.batch(statements); await auditAction(env, 'settings.update', 'settings', 'site'); return json({ settings });
  }
  if (method === 'GET' && path === '/api/admin/gateways') return json({ gateways: await listGateways(env) });
  if (method === 'GET' && path === '/api/admin/enamad') {
    const enamad = await readEnamadSettings(env);
    const previous = await readPreviousEnamadSettings(env);
    return json({ enamad, hasPrevious: Boolean(previous), embedCode: buildEnamadEmbedCode(enamad) });
  }
  if (method === 'PUT' && path === '/api/admin/enamad') {
    const enamad = validateEnamadSettings(await readJson(request));
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?)')
        .bind('enamad_config', JSON.stringify(ENAMAD_DEFAULT), now),
      env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, (SELECT setting_value FROM site_settings WHERE setting_key = ?), ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
        .bind('enamad_previous_config', 'enamad_config', now),
      env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
        .bind('enamad_config', JSON.stringify(enamad), now),
      env.DB.prepare('INSERT INTO audit_log(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)')
        .bind('settings.update', 'settings', 'enamad', now)
    ]);
    return json({ enamad, hasPrevious: true, embedCode: buildEnamadEmbedCode(enamad), updatedAt: now });
  }
  if (method === 'POST' && path === '/api/admin/enamad/restore') {
    const body = await readJson(request);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) throw new HttpError(400, 'Restore request must be empty');
    const previous = await readPreviousEnamadSettings(env);
    if (!previous) throw new HttpError(409, 'No previous Enamad configuration is available');
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?)')
        .bind('enamad_config', JSON.stringify(ENAMAD_DEFAULT), now),
      env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, (SELECT setting_value FROM site_settings WHERE setting_key = ?), ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
        .bind('enamad_restore_temp', 'enamad_config', now),
      env.DB.prepare('UPDATE site_settings SET setting_value = (SELECT setting_value FROM site_settings WHERE setting_key = ?) , updated_at = ? WHERE setting_key = ?')
        .bind('enamad_previous_config', now, 'enamad_config'),
      env.DB.prepare('UPDATE site_settings SET setting_value = (SELECT setting_value FROM site_settings WHERE setting_key = ?) , updated_at = ? WHERE setting_key = ?')
        .bind('enamad_restore_temp', now, 'enamad_previous_config'),
      env.DB.prepare('DELETE FROM site_settings WHERE setting_key = ?').bind('enamad_restore_temp'),
      env.DB.prepare('INSERT INTO audit_log(action, entity_type, entity_id, created_at) VALUES (?, ?, ?, ?)')
        .bind('settings.restore', 'settings', 'enamad', now)
    ]);
    const enamad = await readEnamadSettings(env);
    return json({ enamad, hasPrevious: true, embedCode: buildEnamadEmbedCode(enamad), restoredAt: now });
  }
  if (method === 'GET' && path === '/api/admin/orders') {
    const pageValue = url.searchParams.get('page');
    const limitValue = url.searchParams.get('limit');
    const page = pageValue == null ? 1 : Number(pageValue);
    const requestedLimit = limitValue == null ? 20 : Number(limitValue);
    if (!Number.isSafeInteger(page) || page < 1) throw new HttpError(400, 'Page must be a positive integer');
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) throw new HttpError(400, 'Limit must be a positive integer');
    const limit = Math.min(requestedLimit, 50);
    const status = (url.searchParams.get('status') || '').trim();
    const gateway = (url.searchParams.get('gateway') || '').trim();
    const q = (url.searchParams.get('q') || '').trim();
    if (status && !['pending', 'paid', 'failed', 'refunded'].includes(status)) throw new HttpError(400, 'Order status filter is invalid');
    if (gateway && !['zibal', 'simulator'].includes(gateway)) throw new HttpError(400, 'Gateway filter is invalid');
    if (q.length > 100) throw new HttpError(400, 'Search query is too long');
    const offset = (page - 1) * limit;
    if (!Number.isSafeInteger(offset)) throw new HttpError(400, 'Page is too large');

    if (gateway === 'simulator') {
      const pagination = { page, limit, total: 0, total_pages: 1 };
      if (status && !['pending', 'paid', 'failed'].includes(status)) return json({ items: [], pagination });
      const conditions = [];
      const values = [];
      if (status) { conditions.push('o.status = ?'); values.push(status); }
      if (q) {
        const term = '%' + q + '%';
        conditions.push('(o.id LIKE ? OR o.provider_reference LIKE ? OR p.title LIKE ?)');
        values.push(term, term, term);
      }
      const from = 'FROM test_payment_orders AS o JOIN products AS p ON p.id = o.product_id';
      const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
      const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS total ${from} ${where}`).bind(...values).first();
      const total = Number(totalRow && totalRow.total) || 0;
      const result = await env.DB.prepare(`SELECT o.id, o.product_id, p.title AS product_title, o.amount_toman,
          o.gateway_key, o.status, o.provider_reference, o.created_at, o.verified_at
        ${from} ${where}
        ORDER BY o.created_at DESC, o.id DESC
        LIMIT ? OFFSET ?`).bind(...values, limit, offset).all();
      const items = (result.results || []).map((row) => ({
        id: row.id, product_id: row.product_id, product_title: row.product_title,
        participant_name: null, payment_status: row.status, attempt_status: row.status,
        amount_toman: row.amount_toman, gateway_key: 'simulator', provider_reference: row.provider_reference,
        attempt_created_at: row.created_at, created_at: row.created_at, verified_at: row.verified_at, simulated: true
      }));
      return json({ items, pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) } });
    }

    const conditions = [];
    const values = [];
    if (status) { conditions.push('e.payment_status = ?'); values.push(status); }
    if (gateway) {
      conditions.push('EXISTS (SELECT 1 FROM gateway_payments AS g WHERE g.entry_id = e.id AND g.gateway_key = ?)');
      values.push(gateway);
    }
    if (q) {
      const term = '%' + q + '%';
      conditions.push('(e.id LIKE ? OR e.full_name LIKE ? OR EXISTS (SELECT 1 FROM gateway_payments AS g2 WHERE g2.entry_id = e.id AND COALESCE(g2.provider_reference, \'\') LIKE ?))');
      values.push(term, term, term);
    }
    const from = `FROM entries AS e
      JOIN products AS p ON p.id = e.product_id
      LEFT JOIN gateway_payments AS gp ON gp.id = (
        SELECT latest.id FROM gateway_payments AS latest
        WHERE latest.entry_id = e.id
        ORDER BY latest.created_at DESC, latest.id DESC
        LIMIT 1
      )`;
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS total ${from} ${where}`).bind(...values).first();
    const result = await env.DB.prepare(`SELECT e.id AS id, e.product_id,
        p.title AS product_title, e.full_name AS participant_name, e.payment_status,
        COALESCE(gp.amount_toman, p.entry_fee_toman) AS amount_toman,
        gp.gateway_key, gp.status AS attempt_status, gp.provider_reference, gp.created_at AS attempt_created_at,
        e.created_at
      ${from} ${where}
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT ? OFFSET ?`).bind(...values, limit, offset).all();
    const total = Number(totalRow && totalRow.total) || 0;
    const items = (result.results || []).map((row) => ({ ...row, simulated: false }));
    return json({ items, pagination: { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) } });
  }
  const orderMatch = path.match(/^\/api\/admin\/orders\/([A-Za-z0-9_-]{1,80})$/);
  if (method === 'GET' && orderMatch) {
    const orderId = orderMatch[1];
    const order = await env.DB.prepare(`SELECT e.id AS id, e.product_id,
        p.title AS product_title, e.full_name AS participant_name, e.phone,
        e.contact_method, e.payment_status, e.entry_status,
        COALESCE(gp.amount_toman, p.entry_fee_toman) AS amount_toman,
        gp.gateway_key, gp.provider_reference, e.created_at
      FROM entries AS e
      JOIN products AS p ON p.id = e.product_id
      LEFT JOIN gateway_payments AS gp ON gp.id = (
        SELECT latest.id FROM gateway_payments AS latest
        WHERE latest.entry_id = e.id
        ORDER BY latest.created_at DESC, latest.id DESC
        LIMIT 1
      )
      WHERE e.id = ?`).bind(orderId).first();
    if (!order) {
      const testOrder = await env.DB.prepare(`SELECT o.id, p.title AS product_title, o.amount_toman, o.status,
          o.provider_reference, o.created_at, o.verified_at
        FROM test_payment_orders AS o JOIN products AS p ON p.id = o.product_id
        WHERE o.id = ?`).bind(orderId).first();
      if (!testOrder) throw new HttpError(404, 'Order not found');
      return json({
        order: {
          id: testOrder.id, product_title: testOrder.product_title, participant_name: null, phone_masked: null,
          amount_toman: testOrder.amount_toman, payment_status: testOrder.status, gateway_key: 'simulator',
          provider_reference: testOrder.provider_reference, created_at: testOrder.created_at,
          verified_at: testOrder.verified_at, simulated: true
        },
        attempts: [],
        simulated: true
      });
    }
    const attempts = await env.DB.prepare(`SELECT id, gateway_key, amount_toman, status, provider_reference,
        attempt_no, provider_result_code, provider_status, failure_code, verification_attempts,
        callback_received_at, created_at, verified_at, updated_at
      FROM gateway_payments WHERE entry_id = ? ORDER BY created_at DESC, id DESC`).bind(order.id).all();
    const { phone, ...safeOrder } = order;
    return json({ order: { ...safeOrder, phone_masked: maskPhone(phone), simulated: false }, attempts: attempts.results || [] });
  }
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
    const rows = await env.DB.prepare(`SELECT e.id, e.product_id, e.full_name, e.contact_method, e.entry_status, e.payment_status, e.payment_reference, e.created_at, p.slug AS product_slug, p.title AS product_title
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
    try {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM idempotency_keys WHERE entry_id = ?').bind(entryMatch[1]),
        env.DB.prepare('DELETE FROM entries WHERE id = ?').bind(entryMatch[1])
      ]);
    } catch (_) {
      throw new HttpError(409, 'Entry has related records and cannot be deleted');
    }
    await auditAction(env, 'entry.delete', 'entry', entryMatch[1]); return json({ ok: true });
  }
  if (method === 'GET' && path === '/api/admin/sessions') return json({ sessions: await listSessions(env, session.id) });
  if (method === 'POST' && path === '/api/admin/password') {
    const body = await readJson(request, 8 * 1024);
    await runAdminSecurityOperation(env, 'password', async () => changePassword(env, body));
    const response = json({ ok: true, signedOutEverywhere: true });
    response.headers.append('Set-Cookie', expiredCookie('__Host-zarbang_session'));
    response.headers.append('Set-Cookie', expiredCookie('__Host-zarbang_csrf', false));
    return response;
  }
  if (method === 'POST' && path === '/api/admin/totp/start') {
    const body = await readJson(request, 4 * 1024);
    const result = await runAdminSecurityOperation(env, 'totp_start', async () => {
      const admin = await env.DB.prepare('SELECT totp_ciphertext, totp_key_version FROM admins WHERE id=1').first();
      const currentSecret = await decryptSecret(env, admin.totp_key_version, admin.totp_ciphertext);
      if (!await consumeTotpStep(env, currentSecret, body.currentTotpCode)) throw new HttpError(401, 'Authenticator code is invalid or already used');
      const setup = await beginTotpSetup(env, session.id);
      await auditAction(env, 'admin.totp.start', 'session', session.id);
      return setup;
    });
    return json(result);
  }
  if (method === 'POST' && path === '/api/admin/totp/confirm') {
    const body = await readJson(request, 4 * 1024);
    const codes = await runAdminSecurityOperation(env, 'totp_confirm', async () => confirmTotpSetup(env, session.id, body.code));
    return json({ recoveryCodes: codes, shownOnce: true });
  }
  if (method === 'POST' && path === '/api/admin/recovery/regenerate') {
    const body = await readJson(request, 4 * 1024);
    const codes = await runAdminSecurityOperation(env, 'recovery_regenerate', async () => {
      const admin = await env.DB.prepare('SELECT totp_ciphertext, totp_key_version FROM admins WHERE id=1').first();
      const secret = await decryptSecret(env, admin.totp_key_version, admin.totp_ciphertext);
      if (!await consumeTotpStep(env, secret, body.totpCode)) throw new HttpError(401, 'Authenticator code is invalid or already used');
      return createRecoveryCodes(env);
    });
    return json({ recoveryCodes: codes, shownOnce: true });
  }
  if (method === 'POST' && path === '/api/admin/sessions/logout-all') {
    const body = await readJson(request, 4 * 1024);
    await runAdminSecurityOperation(env, 'logout_all', async () => {
      const admin = await env.DB.prepare('SELECT totp_ciphertext, totp_key_version FROM admins WHERE id=1').first();
      const secret = await decryptSecret(env, admin.totp_key_version, admin.totp_ciphertext);
      if (!await consumeTotpStep(env, secret, body.totpCode)) throw new HttpError(401, 'Authenticator code is invalid or already used');
      await logoutAll(env);
      await auditAction(env, 'admin.session.logout_all', 'session', session.id);
    });
    const response = json({ ok: true });
    response.headers.append('Set-Cookie', expiredCookie('__Host-zarbang_session'));
    response.headers.append('Set-Cookie', expiredCookie('__Host-zarbang_csrf', false));
    return response;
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

async function readEnamadSettings(env) {
  const row = await env.DB.prepare('SELECT setting_value FROM site_settings WHERE setting_key = ?').bind('enamad_config').first();
  if (!row) return { ...ENAMAD_DEFAULT };
  try {
    return validateEnamadSettings(JSON.parse(row.setting_value));
  } catch (_) {
    throw new HttpError(500, 'Stored Enamad configuration is invalid');
  }
}

async function readPreviousEnamadSettings(env) {
  const row = await env.DB.prepare('SELECT setting_value FROM site_settings WHERE setting_key = ?').bind('enamad_previous_config').first();
  if (!row) return null;
  try {
    return validateEnamadSettings(JSON.parse(row.setting_value));
  } catch (_) {
    throw new HttpError(500, 'Stored previous Enamad configuration is invalid');
  }
}

function buildEnamadEmbedCode(settings) {
  const id = encodeURIComponent(settings.id);
  const code = encodeURIComponent(settings.code);
  return '<a href="https://trustseal.enamad.ir/?id=' + id + '&amp;Code=' + code + '" target="_blank" rel="noopener" referrerpolicy="origin"><img src="https://trustseal.enamad.ir/logo.aspx?id=' + id + '&amp;Code=' + code + '" code="' + code + '" referrerpolicy="origin" alt=""></a>';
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
  const product = url.searchParams.get('product') || ''; const status = url.searchParams.get('status') || ''; const payment = url.searchParams.get('payment') || '';
  if (status && !['active', 'cancelled'].includes(status)) throw new HttpError(400, 'Entry status filter is invalid');
  if (payment && !['pending', 'paid', 'failed', 'refunded'].includes(payment)) throw new HttpError(400, 'Payment filter is invalid');
  const rows = await env.DB.prepare(`SELECT e.full_name, e.phone, e.contact_method, e.postal_address, e.postal_code, p.title AS product_title, e.entry_status, e.payment_status, e.created_at, e.payment_reference
    FROM entries e JOIN products p ON p.id=e.product_id WHERE (?='' OR e.product_id=?) AND (?='' OR e.entry_status=?) AND (?='' OR e.payment_status=?) ORDER BY e.created_at DESC LIMIT 5000`).bind(product, product, status, status, payment, payment).all();
  const headers = ['نام', 'تلفن', 'روش تماس', 'نشانی پستی', 'کد پستی', 'محصول', 'وضعیت ورودی', 'وضعیت پرداخت', 'زمان ثبت', 'کد پیگیری'];
  const lines = [headers.map(parseCsvCell).join(',')];
  for (const row of rows.results || []) lines.push([row.full_name, row.phone, row.contact_method, row.postal_address, row.postal_code, row.product_title, row.entry_status, row.payment_status, new Date(row.created_at).toISOString(), row.payment_reference || ''].map(parseCsvCell).join(','));
  return new Response('\ufeff' + lines.join('\r\n'), { headers: { 'Content-Type': 'text/csv;charset=utf-8', 'Content-Disposition': 'attachment; filename="zarbang-entries.csv"', 'Cache-Control': 'no-store' } });
}

async function handleApi(request, env) {
  const url = new URL(request.url), path = url.pathname;
  if (request.method === 'OPTIONS') {
    const origin = request.headers.get('Origin') || '';
    if (!isAllowedPublicOrigin(origin, env)) return json({ error: 'Origin not allowed' }, 403);
    return withCors(new Response(null, { status: 204 }), request, env);
  }
  const isPublic = path.startsWith('/api/public/');
  if (isPublic) return withCors(await handlePublic(request, env, url), request, env);
  if (path.startsWith('/api/customer/')) return await handleCustomer(request, env, url);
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
  if (path === '/login/' && await getAdminSession(request, env)) {
    return Response.redirect(new URL('/admin/', request.url), 302);
  }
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
  // Customer email-link surface (verification + password reset). Worker-hosted like the admin, never copied to
  // Pages, and kept out of search indexes because its links carry single-use tokens in the URL fragment.
  if (path === '/account/' || path.startsWith('/account/')) {
    // Serve the account documents only when the customer surface is actually live, i.e. the auth and email flags
    // both hold 'true'. The flags are independent of ENVIRONMENT, so this gate behaves identically in local and
    // production code paths; production shows nothing today only because no flag is set there. When the service is
    // disabled the page is a plain 404 rather than a form that can only fail, so a visible page means an enabled
    // service. Registration additionally needs CUSTOMER_REGISTRATION_ENABLED, enforced by the API itself.
    if (!customerSurfaceLive(env)) return json({ error: 'Not found' }, 404);
    // Route table maps each account URL to the single document that renders it. The token-bearing views stay on
    // their own document so a one-time link token can only ever reach the script that consumes it, and the entry
    // and dashboard documents never see a token in the URL at all. Every value is the clean URL the asset layer
    // answers with 200 (/account/auth = auth.html, /account/ = index.html, /account/dashboard = dashboard.html):
    // asking that layer for a .html name returns a 307, and this block copies asset.status verbatim, so a .html
    // value would send the browser to a URL the route table owns instead of serving the page.
    const pages = new Map([
      ['/account/', '/account/auth'],
      ['/account/auth', '/account/auth'],
      ['/account/login', '/account/auth'],
      ['/account/register', '/account/auth'],
      ['/account/forgot', '/account/auth'],
      ['/account/pending', '/account/auth'],
      ['/account/verify', '/account/'],
      ['/account/reset', '/account/'],
      ['/account/dashboard', '/account/dashboard'],
      ['/account/auth.html', '/account/auth'],
      ['/account/index.html', '/account/'],
      ['/account/dashboard.html', '/account/dashboard']
    ]);
    const assets = new Set(['/account/index.html', '/account/auth.html', '/account/dashboard.html', '/account/account.css', '/account/account.js', '/account/auth.js', '/account/dashboard.js']);
    const pagePath = pages.get(path);
    const assetPath = pagePath || (assets.has(path) ? path : null);
    if (!assetPath) return json({ error: 'Not found' }, 404);
    const asset = await env.ASSETS.fetch(new Request(new URL(assetPath, request.url), request));
    const response = new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers: new Headers(asset.headers) });
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    // The asset layer answers with its revalidating cache header. These are gated entry documents, so a stored copy
    // must not outlive the feature gate or a session change; the CSS and JS served from this block keep it.
    if (pagePath) response.headers.set('Cache-Control', 'no-store');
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
  },

  // The only path that drains the customer email outbox. It exists solely as a cron entry point: no route in
  // handleApi or serveAssets calls it, so nothing a visitor can request can push a queued message towards a
  // transport. drainCustomerEmailOutbox returns immediately while CUSTOMER_EMAIL_ENABLED is not 'true', which is
  // the state of every deployed environment today, and an enabled-but-unconfigured environment throws rather than
  // silently doing nothing. The local stub is additionally refused outside ENVIRONMENT=local. Note that no
  // `crons` key exists in worker/wrangler.toml or worker/wrangler.production.toml, so this handler never fires
  // until the owner approves adding a schedule as an activation step.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(drainCustomerEmailOutbox(env, { now: Date.parse(event && event.scheduledTime) || Date.now() }));
  }
};
