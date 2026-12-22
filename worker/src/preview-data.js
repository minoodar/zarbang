// Read-only data layer for the isolated owner preview.
//
// The preview Worker binds only `PREVIEW_DB`, a separate database that holds fictional catalog rows plus the public
// page and settings tables the landing page needs. It never references the production store or visitor bindings and
// contains no customer, entry, payment, admin or session tables. Every value returned here is public copy, and the
// preview always reports the full-site shape without reading or writing a stored site mode.

import { toPublicProduct } from './public-catalog.js';
import { CONTENT_LANGUAGES, CONTENT_SETTING_KEYS, filterContentMap } from './content-schema.js';
import {
  APPEARANCE_DEFAULTS, ENGLISH_FONTS, HttpError, PERSIAN_FONTS, PUBLIC_LANGUAGES,
  validateEnamadSettings, validatePageKey
} from './validation.js';

const PREVIEW_ENAMAD_DISABLED = Object.freeze({ id: '0', code: 'preview00', enabled: false });

function previewDb(env) {
  const db = env && env.PREVIEW_DB;
  if (!db || typeof db.prepare !== 'function') throw new HttpError(503, 'Preview data is unavailable');
  return db;
}

function parseStoredSpecs(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function previewProductFromRow(row) {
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
    hidden: Boolean(row.hidden), displayOrder: row.display_order
  };
}

async function listPreviewProducts(env) {
  const result = await previewDb(env).prepare(
    "SELECT * FROM products WHERE hidden = 0 AND status IN ('open','ended') ORDER BY display_order ASC, created_at DESC"
  ).all();
  return (result.results || []).map((row) => toPublicProduct(previewProductFromRow(row)));
}

async function readSettingValues(env, keys) {
  const placeholders = keys.map(() => '?').join(', ');
  const result = await previewDb(env).prepare(
    'SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN (' + placeholders + ')'
  ).bind(...keys).all();
  const values = Object.create(null);
  (result.results || []).forEach((row) => { values[row.setting_key] = row.setting_value; });
  return values;
}

export async function readPreviewSite(env) {
  const [pageRows, settingRows, products] = await Promise.all([
    previewDb(env).prepare('SELECT page_key, title, markdown FROM site_pages ORDER BY page_key').all(),
    previewDb(env).prepare(
      "SELECT setting_key, setting_value FROM site_settings WHERE setting_key IN ('phone','phone_mobile','address_en','address_fa')"
    ).all(),
    listPreviewProducts(env)
  ]);
  const pages = Object.create(null);
  (pageRows.results || []).forEach((row) => { pages[row.page_key] = { title: row.title, markdown: row.markdown }; });
  const settings = Object.create(null);
  (settingRows.results || []).forEach((row) => { settings[row.setting_key] = row.setting_value; });
  return {
    products,
    pages,
    settings,
    siteMode: 'full_site',
    catalogOpen: true,
    preview: true,
    apiVersion: 1
  };
}

export async function readPreviewProducts(env) {
  return { products: await listPreviewProducts(env), catalogOpen: true, preview: true };
}

export async function readPreviewPage(env, rawKey) {
  const key = validatePageKey(rawKey);
  const row = await previewDb(env).prepare(
    'SELECT page_key, title, markdown FROM site_pages WHERE page_key = ?'
  ).bind(key).first();
  if (!row) throw new HttpError(404, 'Page not found');
  return { key: row.page_key, title: row.title, markdown: row.markdown };
}

export async function readPreviewAppearance(env) {
  const values = await readSettingValues(env, ['public_default_language', 'public_font_fa', 'public_font_en']);
  return {
    defaultLanguage: PUBLIC_LANGUAGES.includes(values.public_default_language) ? values.public_default_language : APPEARANCE_DEFAULTS.defaultLanguage,
    persianFont: PERSIAN_FONTS.includes(values.public_font_fa) ? values.public_font_fa : APPEARANCE_DEFAULTS.persianFont,
    englishFont: ENGLISH_FONTS.includes(values.public_font_en) ? values.public_font_en : APPEARANCE_DEFAULTS.englishFont
  };
}

export async function readPreviewContent(env) {
  const keys = CONTENT_LANGUAGES.map((language) => CONTENT_SETTING_KEYS[language]);
  const values = await readSettingValues(env, keys);
  const content = { fa: {}, en: {} };
  for (const language of CONTENT_LANGUAGES) {
    try {
      content[language] = filterContentMap(JSON.parse(values[CONTENT_SETTING_KEYS[language]] || '{}'));
    } catch (_) {
      content[language] = {};
    }
  }
  return content;
}

export async function readPreviewEnamad(env) {
  const values = await readSettingValues(env, ['enamad_config']);
  if (!values.enamad_config) return { ...PREVIEW_ENAMAD_DISABLED };
  try {
    return validateEnamadSettings(JSON.parse(values.enamad_config));
  } catch (_) {
    return { ...PREVIEW_ENAMAD_DISABLED };
  }
}
