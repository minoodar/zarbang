// The studio block contract, declared once and consulted by three places: the API write validator, the block palette
// the admin panel builds from `GET /api/admin/studio/schema`, and — through a pinned-name test — the browser renderer
// in worker/_public/studio/studio-render.js. A block type or a field that is not declared here cannot be stored,
// cannot appear in the palette, and must not be reachable in the renderer.
//
// Deliberately absent: raw HTML, rich text, free-form CSS, arbitrary URLs with a scheme other than https, and any
// field whose value the renderer would have to interpolate into markup. Everything a page can hold is plain text or a
// reference to something the server already owns (an artwork key, a product slug, a work group slug, a shipped route),
// so a stored document can never carry an executable payload into a public page.
import { HttpError, stripInvisibleMarks } from './validation.js';

export const STUDIO_SCHEMA_VERSION = 1;
export const STUDIO_DOC_MAX_LENGTH = 60000;
// The document ceiling is counted in characters, but a request is refused on bytes. Persian text costs three UTF-8
// bytes per character and JSON escaping adds more, so a transport cap picked independently would reject a legal
// document with a generic body-size error before validateStudioDoc ever sees it. Derived, never guessed.
export const STUDIO_DOC_MAX_BYTES = STUDIO_DOC_MAX_LENGTH * 4 + 8 * 1024;
export const STUDIO_MAX_BLOCKS = 40;
export const STUDIO_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;
export const STUDIO_BLOCK_ID_PATTERN = /^b[a-z0-9-]{1,39}$/;
export const STUDIO_ARTWORK_KEYS = Object.freeze(['art-orbit', 'art-fold', 'art-still']);
export const STUDIO_STATUSES = Object.freeze(['draft', 'ready', 'published', 'disabled']);
export const STUDIO_KINDS = Object.freeze(['page', 'artwork']);
export const STUDIO_LANGUAGES = Object.freeze(['fa', 'en']);

// Internal destinations only. `/artwork/` and `/gallery/` are studio-owned surfaces, `/terms/` and `/login/` are the
// Worker's, and `/` is the shipped site. Nothing here can point at another origin, so an owner-authored link cannot
// turn a published page into a redirect to an unknown host.
export const STUDIO_INTERNAL_LINKS = Object.freeze(['/', '/gallery/', '/artwork/', '/terms/', '/login/', '/account/']);

// A page must never point at a protected surface, and writing the target as an absolute URL must not be a way around
// that: these path prefixes are refused on every link, ours or somebody else's.
export const STUDIO_PROTECTED_LINKS = Object.freeze(['/admin', '/api', '/studio', '/cdn-cgi', '/.well-known']);

// System names a page may not take as its slug. Every entry is a path the Worker or the Pages bundle already answers
// (`/login/`, `/admin/`, `/api/`, `/terms/`, `/account/`), a shipped file stem (`index`, `coming-soon`, `robots`,
// `sitemap`, `favicon`), a directory the site serves from (`assets`, `fonts`, `legal`, `docs`), or a namespace this
// studio claims for itself (`gallery`, `artwork`, `preview`, `p`, `page`, `pages`). A slug becomes the public URL of a
// published page, so refusing these here is what guarantees an owner-authored page can never be given a name that
// shadows or replaces a system surface — not on the Worker, and not in the static bundle.
//
// Enforced in the validator rather than as a SQLite CHECK: 0019 is already applied to the local store, an existing
// migration is never rewritten, and this list is a routing policy that belongs next to the other routing policy above.
export const STUDIO_RESERVED_SLUGS = Object.freeze([
  'admin', 'api', 'assets', 'artwork', 'coming-soon', 'docs', 'favicon', 'feed', 'fonts', 'gallery', 'index',
  'legal', 'login', 'logout', 'page', 'pages', 'p', 'preview', 'robots', 'showcase', 'sitemap', 'static', 'studio',
  'terms', 'test', 'tests', 'account'
]);

const ARTWORK_LIMIT = 12;

// The three plates are the only imagery a page can name, so they get Persian names in the builder rather than the
// internal keys. The wording translates the key (orbit / fold / still) and claims nothing about the artwork itself.
const PLATE_LABELS = Object.freeze(['مدار', 'تا', 'سکون']);

// Every text a visitor reads carries both languages the site serves. There is deliberately no per-field opt-out: a
// block property is either chrome the API switches on (a choice value, a link, a slug) or it is copy, and copy written
// in Persian only is a page that cannot be finished later without hunting for which fields were skipped.
function text(name, label, options = {}) {
  return Object.freeze({
    name,
    label,
    kind: 'text',
    max: options.max || 160,
    multiline: options.multiline === true,
    optional: options.optional !== false,
    languages: STUDIO_LANGUAGES
  });
}

// `valueLabels` is a parallel array, not a map: the order the owner sees is the order the stored value takes, and a
// missing label would make the Persian admin show a bare latin keyword. The values themselves stay english because they
// are what the renderer switches on and what a document stores.
function choice(name, label, values, defaultValue, labels) {
  return Object.freeze({
    name, label, kind: 'choice', values: Object.freeze(values), default: defaultValue,
    valueLabels: Object.freeze(labels && labels.length === values.length ? labels : values)
  });
}

function fieldList(name, label, kind, max) {
  return Object.freeze({ name, label, kind, max });
}

function block(type, label, fields, options = {}) {
  return Object.freeze({
    type,
    label,
    icon: options.icon || '▤',
    group: options.group || 'content',
    fields: Object.freeze(fields)
  });
}

export const STUDIO_BLOCKS = Object.freeze([
  block('hero', 'معرفی اصلی (Hero)', [
    text('eyebrow', 'سرتیتر کوچک', { max: 80 }),
    text('title', 'تیتر اصلی', { max: 160 }),
    text('body', 'متن معرفی', { max: 1200, multiline: true }),
    text('ctaLabel', 'برچسب دکمه', { max: 80 }),
    Object.freeze({ name: 'ctaHref', label: 'پیوند دکمه', kind: 'link' }),
    choice('artwork', 'نقش‌نمای پس‌زمینه', STUDIO_ARTWORK_KEYS, 'art-orbit', PLATE_LABELS),
    choice('spacing', 'فاصلهٔ بالایی', ['compact', 'normal', 'tall'], 'normal', ['کم', 'معمولی', 'زیاد'])
  ], { icon: '✦', group: 'structure' }),
  block('heading', 'عنوان و متن', [
    text('eyebrow', 'سرتیتر کوچک', { max: 80 }),
    text('title', 'تیتر', { max: 160 }),
    text('body', 'متن', { max: 2000, multiline: true }),
    choice('align', 'تراز', ['start', 'center'], 'start', ['ابتدای خط', 'وسط'])
  ], { icon: '▤', group: 'text' }),
  block('text', 'بخش معرفی و توضیحات', [
    text('body', 'متن', { max: 4000, multiline: true }),
    choice('width', 'عرض ستون', ['narrow', 'wide'], 'narrow', ['باریک', 'تمام‌عرض'])
  ], { icon: '¶', group: 'text' }),
  block('image', 'تصویر', [
    choice('artwork', 'اثر تصویری', STUDIO_ARTWORK_KEYS, 'art-orbit', PLATE_LABELS),
    text('caption', 'زیرنویس', { max: 200 }),
    choice('ratio', 'نسبت قاب', ['square', 'portrait', 'landscape'], 'landscape', ['مربع', 'عمودی', 'افقی'])
  ], { icon: '▣', group: 'media' }),
  block('gallery', 'گالری تصاویر', [
    text('title', 'تیتر گالری', { max: 160 }),
    fieldList('artworks', 'آثار انتخاب‌شده', 'artworkRefs', ARTWORK_LIMIT)
  ], { icon: '▦', group: 'media' }),
  block('collection', 'معرفی مجموعه آثار', [
    text('eyebrow', 'سرتیتر کوچک', { max: 80 }),
    text('title', 'تیتر بخش', { max: 160 }),
    text('body', 'توضیح مجموعه', { max: 1600, multiline: true }),
    Object.freeze({ name: 'group', label: 'گروه مرتبط', kind: 'groupRef' }),
    text('ctaLabel', 'برچسب پیوند', { max: 80 }),
    Object.freeze({ name: 'ctaHref', label: 'پیوند', kind: 'link' })
  ], { icon: '◈', group: 'structure' }),
  block('featured', 'منتخب آثار هنری', [
    text('title', 'تیتر بخش', { max: 160 }),
    fieldList('artworks', 'آثار منتخب', 'artworkRefs', ARTWORK_LIMIT),
    choice('columns', 'ستون‌های دسکتاپ', ['two', 'three'], 'three', ['دو ستون', 'سه ستون'])
  ], { icon: '◉', group: 'commerce' }),
  block('cta', 'فراخوان اقدام', [
    text('title', 'تیتر', { max: 160 }),
    text('body', 'متن', { max: 600, multiline: true }),
    text('label', 'برچسب دکمه', { max: 80 }),
    Object.freeze({ name: 'href', label: 'پیوند دکمه', kind: 'link' })
  ], { icon: '→', group: 'commerce' }),
  block('spacer', 'جداکننده و فضای خالی', [
    choice('size', 'اندازه', ['small', 'medium', 'large'], 'medium', ['کم', 'متوسط', 'زیاد']),
    choice('rule', 'خط جداکننده', ['none', 'hairline'], 'none', ['بدون خط', 'خط نازک'])
  ], { icon: '—', group: 'layout' }),
  block('footer', 'پاورقی', [
    text('note', 'یک‌خط پاورقی', { max: 240 }),
    text('linkOneLabel', 'برچسب پیوند ۱', { max: 60 }),
    Object.freeze({ name: 'linkOneHref', label: 'پیوند ۱', kind: 'link' }),
    text('linkTwoLabel', 'برچسب پیوند ۲', { max: 60 }),
    Object.freeze({ name: 'linkTwoHref', label: 'پیوند ۲', kind: 'link' })
  ], { icon: '▁', group: 'layout' })
]);

// The palette groups the builder sorts blocks into. Named here so the admin never shows a bare english category, and
// so a new group is a deliberate decision in the contract rather than a string that appears in one file only.
export const STUDIO_GROUPS = Object.freeze({
  structure: 'ساختار صفحه',
  text: 'متن',
  media: 'تصویر و گالری',
  commerce: 'آثار و فراخوان',
  layout: 'چیدمان',
  content: 'محتوا'
});

const BLOCK_BY_TYPE = new Map(STUDIO_BLOCKS.map((item) => [item.type, item]));

// The palette shape the panel renders. A block can only appear in the builder if the validator accepts it, so this is
// the single source of truth for both sides — the same rule content-schema.js applies to editable copy.
export function studioSchema() {
  return STUDIO_BLOCKS.map((item) => ({
    type: item.type,
    label: item.label,
    icon: item.icon,
    group: item.group,
    fields: item.fields.map((field) => ({
      name: field.name,
      label: field.label,
      kind: field.kind,
      max: field.max || null,
      multiline: field.multiline === true,
      optional: field.kind === 'text' ? field.optional !== false : true,
      languages: field.languages ? field.languages.slice() : null,
      values: field.values || null,
      valueLabels: field.valueLabels || null,
      default: field.default || null
    }))
  }));
}

function cleanText(field, raw, at) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') throw new HttpError(400, at + ' must be text');
  // Control characters are removed rather than rejected: a pasted document should not fail a save, and a stored
  // control character has no legitimate use in a page. Line breaks survive only where the field allows them. The
  // invisible and directional marks go too — a public reader would see text the Owner never wrote, reordered.
  const value = stripInvisibleMarks(raw).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  const trimmed = (field.multiline ? value : value.replace(/\s+/g, ' ')).trim();
  if (trimmed.length > field.max) throw new HttpError(400, at + ' is longer than ' + field.max + ' characters');
  return trimmed;
}

// Visitor-facing copy is stored as one object holding both served languages, `fa` first because that is the default
// language of the site and the order every other bilingual surface in this project uses. Each side goes through the
// identical rule, so an English summary cannot be longer, freer or less cleaned than a Persian one.
//
// A bare string is still accepted and read as Persian. Every document written before this rule has one, and a store
// migration cannot be applied to a page the Owner is mid-way through editing; normalising the old shape on the way in
// is what lets the new one be the only shape anything downstream has to handle.
function cleanBilingualText(field, raw, at) {
  if (raw === undefined || raw === null || typeof raw === 'string') {
    return { fa: cleanText(field, raw, at), en: '' };
  }
  if (Array.isArray(raw) || typeof raw !== 'object') throw new HttpError(400, at + ' must be text');
  const unknown = Object.keys(raw).filter((key) => !STUDIO_LANGUAGES.includes(key));
  if (unknown.length) throw new HttpError(400, at + ' names a language the studio does not serve: ' + unknown[0]);
  const out = {};
  for (const language of STUDIO_LANGUAGES) out[language] = cleanText(field, raw[language], at + '.' + language);
  return out;
}

function cleanChoice(field, raw, at) {  if (raw === undefined || raw === null || raw === '') return field.default;
  if (typeof raw !== 'string' || !field.values.includes(raw)) throw new HttpError(400, at + ' has an unknown value');
  return raw;
}

// A link is either a path on this site from the pinned allowlist, or an absolute https URL with no userinfo, no
// control characters and no whitespace. Everything else is refused before it is stored, so the renderer never has to
// decide whether a value is safe — it can only ever receive one of the two shapes.
export function cleanStudioLink(raw, at) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new HttpError(400, at + ' must be text');
  const value = raw.trim();
  if (value.length > 300) throw new HttpError(400, at + ' is too long');
  if (/[\s\u0000-\u001f]/.test(value)) throw new HttpError(400, at + ' contains an invalid character');
  if (value.startsWith('/')) {
    // The bare root matches only itself; every other entry matches as a prefix. Without that distinction the '/' entry
    // would legalise any root-relative path, including /admin/.
    const allowed = value === '/' || STUDIO_INTERNAL_LINKS.filter((prefix) => prefix !== '/')
      .some((prefix) => value === prefix || value.startsWith(prefix));
    if (!allowed || value.includes('..')) throw new HttpError(400, at + ' must point at a Zarbang route');
    if (value.startsWith('//')) throw new HttpError(400, at + ' must point at a Zarbang route');
    return value;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch (_) {
    throw new HttpError(400, at + ' must be a Zarbang path or an https link');
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
    throw new HttpError(400, at + ' must be a Zarbang path or an https link');
  }
  // A path allowlist has one obvious bypass: write the same target as an absolute URL. So the protected prefixes are
  // refused on every link, whatever its host. Blocking somebody else's /admin/ costs a Zarbang page nothing, and it
  // keeps the rule free of a second list of our own hostnames that would have to be kept in step with the DNS.
  // The comparison is made against the decoded path too, because a browser navigates `/%61dmin/` as `/admin/`.
  const paths = [parsed.pathname, tryDecode(parsed.pathname)].filter((item) => typeof item === 'string' && item);
  if (paths.some((path) => path.includes('..'))) throw new HttpError(400, at + ' must be a Zarbang path or an https link');
  if (STUDIO_PROTECTED_LINKS.some((prefix) => paths.some((path) => path === prefix || path.startsWith(prefix + '/')))) {
    throw new HttpError(400, at + ' points at a protected surface');
  }
  return parsed.toString();
}

function tryDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch (_) {
    return '';
  }
}

// Artwork references are slugs of real products, never ids: a published page that names a product which is hidden or
// still a draft loses that entry at render time rather than leaking it. An empty string means "show whatever the
// catalog lists", which is what the owner needs before any product exists.
function cleanArtworkRefs(raw, at, limit) {
  if (raw === undefined || raw === null || raw === '') return [];
  if (!Array.isArray(raw)) throw new HttpError(400, at + ' must be a list');
  if (raw.length > limit) throw new HttpError(400, at + ' names more than ' + limit + ' works');
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new HttpError(400, at + ' must be a list of slugs');
    const slug = item.trim();
    if (!STUDIO_SLUG_PATTERN.test(slug)) throw new HttpError(400, at + ' contains an invalid slug');
    if (!out.includes(slug)) out.push(slug);
  }
  return out;
}

// A group reference is one slug, and the same rule as an artwork reference: the document names the thing by its public
// name rather than by a row id, so a stored page stays readable and survives a database being copied. The cost of a
// name instead of a foreign key is that renaming the group can strand it, which is why studio-refs.js refuses a rename
// or a delete that any page still names. An empty value means the section is free-standing copy — what every
// collection block was before this field existed — so no document has to be rewritten to keep working.
function cleanGroupRef(raw, at) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new HttpError(400, at + ' must be text');
  const slug = raw.trim();
  if (!STUDIO_SLUG_PATTERN.test(slug)) throw new HttpError(400, at + ' must be a group slug');
  return slug;
}

function cleanBlockProps(definition, props, at) {
  if (props === undefined || props === null) return {};
  if (typeof props !== 'object' || Array.isArray(props)) throw new HttpError(400, at + ' must be an object');
  for (const key of Object.keys(props)) {
    if (!definition.fields.some((field) => field.name === key)) throw new HttpError(400, at + ' has an unknown field: ' + key);
  }
  const clean = {};
  for (const field of definition.fields) {
    const raw = props[field.name];
    const where = at + '.' + field.name;
    if (field.kind === 'text') clean[field.name] = cleanBilingualText(field, raw, where);
    else if (field.kind === 'choice') clean[field.name] = cleanChoice(field, raw, where);
    else if (field.kind === 'link') clean[field.name] = cleanStudioLink(raw, where);
    else if (field.kind === 'artworkRefs') clean[field.name] = cleanArtworkRefs(raw, where, field.max);
    else if (field.kind === 'groupRef') clean[field.name] = cleanGroupRef(raw, where);
  }
  return clean;
}

// Block ids are minted here so a normalised document always has one: the client may send its own (so a preview can map
// a node to a block across a save) but never has to.
let sequence = 0;
function nextBlockId() {
  sequence = (sequence + 1) % 100000;
  return 'b' + Date.now().toString(36) + '-' + sequence.toString(36);
}

// A document is normalised, not merely checked: unknown keys are refused, missing optional values become the shape the
// renderer expects, and a block without an id is given one. Storing a normalised document means what is served is
// byte-for-byte what was accepted, and a renderer never has to defend against a partial value.
export function validateStudioDoc(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Page document must be an object');
  const keys = Object.keys(input);
  if (keys.some((key) => key !== 'version' && key !== 'blocks')) {
    throw new HttpError(400, 'Page document contains unsupported fields');
  }
  if (input.version !== undefined && input.version !== STUDIO_SCHEMA_VERSION) throw new HttpError(400, 'Page document version is unknown');
  if (input.blocks === undefined) throw new HttpError(400, 'Page document must contain blocks');
  if (!Array.isArray(input.blocks)) throw new HttpError(400, 'Page blocks must be a list');
  if (input.blocks.length > STUDIO_MAX_BLOCKS) throw new HttpError(400, 'A page cannot hold more than ' + STUDIO_MAX_BLOCKS + ' blocks');
  const seen = new Set();
  const blocks = input.blocks.map((raw, index) => {
    const at = 'block[' + index + ']';
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, at + ' must be an object');
    if (Object.keys(raw).some((key) => key !== 'id' && key !== 'type' && key !== 'props')) throw new HttpError(400, at + ' contains unsupported fields');
    if (typeof raw.type !== 'string') throw new HttpError(400, at + ' must name a block type');
    const definition = BLOCK_BY_TYPE.get(raw.type);
    if (!definition) throw new HttpError(400, at + ' uses an unknown block type');
    let id = raw.id === undefined || raw.id === null ? nextBlockId() : String(raw.id);
    if (id === '') id = nextBlockId();
    if (!STUDIO_BLOCK_ID_PATTERN.test(id)) throw new HttpError(400, at + ' has an invalid block id');
    if (seen.has(id)) throw new HttpError(400, 'Block ids must be unique');
    seen.add(id);
    return { id, type: raw.type, props: cleanBlockProps(definition, raw.props, at) };
  });
  const doc = { version: STUDIO_SCHEMA_VERSION, blocks };
  const serialized = JSON.stringify(doc);
  if (serialized.length > STUDIO_DOC_MAX_LENGTH) throw new HttpError(400, 'Page document is too large');
  return doc;
}

// A document is served in the shape the panel and the renderer hold today, whatever it was written as. Text stored
// before this rule is a bare string meaning Persian; folding it into the language pair here — rather than in each
// consumer — is what keeps "block text is {fa, en}" true everywhere downstream without a migration over rows the
// Owner may be mid-way through editing. This normalises, it does not validate: a value of some other shape becomes
// empty text rather than throwing, because a page that was readable yesterday must still render today.
function normaliseStoredDoc(doc) {
  const blocks = [];
  for (const block of doc.blocks) {
    const definition = block && typeof block === 'object' && !Array.isArray(block) ? BLOCK_BY_TYPE.get(block.type) : null;
    const props = definition && block.props && typeof block.props === 'object' && !Array.isArray(block.props)
      ? block.props : null;
    if (!props) { blocks.push(block); continue; }
    let changed = false;
    const next = Object.assign({}, props);
    for (const field of definition.fields) {
      if (field.kind !== 'text') continue;
      const raw = props[field.name];
      const clean = typeof raw === 'string' ? { fa: raw, en: '' }
        : raw && typeof raw === 'object' && !Array.isArray(raw) && (typeof raw.fa === 'string' || typeof raw.en === 'string')
          ? { fa: String(raw.fa || ''), en: String(raw.en || '') }
          : { fa: '', en: '' };
      if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)
        || raw.fa !== clean.fa || raw.en !== clean.en) changed = true;
      next[field.name] = clean;
    }
    blocks.push(changed ? Object.assign({}, block, { props: next }) : block);
  }
  return { version: STUDIO_SCHEMA_VERSION, blocks };
}

export function parseStudioDoc(raw) {
  if (typeof raw !== 'string' || !raw) return { version: STUDIO_SCHEMA_VERSION, blocks: [] };
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.blocks) ? normaliseStoredDoc(parsed) : emptyStudioDoc();
  } catch (_) {
    return emptyStudioDoc();
  }
}

export function studioBlockCount(doc) {
  return doc && Array.isArray(doc.blocks) ? doc.blocks.length : 0;
}

export function validateStudioSlug(value) {
  const slug = typeof value === 'string' ? value.trim() : '';
  if (!STUDIO_SLUG_PATTERN.test(slug)) throw new HttpError(400, 'Page slug must be lowercase latin letters, digits and dashes');
  if (STUDIO_RESERVED_SLUGS.includes(slug)) throw new HttpError(400, 'Page slug is reserved by a system route');
  return slug;
}

export function validateStudioStatus(value) {
  if (!STUDIO_STATUSES.includes(value)) throw new HttpError(400, 'Page status is invalid');
  return value;
}

export function validateStudioKind(value) {
  const kind = value === undefined || value === null || value === '' ? 'page' : String(value);
  if (!STUDIO_KINDS.includes(kind)) throw new HttpError(400, 'Page kind is invalid');
  return kind;
}

function cleanOptionalText(value, label, max) {
  return cleanText({ max, multiline: false }, value, label);
}

// Page metadata is validated by the same rules in both create and update, and every language pair keeps the shipped
// convention: `fa` is the default language and `en` is always latin-direction text.
export function validateStudioPageInput(input, { partial = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Page settings must be an object');
  const allowed = ['slug', 'kind', 'status', 'titleFa', 'titleEn', 'summaryFa', 'summaryEn', 'seoTitleFa', 'seoTitleEn', 'metaFa', 'metaEn', 'doc', 'rev', 'confirm'];
  for (const key of Object.keys(input)) {
    if (!allowed.includes(key)) throw new HttpError(400, 'Page settings contain unsupported fields');
  }
  const out = {};
  if (input.slug !== undefined) out.slug = validateStudioSlug(input.slug);
  if (input.kind !== undefined) out.kind = validateStudioKind(input.kind);
  if (input.status !== undefined) out.status = validateStudioStatus(input.status);
  const meta = [
    ['titleFa', 'titleFa', 160], ['titleEn', 'titleEn', 160],
    ['summaryFa', 'summaryFa', 500], ['summaryEn', 'summaryEn', 500],
    ['seoTitleFa', 'seoTitleFa', 160], ['seoTitleEn', 'seoTitleEn', 160],
    ['metaFa', 'metaFa', 320], ['metaEn', 'metaEn', 320]
  ];
  for (const [key, label, max] of meta) {
    if (input[key] === undefined) continue;
    out[key] = cleanOptionalText(input[key], label, max);
  }
  if (input.doc !== undefined) out.doc = validateStudioDoc(input.doc);
  if (input.rev !== undefined) {
    if (!Number.isSafeInteger(input.rev) || input.rev < 1) throw new HttpError(400, 'Page revision must be a positive integer');
    out.rev = input.rev;
  }
  if (input.confirm !== undefined) {
    if (input.confirm !== true) throw new HttpError(400, 'This action must be confirmed');
    out.confirm = true;
  }
  if (partial) return out;
  if (!out.slug) throw new HttpError(400, 'Page slug is required');
  return out;
}

export function emptyStudioDoc() {
  return { version: STUDIO_SCHEMA_VERSION, blocks: [] };
}
