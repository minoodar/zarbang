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

export function validateSlug(value) {
  const slug = requireString(value, 'Slug', 2, 80);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new HttpError(400, 'Slug format is invalid');
  return slug;
}

export function validateProduct(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Product must be an object');
  const title = requireString(input.title, 'Title', 1, 120);
  const slug = validateSlug(input.slug);
  const description = input.description == null ? '' : requireString(input.description, 'Description', 0, 5000);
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
  const specs = input.specs == null ? [] : input.specs;
  if (!Array.isArray(specs) || specs.length > 30) throw new HttpError(400, 'Specifications must be a short list');
  const cleanSpecs = specs.map((spec) => {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new HttpError(400, 'Specification is invalid');
    return { label: requireString(spec.label, 'Specification label', 1, 80), value: requireString(spec.value, 'Specification value', 1, 240) };
  });
  const opensAt = parseDate(input.opensAt, 'Opening time');
  const closesAt = parseDate(input.closesAt, 'Closing time');
  if (opensAt != null && closesAt != null && closesAt <= opensAt) throw new HttpError(400, 'Closing time must be after opening time');
  return { title, slug, description, specs: cleanSpecs, artworkKey, basePriceToman, entryFeeToman, opensAt, closesAt, status, hidden, displayOrder };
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

export function validateContactSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Settings must be an object');
  const phone = requireString(input.phone, 'Phone', 8, 30);
  if (!/^\+?[0-9][0-9 ()-]{6,28}$/.test(phone)) throw new HttpError(400, 'Phone format is invalid');
  const addressEn = requireString(input.addressEn, 'English address', 5, 300);
  const addressFa = requireString(input.addressFa, 'Persian address', 5, 300);
  return { phone, addressEn, addressFa };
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

export function validateSettings(input) {
  const { phone, addressEn, addressFa } = validateContactSettings(input);
  const defaultGateway = requireString(input.defaultGateway, 'Default gateway', 1, 40);
  if (defaultGateway !== 'zibal') throw new HttpError(400, 'Default gateway is not supported yet');
  const visitorsChooseGateway = input.visitorsChooseGateway === true;
  return { phone, addressEn, addressFa, defaultGateway, visitorsChooseGateway };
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

export function parseCsvCell(value) {
  let text = String(value == null ? '' : value);
  if (/^[\s\uFEFF]*[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}
