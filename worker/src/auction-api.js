import { audit } from './audit.js';
import {
  auctionSnapshot, beginPaymentAttempt, bidHistory, closeAndPropose, configureLotAuction, customerPositions,
  decideAuction, joinAuction, latestSettlement, ledgerRows, listTariffs, openLot, openLots, participantContact,
  participants, paymentAttempts, placeBid, publishTariff, reconcileParticipant, recordAuctionPayment, recordRefund,
  resolvePaymentAttempt, retireTariff, settleParticipant, settlementHistory
} from './auction-store.js';
import { discloseEntryCosts, reviveTariff } from './auction-fees.js';
import { noticeConfirmed, noticeJoined, noticeOutbid, noticeProposed, noticeRefundDue } from './auction-notify.js';
import { HttpError, requireString } from './validation.js';
import { opsState, requireOpsEnabled } from './ops-switches.js';

// HTTP surface for the auction cycle. This module owns request shape and nothing else: every figure comes from
// worker/src/auction-fees.js through worker/src/auction-store.js, and every state change is audited with an opaque
// id. It is inert in production until a flag and an owner decision light the surfaces it sits behind — the admin
// half requires the existing admin session, Origin and CSRF checks, and the customer half requires the customer
// gates plus a verified session. No route here calls a payment gateway: a capture is an accounting entry the Owner
// records after a payment happened elsewhere, which is why the amount is never taken from the request as truth.

// Purchase and settlement is the money half of the cycle: the verdict on a lot, the invoice, the reconciliation, and
// the records of money that moved. Phase P1 puts those five writes behind their own stored switch, separate from
// auction participation and separate from the scheduling routes above them, because closing bidding and closing the
// accounting of money already owed are different decisions. GET routes are never gated: the Owner has to be able to
// read what is owed while the capability is closed. A closed switch answers 409 here rather than the 404 the customer
// surface uses, because this is the Owner's own authenticated panel and a silent 'not found' would hide a control the
// Owner can see on screen a moment later.
async function requireSettlementOpen(env) {
  const state = await opsState(env, 'purchase_settlement');
  if (!state.on) throw new HttpError(409, 'Purchase and settlement is switched off in the operations panel');
}

const moneyField = (value, label) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new HttpError(400, `${label} must be a whole non-negative number of toman`);
  if (value > 400_000_000_000) throw new HttpError(400, `${label} is too large`);
  return value;
};

const idField = (value, label = 'Identifier') => requireString(value, label, 1, 80);

const opaqueKey = (value) => requireString(value, 'Idempotency key', 8, 120);

const shortText = (value, label, max) => (value == null || value === '' ? null : requireString(value, label, 1, max));

async function readAuctionJson(request, maxBytes = 16 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('Content-Type') || '')) throw new HttpError(415, 'Content-Type must be application/json');
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new HttpError(413, 'Request body is too large');
  let body;
  try { body = JSON.parse(text); } catch (_) { throw new HttpError(400, 'Request body is invalid JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Request body must be an object');
  return body;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

// BigInt never crosses HTTP: the engine caps amounts well inside Number.MAX_SAFE_INTEGER, so the conversion is exact.
const wire = () => (key, value) => (typeof value === 'bigint' ? Number(value) : value);

const BID_RATE = Object.freeze({ windowMs: 60_000, limit: 30, lockMs: 60_000 });
const JOIN_RATE = Object.freeze({ windowMs: 10 * 60_000, limit: 20, lockMs: 10 * 60_000 });

// A fee-engine refusal is always about the values supplied, so it leaves as a 400 carrying the engine's own code.
// Letting it surface as an unknown error would turn a bad tariff field into a 500 and a retryable mystery.
async function translating(work) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (error && error.name === 'FeeEngineError') throw new HttpError(400, `Fee rules rejected: ${error.code} ${error.detail}`);
    throw error;
  }
}

export function handleAdminAuction(request, env, url) { return translating(() => adminAuction(request, env, url)); }

export function handleCustomerAuction(request, env, url, guards, options = {}) { return translating(() => customerAuction(request, env, url, guards, options)); }

export function publicLotDisclosure(env, productId) { return translating(() => lotDisclosure(env, productId)); }

// The admin panel reads one lot as a single screen: the state machine, who is in it, the live money facts, and the
// settlement records the owner has already computed.
async function adminLot(env, productId) {
  const snapshot = await auctionSnapshot(env, productId);
  const [people, bids, ledger, attempts] = await Promise.all([
    participants(env, productId), bidHistory(env, productId, { limit: 200 }), ledgerRows(env, { productId }),
    paymentAttempts(env, { productId })
  ]);
  return { snapshot, participants: people, bids, ledger, attempts };
}

async function adminAuction(request, env, url) {
  const method = request.method;
  const path = url.pathname.slice('/api/admin/auction'.length);

  if (method === 'GET' && path === '/tariffs') return json({ tariffs: await listTariffs(env) });
  if (method === 'POST' && path === '/tariffs') {
    const body = await readAuctionJson(request);
    const result = await publishTariff(env, body.rules ?? body, { adminId: 1 });
    await audit(env, 'auction.tariff.publish', 'auction', result.tariffId);
    return json({ tariff: asWire(result) }, 201);
  }
  const retireMatch = path.match(/^\/tariffs\/([A-Za-z0-9_-]{1,80})\/retire$/);
  if (method === 'POST' && retireMatch) {
    const result = await retireTariff(env, { tariffId: idField(retireMatch[1], 'Tariff id') });
    await audit(env, 'auction.tariff.retire', 'auction', result.tariffId);
    return json({ result });
  }

  const lotMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})$/);
  if (method === 'PUT' && lotMatch) {
    const productId = idField(lotMatch[1], 'Product id');
    const body = await readAuctionJson(request);
    const result = await configureLotAuction(env, {
      productId,
      tariffId: idField(body.tariffId, 'Tariff id'),
      minimumBidToman: body.minimumBidToman == null ? null : moneyField(body.minimumBidToman, 'Minimum bid'),
      bidIncrementToman: body.bidIncrementToman == null ? null : moneyField(body.bidIncrementToman, 'Bid increment'),
      reservePriceToman: body.reservePriceToman == null ? null : moneyField(body.reservePriceToman, 'Reserve price'),
      antiSnipeSeconds: body.antiSnipeSeconds == null ? null : moneyField(body.antiSnipeSeconds, 'Anti-snipe seconds')
    });
    await audit(env, 'auction.lot.configure', 'product', productId);
    return json({ lot: result });
  }
  if (method === 'GET' && lotMatch) return json(asWire(await adminLot(env, idField(lotMatch[1], 'Product id'))));

  // A participant's address is not a column of the lot screen. The Owner asks for one, by id, with a deliberate
  // confirm, and the ask is what the audit row records — the value itself never reaches audit_log, which has no
  // field for it, and no refresh of the panel repeats it.
  const revealMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/participants\/([A-Za-z0-9_-]{1,80})\/reveal-email$/);
  if (method === 'POST' && revealMatch) {
    const productId = idField(revealMatch[1], 'Product id');
    const body = await readAuctionJson(request);
    if (body.confirm !== true) throw new HttpError(400, 'Revealing a participant address must be confirmed');
    const contact = await participantContact(env, { productId, customerId: idField(revealMatch[2], 'Customer id') });
    await audit(env, 'auction.participant.reveal', 'product', productId);
    return json({ contact });
  }

  const openMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/open$/);
  if (method === 'POST' && openMatch) {
    const productId = idField(openMatch[1], 'Product id');
    const result = await openLot(env, { productId });
    await audit(env, 'auction.lot.open', 'product', productId);
    return json({ lot: result });
  }
  const closeMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/close$/);
  if (method === 'POST' && closeMatch) {
    const productId = idField(closeMatch[1], 'Product id');
    const result = await closeAndPropose(env, { productId });
    await audit(env, 'auction.lot.close', 'product', productId);
    // The proposal is a fact about the bidding, not a verdict: the notice says the Owner has to decide, and it is
    // keyed to the proposed bid so re-closing a lot cannot mail twice.
    if (result.proposed) {
      await noticeProposed(env, {
        productId, customerId: result.proposed.customerId,
        amountToman: result.proposed.amountToman, proposalId: result.proposed.bidId
      });
    }
    return json({ result }, 201);
  }

  // The verdict is the owner's, never a consequence of the arithmetic: closing a lot only proposes.
  const decisionMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/decision$/);
  if (method === 'POST' && decisionMatch) {
    const productId = idField(decisionMatch[1], 'Product id');
    await requireSettlementOpen(env);
    const body = await readAuctionJson(request);
    const result = await decideAuction(env, { productId, decision: idField(body.decision, 'Decision'), note: shortText(body.note, 'Decision note', 500) });
    await audit(env, 'auction.decision.record', 'product', productId);
    return json({ result }, 201);
  }

  const settleMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/settlements$/);
  if (method === 'POST' && settleMatch) {
    const productId = idField(settleMatch[1], 'Product id');
    await requireSettlementOpen(env);
    const body = await readAuctionJson(request);
    const discount = body.discount == null ? null : await approvedDiscount(body.discount);
    const customerId = idField(body.customerId, 'Customer id');
    const result = await settleParticipant(env, { productId, customerId, discount });
    await audit(env, 'auction.settlement.compute', 'product', productId);
    // Applying a deposit to an invoice moves the customer's money without moving any, so it gets its own event rather
    // than being reported as a capture or a refund that no gateway ever performed.
    if (result.creditApplied === true) await audit(env, 'auction.deposit.credit', 'product', productId);
    const wireBody = JSON.parse(JSON.stringify(result, wire()));
    // A computed settlement is what a customer is told: the payable invoice for the confirmed winner, and the
    // refundable balance for anyone whose deposit is owed back. Both are keyed to the record fingerprint, so an
    // identical recomputation queues nothing.
    await noticeConfirmed(env, { productId, customerId, settlement: wireBody });
    await noticeRefundDue(env, { productId, customerId, settlement: wireBody });
    return json({ settlement: wireBody }, 201);
  }
  const settlementMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/settlements\/([A-Za-z0-9_-]{1,80})$/);
  if (method === 'GET' && settlementMatch) {
    const productId = idField(settlementMatch[1], 'Product id');
    const history = await settlementHistory(env, { productId, customerId: idField(settlementMatch[2], 'Customer id') });
    return json({ settlements: history.map(wireSettlement) });
  }
  const reconcileMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/reconcile$/);
  if (method === 'POST' && reconcileMatch) {
    const productId = idField(reconcileMatch[1], 'Product id');
    await requireSettlementOpen(env);
    const body = await readAuctionJson(request);
    const customerId = idField(body.customerId, 'Customer id');
    const result = await reconcileParticipant(env, { productId, customerId });
    await audit(env, 'auction.settlement.reconcile', 'product', productId);
    return json({ reconciliation: JSON.parse(JSON.stringify(result, wire())) });
  }

  // Recording a capture is bookkeeping for money that moved elsewhere (a gateway the Owner operates, or the local
  // simulator). The amount is checked against the pinned tariff by the store, and nothing here contacts a provider.
  const captureMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/captures$/);
  if (method === 'POST' && captureMatch) {
    const productId = idField(captureMatch[1], 'Product id');
    await requireSettlementOpen(env);
    const body = await readAuctionJson(request);
    const result = await recordAuctionPayment(env, {
      productId,
      customerId: idField(body.customerId, 'Customer id'),
      kind: idField(body.kind, 'Payment kind'),
      amountToman: moneyField(body.amountToman, 'Amount'),
      providerReference: shortText(body.providerReference, 'Provider reference', 120),
      idempotencyKey: opaqueKey(body.idempotencyKey)
    });
    // A replay wrote nothing: it is not audited as a recording, and it answers 200 so the Owner sees the payment that
    // already exists instead of a second event that never happened.
    if (!result.replayed) await audit(env, 'auction.capture.record', 'product', productId);
    return json({ capture: result }, result.replayed ? 200 : 201);
  }
  const refundMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/refunds$/);
  if (method === 'POST' && refundMatch) {
    const productId = idField(refundMatch[1], 'Product id');
    await requireSettlementOpen(env);
    const body = await readAuctionJson(request);
    const result = await recordRefund(env, {
      productId,
      customerId: idField(body.customerId, 'Customer id'),
      amountToman: moneyField(body.amountToman, 'Amount'),
      providerReference: shortText(body.providerReference, 'Provider reference', 120),
      idempotencyKey: opaqueKey(body.idempotencyKey)
    });
    // Same rule as a capture: a retried refund answers with the row the ledger already holds, and only a write that
    // actually happened is audited as one.
    if (!result.replayed) await audit(env, 'auction.refund.record', 'product', productId);
    return json({ refund: result }, result.replayed ? 200 : 201);
  }

  // A payment the Owner went to collect but did not receive. The attempt is not money: no ledger row is written, so a
  // failed collection cannot appear in a balance, a report or a reconciliation, and the lot says so on screen.
  const attemptMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/attempts$/);
  if (method === 'POST' && attemptMatch) {
    const productId = idField(attemptMatch[1], 'Product id');
    await requireSettlementOpen(env);
    const body = await readAuctionJson(request);
    const result = await beginPaymentAttempt(env, {
      productId,
      customerId: idField(body.customerId, 'Customer id'),
      kind: idField(body.kind, 'Payment kind'),
      amountToman: moneyField(body.amountToman, 'Amount'),
      provider: shortText(body.provider, 'Provider label', 40),
      providerReference: shortText(body.providerReference, 'Provider reference', 120),
      idempotencyKey: opaqueKey(body.idempotencyKey)
    });
    if (!result.replayed) await audit(env, 'auction.attempt.begin', 'auction', result.attemptId);
    return json({ attempt: result }, result.replayed ? 200 : 201);
  }
  const resolveMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/attempts\/([A-Za-z0-9_-]{1,80})\/resolve$/);
  if (method === 'POST' && resolveMatch) {
    await requireSettlementOpen(env);
    const body = await readAuctionJson(request);
    const result = await resolvePaymentAttempt(env, {
      productId: idField(resolveMatch[1], 'Product id'),
      attemptId: idField(resolveMatch[2], 'Attempt id'),
      outcome: idField(body.outcome, 'Outcome'),
      reason: shortText(body.reason, 'Failure reason', 200),
      providerReference: shortText(body.providerReference, 'Provider reference', 120)
    });
    await audit(env, 'auction.attempt.resolve', 'auction', result.attemptId);
    return json({ attempt: result });
  }

  throw new HttpError(404, 'Not found');
}

// A discount is money, so it only reaches the engine when the Owner has already approved it and said why. The
// engine refuses anything else; this route refuses it earlier so the reason is never accepted as an afterthought.
async function approvedDiscount(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, 'Discount must be an object');
  if (raw.ownerApproved !== true) throw new HttpError(400, 'A discount needs owner approval');
  return {
    target: idField(raw.target, 'Discount target'),
    mode: idField(raw.mode, 'Discount mode'),
    toman: raw.toman == null ? null : moneyField(raw.toman, 'Discount amount'),
    ratePercent: raw.ratePercent == null ? null : requireString(raw.ratePercent, 'Discount rate', 1, 12),
    reason: requireString(raw.reason, 'Discount reason', 3, 300),
    ownerApproved: true
  };
}

function wireSettlement(row) {
  return {
    settlementId: row.settlementId,
    tariffId: row.tariffId,
    engineVersion: row.engineVersion,
    stage: row.stage,
    createdAt: row.createdAt,
    fingerprint: row.fingerprint,
    finalInvoiceIssued: row.finalInvoiceIssued,
    buyerPayableRial: row.buyerPayableRial == null ? null : Number(row.buyerPayableRial),
    buyerPayableToman: row.buyerPayableToman == null ? null : Number(row.buyerPayableToman),
    refundableRial: row.refundableRial == null ? null : Number(row.refundableRial),
    refundableToman: row.refundableToman == null ? null : Number(row.refundableToman),
    sellerNetRial: row.sellerNetRial == null ? null : Number(row.sellerNetRial),
    record: JSON.parse(JSON.stringify(row.record, wire())),
    inputs: row.inputs
  };
}

// Seller-side lines are the Owner's accounting, so they are projected out of every customer answer. The rule is a
// name test rather than a field list, which means a seller figure added to the engine later stays inside the Owner
// surface without anyone remembering to edit this function. Nothing stored changes: the record in the database, and
// the fingerprint over it, remain complete — so what a customer receives is a reference, not a digest they can
// recompute themselves, and the panel says so by calling it a record id.
const SELLER_KEY = /^(seller|shippingSeller)/;

function projectCustomer(node) {
  if (Array.isArray(node)) return node.map(projectCustomer);
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const key of Object.keys(node)) {
    if (SELLER_KEY.test(key)) continue;
    out[key] = projectCustomer(node[key]);
  }
  return out;
}

// What an anonymous visitor may see about a lot: the fee rules they would be agreeing to and the state of the
// bidding, with no bidder identities and no other customer's numbers. A closed catalog answers 404 like any other
// hidden full-site content, which is decided by the caller. An artwork the Owner has hidden is refused in these same
// words, because a distinct message would turn this route into a way of counting lots the catalog does not name.
async function lotDisclosure(env, productId) {
  let snapshot;
  try {
    snapshot = await auctionSnapshot(env, productId);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) throw new HttpError(404, 'Not found');
    throw error;
  }
  if (snapshot.hidden) throw new HttpError(404, 'Not found');
  const row = await env.DB.prepare('SELECT rules_json FROM auction_tariffs WHERE tariff_id = ?').bind(snapshot.tariffId).first();
  if (!row) throw new HttpError(404, 'Not found');
  const disclosure = asWire(discloseEntryCosts(reviveTariff(JSON.parse(row.rules_json))));
  return {
    productId: snapshot.productId,
    tariffId: snapshot.tariffId,
    auctionState: snapshot.auctionState,
    open: snapshot.open,
    closesAt: snapshot.closesAt,
    bidCount: snapshot.bidCount,
    topBidToman: snapshot.leader ? snapshot.leader.amountToman : null,
    awaitingOwnerDecision: snapshot.awaitingOwnerDecision,
    proposal: snapshot.proposal ? { state: snapshot.proposal.state, amountToman: snapshot.proposal.amountToman, reserveMet: snapshot.proposal.reserveMet } : null,
    disclosure
  };
}

// `guards` is customer-auth.js's own set of primitives, handed in by index.js so the auction routes authenticate,
// verify Origin and CSRF, read the client address and throttle exactly the way the account routes do.
// `options.catalogClosed` is the store mode index.js already read: a closed catalog hides the auction surface from a
// signed-in customer exactly as it hides it from a stranger, and answering before the flag and session checks keeps
// the two indistinguishable.
async function customerAuction(request, env, url, guards, options = {}) {
  if (options.catalogClosed === true) throw new HttpError(404, 'Not found');
  await guards.requireEnabled(env);
  const method = request.method;
  const path = url.pathname.slice('/api/customer/auction'.length);
  const session = await guards.session(request, env);

  if (method === 'GET' && path === '/positions') {
    return json({ positions: (await customerPositions(env, session.customer_id)).map(wirePosition) });
  }
  // The lots the customer may enter or bid on. Without this list the join route would only be reachable by
  // guessing a product id, so the dashboard has no way to offer entry at all.
  if (method === 'GET' && path === '/lots') return json({ lots: await openLots(env, session.customer_id) });
  const lotMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})$/);
  if (lotMatch) {
    if (method !== 'GET') throw new HttpError(404, 'Not found');
    return json(await customerLotView(env, session, idField(lotMatch[1], 'Product id')));
  }
  const joinMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/join$/);
  if (method === 'POST' && joinMatch) {
    await guards.stateChange(request, env);
    await requireOpsEnabled(env, 'auction_participation');
    const productId = idField(joinMatch[1], 'Product id');
    const rateKey = await guards.rateKey(env, 'auction-join', `${session.customer_id}:${productId}`);
    await guards.assertUnlocked(env, rateKey);
    await guards.recordAttempt(env, rateKey, { windowMs: JOIN_RATE.windowMs, limit: JOIN_RATE.limit, lockMs: JOIN_RATE.lockMs });
    const result = await joinAuction(env, { productId, customerId: session.customer_id });
    await audit(env, 'auction.join', 'auction', result.participationId);
    await noticeJoined(env, { productId, customerId: session.customer_id, disclosure: result.disclosure, alreadyJoined: result.replay });
    return json({ joined: { ...result, disclosure: asWire(result.disclosure) } }, result.replay ? 200 : 201);
  }
  const bidMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/bids$/);
  if (method === 'POST' && bidMatch) {
    await guards.stateChange(request, env);
    await requireOpsEnabled(env, 'auction_participation');
    const productId = idField(bidMatch[1], 'Product id');
    const body = await readAuctionJson(request, 4 * 1024);
    const rateKey = await guards.rateKey(env, 'auction-bid', `${session.customer_id}:${productId}`);
    await guards.assertUnlocked(env, rateKey);
    await guards.recordAttempt(env, rateKey, { windowMs: BID_RATE.windowMs, limit: BID_RATE.limit, lockMs: BID_RATE.lockMs });
    const result = await placeBid(env, {
      productId,
      customerId: session.customer_id,
      amountToman: moneyField(body.amountToman, 'Bid'),
      idempotencyKey: opaqueKey(body.idempotencyKey)
    });
    await audit(env, 'auction.bid', 'auction', result.bidId);
    // Only the customer who lost the lead is told, and never the bidder about their own raise. The message carries
    // the new leading amount from the request that just succeeded — no other bidder is named.
    if (result.previousLeaderCustomerId && result.previousLeaderCustomerId !== session.customer_id) {
      await noticeOutbid(env, {
        productId, customerId: result.previousLeaderCustomerId,
        topBidToman: result.amountToman, topBidId: result.bidId
      });
    }
    // A retry that the store recognised as already committed answers 200 with the original bid, so the customer who
    // never saw the first response can press the button again without producing a second bid.
    return json({ bid: result }, result.replayed ? 200 : 201);
  }
  const settlementMatch = path.match(/^\/lots\/([A-Za-z0-9_-]{1,80})\/settlement$/);
  if (method === 'GET' && settlementMatch) {
    const productId = idField(settlementMatch[1], 'Product id');
    const stored = await latestSettlement(env, { productId, customerId: session.customer_id });
    if (!stored) return json({ settlement: null });
    let reconciliation = null;
    try {
      reconciliation = asWire(await reconcileParticipant(env, { productId, customerId: session.customer_id }));
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 500) throw error;
      // A settlement that no longer reproduces from its inputs is a fault to report, never a number to hide: the
      // record is still shown, with the mismatch stated instead of a silent success.
      reconciliation = { balanced: false, status: 'integrity-error', issues: [{ code: 'RECORD_MISMATCH' }] };
    }
    return json({ settlement: projectCustomer(wireSettlement(stored)), reconciliation });
  }
  throw new HttpError(404, 'Not found');
}

const asWire = (value) => JSON.parse(JSON.stringify(value, wire()));

function wirePosition(row) {
  return {
    ...row,
    entryFeePaidToman: Number(row.entryFeePaidToman),
    depositHeldToman: Number(row.depositHeldToman)
  };
}

async function customerLotView(env, session, productId) {
  const shared = await lotDisclosure(env, productId);
  const myBids = (await env.DB.prepare("SELECT id, amount_rial, placed_at, status FROM auction_bids WHERE product_id = ? AND customer_id = ? ORDER BY placed_at DESC LIMIT 20")
    .bind(productId, session.customer_id).all()).results;
  const mine = myBids.length ? myBids[0] : null;
  const position = await env.DB.prepare('SELECT * FROM auction_participation WHERE product_id = ? AND customer_id = ?').bind(productId, session.customer_id).first();
  const settlement = await latestSettlement(env, { productId, customerId: session.customer_id });
  return {
    ...shared,
    you: {
      joined: Boolean(position),
      participationStatus: position ? position.status : null,
      depositStatus: position ? position.deposit_status : null,
      entryFeePaidToman: position ? Number(BigInt(position.entry_fee_rial) / 10n) : 0,
      depositHeldToman: position ? Number(BigInt(position.deposit_rial) / 10n) : 0,
      leading: Boolean(mine && mine.status === 'active'),
      yourTopBidToman: mine ? Number(BigInt(mine.amount_rial) / 10n) : null,
      bidCount: myBids.length
    },
    settlement: settlement ? projectCustomer(wireSettlement(settlement)) : null
  };
}
