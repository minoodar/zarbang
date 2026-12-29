// Phase D, stage D1: the admin shell that hosts the studio.
//
// The studio is only worth trusting if the panel around it is honest, so this file pins the shell itself rather than the
// document model (test/studio.test.js covers that): every menu entry names a section the panel really has, the trail
// follows the selection, the dashboard ships "unread" instead of a plausible number, the builder's DOM code never
// reaches an HTML sink, resizing a preview cannot write, and publishing stays a confirmed second action.
//
// Static evidence about shipped files plus one in-memory build; no network, no deployed resource, no push.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { STUDIO_ARTWORK_KEYS } from '../worker/src/studio-schema.js';

const ADMIN_DIR = new URL('../worker/_public/admin/', import.meta.url);
// A Windows checkout with core.autocrlf hands these files CRLF endings. The assertions below quote the source with
// real line breaks, so the test reads the same text on every platform instead of only on the one it was written on.
const readSource = async (url) => (await readFile(url, 'utf8')).replace(/\r\n/g, '\n');
const adminHtml = await readSource(new URL('index.html', ADMIN_DIR));
const adminJs = await readSource(new URL('admin.js', ADMIN_DIR));
const adminCss = await readSource(new URL('admin.css', ADMIN_DIR));

function functionBody(name) {
  const match = new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}').exec(adminJs);
  assert.ok(match, 'admin.js must define ' + name);
  return match[0];
}

test('every studio menu entry names a section the panel actually has', () => {
  const tabs = [...adminHtml.matchAll(/class="nav-item[^"]*" type="button" role="tab" id="nav-([a-z-]+)"/g)].map((match) => match[1]);
  assert.ok(tabs.includes('studio') && tabs.includes('studio-pages'), 'the studio needs its two sections');
  assert.equal(tabs[0], 'dashboard', 'the overview stays first so the panel opens on real state, not on an editor');
  assert.ok(tabs.indexOf('studio') < tabs.indexOf('studio-pages'), 'the builder is listed before the page registry');
  assert.equal(new Set(tabs).size, tabs.length, 'a section name cannot be listed twice');
  for (const tab of tabs) {
    assert.ok(adminHtml.includes('id="panel-' + tab + '"'), 'tab ' + tab + ' must control a panel that exists');
  }
  const map = /var ADMIN_SECTIONS = \{([\s\S]*?)\n  \};/.exec(adminJs);
  assert.ok(map, 'the panel must declare one title per section');
  const declared = [...map[1].matchAll(/^\s*'([a-z-]+)':|^\s*([a-z-]+): \['/gm)].map((match) => match[1] || match[2]);
  assert.deepEqual(declared, tabs, 'ADMIN_SECTIONS must name exactly the tabs the sidebar offers');
  const groups = [...new Set([...map[1].matchAll(/: \['([^']+)', '/g)].map((match) => match[1]))].sort();
  const labels = [...adminHtml.matchAll(/<p class="nav-group" aria-hidden="true">([^<]+)<\/p>/g)].map((match) => match[1]);
  const rail = /<p class="nav-label">([^<]+)<\/p>/.exec(adminHtml);
  assert.ok(rail, 'the rail names the group the overview belongs to');
  for (const group of groups) {
    assert.ok(labels.includes(group) || rail[1] === group, 'the map group «' + group + '» must appear as a sidebar heading');
  }
  for (const label of labels) {
    assert.ok(groups.includes(label), 'the sidebar heading «' + label + '» must be a group the map declares');
  }
  assert.equal(new Set(labels).size, labels.length, 'a group heading appears once');
  // A tablist may own tabs and nothing else, so a group heading is decoration: aria-hidden, never focusable, and the
  // tab buttons stay direct children of the list.
  const list = /<nav class="nav-list" role="tablist"[^>]*>([\s\S]*?)<\/nav>/.exec(adminHtml);
  assert.ok(list, 'the sidebar rail must be one tablist');
  for (const match of list[1].matchAll(/<button([^>]*)>/g)) {
    assert.ok(/class="nav-item/.test(match[1]), 'every button inside the tablist must be a tab');
  }
  const skeleton = list[1]
    .replace(/<p class="nav-group"[^>]*>[^<]*<\/p>/g, '§')
    .replace(/<button[\s\S]*?<\/button>/g, '▣');
  assert.equal(skeleton.replace(/[§▣\s]/g, ''), '', 'nothing but tab buttons and hidden group headings may sit in the tablist');
  assert.ok(!/<p class="nav-group"(?![^>]*aria-hidden="true")/.test(list[1]), 'a group heading must be hidden from assistive technology');
  assert.ok(!/<p class="nav-group"[^>]*tabindex/.test(list[1]), 'and never reachable by keyboard');
});

test('a section the data model cannot serve is absent rather than decorative', () => {
  // The brief forbids a menu of dead buttons. Collections and categories are served now, but by the one panel the
  // single grouping table can honestly back (#panel-groups); two separate tabs would claim two models that do not
  // exist. #nav-customers left this list in Phase F4, when /api/admin/customers became a real read, and #nav-reports
  // in Phase F5, when GET /api/admin/audit gained its first consumer.
  for (const forbidden of ['nav-collections', 'nav-categories']) {
    assert.equal(adminHtml.includes('id="' + forbidden + '"'), false, forbidden + ' would be a dead menu entry');
  }
  assert.ok(/id="nav-groups"[^>]*aria-controls="panel-groups"/.test(adminHtml),
    'the grouping surface is one tab, not a pair of placeholders');
  assert.ok(/id="nav-customers"[^>]*aria-controls="panel-customers"/.test(adminHtml),
    'the customer tab is shipped because the admin read route behind it exists');
  assert.ok(/id="nav-reports"[^>]*aria-controls="panel-reports"/.test(adminHtml),
    'and the report tab because the audit read route has answered since the first security round');
  assert.ok(!/class="nav-item[^"]*"[^>]*disabled/.test(adminHtml), 'a disabled tab is still a promise the panel does not keep');
  // Every control the studio markup ships is bound by name in admin.js; an unbound one is a cosmetic button.
  const surface = /id="panel-studio-pages"[\s\S]*?<div class="toast"/.exec(adminHtml);
  assert.ok(surface, 'both studio panels must sit between the last shipped panel and the toast');
  const controls = [...surface[0].matchAll(/<(?:button|a)[^>]*class="[^"]*\bbutton\b[^"]*"[^>]*id="([a-z-]+)"/g)].map((match) => match[1]);
  assert.deepEqual(controls.sort(), [
    'studio-block-delete', 'studio-block-down', 'studio-block-duplicate', 'studio-block-up',
    'studio-close-meta', 'studio-create-cancel', 'studio-create-dismiss', 'studio-create-submit',
    'studio-device-desktop', 'studio-device-mobile', 'studio-device-tablet', 'studio-lang-en', 'studio-lang-fa',
    'studio-new-page', 'studio-open-builder', 'studio-preview-link', 'studio-publish-page', 'studio-refresh-pages',
    'studio-reload', 'studio-save', 'studio-save-meta'
  ].sort(), 'the studio ships exactly these controls, no more and no fewer');
  assert.ok(controls.length >= 20, 'the studio markup must expose its real controls, found ' + controls.length);
  for (const id of controls) {
    // The device and language buttons are bound through one 'studio-device-' + name loop each, so a literal id is not
    // required there.
    const wired = adminJs.includes("'" + id + "'")
      || (/^studio-device-/.test(id) && adminJs.includes("'studio-device-' + name"))
      || (/^studio-lang-/.test(id) && adminJs.includes("'studio-lang-' + name"));
    assert.ok(wired, 'the control #' + id + ' must be reachable by name in admin.js');
  }
  // The list column that compares a draft with the live version must carry the server's answer in four named states.
  assert.ok(adminHtml.includes('<th scope="col">نسبت به نسخهٔ زنده</th>'), 'the column promises a comparison, not an unsaved flag');
  assert.ok(/page\.hasUnpublishedChanges === true/.test(adminJs) && /page\.hasUnpublishedChanges === false/.test(adminJs),
    'the row reads the comparison the server made instead of inventing one');
  for (const text of ['منتشر نشده', 'ویرایش پس از انتشار', 'همان نسخهٔ زنده', 'خوانده نشد']) {
    assert.ok(adminJs.includes(text), 'the column must name the state ' + text);
  }
});

test('the section trail follows the selection and is built from text nodes', () => {
  assert.match(adminHtml, /<nav class="breadcrumb" aria-label="[^"]+"><ol id="breadcrumb-path">/);
  const body = functionBody('updateAdminSection');
  assert.ok(body.includes("getElementById('breadcrumb-path')"), 'the trail is written into the element the markup declares');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(body), 'the trail is built from nodes, never from parsed markup');
  assert.ok(body.includes("'aria-current', 'step'"), 'the last crumb is the one announced as current');
  assert.ok(/activateTab[\s\S]{0,6000}?updateAdminSection\(selectedName\)/.test(adminJs), 'choosing a tab moves the trail');
});

test('the dashboard ships unread and only paints a value a response carried', () => {
  const panel = /<section class="page-panel" id="panel-dashboard"[\s\S]*?\n        <section class="page-panel"/.exec(adminHtml);
  assert.ok(panel, 'the dashboard panel must be readable as one block');
  const slots = [...panel[0].matchAll(/<(?:strong|small|p)(?: class="[a-z-]+")? id="([a-z-]+)"[^>]*>([^<]*)</g)];
  const watched = slots.filter((match) => /^(stat-|dashboard-|gate-)/.test(match[1]));
  assert.ok(watched.length >= 10, 'the dashboard must expose the read slots the loader fills, found ' + watched.length);
  const unread = /^—$|نیست|خوانده نشد/;
  for (const match of watched) {
    // A number that arrived with the file would be a statistic nobody read. Either nothing is claimed (—) or the text
    // itself says it is unavailable.
    assert.match(match[2].trim(), unread, 'the slot ' + match[1] + ' must ship as unread, found «' + match[2] + '»');
    assert.ok(!/\d/.test(match[2]), 'the slot ' + match[1] + ' cannot ship a digit nobody read');
  }
  assert.ok(/function isCount\(value\) \{[\s\S]*?Number\.isSafeInteger\(value\) && value >= 0;/.test(adminJs),
    'a count is displayed only when the server really sent a count');
  const prologue = /function loadAdminDashboard\(\) \{[\s\S]*?var requests = \[/.exec(adminJs);
  assert.ok(prologue, 'the dashboard must reset before it reads');
  assert.ok((prologue[0].match(/showUnavailable\(/g) || []).length >= 6, 'every value starts cleared, not left over from a previous read');
  const gates = functionBody('renderAdminGates');
  assert.ok(gates.includes('خوانده نشد'), 'a source that failed to answer is reported as unread, not as off');
  assert.ok(gates.includes("getElementById('env-badge-text')"), 'the header badge states the mode the server reported');
  assert.ok(gates.includes("'gate-chip'"), 'each gate is one chip drawn from a server value');
  assert.ok(/OPS_LABELS\[row\.name\] \|\| row\.name/.test(gates), 'an unlabelled switch is named by its key rather than dropped');
  const pendingSlot = /if \(studioValues\.ordersPending\) \{[\s\S]*?studioValues\.ordersPending\.textContent = ([^\n]*)/.exec(adminJs);
  assert.ok(pendingSlot, 'the dashboard must fill the pending-order slot');
  assert.match(pendingSlot[1], /isCount\(ordersResult\.value\)/,
    'an empty queue is a real zero drawn as ۰, not the same dash an unreachable server draws');
});

test('the studio module touches the DOM through text and calls nothing outside its own API', () => {
  const start = adminJs.indexOf('  // ---- Studio (Phase D)');
  const end = adminJs.indexOf('  function renderAdminSettings(settings, gateways) {');
  assert.ok(start > 0 && end > start, 'the studio module must be one contiguous block of the admin panel');
  const slice = adminJs.slice(start, end);
  assert.ok(slice.length > 12000, 'the studio module must be present, not a stub');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML|document\.write/.test(slice),
    'a page document reaches the panel only as data; nothing stored is ever parsed as markup');
  assert.ok(!/\beval\(|new Function\(/.test(slice), 'stored text is never evaluated');
  assert.equal((slice.match(/setAttribute\('style'/g) || []).length, 0, 'no inline style, so the strict CSP keeps holding');
  assert.ok(!/\.style\.[a-zA-Z]/.test(slice), 'and no script-written style either');
  const endpoints = [...new Set(slice.match(/api\('\/api[^']*'/g) || [])].map((call) => /'(\/api[^']*)'/.exec(call)[1]);
  // The builder reads the catalog through the endpoint the products panel already uses rather than growing a second
  // works API: the picker and the catalog cannot disagree about which slugs exist. Everything else stays unreachable.
  assert.deepEqual(endpoints.sort(), ['/api/admin/products', '/api/admin/studio/pages', '/api/admin/studio/pages/', '/api/admin/studio/schema'],
    'the builder speaks to the studio API, the catalog, and nothing else');
  assert.ok(!/\/api\/admin\/(customers|payments|tokens|orders)/.test(slice), 'the builder cannot reach an order, token or customer route');
  assert.ok(!/basePriceToman|entryFeeToman|opensAt|closesAt/.test(slice),
    'the picker keeps only the fields a page can name; price and auction data never enter the builder state');
});

test('every class the studio paints with has a rule that actually reaches it', () => {
  const start = adminJs.indexOf('  // ---- Studio (Phase D)');
  const slice = adminJs.slice(start, adminJs.indexOf('  function renderAdminSettings(settings, gateways) {'));
  const classes = new Set();
  for (const match of slice.matchAll(/(?:classList\.toggle\('|classList\.add\('|className = '|className \+= ')[a-z0-9- ]+'/g)) {
    const quoted = /'([^']+)'/.exec(match[0]);
    if (quoted) quoted[1].split(' ').filter(Boolean).forEach((name) => classes.add(name));
  }
  const surface = /id="panel-studio-pages"[\s\S]*?<div class="toast"/.exec(adminHtml)[0];
  const dashboard = /id="panel-dashboard"[\s\S]*?\n        <section class="page-panel"/.exec(adminHtml)[0];
  for (const region of [surface, dashboard]) {
    for (const match of region.matchAll(/class="([^"]+)"/g)) {
      match[1].split(' ').filter(Boolean).forEach((name) => classes.add(name));
    }
  }
  classes.delete('is-'); // a prefix left behind by 'preview-frame is-' + device, whose real names are checked below
  for (const device of ['is-desktop', 'is-tablet', 'is-mobile']) classes.add(device);
  const scopes = ['#panel-studio', '#panel-studio-pages', '#panel-dashboard', '#panel-header'];
  const reachable = new Set();
  for (const rule of adminCss.split('}')) {
    const brace = rule.indexOf('{');
    if (brace < 0) continue;
    for (const selector of rule.slice(0, brace).split(',')) {
      // A rule scoped to another panel styles nothing here, which is exactly the mistake a bare class-name check hides.
      const owner = /#panel-[a-z-]+/.exec(selector);
      if (owner && !scopes.includes(owner[0])) continue;
      for (const match of selector.matchAll(/\.([a-zA-Z][a-zA-Z0-9_-]*)/g)) reachable.add(match[1]);
    }
  }
  const missing = [...classes].filter((name) => !reachable.has(name)).sort();
  assert.deepEqual(missing, [], 'the studio cannot ship unstyled: ' + missing.join(', '));
  assert.ok(classes.size >= 28, 'the coverage set must stay wide, found ' + classes.size);
});

test('the inspector gives the owner controls, not keywords, and a preview keystroke stays a declared field', async () => {
  const start = adminJs.indexOf('  // ---- Studio (Phase D)');
  const slice = adminJs.slice(start, adminJs.indexOf('  function renderAdminSettings(settings, gateways) {'));

  // A choice is picked by name. A select of raw values would show `compact` in a Persian panel, and a class the panel
  // sets itself would drift the moment the owner changes the value by keyboard.
  assert.equal(slice.includes("createElement('select')"), false, 'the inspector ships no bare keyword list');
  const choices = functionBody('appendStudioChoices');
  assert.match(choices, /input\.type = 'radio'/, 'a choice is a radio group');
  assert.match(choices, /input\.checked = current === value/, 'the checked state is the document value');
  assert.match(choices, /dataset\.studioKind = 'choice'/, 'and it reports itself as a choice to the single change handler');
  assert.match(choices, /face\.className = 'choice-face'/, 'the visible card is a sibling of the input, so CSS draws "selected"');
  assert.match(choices, /studioChoiceLabel\(field, value\)/, 'the label comes from the contract, not from the panel');
  assert.match(choices, /'plate-swatch is-' \+ value/, 'the plate field shows the image it names');
  assert.equal(/is-on|isSelected/.test(choices), false, 'a panel-set selected class would go stale on a keyboard change');

  // Works are chosen from the catalog. The read is the products endpoint the catalog panel already uses, and only the
  // fields a page may name are kept.
  const works = functionBody('loadStudioWorks');
  assert.match(works, /api\('\/api\/admin\/products'\)/, 'the picker reads the existing catalog API instead of a second one');
  const shape = /return \{([\s\S]*?)\n\s*\};/.exec(works);
  assert.ok(shape, 'the works read must build its projection as one literal');
  assert.deepEqual([...shape[1].matchAll(/^\s*(\w+):/gm)].map((match) => match[1]).sort(),
    ['artworkKey', 'en', 'fa', 'hidden', 'slug', 'status'], 'the builder holds only what a block can store');
  const list = functionBody('appendStudioWorks');
  const option = functionBody('studioWorkOption');
  assert.match(option, /input\.type = 'checkbox'/, 'a work is ticked, not typed');
  assert.match(option, /badge\.className = 'work-order'/, 'the position in the document is visible, not just an order in the data');
  assert.match(list, /studioState\.works === null/, 'a catalog that has not answered is said so, not shown as empty');
  assert.match(list, /is-unknown/, 'a slug the catalog no longer answers stays visible as unknown');
  assert.match(list, /appendStudioWorkText/, 'and a page can still name a work the owner intends to create');
  const toggle = functionBody('toggleStudioWork');
  assert.match(toggle, /studioWorkLimit\(block\.type, fieldName\)/, 'the block ceiling is enforced where the owner can see it refused');
  assert.match(toggle, /\.focus\(\)/, 'a toggle hands focus back, so the keyboard order is not lost');

  // A keystroke typed in the frame is accepted only as a property the contract declares, and only as text — in the
  // language the frame is showing, because a panel that assumed Persian would file English prose under the wrong side.
  const edit = functionBody('applyStudioPreviewEdit');
  assert.match(edit, /field\.kind === 'text'/, 'only a declared text field can be edited in place');
  assert.match(edit, /data\.text\.slice\(0, editable\.max/, 'clamped to the ceiling the server will enforce');
  assert.match(edit, /var side = data\.lang === 'en' \? 'en' : 'fa';/, 'the frame’s language decides the side, with a safe default');
  assert.match(edit, /applyStudioField\(block\.id, editable\.name, 'text', data\.text\.slice\(0, editable\.max \|\| 160\), 'preview', side\)/,
    'it goes through the same path as the inspector');
  assert.equal(/innerHTML|insertAdjacentHTML/.test(edit), false, 'and it arrives as data, never as markup');

  // Block copy is a pair, so the inspector shows both sides at once. Tabs would hide the empty one, and an owner who
  // cannot see that English is blank has no way to know the page is unfinished.
  const langs = functionBody('appendStudioLanguages');
  assert.match(langs, /var STUDIO_TEXT_LANGS|STUDIO_TEXT_LANGS\.forEach/, 'one control per served language');
  assert.match(langs, /input\.dataset\.studioLang = entry\[0\]/, 'each control reports which side it edits');
  assert.match(langs, /input\.dir = entry\[2\]/, 'the English box is ltr and the Persian one rtl, whatever the panel direction');
  assert.match(langs, /input\.maxLength = field\.max \|\| 160/, 'each side gets the ceiling the server enforces on it');
  assert.match(langs, /studioTextPair\(block\.props\[field\.name\]\)/, 'a legacy string is read as Persian, never as nothing');
  assert.match(langs, /انگلیسی خالی است/, 'and an untranslated side is named, not silently fallen back');
  const pair = functionBody('applyStudioField');
  assert.match(pair, /pair\[side\] = String\(raw\);\n\s*block\.props\[fieldName\] = pair;/,
    'typing into one side carries the other over untouched');
  assert.equal(pair.includes("kind === 'text' || kind === 'link' || kind === 'choice'"), false,
    'a text keystroke must not travel the bare-string path a link or a choice uses');
  const quick = functionBody('renderStudioCanvas');
  assert.match(quick, /input\.dataset\.studioLang = 'fa'/, 'the card quick box is the Persian side, and says so');
  assert.match(quick, /primary\.label \+ ' \(فارسی\)'/, 'labelled, so an empty box cannot be read as lost text');
  assert.match(functionBody('addStudioBlock'), /props\[field\.name\] = \{ fa: '', en: '' \}/,
    'a new block starts as an empty pair, the same shape a saved one has');

  // Every plate the contract allows has a swatch, and the swatch is the plate: a chooser whose colours drift from the
  // shipped block stylesheet would sell the owner an image the page does not render.
  const blockCss = await readFile(new URL('../worker/_public/studio/studio-blocks.css', import.meta.url), 'utf8');
  const gradientOf = (source, selector) => {
    const rule = new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^}]*background:\\s*(radial-gradient\\([^;}]*\\))').exec(source);
    return rule ? rule[1].replace(/\s+/g, '') : null;
  };
  for (const key of STUDIO_ARTWORK_KEYS) {
    const swatch = gradientOf(adminCss, '#panel-studio .plate-swatch.is-' + key);
    assert.ok(swatch, 'the inspector must draw ' + key);
    // art-orbit is the base plate in the shipped layer, exactly as it is the base swatch here.
    const painted = key === 'art-orbit' ? gradientOf(blockCss, '.zb-plate') : gradientOf(blockCss, '.zb-plate--' + key);
    assert.equal(swatch, painted, 'the swatch for ' + key + ' must be the gradient the page actually renders');
  }
  // The palette group is a name from the server, with the key as the visible fallback rather than a silent blank.
  assert.match(slice, /\(studioState\.groups && studioState\.groups\[block\.group\]\) \|\| block\.group/, 'a group label is Persian or honest');
});

test('the preview is shown in either served language and the page says how much of it is written in both', () => {
  // The frame takes its language from its own address, which is what makes the preview the site’s page rather than a
  // panel-side imitation of one. So exactly one builder may produce that address, and it must always carry the language.
  const url = functionBody('studioPreviewUrl');
  assert.match(url, /slot=draft&lang=/, 'the frame reads its language from its own query string');
  assert.match(url, /lang === 'en' \? 'en' : 'fa'/, 'anything unexpected becomes the site default, never a value the frame cannot serve');
  assert.equal((adminJs.match(/'\/studio\/preview\/' \+ encodeURIComponent\(/g) || []).length, 1,
    'one builder owns the page-preview address, so the framed link and the tab-out link cannot disagree');
  assert.match(functionBody('fillStudioMetaForm'), /studioPreviewUrl\(page\.id, studioState\.lang\)/,
    'the link that opens the same document in a tab carries the language too');

  const mount = functionBody('mountStudioPreview');
  assert.match(mount, /studioState\.pageId \+ '\|' \+ studioState\.lang/,
    'a language change remounts the frame; returning to the tab does not');
  assert.match(mount, /frame\.src = studioPreviewUrl\(studioState\.pageId, studioState\.lang\)/, 'and it is mounted through that builder');

  // Switching is a display state: it writes nothing, and it announces itself the way the device switch does.
  const toggle = functionBody('setStudioPreviewLang');
  assert.ok(!/api\(|fetch\(|XMLHttpRequest/.test(toggle), 'choosing a language is not a write');
  assert.ok(!/saveStudioDraft|publishStudioPage/.test(toggle), 'and it must not chain into either');
  assert.match(toggle, /button\.setAttribute\('aria-pressed', String\(active\)\)/, 'the chosen language is announced');
  assert.match(toggle, /paintStudioLanguage\(\)/, 'the tally is repainted, since it is a statement about this frame');
  assert.match(toggle, /link\.href = studioPreviewUrl\(studioState\.pageId, value\)/, 'the tab-out link follows the same language');

  // The group has to say it belongs to the preview: a Persian panel offering an English button reads as a panel
  // language switch unless its own label says otherwise.
  assert.ok(adminHtml.includes('id="studio-lang-fa" aria-pressed="true"') && adminHtml.includes('id="studio-lang-en" aria-pressed="false"'),
    'the panel opens on the site default language, with the other one offered');
  assert.ok(/role="group" aria-label="[^"]*پیش‌نمایش[^"]*"[\s\S]{0,400}id="studio-lang-fa"/.test(adminHtml),
    'the language group names the preview, not the panel');
  assert.ok(adminHtml.includes('id="studio-lang-summary"'), 'the tally has the element the panel writes into');
  assert.ok(/id="studio-lang-summary"[^>]*role="status"[^>]*aria-live="polite"/.test(adminHtml), 'and it is announced as a status, not as a heading');
  assert.ok(adminCss.includes('#panel-studio .studio-lang-summary{'), 'the tally is styled, not left to the default paragraph');
  assert.ok(adminCss.includes('#panel-studio .studio-lang-summary.is-incomplete{'), 'an unfinished page is drawn differently from a finished one');
  assert.ok(adminCss.includes('#panel-studio .preview-switches{'), 'the two switch groups share one wrapped row');
});

test('the bilingual tally counts the copy fields the inspector can edit, and nothing else', () => {
  const fields = [
    { name: 'title', kind: 'text', max: 160 },
    { name: 'body', kind: 'text', max: 600 },
    { name: 'href', kind: 'link' },
    { name: 'density', kind: 'choice' },
    { name: 'works', kind: 'artworkRefs' }
  ];
  const context = vm.createContext({ Array, Object, String });
  vm.runInContext('function studioFields(){ return FIELDS; }\n' +
    functionBody('studioTextPair') + '\n' + functionBody('studioLanguageTally'), context);
  context.FIELDS = fields;
  const tally = (doc) => {
    const read = vm.runInContext('studioLanguageTally(' + JSON.stringify(doc) + ')', context);
    return { fields: read.fields, both: read.both, single: read.single, empty: read.empty };
  };

  assert.deepEqual(tally({ blocks: [
    { type: 'hero', props: { title: { fa: 'درخشش', en: 'Shine' }, body: { fa: 'متن', en: '' }, href: '/gallery/', density: 'wide', works: [] } }
  ] }), { fields: 2, both: 1, single: 1, empty: 0 }, 'only text fields are copy, and a half-written one is counted as half-written');
  assert.deepEqual(tally({ blocks: [
    { type: 'hero', props: { title: 'عنوان قدیمی', body: { fa: '', en: '' }, href: '/x/', density: 'wide', works: [] } }
  ] }), { fields: 2, both: 0, single: 1, empty: 1 }, 'a document stored before block copy carried two languages still reads whole');
  assert.deepEqual(tally({ blocks: [{ type: 'banner', props: { href: '/x/' } }] }), { fields: 2, both: 0, single: 0, empty: 2 },
    'a block with no copy written is an unfinished page, not a corrupt one');
  assert.deepEqual(tally(null), { fields: 0, both: 0, single: 0, empty: 0 }, 'no document is no claim');

  // The sentence is written where the owner is already looking, on every edit, from the same hook that arms the save button.
  const paint = functionBody('paintStudioLanguage');
  assert.ok(!/innerHTML|insertAdjacentHTML|\.style\./.test(paint), 'the tally is text, never markup or an inline style');
  assert.match(paint, /getElementById\('studio-lang-summary'\)/, 'it writes into the element the markup declares');
  assert.match(paint, /classList\.toggle\('is-incomplete'/, 'and it marks the state the stylesheet draws');
  assert.match(functionBody('markStudioChanged'), /paintStudioLanguage\(\)/,
    'every path that marks the document changed refreshes the tally, so it cannot lag behind a keystroke');
});

test('the catalog states what each language serves, in the order the page resolves it', () => {
  const context = vm.createContext({ Array, Object, String, Number, Intl });
  for (const name of ['faNumber', 'specPairs', 'specsToTextarea', 'specLine', 'translatedFieldCount', 'productLanguageLine', 'productCopyText']) {
    vm.runInContext(functionBody(name), context);
  }
  context.product = {
    title: 'Veiled Light',
    description: 'Reference description',
    specs: [{ label: 'Size', value: '80cm' }],
    translations: {
      fa: { title: 'نور پوشیده', description: '', specs: [] },
      en: { title: '', description: 'A description in English', specs: [{ label: 'Size', value: '80 cm' }] }
    }
  };
  context.bare = { title: 'Bare', description: '', specs: [] };

  const copy = (language, key) => vm.runInContext('productCopyText(product, "' + language + '", "' + key + '", "REF")', context);
  assert.equal(copy('fa', 'title'), 'نور پوشیده', 'a written side is shown as itself');
  assert.equal(copy('en', 'title'), 'برگشت به نام فارسی', 'an unwritten side names the language the page will actually use');
  assert.equal(copy('fa', 'description'), 'برگشت به توضیح انگلیسی', 'and it says so in the other direction too');
  assert.equal(copy('en', 'description'), 'A description in English', 'with no re-reading of the reference while a translation exists');
  assert.equal(copy('en', 'specs'), 'Size: 80 cm', 'specs are one line here and one per line in the editor');
  assert.equal(copy('fa', 'specs'), 'برگشت به مشخصات انگلیسی');
  assert.equal(vm.runInContext('productCopyText(bare, "en", "title", "REF")', context), 'REF',
    'a work with no translation at all is reported as the reference it serves, not as empty');
  assert.equal(vm.runInContext("specsToTextarea([{label:'a',value:'b'},{label:'c',value:'d'}])", context), 'a: b\nc: d',
    'the editor still takes one specification per line');

  assert.equal(vm.runInContext('productLanguageLine(product)', context), 'فارسی ۱ از ۳ متن · انگلیسی ۲ از ۳ متن',
    'the row counts the three copy fields per language, in Persian digits like every other catalog number');
  assert.equal(vm.runInContext('productLanguageLine(bare)', context), 'فارسی ۰ از ۳ متن · انگلیسی ۰ از ۳ متن',
    'and an untouched record is a zero, which is a real reading and not the dash an unreachable server draws');
  assert.ok(!/api\(|fetch\(/.test(functionBody('productLanguageLine')) && !/api\(|fetch\(/.test(functionBody('productCopyText')),
    'both come from the list payload the panel already holds, so a large catalog costs no request');

  const rows = functionBody('renderAdminProducts');
  assert.match(rows, /className = 'product-lang-usage'/, 'the row carries the language line inside the name cell');
  assert.match(rows, /langs\.textContent = productLanguageLine\(product\);/, 'as text, from the cached record');
  assert.ok(adminCss.includes('#panel-products .product-lang-usage{'), 'and it is styled, not left to the default small');
  const detail = functionBody('productDetailRows');
  for (const label of ['نام فارسی', 'نام انگلیسی', 'توضیح فارسی', 'توضیح انگلیسی', 'مشخصات فارسی', 'مشخصات انگلیسی']) {
    assert.ok(detail.includes("'" + label + "'"), 'the detail panel must state the ' + label + ' the page serves');
  }
});

test('the page registry names the missing title side instead of calling the page untitled', () => {
  const context = vm.createContext({ String, Object });
  vm.runInContext(functionBody('studioTitleLine'), context);
  const line = (title) => vm.runInContext('studioTitleLine(' + JSON.stringify({ title: title }) + ')', context);
  assert.equal(line({ fa: 'نور پوشیده', en: 'Veiled Light' }), 'Veiled Light', 'a complete pair still shows the English name under the Persian one');
  assert.equal(line({ fa: 'نور پوشیده', en: '' }), 'بدون تیتر انگلیسی', 'a page that only lacks English is not reported as having no title');
  assert.equal(line({ fa: '', en: 'Veiled Light' }), 'Veiled Light — بدون تیتر فارسی', 'and the other direction names its own gap');
  assert.equal(line({}), 'بی‌تیتر', 'only a page with neither side is genuinely untitled');
  assert.equal(line(undefined), 'بی‌تیتر', 'a row whose pair was never read says the same thing instead of throwing');
  assert.match(functionBody('renderStudioPageRows'), /nameSmall\.textContent = studioTitleLine\(page\)/, 'the registry draws it as text');
});

test('resizing the preview never writes, and publishing stays a confirmed second action', () => {
  const device = functionBody('setStudioDevice');
  assert.ok(!/api\(|fetch\(|XMLHttpRequest/.test(device), 'choosing a viewport is a display state, not a write');
  assert.ok(!/saveStudioDraft|publishStudioPage/.test(device), 'and it must not chain into either');
  assert.ok(/aria-pressed/.test(device), 'the chosen size is announced to assistive technology');
  const save = functionBody('saveStudioDraft');
  assert.ok(/method: 'PUT'/.test(save), 'a draft is saved with PUT');
  assert.ok(/rev: studioState\.page\.rev/.test(save), 'with the revision it was opened at, so a stale editor cannot overwrite blindly');
  assert.ok(!/method: 'POST'/.test(save), 'saving a draft is not publishing');
  const publish = functionBody('publishStudioPage');
  assert.ok(/window\.confirm\(/.test(publish), 'publishing asks first');
  assert.ok(/confirm: true/.test(publish), 'and the server gate requires that confirmation in the body');
  assert.ok(/studioState\.saved !== JSON\.stringify\(studioState\.doc\)/.test(publish),
    'an unsaved document is refused rather than published in a form the owner has not seen');
  const remove = functionBody('deleteStudioPage');
  assert.ok(/window\.confirm\(/.test(remove), 'a delete is confirmed too');
});

test('the builder keeps typed work across a failed request and says so', () => {
  const save = functionBody('saveStudioDraft');
  assert.ok(/studioState\.busy = true/.test(save) && /studioState\.busy = false/.test(save), 'a write locks the editor while it is in flight');
  const failure = save.split('}, function (error)')[1];
  assert.ok(failure && !/studioState\.doc = /.test(failure), 'a refused write never replaces the working copy the owner typed into');
  const refusal = functionBody('studioSaveRefusal');
  assert.ok(/studioSaveRefusal\(error\.message\)/.test(save),
    'a refused write is explained through the one translation table');
  assert.ok(/revision|changed since/i.test(refusal), 'a revision refusal is recognised as a conflict');
  assert.ok(refusal.includes('نگه داشته شده'), 'and the message says the typed text was kept');
  assert.ok(!/innerHTML/.test(refusal) && !/</.test(refusal), 'the refusal is a sentence, not markup');
  const reload = functionBody('openStudioPage');
  assert.ok(/if \(studioState\.busy\) return Promise\.resolve\(\)/.test(reload), 'a second open while one is in flight is dropped, not queued');
});

test('a refusal about page size is shown as Persian about the page, not as the server sentence', () => {
  // Both ceilings answer in English — the schema says a document is too large and, before the transport cap was derived
  // from it, the body limit said «Request body is too large». That second sentence names a request an owner has no word
  // for, so either size refusal is answered with the same instruction: this page is too long, here is how to shorten it.
  const refusal = functionBody('studioSaveRefusal');
  assert.match(refusal, /too large/i, 'both size refusals are recognised');
  assert.ok(/بزرگ‌تر است[\s\S]{0,120}دو صفحه/.test(refusal), 'the sentence names the page and offers the way out');
  assert.ok(!/</.test(refusal), 'the translated refusal is a sentence, never markup');
  const save = functionBody('saveStudioDraft');
  assert.match(save, /setStudioStatus\(translated \|\| \(error\.message \|\| 'ذخیره انجام نشد\.'\), true\);/,
    'a refusal the table cannot explain still reaches the owner as the server said it');
  assert.match(save, /showAdminToast\(translated \? 'ذخیره انجام نشد؛ متن شما نگه داشته شده است\.'/,
    'and the toast stays short while the status line carries the instruction');
});

// The one defect a source-slice test cannot see: admin.js is a deferred script, so its body runs while readyState is
// already "interactive" and the tab boot fires *during* evaluation. With the boot in the middle of the file, a bind*
// that reads module state declared later threw at startup — the studio device switch reads studioState — and the panel
// loaded with no tab wired at all. A fake document that answers null for ids it does not model hides this completely,
// because setStudioDevice returned before touching the missing state. So this harness answers an element for every id,
// exactly like a real loaded page, and requires the whole boot to survive.
test('a device mode lays the frame out at that device width and reports the real one', () => {
  const report = functionBody('reportStudioWidth');
  assert.ok(/contentWindow/.test(report) && /innerWidth/.test(report), 'the width is read back from the frame, not assumed from the button');
  assert.ok(/textContent/.test(report) && !/innerHTML/.test(report) && !/\.style\./.test(report), 'it is reported as text and never written as an inline style');
  const device = functionBody('setStudioDevice');
  assert.ok(/reportStudioWidth\(\)/.test(device), 'changing the device refreshes the caption');
  const widths = { desktop: '1180px', tablet: '768px', mobile: '390px' };
  // Both panels frame the same document and share this component, and the widths ship as one grouped selector. A rule
  // scoped to #panel-studio alone was the real D4 defect: the artwork preview stayed at the UA default 300×150 box
  // while every fake-DOM test stayed green, because only a browser measures a frame.
  Object.keys(widths).forEach((name) => {
    const group = '#panel-studio .preview-frame.is-' + name + ' iframe,#panel-products .preview-frame.is-' + name + ' iframe{width:' + widths[name] + '}';
    assert.ok(adminCss.includes(group), name + ' must give both frames their own layout width, or the mode previews a different device than it names');
  });
  assert.ok(/#panel-studio \.preview-frame,#panel-products \.preview-frame\{[^}]*overflow-x:auto/.test(adminCss),
    'a frame wider than its column scrolls inside the shell instead of pushing the page sideways, in both panels');
  // The framed document is a Persian RTL page, so an ltr shell opened a 1180px desktop canvas on the tail of every
  // line whenever the panel column was narrower than the canvas. Only a browser sees this; a fake DOM never does.
  assert.ok(/#panel-studio \.preview-frame,#panel-products \.preview-frame\{[^}]*direction:rtl/.test(adminCss),
    'the shell starts at the reading edge of the document it frames, so a clipped canvas never hides the heading');
  assert.ok(/#panel-studio \.preview-width\{/.test(adminCss), 'the caption class has a rule that reaches it');
  assert.ok(adminCss.includes('#panel-products .preview-width{'), 'and the artwork caption has one too');
  assert.ok(adminHtml.includes('id="studio-preview-width"'), 'and the element it writes into ships in the panel');
});

test('the shipped panel survives its own boot, which is the only way the studio ever gets wired', async () => {
  const elements = new Map();
  function makeElement(id) {
    const element = {
      id, value: '', textContent: '', hidden: false, disabled: false, readOnly: false, checked: false, selectedIndex: -1,
      options: [], dataset: {}, attributes: {}, style: {}, children: [], handlers: {}, tabIndex: 0,
      classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
      addEventListener(type, handler) { this.handlers[type] = handler; },
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; },
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; },
      focus() {}, blur() {}, click() {}, closest() { return null }, querySelector() { return null; },
      querySelectorAll() { return []; }, appendChild(child) { this.children.push(child); return child; },
      removeChild(child) { return child; }, replaceChildren() {}, remove() {}, insertBefore(child) { return child; },
      scrollIntoView() {}
    };
    return element;
  }
  const tabs = [...adminHtml.matchAll(/id="nav-([a-z-]+)"[^>]*aria-controls="(panel-[a-z-]+)"/g)].map((match) => {
    const element = makeElement('nav-' + match[1]);
    element.attributes['data-tab'] = match[1];
    element.attributes['aria-controls'] = match[2];
    element.attributes['aria-selected'] = match[1] === 'dashboard' ? 'true' : 'false';
    return element;
  });
  assert.ok(tabs.length >= 2, 'the harness must see the real tabs, not an empty sidebar');
  const documentStub = {
    readyState: 'interactive',
    documentElement: makeElement('html'),
    body: makeElement('body'),
    lang: 'fa',
    dir: 'rtl',
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement(id));
      return elements.get(id);
    },
    querySelector() { return null; },
    querySelectorAll(selector) { return selector.indexOf('data-tab') !== -1 ? tabs : []; },
    createElement(tag) { return makeElement(tag); },
    createTextNode(text) { return { nodeValue: String(text), textContent: String(text) }; },
    addEventListener() {}
  };
  const respond = async () => ({ status: 200, ok: true, json: async () => ({}) });
  const windowStub = { fetch: respond, setTimeout, clearTimeout, location: { replace() {}, href: 'http://zarbang.test/admin/', origin: 'http://zarbang.test' }, console, addEventListener() {} };
  assert.doesNotThrow(() => vm.runInNewContext(adminJs, {
    window: windowStub, document: documentStub, fetch: respond, Promise, Intl, Date, Number, String, Object, Array,
    Boolean, Error, RegExp, JSON, Math, Map, Set, URL, URLSearchParams, setTimeout, clearTimeout, console, isFinite,
    isNaN, encodeURIComponent, decodeURIComponent, parseInt, parseFloat
  }, { timeout: 5000 }), 'a boot exception leaves the owner with a panel that opens on nothing');

  for (const id of ['studio-device-mobile', 'studio-lang-en', 'studio-save', 'studio-new-page', 'studio-page-select']) {
    const element = elements.get(id);
    assert.ok(element && Object.keys(element.handlers).length > 0, id + ' must be wired by the boot, not by a later render');
  }
  const dispatch = /window\.zarbangAdminPaymentModule = zarbangAdminPaymentModule;([\s\S]*)$/.exec(adminJs);
  assert.ok(dispatch && /initializeAdminTabs\(\);/.test(dispatch[1]), 'the tab boot runs after every declaration in the file');
  assert.ok(dispatch[1].indexOf('initializeAdminTabs();') < dispatch[1].lastIndexOf('})();'), 'and it stays inside the panel scope');
  const studioState = adminJs.indexOf('var studioState = {');
  assert.ok(studioState !== -1 && adminJs.indexOf('function initializeAdminTabs') < studioState,
    'the studio state is declared after the boot function, which is why the dispatch cannot sit above it');

  // Let the chains the boot started finish inside the test, so a late crash is this test's failure and not a rejection.
  for (let turn = 0; turn < 4; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
});

// ---------------------------------------------------------------- D3: page management

test('a page is created through a form that keeps what the owner typed, not through a prompt', () => {
  assert.ok(!/window\.prompt/.test(adminJs), 'window.prompt cannot show a validation message or keep a typed value');
  assert.match(adminHtml, /<section class="surface settings-card studio-create-card" id="studio-create-card" aria-labelledby="studio-create-title" hidden>/);
  assert.match(adminHtml, /<form id="studio-create-form">/);
  assert.match(adminHtml, /<button class="button button-primary" type="submit" id="studio-create-submit">/);
  assert.match(adminHtml, /<p class="form-error" id="studio-create-error" role="alert" hidden><\/p>/);
  for (const id of ['studio-new-slug', 'studio-new-kind', 'studio-new-title-fa', 'studio-new-title-en']) {
    assert.ok(adminHtml.includes('id="' + id + '"'), 'the create form needs the field ' + id);
  }
  assert.match(adminHtml, /<label>نامک \(latین، کوچک\)<input id="studio-new-slug"[^>]*aria-describedby="studio-create-hint" required>/);

  const create = functionBody('createStudioPage');
  assert.match(create, /if \(studioState\.createBusy\) return;/, 'a second submit while the first is in flight does nothing');
  for (const id of ['studio-new-slug', 'studio-new-kind', 'studio-new-title-fa', 'studio-new-title-en']) {
    assert.ok(create.includes("'" + id + "'"), 'the create path reads ' + id);
  }
  assert.match(create, /status: 'draft'/, 'a new page starts as a draft; the form has no way to publish');
  assert.match(create, /studioCreateError\(problem\)[\s\S]*if \(slugNode\) slugNode\.focus\(\);[\s\S]*return;/,
    'a rejected slug is reported at the field instead of spending a request');
  assert.match(create, /\[slugNode, titleFaNode, titleEnNode\]\.forEach\(function \(node\) \{ if \(node\) node\.value = ''; \}\);/,
    'the fields are cleared only after the server accepted them');
  const failure = /}, function \(error\) \{([\s\S]*?)\}\);/.exec(create);
  assert.ok(failure, 'the create path has a failure branch');
  assert.ok(!/node\.value = ''/.test(failure[1]), 'a failed request must not erase what the owner typed');
  assert.match(create, /studioCreateBusy\(true\)[\s\S]*studioCreateBusy\(false\)/, 'the form is busy only while the request is open');
  assert.ok(!/innerHTML|insertAdjacentHTML/.test(create), 'the create path builds no markup');
});

test('the create form states the server rule instead of inventing a softer one', () => {
  const schema = functionBody('loadStudioSchema');
  assert.ok(schema.includes('studioState.reservedSlugs = Array.isArray(data.reservedSlugs)'),
    'the reserved list is read from the schema endpoint, so the hint cannot drift from the validator');
  assert.ok(schema.includes('studioState.slugPattern = typeof data.slugPattern === '));
  const hints = functionBody('fillStudioCreateHints');
  assert.match(hints, /studioState\.slugPattern/, 'the pattern is shown');
  assert.match(hints, /studioState\.reservedSlugs/, 'and the reserved names are shown');
  assert.ok(!/innerHTML/.test(hints), 'the hint is text');
  const validate = functionBody('validateStudioCreate');
  assert.match(validate, /new RegExp\('\^' \+ studioState\.slugPattern \+ '\$'\)/, 'the client check uses the server pattern');
  assert.ok(validate.includes('studioState.reservedSlugs'), 'the client check uses the server reserved list');
  assert.ok(validate.includes('studioState.pages'), 'a slug already in the list is refused before a request is spent');
  const binding = functionBody('bindStudioPanel');
  assert.match(binding, /getElementById\('studio-new-page'\)[\s\S]{0,120}setStudioCreateOpen\(true\)/,
    'the header button opens the form rather than running a prompt');
  assert.match(binding, /var createForm = document\.getElementById\('studio-create-form'\);\s*if \(createForm\) createForm\.addEventListener\('submit', createStudioPage\);/,
    'the form submits through createStudioPage, so Enter in the field and the button are the same path');
  assert.match(binding, /\['studio-create-cancel', 'studio-create-dismiss'\]/, 'both ways out of the form are wired');
  const card = functionBody('setStudioCreateOpen');
  assert.ok(/slug\.focus\(\)/.test(card) && /back\.focus\(\)/.test(card), 'focus lands in the form and returns to the button');

  // An uninstalled studio has nothing to create against, so the entry point is switched off and the form stays closed.
  const pages = functionBody('loadAdminStudioPages');
  assert.match(pages, /studioState\.installed = !missing;/);
  assert.match(pages, /createButton\.disabled = Boolean\(missing\);/);
  assert.match(pages, /createCard && missing\) createCard\.hidden = true;/);
  for (const body of [functionBody('studioCreateBusy'), functionBody('studioFormBusy')]) {
    assert.match(body, /id === 'studio-new-page' && studioState\.installed === false/,
      'un-busying must not re-enable the button on a database without the studio tables');
    assert.match(body, /setAttribute\('aria-busy', 'true'\)/);
  }
  assert.match(adminCss, /#panel-studio-pages \.studio-create-hint\{[^}]*direction:ltr/, 'the pattern line stays latin-direction');
});

test('the version history names the live version and says what a restore does', () => {
  const revisions = functionBody('renderStudioRevisions');
  assert.match(revisions, /studioState\.page \? studioState\.page\.publishedRevision : null/,
    'the live marker comes from the page projection, not from the row order');
  assert.ok(revisions.includes("'نسخهٔ زنده'"), 'the row that visitors are served is labelled');
  assert.ok(revisions.includes("'بازخوانی در پیش‌نویس'") && revisions.includes("'بازگردانی به پیش‌نویس'"),
    'the button names the slot it writes, and distinguishes the live row from an old one');
  assert.match(revisions, /setAttribute\('aria-label', 'نسخهٔ ' \+ revision\.revision \+ ' را در پیش‌نویس بازگردانی می‌کند؛ نسخهٔ زنده تغییر نمی‌کند\.'\)/,
    'a screen reader hears the consequence, not just the verb');
  assert.ok(!/innerHTML|insertAdjacentHTML/.test(revisions), 'the table is built from nodes');
  assert.match(adminCss, /#panel-studio-pages \.revision-live\{/);

  // The table is a read of the server, so the two actions that change it have to re-read it.
  const refresh = functionBody('refreshStudioRevisions');
  assert.match(refresh, /\/revisions'\);/, 'the history is re-fetched from the revisions route');
  assert.match(refresh, /renderStudioRevisions\(\(data && data\.revisions\) \|\| \[\]\)/);
  for (const name of ['publishStudioPage', 'restoreStudioRevision', 'applyStudioPageStatus']) {
    assert.ok(functionBody(name).includes('refreshStudioRevisions('), name + ' must refresh the version table it changed');
  }
});

test('saving settings never carries a status, and a status change stays its own confirmed action', () => {
  const body = functionBody('studioMetaBody');
  assert.ok(!/status:/.test(body), 'the settings payload must not include a status the server would refuse');
  assert.match(body, /rev: rev/, 'optimistic concurrency is still sent with the settings');
  const save = functionBody('saveStudioMeta');
  assert.match(save, /body: studioMetaBody\(input, studioState\.page\.rev\)/, 'the PUT goes through the status-free builder');
  assert.ok(!/method: 'POST'/.test(save), 'saving settings is not publishing');
  assert.match(save, /if \(requested && requested !== data\.page\.status\) return askStudioStatusChange\(data\.page, requested\);/,
    'a different status is a second action, taken only after the settings were stored');
  assert.match(save, /if \(!studioState\.page \|\| studioState\.busy\) return;/, 'a second submit while one is in flight does nothing');

  const ask = functionBody('askStudioStatusChange');
  assert.match(ask, /window\.confirm/, 'the status change asks first');
  assert.match(ask, /select\.value = page\.status/, 'a declined change puts the form back to what the server holds');
  assert.ok(ask.includes('تنظیمات ذخیره شد و وضعیت تغییر نکرد'), 'and says plainly that only the settings were saved');
  const apply = functionBody('applyStudioPageStatus');
  assert.match(apply, /status: status, rev: studioState\.page\.rev, confirm: true/, 'the confirmed status route is the only writer');
  assert.ok(apply.includes('در سایت سرو نمی‌شود'),
    'the message states the serving consequence of the status it just stored');
  assert.ok(apply.includes('نسخهٔ منتشرشده در تاریخچه می‌ماند'),
    'and names what the action did not do, since the published copy survives a status change');
  assert.equal(adminJs.includes('function setStudioPageStatusChoice'), false, 'no unreferenced status path is left behind');

  // The select can show the truth without offering it: 'published' is present but not pickable, because publishing is
  // the separate confirmed action on the same card.
  assert.match(adminHtml, /<option value="published" disabled>منتشرشده<\/option>/);
  assert.match(functionBody('fillStudioMetaForm'), /\['studio-status-choice', page\.status\]/);
});

test('the block actions stay inside the inspector column instead of hiding under the preview', () => {
  // The inspector column is 200px wide and holds four buttons. In one row they overflowed their own box and the live
  // preview iframe painted over «حذف بلوک», so an owner could see the button and click the preview instead. The browser
  // probe hit-tests each button; this pins the rule that makes that measurement possible.
  assert.match(adminCss, /#panel-studio \.studio-inspector \.form-actions\{[^}]*flex-wrap:wrap/, 'the action row must wrap');
  assert.match(adminCss, /#panel-studio \.studio-inspector \.form-actions \.button\{[^}]*min-width:0/, 'buttons must shrink into the column');
  assert.match(adminCss, /#panel-studio \.studio-inspector \.form-actions \.button\{[^}]*flex:1 1 calc\(50% - 4px\)/);
});

test('opening another page rewrites the settings card instead of leaving the previous one in it', () => {
  const open = functionBody('openStudioPage');
  // studioState.page is what a save posts against, so a card still showing the last page's slug and titles would write
  // them onto the page now open. The card is filled from the same response that sets the editor.
  assert.match(open, /studioState\.page = data\.page;/);
  assert.match(open, /fillStudioMetaForm\(data\.page\);/);
  assert.match(open, /studioFormMessage\(''\);/, 'a stale error from the previous page must not survive the switch');
  assert.ok(open.indexOf('studioState.page = data.page;') < open.indexOf('renderStudioCanvas();'), 'the card is filled before the canvas is drawn');
});

test('a write keeps its own confirmation instead of letting the list refresh erase it', () => {
  const pages = functionBody('loadAdminStudioPages');
  assert.match(pages, /function loadAdminStudioPages\(options\) \{\s*var keepStatus = !!\(options && options\.keepStatus\);/);
  assert.match(pages, /if \(!keepStatus\) setStudioPagesStatus\(''\);/, 'a plain read still clears the line');
  assert.match(pages, /if \(!keepStatus\) setStudioPagesStatus\(results\[0\]\.error\.message/);
  for (const name of ['saveStudioDraft', 'createStudioPage', 'saveStudioMeta', 'publishStudioPage', 'restoreStudioRevision', 'deleteStudioPage']) {
    assert.match(functionBody(name), /loadAdminStudioPages\(\{ keepStatus: true \}\)/,
      name + ' must not have its own result message overwritten by the refresh it triggers');
  }
  assert.match(functionBody('bindStudioPanel'), /loadAdminStudioPages\(\);/, 'the toolbar refresh still reports its own read');
});

// ---- stage D4: the artwork management studio --------------------------------
//
// The brief asks for a professional artwork list. The honest version of that is a list of the fields the products table
// actually stores, drawn with the plate the public renderer actually paints. A photo column, an artist column or a
// category tree would each need a table this project does not have, so this section pins their absence as hard as it
// pins the parts that work.

test('the artwork list draws the plate the model stores and never invents an image column', () => {
  const keys = /var ARTWORK_PLATE_KEYS = \[([^\]]*)\];/.exec(adminJs);
  assert.ok(keys, 'the panel must declare the plate keys it can draw');
  const declared = keys[1].split(',').map((entry) => entry.trim().replace(/^'|'$/g, ''));
  assert.deepEqual(declared, [...STUDIO_ARTWORK_KEYS], 'the list cannot drift from the keys the server accepts and the renderer draws');

  const plate = functionBody('appendArtworkPlate');
  assert.match(plate, /createElement\('span'\)/, 'the plate is built from nodes, not markup');
  assert.ok(!/innerHTML|insertAdjacentHTML|\.style\./.test(plate), 'and it reaches no HTML or style sink');

  const options = [...adminHtml.matchAll(/<select id="p-artwork">([\s\S]*?)<\/select>/g)];
  assert.equal(options.length, 1, 'the form offers exactly one plate picker');
  const values = [...options[0][1].matchAll(/<option value="([a-z-]+)"/g)].map((match) => match[1]);
  assert.deepEqual(values, [...STUDIO_ARTWORK_KEYS], 'and only the stored plate keys');

  const products = /<section class="page-panel" id="panel-products"[\s\S]*?\n        <\/section>/.exec(adminHtml);
  assert.ok(products, 'the artwork panel ships in the admin document');
  for (const absent of ['p-artist', 'p-category', 'p-image', 'p-language', 'p-deposit', 'p-settlement']) {
    assert.ok(!products[0].includes('id="' + absent + '"'), absent + ' has no column in the product model, so the form may not offer it');
  }
});

test('the artwork toolbar narrows the cached list and the stylesheet carries its parts', () => {
  for (const id of ['product-search', 'product-auction-filter', 'product-visibility-filter', 'product-sort']) {
    assert.ok(adminHtml.includes('id="' + id + '"'), 'the list ships ' + id);
  }
  const visible = functionBody('visibleAdminProducts');
  assert.ok(!/api\(/.test(visible), 'filtering is computed over the fetched list, so it cannot cost a request');
  assert.match(functionBody('loadAdminProducts'), /adminSessionReady\.then\(function \(\)\s*\{\s*return api\('\/api\/admin\/products'\);/,
    'and exactly one read feeds it');

  const productHead = /id="panel-products"[\s\S]*?<thead>([\s\S]*?)<\/thead>/.exec(adminHtml)[1];
  const columns = [...productHead.matchAll(/<th/g)].length;
  assert.equal(columns, 5, 'the artwork table ships five columns');
  assert.ok(/آخرین ویرایش/.test(productHead), 'including the edit time the brief asks to show');
  assert.match(productHead, /<th scope="col"><span class="visually-hidden">عملیات<\/span><\/th>/,
    'and the action column is named for a screen reader without a spoken heading in the visual row');

  for (const rule of ['.art-plate', '.art-plate__ring', '.art-plate__dot', '.art-plate--art-fold', '.art-plate--art-still',
    '.product-slug', '.product-window', '.listed-status', '.field-group', '.field-note', '.detail-list', '.preview-width',
    '.device-switch', '.filters']) {
    assert.ok(adminCss.includes(rule), 'the sheet must style ' + rule + ' or the new markup ships unstyled');
  }
  assert.ok(!adminCss.includes('.product-thumb'), 'the retired thumbnail rule is removed rather than left as dead weight');
});

test('the artwork preview frames the shared artwork document and switches device or language as display state only', () => {
  const url = functionBody('artworkPreviewUrl');
  assert.match(url, /path \+ '\?lang=' \+ \(artworkPreviewLang === 'en' \? 'en' : 'fa'\)/,
    'one builder appends the language, and an unknown value can never reach the address');

  const open = functionBody('openArtworkPreview');
  assert.match(open, /artworkPreviewPath = '\/studio\/preview\/artwork\/' \+ encodeURIComponent\(slug\) \+ '\/';/,
    'the preview is the same document route a visitor gets, built from the stored slug');
  assert.match(open, /frame\.src = artworkPreviewUrl\(artworkPreviewPath\);/, 'and the frame is pointed at it through that builder');
  assert.match(open, /if \(!slug\) \{/, 'a work with no slug is refused instead of framed blank');
  assert.ok(!/innerHTML|\.style\./.test(open), 'and no markup or style sink is used');

  const device = functionBody('setArtworkDevice');
  assert.match(device, /shell\.className = 'preview-frame is-' \+ device;/, 'the device switch only changes a class');
  assert.match(device, /setAttribute\('aria-pressed', String\(active\)\)/, 'and keeps the pressed state truthful');
  assert.ok(!/\.style\.|width =/.test(device), 'so no script-set width can disagree with the sheet');
  assert.ok(!/saveStudioDraft|pushStudioPreview/.test(device), 'resizing cannot save or push anything');

  const language = functionBody('setArtworkPreviewLang');
  assert.match(language, /var value = lang === 'en' \? 'en' : 'fa';/, 'the language switch is display state, narrowed the same way');
  assert.match(language, /if \(artworkPreviewLang === value\) return;/, 'and pressing the shown language does nothing at all');
  assert.match(language, /if \(frame && artworkPreviewPath\) frame\.src = artworkPreviewUrl\(artworkPreviewPath\);/,
    'it only reloads the document already framed');
  assert.ok(!/api\(|fetch\(|method:/.test(language), 'so a language change performs no request');
  assert.ok(!/saveStudioDraft|pushStudioPreview/.test(language), 'and cannot save or publish anything');

  const caption = functionBody('reportArtworkPreviewLine');
  assert.match(caption, /if \(!artworkPreviewPath\) \{ node\.textContent = ''; return; \}/, 'a closed preview reports no line');
  assert.match(caption, /artworkPreviewLang === 'en' \? 'انگلیسی' : 'فارسی'/, 'and an open one states which language it is drawing');
  assert.ok(!/innerHTML|\.style\./.test(caption), 'written as text, never as markup');

  const shell = /<div class="preview-frame[^"]*" id="artwork-preview-shell">([\s\S]*?)<\/div>/.exec(adminHtml);
  assert.ok(shell, 'the artwork preview ships its frame');
  assert.ok(!/style="/.test(shell[0]) && !/src="/.test(shell[0]), 'the frame has no inline style and no baked-in src');
  assert.match(shell[1], /referrerpolicy="no-referrer"/, 'and it sends no referrer out of the admin');

  // Same guard the studio slice applies to its own switches: a button in the markup that admin.js never names is decor.
  assert.ok(adminHtml.includes('id="artwork-lang-fa" aria-pressed="true"') && adminHtml.includes('id="artwork-lang-en" aria-pressed="false"'),
    'the artwork preview ships exactly one language switch, pressed on the language the panel defaults to');
  const switches = /id="artwork-preview"[\s\S]*?<div class="preview-switches">([\s\S]*?)<div class="preview-frame[^"]*" id="artwork-preview-shell">/.exec(adminHtml);
  assert.ok(switches, 'the two artwork switch groups sit in one wrapped row');
  assert.match(switches[1], /role="group" aria-label="[^"]*پیش‌نمایش[^"]*"/, 'each group is labelled as a preview switch');
  assert.ok((switches[1].match(/aria-pressed="true"/g) || []).length === 2, 'one language and one device are pressed at a time');
  assert.ok(adminJs.includes("'artwork-lang-' + name"), 'and both language buttons are bound through the one loop');
  assert.ok(adminCss.includes('#panel-products .preview-switches{'), 'the wrapped row is styled in the products panel too');

  const bindings = functionBody('initializeAdminProductForm');
  assert.match(bindings, /getElementById\('artwork-lang-' \+ name\)[\s\S]{0,120}setArtworkPreviewLang\(name\)/,
    'clicking a language button calls the switch, not the device handler');
});

test('the auction fields are the stored ones and the form says the rules live elsewhere', () => {
  const productPanel = /id="panel-products"[\s\S]*?<\/form>/.exec(adminHtml)[0];
  const legends = [...productPanel.matchAll(/<legend>([^<]*)<\/legend>/g)].map((match) => match[1]);
  assert.deepEqual(legends, ['هویت اثر', 'متن', 'مزایده و مبلغ‌ها', 'نمایش'], 'the editor is grouped, not a wall of inputs');
  assert.match(productPanel, /id="p-base"[\s\S]*id="p-fee"[\s\S]*id="p-opens"[\s\S]*id="p-closes"/,
    'price, entry fee and the auction window stay in one group reading straight from the product record');
  assert.match(productPanel, /field-note[^>]*>[^<]*قیمت[^<]*ودیعه[^<]*مزایده/, 'the group states that the money rules are not here');
  assert.match(adminHtml, /قواعد قیمت‌گذاری و ودیعه در لایهٔ مزایده می‌ماند/, 'and so does the page heading');
});

// Stage D5: the artworks page is previewed from the artwork studio, in the same frame a single work uses. Two preview
// components would be two things to keep honest, so this pins that the panel points one frame at the showcase document
// and that the showcase stylesheet is the three-column desktop layout the brief asked for.
test('the artworks page is previewed in the shared frame and promises nothing public', () => {
  assert.ok(adminHtml.includes('id="showcase-preview"'), 'the artwork tab offers the page preview where the works are listed');
  const showcase = functionBody('openShowcasePreview');
  assert.match(showcase, /artworkPreviewPath = '\/studio\/preview\/showcase\/';\s*\n\s*frame\.src = artworkPreviewUrl\(artworkPreviewPath\);/,
    'it points the existing frame at the protected showcase document through the same builder');
  assert.match(showcase, /setArtworkDevice\(artworkPreviewDevice\)/, 'and keeps the device the owner last chose');
  assert.equal(/api\(|fetch\(|method:/.test(showcase), false, 'opening a preview performs no write');
  assert.equal(showcase.includes('innerHTML'), false, 'the caption is written as text');
  assert.equal(/\.style\./.test(showcase), false, 'and never as an inline style');
  assert.match(showcase, /coming soon/, 'the note says plainly that the page is not public yet');
  const artwork = functionBody('openArtworkPreview');
  assert.ok(showcase !== artwork, 'a single work and the whole page are two distinct actions');
  assert.match(artwork, /artworkPreviewPath = '\/studio\/preview\/artwork\/'/, 'and the work preview still points at its own document');
});

test('the showcase page is styled as a catalogue, three columns wide on a desktop', async () => {
  const blockCss = await readFile(new URL('../worker/_public/studio/studio-blocks.css', import.meta.url), 'utf8');
  const preview = await readSource(new URL('../worker/_public/studio/preview.js', import.meta.url));
  assert.match(blockCss, /\.zb-showcase__grid\s*\{[^}]*grid-template-columns: repeat\(1, minmax\(0, 1fr\)\)/,
    'a phone gets one column and nothing to scroll sideways');
  assert.match(blockCss, /@media \(min-width: 40rem\) \{ \.zb-showcase__grid \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/,
    'a tablet gets two');
  assert.match(blockCss, /@media \(min-width: 64rem\) \{ \.zb-showcase__grid \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/,
    'and the desktop showcase is the three-column gallery the brief names');
  assert.match(blockCss, /\.zb-showcase__grid \.zb-work__plate \{ aspect-ratio: 4 \/ 5/, 'the plate keeps its portrait ratio in the grid');
  assert.match(blockCss, /\.zb-showcase \{[^}]*padding-block: var\(--zb-flow\)/, 'the page breathes at the same measure as the rest of the studio');
  assert.match(blockCss, /\.zb-showcase__grid \{[^}]*list-style: none/, 'a grid of works is a list without bullets');
  assert.ok(blockCss.includes('.zb-work__plate, .zb-work__card:hover .zb-work__plate { transition: none; transform: none; }'),
    'the reduced-motion rule still covers the tile the showcase reuses');

  // The showcase is matched before the generic page route, and it is the only new word in the path grammar; a page
  // slug called "showcase" is refused by the schema, so the two can never disagree about who answers.
  assert.match(preview, /if \(\/\^\\\/studio\\\/preview\\\/showcase\\\/\?\$\/\.test\(path\)\) return \{ mode: 'showcase' \};/,
    'the showcase route is recognised ahead of the authored-page pattern');
  const routeOrder = [preview.indexOf("mode: 'showcase'"), preview.indexOf("mode: 'artwork'"), preview.indexOf("mode: 'page'")];
  assert.deepEqual(routeOrder, [...routeOrder].sort(), 'showcase, then artwork, then a page — the specific paths before the general one');
  assert.match(preview, /window\.fetch\('\/api\/admin\/studio\/preview\/showcase'/, 'and it reads the catalogue through the admin API, never a public one');
  assert.match(preview, /ctx\.editing = false/, 'the page is presented, not edited: it holds no draft of its own');
  assert.match(preview, /window\.location\.assign\('\/studio\/preview\/artwork\/'/,
    'a card opens that work in the same protected preview, because the public artwork route is not served yet');
});

test('a work picked in an unsaved draft reaches the live preview by name, through the admin API only', async () => {
  const preview = await readSource(new URL('../worker/_public/studio/preview.js', import.meta.url));
  assert.match(preview, /\/preview\?slot=draft&want=' \+ encodeURIComponent\(slugs\.join\(','\)\)\s*\+\s*'&wantGroups=' \+ encodeURIComponent\(groups\.join\(','\)\)/,
    'the frame asks the server for a pick the stored document does not know yet, and for a shelf it has not read');
  assert.match(preview, /function fetchDraftWorks\(slugs, groups\) \{[\s\S]*?if \(!route \|\| route\.mode !== 'page'\) return Promise\.resolve\(\);/,
    'the probe runs only for an authored page, never for a showcase or an artwork document');
  assert.equal(/api\/public[\s\S]{0,200}want=/.test(preview), false, 'no public endpoint is ever asked to widen the projection');
  const showDraft = /function showDraft\(data\) \{[\s\S]*?\n  \}/.exec(preview);
  assert.ok(showDraft, 'the draft paint path must be readable as one block');
  assert.match(showDraft[0], /fetchDraftWorks\(missing, missingShelves\)\s*\n?\s*\.then\(function \(\) \{ paintDraft\(doc\); \}, function \(\) \{ paintDraft\(doc\); \}\);/,
    'a failed lookup still paints the draft, so a network error never blanks the builder');
  assert.match(showDraft[0], /!hasWork\(lastWorks, slug\) && !probedWorks\[slug\]/,
    'a work the catalogue refused is not asked for again on every keystroke');
  assert.match(showDraft[0], /!lastGroupWorks\[slug\] && !probedGroups\[slug\]/,
    'nor is a shelf the server answered nothing about');
  assert.match(showDraft[0], /if \(missing\.length \|\| missingShelves\.length\)/,
    'both halves travel in one request, so a connected group costs no second round trip');
  assert.match(preview, /lastWorks = ctx\.works;\n\s*probedWorks = \{\};\n\s*probedGroups = \{\};/,
    'reloading the frame forgets the refusals, so a work or a group that became public can appear');
  assert.equal(/innerHTML|insertAdjacentHTML/.test(preview), false, 'and the whole preview stays text-only markup');
});

test('a preview that finished loading behind the owner is handed the working copy again', () => {
  const bind = functionBody('bindStudioPanel');
  const ready = /if \(data\.type === 'zarbang-studio:ready'\) \{([\s\S]*?)\n      \}/.exec(bind);
  assert.ok(ready, 'the panel reacts to the frame announcing itself');
  assert.match(ready[1], /studioState\.previewReady = true/, 'the frame is marked ready before anything is posted');
  assert.match(ready[1], /studioState\.saved !== JSON\.stringify\(studioState\.doc\)\) pushStudioPreview\(\);/,
    'an unsaved working copy is re-posted, so the preview never lags behind the panel');
  assert.match(ready[1], /if \(studioState\.doc &&/, 'and a panel with no document open posts nothing at all');
});

test('a delete refused because the page is live is explained as the step the owner has to take', () => {
  // The store refuses with an English rule sentence («Unpublish the page before deleting it»). The rule is real and
  // deliberately stays — a delete must never be able to unserve a URL a visitor is reading — but the owner sees the
  // panel's language and the control that satisfies the rule, not a sentence about a word the admin never uses.
  const remove = functionBody('deleteStudioPage');
  assert.match(remove, /var translated = studioDeleteRefusal\(error\.message\);/,
    'a refused delete is explained through the delete table');
  assert.match(remove, /setStudioPagesStatus\(translated \|\| error\.message \|\| 'حذف انجام نشد\.', true\);/,
    'and a refusal the table cannot explain still reaches the owner as the server said it');
  const refusal = functionBody('studioDeleteRefusal');
  assert.match(refusal, /if \(\/unpublish\/i\.test\(text\)\)/, 'the live-page refusal is recognised');
  assert.ok(/منتشرشده است[\s\S]{0,160}آمادهٔ انتشار/.test(refusal), 'the sentence names the status control that lifts the rule');
  assert.match(refusal, /\/revision\|changed since\/i/, 'a stale revision is recognised as a conflict too');
  assert.ok(!/innerHTML/.test(refusal) && !/</.test(refusal), 'and both refusals are sentences, never markup');
  const statusChange = functionBody('applyStudioPageStatus');
  assert.match(statusChange, /\/status'/, 'taking a page off the site is the status route, not a delete');
  assert.match(statusChange, /confirm: true/, 'and it is a confirmed write');
});

// ---- Phase F1: the catalog cannot detach a work from the pages that name it --------------------------------------

test('the product panel reads the studio index once, with its own list and never from the builder', () => {
  assert.equal((adminJs.match(/api\('\/api\/admin\/studio\/references'\)/g) || []).length, 1,
    'one place asks for the reverse index, so a row and a refusal cannot read different copies of the fact');
  const loader = functionBody('loadAdminProducts');
  assert.match(loader, /return loadStudioReferences\(\);/,
    'the index arrives with the list, after it renders, so a slow or absent studio cannot hold up the table');
  const reader = functionBody('loadStudioReferences');
  assert.match(reader, /studioRefsCache = data && data\.available === true \? data : null;/,
    'only a read that reports itself available is kept');
  assert.match(reader, /}, function \(\) \{[\s\S]*studioRefsCache = null;/, 'a failed read is forgotten rather than cached as empty');
  const studioStart = adminJs.indexOf('  // ---- Studio (Phase D)');
  const slice = adminJs.slice(studioStart, adminJs.indexOf('  function renderAdminSettings(settings, gateways) {'));
  assert.ok(!slice.includes('/api/admin/studio/references'),
    'the builder keeps its own four endpoints; the index belongs to the catalog, which is where a slug is edited');
});

test('the page registry shows both kinds and marks the page that belongs to a work', () => {
  assert.match(functionBody('loadAdminStudioPages'), /var params = '\?kind=all';/,
    'an artwork page is listed, not only creatable');
  const rows = functionBody('renderStudioPageRows');
  assert.match(rows, /if \(page\.kind === 'artwork'\) \{/, 'a row states which kind it is');
  assert.match(rows, /className = 'studio-pill studio-kind'/, 'the mark reuses the pill the status already uses');
  assert.ok(adminCss.includes('#panel-studio-pages .studio-pill.studio-kind{'), 'and the pill has a rule that reaches it');
});

test('a work reports its studio use in the row and the detail panel, as text', () => {
  const rows = functionBody('renderAdminProducts');
  assert.match(rows, /className = 'product-studio-usage'/, 'the row carries a studio line inside the name cell');
  assert.match(rows, /usage\.textContent = studioUsageLine\(product\);/, 'from the cached index, never from a per-row fetch');
  assert.match(rows, /if \(usage\.textContent\) textWrap\.appendChild\(usage\);/, 'and only when there is something to say');
  const detail = functionBody('productDetailRows');
  assert.match(detail, /\['صفحه‌های استودیو', studioUsageLine\(product\) \|\| 'خوانده نشد'\]/,
    'the detail panel says unread rather than empty when the index was not read');
  assert.match(detail, /\['صفحهٔ اثر در استودیو'/, 'and names the work’s own page separately');
  assert.ok(adminCss.includes('#panel-products .product-studio-usage{'), 'the line is styled, not left to the default small');
  const usage = functionBody('studioUsageLine');
  assert.match(usage, /return 'بررسی استودیو کامل نشد';/, 'a scan that stopped short is admitted in the row itself');
  assert.ok(!/document\.|getElementById|innerHTML|setAttribute/.test(usage),
    'the line is a sentence built from the cached index; it reaches no DOM of its own');
  assert.ok(!/fetch\(|api\(/.test(usage), 'and producing it costs nothing');
});

test('both product writes explain the studio refusal in Persian before or after the server decides', () => {
  const removal = functionBody('deleteAdminProduct');
  assert.match(removal, /var refusal = studioRefusalMessage\(product, 'delete'\);/,
    'the delete checks the same index the server will guard with');
  assert.match(removal, /if \(refusal && studioRefsOf\(product\)\) \{/,
    'it only stops a delete the panel can actually prove would fail');
  assert.match(removal, /کتابخانهٔ تصویر/, 'and the confirmation says what happens to the image library, which is a cascade');
  assert.match(removal, /productRefusalText\(error, product, 'delete'\)/, 'a refusal from the server is still translated');
  const form = functionBody('initializeAdminProductForm');
  assert.match(form, /var editedProduct = id \? \(adminProductsCache \|\| \[\]\)\.filter/,
    'the rename refusal is read against the slug the pages still name, not the one being typed');
  assert.match(form, /productRefusalText\(error, editedProduct, 'rename'\)/, 'and the server refusal reaches the owner in Persian');
  const mirror = functionBody('productRefusalText');
  assert.match(mirror, /if \(!\/studio\/i\.test\(message\)\) return message;/,
    'only the studio guard is rewritten; every other server sentence passes through as the server said it');
  const refusal = functionBody('studioRefusalMessage');
  assert.ok(/پیش از/.test(refusal) || /حذف/.test(refusal), 'the delete sentence names the action it refuses');
  assert.ok(/اول شناسه را در همان صفحه‌ها عوض کنید/.test(refusal), 'and the rename sentence names the order that works');
  assert.equal(/innerHTML|</.test(refusal), false, 'a refusal is a sentence, never markup');
  assert.match(functionBody('forgetStudioReferences'), /studioRefsCache = null;/, 'a write drops the index so the next list re-reads it');
  assert.match(form, /forgetStudioReferences\(\);/, 'including from the save path');
});
