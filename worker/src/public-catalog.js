function publicSpecifications(specs) {
  const specifications = Object.create(null);
  (Array.isArray(specs) ? specs : []).forEach((spec) => {
    if (spec && typeof spec.label === 'string' && typeof spec.value === 'string' && spec.label.trim() && spec.value.trim()) {
      specifications[spec.label] = spec.value;
    }
  });
  return specifications;
}

function publicTranslations(product) {
  const output = {};
  for (const language of ['fa', 'en']) {
    const translation = product.translations && product.translations[language];
    if (!translation || typeof translation !== 'object') continue;
    const name = typeof translation.title === 'string' ? translation.title.trim() : '';
    const description = typeof translation.description === 'string' ? translation.description.trim() : '';
    const specifications = publicSpecifications(translation.specs);
    if (!name && !description && !Object.keys(specifications).length) continue;
    const localized = {};
    if (name) localized.name = name;
    if (description) localized.description = description;
    if (Object.keys(specifications).length) localized.specifications = specifications;
    output[language] = localized;
  }
  return Object.keys(output).length ? output : null;
}

export function toPublicProduct(product, now = Date.now()) {
  const basePriceToman = product.basePriceToman;
  const entryFeeToman = product.entryFeeToman;
  if (!Number.isSafeInteger(basePriceToman) || basePriceToman < 0 || !Number.isSafeInteger(entryFeeToman) || entryFeeToman < 0) throw new TypeError('Public product price is invalid');

  let status = product.status;
  if (status === 'open' && product.closesAt != null && product.closesAt <= now) status = 'ended';
  if (status === 'open' && product.opensAt != null && product.opensAt > now) status = 'not-open';

  const publicProduct = {
    id: product.slug,
    name: product.title,
    description: product.description,
    sample: false,
    status,
    basePriceToman,
    entryFeeToman,
    opensAt: product.opensAt == null ? null : new Date(product.opensAt).toISOString(),
    closesAt: product.closesAt == null ? null : new Date(product.closesAt).toISOString(),
    specifications: publicSpecifications(product.specs),
    artwork: product.artworkKey
  };
  // Additive only: legacy products with no translation keep the exact pre-existing payload shape.
  const translations = publicTranslations(product);
  if (translations) publicProduct.translations = translations;
  return publicProduct;
}
