// Provider-independent contract for customer email delivery. An adapter is a frozen object that names itself
// and can hand one already-rendered, already-decrypted message to a transport. Nothing in this contract reads
// secrets, touches D1, or owns retries: the outbox in customer-email.js keeps the lease, the attempt budget and
// the idempotency key, and passes the row's stable idempotency_key to the adapter so a provider that supports
// deduplication can use it. Adapters must therefore be safe to call more than once for the same row: the outbox
// guarantee is at-least-once delivery, not exactly-once.
//
// An adapter that cannot deliver signals which of two very different faults it hit by tagging the rejection:
//   error.permanent = true  — this row can never be delivered (the request itself is rejected). The outbox retires
//                            the row and erases its ciphertext.
//   error.transport = true  — the transport is refusing everything (bad credentials, unverified sender domain,
//                            missing configuration) and the owner can repair it. The outbox keeps the encrypted
//                            message and backs off, so a fault in our own setup cannot destroy a live link.
// An untagged rejection is treated as transient and retried under the same policy.
export const EMAIL_ADAPTER_CONTRACT = Object.freeze(['key', 'send']);

export function isEmailAdapter(adapter) {
  return Boolean(adapter) && typeof adapter.key === 'string' && adapter.key !== '' && typeof adapter.send === 'function';
}
