/**
 * B2 interface skeleton only. B4 is blocked until the owner supplies saved
 * official request, verify, callback and result-code documentation.
 * No network endpoint, request field or status mapping is asserted here.
 */
export const ZIBAL_DOCS_VERIFIED = false;

export const zibalAdapter = Object.freeze({
  key: 'zibal',
  async createPayment() {
    throw new Error('Zibal adapter is unverified; payment creation is disabled until B4 documentation review.');
  },
  async verifyPayment() {
    throw new Error('Zibal adapter is unverified; payment verification is disabled until B4 documentation review.');
  },
  normalizeStatus(providerValue) {
    // Deliberately accepts only the adapter's future normalized vocabulary.
    // Provider result codes must be mapped from the official docs in B4.
    if (['created', 'pending', 'paid', 'failed', 'cancelled', 'refunded'].includes(providerValue)) return providerValue;
    return 'unknown';
  }
});
