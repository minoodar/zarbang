export function toPublicProduct(product, now = Date.now()) {
  const basePriceToman = product.basePriceToman;
  const entryFeeToman = product.entryFeeToman;
  if (!Number.isSafeInteger(basePriceToman) || basePriceToman < 0 || !Number.isSafeInteger(entryFeeToman) || entryFeeToman < 0) throw new TypeError('Public product price is invalid');

  let status = product.status;
  if (status === 'open' && product.closesAt != null && product.closesAt <= now) status = 'ended';
  if (status === 'open' && product.opensAt != null && product.opensAt > now) status = 'not-open';

  const specifications = Object.create(null);
  (product.specs || []).forEach((spec) => { specifications[spec.label] = spec.value; });

  return {
    id: product.slug,
    name: product.title,
    description: product.description,
    sample: false,
    status,
    basePriceToman,
    entryFeeToman,
    opensAt: product.opensAt == null ? null : new Date(product.opensAt).toISOString(),
    closesAt: product.closesAt == null ? null : new Date(product.closesAt).toISOString(),
    specifications,
    artwork: product.artworkKey
  };
}
