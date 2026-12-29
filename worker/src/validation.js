import { CONTENT_LANGUAGES, CONTENT_MAX_BLOB_LENGTH, contentField } from './content-schema.js';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export function requireString(value, label, min, max) {
  if (typeof value !== 'string') throw new HttpError(400, label + ' must be text');
  const clean = value.trim();
  if (clean.length < min || clean.length > max) throw new HttpError(400, label + ' has an invalid length');
  return clean;
}

export function validatePassword(value) {
  if (typeof value !== 'string' || value.length < 14 || value.length > 128) throw new HttpError(400, 'Password must be 14 to 128 characters');
  return value;
}

// Stage A of the approved customer data policy: consent is an explicit opt-in, never a default. Anything other
// than the boolean true is refused, so an omitted or pre-checked field cannot create an account.
export function validateTermsAcceptance(value) {
  if (value !== true) throw new HttpError(400, 'Acceptance of the Terms of Service is required');
  return true;
}

// A display name is the only optional identity field, and it is a handle rather than a legal name. Invisible and
// directional formatting characters are dropped rather than rejected, so a pasted name cannot reorder or spoof how
// the dashboard and the admin panel render it. Two format characters are deliberately kept: U+200C ZWNJ, without
// which ordinary Persian text renders wrongly, and U+200D ZWJ, used for cursive joining and emoji sequences.
// Length is counted in code points so astral characters are not halved.
export const CUSTOMER_DISPLAY_NAME_MAX = 50;
// The invisible-formatting class every single-line Owner or customer string is cleaned with. Kept in one place because
// a field that forgets one of these ranges accepts a string that reorders or spoofs what the panel renders, and a
// second copy of the list is how a field starts forgetting one. ZWNJ and ZWJ are deliberately absent so Persian text
// survives; newlines are present because a single-line field has no business carrying one.
const SINGLE_LINE_INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;

// The same invisible and directional marks with the control characters left out, for a field whose own whitespace
// meaning is part of its contract. Product copy and studio text keep their line breaks and tabs, and lose only the
// characters whose entire purpose is to change how other characters render.
const INVISIBLE_MARKS = /[\u00ad\u061c\u200b\u200e-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;

/** NFC-normalise and remove the formatting marks a string can carry from a paste, without touching visible text. */
export function stripInvisibleFormatting(value) {
  return String(value).normalize('NFC').replace(SINGLE_LINE_INVISIBLE, '');
}

/** NFC-normalise and remove only the invisible and directional marks, leaving whitespace exactly as it was. */
export function stripInvisibleMarks(value) {
  return String(value).normalize('NFC').replace(INVISIBLE_MARKS, '');
}

export function validateCustomerDisplayName(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string') throw new HttpError(400, 'Display name must be text');
  const clean = stripInvisibleFormatting(value).trim();
  if (clean === '') return null;
  if (Array.from(clean).length > CUSTOMER_DISPLAY_NAME_MAX) throw new HttpError(400, 'Display name is too long');
  return clean;
}

/** Clean a string without turning a non-string into one, so the field's own type error still surfaces. */
function stripIfText(value) {
  return typeof value === 'string' ? stripInvisibleMarks(value) : value;
}

export function validateSlug(value) {
  const slug = requireString(value, 'Slug', 2, 80);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new HttpError(400, 'Slug format is invalid');
  return slug;
}

function validateSpecs(value, label) {
  const specs = value == null ? [] : value;
  if (!Array.isArray(specs) || specs.length > 30) throw new HttpError(400, 'Specifications must be a short list');
  return specs.map((spec) => {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new HttpError(400, 'Specification is invalid');
    // Both halves of a specification are rendered side by side in the catalog and in the CSV export, so a mark that
    // reorders one of them spoofs the pairing the Owner believes they stored.
    const specLabel = stripIfText(spec.label);
    const specValue = stripIfText(spec.value);
    return {
      label: requireString(specLabel, 'Specification label', 1, 80),
      value: requireString(specValue, 'Specification value', 1, 240)
    };
  });
}

function validateProductTranslation(value, language) {
  if (typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Product translation must be an object');
  const allowed = ['title', 'description', 'specs'];
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new HttpError(400, 'Product translation contains unsupported fields');
  const title = value.title == null || value.title === '' ? '' : requireString(stripIfText(value.title), 'Translated title (' + language + ')', 0, 120);
  const description = value.description == null || value.description === '' ? '' : requireString(stripIfText(value.description), 'Translated description (' + language + ')', 0, 5000);
  return { title, description, specs: validateSpecs(value.specs, language) };
}

export function validateProduct(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Product must be an object');
  const title = requireString(stripIfText(input.title), 'Title', 1, 120);
  const slug = validateSlug(input.slug);
  const description = input.description == null ? '' : requireString(stripIfText(input.description), 'Description', 0, 5000);
  const basePriceToman = Number(input.basePriceToman);
  const entryFeeToman = Number(input.entryFeeToman);
  if (!Number.isSafeInteger(basePriceToman) || basePriceToman < 0 || !Number.isSafeInteger(entryFeeToman) || entryFeeToman < 0) throw new HttpError(400, 'Prices must be non-negative whole Toman amounts');
  const status = input.status || 'draft';
  if (!['draft', 'open', 'ended'].includes(status)) throw new HttpError(400, 'Product status is invalid');
  const hidden = input.hidden === true;
  const displayOrder = input.displayOrder == null ? 0 : Number(input.displayOrder);
  if (!Number.isSafeInteger(displayOrder) || displayOrder < 0 || displayOrder > 1000000) throw new HttpError(400, 'Display order is invalid');
  const allowedArtwork = ['art-orbit', 'art-fold', 'art-still'];
  const artworkKey = input.artworkKey == null ? 'art-orbit' : String(input.artworkKey);
  if (!allowedArtwork.includes(artworkKey)) throw new HttpError(400, 'Artwork key is not allowed');
  const cleanSpecs = validateSpecs(input.specs, 'specs');
  const translations = validateProductTranslations(input.translations);
  const opensAt = parseDate(input.opensAt, 'Opening time');
  const closesAt = parseDate(input.closesAt, 'Closing time');
  if (opensAt != null && closesAt != null && closesAt <= opensAt) throw new HttpError(400, 'Closing time must be after opening time');
  return { title, slug, description, specs: cleanSpecs, translations, artworkKey, basePriceToman, entryFeeToman, opensAt, closesAt, status, hidden, displayOrder };
}

// Optional bilingual product fields. The legacy title/description/specs stay untouched and are the fallback, so an
// omitted translation never deletes existing content; only a language explicitly supplied in the request is written.
function validateProductTranslations(value) {
  if (value == null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Product translations must be an object');
  if (Object.keys(value).some((key) => !['fa', 'en'].includes(key))) throw new HttpError(400, 'Product translations contain unsupported languages');
  const clean = {};
  for (const language of ['fa', 'en']) {
    if (Object.prototype.hasOwnProperty.call(value, language) && value[language] != null) {
      clean[language] = validateProductTranslation(value[language], language);
    }
  }
  return clean;
}

function parseDate(value, label) {
  if (value == null || value === '') return null;
  const time = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isSafeInteger(time) || time < 0) throw new HttpError(400, label + ' is invalid');
  return time;
}

export function validatePageKey(value) {
  if (!['rules', 'privacy', 'refunds', 'contact'].includes(value)) throw new HttpError(404, 'Page not found');
  return value;
}

export function validateMarkdown(value) {
  const text = requireString(value, 'Page content', 1, 20000);
  if (/<\/?[a-z][^>]*>/i.test(text)) throw new HttpError(400, 'HTML is not allowed in page content');
  return text;
}

// The sentence `worker/migrations/store/0001_initial.sql` seeds into the three legal pages. That file is already applied
// to every database this project has, so the string cannot be changed there without making a fresh database disagree
// with a deployed one; naming it here instead lets the panel tell the Owner that a page still holds the seed text
// rather than legal content. A visitor never sees it: the public projection omits pages while the catalogue is closed.
export const SITE_PAGE_PLACEHOLDER = 'Placeholder — the owner will provide the final text.';

export function isSitePagePlaceholder(markdown) {
  return markdown === SITE_PAGE_PLACEHOLDER;
}

const PHONE_PATTERN = /^\+?[0-9][0-9 ()-]{6,28}$/;

// The four public contact facts are stored as four independent site_settings keys, so the owner can correct one
// address without retyping the others and no published document ever has to be edited to change a number. Both
// numbers share one pattern on purpose: the local forms (028…, 0912…) and the +98 forms must all be savable.
export function validateContactSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Settings must be an object');
  const phone = requireString(input.phone, 'Landline', 8, 30);
  if (!PHONE_PATTERN.test(phone)) throw new HttpError(400, 'Landline format is invalid');
  const phoneMobile = requireString(input.phoneMobile, 'Mobile phone', 8, 30);
  if (!PHONE_PATTERN.test(phoneMobile)) throw new HttpError(400, 'Mobile phone format is invalid');
  const addressEn = requireString(input.addressEn, 'English address', 5, 300);
  const addressFa = requireString(input.addressFa, 'Persian address', 5, 300);
  return { phone, phoneMobile, addressEn, addressFa };
}

export function validateEnamadSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Enamad settings must be an object');
  if (Object.keys(input).some((key) => !['id', 'code', 'enabled'].includes(key))) throw new HttpError(400, 'Enamad settings contain unsupported fields');
  const id = requireString(input.id, 'Enamad identifier', 1, 12);
  const code = requireString(input.code, 'Enamad code', 8, 128);
  if (!/^\d{1,12}$/.test(id)) throw new HttpError(400, 'Enamad identifier format is invalid');
  if (!/^[A-Za-z0-9._~-]{8,128}$/.test(code)) throw new HttpError(400, 'Enamad code format is invalid');
  if (typeof input.enabled !== 'boolean') throw new HttpError(400, 'Enamad enabled state must be a boolean');
  return { id, code, enabled: input.enabled };
}

// Managed Site Mode. The default is fail-closed: a database with no `site_mode` row, an empty value, or a value
// this build does not know resolves to `coming_soon`, so a lost or damaged setting can never open the shop silently.
// `coming_soon` only ever restricts what visitors see; it can never enable a customer, entry or payment surface.
// Cost of the fail-closed default, stated in README: a fresh local D1 starts closed, and the owner opens it with one
// confirmed `PUT /api/admin/site-mode` from the وضعیت سایت tab — no migration, no seed, no redeploy.
export const SITE_MODES = Object.freeze(['full_site', 'coming_soon']);
export const SITE_MODE_DEFAULT = 'coming_soon';

export function validateSiteMode(value) {
  if (typeof value !== 'string' || !SITE_MODES.includes(value)) throw new HttpError(400, 'Site mode is not recognized');
  return value;
}

// The write path demands an explicit confirmation flag so a stray request or a doubled click cannot take the public
// site down. Anything other than the boolean true is refused, mirroring validateTermsAcceptance.
export function validateSiteModeRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Site mode settings must be an object');
  if (Object.keys(input).some((key) => !['mode', 'confirm'].includes(key))) throw new HttpError(400, 'Site mode settings contain unsupported fields');
  const mode = validateSiteMode(input.mode);
  if (input.confirm !== true) throw new HttpError(400, 'Switching the site mode must be confirmed');
  return { mode, confirm: true };
}

export const PUBLIC_LANGUAGES = Object.freeze(['fa', 'en']);
export const PERSIAN_FONTS = Object.freeze(['vazirmatn', 'estedad']);
export const ENGLISH_FONTS = Object.freeze(['inter', 'manrope']);
export const APPEARANCE_DEFAULTS = Object.freeze({ defaultLanguage: 'fa', persianFont: 'vazirmatn', englishFont: 'inter' });

export function validateAppearanceSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Appearance settings must be an object');
  const allowed = ['defaultLanguage', 'persianFont', 'englishFont'];
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new HttpError(400, 'Appearance settings contain unsupported fields');
  if (typeof input.defaultLanguage !== 'string' || !PUBLIC_LANGUAGES.includes(input.defaultLanguage)) throw new HttpError(400, 'Default public language is invalid');
  if (typeof input.persianFont !== 'string' || !PERSIAN_FONTS.includes(input.persianFont)) throw new HttpError(400, 'Persian font is invalid');
  if (typeof input.englishFont !== 'string' || !ENGLISH_FONTS.includes(input.englishFont)) throw new HttpError(400, 'English font is invalid');
  return { defaultLanguage: input.defaultLanguage, persianFont: input.persianFont, englishFont: input.englishFont };
}

// Editable public copy. Every value is plain visitor-facing text, so markup is refused rather than stored: the
// renderer only ever writes textContent, but a rejected write tells the owner why instead of keeping a string that
// could be pasted into a different surface. Invisible and directional characters are dropped the way a display name
// is, while ZWNJ survives because Persian text renders wrongly without it. A field supplied empty or null means
// "use the shipped copy", so an omission can never delete text the page needs, and only the languages present in
// the request are written, which keeps Persian and English independently editable.
const CONTENT_INVISIBLE = /[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;

function normalizeContentValue(value, item) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string') throw new HttpError(400, 'Content field ' + item.key + ' must be text');
  const collapsed = value.replace(/\r\n?/g, '\n').replace(CONTENT_INVISIBLE, '');
  const text = item.multiline
    ? collapsed.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').trim()
    : collapsed.replace(/\s+/g, ' ').trim();
  if (/[<>]/.test(text)) throw new HttpError(400, 'Content field ' + item.key + ' must not contain markup');
  if (!text) return '';
  if (Array.from(text).length > item.max) throw new HttpError(400, 'Content field ' + item.key + ' is too long');
  return text;
}

function validateContentLanguage(value, language) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Content for ' + language + ' must be an object');
  const clean = {};
  for (const [key, raw] of Object.entries(value)) {
    const item = contentField(key);
    if (!item) throw new HttpError(400, 'Unknown content field: ' + key);
    const text = normalizeContentValue(raw, item);
    if (text) clean[key] = text;
  }
  return clean;
}

export function validateContentSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Content must be an object');
  if (Object.keys(input).some((key) => !CONTENT_LANGUAGES.includes(key))) {
    throw new HttpError(400, 'Content settings contain unsupported languages');
  }
  const output = {};
  for (const language of CONTENT_LANGUAGES) {
    if (!Object.prototype.hasOwnProperty.call(input, language) || input[language] == null) continue;
    output[language] = validateContentLanguage(input[language], language);
  }
  if (!Object.keys(output).length) throw new HttpError(400, 'Content must include at least one language');
  for (const language of Object.keys(output)) {
    if (JSON.stringify(output[language]).length > CONTENT_MAX_BLOB_LENGTH) {
      throw new HttpError(400, 'Content for ' + language + ' is too large');
    }
  }
  return output;
}

// ---- Bilingual Terms of Service -------------------------------------------
// Managed from the admin panel: a free re-writable draft, then immutable published versions. TERMS_TEXT_MAX matches
// the length bound the page-content editor already uses and the CHECK in migration 0012, so one limit governs the
// validator, the panel and the database.
export const TERMS_TEXT_MAX = 20000;
export const TERMS_VERSION_PATTERN = /^zarbang-terms-v[1-9][0-9]{0,3}$/;

/** Terms text reuses the content-copy rules verbatim — the same invisible-character strip, the same line collapsing,
 *  the same refusal of markup. This is not a second, looser validator. */
export function validateTermsDraftText(value, language) {
  if (!CONTENT_LANGUAGES.includes(language)) throw new HttpError(400, 'Unsupported terms language');
  if (value != null && typeof value !== 'string') throw new HttpError(400, 'Terms ' + language + ' must be text');
  return normalizeContentValue(value, { key: 'terms_' + language, max: TERMS_TEXT_MAX, multiline: true });
}

/** Both languages must be present and non-empty to publish; an empty Persian or English panel is never served. */
export function validateTermsPublish(draft) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new HttpError(400, 'Terms draft must be an object');
  const out = {};
  for (const language of CONTENT_LANGUAGES) {
    const text = validateTermsDraftText(draft[language], language);
    if (!text) throw new HttpError(400, 'Terms ' + language + ' must not be empty before publishing');
    out[language] = text;
  }
  return out;
}

export function validateTermsVersion(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!TERMS_VERSION_PATTERN.test(text)) throw new HttpError(400, 'Terms version is invalid');
  return text;
}

export function validateTermsPublishRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Terms publish request must be an object');
  if (Object.keys(input).some((key) => key !== 'confirm')) throw new HttpError(400, 'Terms publish request contains unsupported fields');
  if (input.confirm !== true) throw new HttpError(400, 'Publishing the terms requires explicit confirmation');
  return { confirm: true };
}

/** Consent metadata read from the register form. A language is recorded only when it is one of the two real values
 *  and is never guessed from a header; the version a client claims is validated for shape only, because the value
 *  written to the customer row always comes from the server's own current version. */
export function validateConsentLanguage(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  return CONTENT_LANGUAGES.includes(text) ? text : null;
}

export function validateClaimedTermsVersion(value) {
  if (value == null || value === '') return null;
  return validateTermsVersion(value);
}

export function validateSettings(input) {
  const { phone, phoneMobile, addressEn, addressFa } = validateContactSettings(input);
  const defaultGateway = requireString(input.defaultGateway, 'Default gateway', 1, 40);
  if (defaultGateway !== 'zibal') throw new HttpError(400, 'Default gateway is not supported yet');
  const visitorsChooseGateway = input.visitorsChooseGateway === true;
  return { phone, phoneMobile, addressEn, addressFa, defaultGateway, visitorsChooseGateway };
}

export function validateGateway(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Gateway settings must be an object');
  const key = input.gatewayKey;
  if (key !== 'zibal') throw new HttpError(400, 'Gateway is not supported yet');
  const displayName = requireString(input.displayName || 'Zibal', 'Gateway name', 1, 60);
  const mode = input.mode || 'test';
  if (!['test', 'live'].includes(mode)) throw new HttpError(400, 'Gateway mode is invalid');
  if (mode === 'live') throw new HttpError(409, 'Live gateway mode is not available in this local-only stage');
  const priority = Number(input.priority == null ? 1 : input.priority);
  if (!Number.isSafeInteger(priority) || priority < 1 || priority > 1000) throw new HttpError(400, 'Gateway priority is invalid');
  const enabled = input.enabled === true;
  const credentials = input.credentials == null ? '' : requireString(input.credentials, 'Gateway credential', 1, 512);
  return { key, displayName, mode, priority, enabled, credentials };
}

export function validateEntry(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Entry must be an object');
  const fullName = requireString(input.fullName, 'Name', 1, 120);
  const phone = requireString(input.phone, 'Phone', 8, 20).replace(/[ ()-]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw new HttpError(400, 'Use an international phone number');
  const contactMethod = input.contactMethod;
  if (!['phone', 'whatsapp', 'telegram'].includes(contactMethod)) throw new HttpError(400, 'Contact method is invalid');
  const postalAddress = requireString(input.postalAddress, 'Postal address', 8, 500);
  const postalCode = requireString(input.postalCode, 'Postal code', 3, 20);
  if (!/^[A-Za-z0-9 -]+$/.test(postalCode)) throw new HttpError(400, 'Postal code format is invalid');
  const productSlug = validateSlug(input.productSlug);
  return { fullName, phone, contactMethod, postalAddress, postalCode, productSlug };
}

// The same characters SINGLE_LINE_INVISIBLE removes, with U+0009 and U+000A kept: a delivery address is a multiline
// textarea and its line breaks are part of the address, so this cannot reuse the display-name pattern directly.
const DELIVERY_STRIP = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;

// Directional overrides and isolates are never part of an address, but whoever reads it in the panel or copies it
// into a carrier form sees them as one: U+202E can display "No. 12, Orchid Lane" reversed, and a zero-width space can
// sit between two visible characters so the stored text and the rendered text disagree. They are stripped rather than
// rejected because pasted contact details pick them up from chat apps routinely, and refusing the paste would only
// teach the buyer to retype the address and lose the invisible mark they cannot see. U+200C ZWNJ and U+200D ZWJ are
// deliberately not in this pattern, exactly as in SINGLE_LINE_INVISIBLE: they are ordinary Persian and emoji joining, not
// formatting that misrepresents what is on screen.
function cleanDeliveryText(value) {
  return typeof value === 'string' ? value.normalize('NFC').replace(DELIVERY_STRIP, '') : value;
}

// Delivery details for a fulfilment order (Phase P2). The shape follows validateEntry, which already collects the
// same facts for the legacy entry form, with two deliberate differences: a national number is accepted beside the
// international one because the buyer types their own contact here, and every field is optional except the three a
// courier cannot deliver without. Unknown keys are refused so a client cannot park extra personal data that no
// column exists for.
// A carrier name and a tracking code are copied by hand from a courier slip, and both are then shown to a real
// person: the buyer's own order card renders them exactly as stored. The marks that can make an address display as
// something else make a reference unusable in the same way, so the delivery strip runs before the length check here
// too. A value that turns out to be nothing but invisible marks is refused when it is required and dropped when it is
// optional, which is the same rule the delivery fields already follow.
export function validateShipmentReference(value, label, { min = 2, max = 80, required = false } = {}) {
  const text = cleanDeliveryText(value);
  if (text == null || text === '') {
    if (required) throw new HttpError(400, `${label} is required`);
    return null;
  }
  return requireString(text, label, min, max);
}

export function validateDeliveryDetails(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Delivery details must be an object');
  const allowed = ['recipientName', 'phone', 'address', 'postalCode', 'city', 'note'];
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new HttpError(400, 'Delivery details contain unsupported fields');
  const recipientName = requireString(cleanDeliveryText(input.recipientName), 'Recipient name', 2, 120);
  const phone = requireString(cleanDeliveryText(input.phone), 'Phone', 8, 20).replace(/[ ()-]/g, '');
  if (!/^(?:\+[1-9]\d{7,14}|0\d{9,11})$/.test(phone)) throw new HttpError(400, 'Use a valid phone number');
  const address = requireString(cleanDeliveryText(input.address), 'Address', 8, 500);
  const optional = (value, label, max, pattern) => {
    const text = cleanDeliveryText(value);
    if (text == null || text === '') return null;
    const clean = requireString(text, label, 3, max);
    if (pattern && !pattern.test(clean)) throw new HttpError(400, `${label} format is invalid`);
    return clean;
  };
  return {
    recipientName,
    phone,
    address,
    postalCode: optional(input.postalCode, 'Postal code', 20, /^[A-Za-z0-9 -]+$/),
    city: optional(input.city, 'City', 80),
    note: optional(input.note, 'Delivery note', 300)
  };
}

export function parseCsvCell(value) {
  let text = String(value == null ? '' : value);
  if (/^[\s\uFEFF]*[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}
