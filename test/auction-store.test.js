import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteD1 } from '../scripts/lib/sqlite-d1.mjs';
import { FEE_ENGINE_VERSION } from '../worker/src/auction-fees.js';
import {
  auctionSnapshot, beginPaymentAttempt, closeAndPropose, configureLotAuction, decideAuction, joinAuction, leaderBid,
  placeBid, publishTariff, paymentAttempts, reconcileParticipant, recordAuctionPayment, recordRefund,
  resolvePaymentAttempt, settleParticipant
} from '../worker/src/auction-store.js';

// The auction cycle end to end against a real SQLite database: a tariff is published and pinned at join time,
// a deposit unlocks bidding, the top bidder is only ever *proposed*, the Owner decides, and the settlement that
// follows is the fee engine's own arithmetic re-derivable from stored inputs. This is local evidence only — no
// migration has been applied to a deployed database.

const storeUrl = new URL('../worker/migrations/store/', import.meta.url);
const storeSql = await Promise.all((await readdir(storeUrl)).filter((name) => name.endsWith('.sql')).sort()
  .map(async (name) => readFile(new URL(name, storeUrl), 'utf8')));

const START = 1_700_000_000_000;
const HOUR = 3_600_000;
const HAMMER_TOMAN = 20_000_000;

function rules(overrides = {}) {
  return {
    tariffId: 'tariff-2026-1',
    entryFeeToman: 500_000,
    depositToman: 2_000_000,
    buyerFee: { mode: 'flat', toman: 300_000 },
    sellerFee: { mode: 'none' },
    shipping: { payer: 'none' },
    ...overrides
  };
}

async function harness({ tariff = rules(), lot: lotOverrides = {} } = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const sql of storeSql) db.exec(sql);
  const env = { DB: createSqliteD1(db) };
  db.prepare(`INSERT INTO products(id, slug, title, description, specs_json, artwork_key, base_price_toman, entry_fee_toman,
    opens_at, closes_at, status, hidden, display_order, created_at, updated_at)
    VALUES ('lot-1', 'lot-1', 'Canvas no.1', '', '[]', 'art-orbit', 10000000, 500000, ?, ?, 'open', 0, 0, ?, ?)`)
    .run(START - HOUR, START + 24 * HOUR, START, START);
  ['alice', 'bob'].forEach((name) => {
    db.prepare(`INSERT INTO customers(id, email_normalized, password_hash, status, created_at, updated_at, last_login_at,
      email_verified_at, terms_accepted_at, terms_version)
      VALUES (?, ?, 'hash', 'active', ?, ?, NULL, ?, ?, 'zarbang-terms-v1')`)
      .run(name, `${name}@example.test`, START, START, START, START);
  });
  await publishTariff(env, tariff, { now: START });
  await configureLotAuction(env, { productId: 'lot-1', tariffId: tariff.tariffId, minimumBidToman: 10_000_000, bidIncrementToman: 500_000, reservePriceToman: 15_000_000, antiSnipeSeconds: 120 }, { now: START });
  db.prepare("UPDATE products SET auction_state = 'open' WHERE id = 'lot-1'").run();
  return { db, env };
}

const asError = async (fn) => {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  return null;
};

async function enter(env, customerId, { deposit = true, now = START } = {}) {
  await joinAuction(env, { productId: 'lot-1', customerId }, { now });
  await recordAuctionPayment(env, { productId: 'lot-1', customerId, kind: 'entry', amountToman: 500_000, idempotencyKey: `entry-${customerId}` }, { now });
  if (deposit) await recordAuctionPayment(env, { productId: 'lot-1', customerId, kind: 'deposit', amountToman: 2_000_000, idempotencyKey: `dep-${customerId}` }, { now });
}

test('a published tariff is frozen and a lot cannot open without one', async () => {
  const { db, env } = await harness();
  const first = db.prepare("SELECT rules_json, fingerprint FROM auction_tariffs WHERE tariff_id = 'tariff-2026-1'").get();
  assert.equal(JSON.parse(first.rules_json).deposit.rial, 20_000_000, 'the stored rules must carry the exact engine amounts');
  assert.match(first.fingerprint, /^[0-9a-f]{64}$/);
  assert.ok((await asError(() => publishTariff(env, rules(), { now: START }))).status === 409, 'republishing the same tariff id must be refused');
  const duplicate = await asError(() => publishTariff(env, { ...rules(), entryFeeToman: 1 }, { now: START }));
  assert.equal(duplicate.status, 409);
  assert.equal(db.prepare("SELECT rules_json FROM auction_tariffs WHERE tariff_id = 'tariff-2026-1'").get().rules_json, first.rules_json,
    'a refused publish must not disturb the pinned rules');
});

test('joining returns the disclosure the customer agreed to and replays without a second entry', async () => {
  const { db, env } = await harness();
  const joined = await joinAuction(env, { productId: 'lot-1', customerId: 'alice' }, { now: START });
  assert.equal(joined.replay, false);
  assert.equal(joined.disclosure.entryFeeRial, 5_000_000n);
  assert.equal(joined.disclosure.depositRial, 20_000_000n);
  assert.equal(joined.disclosure.payableNowRial, 25_000_000n);
  const again = await joinAuction(env, { productId: 'lot-1', customerId: 'alice' }, { now: START + 1 });
  assert.equal(again.participationId, joined.participationId, 'a second join must not create a second entry');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auction_participation').get().n, 1);
  const unpinned = await harness({ lot: {} });
  unpinned.db.prepare('UPDATE products SET tariff_id = NULL, auction_state = \'draft\' WHERE id = \'lot-1\'').run();
  assert.equal((await asError(() => joinAuction(unpinned.env, { productId: 'lot-1', customerId: 'alice' }))).status, 409,
    'a lot with no published tariff must refuse entries');
});

test('an entry fee beyond the pinned amount is refused and the deposit is what unlocks bidding', async () => {
  const { db, env } = await harness();
  await joinAuction(env, { productId: 'lot-1', customerId: 'alice' }, { now: START });
  const over = await asError(() => recordAuctionPayment(env, { productId: 'lot-1', customerId: 'alice', kind: 'entry', amountToman: 600_000, idempotencyKey: 'k-over' }, { now: START }));
  assert.equal(over.status, 409, 'paying more than the pinned entry fee must be refused');
  await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'alice', kind: 'entry', amountToman: 500_000, idempotencyKey: 'k-entry' }, { now: START });
  assert.equal((await asError(() => placeBid(env, { productId: 'lot-1', customerId: 'alice', amountToman: 11_000_000 }, { now: START }))).status, 409,
    'an entry fee alone must not be enough to bid');
  const row = db.prepare("SELECT deposit_status, status, entry_fee_rial FROM auction_participation WHERE customer_id = 'alice'").get();
  assert.equal(row.deposit_status, 'none');
  assert.equal(row.entry_fee_rial, 5_000_000);
  await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'alice', kind: 'deposit', amountToman: 2_000_000, idempotencyKey: 'k-dep' }, { now: START });
  assert.equal(db.prepare("SELECT status FROM auction_participation WHERE customer_id = 'alice'").get().status, 'active');
});

test('bids respect the minimum and the increment and leave exactly one leader', async () => {
  const { db, env } = await harness();
  await enter(env, 'alice');
  await enter(env, 'bob');
  assert.equal((await asError(() => placeBid(env, { productId: 'lot-1', customerId: 'alice', amountToman: 9_000_000 }, { now: START }))).status, 400,
    'a bid under the minimum must be refused');
  await placeBid(env, { productId: 'lot-1', customerId: 'alice', amountToman: 12_000_000 }, { now: START });
  assert.equal((await asError(() => placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: 12_200_000 }, { now: START + 1 }))).status, 400,
    'a bid must clear the leader by the full increment');
  const raised = await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: 12_500_000 }, { now: START + 2 });
  assert.equal(raised.leader, true);
  const leader = await leaderBid(env, 'lot-1');
  assert.equal(leader.customer_id, 'bob');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auction_bids WHERE status = 'active'").get().n, 1, 'a lot must hold one live leader');
  assert.equal(db.prepare("SELECT status FROM auction_bids WHERE id = ?").get((await leaderBid(env, 'lot-1')).id).status, 'active');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auction_bids WHERE status = 'outbid'").get().n, 1);
  // Raising one's own bid stays legal and still leaves a single leader.
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: 13_000_000 }, { now: START + 3 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auction_bids WHERE status = 'active'").get().n, 1);
});

test('a bid inside the anti-snipe window extends the close time instead of losing to a snipe', async () => {
  const { env } = await harness();
  await enter(env, 'alice');
  await enter(env, 'bob');
  await placeBid(env, { productId: 'lot-1', customerId: 'alice', amountToman: 15_000_000 }, { now: START });
  const nearClose = START + 24 * HOUR - 30_000;
  const result = await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: 16_000_000 }, { now: nearClose });
  assert.equal(result.closesAtExtended, nearClose + 120_000, 'the window must push the close out by the configured seconds');
  const after = await auctionSnapshot(env, 'lot-1', { now: nearClose + 1000 });
  assert.equal(after.closesAt, nearClose + 120_000);
  assert.equal(after.open, true, 'the lot must still be open once the window has moved');
  assert.equal((await asError(() => placeBid(env, { productId: 'lot-1', customerId: 'alice', amountToman: 17_000_000 }, { now: nearClose + 120_001 }))).status, 409,
    'bidding must stop once the extended time has passed');
});

test('ending a lot proposes the top bidder and never confirms a winner by itself', async () => {
  const { db, env } = await harness();
  await enter(env, 'alice');
  await enter(env, 'bob');
  await placeBid(env, { productId: 'lot-1', customerId: 'alice', amountToman: 18_000_000 }, { now: START });
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: HAMMER_TOMAN }, { now: START + 1 });
  const closed = await closeAndPropose(env, { productId: 'lot-1' }, { now: START + 2 });
  assert.equal(closed.state, 'awaiting_owner_decision');
  assert.equal(closed.proposed.customerId, 'bob');
  assert.equal(closed.proposed.amountToman, HAMMER_TOMAN);
  assert.equal(closed.proposed.reserveMet, true);
  const snapshot = await auctionSnapshot(env, 'lot-1', { now: START + 3 });
  assert.equal(snapshot.awaitingOwnerDecision, true);
  assert.equal(snapshot.auctionState, 'awaiting_owner_decision', 'the public state must read as awaiting the owner decision');
  assert.equal(snapshot.open, false, 'a closed lot is not open for bidding');
  assert.equal(snapshot.proposal.amountToman, HAMMER_TOMAN, 'the proposal names the top bid without confirming it');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM settlements").get().n, 0, 'proposing must not create any invoice');
});

test('the lot snapshot carries its own auction settings and the hidden flag', async () => {
  // Audit item 1: the Owner's form had no server figure to fill it from, so switching artworks kept the previous lot's
  // money parameters on screen and wrote them onto the new lot. The snapshot is that figure, per lot.
  const { db, env } = await harness();
  const snapshot = await auctionSnapshot(env, 'lot-1', { now: START });
  assert.equal(snapshot.minimumBidToman, 10_000_000);
  assert.equal(snapshot.bidIncrementToman, 500_000);
  assert.equal(snapshot.reservePriceToman, 15_000_000);
  assert.equal(snapshot.antiSnipeSeconds, 120);
  assert.equal(snapshot.tariffId, 'tariff-2026-1');
  assert.equal(snapshot.hidden, false);

  // A lot configured with only the base price states that floor, because that is the floor placeBid enforces; the
  // form showing it and saving it back cannot therefore change what a bid must reach. An unset reserve stays unset
  // rather than becoming zero. anti_snipe_seconds is NOT NULL, so only the nullable columns are nulled here.
  db.prepare('UPDATE products SET minimum_bid_toman = NULL, reserve_price_toman = NULL WHERE id = \'lot-1\'').run();
  const bare = await auctionSnapshot(env, 'lot-1', { now: START });
  assert.equal(bare.minimumBidToman, 10_000_000,
    'a null minimum reads back as the base price the bid rule already uses');
  assert.equal(bare.reservePriceToman, null, 'an unset reserve is stated as unset, never as zero');
  assert.equal(bare.bidIncrementToman, 500_000, 'and the fields that are set keep their own values');

  db.prepare('UPDATE products SET hidden = 1 WHERE id = \'lot-1\'').run();
  assert.equal((await auctionSnapshot(env, 'lot-1', { now: START })).hidden, true,
    'the owner read states the flag the bidder routes act on');
});

test('a hidden artwork refuses entry and bidding while the owner can still prepare it', async () => {
  // Audit item 3: only the lot list filtered hidden = 0. The single-lot reads and the entry path selected a product by
  // id alone, so a hidden open lot stayed writable by anyone who knew its identifier.
  const { db, env } = await harness();
  // An entry made while the lot was still visible, paid the way the cycle requires.
  await joinAuction(env, { productId: 'lot-1', customerId: 'bob' }, { now: START - 60_000 });
  await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'entry', amountToman: 500_000, idempotencyKey: 'entry-bob' }, { now: START - 60_000 });
  await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'deposit', amountToman: 2_000_000, idempotencyKey: 'dep-bob' }, { now: START - 60_000 });

  db.prepare('UPDATE products SET hidden = 1 WHERE id = \'lot-1\'').run();
  const refused = await asError(() => joinAuction(env, { productId: 'lot-1', customerId: 'alice' }, { now: START }));
  assert.equal(refused.status, 404, 'a hidden lot is not enterable');
  assert.equal(refused.message, 'Artwork not found', 'and the refusal is the words an absent lot already uses');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auction_participation WHERE customer_id = 'alice'").get().n, 0);

  // The entry bob made before the lot was hidden still cannot be used to bid on it.
  const ledgerBefore = db.prepare('SELECT COUNT(*) AS n FROM settlement_ledger').get().n;
  const bid = await asError(() => placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: 12_000_000 }, { now: START }));
  assert.equal(bid.status, 404, 'bidding follows the visibility of the artwork');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auction_bids').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM settlement_ledger').get().n, ledgerBefore,
    'the refused bid wrote no money row');

  // Hiding is a visibility decision, not a lock on the Owner's own preparation of the lot.
  await configureLotAuction(env, { productId: 'lot-1', tariffId: 'tariff-2026-1', minimumBidToman: 11_000_000, bidIncrementToman: 600_000, reservePriceToman: null, antiSnipeSeconds: 90 }, { now: START });
  assert.equal((await auctionSnapshot(env, 'lot-1', { now: START })).minimumBidToman, 11_000_000);
});

test('a lot with no bids closes with nothing to decide', async () => {
  const { env } = await harness();
  const closed = await closeAndPropose(env, { productId: 'lot-1' }, { now: START });
  assert.equal(closed.state, 'closed');
  assert.equal(closed.proposed, null);
  assert.equal((await auctionSnapshot(env, 'lot-1')).proposal, null);
  assert.equal((await asError(() => decideAuction(env, { productId: 'lot-1', decision: 'confirm' }, { now: START }))).status, 409,
    'there is no proposal to confirm');
});

test('a proposed winner cannot be settled as payable until the Owner decides', async () => {
  const { db, env } = await harness();
  await enter(env, 'alice');
  await enter(env, 'bob');
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: HAMMER_TOMAN }, { now: START });
  await closeAndPropose(env, { productId: 'lot-1' }, { now: START + 1 });
  const winner = await settleParticipant(env, { productId: 'lot-1', customerId: 'bob' }, { now: START + 2 });
  assert.equal(winner.stage, 'proposed');
  assert.equal(winner.finalInvoiceIssued, false);
  assert.equal(winner.buyerPayableRial, null);
  assert.equal(winner.refundableRial, 0n);
  assert.equal(db.prepare('SELECT final_invoice FROM settlements').get().final_invoice, 0, 'a proposal must not be stored as an invoice');
});

test('the Owner decision drives the money: a confirmed winner is billed, a loser is refunded', async () => {
  const { env } = await harness();
  await enter(env, 'alice');
  await enter(env, 'bob');
  await placeBid(env, { productId: 'lot-1', customerId: 'alice', amountToman: 19_000_000 }, { now: START });
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: HAMMER_TOMAN }, { now: START + 1 });
  await closeAndPropose(env, { productId: 'lot-1' }, { now: START + 2 });
  await decideAuction(env, { productId: 'lot-1', decision: 'confirm', note: 'verified condition report' }, { now: START + 3 });
  const winner = await settleParticipant(env, { productId: 'lot-1', customerId: 'bob' }, { now: START + 4 });
  assert.equal(winner.stage, 'confirmed');
  assert.equal(winner.finalInvoiceIssued, true);
  assert.equal(winner.buyerPayableRial, 200_000_000n - 20_000_000n + 3_000_000n);
  assert.equal(winner.buyerPayableToman, 18_300_000n);
  assert.equal(winner.refundableRial, 0n);
  assert.equal(winner.ownerDecisionAt, new Date(START + 3).toISOString());
  const loser = await settleParticipant(env, { productId: 'lot-1', customerId: 'alice' }, { now: START + 5 });
  assert.equal(loser.stage, 'not-winner');
  assert.equal(loser.buyerPayableRial, 0n);
  assert.equal(loser.refundableRial, 20_000_000n);
  assert.equal(loser.finalInvoiceIssued, false);
});

test('a rejected proposal and a cancelled lot refund the held deposit', async () => {
  const { env } = await harness();
  await enter(env, 'alice');
  await enter(env, 'bob');
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: HAMMER_TOMAN }, { now: START });
  await closeAndPropose(env, { productId: 'lot-1' }, { now: START + 1 });
  await decideAuction(env, { productId: 'lot-1', decision: 'reject', note: 'provenance unconfirmed' }, { now: START + 2 });
  const rejected = await settleParticipant(env, { productId: 'lot-1', customerId: 'bob' }, { now: START + 3 });
  assert.equal(rejected.stage, 'rejected');
  assert.equal(rejected.finalInvoiceIssued, false);
  assert.equal(rejected.refundableRial, 20_000_000n);
  assert.equal(rejected.buyerPayableRial, 0n);
});

test('a winner who never pays can be defaulted, and the deposit rule is left to the Owner', async () => {
  const { env } = await harness();
  await enter(env, 'bob');
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: HAMMER_TOMAN }, { now: START });
  await closeAndPropose(env, { productId: 'lot-1' }, { now: START + 1 });
  await decideAuction(env, { productId: 'lot-1', decision: 'confirm' }, { now: START + 2 });
  const reopened = await asError(() => decideAuction(env, { productId: 'lot-1', decision: 'reject' }, { now: START + 3 }));
  assert.match(String(reopened.message), /owner decision is final/i, 'a verdict may not be swapped for another');
  await decideAuction(env, { productId: 'lot-1', decision: 'default', note: 'invoice unpaid after reminder' }, { now: START + 4 });
  const defaulted = await settleParticipant(env, { productId: 'lot-1', customerId: 'bob' }, { now: START + 5 });
  assert.equal(defaulted.stage, 'defaulted');
  assert.equal(defaulted.buyerPayableRial, null);
  assert.equal(defaulted.refundableRial, null, 'forfeiting or returning the deposit is an undecided rule');
  assert.ok(defaulted.pendingOwnerDecisions.includes('deposit-capture-on-default-fee-penalty'));
});

test('refunds are bounded by the deposit held and an entry fee cannot be returned', async () => {
  const { db, env } = await harness();
  await enter(env, 'bob');
  await recordRefund(env, { productId: 'lot-1', customerId: 'bob', amountToman: 1_000_000, idempotencyKey: 'rf-1' }, { now: START });
  assert.equal(db.prepare("SELECT deposit_status FROM auction_participation WHERE customer_id = 'bob'").get().deposit_status, 'held');
  await recordRefund(env, { productId: 'lot-1', customerId: 'bob', amountToman: 1_000_000, idempotencyKey: 'rf-2' }, { now: START + 1 });
  assert.equal(db.prepare("SELECT deposit_status FROM auction_participation WHERE customer_id = 'bob'").get().deposit_status, 'refunded');
  const third = await asError(() => recordRefund(env, { productId: 'lot-1', customerId: 'bob', amountToman: 1, idempotencyKey: 'rf-3' }, { now: START + 2 }));
  assert.match(String(third.message), /cannot be refunded beyond the amount held/i, 'the database must refuse a third refund');
  const entryRefund = await asError(() => db.prepare(`INSERT INTO settlement_ledger(id, product_id, customer_id, kind, direction, amount_rial, idempotency_key_hash, recorded_at)
    VALUES ('led-bad', 'lot-1', 'bob', 'entry', 'refund', 5000000, 'k-bad', 1)`).run());
  assert.match(String(entryRefund.message), /entry fee is not refundable/i);
});

// The rules above belong to the schema, so the store attempts the write and translates the rejection. Without
// that translation a key reused for a different payment, or a second verdict, reaches the admin panel as a 500,
// indistinguishable from a crashed build, and the operator cannot tell whether the money moved. A key that names the
// very payment it already booked is the one rejection that is not a conflict: it answers with that payment, because
// "failed" is what tells an Owner to try again.
test('a rejected money write answers 409 in the schema wording instead of 500', async () => {
  const { db, env } = await harness();
  await enter(env, 'bob');
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: HAMMER_TOMAN }, { now: START });
  await closeAndPropose(env, { productId: 'lot-1' }, { now: START + 1 });
  await decideAuction(env, { productId: 'lot-1', decision: 'confirm', note: 'verified condition report' }, { now: START + 2 });

  const secondVerdict = await asError(() => decideAuction(env, { productId: 'lot-1', decision: 'reject' }, { now: START + 3 }));
  assert.equal(secondVerdict?.status, 409, 'a recorded verdict is a conflict the caller can act on');
  assert.match(String(secondVerdict.message), /owner decision is final/i, 'the wording stays the schema\'s own');

  await recordRefund(env, { productId: 'lot-1', customerId: 'bob', amountToman: 1_000_000, idempotencyKey: 'rf-a' }, { now: START + 4 });
  const replayed = await recordRefund(env, { productId: 'lot-1', customerId: 'bob', amountToman: 1_000_000, idempotencyKey: 'rf-a' }, { now: START + 5 });
  assert.equal(replayed.replayed, true, 'a replayed refund answers with the row the ledger already holds rather than a conflict that invites a new key');
  assert.equal(replayed.refundedToman, 1_000_000, 'and names the amount that actually went out');

  await recordRefund(env, { productId: 'lot-1', customerId: 'bob', amountToman: 1_000_000, idempotencyKey: 'rf-b' }, { now: START + 6 });
  const overBound = await asError(() => recordRefund(env, { productId: 'lot-1', customerId: 'bob', amountToman: 1, idempotencyKey: 'rf-c' }, { now: START + 7 }));
  assert.equal(overBound?.status, 409);
  assert.match(String(overBound.message), /cannot be refunded beyond the amount held/i);

  const captureReplay = await asError(() => recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'buyer', amountToman: 10_000, idempotencyKey: 'rf-b' }, { now: START + 8 }));
  assert.equal(captureReplay?.status, 409, 'one key naming a second, different payment is still refused');
  assert.match(String(captureReplay.message), /different recorded payment/i);

  const refunds = db.prepare("SELECT COUNT(*) AS c FROM settlement_ledger WHERE direction = 'refund'").get();
  assert.equal(refunds.c, 2, 'the three rejected writes added no ledger row');
  const deposit = db.prepare("SELECT deposit_rial, deposit_status FROM auction_participation WHERE customer_id = 'bob'").get();
  assert.equal(deposit.deposit_rial, 20_000_000);
  assert.equal(deposit.deposit_status, 'refunded');
});

test('reconciliation reads the ledger against the stored settlement and refuses a mismatched record', async () => {
  const { db, env } = await harness();
  await enter(env, 'bob');
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: HAMMER_TOMAN }, { now: START });
  await closeAndPropose(env, { productId: 'lot-1' }, { now: START + 1 });
  await decideAuction(env, { productId: 'lot-1', decision: 'confirm' }, { now: START + 2 });
  const winner = await settleParticipant(env, { productId: 'lot-1', customerId: 'bob' }, { now: START + 3 });
  const open = await reconcileParticipant(env, { productId: 'lot-1', customerId: 'bob' });
  assert.equal(open.status, 'invoice-open');
  assert.equal(open.balanced, true);
  await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'buyer', amountToman: 18_300_000, idempotencyKey: 'inv-1' }, { now: START + 4 });
  const settled = await reconcileParticipant(env, { productId: 'lot-1', customerId: 'bob' });
  assert.equal(settled.status, 'invoice-settled');
  assert.equal(settled.balanced, true);
  const over = await asError(() => recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'buyer', amountToman: 1_000_000, idempotencyKey: 'inv-2' }, { now: START + 5 }));
  assert.equal(over, null, 'a surplus capture is a ledger fact, not a write failure');
  const caught = await reconcileParticipant(env, { productId: 'lot-1', customerId: 'bob' });
  assert.equal(caught.balanced, false);
  assert.ok(caught.issues.some((issue) => issue.code === 'OVERPAYMENT'));
  const duplicate = await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'buyer', amountToman: 1, idempotencyKey: 'inv-1' }, { now: START + 6 });
  assert.equal(duplicate.replayed, true, 'a replayed idempotency key answers with the payment that already exists, not a failure that invites a second key');
  assert.equal(duplicate.amountToman, 18_300_000, 'and reports the amount that was booked, not the amount the retry claimed');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM settlement_ledger').get().c, 4, 'the replayed key added no ledger row');
  const misused = await asError(() => recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'entry', amountToman: 1, idempotencyKey: 'inv-1' }, { now: START + 7 }));
  assert.equal(misused?.status, 409, 'the same key naming a different payment is still a conflict');
  assert.match(String(misused.message), /different recorded payment/i, 'and it says so rather than pretending nothing happened');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM settlement_ledger').get().c, 4, 'and it writes nothing either');
  db.prepare(`INSERT INTO settlements(id, product_id, customer_id, participation_id, tariff_id, engine_version, stage, inputs_json, record_json, record_fingerprint, buyer_payable_rial, refundable_rial, seller_net_rial, final_invoice, created_at)
    VALUES ('set-forged', 'lot-1', 'bob', (SELECT id FROM auction_participation WHERE customer_id = 'bob'), 'tariff-2026-1', ?, 'confirmed',
      '{"outcome":{"stage":"confirmed","hammerPriceRial":200000000,"ownerDecisionAt":"2023-11-15T06:13:23.004Z"},"paid":{"entryFeeRial":5000000,"depositRial":20000000,"buyerRial":19300000},"discount":null}',
      '{"buyerPayableRial":1}', ?, 1, 0, 0, 0, ?)`).run(FEE_ENGINE_VERSION, '0'.repeat(64), START + 99);
  assert.match(String((await asError(() => reconcileParticipant(env, { productId: 'lot-1', customerId: 'bob' }))).message), /does not match its inputs/i,
    'a settlement record that does not reproduce from its own inputs must be reported, not trusted');
  assert.equal(winner.buyerPayableToman, 18_300_000n);
});

// Defect 1: 0013 refused to revive only a void or withdrawn bid, so a demotion plus a revival in one batch could hand
// the running to a bidder who never raised, and a proposal could be left pointing at a bid that no longer exists.
test('a bid that left the running cannot be put back into it, and a proposal stays attached to its leader bid', async () => {
  const { db, env } = await harness();
  await enter(env, 'alice');
  await enter(env, 'bob');
  await placeBid(env, { productId: 'lot-1', customerId: 'alice', amountToman: HAMMER_TOMAN }, { now: START });
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: HAMMER_TOMAN + 1_000_000 }, { now: START + 1 });
  assert.equal((await env.DB.prepare("SELECT status FROM auction_bids WHERE customer_id = 'alice'").first()).status, 'outbid');

  const swapped = await asError(() => env.DB.batch([
    env.DB.prepare("UPDATE auction_bids SET status = 'outbid' WHERE customer_id = 'bob' AND status = 'active'"),
    env.DB.prepare("UPDATE auction_bids SET status = 'active' WHERE customer_id = 'alice'")
  ]));
  assert.match(String(swapped?.message ?? ''), /cannot be made active again/i,
    'returning an outbid bidder to the running is refused, not merely unusual');
  assert.equal((await env.DB.prepare("SELECT status FROM auction_bids WHERE customer_id = 'alice'").first()).status, 'outbid',
    'the refused batch left no half-applied leader swap behind');
  assert.equal((await env.DB.prepare("SELECT status FROM auction_bids WHERE customer_id = 'bob'").first()).status, 'active',
    'and the real leader is untouched by the attempt');

  await closeAndPropose(env, { productId: 'lot-1' }, { now: START + 2 });
  const proposed = await env.DB.prepare("SELECT proposed_bid_id, proposed_customer_id FROM auction_results WHERE product_id = 'lot-1'").first();
  assert.equal(proposed.proposed_customer_id, 'bob', 'the proposal names the leader that existed at close');
  const voidedLeader = await asError(() => env.DB.batch([
    env.DB.prepare('UPDATE auction_bids SET status = ? WHERE id = ?').bind('void', proposed.proposed_bid_id)
  ]));
  assert.match(String(voidedLeader?.message ?? ''), /proposed auction outcome is immutable/i,
    'the bid behind an open proposal cannot be voided out from under the owner decision');

  assert.throws(() => db.prepare(`INSERT INTO auction_results(product_id, state, proposed_bid_id, proposed_customer_id,
      proposed_amount_rial, proposed_at, revision) VALUES ('lot-1', 'awaiting_owner_decision', ?, 'alice', 999, ?, 2)`)
    .run(proposed.proposed_bid_id, START + 3), /must be the bid it names/i,
    'a proposal cannot claim a different bidder or amount than the bid row it points at');
});

// Defect 2 (first half): the winner's deposit is absorbed into the invoice, so the entry must say "credited" and the
// ledger must keep exactly one capture row. A credit is not a refund and must not be booked as one.
test('a winner deposit applied to the invoice is a credit, not a refund event', async () => {
  const { db, env } = await harness();
  await enter(env, 'bob');
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: HAMMER_TOMAN }, { now: START });
  await closeAndPropose(env, { productId: 'lot-1' }, { now: START + 1 });
  await decideAuction(env, { productId: 'lot-1', decision: 'confirm' }, { now: START + 2 });
  const winner = await settleParticipant(env, { productId: 'lot-1', customerId: 'bob' }, { now: START + 3 });
  assert.equal(winner.lines.depositCreditRial, 20_000_000n, 'the whole deposit is absorbed because it is smaller than the price');
  assert.equal(winner.refundableRial, 0n);

  const state = async () => (await env.DB.prepare("SELECT deposit_status FROM auction_participation WHERE customer_id = 'bob'").first()).deposit_status;
  assert.equal(await state(), 'credited', 'settling the winner leaves the deposit as a credit, not as money still held');
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS c FROM settlement_ledger WHERE kind = 'deposit' AND direction = 'refund'").first()).c, 0,
    'applying a deposit to the invoice wrote no refund row');
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS c FROM settlement_ledger WHERE kind = 'deposit' AND direction = 'capture'").first()).c, 1,
    'and the single capture row stays the whole record of the money');
  assert.equal(winner.creditApplied, true, 'the store reports that it applied the credit, so the route can audit it');

  const reconciled = await reconcileParticipant(env, { productId: 'lot-1', customerId: 'bob' });
  assert.equal(reconciled.balanced, true, 'the credited deposit reconciles against the ledger as it stands');
  assert.equal(reconciled.status, 'invoice-open');

  const late = await asError(() => recordRefund(env, { productId: 'lot-1', customerId: 'bob', amountToman: 1_000_000, idempotencyKey: 'refund-after-credit' }, { now: START + 4 }));
  assert.equal(late?.status, 409, 'a fully credited deposit has nothing left to hand back');
  assert.equal(await state(), 'credited', 'and the refused refund did not rewrite the deposit state');

  // The other direction: a deposit row that disagrees with the ledger is reported, not quietly reconciled away.
  db.prepare("UPDATE auction_participation SET deposit_status = 'held' WHERE customer_id = 'bob'").run();
  const drift = await reconcileParticipant(env, { productId: 'lot-1', customerId: 'bob' });
  assert.equal(drift.balanced, false, 'a final invoice that absorbed the deposit cannot leave it marked as still held');
  assert.ok(drift.issues.some((issue) => issue.code === 'DEPOSIT_CREDIT_NOT_REFLECTED'), String(drift.issues.map((issue) => issue.code)));
  db.prepare("UPDATE auction_participation SET deposit_status = 'refunded' WHERE customer_id = 'bob'").run();
  const worse = await reconcileParticipant(env, { productId: 'lot-1', customerId: 'bob' });
  assert.ok(worse.issues.some((issue) => issue.code === 'DEPOSIT_CREDIT_NOT_REFLECTED'),
    'and marking it refunded with no refund row is the same inconsistency');
});

// Defect 2 (second half): only the unabsorbed part of the deposit is refundable, so the refund bound has to follow the
// credit rather than the raw amount captured.
test('a partially credited deposit leaves exactly the remainder refundable', async () => {
  const { env } = await harness({ tariff: rules({ depositToman: 30_000_000 }) });
  await joinAuction(env, { productId: 'lot-1', customerId: 'bob' }, { now: START });
  await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'entry', amountToman: 500_000, idempotencyKey: 'entry-bob' }, { now: START });
  await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'deposit', amountToman: 30_000_000, idempotencyKey: 'dep-bob' }, { now: START });
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: HAMMER_TOMAN }, { now: START });
  await closeAndPropose(env, { productId: 'lot-1' }, { now: START + 1 });
  await decideAuction(env, { productId: 'lot-1', decision: 'confirm' }, { now: START + 2 });
  const winner = await settleParticipant(env, { productId: 'lot-1', customerId: 'bob' }, { now: START + 3 });
  assert.equal(winner.lines.depositCreditRial, 200_000_000n, 'the deposit covers the price up to the price');
  assert.equal(winner.refundableRial, 100_000_000n, 'the rest is the customer money again');
  assert.equal(winner.buyerPayableRial, 3_000_000n, 'the invoice is the price minus the credit plus the buyer fee');
  assert.equal((await env.DB.prepare("SELECT deposit_status FROM auction_participation WHERE customer_id = 'bob'").first()).deposit_status, 'credited');

  const over = await asError(() => recordRefund(env, { productId: 'lot-1', customerId: 'bob', amountToman: 11_000_000, idempotencyKey: 'over-credit' }, { now: START + 4 }));
  assert.equal(over?.status, 409, 'refunding the credited part as well would hand back money the invoice consumed');
  const rest = await recordRefund(env, { productId: 'lot-1', customerId: 'bob', amountToman: 10_000_000, idempotencyKey: 'remainder' }, { now: START + 5 });
  assert.equal(rest.fullyRefunded, true, 'the remainder is the whole refundable balance');
  assert.equal((await env.DB.prepare("SELECT deposit_status FROM auction_participation WHERE customer_id = 'bob'").first()).deposit_status, 'refunded');
  const clean = await reconcileParticipant(env, { productId: 'lot-1', customerId: 'bob' });
  assert.equal(clean.balanced, true, String(clean.issues.map((issue) => issue.code)));
});

// The "ناموفق" half of the money cycle: an attempt is the record that money was asked for. What has to hold is that it
// never writes to the ledger, that it is the only writer of 'capture_pending', and that it closes exactly once.
const attemptState = async (env, attemptId) => env.DB.prepare('SELECT state, failure_reason, resolved_at FROM auction_payment_attempts WHERE id = ?').bind(attemptId).first();
const depositState = async (env, customerId) => (await env.DB.prepare('SELECT deposit_status FROM auction_participation WHERE customer_id = ?').bind(customerId).first()).deposit_status;
const ledgerCount = async (env, customerId) => Number((await env.DB.prepare('SELECT COUNT(*) AS n FROM settlement_ledger WHERE customer_id = ?').bind(customerId).first()).n);

test('a deposit attempt opens capture_pending, books no money, and closes once', async () => {
  const { env } = await harness();
  await joinAuction(env, { productId: 'lot-1', customerId: 'alice' }, { now: START });
  const begun = await beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'alice', kind: 'deposit', amountToman: 2_000_000, provider: 'sim', idempotencyKey: 'att-dep-alice' }, { now: START });
  assert.equal(begun.replayed, false);
  assert.equal(begun.state, 'pending');
  assert.equal(begun.amountToman, 2_000_000, 'the attempt echoes the amount it was opened with, in toman');
  assert.match(begun.attemptId, /^att-/);
  assert.equal(await depositState(env, 'alice'), 'capture_pending', 'the lot says money is being collected, not held');
  assert.equal(await ledgerCount(env, 'alice'), 0, 'an attempt writes nothing to the money ledger');
  assert.equal((await env.DB.prepare('SELECT deposit_rial FROM auction_participation WHERE customer_id = ?').bind('alice').first()).deposit_rial, 0);

  // A retry of the same request reads the attempt back instead of opening a second collection of the same money.
  const again = await beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'alice', kind: 'deposit', amountToman: 2_000_000, idempotencyKey: 'att-dep-alice' }, { now: START + 1 });
  assert.equal(again.replayed, true);
  assert.equal(again.attemptId, begun.attemptId, 'a replayed key answers with the attempt that exists');
  assert.equal(Number((await env.DB.prepare('SELECT COUNT(*) AS n FROM auction_payment_attempts').first()).n), 1);

  // A different key cannot open a second live collection for the same money — that is the shape of a double charge.
  const second = await asError(() => beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'alice', kind: 'deposit', amountToman: 2_000_000, idempotencyKey: 'att-dep-again' }, { now: START + 2 }));
  assert.equal(second?.status, 409, 'a live attempt blocks another one, not just a duplicate key');
  assert.match(second.message, /already open/i);

  const failed = await resolvePaymentAttempt(env, { attemptId: begun.attemptId, outcome: 'failed', reason: 'درگاه پاسخ نداد' }, { now: START + 3 });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.failureReason, 'درگاه پاسخ نداد');
  assert.equal(await depositState(env, 'alice'), 'none', 'a failed collection leaves nothing owed as pending');
  assert.equal(await ledgerCount(env, 'alice'), 0, 'and still books no money');
  const reopen = await asError(() => resolvePaymentAttempt(env, { attemptId: begun.attemptId, outcome: 'abandoned' }, { now: START + 4 }));
  assert.equal(reopen?.status, 409, 'a resolved attempt is final');
  const retry = await beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'alice', kind: 'deposit', amountToman: 2_000_000, idempotencyKey: 'att-dep-retry' }, { now: START + 5 });
  assert.equal(retry.replayed, false, 'after the failure, a fresh attempt is allowed');
  const succeed = await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'alice', kind: 'deposit', amountToman: 2_000_000, idempotencyKey: 'att-dep-retry' }, { now: START + 6 });
  assert.equal(succeed.recorded, true);
  assert.equal((await attemptState(env, retry.attemptId)).state, 'succeeded', 'the capture that names the same key closes its attempt');
  assert.equal(await depositState(env, 'alice'), 'held', 'and the deposit becomes money held, not money requested');
});

test('an attempt cannot invent money, and a capture of another amount leaves it open', async () => {
  const { env } = await harness();
  await joinAuction(env, { productId: 'lot-1', customerId: 'bob' }, { now: START });
  const tooMuch = await asError(() => beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'bob', kind: 'deposit', amountToman: 2_000_001, idempotencyKey: 'att-over' }, { now: START }));
  assert.equal(tooMuch?.status, 409, 'the pinned tariff bounds an attempt exactly as it bounds a capture');
  const wrongKind = await asError(() => beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'bob', kind: 'shipping', amountToman: 10, idempotencyKey: 'att-kind' }, { now: START }));
  assert.equal(wrongKind?.status, 400);
  const noInvoice = await asError(() => beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'bob', kind: 'buyer', amountToman: 1_000, idempotencyKey: 'att-buyer' }, { now: START }));
  assert.equal(noInvoice?.status, 409, 'there is no final invoice to collect before the Owner decides');
  assert.equal(await depositState(env, 'bob'), 'none', 'every refusal above left the lot untouched');

  const begun = await beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'bob', kind: 'entry', amountToman: 500_000, idempotencyKey: 'att-entry-bob' }, { now: START });
  // Part-paying is legitimate, and must not relabel the attempt as if the whole amount had arrived.
  await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'entry', amountToman: 300_000, idempotencyKey: 'att-entry-bob' }, { now: START + 1 });
  assert.equal((await attemptState(env, begun.attemptId)).state, 'pending', 'a capture of a different amount is a different collection');
  const cannotClaim = await asError(() => resolvePaymentAttempt(env, { attemptId: begun.attemptId, outcome: 'succeeded' }, { now: START + 2 }));
  assert.equal(cannotClaim?.status, 400, 'success is not an act of will in the panel; it comes from the ledger');
  const overPaid = await asError(() => recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'entry', amountToman: 500_000, idempotencyKey: 'att-entry-bob-2' }, { now: START + 3 }));
  assert.equal(overPaid?.status, 409, 'and the tariff still bounds the total');

  const abandoned = await resolvePaymentAttempt(env, { attemptId: begun.attemptId, outcome: 'abandoned' }, { now: START + 4 });
  assert.equal(abandoned.state, 'abandoned');
  assert.equal(abandoned.failureReason, null, 'an abandoned attempt invents no reason');
});

test('two live attempts close capture_pending only when the last deposit one is resolved', async () => {
  const { env } = await harness();
  await joinAuction(env, { productId: 'lot-1', customerId: 'alice' }, { now: START });
  const deposit = await beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'alice', kind: 'deposit', amountToman: 2_000_000, idempotencyKey: 'att-a' }, { now: START });
  // An entry attempt may live beside a deposit attempt: they are different money.
  const entry = await beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'alice', kind: 'entry', amountToman: 500_000, idempotencyKey: 'att-b' }, { now: START });
  assert.equal(await depositState(env, 'alice'), 'capture_pending');
  await resolvePaymentAttempt(env, { attemptId: entry.attemptId, outcome: 'abandoned' }, { now: START + 1 });
  assert.equal(await depositState(env, 'alice'), 'capture_pending', 'closing an unrelated attempt keeps the collection visible');
  await resolvePaymentAttempt(env, { attemptId: deposit.attemptId, outcome: 'failed', reason: 'کارت رد شد' }, { now: START + 2 });
  assert.equal(await depositState(env, 'alice'), 'none', 'the last open deposit attempt returns the lot to unpaid');
  const held = await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'alice', kind: 'deposit', amountToman: 2_000_000, idempotencyKey: 'dep-direct' }, { now: START + 3 });
  assert.equal(held.recorded, true);
  const late = await asError(() => beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'alice', kind: 'deposit', amountToman: 2_000_000, idempotencyKey: 'att-late' }, { now: START + 4 }));
  assert.equal(late?.status, 409, 'a deposit already in hand needs no new collection');
  assert.equal(await depositState(env, 'alice'), 'held', 'and the refusal does not demote it');
});

test('a buyer attempt is bounded by the final invoice the engine issued', async () => {
  const { env } = await harness();
  await enter(env, 'bob');
  await placeBid(env, { productId: 'lot-1', customerId: 'bob', amountToman: HAMMER_TOMAN }, { now: START });
  await closeAndPropose(env, { productId: 'lot-1' }, { now: START + 1 });
  await decideAuction(env, { productId: 'lot-1', decision: 'confirm' }, { now: START + 2 });
  const settlement = await settleParticipant(env, { productId: 'lot-1', customerId: 'bob' }, { now: START + 3 });
  const payableToman = Number(settlement.buyerPayableRial / 10n);
  assert.ok(payableToman > 0, 'the invoice is what a buyer attempt collects against');
  const over = await asError(() => beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'bob', kind: 'buyer', amountToman: payableToman + 1, idempotencyKey: 'att-buyer-over' }, { now: START + 4 }));
  assert.equal(over?.status, 409, 'an attempt may not ask for more than the invoice');
  const begun = await beginPaymentAttempt(env, { productId: 'lot-1', customerId: 'bob', kind: 'buyer', amountToman: payableToman, idempotencyKey: 'att-buyer' }, { now: START + 5 });
  assert.equal(begun.state, 'pending');
  const attempts = await paymentAttempts(env, { productId: 'lot-1', customerId: 'bob' });
  assert.deepEqual(attempts.map((row) => [row.kind, row.state, row.amountToman]), [['buyer', 'pending', payableToman]]);
  await recordAuctionPayment(env, { productId: 'lot-1', customerId: 'bob', kind: 'buyer', amountToman: payableToman, idempotencyKey: 'att-buyer' }, { now: START + 6 });
  assert.equal((await attemptState(env, begun.attemptId)).state, 'succeeded');
  assert.equal(await depositState(env, 'bob'), 'credited', 'collecting the invoice leaves the credited deposit as the settlement applied it');
});
