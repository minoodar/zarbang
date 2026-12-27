import { HttpError } from './validation.js';
import { randomToken, sha256 } from './security.js';
import { maskEmail } from './masking.js';
import {
  FEE_ENGINE_VERSION, computeSettlement, discloseEntryCosts, fingerprint, reconcileSettlement, reviveTariff, validateTariff
} from './auction-fees.js';

// Persistence for the auction cycle. This module owns reads and writes; it never does arithmetic of its own.
// Every figure a customer or the admin panel is shown comes back from worker/src/auction-fees.js, so the lot
// page, the invoice and the settlement report cannot disagree about what is owed.
//
// Amounts cross the boundary as integer toman (matching products.entry_fee_toman) and are stored as integer
// rial, the same convention as gateway_payments.amount_rial = amount_toman * 10. Nothing is applied to a
// deployed database: these tables exist locally until the Owner approves a migration.

// BigInt only ever leaves this module as JSON here. The engine caps amounts at 4,000,000,000,000 rial, which
// is well inside Number.MAX_SAFE_INTEGER, so the round trip is exact rather than lossy.
const money = () => (key, value) => (typeof value === 'bigint' ? Number(value) : value);
const toToman = (rial) => Number(BigInt(rial) / 10n);

// An idempotency key is the caller's own string, so only its digest is stored. Deduplication works the same — the
// UNIQUE column is deterministic per key — while a read of the ledger or the bid table cannot reveal what a client
// chose to name its request.
const keyHash = async (idempotencyKey) => (idempotencyKey == null ? null : await sha256(String(idempotencyKey)));

function id(prefix) { return `${prefix}-${randomToken(12)}`; }

function must(condition, status, message) {
  if (!condition) throw new HttpError(status, message);
  return condition;
}

// These rules belong to the database, so the write is attempted and its rejection is translated here instead of
// being re-implemented in JavaScript. Left alone, a client-correctable conflict (a replayed key, a second verdict,
// a refund past the deposit) reaches the admin panel as a 500, which reads exactly like a broken build. The
// wording is the schema's own so the two cannot drift apart.
const INTEGRITY_CONFLICTS = [
  [/a recorded owner decision is final/i, 'A recorded owner decision is final; correct it with a new settlement record'],
  [/the proposal behind a decided outcome is immutable/i, 'The proposal behind a decided outcome is immutable'],
  [/cannot be refunded beyond the amount held/i, 'A deposit cannot be refunded beyond the amount held'],
  [/the entry fee is not refundable/i, 'The entry fee is not refundable'],
  [/a resolved payment attempt is final/i, 'This payment attempt is already resolved'],
  [/a payment attempt can only succeed against the captured payment it names/i, 'This payment attempt does not match the payment recorded'],
  [/a failed payment attempt states why it failed/i, 'A failed payment attempt states why it failed'],
  [/records the moment it resolved/i, 'A resolved payment attempt records the moment it resolved'],
  [/cannot be removed from the auction record/i, 'A payment attempt cannot be removed from the auction record'],
  [/UNIQUE constraint failed: settlement_ledger\.idempotency_key_hash/i, 'That idempotency key was already used for a recorded payment']
];

function translate(error) {
  if (error instanceof HttpError) return error;
  const text = String((error && error.message) || '');
  for (const [pattern, message] of INTEGRITY_CONFLICTS) {
    if (pattern.test(text)) return new HttpError(409, message);
  }
  return error;
}

async function writeBatch(env, statements) {
  try {
    return await env.DB.batch(statements);
  } catch (error) {
    throw translate(error);
  }
}

// A replayed idempotency key is not a failure. The Owner who double-clicked "record capture", or a request that
// timed out after the money had already moved, needs to be told the ledger already holds that payment — a 409 reads
// as nothing was written, and the fix a nervous operator reaches for is to record it again under a new key, which is
// exactly the duplicate this column exists to prevent. So the conflict is answered by reading the row back and
// marking it a replay, and the key only stays a conflict when it names a *different* payment, which is a client bug.
// The UNIQUE column remains the guard; this reads after the rejection, so two concurrent retries still cannot both
// write.
async function replayedLedgerRow(env, hash, { productId, customerId, kind, direction }) {
  const prior = await env.DB.prepare('SELECT * FROM settlement_ledger WHERE idempotency_key_hash = ?').bind(hash).first();
  if (!prior) throw new HttpError(409, 'That idempotency key was already used for a recorded payment');
  if (prior.product_id !== productId || prior.customer_id !== customerId || prior.kind !== kind || prior.direction !== direction) {
    throw new HttpError(409, 'That idempotency key was already used for a different recorded payment');
  }
  return {
    replayed: true, kind, direction, amountToman: toToman(prior.amount_rial),
    providerReference: prior.provider_reference ?? null, recordedAt: prior.recorded_at
  };
}

async function writeLedger(env, statements, hash, identity) {
  try {
    await env.DB.batch(statements);
  } catch (error) {
    if (/UNIQUE constraint failed: settlement_ledger\.idempotency_key_hash/i.test(String((error && error.message) || ''))) {
      return replayedLedgerRow(env, hash, identity);
    }
    throw translate(error);
  }
  return null;
}

async function lot(env, productId) {
  return env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first();
}

async function participation(env, productId, customerId) {
  return env.DB.prepare('SELECT * FROM auction_participation WHERE product_id = ? AND customer_id = ?')
    .bind(productId, customerId).first();
}

async function tariffRow(env, tariffId) {
  return env.DB.prepare('SELECT * FROM auction_tariffs WHERE tariff_id = ?').bind(tariffId).first();
}

async function pinnedTariff(env, tariffId) {
  const stored = await tariffRow(env, tariffId);
  must(stored, 409, 'This auction has no published fee rules yet');
  return reviveTariff(JSON.parse(stored.rules_json));
}

export async function publishTariff(env, rules, { now = Date.now(), adminId = null } = {}) {
  const tariffId = rules && rules.tariffId;
  must(typeof tariffId === 'string' && tariffId.length <= 64, 400, 'A tariff needs a short identifier');
  const validated = validateTariff(rules);
  must(!(await tariffRow(env, tariffId)), 409, 'That tariff identifier is already published');
  const record = {
    tariff_id: tariffId,
    rules_json: JSON.stringify(validated, money()),
    fingerprint: await fingerprint(validated),
    created_at: now,
    created_by: adminId,
    retired_at: null
  };
  await env.DB.prepare(`INSERT INTO auction_tariffs(tariff_id, rules_json, fingerprint, created_at, created_by, retired_at)
    VALUES (?, ?, ?, ?, ?, NULL)`).bind(record.tariff_id, record.rules_json, record.fingerprint, record.created_at, record.created_by).run();
  return { tariffId, fingerprint: record.fingerprint, disclosure: discloseEntryCosts(validated) };
}

// A lot may only go live with a tariff attached, so the rules a bidder agrees to exist before they can join.
export async function configureLotAuction(env, { productId, tariffId, minimumBidToman, bidIncrementToman, reservePriceToman, antiSnipeSeconds }, { now = Date.now() } = {}) {
  const current = await lot(env, productId);
  must(current, 404, 'Artwork not found');
  const stored = await tariffRow(env, tariffId);
  must(stored, 404, 'Tariff not found');
  await env.DB.prepare(`UPDATE products SET tariff_id = ?, minimum_bid_toman = ?, bid_increment_toman = ?,
      reserve_price_toman = ?, anti_snipe_seconds = ?, updated_at = ? WHERE id = ?`)
    .bind(tariffId, minimumBidToman ?? null, bidIncrementToman ?? null, reservePriceToman ?? null,
      antiSnipeSeconds ?? 120, now, productId).run();
  return { productId, tariffId };
}

export async function joinAuction(env, { productId, customerId }, { now = Date.now() } = {}) {
  const record = await lot(env, productId);
  must(record, 404, 'Artwork not found');
  // An artwork the Owner has hidden is not an auction anyone may enter by guessing its id. The words are the ones an
  // absent product already gets, so a refused entry says nothing about whether the lot exists.
  must(record.hidden !== 1, 404, 'Artwork not found');
  must(record.tariff_id, 409, 'This auction has no published fee rules yet');
  must(record.status === 'open' && record.auction_state === 'open', 409, 'This auction is not open for entries');
  const existing = await participation(env, productId, customerId);
  if (existing) return { participationId: existing.id, replay: true, disclosure: await disclosureFor(env, record) };
  const participationId = id('part');
  await env.DB.prepare(`INSERT INTO auction_participation(id, product_id, customer_id, tariff_id, status, deposit_status, entry_fee_rial, deposit_rial, joined_at, updated_at)
    VALUES (?, ?, ?, ?, 'pending', 'none', 0, 0, ?, ?)`)
    .bind(participationId, productId, customerId, record.tariff_id, now, now).run();
  return { participationId, replay: false, disclosure: await disclosureFor(env, record) };
}

async function disclosureFor(env, record) {
  return discloseEntryCosts(await pinnedTariff(env, record.tariff_id));
}

// ---------------------------------------------------------------------------
// Payment attempts — the "ناموفق" half of the money cycle (0020)
// ---------------------------------------------------------------------------
//
// A capture says money arrived; an attempt says the Owner went and asked for it. Only the first belongs to
// settlement_ledger, so a failed collection can be recorded without inventing a transaction, and reconcileSettlement()
// never sees a row for money that never moved. 'capture_pending' on the participation row finally has a writer: a
// deposit attempt opens it and resolving the attempt closes it again.
const ATTEMPT_KINDS = ['entry', 'deposit', 'buyer'];

// What may still be gone and collected for one kind. Entry and deposit read the pinned tariff, exactly as a capture
// does; a buyer attempt is bounded by the final invoice the engine issued, because the payable figure belongs to the
// settlement and never to the request. `already` is what is in hand for this kind, so the caller compares
// already + new <= ceiling instead of inventing a subtraction here.
async function collectibleRial(env, joined, kind) {
  if (kind === 'entry' || kind === 'deposit') {
    const tariff = await pinnedTariff(env, joined.tariff_id);
    const column = kind === 'entry' ? 'entry_fee_rial' : 'deposit_rial';
    return { ceiling: kind === 'entry' ? tariff.entryFee.rial : tariff.deposit.rial, already: BigInt(joined[column]), column };
  }
  const invoice = await env.DB.prepare('SELECT buyer_payable_rial FROM settlements WHERE product_id = ? AND customer_id = ? AND final_invoice = 1 ORDER BY created_at DESC, id DESC LIMIT 1')
    .bind(joined.product_id, joined.customer_id).first();
  must(invoice && invoice.buyer_payable_rial != null && Number(invoice.buyer_payable_rial) > 0, 409, 'There is no final invoice to collect for this entry');
  const paid = BigInt((await env.DB.prepare("SELECT COALESCE(SUM(amount_rial), 0) AS total FROM settlement_ledger WHERE product_id = ? AND customer_id = ? AND kind = 'buyer' AND direction = 'capture'")
    .bind(joined.product_id, joined.customer_id).first()).total);
  return { ceiling: BigInt(invoice.buyer_payable_rial) + paid, already: paid, column: null };
}

async function openAttempt(env, { productId, customerId, kind }) {
  return env.DB.prepare("SELECT * FROM auction_payment_attempts WHERE product_id = ? AND customer_id = ? AND kind = ? AND state = 'pending'")
    .bind(productId, customerId, kind).first();
}

// Same shape as the ledger replay above: the key belongs to the caller's request, so a retry answers with the attempt
// that exists, and only a key that names a different payment stays a conflict.
async function replayedAttempt(env, hash, { productId, customerId, kind }) {
  const prior = await env.DB.prepare('SELECT * FROM auction_payment_attempts WHERE idempotency_key_hash = ?').bind(hash).first();
  if (!prior) throw new HttpError(409, 'That idempotency key was already used for another payment attempt');
  if (prior.product_id !== productId || prior.customer_id !== customerId || prior.kind !== kind) {
    throw new HttpError(409, 'That idempotency key was already used for a different payment attempt');
  }
  return { ...storedAttempt(prior), replayed: true };
}

function storedAttempt(row) {
  return {
    attemptId: row.id,
    productId: row.product_id,
    customerId: row.customer_id,
    participationId: row.participation_id,
    kind: row.kind,
    state: row.state,
    amountToman: toToman(row.amount_rial),
    provider: row.provider ?? null,
    providerReference: row.provider_reference ?? null,
    failureReason: row.failure_reason ?? null,
    startedAt: row.started_at,
    resolvedAt: row.resolved_at
  };
}

export async function paymentAttempts(env, { productId, customerId = null }) {
  const statement = customerId == null
    ? env.DB.prepare('SELECT * FROM auction_payment_attempts WHERE product_id = ? ORDER BY started_at DESC, id DESC').bind(productId)
    : env.DB.prepare('SELECT * FROM auction_payment_attempts WHERE product_id = ? AND customer_id = ? ORDER BY started_at DESC, id DESC').bind(productId, customerId);
  return (await statement.all()).results.map(storedAttempt);
}

export async function beginPaymentAttempt(env, { productId, customerId, kind, amountToman, provider = null, providerReference = null, idempotencyKey }, { now = Date.now() } = {}) {
  must(ATTEMPT_KINDS.includes(kind), 400, 'Payment attempt kind must be entry, deposit or buyer');
  const joined = await participation(env, productId, customerId);
  must(joined, 409, 'Join this auction before collecting a payment');
  const rial = BigInt(amountToman) * 10n;
  const hash = await keyHash(idempotencyKey ?? randomToken(16));
  if (await env.DB.prepare('SELECT 1 AS hit FROM auction_payment_attempts WHERE idempotency_key_hash = ?').bind(hash).first()) {
    return replayedAttempt(env, hash, { productId, customerId, kind });
  }
  const { ceiling, already } = await collectibleRial(env, joined, kind);
  must(already + rial <= ceiling, 409, 'This amount is more than what is still collectible for this payment');
  // One open collection per kind. Two pending attempts for the same money is the exact shape of a double charge, and
  // the Owner is told to close the first rather than being handed a second one to forget about.
  const pending = await openAttempt(env, { productId, customerId, kind });
  must(!pending, 409, 'An attempt to collect this payment is already open; resolve it before starting another');
  // 'capture_pending' describes money that is not in hand yet. A deposit already held, credited or returned must not
  // be relabelled as still outstanding, so a deposit attempt is only opened from 'none'.
  if (kind === 'deposit') must(joined.deposit_status === 'none', 409, 'This deposit is already recorded, so it needs no new collection');
  const statements = [env.DB.prepare(`INSERT INTO auction_payment_attempts(id, product_id, customer_id, participation_id, kind, state,
      amount_rial, provider, provider_reference, failure_reason, idempotency_key_hash, started_at, resolved_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL, ?, ?, NULL)`)
    .bind(id('att'), productId, customerId, joined.id, kind, Number(rial), provider, providerReference, hash, now)];
  if (kind === 'deposit') {
    statements.push(env.DB.prepare("UPDATE auction_participation SET deposit_status = 'capture_pending', updated_at = ? WHERE id = ?").bind(now, joined.id));
  }
  try {
    await env.DB.batch(statements);
  } catch (error) {
    if (/UNIQUE constraint failed: auction_payment_attempts\.idempotency_key_hash/i.test(String((error && error.message) || ''))) {
      return replayedAttempt(env, hash, { productId, customerId, kind });
    }
    throw translate(error);
  }
  // The inserted row is read back rather than reconstructed, so the panel is shown what the database holds — including
  // the generated id, which no caller could have guessed.
  const row = await env.DB.prepare('SELECT * FROM auction_payment_attempts WHERE idempotency_key_hash = ?').bind(hash).first();
  return { ...storedAttempt(row), replayed: false };
}

export async function resolvePaymentAttempt(env, { productId, attemptId, outcome, reason = null, providerReference = null }, { now = Date.now() } = {}) {
  const row = await env.DB.prepare('SELECT * FROM auction_payment_attempts WHERE id = ?').bind(attemptId).first();
  // A mismatched lot answers the same way as a missing attempt: the route is scoped to the lot in the URL, and saying
  // which lot really owns an attempt id would make that id worth guessing.
  must(row && (!productId || row.product_id === productId), 404, 'Payment attempt not found');
  must(row.state === 'pending', 409, 'This payment attempt is already resolved');
  // Success is not an act of will here: an attempt closes as succeeded when recordAuctionPayment writes the capture it
  // names, and refuses any other way in. A wrongly reported success would make the ledger and the attempt disagree.
  must(outcome === 'failed' || outcome === 'abandoned', 400, 'A payment attempt is closed as failed or abandoned; a payment that arrived is recorded as a capture');
  const note = outcome === 'failed' ? String(reason || '').trim() : (reason == null ? null : String(reason).trim());
  must(outcome !== 'failed' || note.length >= 3, 400, 'A failed payment attempt states why it failed');
  const statements = [env.DB.prepare('UPDATE auction_payment_attempts SET state = ?, failure_reason = ?, provider_reference = COALESCE(?, provider_reference), resolved_at = ? WHERE id = ?')
    .bind(outcome, note, providerReference ?? null, now, attemptId)];
  // The lot returns to owing nothing collectible only when no other collection is still open for the same money.
  if (row.kind === 'deposit') {
    const others = (await env.DB.prepare("SELECT COUNT(*) AS total FROM auction_payment_attempts WHERE product_id = ? AND customer_id = ? AND kind = 'deposit' AND state = 'pending' AND id <> ?")
      .bind(row.product_id, row.customer_id, attemptId).first()).total;
    if (!Number(others)) {
      statements.push(env.DB.prepare("UPDATE auction_participation SET deposit_status = 'none', updated_at = ? WHERE id = ? AND deposit_status = 'capture_pending'")
        .bind(now, row.participation_id));
    }
  }
  await writeBatch(env, statements);
  return { ...storedAttempt({ ...row, state: outcome, failure_reason: note, resolved_at: now, provider_reference: providerReference ?? row.provider_reference }), replayed: false };
}

// Captures are recorded against the participation row so the engine can credit a deposit it knows was paid,
// and against the ledger so reconciliation has something independent to compare with.
export async function recordAuctionPayment(env, { productId, customerId, kind, amountToman, providerReference = null, idempotencyKey }, { now = Date.now() } = {}) {
  must(['entry', 'deposit', 'buyer'].includes(kind), 400, 'Payment kind must be entry, deposit or buyer');
  const joined = await participation(env, productId, customerId);
  must(joined, 409, 'Join this auction before paying');
  const rial = BigInt(amountToman) * 10n;
  const hash = await keyHash(idempotencyKey ?? randomToken(16));
  // The key is looked up before the tariff ceiling is applied, because a retry of a capture that already landed would
  // otherwise be rejected as "exceeds the amount fixed by the tariff" — a true statement about a second payment and a
  // false answer about the request. The UNIQUE column stays the real guard against two concurrent retries.
  if (await env.DB.prepare('SELECT 1 AS hit FROM settlement_ledger WHERE idempotency_key_hash = ?').bind(hash).first()) {
    return replayedLedgerRow(env, hash, { productId, customerId, kind, direction: 'capture' });
  }
  if (kind !== 'buyer') {
    const tariff = await pinnedTariff(env, joined.tariff_id);
    const column = kind === 'entry' ? 'entry_fee_rial' : 'deposit_rial';
    const ceiling = kind === 'entry' ? tariff.entryFee.rial : tariff.deposit.rial;
    must(BigInt(joined[column]) + rial <= ceiling, 409, 'This payment would exceed the amount fixed by the pinned tariff');
  }
  const statements = [
    env.DB.prepare(`INSERT INTO settlement_ledger(id, product_id, customer_id, kind, direction, amount_rial, provider_reference, idempotency_key_hash, recorded_at)
      VALUES (?, ?, ?, ?, 'capture', ?, ?, ?, ?)`)
      .bind(id('led'), productId, customerId, kind, Number(rial), providerReference, hash, now)
  ];
  if (kind !== 'buyer') {
    const column = kind === 'entry' ? 'entry_fee_rial' : 'deposit_rial';
    statements.push(env.DB.prepare(`UPDATE auction_participation SET ${column} = ${column} + ?, updated_at = ? WHERE id = ?`)
      .bind(Number(rial), now, joined.id));
  }
  if (kind === 'deposit') {
    statements.push(env.DB.prepare("UPDATE auction_participation SET deposit_status = 'held', status = 'active', updated_at = ? WHERE id = ?").bind(now, joined.id));
  }
  // A collection opened under this same key closes with the money it asked for. A different amount is a different
  // collection, so the attempt stays open for the Owner to resolve rather than being relabelled, and 0020 refuses a
  // success flag the ledger cannot point at. The ledger INSERT is earlier in the batch so the trigger can see it.
  const attempt = await env.DB.prepare("SELECT id, amount_rial FROM auction_payment_attempts WHERE idempotency_key_hash = ? AND state = 'pending'")
    .bind(hash).first();
  if (attempt && BigInt(attempt.amount_rial) === rial) {
    statements.push(env.DB.prepare("UPDATE auction_payment_attempts SET state = 'succeeded', resolved_at = ? WHERE id = ?").bind(now, attempt.id));
  }
  const replay = await writeLedger(env, statements, hash, { productId, customerId, kind, direction: 'capture' });
  if (replay) return replay;
  return { recorded: true, replayed: false, kind, amountToman };
}

export async function leaderBid(env, productId) {
  return env.DB.prepare("SELECT * FROM auction_bids WHERE product_id = ? AND status = 'active' ORDER BY amount_rial DESC LIMIT 1").bind(productId).first();
}

export async function listTariffs(env) {
  const rows = (await env.DB.prepare('SELECT tariff_id, fingerprint, created_at, created_by, retired_at FROM auction_tariffs ORDER BY created_at DESC, tariff_id DESC').all()).results;
  return rows.map((row) => ({ tariffId: row.tariff_id, fingerprint: row.fingerprint, createdAt: row.created_at, retiredAt: row.retired_at }));
}

export async function retireTariff(env, { tariffId }, { now = Date.now() } = {}) {
  const stored = await tariffRow(env, tariffId);
  must(stored, 404, 'Tariff not found');
  must(stored.retired_at == null, 409, 'That tariff is already retired');
  await env.DB.prepare('UPDATE auction_tariffs SET retired_at = ? WHERE tariff_id = ?').bind(now, tariffId).run();
  return { tariffId, retiredAt: now };
}

// A lot goes live only with a tariff attached and a real closing time, so nobody can bid against rules that do
// not exist or in an auction that never ends. Ending a lot is closeAndPropose; there is no reverse transition,
// because bidders rely on the state they were shown.
export async function openLot(env, { productId }, { now = Date.now() } = {}) {
  const record = await lot(env, productId);
  must(record, 404, 'Artwork not found');
  must(record.tariff_id, 409, 'This auction has no published fee rules yet');
  must(record.auction_state === 'draft' || record.auction_state === 'scheduled', 409, 'This auction has already opened or ended');
  must(record.closes_at != null && record.closes_at > now, 409, 'Set a closing time in the future before opening the auction');
  await env.DB.prepare("UPDATE products SET auction_state = 'open', updated_at = ? WHERE id = ?").bind(now, productId).run();
  return { productId, auctionState: 'open', closesAt: record.closes_at };
}

// A contact address is shown to the Owner in one of two shapes: masked, wherever a list only has to tell people apart,
// and whole behind the audited reveal. The masked shape lives in masking.js because the customer account surface has
// to hide an address the same way, and two definitions of "masked" is two things to keep honest.

// The list deliberately carries no column that could hold a whole address. Reaching one is a separate, named act.
export async function participants(env, productId) {
  const rows = (await env.DB.prepare(`SELECT p.*, c.email_normalized, c.display_name FROM auction_participation p
    JOIN customers c ON c.id = p.customer_id WHERE p.product_id = ? ORDER BY p.joined_at, p.id`).bind(productId).all()).results;
  return rows.map((row) => ({
    participationId: row.id,
    customerId: row.customer_id,
    emailMasked: maskEmail(row.email_normalized),
    displayName: row.display_name || null,
    tariffId: row.tariff_id,
    status: row.status,
    depositStatus: row.deposit_status,
    entryFeeToman: toToman(row.entry_fee_rial),
    depositToman: toToman(row.deposit_rial),
    joinedAt: row.joined_at
  }));
}

// The one route that returns a whole address. It is a named act rather than a column of the list: the Owner has to
// ask for one participant at a time, the call is audited (audit_log holds an opaque id and no personal data, so the
// address itself never reaches the audit trail), and nothing on a refresh path carries it.
export async function participantContact(env, { productId, customerId }) {
  const row = await env.DB.prepare(`SELECT c.email_normalized AS email, p.id AS participation_id FROM auction_participation p
    JOIN customers c ON c.id = p.customer_id WHERE p.product_id = ? AND p.customer_id = ?`).bind(productId, customerId).first();
  must(row, 404, 'This customer has no entry in this auction');
  return { customerId, participationId: row.participation_id, email: row.email };
}

export async function bidHistory(env, productId, { limit = 50 } = {}) {
  const rows = (await env.DB.prepare('SELECT * FROM auction_bids WHERE product_id = ? ORDER BY placed_at DESC, id DESC LIMIT ?').bind(productId, limit).all()).results;
  return rows.map((row) => ({
    bidId: row.id, customerId: row.customer_id, amountToman: toToman(row.amount_rial),
    status: row.status, placedAt: row.placed_at, closesAtOverridden: row.closes_at_overridden
  }));
}

export async function settlementHistory(env, { productId, customerId }) {
  const rows = (await env.DB.prepare('SELECT * FROM settlements WHERE product_id = ? AND customer_id = ? ORDER BY created_at DESC, id DESC').bind(productId, customerId).all()).results;
  return rows.map(storedSettlement);
}

export async function latestSettlement(env, { productId, customerId }) {
  const row = await env.DB.prepare('SELECT * FROM settlements WHERE product_id = ? AND customer_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').bind(productId, customerId).first();
  return row ? storedSettlement(row) : null;
}

// The stored record is returned as written, with its fingerprint, so a caller can verify it rather than re-derive
// a total. Amounts come back as BigInt rial, exactly as the engine produced them.
function storedSettlement(row) {
  const record = JSON.parse(row.record_json);
  const big = (value) => (value == null ? null : BigInt(value));
  return {
    settlementId: row.id,
    productId: row.product_id,
    customerId: row.customer_id,
    tariffId: row.tariff_id,
    engineVersion: row.engine_version,
    stage: row.stage,
    createdAt: row.created_at,
    fingerprint: row.record_fingerprint,
    inputs: JSON.parse(row.inputs_json),
    record,
    buyerPayableRial: big(row.buyer_payable_rial),
    buyerPayableToman: big(row.buyer_payable_rial) == null ? null : BigInt(toToman(row.buyer_payable_rial)),
    refundableRial: big(row.refundable_rial),
    refundableToman: big(row.refundable_rial) == null ? null : BigInt(toToman(row.refundable_rial)),
    sellerNetRial: big(row.seller_net_rial),
    finalInvoiceIssued: row.final_invoice === 1
  };
}

export async function ledgerRows(env, { productId, customerId = null }) {
  const statement = customerId == null
    ? env.DB.prepare('SELECT * FROM settlement_ledger WHERE product_id = ? ORDER BY recorded_at, id').bind(productId)
    : env.DB.prepare('SELECT * FROM settlement_ledger WHERE product_id = ? AND customer_id = ? ORDER BY recorded_at, id').bind(productId, customerId);
  const rows = (await statement.all()).results;
  return rows.map((row) => ({
    ledgerId: row.id, customerId: row.customer_id, kind: row.kind, direction: row.direction,
    amountRial: BigInt(row.amount_rial), providerReference: row.provider_reference, recordedAt: row.recorded_at
  }));
}

// Everything one customer can see about their own standing across every lot they entered. No other bidder and no
// other customer's figures appear here.
export async function customerPositions(env, customerId) {
  const rows = (await env.DB.prepare(`SELECT p.*, pr.title, pr.auction_state, pr.status AS catalog_status, pr.closes_at,
      pr.minimum_bid_toman, pr.base_price_toman, pr.bid_increment_toman,
      r.state AS outcome_state, r.decided_at FROM auction_participation p
    JOIN products pr ON pr.id = p.product_id LEFT JOIN auction_results r ON r.product_id = p.product_id
    WHERE p.customer_id = ? ORDER BY p.joined_at DESC`).bind(customerId).all()).results;
  const bids = (await env.DB.prepare("SELECT product_id, amount_rial FROM auction_bids WHERE customer_id = ? AND status = 'active'").bind(customerId).all()).results;
  const leading = new Set(bids.map((row) => row.product_id));
  return rows.map((row) => ({
    productId: row.product_id,
    title: row.title,
    auctionState: row.auction_state,
    catalogStatus: row.catalog_status,
    closesAt: row.closes_at,
    // The floor and the step travel with the position so an entered customer can bid from the list they are looking
    // at; the server re-checks both, so a stale figure here can only mislead the hint, never the outcome.
    minimumBidToman: row.minimum_bid_toman == null ? row.base_price_toman : row.minimum_bid_toman,
    bidIncrementToman: row.bid_increment_toman,
    outcomeState: row.outcome_state,
    decidedAt: row.decided_at,
    participationStatus: row.status,
    depositStatus: row.deposit_status,
    entryFeePaidToman: toToman(row.entry_fee_rial),
    depositHeldToman: toToman(row.deposit_rial),
    isLeader: leading.has(row.product_id),
    tariffId: row.tariff_id
  }));
}

// The lots a signed-in customer may act on: opened by the Owner, not hidden, and still accepting bidding. The
// filter is in the query rather than in the browser, so a draft or retired lot cannot be reached by guessing an id.
// The leading amount is stated without its owner — the public disclosure already publishes the figure — and
// `isLeader` is the only fact about another bidder that ever crosses, as a boolean about the caller.
export async function openLots(env, customerId, { now = Date.now() } = {}) {
  const rows = (await env.DB.prepare(`SELECT p.id, p.title, p.auction_state, p.closes_at, p.minimum_bid_toman,
      p.base_price_toman, p.bid_increment_toman, p.tariff_id,
      (SELECT COUNT(*) FROM auction_bids b WHERE b.product_id = p.id) AS bid_count,
      (SELECT b.amount_rial FROM auction_bids b WHERE b.product_id = p.id AND b.status = 'active') AS top_bid_rial,
      (SELECT b.customer_id FROM auction_bids b WHERE b.product_id = p.id AND b.status = 'active') AS leader_customer_id,
      part.status AS participation_status, part.deposit_status
    FROM products p LEFT JOIN auction_participation part ON part.product_id = p.id AND part.customer_id = ?
    WHERE p.auction_state = 'open' AND p.hidden = 0 AND (p.closes_at IS NULL OR p.closes_at > ?)
    ORDER BY (p.closes_at IS NULL), p.closes_at, p.id`).bind(customerId, now).all()).results;
  return rows.map((row) => ({
    productId: row.id,
    title: row.title,
    auctionState: row.auction_state,
    closesAt: row.closes_at,
    minimumBidToman: row.minimum_bid_toman == null ? row.base_price_toman : row.minimum_bid_toman,
    bidIncrementToman: row.bid_increment_toman,
    tariffId: row.tariff_id,
    bidCount: Number(row.bid_count),
    topBidToman: row.top_bid_rial == null ? null : toToman(row.top_bid_rial),
    isLeader: row.leader_customer_id === customerId,
    joined: Boolean(row.participation_status),
    participationStatus: row.participation_status || null,
    depositStatus: row.deposit_status || null
  }));
}

export async function placeBid(env, { productId, customerId, amountToman, idempotencyKey = null }, { now = Date.now() } = {}) {
  const record = await lot(env, productId);
  must(record, 404, 'Artwork not found');
  // A retry of a request this server already committed has to return that committed bid, not a second row and not a
  // constraint error. The lookup therefore runs before the state checks: a bid accepted moments ago stays accepted
  // even when the lot closed in the interval the customer never saw the answer. Keys are scoped to the lot and to
  // the customer, so one account cannot probe whether another account already used a string.
  if (idempotencyKey) {
    const prior = await env.DB.prepare('SELECT id, amount_rial, status, customer_id FROM auction_bids WHERE product_id = ? AND idempotency_hash = ?')
      .bind(productId, await keyHash(idempotencyKey)).first();
    if (prior) {
      must(prior.customer_id === customerId, 409, 'This bid reference belongs to another account');
      return {
        bidId: prior.id, amountToman: toToman(prior.amount_rial), leader: prior.status === 'active', replayed: true,
        previousLeaderId: null, previousLeaderCustomerId: null, closesAtExtended: null
      };
    }
  }
  must(record.auction_state === 'open', 409, 'This auction is not accepting bids');
  must(record.closes_at == null || record.closes_at > now, 409, 'This auction has closed for bidding');
  // Visibility is checked after the replay lookup above, so a bid this server already committed stays committed, but
  // before any money rule: an artwork the Owner has hidden takes no new bids, even from an entry made while it showed.
  must(record.hidden !== 1, 404, 'Artwork not found');
  const joined = await participation(env, productId, customerId);
  must(joined && joined.status === 'active', 409, 'An active entry with a held deposit is required to bid');
  const amount = BigInt(amountToman) * 10n;
  const floor = BigInt(record.minimum_bid_toman ?? record.base_price_toman ?? 0) * 10n;
  must(amount >= floor, 400, 'A bid must reach the minimum bid for this auction');
  const leader = await leaderBid(env, productId);
  const increment = BigInt(record.bid_increment_toman ?? 0) * 10n;
  if (leader) {
    const leaderAmount = BigInt(leader.amount_rial);
    // Raising one's own bid is allowed and stays the leader; anyone else must clear it by the increment.
    must(leader.customer_id !== customerId || amount > leaderAmount, 400, 'Raise your bid above your current bid');
    must(leader.customer_id === customerId || amount >= leaderAmount + increment, 400, 'A bid must exceed the current bid by the increment');
  }
  const bidId = id('bid');
  const snipeWindow = BigInt(Math.max(0, record.anti_snipe_seconds ?? 0)) * 1000n;
  const closesAt = record.closes_at == null ? null : BigInt(record.closes_at);
  // A bid inside the window guarantees the remaining time instead of shifting a fixed deadline: the lot stays
  // open for anti_snipe_seconds from this instant. Whether the window should instead push a fixed close time is
  // an operating choice for the Owner; the value is reported so a later change is visible in the record.
  const extended = closesAt != null && snipeWindow > 0n && closesAt - BigInt(now) <= snipeWindow ? BigInt(now) + snipeWindow : null;
  const statements = [];
  if (leader) statements.push(env.DB.prepare("UPDATE auction_bids SET status = 'outbid' WHERE id = ? AND status = 'active'").bind(leader.id));
  statements.push(env.DB.prepare(`INSERT INTO auction_bids(id, product_id, customer_id, participation_id, amount_rial, status, placed_at, closes_at_overridden, idempotency_hash)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`)
    .bind(bidId, productId, customerId, joined.id, Number(amount), now, extended == null ? null : Number(extended), await keyHash(idempotencyKey)));
  if (extended != null) statements.push(env.DB.prepare('UPDATE products SET closes_at = ?, updated_at = ? WHERE id = ?').bind(Number(extended), now, productId));
  await env.DB.batch(statements);
  return { bidId, amountToman, leader: true, previousLeaderId: leader ? leader.id : null,
    previousLeaderCustomerId: leader ? leader.customer_id : null, closesAtExtended: extended == null ? null : Number(extended) };
}

// Ending a lot only proposes the top bidder. The Owner makes the decision; this function never confirms.
export async function closeAndPropose(env, { productId }, { now = Date.now() } = {}) {
  const record = await lot(env, productId);
  must(record, 404, 'Artwork not found');
  // Closing is a one-way door with a proposal behind it. Re-closing an already-closed lot must not silently
  // re-propose from whatever the ledger says now, so it is refused instead; the Owner reviews the existing proposal.
  must(record.auction_state === 'open', 409, 'This auction is not open, so there is nothing to close');
  const leader = await leaderBid(env, productId);
  if (!leader) {
    await env.DB.batch([
      env.DB.prepare("UPDATE products SET auction_state = 'closed', status = 'ended', updated_at = ? WHERE id = ?").bind(now, productId),
      env.DB.prepare("UPDATE auction_bids SET status = 'void' WHERE product_id = ? AND status = 'active'").bind(productId)
    ]);
    return { state: 'closed', proposed: null };
  }
  const reserve = record.reserve_price_toman == null ? null : BigInt(record.reserve_price_toman) * 10n;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO auction_results(product_id, state, proposed_bid_id, proposed_customer_id, proposed_amount_rial, proposed_at, decided_at, decision_note, reserve_met, revision)
      VALUES (?, 'awaiting_owner_decision', ?, ?, ?, ?, NULL, NULL, ?, 1)`)
      .bind(productId, leader.id, leader.customer_id, leader.amount_rial, now, reserve == null ? null : (BigInt(leader.amount_rial) >= reserve ? 1 : 0)),
    env.DB.prepare("UPDATE products SET auction_state = 'awaiting_owner_decision', status = 'ended', updated_at = ? WHERE id = ?").bind(now, productId)
  ]);
  return { state: 'awaiting_owner_decision', proposed: { bidId: leader.id, customerId: leader.customer_id, amountToman: toToman(leader.amount_rial), reserveMet: reserve == null ? null : BigInt(leader.amount_rial) >= reserve } };
}

export async function decideAuction(env, { productId, decision, note = null }, { now = Date.now() } = {}) {
  const map = { confirm: 'confirmed', reject: 'rejected', cancel: 'cancelled', default: 'defaulted' };
  const state = map[decision];
  must(state, 400, 'Decision must be confirm, reject, cancel or default');
  const result = await env.DB.prepare('SELECT * FROM auction_results WHERE product_id = ?').bind(productId).first();
  must(result, 409, 'No winner has been proposed for this auction yet');
  await writeBatch(env, [
    env.DB.prepare('UPDATE auction_results SET state = ?, decided_at = ?, decision_note = ? WHERE product_id = ?').bind(state, now, note, productId),
    env.DB.prepare('UPDATE products SET auction_state = ?, updated_at = ? WHERE id = ?').bind(state, now, productId)
  ]);
  return { state, decidedAt: now };
}

function stageFor(result, customerId) {
  if (!result) return 'open';
  if (result.state === 'awaiting_owner_decision') return customerId === result.proposed_customer_id ? 'proposed' : 'not-winner';
  if (result.state === 'confirmed') return customerId === result.proposed_customer_id ? 'confirmed' : 'not-winner';
  return result.state;
}

// The stored settlement is the engine's own output, re-derivable from inputs_json. Nothing here recomputes a
// total from the row, so a tampered record cannot become the number a customer is charged.
export async function settleParticipant(env, { productId, customerId, discount = null }, { now = Date.now() } = {}) {
  const record = await lot(env, productId);
  must(record, 404, 'Artwork not found');
  const joined = await participation(env, productId, customerId);
  must(joined, 409, 'This customer has no entry in this auction');
  const tariff = await pinnedTariff(env, joined.tariff_id);
  const result = await env.DB.prepare('SELECT * FROM auction_results WHERE product_id = ?').bind(productId).first();
  const stage = stageFor(result, customerId);
  const ledger = (await env.DB.prepare('SELECT * FROM settlement_ledger WHERE product_id = ? AND customer_id = ?').bind(productId, customerId).all()).results;
  const buyerRial = ledger.filter((row) => row.kind === 'buyer' && row.direction === 'capture')
    .reduce((sum, row) => sum + BigInt(row.amount_rial), 0n);
  const outcome = { stage };
  if (result) {
    // One hammer price per lot: the proposed winning bid. Everyone in the lot is settled against the same figure.
    outcome.hammerPriceRial = result.proposed_amount_rial;
    if (result.decided_at != null) outcome.ownerDecisionAt = new Date(result.decided_at).toISOString();
  }
  const paid = { entryFeeRial: joined.entry_fee_rial, depositRial: joined.deposit_rial, buyerRial: Number(buyerRial) };
  const settlement = computeSettlement({ tariff, outcome, paid, discount });
  const canonical = JSON.parse(JSON.stringify(settlement, money()));
  const inputs = { tariffId: tariff.tariffId, outcome, paid, discount: discount ?? null };
  const settlementId = id('set');
  const stamp = await fingerprint(settlement);
  // The partial UNIQUE index in 0013 allows recalculating a settlement but forbids a second final invoice for the
  // same customer and lot. Refusing here turns that constraint into a message the admin panel can show, instead of a
  // constraint failure surfacing as an unknown error after the work has already been done.
  if (settlement.finalInvoiceIssued) {
    const billed = await env.DB.prepare('SELECT id FROM settlements WHERE product_id = ? AND customer_id = ? AND final_invoice = 1 LIMIT 1')
      .bind(productId, customerId).first();
    must(!billed, 409, 'A final invoice was already issued for this customer in this auction');
  }
  // The winner's deposit stops being money held and becomes money applied to the invoice, in the same write as the
  // record that applied it. Nothing is added to the ledger: a credit moves no money, and booking it as a refund would
  // report a payout the gateway never made.
  const credit = settlement.lines.depositCreditRial;
  const creditApplied = settlement.finalInvoiceIssued === true && credit != null && credit > 0n && joined.deposit_status === 'held';
  const statements = [env.DB.prepare(`INSERT INTO settlements(id, product_id, customer_id, participation_id, tariff_id, engine_version, stage, inputs_json, record_json, record_fingerprint, buyer_payable_rial, refundable_rial, seller_net_rial, final_invoice, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(settlementId, productId, customerId, joined.id, tariff.tariffId, FEE_ENGINE_VERSION, settlement.stage,
      JSON.stringify(inputs, money()), JSON.stringify(canonical, money()), await fingerprint(settlement),
      settlement.buyerPayableRial == null ? null : Number(settlement.buyerPayableRial),
      settlement.refundableRial == null ? null : Number(settlement.refundableRial),
      settlement.sellerNetRial == null ? null : Number(settlement.sellerNetRial),
      settlement.finalInvoiceIssued ? 1 : 0, now)];
  if (creditApplied) statements.push(env.DB.prepare("UPDATE auction_participation SET deposit_status = 'credited', updated_at = ? WHERE id = ?").bind(now, joined.id));
  await writeBatch(env, statements);
  return { settlementId, creditApplied, ...settlement, fingerprint: stamp };
}

export async function recordRefund(env, { productId, customerId, amountToman, providerReference = null, idempotencyKey }, { now = Date.now() } = {}) {
  const joined = await participation(env, productId, customerId);
  must(joined, 409, 'This customer has no entry in this auction');
  // A refund may only return money that was actually captured. An entry with no deposit, or one whose capture the
  // Owner has not recorded yet, has nothing to hand back, and a ledger row for it would be a false payment.
  must(joined.deposit_status !== 'none' && joined.deposit_status !== 'capture_pending', 409, 'There is no captured deposit to refund for this entry');
  const rial = BigInt(amountToman) * 10n;
  const hash = await keyHash(idempotencyKey ?? randomToken(16));
  // Once a final invoice has absorbed part of the deposit, the settlement's own refundable figure is the ceiling, not
  // the raw amount captured. Without this the credited part could be paid back a second time and the ledger would show
  // more returned than the customer ever had outstanding. 0013 keeps the outer bound for every other case.
  const invoiced = await env.DB.prepare('SELECT refundable_rial FROM settlements WHERE product_id = ? AND customer_id = ? AND final_invoice = 1 ORDER BY created_at DESC, id DESC LIMIT 1')
    .bind(productId, customerId).first();
  const ceiling = BigInt(invoiced?.refundable_rial ?? joined.deposit_rial);
  const returned = async () => BigInt((await env.DB.prepare("SELECT COALESCE(SUM(amount_rial), 0) AS total FROM settlement_ledger WHERE product_id = ? AND customer_id = ? AND kind = 'deposit' AND direction = 'refund'")
    .bind(productId, customerId).first()).total);
  // Same reason as the capture: a retry of a refund that already landed must not be refused for breaching a ceiling
  // that the first refund is now part of. The answer keeps the shape the panel already reads, plus the replay flag.
  if (await env.DB.prepare('SELECT 1 AS hit FROM settlement_ledger WHERE idempotency_key_hash = ?').bind(hash).first()) {
    const replay = await replayedLedgerRow(env, hash, { productId, customerId, kind: 'deposit', direction: 'refund' });
    return { refundedToman: replay.amountToman, fullyRefunded: (await returned()) >= ceiling, replayed: true };
  }
  const already = await returned();
  if (invoiced && invoiced.refundable_rial != null) {
    const remaining = BigInt(invoiced.refundable_rial) - already;
    must(rial <= remaining, 409, remaining <= 0n
      ? 'This deposit was applied to the final invoice, so nothing is left to refund'
      : `Only ${toToman(remaining)} toman of this deposit is still refundable after the invoice credit`);
  }
  const fullyRefunded = already + rial >= ceiling;
  const nextStatus = fullyRefunded ? 'refunded' : joined.deposit_status;
  const replay = await writeLedger(env, [
    env.DB.prepare(`INSERT INTO settlement_ledger(id, product_id, customer_id, kind, direction, amount_rial, provider_reference, idempotency_key_hash, recorded_at)
      VALUES (?, ?, ?, 'deposit', 'refund', ?, ?, ?, ?)`)
      .bind(id('led'), productId, customerId, Number(rial), providerReference, hash, now),
    env.DB.prepare("UPDATE auction_participation SET deposit_status = ?, updated_at = ? WHERE id = ?")
      .bind(nextStatus, now, joined.id)
  ], hash, { productId, customerId, kind: 'deposit', direction: 'refund' });
  if (replay) return { refundedToman: replay.amountToman, fullyRefunded: (await returned()) >= ceiling, replayed: true };
  return { refundedToman: amountToman, fullyRefunded, replayed: false };
}

export async function reconcileParticipant(env, { productId, customerId }) {
  const stored = (await env.DB.prepare('SELECT * FROM settlements WHERE product_id = ? AND customer_id = ? ORDER BY created_at DESC, id DESC LIMIT 1').bind(productId, customerId).first());
  must(stored, 409, 'No settlement has been recorded for this customer in this auction');
  const joined = await participation(env, productId, customerId);
  const ledger = (await env.DB.prepare('SELECT * FROM settlement_ledger WHERE product_id = ? AND customer_id = ?').bind(productId, customerId).all()).results;
  const inputs = JSON.parse(stored.inputs_json);
  const recomputed = computeSettlement({
    tariff: await pinnedTariff(env, stored.tariff_id),
    outcome: inputs.outcome,
    paid: inputs.paid,
    discount: inputs.discount
  });
  if (await fingerprint(recomputed) !== stored.record_fingerprint
    || JSON.stringify(JSON.parse(JSON.stringify(recomputed, money())), money()) !== stored.record_json) {
    throw new HttpError(500, 'Recorded settlement does not match its inputs');
  }
  const result = reconcileSettlement({ settlement: recomputed, transactions: ledger.map((row) => ({ id: row.id, kind: row.kind, direction: row.direction, rial: row.amount_rial })) });
  // The ledger alone cannot say whether the deposit row agrees with the invoice: a winner whose deposit was applied
  // still shows a single capture, and the only wrong answer is that the money is "held" or "refunded". Reconciliation
  // reports that disagreement rather than returning a clean balance for a pair that contradicts itself.
  const credit = recomputed.lines.depositCreditRial;
  if (!recomputed.finalInvoiceIssued || credit == null || credit === 0n) return result;
  const owed = recomputed.refundableRial ?? 0n;
  const refunded = ledger.filter((row) => row.kind === 'deposit' && row.direction === 'refund')
    .reduce((sum, row) => sum + BigInt(row.amount_rial), 0n);
  const expected = owed > 0n && refunded >= owed ? 'refunded' : 'credited';
  const actual = joined ? joined.deposit_status : null;
  if (actual === expected) return result;
  return Object.freeze({
    ...result,
    balanced: false,
    issues: Object.freeze([...result.issues, {
      code: 'DEPOSIT_CREDIT_NOT_REFLECTED', creditRial: credit, refundedRial: refunded,
      depositStatus: actual, expectedStatus: expected
    }])
  });
}

export async function auctionSnapshot(env, productId, { now = Date.now() } = {}) {
  const record = await lot(env, productId);
  must(record, 404, 'Artwork not found');
  const leader = await leaderBid(env, productId);
  const result = await env.DB.prepare('SELECT * FROM auction_results WHERE product_id = ?').bind(productId).first();
  const bidCount = (await env.DB.prepare('SELECT COUNT(*) AS total FROM auction_bids WHERE product_id = ?').bind(productId).first()).total;
  return {
    productId,
    auctionState: record.auction_state,
    closesAt: record.closes_at,
    open: record.auction_state === 'open' && (record.closes_at == null || record.closes_at > now),
    biddingClosed: record.closes_at != null && record.closes_at <= now,
    leader: leader ? { customerId: leader.customer_id, amountToman: toToman(leader.amount_rial), placedAt: leader.placed_at } : null,
    bidCount,
    proposal: result ? {
      state: result.state,
      customerId: result.proposed_customer_id,
      amountToman: toToman(result.proposed_amount_rial),
      proposedAt: result.proposed_at,
      decidedAt: result.decided_at,
      reserveMet: result.reserve_met
    } : null,
    awaitingOwnerDecision: result ? result.state === 'awaiting_owner_decision' : false,
    tariffId: record.tariff_id,
    // The Owner's own form for this lot. minimum_bid_toman is stated as the floor the bid rule actually uses — the
    // same fallback placeBid applies — so re-saving what the panel shows cannot change the effective minimum. The
    // reserve is the Owner's confidence value and never crosses to a bidder: lotDisclosure projects its own keys.
    minimumBidToman: record.minimum_bid_toman == null ? record.base_price_toman : record.minimum_bid_toman,
    bidIncrementToman: record.bid_increment_toman,
    reservePriceToman: record.reserve_price_toman,
    antiSnipeSeconds: record.anti_snipe_seconds,
    hidden: record.hidden === 1
  };
}
