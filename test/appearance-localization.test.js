import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import worker from '../worker/src/index.js';
import { sha256 } from '../worker/src/security.js';
import { validateAppearanceSettings, validateProduct } from '../worker/src/validation.js';
import { toPublicProduct } from '../worker/src/public-catalog.js';
import { PAGES_FILES } from '../scripts/build-pages.mjs';

const i18nSource = await readFile(new URL('../i18n.js', import.meta.url), 'utf8');
const indexHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const noticeHtml = await readFile(new URL('../coming-soon.html', import.meta.url), 'utf8');
const fontsCss = await readFile(new URL('../fonts.css', import.meta.url), 'utf8');

function makeElement(attributes = {}) {
  const classes = new Set();
  const listeners = new Map();
  return {
    textContent: '',
    attributes: { ...attributes },
    getAttribute(name) { return name in this.attributes ? this.attributes[name] : null; },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(type, handler) { listeners.set(type, handler); },
    click() { const handler = listeners.get('click'); if (handler) handler({ preventDefault() {} }); },
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); }
    }
  };
}

async function loadI18n({ appearance, cookie = '', fetchImpl } = {}) {
  const translations = [
    makeElement({ 'data-i18n': 'meta.homeTitle' }),
    makeElement({ 'data-i18n': 'join.submit' })
  ];
  const aria = [makeElement({ 'data-i18n-aria-label': 'language.group' })];
  const contents = [makeElement({ 'data-i18n-content': 'meta.homeDescription' })];
  const switches = [
    makeElement({ 'data-lang-switch': 'fa', 'aria-pressed': 'true' }),
    makeElement({ 'data-lang-switch': 'en', 'aria-pressed': 'false' })
  ];
  const root = makeElement({});
  const calls = [];
  const document = {
    cookie,
    documentElement: root,
    querySelectorAll(selector) {
      if (selector === '[data-i18n]') return translations;
      if (selector === '[data-i18n-aria-label]') return aria;
      if (selector === '[data-i18n-content]') return contents;
      if (selector === '[data-i18n-title]') return [];
      if (selector === '[data-lang-switch]') return switches;
      return [];
    }
  };
  const window = {
    ZARBANG_API_BASE: 'https://api.zarbang.test',
    location: { protocol: 'http:', hostname: 'zarbang.test' },
    setTimeout, clearTimeout,
    fetch: fetchImpl || (async (url) => {
      calls.push(url);
      return { ok: true, json: async () => appearance || { defaultLanguage: 'fa', persianFont: 'vazirmatn', englishFont: 'inter' } };
    })
  };
  vm.runInNewContext(i18nSource, { window, document, Promise, Intl, Date, Object, Array, String, Number, RegExp, encodeURIComponent, decodeURIComponent });
  await window.ZarbangI18n.ready;
  return { window, document, root, translations, aria, contents, switches, calls };
}

test('public appearance defaults to Persian and applies the admin-selected fonts and language', async () => {
  const fallback = await loadI18n({ fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(fallback.window.ZarbangI18n.getLanguage(), 'fa');
  assert.equal(fallback.root.getAttribute('lang'), 'fa');
  assert.equal(fallback.root.getAttribute('dir'), 'rtl');
  assert.equal(fallback.root.getAttribute('data-font-fa'), 'vazirmatn');
  assert.equal(fallback.root.getAttribute('data-font-en'), 'inter');
  assert.equal(fallback.window.ZarbangI18n.t('join.submit'), 'بررسی فرم پیش‌نمایش');
  assert.match(fallback.window.ZarbangI18n.formatPrice(1200000), /۱٬۲۰۰٬۰۰۰ تومان/);
  assert.equal(fallback.switches[0].getAttribute('aria-pressed'), 'true');
  assert.equal(fallback.switches[1].getAttribute('aria-pressed'), 'false');

  const selected = await loadI18n({ appearance: { defaultLanguage: 'en', persianFont: 'estedad', englishFont: 'manrope' } });
  assert.equal(selected.window.ZarbangI18n.getLanguage(), 'en');
  assert.equal(selected.root.getAttribute('lang'), 'en');
  assert.equal(selected.root.getAttribute('dir'), 'ltr');
  assert.equal(selected.root.getAttribute('data-font-fa'), 'estedad');
  assert.equal(selected.root.getAttribute('data-font-en'), 'manrope');
  assert.equal(selected.translations[1].textContent, 'Check preview form');
  assert.equal(selected.window.ZarbangI18n.formatPrice(1200000), '1,200,000 Toman');
  assert.match(selected.calls[0], /\/api\/public\/appearance$/);
});

test('visitor language choice wins over the admin default, persists in a cookie, and switches without navigation', async () => {
  const session = await loadI18n({
    cookie: 'zarbang_lang=fa',
    appearance: { defaultLanguage: 'en', persianFont: 'vazirmatn', englishFont: 'inter' }
  });
  assert.equal(session.window.ZarbangI18n.getLanguage(), 'fa');
  assert.equal(session.root.getAttribute('dir'), 'rtl');
  session.switches[1].click();
  assert.equal(session.window.ZarbangI18n.getLanguage(), 'en');
  assert.equal(session.root.getAttribute('lang'), 'en');
  assert.equal(session.root.getAttribute('dir'), 'ltr');
  assert.match(session.document.cookie, /zarbang_lang=en/);
  assert.match(session.document.cookie, /Path=\//);
  assert.match(session.document.cookie, /Max-Age=31536000/);
  assert.match(session.document.cookie, /SameSite=Lax/);
  assert.equal(session.switches[0].getAttribute('aria-pressed'), 'false');
  assert.equal(session.switches[1].getAttribute('aria-pressed'), 'true');
  assert.equal(session.window.location.href, undefined, 'switching never navigates or reloads');
});

test('unrecognized appearance values fail closed to approved settings and every markup key exists', async () => {
  const session = await loadI18n({ appearance: { defaultLanguage: 'de', persianFont: 'comic', englishFont: 'arial' } });
  assert.equal(session.window.ZarbangI18n.getLanguage(), 'fa');
  assert.equal(session.window.ZarbangI18n.getAppearance().persianFont, 'vazirmatn');
  assert.equal(session.window.ZarbangI18n.getAppearance().englishFont, 'inter');
  for (const html of [indexHtml, noticeHtml]) {
    for (const match of html.matchAll(/data-i18n(?:-aria-label|-content|-title)?="([^"]+)"/g)) {
      assert.equal(session.window.ZarbangI18n.hasKey(match[1]), true, 'missing translation key: ' + match[1]);
    }
    assert.match(html, /<html lang="fa" dir="rtl"/);
    assert.match(html, /class="lang-switch"/);
    assert.match(html, /data-lang-switch="fa"/);
    assert.match(html, /data-lang-switch="en"/);
    assert.match(html, /fonts\.css\?f1=1/);
    assert.match(html, /i18n\.js\?i1=1/);
  }
});

test('product localization uses bilingual fields and falls back to legacy content', async () => {
  const session = await loadI18n({ appearance: { defaultLanguage: 'fa', persianFont: 'vazirmatn', englishFont: 'inter' } });
  const apiProduct = toPublicProduct({
    slug: 'orbit', title: 'Orbit Vessel', description: 'Legacy copy', specs: [{ label: 'Material', value: 'Resin' }],
    artworkKey: 'art-orbit', basePriceToman: 1200000, entryFeeToman: 25000, opensAt: null, closesAt: null, status: 'open',
    translations: { fa: { title: 'ظرف مداری', description: 'توضیح فارسی', specs: [{ label: 'جنس', value: 'رزین' }] } }
  });
  const localized = session.window.ZarbangI18n.localizeProduct(apiProduct);
  assert.equal(localized.name, 'ظرف مداری');
  assert.equal(localized.description, 'توضیح فارسی');
  assert.deepEqual(Object.assign({}, localized.specifications), { 'جنس': 'رزین' });
  const fallback = session.window.ZarbangI18n.localizeProduct({ id: 'legacy', name: 'Legacy', description: 'Straight copy' });
  assert.equal(fallback.name, 'Legacy');
  assert.equal(fallback.description, 'Straight copy');
  assert.equal(Object.prototype.hasOwnProperty.call(toPublicProduct({
    slug: 'legacy', title: 'Legacy', description: '', specs: [], artworkKey: 'art-orbit',
    basePriceToman: 100, entryFeeToman: 0, opensAt: null, closesAt: null, status: 'draft'
  }), 'translations'), false, 'legacy payload shape stays unchanged when no translation exists');
});

test('appearance validation accepts only the approved enums and public API returns exactly three keys', async () => {
  assert.deepEqual(validateAppearanceSettings({ defaultLanguage: 'en', persianFont: 'estedad', englishFont: 'manrope' }),
    { defaultLanguage: 'en', persianFont: 'estedad', englishFont: 'manrope' });
  for (const invalid of [
    { defaultLanguage: 'de', persianFont: 'vazirmatn', englishFont: 'inter' },
    { defaultLanguage: 'fa', persianFont: 'inter', englishFont: 'inter' },
    { defaultLanguage: 'fa', persianFont: 'vazirmatn', englishFont: 'estedad' },
    { defaultLanguage: 'fa', persianFont: 'vazirmatn', englishFont: 'inter', extra: true }
  ]) {
    assert.throws(() => validateAppearanceSettings(invalid), /invalid|unsupported/);
  }
  const rows = [
    { setting_key: 'public_default_language', setting_value: 'en' },
    { setting_key: 'public_font_fa', setting_value: 'estedad' },
    { setting_key: 'public_font_en', setting_value: 'manrope' }
  ];
  const env = {
    DB: {
      prepare(sql) {
        assert.match(sql, /FROM site_settings WHERE setting_key IN/);
        return { bind() { return this; }, async all() { return { results: rows }; } };
      }
    }
  };
  const response = await worker.fetch(new Request('https://zarbang.test/api/public/appearance'), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { defaultLanguage: 'en', persianFont: 'estedad', englishFont: 'manrope' });
});

test('admin appearance settings require auth, CSRF and Origin, validate, persist and audit', async () => {
  const sessionToken = 'mock-appearance-session';
  const csrfToken = 'mock-appearance-csrf';
  const now = Date.now();
  const session = {
    id: 'mock-appearance-session-id', token_hash: await sha256(sessionToken), csrf_hash: await sha256(csrfToken),
    created_at: now, last_seen_at: now, absolute_expires_at: now + 60_000, revoked_at: null
  };
  const rows = {
    public_default_language: { setting_value: 'fa', updated_at: 1 },
    public_font_fa: { setting_value: 'vazirmatn', updated_at: 1 },
    public_font_en: { setting_value: 'inter', updated_at: 1 }
  };
  let auditRows = 0;
  const env = {
    DB: {
      prepare(sql) {
        const statement = {
          sql,
          bindings: [],
          bind(...bindings) { this.bindings = bindings; return this; },
          async first() {
            if (sql.includes('FROM sessions WHERE token_hash')) return this.bindings[0] === session.token_hash ? session : null;
            throw new Error('Unexpected first(): ' + sql);
          },
          async all() {
            if (sql.includes('FROM site_settings WHERE setting_key IN')) {
              return { results: Object.entries(rows).map(([setting_key, row]) => ({ setting_key, ...row })) };
            }
            throw new Error('Unexpected all(): ' + sql);
          },
          async run() {
            if (sql.includes('INSERT INTO audit_log')) { auditRows += 1; return { meta: { changes: 1 } }; }
            throw new Error('Unexpected run(): ' + sql);
          }
        };
        return statement;
      },
      async batch(statements) {
        for (const statement of statements) {
          assert.match(statement.sql, /INSERT INTO site_settings\(setting_key, setting_value, updated_at\)/);
          const [key, value, updatedAt] = statement.bindings;
          rows[key] = { setting_value: value, updated_at: updatedAt };
        }
        return statements.map(() => ({ meta: { changes: 1 } }));
      }
    }
  };
  const headers = {
    Cookie: `__Host-zarbang_session=${sessionToken}; __Host-zarbang_csrf=${csrfToken}`,
    Origin: 'https://zarbang.test',
    'Content-Type': 'application/json',
    'X-CSRF-Token': csrfToken
  };
  const payload = { defaultLanguage: 'en', persianFont: 'estedad', englishFont: 'manrope' };
  const saved = await worker.fetch(new Request('https://zarbang.test/api/admin/settings/appearance', {
    method: 'PUT', headers, body: JSON.stringify(payload)
  }), env);
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { appearance: payload });
  assert.equal(rows.public_default_language.setting_value, 'en');
  assert.equal(rows.public_font_fa.setting_value, 'estedad');
  assert.equal(rows.public_font_en.setting_value, 'manrope');
  assert.equal(auditRows, 1);

  const readBack = await worker.fetch(new Request('https://zarbang.test/api/admin/settings/appearance', {
    headers: { Cookie: `__Host-zarbang_session=${sessionToken}` }
  }), env);
  assert.equal(readBack.status, 200);
  assert.deepEqual(await readBack.json(), { appearance: payload });

  for (const [label, requestHeaders] of [
    ['missing auth', { Origin: 'https://zarbang.test', 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }],
    ['wrong origin', { ...headers, Origin: 'https://attacker.test' }],
    ['missing csrf', { ...headers, 'X-CSRF-Token': 'wrong' }]
  ]) {
    const response = await worker.fetch(new Request('https://zarbang.test/api/admin/settings/appearance', {
      method: 'PUT', headers: requestHeaders, body: JSON.stringify({ defaultLanguage: 'fa', persianFont: 'vazirmatn', englishFont: 'inter' })
    }), env);
    assert.notEqual(response.status, 200, label + ' must not update appearance');
  }
  const invalid = await worker.fetch(new Request('https://zarbang.test/api/admin/settings/appearance', {
    method: 'PUT', headers, body: JSON.stringify({ defaultLanguage: 'fa', persianFont: 'bad-font', englishFont: 'inter' })
  }), env);
  assert.equal(invalid.status, 400);
  assert.equal(rows.public_default_language.setting_value, 'en', 'invalid input leaves stored settings untouched');
  assert.equal(auditRows, 1);
});

test('product translation validation is additive and partial updates stay optional', () => {
  const base = {
    title: 'Orbit Vessel', slug: 'orbit', description: 'Legacy copy', basePriceToman: 1200000, entryFeeToman: 25000,
    status: 'open', artworkKey: 'art-orbit'
  };
  const plain = validateProduct(base);
  assert.equal(plain.translations, null);
  const translated = validateProduct({ ...base, translations: { fa: { title: 'ظرف مداری', description: 'توضیح', specs: [{ label: 'جنس', value: 'رزین' }] } } });
  assert.deepEqual(translated.translations.fa, { title: 'ظرف مداری', description: 'توضیح', specs: [{ label: 'جنس', value: 'رزین' }] });
  assert.equal(translated.translations.en, undefined);
  assert.throws(() => validateProduct({ ...base, translations: { de: { title: 'x' } } }), /unsupported languages/);
});

test('local fonts ship same-origin with the approved faces, ranges, subsets, licenses and MIME type', async () => {
  const ruleSheet = fontsCss.replace(/^\s*\/\*[\s\S]*?\*\//gm, '');
  assert.equal(/https?:\/\//.test(ruleSheet), false, 'fonts.css must not load remote fonts');
  assert.match(ruleSheet, /Vazirmatn\[wght\]\.woff2[^}]*font-weight: 100 900/);
  assert.match(ruleSheet, /Estedad-FD\[wght\]\.woff2[^}]*font-weight: 100 900/);
  assert.match(ruleSheet, /InterVariable\.woff2[^}]*font-weight: 100 900/);
  assert.equal((ruleSheet.match(/font-display: swap/g) || []).length, 5);
  assert.equal((fontsCss.match(/Manrope-latin(?:-ext)?\.woff2/g) || []).length, 2);
  assert.equal((fontsCss.match(/unicode-range:/g) || []).length, 2);
  assert.match(fontsCss, /Manrope-latin-ext\.woff2[^}]*unicode-range: U\+0100-02BA/);
  assert.match(fontsCss, /Manrope-latin\.woff2[^}]*unicode-range: U\+0000-00FF/);
  for (const file of [
    'fonts/vazirmatn/Vazirmatn[wght].woff2', 'fonts/vazirmatn/OFL.txt',
    'fonts/estedad/Estedad-FD[wght].woff2', 'fonts/estedad/OFL.txt',
    'fonts/inter/InterVariable.woff2', 'fonts/inter/LICENSE.txt',
    'fonts/manrope/Manrope-latin.woff2', 'fonts/manrope/Manrope-latin-ext.woff2', 'fonts/manrope/OFL.txt',
    'fonts.css', 'i18n.js'
  ]) {
    assert.equal(PAGES_FILES.includes(file), true, file + ' must be published');
  }
  const preview = await readFile(new URL('../scripts/preview-pages.mjs', import.meta.url), 'utf8');
  assert.match(preview, /'\.woff2': 'font\/woff2'/);
  assert.match(await readFile(new URL('../public.css', import.meta.url), 'utf8'), /\.lang-switch \{/);
  assert.match(await readFile(new URL('../constellation.css', import.meta.url), 'utf8'), /\.standalone \.coming-soon__notes::before \{[^}]*inset-inline-start: 4px/);
});
