// Provider-independent contract for customer email delivery. An adapter is a frozen object that names itself
// and can hand one already-rendered, already-decrypted message to a transport. Nothing in this contract reads
// secrets, touches D1, or owns retries: the outbox in customer-email.js keeps the lease, the attempt budget and
// the idempotency key, and passes the row's stable idempotency_key to the adapter so a provider that supports
// deduplication can use it. Adapters must therefore be safe to call more than once for the same row: the outbox
// guarantee is at-least-once delivery, not exactly-once.
export const EMAIL_ADAPTER_CONTRACT = Object.freeze(['key', 'send']);

export function isEmailAdapter(adapter) {
  return Boolean(adapter) && typeof adapter.key === 'string' && adapter.key !== '' && typeof adapter.send === 'function';
}
