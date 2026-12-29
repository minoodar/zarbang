import { audit, AUDIT_READ_LIMIT } from './audit.js';
import {
  assertAdminOperationNotLocked, beginTotpSetup, buildSessionResponse,
  changePassword, clearAdminOperationFailures, confirmTotpSetup, consumePublicCsrf,
  consumeTotpStep, createFirstAdmin, createRecoveryCodes, expiredCookie,
  finishLogin, getAdminSession, isAllowedPublicOrigin, issueCsrf, listSessions, logoutAll,
  readCookies, recordAdminOperationFailure, recordLoginFailure, requireDoubleSubmitCsrf,
  requireOrigin, requireSessionCsrf, startLogin, validateSetupToken, cookie
} from './auth.js';
import { getGatewayAdapter, listGatewayAdapters } from './gateways/registry.js';
import { handleCustomer, CUSTOMER_TERMS_VERSION, publishedTermsVersion, customerGuards } from './customer-auth.js';
import { handleAdminAuction, handleCustomerAuction, publicLotDisclosure } from './auction-api.js';
import { handleAdminFulfilment, handleCustomerFulfilment } from './fulfilment-api.js';
import { handleAdminMedia } from './media-api.js';
import { handleAdminCustomers } from './customer-admin-api.js';
import { customerAuthEnabled, customerEmailEnabled, customerSurfaceLive, flagOn } from './customer-flags.js';
import { OPS_PANEL_NAMES, clearSiteModeCache, opsState, readOpsSwitches, requireOpsEnabled, validateOpsRequest, writeOpsSwitch } from './ops-switches.js';
import { drainCustomerEmailOutbox, EMAIL_OUTBOX_POLICY, readEmailDrainSummary, summarizeCustomerEmailOutbox } from './customer-email.js';
import { simulatorAdapter } from './gateways/simulator.js';
import { toPublicProduct } from './public-catalog.js';
import {
  TERMS_CONSENT_LIMIT, currentTermsVersion, listTermsConsents, listTermsVersions, publishTermsDraft,
  readTermsDraft, readTermsVersion, renderTermsDocument, restoreTermsVersion, saveTermsDraft
} from './terms-store.js';
import { CONTENT_LANGUAGES, CONTENT_SETTING_KEYS, contentSchema, filterContentMap } from './content-schema.js';
import {
  STUDIO_ARTWORK_KEYS, STUDIO_DOC_MAX_BYTES, STUDIO_GROUPS, STUDIO_KINDS, STUDIO_MAX_BLOCKS,
  STUDIO_RESERVED_SLUGS, STUDIO_SCHEMA_VERSION,
  STUDIO_SLUG_PATTERN, STUDIO_STATUSES, emptyStudioDoc, studioSchema, validateStudioPageInput
} from './studio-schema.js';
import {
  createStudioPage, deleteStudioPage, listStudioPages, listStudioRevisions, publishStudioPage,
  readPublicStudioPage, readStudioPage, readStudioRevision, restoreStudioRevision, setStudioPageStatus,
  studioCounts, updateStudioPage
} from './studio-store.js';
import {
  assertGroupDetached, assertWorkDetached, groupReferencesForSlug, referencesFromIndex,
  workReferenceIndex, workReferencesForSlug
} from './studio-refs.js';
import { GROUP_KINDS, GROUP_LIST_MAX, GROUP_STATUSES, GROUP_WORKS_MAX } from './group-schema.js';
import {
  createGroup, deleteGroup, groupMembershipIndex, listGroups, membershipsFromIndex, publicGroupShelves,
  readGroup, readGroupSlug, replaceGroupWorks, setGroupStatus, updateGroup
} from './group-store.js';
import { ZIBAL_DOCS_VERIFIED } from './gateways/zibal.js';
import {
  constantTimeEqual, decryptSecret, encryptSecret, hashRecoveryCode, keyedHash, newTotpSecret,
  randomToken, sha256, totpUri
} from './security.js';
import {
  HttpError, parseCsvCell, requireString, validateEntry, validateGateway,
  validateContactSettings, validateEnamadSettings, validateMarkdown, validatePageKey, validateProduct, validateSettings,
  validateAppearanceSettings, APPEARANCE_DEFAULTS, PUBLIC_LANGUAGES, PERSIAN_FONTS, ENGLISH_FONTS, validateContentSettings,
  SITE_MODES, SITE_MODE_DEFAULT, validateSiteMode, validateSiteModeRequest,
  TERMS_TEXT_MAX, validateTermsPublishRequest, validateTermsVersion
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
// The Owner's participant export is bounded so one click cannot pull an unbounded result set through the Worker. The
// cap is a memory bound, not a data policy, so the route reports when it bites rather than returning a short file
// that looks complete: the query asks for one row past it, and that extra row is the evidence of truncation.
const ENTRIES_EXPORT_LIMIT = 5000;
const ENAMAD_DEFAULT = Object.freeze({ id: '26727', code: 'qnBLcFM2jMY3t8TbLl1y', enabled: true });
// The Terms text still holds pending clauses and the owner has not accepted it, so it must not be indexed while it is
// a draft even though it stays publicly readable. Flipping this to false is the owner's acceptance step, not a
// discovery the code may make on its own: nothing here reads a stored value, so the crawl policy cannot drift away
// from the document it describes.
const TERMS_IS_DRAFT = true;
// The two shapes a studio preview document may take. A page id is the opaque token the store mints; an artwork slug is
// a product slug. Anything else under /studio/ is not a document, and /studio/preview/ with no segment at all is not
// either, so there is no directory to browse.
const STUDIO_PAGE_DOCUMENT = /^\/studio\/preview\/[A-Za-z0-9_-]{1,80}\/?$/;
const STUDIO_ARTWORK_DOCUMENT = /^\/studio\/preview\/artwork\/[a-z0-9][a-z0-9-]{0,79}\/?$/;
// A draft may name at most one block's worth of works per probe, and the block limit is the server's own.
const STUDIO_PREVIEW_WANT_LIMIT = 12;
// Works drawn from a connected group into one collection block. The same twelve the renderer already falls back to when
// a block names nothing, so connecting a shelf cannot make a page heavier than a page without one.
const STUDIO_SHELF_MAX = 12;

// The group slugs an unsaved draft has just connected, read from a query parameter. Same rule as the work probe: a
// name that is not a slug is dropped, because the list can only ever add a shelf the caller could already ask for.
function wantedGroupRefs(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  const out = [];
  for (const part of raw.split(',')) {
    const slug = part.trim();
    if (slug && STUDIO_SLUG_PATTERN.test(slug) && !out.includes(slug)) out.push(slug);
    if (out.length >= STUDIO_PREVIEW_WANT_LIMIT) break;
  }
  return out;
}

// The slugs an unsaved draft has just picked, read from a query parameter. Anything that is not a product slug is
// dropped here rather than answered with an error: the list only ever adds works the caller could already resolve.
function wantedWorkRefs(raw) {
  if (typeof raw !== 'string' || !raw) return [];
  const out = [];
  for (const part of raw.split(',')) {
    const slug = part.trim();
    if (slug && STUDIO_SLUG_PATTERN.test(slug) && !out.includes(slug)) out.push(slug);
    if (out.length >= STUDIO_PREVIEW_WANT_LIMIT) break;
  }
  return out;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers) });
}

// The blanket header set refuses framing anywhere, which is right for every surface except the studio preview: the
// panel embeds that one document to show the owner a real rendering at real widths. The exception is the narrowest one
// that works — 'self' instead of 'none' for that document alone, so only this same origin may frame it, and no other
// response in the Worker ever gets this override.
function applySecurity(response, isAdmin = false, options = {}) {
  const headers = new Headers(response.headers);
  const csp = options.frameSameOrigin === true
    ? SECURITY_HEADERS['Content-Security-Policy'].replace("frame-ancestors 'none'", "frame-ancestors 'self'")
    : SECURITY_HEADERS['Content-Security-Policy'];
  Object.entries(SECURITY_HEADERS).forEach(([key, value]) => headers.set(key, key === 'Content-Security-Policy' ? csp : value));
  if (options.frameSameOrigin === true) headers.set('X-Frame-Options', 'SAMEORIGIN');
  headers.set('Vary', appendVary(headers.get('Vary'), 'Origin'));
  if (isAdmin) headers.set('X-Robots-Tag', 'noindex, nofollow');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function isStudioPreviewPath(pathname) { return pathname.startsWith('/studio/preview/'); }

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

function parseStoredSpecs(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function productFromRow(row) {
  const translations = {};
  for (const language of ['fa', 'en']) {
    translations[language] = {
      title: row['title_' + language] || '',
      description: row['description_' + language] || '',
      specs: parseStoredSpecs(row['specs_' + language + '_json'])
    };
  }
  return {
    id: row.id, slug: row.slug, title: row.title, description: row.description, specs: parseStoredSpecs(row.specs_json),
    translations,
    artworkKey: row.artwork_key, basePriceToman: row.base_price_toman, entryFeeToman: row.entry_fee_toman,
    opensAt: row.opens_at, closesAt: row.closes_at, status: row.status,
    // The admin list has to show when a work was made and last touched, which is the row's own bookkeeping. The public
    // projection builds its object field by field, so these two names can never reach a visitor.
    createdAt: row.created_at ?? null, updatedAt: row.updated_at ?? null,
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

// Whether the catalogue may be delivered to a caller that has no admin session. It is derived from the stored mode
// alone and applied inside the handler, so a visitor, a crawler and a hand-written curl request all receive the same
// empty list while the site is closed — there is no second door through a JSON endpoint. The check is deliberately
// mode-derived and never user-agent-derived: answering a crawler differently from a person is cloaking, and a
// User-Agent header is free to forge. The admin endpoints read listProducts directly, so closing the public catalogue
// leaves the owner's own catalog, orders and payment configuration untouched.
function catalogClosed(siteMode) { return siteMode.mode !== 'full_site'; }

// The public projection of one studio page. It carries the published document, the bilingual metadata and the works
// that document names — resolved through the same listProducts(env, true) and toPublicProduct pair the shipped
// catalogue uses, so a hidden product, a draft product and an auction state can never reach a visitor through a page
// that happens to name them. Requested order wins over catalogue order because the owner arranged the row; a slug that
// resolves to nothing is dropped rather than replaced.
//
// A collection block may also name a work group. `groupWorks` is keyed by group slug and holds the group's own title
// pair plus the works that survive the same authorised catalogue list, in the Owner's shelf order — so a draft group,
// a group that does not exist, and a group whose every work is hidden all project nothing, and the block draws its
// empty state instead of a broken shelf.
//
// `wanted` and `wantedGroups` exist for the owner preview alone: the builder edits a document that has not been saved,
// so a work picked a second ago is not in the stored refs yet. Each name is resolved through the very same authorized
// map, so asking for a hidden or draft work by name answers nothing — the preview and the public route cannot disagree.
async function publicStudioPayload(env, found, wanted, wantedGroups) {
  const requested = [];
  const shelves = [];
  for (const block of found.doc.blocks) {
    const refs = block.props && block.props.artworks;
    if (Array.isArray(refs)) refs.forEach((slug) => { if (!requested.includes(slug)) requested.push(slug); });
    const group = block.props && block.props.group;
    if (typeof group === 'string' && group && !shelves.includes(group)) shelves.push(group);
  }
  const need = requested.concat((Array.isArray(wanted) ? wanted : []).filter((slug) => !requested.includes(slug)));
  const askShelves = shelves.concat((Array.isArray(wantedGroups) ? wantedGroups : []).filter((slug) => !shelves.includes(slug)));
  let works = [];
  let groupWorks = {};
  if (need.length || askShelves.length) {
    const visible = await listProducts(env, true);
    const shaped = visible.map((product) => toPublicProduct(product));
    const bySlug = new Map(visible.map((product, index) => [product.slug, shaped[index]]));
    works = need.map((slug) => bySlug.get(slug)).filter(Boolean);
    if (askShelves.length) {
      // A shelf is resolved against the same authorised list, so a hidden or draft work drops out here exactly as it
      // does for every other read, and the ceiling is the one the renderer already applies to an unnamed block.
      const byId = new Map(visible.map((product, index) => [product.id, shaped[index]]));
      const found = await publicGroupShelves(env, askShelves);
      for (const slug of askShelves) {
        const shelf = found[slug];
        if (!shelf) continue;
        groupWorks[slug] = {
          slug,
          title: shelf.title,
          works: shelf.works.map((id) => byId.get(id)).filter(Boolean).slice(0, STUDIO_SHELF_MAX)
        };
      }
    }
  }
  const page = found.page;
  return {
    slug: page.slug,
    kind: page.kind,
    title: page.title,
    summary: page.summary,
    seoTitle: page.seoTitle,
    metaDescription: page.metaDescription,
    revision: page.publishedRevision,
    publishedAt: page.publishedAt,
    doc: found.doc,
    works,
    groupWorks
  };
}

async function handlePublic(request, env, url) {
  const path = url.pathname;
  if (request.method === 'GET' && path === '/api/public/appearance') {
    return json(await readAppearanceSettings(env));
  }
  // Editable visitor-facing copy. Same shape the browser layer expects: a per-language map of dictionary keys to
  // overrides. Keys the owner has never customised are absent, which is what lets the shipped copy stay the fallback.
  if (request.method === 'GET' && path === '/api/public/content') {
    const content = await readContentState(env);
    return json({ fa: content.fa, en: content.en });
  }
  if (request.method === 'GET' && path === '/api/public/enamad') {
    const { id, code, enabled } = await readEnamadSettings(env);
    return json({ id, code, enabled });
  }
  if (request.method === 'GET' && path === '/api/public/site') {
    const siteMode = await readSiteMode(env);
    const closed = catalogClosed(siteMode);
    // A closed site is not a shop with a hidden sign: nothing behind the gate is queried at all — not the catalog
    // rows, not the content pages, not the owner's contact settings — so no column added to any of those tables can
    // leak through a projection, and the answer is indistinguishable from an empty store.
    const pages = Object.create(null), settings = Object.create(null);
    let products = [];
    if (!closed) {
      const [pageRows, settingRows] = await Promise.all([
        env.DB.prepare('SELECT page_key, title, markdown FROM site_pages ORDER BY page_key').all(),
        env.DB.prepare("SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN ('phone','phone_mobile','address_en','address_fa')").all()
      ]);
      (pageRows.results || []).forEach((row) => { pages[row.page_key] = { title: row.title, markdown: row.markdown }; });
      (settingRows.results || []).forEach((row) => { settings[row.setting_key] = row.setting_value; });
      products = (await listProducts(env, true)).map((product) => toPublicProduct(product));
    }
    // Both mode fields are additive: an older bundle that ignores them keeps the full site, and a newer bundle
    // meeting a response without them also keeps the full site.
    return json({ products, pages, settings, siteMode: siteMode.mode, catalogOpen: !closed, apiVersion: 1 });
  }
  if (request.method === 'GET' && path === '/api/public/products') {
    const siteMode = await readSiteMode(env);
    const closed = catalogClosed(siteMode);
    return json({ products: closed ? [] : (await listProducts(env, true)).map((product) => toPublicProduct(product)), catalogOpen: !closed });
  }
  // Read by the Pages output worker before it chooses which document to deliver, and by nothing in the shipped page.
  // It answers with the mode and nothing else — no product, price, address or content page — so the endpoint that
  // drives the gate can never itself become the leak the gate closes. Short public caching is intentional: every
  // edge request consults it, and the store is the only writer.
  if (request.method === 'GET' && path === '/api/public/status') {
    const siteMode = await readSiteMode(env);
    return json({ siteMode: siteMode.mode, catalogOpen: !catalogClosed(siteMode), apiVersion: 1 }, 200,
      { 'Cache-Control': 'public, max-age=15, stale-while-revalidate=60' });
  }
  if (request.method === 'GET' && path.startsWith('/api/public/pages/')) {
    const key = validatePageKey(path.slice('/api/public/pages/'.length));
    // A content page is full-site content like the catalog, so a closed site answers it exactly as it answers a page
    // that does not exist. The row is not queried, and nothing about the response distinguishes the two cases.
    if (catalogClosed(await readSiteMode(env))) throw new HttpError(404, 'Page not found');
    const row = await env.DB.prepare('SELECT page_key, title, markdown FROM site_pages WHERE page_key = ?').bind(key).first();
    if (!row) throw new HttpError(404, 'Page not found');
    return json({ key: row.page_key, title: row.title, markdown: row.markdown });
  }
  // Auction fee rules belong to the open catalog like the products themselves: while the shop is closed the lot is
  // not queried at all, and a visitor gets the same answer as for a lot that does not exist. What comes back is the
  // disclosure a bidder must see before joining — entry fee, deposit and fee exposure — plus the state of the
  // bidding. It carries no bidder identity and no other customer's numbers.
  const publicAuctionMatch = path.match(/^\/api\/public\/auction\/lots\/([A-Za-z0-9_-]{1,80})$/);
  if (request.method === 'GET' && publicAuctionMatch) {
    if (catalogClosed(await readSiteMode(env))) throw new HttpError(404, 'Not found');
    return json(await publicLotDisclosure(env, publicAuctionMatch[1]));
  }
  // Studio pages are the only public surface that serves an owner-authored document. Two independent conditions must
  // hold: the site must be open (the same gate as the catalogue and the legal pages, so a closed site answers this
  // exactly as it answers a page that never existed and never queries studio_pages at all), and the page must carry a
  // published document. Drafts are unreachable here by construction — readPublicStudioPage selects on
  // status = 'published' and reads published_doc, a column no draft save can write.
  if (request.method === 'GET' && path.startsWith('/api/public/studio/pages/')) {
    if (catalogClosed(await readSiteMode(env))) throw new HttpError(404, 'Page not found');
    const slug = path.slice('/api/public/studio/pages/'.length);
    if (!STUDIO_SLUG_PATTERN.test(slug)) throw new HttpError(404, 'Page not found');
    const found = await readPublicStudioPage(env, slug);
    if (!found) throw new HttpError(404, 'Page not found');
    return json(await publicStudioPayload(env, found), 200, { 'Cache-Control': 'public, max-age=15, stale-while-revalidate=60' });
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
  await requireOpsEnabled(env, 'online_payment');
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
  await requireOpsEnabled(env, 'online_payment');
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
  // The Owner's intake switch sits under the same ceiling and answers exactly as the ceiling does, so a visitor cannot
  // tell a switch the Owner closed from a variable that was never set, and no weaker path to the same write is left
  // reachable. It is read after the ceiling on purpose: with the variable unset, no entry attempt costs a settings row.
  if (!(await opsState(env, 'entry_intake')).on) throw new HttpError(503, 'Entries are not open yet');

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

// The studio control plane. Reads answer the panel's own questions (what exists, what is live, what changed since it
// was published); writes are the only way a document moves, and each one records an audit event with an opaque page id
// and no content, so a page title or an owner's draft text never enters the audit log.
async function handleAdminStudio(request, env, url) {
  const method = request.method, path = url.pathname;
  if (method === 'GET' && path === '/api/admin/studio/schema') {
    return json({
      version: STUDIO_SCHEMA_VERSION, blocks: studioSchema(), artworkKeys: STUDIO_ARTWORK_KEYS, kinds: STUDIO_KINDS,
      maxBlocks: STUDIO_MAX_BLOCKS, statuses: STUDIO_STATUSES, groups: STUDIO_GROUPS,
      slugPattern: STUDIO_SLUG_PATTERN.source, reservedSlugs: STUDIO_RESERVED_SLUGS
    });
  }
  if (method === 'GET' && path === '/api/admin/studio/counts') return json(await studioCounts(env));
  // The reverse index, in one read for the whole panel. The products table annotates every row from this map without a
  // request per work, and the write guards below use the same scan, so a row and its refusal cannot disagree.
  if (method === 'GET' && path === '/api/admin/studio/references') {
    const index = await workReferenceIndex(env);
    const slug = url.searchParams.get('slug');
    if (slug) return json({ slug, ...referencesFromIndex(index, slug), scanned: index.scanned, complete: index.complete });
    return json(index);
  }
  if (method === 'GET' && path === '/api/admin/studio/pages') {
    const requested = url.searchParams.get('kind');
    const kind = requested === 'artwork' || requested === 'all' ? requested : 'page';
    const pages = await listStudioPages(env, { kind, status: url.searchParams.get('status'), query: url.searchParams.get('q') });
    return json({ pages, kind });
  }
  if (method === 'POST' && path === '/api/admin/studio/pages') {
    // Only the two routes that store a document lift the transport cap; a body-size rejection here would otherwise
    // arrive as the generic English error instead of the schema's own «Page document is too large».
    const page = await createStudioPage(env, await readJson(request, STUDIO_DOC_MAX_BYTES));
    await auditAction(env, 'studio.page.create', 'studio', page.id);
    return json({ page }, 201);
  }
  // The preview payload is the public payload. One builder, one projection, so a preview cannot show a work, a price
  // or a field that the public route would not itself serve — with a draft document swapped in for the published one,
  // and with a work that is hidden or still a draft dropping out of `works` exactly as it does for a visitor.
  const previewMatch = /^\/api\/admin\/studio\/pages\/([A-Za-z0-9_-]{1,80})\/preview$/.exec(path);
  if (previewMatch && method === 'GET') {
    const slot = url.searchParams.get('slot') === 'published' ? 'published' : 'draft';
    const page = await readStudioPage(env, previewMatch[1]);
    const doc = slot === 'published' ? (page.publishedDoc || emptyStudioDoc()) : page.draftDoc;
    const payload = await publicStudioPayload(env, { page, doc },
      wantedWorkRefs(url.searchParams.get('want')), wantedGroupRefs(url.searchParams.get('wantGroups')));
    return json({ slot, page, payload });
  }
  if (method === 'GET' && path.startsWith('/api/admin/studio/preview/artwork/')) {
    const slug = path.slice('/api/admin/studio/preview/artwork/'.length);
    if (!STUDIO_SLUG_PATTERN.test(slug)) throw new HttpError(404, 'Work not found');
    const rows = await env.DB.prepare('SELECT * FROM products WHERE slug = ?').bind(slug).first();
    if (!rows) throw new HttpError(404, 'Work not found');
    // The owner sees the work as its public projection will look, including the fields a hidden or draft product keeps
    // from a visitor: the projection itself is the one production uses, so the preview cannot invent a layout.
    return json({ work: toPublicProduct(productFromRow(rows)), status: rows.status, hidden: Boolean(rows.hidden) });
  }
  // The artworks page, laid out from the catalogue as it stands. The list is the same listProducts(env, true) and
  // toPublicProduct pair the public route uses, so a hidden work, a draft work, a participant or an order can never
  // appear in it. The two extra fields describe the gate rather than the work: while the site is closed this page is a
  // preparation surface, and the preview says so instead of pretending the door is open.
  if (method === 'GET' && path === '/api/admin/studio/preview/showcase') {
    const siteMode = await readSiteMode(env);
    const works = (await listProducts(env, true)).map((product) => toPublicProduct(product));
    return json({ works, siteMode: siteMode.mode, catalogOpen: !catalogClosed(siteMode) });
  }
  const pageMatch = /^\/api\/admin\/studio\/pages\/([A-Za-z0-9_-]{1,80})$/.exec(path);
  if (pageMatch) {
    const id = pageMatch[1];
    if (method === 'GET') return json({ page: await readStudioPage(env, id), revisions: await listStudioRevisions(env, id), schema: studioSchema() });
    if (method === 'PUT') {
      const page = await updateStudioPage(env, id, await readJson(request, STUDIO_DOC_MAX_BYTES));
      await auditAction(env, 'studio.page.update', 'studio', page.id);
      return json({ page });
    }
    if (method === 'DELETE') {
      const removed = await deleteStudioPage(env, id, Number(url.searchParams.get('rev')));
      await auditAction(env, 'studio.page.delete', 'studio', removed.id);
      return json({ ok: true, page: removed });
    }
    throw new HttpError(405, 'Method not allowed');
  }
  const publishMatch = /^\/api\/admin\/studio\/pages\/([A-Za-z0-9_-]{1,80})\/publish$/.exec(path);
  if (publishMatch && method === 'POST') {
    const result = await publishStudioPage(env, publishMatch[1], await readJson(request));
    await auditAction(env, 'studio.page.publish', 'studio', result.page.id);
    return json(result);
  }
  const statusMatch = /^\/api\/admin\/studio\/pages\/([A-Za-z0-9_-]{1,80})\/status$/.exec(path);
  if (statusMatch && method === 'POST') {
    const input = validateStudioPageInput(await readJson(request), { partial: true });
    if (input.confirm !== true) throw new HttpError(400, 'Changing a page status must be confirmed');
    if (!input.status) throw new HttpError(400, 'A new page status is required');
    // Taking a page off the public surface is the operation an owner is most likely to want to undo, so it is recorded
    // separately from a rename: a status change is a visibility decision.
    const page = await setStudioPageStatus(env, statusMatch[1], input.status, input.rev);
    await auditAction(env, page.publishedRevision ? 'studio.page.unpublish' : 'studio.page.status', 'studio', page.id);
    return json({ page });
  }
  const revisionsMatch = /^\/api\/admin\/studio\/pages\/([A-Za-z0-9_-]{1,80})\/revisions$/.exec(path);
  if (revisionsMatch && method === 'GET') {
    return json({ revisions: await listStudioRevisions(env, revisionsMatch[1]) });
  }
  const revisionMatch = /^\/api\/admin\/studio\/pages\/([A-Za-z0-9_-]{1,80})\/revisions\/([1-9][0-9]{0,5})$/.exec(path);
  if (revisionMatch && method === 'GET') {
    const revision = await readStudioRevision(env, revisionMatch[1], revisionMatch[2]);
    return json({ revision, page: await readStudioPage(env, revisionMatch[1]) });
  }
  const restoreMatch = /^\/api\/admin\/studio\/pages\/([A-Za-z0-9_-]{1,80})\/revisions\/([1-9][0-9]{0,5})\/restore$/.exec(path);
  if (restoreMatch && method === 'POST') {
    const input = validateStudioPageInput(await readJson(request), { partial: true });
    if (input.confirm !== true) throw new HttpError(400, 'Restoring a version must be confirmed');
    const result = await restoreStudioRevision(env, restoreMatch[1], restoreMatch[2], input.rev);
    await auditAction(env, 'studio.page.restore', 'studio', result.page.id);
    return json(result);
  }
  throw new HttpError(404, 'Not found');
}

// Collections and categories (Phase F2). The whole write surface is Owner-side: it organises the catalogue into the
// named sets the Owner already speaks about, and every write inherits this function's session, Origin and CSRF checks
// by being mounted inside handleAdmin. Reads answer the panel's questions (how many works, how many of them a visitor
// can actually see, which groups name this work); a membership write is a whole-set replace, so a reorder cannot half
// apply. The only public reach of a group is the shelf a studio page connects, and that read goes through the same
// catalogue gate as every other visitor work. Nothing here changes a price, a money row or a work's own visibility.
async function handleAdminGroups(request, env, url) {
  const method = request.method, path = url.pathname;
  if (method === 'GET' && path === '/api/admin/groups') {
    const kind = url.searchParams.get('kind');
    const status = url.searchParams.get('status');
    const groups = await listGroups(env, {
      kind: kind === 'collection' || kind === 'category' ? kind : null,
      status: status === 'draft' || status === 'published' ? status : null,
      query: url.searchParams.get('q')
    });
    return json({ groups, kinds: GROUP_KINDS, statuses: GROUP_STATUSES, maxWorks: GROUP_WORKS_MAX, listMax: GROUP_LIST_MAX });
  }
  // The reverse read the products panel annotates itself from, so no work needs a request of its own. `complete: false`
  // means a line may be shorter than the truth and the panel says so, rather than claiming a work is unfiled.
  if (method === 'GET' && path === '/api/admin/groups/memberships') {
    const index = await groupMembershipIndex(env);
    const product = url.searchParams.get('product');
    if (product) {
      return json({ product, ...membershipsFromIndex(index, product), rows: index.rows, groups: index.groups, complete: index.complete });
    }
    return json(index);
  }
  if (method === 'POST' && path === '/api/admin/groups') {
    const created = await createGroup(env, await readJson(request));
    await auditAction(env, 'group.create', 'group', created.group.id);
    return json(created, 201);
  }
  const groupMatch = /^\/api\/admin\/groups\/([A-Za-z0-9_-]{1,80})$/.exec(path);
  if (groupMatch) {
    const id = groupMatch[1];
    if (method === 'GET') return json(await readGroup(env, id));
    if (method === 'PUT') {
      const input = await readJson(request);
      // The membership rows follow a rename for free because they are foreign keys; the one thing that cannot follow is
      // a slug a studio document already wrote into a collection block. Checked before the write, for the same reason
      // the product rename is checked: the page loses the shelf silently and the panel that did it is long closed.
      const wanted = typeof input.slug === 'string' ? input.slug.trim() : '';
      if (wanted && STUDIO_SLUG_PATTERN.test(wanted)) {
        const prior = await readGroupSlug(env, id);
        if (prior !== wanted) assertGroupDetached(await groupReferencesForSlug(env, prior), 'rename');
      }
      const group = await updateGroup(env, id, input);
      await auditAction(env, 'group.update', 'group', id);
      return json({ group });
    }
    if (method === 'DELETE') {
      // Deleting removes the shelf a page points at, not only its rows.
      assertGroupDetached(await groupReferencesForSlug(env, await readGroupSlug(env, id)), 'delete');
      const removed = await deleteGroup(env, id, Number(url.searchParams.get('rev')));
      await auditAction(env, 'group.delete', 'group', id);
      return json({ ok: true, group: removed });
    }
    throw new HttpError(405, 'Method not allowed');
  }
  const statusMatch = /^\/api\/admin\/groups\/([A-Za-z0-9_-]{1,80})\/status$/.exec(path);
  if (statusMatch && method === 'POST') {
    const body = await readJson(request);
    if (body.confirm !== true) throw new HttpError(400, 'Changing a group status must be confirmed');
    const group = await setGroupStatus(env, statusMatch[1], body.status, body.rev);
    // A repeat of the state the group is already in is not a decision, so it is not recorded as one.
    if (group.changed) {
      await auditAction(env, group.group.status === 'published' ? 'group.publish' : 'group.unpublish', 'group', group.group.id);
    }
    return json({ group: group.group, changed: group.changed });
  }
  const worksMatch = /^\/api\/admin\/groups\/([A-Za-z0-9_-]{1,80})\/works$/.exec(path);
  if (worksMatch && method === 'PUT') {
    const result = await replaceGroupWorks(env, worksMatch[1], await readJson(request));
    await auditAction(env, 'group.works', 'group', result.group.id);
    return json(result);
  }
  throw new HttpError(404, 'Not found');
}

async function handleAdmin(request, env, url, session) {
  const method = request.method, path = url.pathname;
  // The auction control plane lives in its own module. It inherits this function's session, Origin and CSRF checks,
  // and every change it makes is audited with an opaque id.
  if (path.startsWith('/api/admin/auction/')) return await handleAdminAuction(request, env, url);
  // Order fulfilment inherits this function's session, Origin and CSRF checks the same way the auction control plane
  // does, and answers its own capability question inside the module.
  if (path.startsWith('/api/admin/fulfilment')) return await handleAdminFulfilment(request, env, url);
  // The media library is Owner-side only and inherits the same session, Origin and CSRF checks. It describes images
  // and their dependencies; it never accepts file contents, which is the part still waiting on a storage decision.
  if (path.startsWith('/api/admin/media')) return await handleAdminMedia(request, env, url);
  // Collections and categories inherit the same session, Origin and CSRF checks, and organise the catalogue only —
  // they change no price, no money row and no visibility flag of any work.
  if (path.startsWith('/api/admin/groups')) return await handleAdminGroups(request, env, url);
  // Customer account administration inherits the same session, Origin and CSRF checks. It reads the account row and
  // changes only its status, and the whole email address is reachable through one confirmed, audited route.
  if (path.startsWith('/api/admin/customers')) return await handleAdminCustomers(request, env, url);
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
    const fa = body.translations && body.translations.fa;
    const en = body.translations && body.translations.en;
    const translationValue = (translation, field) => {
      if (!translation) return null;
      if (field === 'specs') return translation.specs.length ? JSON.stringify(translation.specs) : null;
      return translation[field] || null;
    };
    try {
      await env.DB.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman, entry_fee_toman, opens_at, closes_at, status, hidden, display_order, created_at, updated_at, title_fa, title_en, description_fa, description_en, specs_fa_json, specs_en_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(id, body.slug, body.title, body.description, JSON.stringify(body.specs), body.artworkKey, body.basePriceToman, body.entryFeeToman, body.opensAt, body.closesAt, body.status, body.hidden ? 1 : 0, body.displayOrder, now, now,
          translationValue(fa, 'title'), translationValue(en, 'title'), translationValue(fa, 'description'), translationValue(en, 'description'), translationValue(fa, 'specs'), translationValue(en, 'specs')).run();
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
    const before = await env.DB.prepare('SELECT slug FROM products WHERE id = ?').bind(id).first();
    // A product slug is the only join between a work and the studio pages that name it, so renaming one is a detach.
    // It is checked before the write, because the public page loses the work in silence and the panel that did it is
    // closed long before a visitor notices. Renaming the page first, in the studio, is the supported order.
    if (before && before.slug !== body.slug) {
      assertWorkDetached(await workReferencesForSlug(env, before.slug), 'rename');
    }
    const hasTranslation = (language) => Boolean(body.translations && Object.prototype.hasOwnProperty.call(body.translations, language));
    const fa = hasTranslation('fa') ? body.translations.fa : null;
    const en = hasTranslation('en') ? body.translations.en : null;
    const translationValue = (translation, field) => {
      if (!translation) return null;
      if (field === 'specs') return translation.specs.length ? JSON.stringify(translation.specs) : null;
      return translation[field] || null;
    };
    const faFlag = hasTranslation('fa') ? 1 : 0;
    const enFlag = hasTranslation('en') ? 1 : 0;
    let result;
    try {
      result = await env.DB.prepare(`UPDATE products SET slug=?, title=?, description=?, specs_json=?, artwork_key=?, base_price_toman=?, entry_fee_toman=?, opens_at=?, closes_at=?, status=?, hidden=?, display_order=?, updated_at=?,
        title_fa=CASE WHEN ?=1 THEN ? ELSE title_fa END,
        description_fa=CASE WHEN ?=1 THEN ? ELSE description_fa END,
        specs_fa_json=CASE WHEN ?=1 THEN ? ELSE specs_fa_json END,
        title_en=CASE WHEN ?=1 THEN ? ELSE title_en END,
        description_en=CASE WHEN ?=1 THEN ? ELSE description_en END,
        specs_en_json=CASE WHEN ?=1 THEN ? ELSE specs_en_json END
        WHERE id=?`)
        .bind(body.slug, body.title, body.description, JSON.stringify(body.specs), body.artworkKey, body.basePriceToman, body.entryFeeToman, body.opensAt, body.closesAt, body.status, body.hidden ? 1 : 0, body.displayOrder, now,
          faFlag, translationValue(fa, 'title'), faFlag, translationValue(fa, 'description'), faFlag, translationValue(fa, 'specs'),
          enFlag, translationValue(en, 'title'), enFlag, translationValue(en, 'description'), enFlag, translationValue(en, 'specs'), id).run();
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
    const [entries, testOrders, gone] = await Promise.all([
      env.DB.prepare('SELECT count(*) AS count FROM entries WHERE product_id = ?').bind(id).first(),
      env.DB.prepare('SELECT count(*) AS count FROM test_payment_orders WHERE product_id = ?').bind(id).first(),
      env.DB.prepare('SELECT slug FROM products WHERE id = ?').bind(id).first()
    ]);
    if (entries.count) throw new HttpError(409, 'Product has entries. Hide it instead of deleting it.');
    if (testOrders.count) throw new HttpError(409, 'Product has test payment records and cannot be deleted');
    // The studio guard runs after the two money guards above, which are the harder constraint, and before the delete:
    // a page that names a work the catalogue no longer has renders that block short by one entry with nothing
    // recorded anywhere. Hiding is the answer the panel already offers, so the refusal points at it.
    if (gone) assertWorkDetached(await workReferencesForSlug(env, gone.slug), 'delete');
    let result;
    try {
      result = await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
    } catch (_) {
      throw new HttpError(409, 'Product has related records and cannot be deleted');
    }
    if (!result.meta || result.meta.changes !== 1) throw new HttpError(404, 'Product not found');
    await auditAction(env, 'product.delete', 'product', id); return json({ ok: true });
  }
  // Phase D — the design studio. Every route here inherits this function's session, Origin and CSRF checks, and every
  // one of them works on the draft slot or on history; the only writer of published_doc is publishStudioPage, and the
  // only thing that makes a page visible to a visitor is the published row this same handler created behind `confirm`.
  if (path.startsWith('/api/admin/studio/')) return await handleAdminStudio(request, env, url);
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
    const statements = Object.entries({ phone: settings.phone, phone_mobile: settings.phoneMobile, address_en: settings.addressEn, address_fa: settings.addressFa })
      .map(([key, value]) => env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at').bind(key, value, now));
    await env.DB.batch(statements);
    await auditAction(env, 'settings.update', 'settings', 'site');
    return json({ settings });
  }
  if (method === 'GET' && path === '/api/admin/settings') return json({ settings: await readSettings(env) });
  if (method === 'GET' && path === '/api/admin/settings/appearance') return json({ appearance: await readAppearanceSettings(env) });
  if (method === 'PUT' && path === '/api/admin/settings/appearance') {
    const appearance = validateAppearanceSettings(await readJson(request)); const now = Date.now();
    const statements = Object.entries({
      public_default_language: appearance.defaultLanguage,
      public_font_fa: appearance.persianFont,
      public_font_en: appearance.englishFont
    }).map(([key, value]) => env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at').bind(key, value, now));
    await env.DB.batch(statements);
    await auditAction(env, 'settings.update', 'settings', 'appearance');
    return json({ appearance });
  }
  // The panel is built from contentSchema(), the same module the validator consults, so a field cannot appear in the
  // admin form unless the API accepts it, and it cannot be accepted unless it is already a shipped dictionary key.
  if (method === 'GET' && path === '/api/admin/content') {
    const state = await readContentState(env);
    return json({ schema: contentSchema(), fa: state.fa, en: state.en, savedAt: state.savedAt });
  }
  if (method === 'PUT' && path === '/api/admin/content') {
    const content = validateContentSettings(await readJson(request));
    const now = Date.now();
    const statements = Object.entries(content).map(([language, values]) => env.DB.prepare(
      'INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at'
    ).bind(CONTENT_SETTING_KEYS[language], JSON.stringify(values), now));
    await env.DB.batch(statements);
    // One audit event per language actually written, with an opaque id. The copy itself is visitor-facing text and is
    // deliberately not recorded, so the audit log keeps carrying no page content and no personal data.
    for (const language of Object.keys(content)) await auditAction(env, 'content.update', 'settings', 'content_' + language);
    const savedAt = { fa: null, en: null };
    for (const language of Object.keys(content)) savedAt[language] = now;
    return json({ content, savedAt });
  }
  if (method === 'PUT' && path === '/api/admin/settings') {
    const settings = validateSettings(await readJson(request)); const now = Date.now();
    const statements = Object.entries({ phone: settings.phone, phone_mobile: settings.phoneMobile, address_en: settings.addressEn, address_fa: settings.addressFa, default_gateway: settings.defaultGateway, visitors_choose_gateway: settings.visitorsChooseGateway ? '1' : '0' })
      .map(([key, value]) => env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at').bind(key, value, now));
    await env.DB.batch(statements); await auditAction(env, 'settings.update', 'settings', 'site'); return json({ settings });
  }
  if (method === 'GET' && path === '/api/admin/site-mode') {
    const state = await readSiteMode(env);
    return json(Object.assign({ modes: SITE_MODES.slice() }, siteModePayload(state)));
  }
  if (method === 'PUT' && path === '/api/admin/site-mode') {
    const body = validateSiteModeRequest(await readJson(request));
    return json(await applySiteMode(env, body.mode));
  }
  // Phase P1 — the operational control surface. Eight capabilities, each independently switchable by the Owner from
  // stored data rather than from an environment variable, so a change survives a deploy, a restart and a Worker
  // rollback, and so one capability can be closed without touching its neighbours. Reads are ungated: the panel must
  // always show the true state, including the state the Owner cannot currently reach.
  if (method === 'GET' && path === '/api/admin/ops') return json(await opsCapabilities(env));
  if (method === 'PUT' && path === '/api/admin/ops') {
    const body = validateOpsRequest(await readJson(request));
    const applied = [];
    for (const name of OPS_PANEL_NAMES) {
      if (!Object.prototype.hasOwnProperty.call(body.changes, name)) continue;
      if (name === 'public_site') {
        // Deliberately the same write as /api/admin/site-mode: one stored key, one validator, one audit action. The
        // operations panel is a second door into the same room, not a second room.
        const mode = body.changes[name] ? 'full_site' : 'coming_soon';
        const result = await applySiteMode(env, mode);
        applied.push({ name, setting: 'site_mode', on: body.changes[name], previousOn: result.previousMode === 'full_site', changed: result.changed });
        continue;
      }
      const result = await writeOpsSwitch(env, name, body.changes[name]);
      await auditAction(env, 'ops.update', 'settings', name);
      applied.push({
        name, setting: 'ops_' + name, value: result.value, on: result.on,
        previousOn: result.previousOn, changed: result.changed
      });
    }
    return json({ applied, capabilities: (await opsCapabilities(env)).capabilities });
  }
  // Bilingual Terms of Service. Editing and publishing are separate, explicit actions: the draft lives in
  // site_settings and can be saved as often as the owner likes without touching what customers see; publishing
  // copies the stored draft into a new immutable row of terms_versions. Every route here sits behind the same
  // Origin + CSRF + admin-session gate as the rest of /api/admin/*, and no unauthenticated path can reach them.
  if (method === 'GET' && path === '/api/admin/terms') {
    // The draft lives in site_settings and is always readable; the published-version table needs migration 0012, which
    // is an owner action. Reporting it as a state instead of failing the whole route lets the owner prepare the text
    // before the table exists, while publish and restore still refuse at their own endpoints.
    const draft = await readTermsDraft(env);
    let versions = [], current = null, storage = { available: true, error: null };
    try {
      versions = await listTermsVersions(env);
      current = await currentTermsVersion(env);
    } catch (error) {
      storage = { available: false, error: error instanceof HttpError ? error.message : 'Terms version storage is unavailable' };
    }
    return json({
      draft,
      versions: versions.slice().reverse(),
      current: current ? current.version : null,
      publishedAt: current ? current.publishedAt : null,
      storage: storage,
      fallbackVersion: CUSTOMER_TERMS_VERSION,
      // What a registration would record as consent, or null when it would refuse with 503. Separate from
      // fallbackVersion on purpose: that name belongs to the shipped draft file, which no public route serves any
      // more (every Terms surface answers 404 until the owner publishes) and which is no longer a consent target
      // either, so the panel must not tell the owner that accounts are accepting it.
      consentTarget: await publishedTermsVersion(env),
      languages: CONTENT_LANGUAGES.slice(),
      textMax: TERMS_TEXT_MAX,
      consentLimit: TERMS_CONSENT_LIMIT
    });
  }
  if (method === 'PUT' && path === '/api/admin/terms/draft') {
    // Larger than the default body cap on purpose: the draft is the full text of both languages, each allowed up to
    // TERMS_TEXT_MAX code points, which is several times the 32 KiB a product or settings payload needs.
    const body = await readJson(request, 192 * 1024);
    const draft = await saveTermsDraft(env, body);
    for (const language of CONTENT_LANGUAGES) {
      if (Object.prototype.hasOwnProperty.call(body, language)) await auditAction(env, 'terms.draft.update', 'terms', 'terms_draft_' + language);
    }
    return json({ draft });
  }
  if (method === 'POST' && path === '/api/admin/terms/publish') {
    validateTermsPublishRequest(await readJson(request));
    const published = await publishTermsDraft(env);
    await auditAction(env, 'terms.publish', 'terms', published.version);
    return json({ version: published.version, publishedAt: published.publishedAt, faSha256: published.faSha256, enSha256: published.enSha256 });
  }
  if (method === 'GET' && path.startsWith('/api/admin/terms/versions/')) {
    const version = await readTermsVersion(env, validateTermsVersion(decodeURIComponent(path.slice('/api/admin/terms/versions/'.length))));
    if (!version) return json({ error: 'Terms version not found' }, 404);
    return json({ version });
  }
  if (method === 'POST' && path.startsWith('/api/admin/terms/versions/') && path.endsWith('/restore')) {
    validateTermsPublishRequest(await readJson(request));
    const segment = path.slice('/api/admin/terms/versions/'.length, -'/restore'.length);
    const restored = await restoreTermsVersion(env, validateTermsVersion(decodeURIComponent(segment)));
    await auditAction(env, 'terms.restore', 'terms', restored.version);
    return json({ version: restored.version, restoredFrom: restored.restoredFrom, publishedAt: restored.publishedAt });
  }
  if (method === 'GET' && path === '/api/admin/terms/consents') {
    // Only what a consent record is: opaque customer id, the version, the UTC instant, the language. No email
    // address, no display name, no session data — the panel must be able to answer "which version did this account
    // accept" without becoming a customer export.
    return json({ consents: await listTermsConsents(env), limit: TERMS_CONSENT_LIMIT });
  }
  // Read-only view of the customer email outbox (audit item 11). The owner needs to answer "is anything stuck, and
  // how much" without platform logs, and the answer is counts: by status, by template, and the crossing of the two,
  // plus the record of the last scheduled drain. There is deliberately no POST/PUT/DELETE counterpart on this path
  // and no sibling that drains, retries, resends or deletes a message — a manual resend would need its own owner
  // approval and an audit trail, so the panel reports and never acts. summarizeCustomerEmailOutbox selects no
  // column that could hold an address, customer id, token, ciphertext or body, so no response shape of this route
  // carries customer content, and it stays behind the same admin-session gate as every other /api/admin/* read.
  if (method === 'GET' && path === '/api/admin/email-outbox') {
    return json({
      outbox: await summarizeCustomerEmailOutbox(env),
      drain: await readEmailDrainSummary(env),
      policy: EMAIL_OUTBOX_POLICY
    });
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
    // One row past the window from each side, so the report can say «the trail was cut off here» instead of presenting
    // the newest 200 events as the whole history of the shop. The limit lives with the vocabulary in audit.js.
    const readWindow = AUDIT_READ_LIMIT + 1;
    const trailSql = (table) => 'SELECT id, action, entity_type, entity_id, created_at FROM ' + table + ' ORDER BY id DESC LIMIT ?';
    const panel = await env.DB.prepare(trailSql('audit_log')).bind(readWindow).all();
    const merged = (panel.results || []).map((row) => Object.assign({ source: 'panel' }, row));
    // The account-side trail is the other half of the same history: migration 0007 gave the customer surface its own
    // table and its own allowlisted vocabulary, and an Owner who cannot see it reads a half trail as a whole one. Two
    // tables, one report, and a source on every row so the two are never confused for each other. Its absence is a
    // fact about this database, not an empty history, and it must not fail the read the Owner came for.
    let accountAvailable = true;
    let accountReason = null;
    try {
      const account = await env.DB.prepare(trailSql('customer_audit_logs')).bind(readWindow).all();
      (account.results || []).forEach((row) => merged.push(Object.assign({ source: 'account' }, row)));
    } catch (error) {
      accountAvailable = false;
      accountReason = String(error && error.message ? error.message : error).slice(0, 160);
    }
    merged.sort((a, b) => (b.created_at - a.created_at) || (b.id - a.id));
    const truncated = merged.length > AUDIT_READ_LIMIT;
    return json({
      events: truncated ? merged.slice(0, AUDIT_READ_LIMIT) : merged,
      limit: AUDIT_READ_LIMIT,
      truncated,
      accountAvailable,
      accountReason
    });
  }
  return null;
}

async function readSettings(env) {
  const rows = await env.DB.prepare('SELECT setting_key, setting_value FROM site_settings').all(); const values = Object.create(null);
  (rows.results || []).forEach((row) => { values[row.setting_key] = row.setting_value; });
  return { phone: values.phone || '', phoneMobile: values.phone_mobile || '', addressEn: values.address_en || '', addressFa: values.address_fa || '', defaultGateway: values.default_gateway || 'zibal', visitorsChooseGateway: values.visitors_choose_gateway === '1' };
}

// Public appearance lives in the same key/value settings table as the other site settings. Each stored value is
// validated independently and falls back to the Persian-first defaults, so a missing or damaged row can never break
// either public page or throw inside the public API.
async function readAppearanceSettings(env) {
  const rows = await env.DB.prepare("SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN ('public_default_language','public_font_fa','public_font_en')").all();
  const values = Object.create(null);
  (rows.results || []).forEach((row) => { values[row.setting_key] = row.setting_value; });
  return {
    defaultLanguage: PUBLIC_LANGUAGES.includes(values.public_default_language) ? values.public_default_language : APPEARANCE_DEFAULTS.defaultLanguage,
    persianFont: PERSIAN_FONTS.includes(values.public_font_fa) ? values.public_font_fa : APPEARANCE_DEFAULTS.persianFont,
    englishFont: ENGLISH_FONTS.includes(values.public_font_en) ? values.public_font_en : APPEARANCE_DEFAULTS.englishFont
  };
}

// Editable public copy lives in the same key/value settings table as appearance and site mode, which is why
// customising a headline needs no migration and no deploy. One JSON document per language, so Persian and English
// are stored, saved and timestamped independently of each other.
// Deliberately, this function never throws: a row written by an older build, damaged by hand, or holding keys this
// build no longer knows about resolves to "no usable override" instead of turning a public page into a 500. The
// browser then falls back to the shipped copy, which is the same behaviour as a database that never used the feature.
function parseContentOverrides(value) {
  try {
    return filterContentMap(JSON.parse(value));
  } catch (_) {
    return {};
  }
}

async function readContentState(env) {
  const rows = await env.DB.prepare('SELECT setting_key, setting_value, updated_at FROM site_settings WHERE setting_key IN (?, ?)')
    .bind(CONTENT_SETTING_KEYS.fa, CONTENT_SETTING_KEYS.en).all();
  const found = Object.create(null);
  (rows.results || []).forEach((row) => { found[row.setting_key] = row; });
  const state = { fa: {}, en: {}, savedAt: { fa: null, en: null } };
  for (const language of CONTENT_LANGUAGES) {
    const row = found[CONTENT_SETTING_KEYS[language]];
    if (!row) continue;
    state[language] = parseContentOverrides(row.setting_value);
    state.savedAt[language] = Number.isSafeInteger(row.updated_at) ? row.updated_at : null;
  }
  return state;
}

// The public site mode lives in the same key/value settings table as the contact details, so switching modes is a
// data change the owner makes in the admin panel rather than a code change or a redeploy. Two cases must never
// surprise the owner: no row at all (every database predating this feature) and a row holding a value this build
// does not know. Both resolve to SITE_MODE_DEFAULT, i.e. exactly what the site did before the setting existed, and
// the second one is reported as `unrecognized` so the panel can say so out loud instead of hiding the drift.
// Deliberately, this function never throws: a damaged setting row must not turn the public catalog endpoint into a
// 500 and take the live site down.
async function readSiteMode(env) {
  const row = await env.DB.prepare('SELECT setting_value, updated_at FROM site_settings WHERE setting_key = ?').bind('site_mode').first();
  if (!row) return { mode: SITE_MODE_DEFAULT, updatedAt: null, stored: false, unrecognized: false };
  let mode;
  try {
    mode = validateSiteMode(row.setting_value);
  } catch (_) {
    return { mode: SITE_MODE_DEFAULT, updatedAt: Number.isSafeInteger(row.updated_at) ? row.updated_at : null, stored: true, unrecognized: true };
  }
  return { mode, updatedAt: Number.isSafeInteger(row.updated_at) ? row.updated_at : null, stored: true, unrecognized: false };
}

function siteModePayload(state) {
  return { mode: state.mode, stored: state.stored, unrecognized: state.unrecognized, updatedAt: state.updatedAt };
}

// The one write path for 'site_mode'. Both the site-mode endpoint and the operations panel go through it, so the
// ordering of read-before/read-after/audit stays identical whichever door the Owner uses and the two can never drift
// into recording the same change differently.
async function applySiteMode(env, mode, now = Date.now()) {
  const before = await readSiteMode(env);
  await env.DB.prepare('INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at')
    .bind('site_mode', mode, now).run();
  // The capability switches derive from this row, so a request that continues after writing it must not answer from a
  // site mode read taken before the change.
  clearSiteModeCache(env);
  await auditAction(env, 'site_mode.update', 'settings', mode);
  const after = await readSiteMode(env);
  return Object.assign(siteModePayload(after), { previousMode: before.mode, changed: before.mode !== after.mode });
}

// The seven operational capabilities as the panel sees them. Two independent facts per capability: whether the Owner
// has switched it on (stored data, changed here) and whether the environment could serve it at all (the
// customer-flags ceiling and the secrets beside it). Reporting both is what stops a half-configured environment from
// looking like an enabled capability, and `envGaps` names only variable names — never values.
const OPS_PAYMENT_GAPS = ['LOCAL_PAYMENT_SIMULATOR', 'LIVE_GATEWAY_DOCUMENTATION_UNVERIFIED'];

// A capability that can only be reached by a signed-in customer needs the same three things the account surface
// needs, and the panel names them rather than inventing a second vocabulary for the same missing secret.
function customerAccountGaps(env) {
  const gaps = [];
  if (!customerAuthEnabled(env)) gaps.push('CUSTOMER_AUTH_ENABLED');
  if (typeof env.HASH_KEY !== 'string' || env.HASH_KEY.length < 32) gaps.push('HASH_KEY');
  if (typeof env.CUSTOMER_PASSWORD_PEPPER !== 'string' || env.CUSTOMER_PASSWORD_PEPPER.length < 32) gaps.push('CUSTOMER_PASSWORD_PEPPER');
  return gaps;
}

function opsEnvReadiness(env, name) {
  if (name === 'public_site') return { envReady: true, envGaps: [] };
  if (name === 'customer_accounts') {
    const gaps = customerAccountGaps(env);
    return { envReady: gaps.length === 0, envGaps: gaps };
  }
  if (name === 'customer_registration') {
    const gaps = [];
    if (!customerAuthEnabled(env)) gaps.push('CUSTOMER_AUTH_ENABLED');
    if (!customerEmailEnabled(env)) gaps.push('CUSTOMER_EMAIL_ENABLED');
    if (!flagOn(env, 'CUSTOMER_REGISTRATION_ENABLED')) gaps.push('CUSTOMER_REGISTRATION_ENABLED');
    return { envReady: gaps.length === 0, envGaps: gaps };
  }
  if (name === 'auction_participation') {
    const gaps = [];
    if (!customerAuthEnabled(env)) gaps.push('CUSTOMER_AUTH_ENABLED');
    if (!customerEmailEnabled(env)) gaps.push('CUSTOMER_EMAIL_ENABLED');
    return { envReady: gaps.length === 0, envGaps: gaps };
  }
  if (name === 'entry_intake') {
    // The intake form's ceiling is its own variable, not the customer-account one: an entry is an anonymous submission,
    // so the panel names exactly the thing the Owner would have to set for the switch to mean anything.
    const gaps = [];
    if (!flagOn(env, 'ENTRY_API_ENABLED')) gaps.push('ENTRY_API_ENABLED');
    return { envReady: gaps.length === 0, envGaps: gaps };
  }
  if (name === 'online_payment') {
    const gaps = [];
    if (!flagOn(env, 'LOCAL_PAYMENT_SIMULATOR')) gaps.push(OPS_PAYMENT_GAPS[0]);
    if (!ZIBAL_DOCS_VERIFIED) gaps.push(OPS_PAYMENT_GAPS[1]);
    return { envReady: flagOn(env, 'LOCAL_PAYMENT_SIMULATOR') && ZIBAL_DOCS_VERIFIED, envGaps: gaps };
  }
  if (name === 'order_fulfillment') {
    // Phase P2 built the order, delivery and history surface on this database, so the capability is implemented. What
    // it still cannot do is named where it belongs — no carrier is contacted and no notice is mailed — rather than
    // disguised as a missing environment variable.
    const gaps = customerAccountGaps(env);
    return { envReady: gaps.length === 0, envGaps: gaps };
  }
  return { envReady: true, envGaps: [] };
}

async function opsCapabilities(env) {
  const [ops, siteMode] = await Promise.all([readOpsSwitches(env), readSiteMode(env)]);
  const publicOn = !catalogClosed(siteMode);
  const publicReady = opsEnvReadiness(env, 'public_site');
  const capabilities = [{
    name: 'public_site', setting: 'site_mode', on: publicOn, stored: siteMode.stored, unrecognized: siteMode.unrecognized,
    source: 'master', followsSiteMode: false, updatedAt: siteMode.updatedAt, implemented: true,
    envReady: publicReady.envReady, envGaps: publicReady.envGaps
  }];
  for (const name of Object.keys(ops.switches)) {
    const state = ops.switches[name];
    const ready = opsEnvReadiness(env, name);
    capabilities.push({
      name, setting: 'ops_' + name, on: state.on, stored: state.stored, unrecognized: state.unrecognized,
      // 'follow' means the capability answers from Coming Soon; 'pinned' means the Owner gave it its own opinion.
      source: state.source, followsSiteMode: state.source === 'follow',
      updatedAt: state.updatedAt, implemented: true,
      envReady: ready.envReady, envGaps: ready.envGaps
    });
  }
  return {
    capabilities, readFailed: ops.readFailed, names: OPS_PANEL_NAMES.slice(),
    // The master key, stated once, so the panel can explain every derived answer without guessing at it.
    siteMode: siteMode.mode, siteModeOpen: publicOn, masterSwitch: 'site_mode'
  };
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
    FROM entries e JOIN products p ON p.id=e.product_id WHERE (?='' OR e.product_id=?) AND (?='' OR e.entry_status=?) AND (?='' OR e.payment_status=?) ORDER BY e.created_at DESC LIMIT ${ENTRIES_EXPORT_LIMIT + 1}`).bind(product, product, status, status, payment, payment).all();
  const found = rows.results || [];
  const truncated = found.length > ENTRIES_EXPORT_LIMIT;
  const headers = ['نام', 'تلفن', 'روش تماس', 'نشانی پستی', 'کد پستی', 'محصول', 'وضعیت ورودی', 'وضعیت پرداخت', 'زمان ثبت', 'کد پیگیری'];
  const lines = [headers.map(parseCsvCell).join(',')];
  for (const row of found.slice(0, ENTRIES_EXPORT_LIMIT)) lines.push([row.full_name, row.phone, row.contact_method, row.postal_address, row.postal_code, row.product_title, row.entry_status, row.payment_status, new Date(row.created_at).toISOString(), row.payment_reference || ''].map(parseCsvCell).join(','));
  // The truncation is carried in response headers and not in the file body: the bytes stay a plain CSV so a
  // spreadsheet, a script, or a re-upload reads the same rows it always did.
  return new Response('\ufeff' + lines.join('\r\n'), { headers: {
    'Content-Type': 'text/csv;charset=utf-8', 'Content-Disposition': 'attachment; filename="zarbang-entries.csv"', 'Cache-Control': 'no-store',
    'X-Export-Limit': String(ENTRIES_EXPORT_LIMIT), 'X-Export-Truncated': truncated ? 'true' : 'false'
  } });
}

async function handleApi(request, env) {
  const url = new URL(request.url), path = url.pathname;
  if (request.method === 'OPTIONS') {
    // Only the public API is reached cross-origin, so only it gets a preflight answer. Admin, auth and customer routes
    // are same-origin behind their own guards; granting them here would advertise the route to a page that cannot use
    // it and pair that grant with Allow-Credentials.
    if (!path.startsWith('/api/public/')) return json({ error: 'Not found' }, 404);
    const origin = request.headers.get('Origin') || '';
    if (!isAllowedPublicOrigin(origin, env)) return json({ error: 'Origin not allowed' }, 403);
    return withCors(new Response(null, { status: 204 }), request, env);
  }
  const isPublic = path.startsWith('/api/public/');
  if (isPublic) return withCors(await handlePublic(request, env, url), request, env);
  if (path.startsWith('/api/customer/auction/')) {
    // The signed-in auction surface answers the same questions the public catalog does — which lots are running, what
    // their tariff is, who is leading — so it is gated by the same mode. The mode is read here, once, and handed down:
    // a customer session is not a reason to disclose an auction the store is not showing.
    return await handleCustomerAuction(request, env, url, customerGuards, { catalogClosed: catalogClosed(await readSiteMode(env)) });
  }
  if (path.startsWith('/api/customer/fulfilment/')) {
    // Deliberately not gated by the store mode, unlike the auction surface above it. Coming Soon hides the catalog and
    // everything a stranger could learn about a running lot; a buyer's own shipment is neither. A customer whose
    // storefront closed mid-cycle still has to be able to read where their parcel is and fix the address before it
    // leaves. This surface is still gated three deep: the customer ceiling flags, the customer session, and the
    // stored order_fulfillment switch. Recorded as an owner-review decision in README.
    return await handleCustomerFulfilment(request, env, url, customerGuards);
  }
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

// Whether a Terms document is public right now: the owner must have published a version. The shop gate deliberately
// no longer participates. A customer has to be able to read the rules they are asked to accept before the storefront
// opens, and a legal page that answers 404 until the catalogue is trading was a defect, not a protection. What stays
// protected is the thing the mode gate was never actually guarding: the shipped draft file, which quotes the owner's
// contact details, is reachable from no public path at all, published or not.
async function publicTermsVersion(env) {
  return currentTermsVersion(env);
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
    // Same rule as the account block: the gated document is never cacheable, because a stored copy of a page that
    // redirects on session state must not outlive that state. Its CSS and JS keep the asset revalidation.
    if (path === '/login/') response.headers.set('Cache-Control', 'no-store');
    return response;
  }
  // The studio preview surface (Phase D). Everything under /studio/ is owner-only: the same session check that guards
  // /admin/ runs before a single byte is read, and the document it serves fetches its data from /api/admin/*, so a
  // draft is unreachable to a visitor, a crawler or a logged-out browser. Four asset names and two document shapes are
  // the whole surface — there is no /studio/ index and no way to enumerate a page id from it.
  if (path === '/studio' || path.startsWith('/studio/')) {
    const session = await getAdminSession(request, env);
    if (!session) return Response.redirect(new URL('/login/', request.url), 302);
    const assets = new Set(['/studio/preview.css', '/studio/studio-blocks.css', '/studio/studio-render.js', '/studio/preview.js']);
    const isDocument = STUDIO_PAGE_DOCUMENT.test(path) || STUDIO_ARTWORK_DOCUMENT.test(path);
    if (!isDocument && !assets.has(path)) return json({ error: 'Not found' }, 404);
    const assetPath = isDocument ? '/studio/preview.html' : path;
    const asset = await env.ASSETS.fetch(new Request(new URL(assetPath, request.url), request));
    const response = new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers: new Headers(asset.headers) });
    response.headers.set('X-Robots-Tag', 'noindex, nofollow');
    // The document reflects a draft the owner may save a second later, and its presence depends on a session; neither
    // may be stored. The assets keep the asset revalidation the asset layer gives them.
    if (isDocument) response.headers.set('Cache-Control', 'no-store');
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
    // The panel is reachable only with a live session, so a cached copy of its document is a copy of a signed-in
    // surface. It must not be stored, and it must not survive the logout that ended the session.
    if (path === '/admin/') response.headers.set('Cache-Control', 'no-store');
    return response;
  }
  // Public legal documents, Worker-hosted for the same reason /account/ is: they belong to the durable service, not
  // to the static Pages bundle. One switch decides whether any Terms surface is public: the owner's publication
  // record in terms_versions. A file inside the bundle is not that switch, so a deploy can never publish legal text,
  // and the site mode is not it either, so the rules stay readable while the shop is closed. Both states answer the
  // same controlled 404, so probing the path reveals nothing about whether a version exists.
  if (path === '/terms' || path === '/terms/' || path.startsWith('/terms/')) {
    const current = await publicTermsVersion(env);
    if (!current) return json({ error: 'Not found' }, 404, { 'X-Robots-Tag': 'noindex, nofollow' });
    if (path === '/terms') return Response.redirect(new URL('/terms/', request.url), 302);
    const allowed = new Set(['/terms/terms.css', '/terms/terms.js']);
    const assetPath = path === '/terms/' ? '/terms/' : path;
    if (path !== '/terms/' && !allowed.has(assetPath)) return json({ error: 'Not found' }, 404);
    // The text a customer is asked to accept is the published row in terms_versions, rendered from escaped plain
    // text. Nothing else is a Terms document: the bundle copy stays a draft that no public route serves.
    if (path === '/terms/') {
      const published = await readTermsVersion(env, current.version);
      const rendered = new Response(renderTermsDocument(published), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
      });
      // Publishing a version is an editorial act, not the owner's legal acceptance, so the crawl policy still
      // follows TERMS_IS_DRAFT rather than the existence of a row.
      if (TERMS_IS_DRAFT) rendered.headers.set('X-Robots-Tag', 'noindex, follow');
      return rendered;
    }
    // Only the two known assets are reachable, and a stylesheet or script carries no crawl policy of its own.
    return env.ASSETS.fetch(new Request(new URL(assetPath, request.url), request));
  }
  // Customer email-link surface (verification + password reset). Worker-hosted like the admin, never copied to
  // Pages, and kept out of search indexes because its links carry single-use tokens in the URL fragment.
  if (path === '/account/' || path.startsWith('/account/')) {
    // Serve the account documents only when the customer surface is actually live, i.e. the auth and email flags
    // both hold 'true'. The flags are independent of ENVIRONMENT, so this gate behaves identically in local and
    // production code paths. Observed 2026-12-19 (read-only, credential-free): production serves these documents,
    // which proves AUTH and EMAIL both hold 'true' there, while account creation stays closed because
    // CUSTOMER_REGISTRATION_ENABLED is not set. A visible page therefore means an enabled service, never an open
    // signup: creating an account additionally needs that third flag, enforced by the API itself.
    // Since Phase P1 a third condition applies, and it is the one the Owner controls without a redeploy: the
    // customer_accounts switch must be on. This tightens production on purpose. Where the flags already hold 'true'
    // but migration 0016 has not been applied and switched, these documents answer 404 until the Owner opens the
    // capability from the operations panel — an absent row means off, exactly as it does anywhere else.
    if (!customerSurfaceLive(env) || !(await opsState(env, 'customer_accounts')).on) return json({ error: 'Not found' }, 404);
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
    const assets = new Set(['/account/index.html', '/account/auth.html', '/account/dashboard.html', '/account/account.css', '/account/i18n.js', '/account/account.js', '/account/auth.js', '/account/dashboard.js']);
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
    const finalPath = new URL(request.url).pathname;
    // The Terms page is the one Worker-served document meant to be read by the public, so it is the one asset path
    // exempted from the blanket noindex, nofollow that covers /login/, /admin/ and /account/. The exemption only ever
    // reaches a document that passed the publication gate; a gated Terms path sets noindex, nofollow for itself.
    const termsSurface = finalPath === '/terms' || finalPath.startsWith('/terms/');
    return applySecurity(response, (adminSurface && !termsSurface) || finalPath.startsWith('/api/admin/'), {
      frameSameOrigin: isStudioPreviewPath(finalPath)
    });
  },

  // The only path that drains the customer email outbox. It exists solely as a cron entry point: no route in
  // handleApi or serveAssets calls it, so nothing a visitor can request can push a queued message towards a
  // transport. drainCustomerEmailOutbox answers a skipped record while the email feature flag is not enabled, and an
  // enabled-but-unconfigured environment throws rather than silently doing nothing; the local stub is additionally
  // refused outside ENVIRONMENT=local. Sending is conditional at both ends upstream: an account has to exist before
  // anything can be queued, and only a queued row can reach a transport, so a closed registration gate leaves the
  // outbox empty whatever the schedule does. Whether a schedule is registered, and what any flag holds in a deployed
  // environment, is owner-operated configuration outside this repository, and no code path here depends on it. No
  // checked-in wrangler config declares a `crons` key, so a config deploy neither creates nor removes a schedule.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(drainCustomerEmailOutbox(env, { now: Date.parse(event && event.scheduledTime) || Date.now() }));
  }
};
