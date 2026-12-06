import { zibalAdapter } from './zibal.js';

const adapters = new Map([[zibalAdapter.key, zibalAdapter]]);

export function getGatewayAdapter(key) {
  return adapters.get(key) || null;
}

export function listGatewayAdapters() {
  return Array.from(adapters.values());
}

export function registerGatewayAdapter(adapter) {
  if (!adapter || typeof adapter.key !== 'string' || typeof adapter.createPayment !== 'function' || typeof adapter.verifyPayment !== 'function' || typeof adapter.normalizeStatus !== 'function') {
    throw new TypeError('Gateway adapters must implement createPayment, verifyPayment and normalizeStatus');
  }
  adapters.set(adapter.key, Object.freeze(adapter));
}
