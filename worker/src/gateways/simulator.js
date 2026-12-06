/* Local-only adapter. No network requests or external payment state. */
export const simulatorAdapter = Object.freeze({
  key: 'simulator',
  async createPayment({ orderId, amountToman, callbackToken }) {
    if (!orderId || !Number.isSafeInteger(amountToman) || amountToman < 0 || !callbackToken) {
      throw new TypeError('Simulator payment input is invalid');
    }
    return { reference: 'SIM-' + orderId, amountToman, callbackToken };
  },
  parseCallback(input) {
    if (!input || !['success', 'failure'].includes(input.outcome) || typeof input.callbackToken !== 'string') {
      throw new TypeError('Simulator callback is invalid');
    }
    return { outcome: input.outcome, callbackToken: input.callbackToken };
  },
  async verifyPayment({ callback, expectedToken }) {
    if (!callback || callback.callbackToken !== expectedToken) return { status: 'failed' };
    return { status: callback.outcome === 'success' ? 'paid' : 'failed' };
  }
});
