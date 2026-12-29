import { CONTENT_LANGUAGES } from './content-schema.js';
import { sha256 } from './security.js';
import { HttpError, validateTermsDraftText, validateTermsPublish, validateTermsVersion } from './validation.js';

// Bilingual Terms of Service, stored as data so the owner can edit and publish from the admin panel instead of a
// deploy. Three layers, deliberately separate:
//
//   draft     — site_settings rows (terms_draft_fa / terms_draft_en). Freely re-writable, never customer-facing.
//   published — terms_versions rows. Append-only; the table's own triggers reject UPDATE and DELETE, so the text a
//               customer consented to cannot be rewritten after the fact by any code path.
//   consent   — customers.terms_version / terms_accepted_at / terms_language, written once at registration.
//
// zarbang-terms-v1 is the shipped static draft (worker/_public/terms/index.html). It was never published and this
// module never writes it: numbering starts at v1 so the first publish produces v2.

export const TERMS_DRAFT_KEYS = Object.freeze({ fa: 'terms_draft_fa', en: 'terms_draft_en' });
export const TERMS_VERSION_PREFIX = 'zarbang-terms-v';
// The crawl policy of a published Terms document, stated once so the <meta> tag and the response header can never
// disagree. Publishing answers "is this the agreement"; this answers "may a crawler list it", and the two are
// deliberately independent — a published version of a pre-launch service stays out of the index by choice.
export const TERMS_CRAWL_POLICY = 'noindex, follow';
// The v1 draft stays reserved even if the table is empty, which is the state production is in today.
const TERMS_RESERVED_VERSIONS = 1;
export const TERMS_CONSENT_LIMIT = 200;
const TERMS_CONSENT_MAX_LIMIT = 500;

export function termsVersionNumber(version) {
  const match = new RegExp('^' + TERMS_VERSION_PREFIX + '([0-9]{1,4})$').exec(String(version || ''));
  return match ? Number(match[1]) : 0;
}

export async function hashTermsText(text) {
  return sha256(String(text));
}

function byVersionNumber(a, b) {
  return termsVersionNumber(a.version) - termsVersionNumber(b.version);
}

// A database that has not had migration 0012 applied is a real state, not a hypothetical: production cannot get the
// table until the owner approves applying it. Reads that decide what a customer is asked to accept treat it as "no
// version published yet", which keeps the shipped behaviour exactly; the admin paths that need the table report it
// as unavailable instead of failing with a raw SQLite message.
const TERMS_UNAVAILABLE = 'Terms version storage is unavailable; migration 0012_terms_versions.sql has not been applied';

function isMissingTermsTable(error) {
  return /no such table/i.test(String((error && error.message) || ''));
}

async function readVersionRows(env) {
  try {
    const { results } = await env.DB.prepare(
      'SELECT version, fa_sha256, en_sha256, published_at, created_at, restored_from,'
      + ' length(fa_text) AS fa_length, length(en_text) AS en_length FROM terms_versions'
    ).all();
    return results || [];
  } catch (error) {
    if (isMissingTermsTable(error)) return null;
    throw error;
  }
}

function requireVersionRows(rows) {
  if (rows === null) throw new HttpError(503, TERMS_UNAVAILABLE);
  return rows;
}

function summarise(row) {
  return {
    version: row.version,
    number: termsVersionNumber(row.version),
    publishedAt: row.published_at,
    faSha256: row.fa_sha256,
    enSha256: row.en_sha256,
    faLength: row.fa_length,
    enLength: row.en_length,
    restoredFrom: row.restored_from || null
  };
}

/** Every published version, oldest first. Published rows are few, so the whole set is read and sorted here rather
 *  than with a numeric cast in SQL that D1 and the local SQLite harness would have to agree on. */
export async function listTermsVersions(env) {
  return requireVersionRows(await readVersionRows(env)).slice().sort(byVersionNumber).map(summarise);
}

/** The version a customer must accept right now, or null when nothing has ever been published. */
export async function currentTermsVersion(env) {
  const rows = await readVersionRows(env);
  if (!rows || !rows.length) return null;
  return summarise(rows.slice().sort(byVersionNumber)[rows.length - 1]);
}

export async function readTermsVersion(env, version) {
  const clean = validateTermsVersion(version);
  let row;
  try {
    row = await env.DB.prepare(
      'SELECT version, fa_text, en_text, fa_sha256, en_sha256, published_at, created_at, restored_from'
      + ' FROM terms_versions WHERE version = ?'
    ).bind(clean).first();
  } catch (error) {
    if (isMissingTermsTable(error)) throw new HttpError(503, TERMS_UNAVAILABLE);
    throw error;
  }
  if (!row) return null;
  return Object.assign(summarise({ ...row, fa_length: Array.from(row.fa_text).length, en_length: Array.from(row.en_text).length }), {
    fa: row.fa_text,
    en: row.en_text
  });
}

async function nextTermsVersion(env) {
  const versions = await listTermsVersions(env);
  const highest = versions.reduce((max, item) => Math.max(max, item.number), TERMS_RESERVED_VERSIONS);
  const version = TERMS_VERSION_PREFIX + (highest + 1);
  if (versions.some((item) => item.version === version)) throw new HttpError(409, 'The next terms version already exists');
  return version;
}

async function insertTermsVersion(env, { version, fa, en, restoredFrom }) {
  const [faSha256, enSha256] = await Promise.all([hashTermsText(fa), hashTermsText(en)]);
  const now = Date.now();
  try {
    await env.DB.prepare(
      'INSERT INTO terms_versions(version, fa_text, en_text, fa_sha256, en_sha256, published_at, created_at, restored_from)'
      + ' VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(version, fa, en, faSha256, enSha256, now, now, restoredFrom || null).run();
  } catch (error) {
    if (isMissingTermsTable(error)) throw new HttpError(503, TERMS_UNAVAILABLE);
    // Two publishes computed the same next number concurrently. Fail closed; nothing is overwritten.
    if (/UNIQUE constraint failed: terms_versions\.version/i.test(String((error && error.message) || ''))) {
      throw new HttpError(409, 'That terms version already exists');
    }
    throw error;
  }
  return { version, fa, en, faSha256, enSha256, publishedAt: now, restoredFrom: restoredFrom || null };
}

/** Publishes the draft as a new immutable version. Takes the text from the stored draft, never from the request, so
 *  what goes live is exactly what the panel showed the owner. */
export async function publishTermsDraft(env) {
  const draft = await readTermsDraft(env);
  const values = validateTermsPublish(draft);
  const current = await currentTermsVersion(env);
  const [faSha256, enSha256] = await Promise.all([hashTermsText(values.fa), hashTermsText(values.en)]);
  if (current && current.faSha256 === faSha256 && current.enSha256 === enSha256) {
    throw new HttpError(409, 'The draft is identical to the published version');
  }
  const version = await nextTermsVersion(env);
  return insertTermsVersion(env, { version, fa: values.fa, en: values.en, restoredFrom: null });
}

/** Restoring never rewrites or deletes history: the old text is copied into a fresh version that names its source. */
export async function restoreTermsVersion(env, version) {
  const source = await readTermsVersion(env, validateTermsVersion(version));
  if (!source) throw new HttpError(404, 'Terms version not found');
  const current = await currentTermsVersion(env);
  if (current && current.faSha256 === source.faSha256 && current.enSha256 === source.enSha256) {
    throw new HttpError(409, 'That version is already the published version');
  }
  const next = await nextTermsVersion(env);
  return insertTermsVersion(env, { version: next, fa: source.fa, en: source.en, restoredFrom: source.version });
}

export async function readTermsDraft(env) {
  const { results } = await env.DB.prepare(
    'SELECT setting_key, setting_value, updated_at FROM site_settings WHERE setting_key IN (?, ?)'
  ).bind(TERMS_DRAFT_KEYS.fa, TERMS_DRAFT_KEYS.en).all();
  const draft = { fa: '', en: '', updatedAt: { fa: null, en: null } };
  for (const row of results || []) {
    const language = row.setting_key === TERMS_DRAFT_KEYS.fa ? 'fa' : 'en';
    draft[language] = String(row.setting_value == null ? '' : row.setting_value);
    draft.updatedAt[language] = row.updated_at == null ? null : Number(row.updated_at);
  }
  return draft;
}

/** Writes only the languages present in the request, so Persian and English stay independently editable. */
export async function saveTermsDraft(env, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Terms draft must be an object');
  const keys = Object.keys(input).filter((key) => CONTENT_LANGUAGES.includes(key));
  if (!keys.length) throw new HttpError(400, 'Terms draft must include at least one language');
  if (Object.keys(input).some((key) => !CONTENT_LANGUAGES.includes(key))) {
    throw new HttpError(400, 'Terms draft contains unsupported languages');
  }
  const values = {};
  const now = Date.now();
  for (const language of keys) {
    values[language] = validateTermsDraftText(input[language], language);
  }
  const statements = Object.entries(values).map(([language, text]) => env.DB.prepare(
    'INSERT INTO site_settings(setting_key, setting_value, updated_at) VALUES (?, ?, ?)'
    + ' ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value, updated_at=excluded.updated_at'
  ).bind(TERMS_DRAFT_KEYS[language], text, now));
  await env.DB.batch(statements);
  return readTermsDraft(env);
}

export async function listTermsConsents(env, limit = TERMS_CONSENT_LIMIT) {
  const size = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, TERMS_CONSENT_MAX_LIMIT) : TERMS_CONSENT_LIMIT;
  let results;
  try {
    ({ results } = await env.DB.prepare(
      'SELECT id, terms_version, terms_accepted_at, terms_language FROM customers'
      + ' WHERE terms_accepted_at IS NOT NULL'
      + ' ORDER BY terms_accepted_at DESC, id ASC LIMIT ?'
    ).bind(size).all());
  } catch (error) {
    if (/no such column/i.test(String((error && error.message) || ''))) throw new HttpError(503, TERMS_UNAVAILABLE);
    throw error;
  }
  return (results || []).map((row) => ({
    customerId: row.id,
    termsVersion: row.terms_version == null ? null : String(row.terms_version),
    acceptedAt: row.terms_accepted_at == null ? null : Number(row.terms_accepted_at),
    language: row.terms_language === 'fa' || row.terms_language === 'en' ? row.terms_language : null
  }));
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

/** Plain stored text becomes the document. Headings come from a leading "#", every other line is a paragraph, and
 *  nothing is passed through unescaped, so an editor cannot place markup or script into a legal page. */
export function termsBodyHtml(text) {
  const out = [];
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = /^#{1,3}\s+(.+)$/.exec(line);
    out.push(heading ? '      <h2>' + escapeHtml(heading[1]) + '</h2>' : '      <p>' + escapeHtml(line) + '</p>');
  }
  return out.join('\n');
}

function publishedDateLabel(millis) {
  return new Date(millis).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

/** The customer-facing document for a published version. Same shell, ids and classes as the shipped draft page so
 *  /terms/terms.js and /terms/terms.css keep working; no inline script, style or handler. */
export function renderTermsDocument(version) {
  const body = [
    '<!doctype html>',
    '<html lang="fa" dir="rtl">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    '  <meta name="robots" content="' + TERMS_CRAWL_POLICY + '">',
    '  <meta name="referrer" content="no-referrer">',
    '  <meta name="theme-color" content="#101318">',
    '  <meta name="description" content="Zarbang Terms of Service, published version ' + escapeHtml(version.version) + '.">',
    '  <title>Zarbang — Terms of Service</title>',
    '  <link rel="canonical" href="https://api.zarbang.ir/terms/">',
    '  <link rel="stylesheet" href="/terms/terms.css">',
    '  <script src="/terms/terms.js" defer></script>',
    '</head>',
    '<body>',
    '  <a class="skip-link" href="#terms-main">Skip to content</a>',
    '  <header class="masthead">',
    '    <a class="brand" href="https://zarbang.ir/" rel="noopener noreferrer">',
    '      <span class="brand-mark" aria-hidden="true">ز</span>',
    '      <span class="brand-text" lang="en" dir="ltr"><strong>ZARBANG</strong><small>Terms of Service</small></span>',
    '    </a>',
    '    <nav class="masthead-nav" lang="en" dir="ltr" aria-label="Zarbang links">',
    '      <a href="https://zarbang.ir/">Home</a>',
    '    </nav>',
    '  </header>',
    '  <main class="terms-shell" id="terms-main">',
    '    <p class="eyebrow" lang="en" dir="ltr">Legal</p>',
    '    <h1 lang="en" dir="ltr">Terms of Service</h1>',
    '    <div class="version-banner">',
    '      <span class="version-flag" lang="en" dir="ltr">PUBLISHED</span>',
    '      <p lang="en" dir="ltr">These are the current Terms of Service. Version <span class="mono">' + escapeHtml(version.version)
      + '</span>, published ' + escapeHtml(publishedDateLabel(version.publishedAt))
      + '. Creating a Zarbang account records acceptance of this version, in the language shown, at the server time of submission.</p>',
    '    </div>',
    '    <div class="lang-tabs" role="tablist" aria-label="Terms language">',
    '      <button class="lang-tab is-selected" type="button" role="tab" id="tab-fa" aria-controls="panel-fa" aria-selected="true" tabindex="0" lang="fa" dir="rtl">فارسی</button>',
    '      <button class="lang-tab" type="button" role="tab" id="tab-en" aria-controls="panel-en" aria-selected="false" tabindex="-1" lang="en">English</button>',
    '    </div>',
    '    <section class="lang-panel" role="tabpanel" id="panel-fa" aria-labelledby="tab-fa" lang="fa" dir="rtl" tabindex="0">',
    termsBodyHtml(version.fa),
    '    </section>',
    '    <section class="lang-panel" role="tabpanel" id="panel-en" aria-labelledby="tab-en" lang="en" dir="ltr" hidden tabindex="0">',
    termsBodyHtml(version.en),
    '    </section>',
    '  </main>',
    '  <footer class="terms-footer" lang="en" dir="ltr">',
    '    <p>Zarbang · Terms of Service · ' + escapeHtml(version.version) + ' · ' + escapeHtml(publishedDateLabel(version.publishedAt)) + '</p>',
    '    <nav aria-label="Zarbang links">',
    '      <a href="https://zarbang.ir/">Zarbang</a>',
    '      <a href="/login/">Admin access</a>',
    '    </nav>',
    '  </footer>',
    '</body>',
    '</html>',
    ''
  ];
  return body.join('\n');
}
