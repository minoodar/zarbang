import { customerEmailEnabled } from './customer-flags.js';
import { queueCustomerEmail, renderAuctionMessage } from './customer-email.js';

// Auction notices are deliberately best-effort and live in their own module. A bid, a close or a settlement is a
// committed financial fact; whether its email reached the outbox is not, and turning a queueing fault into a failed
// request would invite the Owner to repeat a write that already landed. So every call here returns a boolean and
// never throws: false means "no message was queued", which the route logs as a fixed code without the address, the
// customer id or the provider's text.
//
// Two properties keep this honest: the amounts handed to renderAuctionMessage are always values the server already
// computed (a pinned tariff disclosure or a stored settlement), and the idempotency key is derived from the record
// being described, not from the call. Re-running an operation therefore deduplicates at the outbox's UNIQUE index
// instead of mailing the customer twice. Nothing here mints a token or a link that grants access: every notice
// points at the signed-in account surface.

async function emailOf(env, customerId) {
  const row = await env.DB.prepare('SELECT email_normalized FROM customers WHERE id = ? LIMIT 1').bind(customerId).first();
  return row ? row.email_normalized : null;
}

// The engine's money is integer rial; a notice always speaks toman, which is exact because every rial figure the
// engine produces is a whole toman amount. Anything else yields null, and the renderer refuses to write a null
// amount into a message, so a malformed figure becomes "no notice" rather than a plausible-looking debt.
function tomanOf(rial) {
  if (rial == null) return null;
  const value = Number(rial);
  if (!Number.isSafeInteger(value) || value < 0 || value % 10 !== 0) return null;
  return value / 10;
}

/** Queue one auction notice. Returns true only when a new row was actually inserted. */
export async function notifyAuction(env, { template, customerId, lot, data, idempotencyKey, now = Date.now() }) {
  if (!customerEmailEnabled(env)) return false;
  if (!customerId || !idempotencyKey) return false;
  try {
    const email = await emailOf(env, customerId);
    if (!email) return false;
    const message = renderAuctionMessage(env, { template, email, lot, data });
    return await queueCustomerEmail(env, { customerId, template, idempotencyKey, message, now });
  } catch (_) {
    console.error('zarbang: auction notice ' + template + ' could not be queued');
    return false;
  }
}

/**
 * The notices the auction routes raise, one small function each so the caller cannot invent a payload shape.
 * `disclosure` is the engine's entry-cost view (rial fields, as stored) and `settlement` the wire form of a stored
 * settlement, so every amount below is already a server-side number rather than a browser estimate.
 */
export function noticeJoined(env, { productId, customerId, disclosure, alreadyJoined, now = Date.now() }) {
  if (alreadyJoined || !disclosure) return Promise.resolve(false);
  return notifyAuction(env, {
    template: 'auction_joined', customerId, lot: productId, now,
    data: {
      entryFeeToman: tomanOf(disclosure.entryFeeRial),
      depositToman: tomanOf(disclosure.depositRial)
    },
    idempotencyKey: 'auction_joined:' + productId + ':' + customerId
  });
}

export function noticeOutbid(env, { productId, customerId, topBidToman, topBidId, now = Date.now() }) {
  if (!customerId || topBidToman == null || topBidId == null) return Promise.resolve(false);
  return notifyAuction(env, {
    template: 'auction_outbid', customerId, lot: productId, now,
    data: { topBidToman },
    // Keyed to the bid that overtook them, so a replayed or superseding bid mails once per leadership change.
    idempotencyKey: 'auction_outbid:' + productId + ':' + customerId + ':' + topBidId
  });
}

export function noticeProposed(env, { productId, customerId, amountToman, proposalId, now = Date.now() }) {
  if (!customerId || proposalId == null) return Promise.resolve(false);
  return notifyAuction(env, {
    template: 'auction_proposed', customerId, lot: productId, now,
    data: { amountToman },
    idempotencyKey: 'auction_proposed:' + productId + ':' + customerId + ':' + proposalId
  });
}

export function noticeConfirmed(env, { productId, customerId, settlement, now = Date.now() }) {
  // A settlement that owes nothing is not an invoice. The notice is tied to finalInvoiceIssued, which the engine
  // only sets once the Owner has confirmed this customer as the winner, so a runner-up whose balance happens to be
  // zero is never told they "won with an amount due of 0".
  if (!settlement || settlement.finalInvoiceIssued !== true || settlement.buyerPayableToman == null || !settlement.fingerprint) {
    return Promise.resolve(false);
  }
  return notifyAuction(env, {
    template: 'auction_confirmed', customerId, lot: productId, now,
    data: {
      buyerPayableToman: settlement.buyerPayableToman,
      depositCreditedToman: settlement.lines ? tomanOf(settlement.lines.depositCreditRial) : 0
    },
    // The fingerprint is the settlement's own identity: an identical recomputation sends nothing, a settlement that
    // genuinely changed (a discount, a revised tariff) is a different notice.
    idempotencyKey: 'auction_confirmed:' + productId + ':' + customerId + ':' + settlement.fingerprint
  });
}

export function noticeRefundDue(env, { productId, customerId, settlement, now = Date.now() }) {
  if (!settlement || !(Number(settlement.refundableToman) > 0) || !settlement.fingerprint) return Promise.resolve(false);
  return notifyAuction(env, {
    template: 'auction_refund_due', customerId, lot: productId, now,
    data: { refundableToman: settlement.refundableToman },
    idempotencyKey: 'auction_refund_due:' + productId + ':' + customerId + ':' + settlement.fingerprint
  });
}
