import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FEE_ENGINE_VERSION, FeeEngineError, PENDING_OWNER_DECISIONS, applyRate, canonicalSettlement,
  computeSettlement, discloseEntryCosts, fingerprint, rateToBps, reconcileSettlement, reviveTariff,
  rialToToman, validateTariff
} from '../worker/src/auction-fees.js';

// Auction Fee Engine contract. The engine is inert — no route imports it yet — so this file is the only
// place its rules are pinned: entry fee stays separate and unreturnable, the deposit is held then either
// credited to a confirmed winner or refunded, a proposed winner never becomes an invoice, money is exact
// integer rial, and every undecided legal rule is surfaced as a pending owner decision instead of guessed.
// Local evidence only: no deployed database, no gateway call, no real money movement.

const DAY = '2026-12-22T10:00:00.000Z';
const HAMMER_TOMAN = 20_000_000;
const HAMMER_RIAL = 200_000_000n;

const codeOf = (fn) => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof FeeEngineError, `expected FeeEngineError, got ${error}`);
    return error.code;
  }
  return null;
};

const tariff = (overrides = {}) => validateTariff({
  tariffId: 'tariff-2026-12-a',
  entryFeeToman: 500_000,
  depositToman: 2_000_000,
  buyerFee: { mode: 'flat', toman: 300_000 },
  sellerFee: { mode: 'none' },
  shipping: { payer: 'none' },
  ...overrides
});

const settle = (overrides = {}) => computeSettlement({
  tariff: tariff(),
  outcome: { stage: 'confirmed', hammerPriceToman: HAMMER_TOMAN, ownerDecisionAt: DAY },
  paid: { entryFeeToman: 500_000, depositToman: 2_000_000 },
  ...overrides
});

test('a fixed entry fee is charged apart from the price, is never credited and is never refunded', () => {
  const result = settle();
  assert.equal(result.lines.entryFeeRial, 5_000_000n);
  // 200M hammer - 20M deposit credit + 3M buyer fee: the entry fee is absent from the balance.
  assert.equal(result.buyerPayableRial, 183_000_000n);
  assert.equal(result.refundableRial, 0n);
  assert.equal(result.finalInvoiceIssued, true);
  assert.equal(result.stage, 'confirmed');
  assert.equal(result.engineVersion, FEE_ENGINE_VERSION);
  assert.equal(result.currency, 'IRR');
});

test('overpaying the entry fee or the deposit is refused rather than silently banked', () => {
  assert.equal(codeOf(() => settle({ paid: { entryFeeToman: 600_000, depositToman: 2_000_000 } })), 'OVERPAID_ENTRY');
  assert.equal(codeOf(() => settle({ paid: { entryFeeToman: 500_000, depositToman: 3_000_000 } })), 'OVERPAID_DEPOSIT');
});

test('a deposit is refunded in full to a participant who did not win', () => {
  const result = settle({ outcome: { stage: 'not-winner', hammerPriceToman: HAMMER_TOMAN }, paid: { entryFeeToman: 500_000, depositToman: 2_000_000 } });
  assert.equal(result.refundableRial, 20_000_000n);
  assert.equal(result.buyerPayableRial, 0n);
  assert.equal(result.finalInvoiceIssued, false);
  assert.equal(result.sellerNetRial, 0n);
});

test('the deposit is credited only in the confirmed winner settlement', () => {
  const winner = settle({ paid: { entryFeeToman: 500_000, depositToman: 2_000_000 } });
  const loser = settle({ outcome: { stage: 'not-winner', hammerPriceToman: HAMMER_TOMAN }, paid: { depositToman: 2_000_000 } });
  assert.equal(HAMMER_RIAL - winner.buyerPayableRial + winner.lines.buyerFeeRial, 20_000_000n);
  assert.equal(loser.refundableToman, 2_000_000n);
});

test('a deposit larger than the hammer price is capped at the price, never a negative balance', () => {
  const result = settle({ outcome: { stage: 'confirmed', hammerPriceToman: 1_000_000, ownerDecisionAt: DAY } });
  assert.equal(result.lines.hammerRial, 10_000_000n);
  assert.equal(result.buyerPayableRial, 3_000_000n);
  assert.equal(result.refundableRial, 10_000_000n);
});

test('a percentage buyer fee is computed from the hammer price in exact integer rial', () => {
  const asPercent = settle({ tariff: tariff({ buyerFee: { mode: 'percent', ratePercent: '5' } }) });
  const asBasisPoints = settle({ tariff: tariff({ buyerFee: { mode: 'percent', rateBps: 500 } }) });
  assert.equal(asPercent.lines.buyerFeeRial, 10_000_000n);
  assert.equal(canonicalSettlement(asPercent), canonicalSettlement(asBasisPoints));
  assert.equal(asPercent.buyerPayableRial, HAMMER_RIAL - 20_000_000n + 10_000_000n);
});

test('buyer and seller rates are independent and may use different modes', () => {
  const result = settle({
    tariff: tariff({ buyerFee: { mode: 'percent', ratePercent: '5' }, sellerFee: { mode: 'flat', toman: 1_500_000 } })
  });
  assert.equal(result.lines.buyerFeeRial, 10_000_000n);
  assert.equal(result.lines.sellerFeeRial, 15_000_000n);
  assert.equal(result.sellerNetRial, HAMMER_RIAL - 15_000_000n);
  assert.equal(result.buyerFeeMode, 'percent');
  assert.equal(result.sellerFeeMode, 'flat');
});

test('shipping is charged to whichever side the owner assigned, and to neither when it is free', () => {
  const shipping = { payer: 'buyer', toman: 120_000, confirmed: true };
  const toBuyer = settle({ tariff: tariff({ shipping }) });
  const toSeller = settle({ tariff: tariff({ shipping: { payer: 'seller', toman: 120_000, confirmed: true } }) });
  const shared = settle({ tariff: tariff({ buyerFee: { mode: 'none' }, sellerFee: { mode: 'none' }, shipping }) });
  assert.equal(toBuyer.buyerPayableRial, 183_000_000n + 1_200_000n);
  assert.equal(toBuyer.sellerNetRial, HAMMER_RIAL);
  assert.equal(toSeller.buyerPayableRial, 183_000_000n);
  assert.equal(toSeller.sellerNetRial, HAMMER_RIAL - 1_200_000n);
  assert.equal(shared.lines.shippingBuyerRial, 1_200_000n);
  assert.equal(shared.lines.shippingSellerRial, 0n);
  const free = settle({ tariff: tariff({ shipping: { payer: 'none' } }) });
  assert.equal(free.lines.shippingRial, 0n);
});

test('an estimated shipping amount stays separate from a confirmed one and is flagged', () => {
  const estimated = settle({ tariff: tariff({ shipping: { payer: 'buyer', estimateToman: 100_000 } }) });
  assert.equal(estimated.shippingConfirmed, false);
  assert.equal(estimated.lines.shippingRial, 1_000_000n);
  assert.ok(estimated.pendingOwnerDecisions.includes('shipping-amount-is-estimated-not-confirmed'));
  const confirmed = settle({ tariff: tariff({ shipping: { payer: 'buyer', estimateToman: 100_000, toman: 150_000, confirmed: true } }) });
  assert.equal(confirmed.shippingConfirmed, true);
  assert.equal(confirmed.lines.shippingRial, 1_500_000n);
  assert.ok(!confirmed.pendingOwnerDecisions.includes('shipping-amount-is-estimated-not-confirmed'));
});

test('changing a tariff applies to later auctions and cannot rewrite a pinned settlement', () => {
  const v1 = validateTariff({ tariffId: 'tariff-2026-1', buyerFee: { mode: 'percent', ratePercent: '5' }, entryFeeToman: 500_000, depositToman: 2_000_000 });
  const v2 = validateTariff({ tariffId: 'tariff-2026-2', buyerFee: { mode: 'percent', ratePercent: '10' }, entryFeeToman: 500_000, depositToman: 2_000_000 });
  const pinned = computeSettlement({ tariff: v1, outcome: { stage: 'confirmed', hammerPriceToman: HAMMER_TOMAN, ownerDecisionAt: DAY }, paid: { depositToman: 2_000_000 } });
  const later = computeSettlement({ tariff: v2, outcome: { stage: 'confirmed', hammerPriceToman: HAMMER_TOMAN, ownerDecisionAt: DAY }, paid: { depositToman: 2_000_000 } });
  assert.equal(pinned.tariffId, 'tariff-2026-1');
  assert.equal(pinned.lines.buyerFeeRial, 10_000_000n);
  assert.equal(later.lines.buyerFeeRial, 20_000_000n);
  assert.notEqual(pinned.tariffId, later.tariffId);
});

test('money math never produces a fractional or floating amount', () => {
  const result = settle({ tariff: tariff({ buyerFee: { mode: 'percent', rateBps: 33 } }) });
  ['entryFeeRial', 'depositRial', 'buyerFeeRial', 'sellerFeeRial', 'shippingRial', 'paidAlreadyRial'].forEach((key) => {
    assert.equal(typeof result.lines[key], 'bigint', `${key} must be exact integer rial`);
  });
  assert.equal(result.lines.buyerFeeRial, applyRate(HAMMER_RIAL, 33n, 'half-up'));
  assert.ok(Number.isSafeInteger(Number(result.buyerPayableRial)));
  assert.equal(typeof result.buyerPayableToman, 'bigint');
  assert.equal(result.buyerPayableToman * 10n, result.buyerPayableRial);
});

test('fractional currency is rejected on input and rounded by the tariff rule on output', () => {
  assert.equal(codeOf(() => tariff({ entryFeeToman: 1.5 })), 'NON_INTEGER_AMOUNT');
  assert.equal(codeOf(() => tariff({ entryFeeToman: '1e3' })), 'INVALID_AMOUNT');
  assert.equal(codeOf(() => tariff({ entryFeeToman: -1 })), 'NEGATIVE_AMOUNT');
  assert.equal(tariff({ entryFeeToman: '1000' }).entryFee.rial, 10_000n);
  assert.equal(rialToToman(15n, 'half-up'), 2n);
  assert.equal(rialToToman(15n, 'floor'), 1n);
  assert.equal(rialToToman(15n, 'ceil'), 2n);
  assert.equal(applyRate(1_000n, 7n, 'floor'), 0n);
  assert.equal(applyRate(1_000n, 7n, 'ceil'), 1n);
  assert.equal(applyRate(1_000n, 50n, 'half-up'), 5n);
  assert.equal(applyRate(1_000n, 50n, 'floor'), 5n);
});

test('decimal rate text is expanded without floating point', () => {
  assert.equal(rateToBps('7.5'), 750n);
  assert.equal(rateToBps('7'), 700n);
  assert.equal(rateToBps('0.0075'), 0n);
  assert.equal(codeOf(() => rateToBps('7.5e2')), 'INVALID_RATE');
  assert.equal(codeOf(() => rateToBps('1001')), 'INVALID_RATE');
  assert.equal(codeOf(() => tariff({ buyerFee: { mode: 'flat', toman: 1, rateBps: 100 } })), 'INVALID_FEE');
  assert.equal(codeOf(() => tariff({ buyerFee: { mode: 'flat' } })), 'INVALID_FEE');
});

test('only an owner-approved discount with a recorded reason changes the money', () => {
  const flat = settle({ discount: { target: 'buyerFee', mode: 'flat', toman: 100_000, reason: 'opening-week exemption', ownerApproved: true } });
  assert.equal(flat.lines.buyerFeeRial, 3_000_000n - 1_000_000n);
  assert.equal(flat.lines.discountRial, 1_000_000n);
  assert.equal(flat.discountApplied, true);
  assert.equal(flat.discountReason, 'opening-week exemption');
  const offHammer = settle({ discount: { target: 'hammer', mode: 'percent', ratePercent: '10', reason: 'second-lot courtesy', ownerApproved: true } });
  assert.equal(offHammer.lines.hammerNetRial, HAMMER_RIAL - 20_000_000n);
  assert.equal(offHammer.buyerPayableRial, HAMMER_RIAL - 20_000_000n - 20_000_000n + 3_000_000n);
  assert.equal(codeOf(() => settle({ discount: { target: 'buyerFee', mode: 'flat', toman: 100_000, reason: 'kind customer' } })), 'DISCOUNT_NOT_APPROVED');
  assert.equal(codeOf(() => settle({ discount: { target: 'buyerFee', mode: 'flat', toman: 100_000, ownerApproved: true } })), 'INVALID_FIELD');
  assert.equal(codeOf(() => settle({ discount: { target: 'entryFee', mode: 'flat', toman: 1, reason: 'x', ownerApproved: true } })), 'INVALID_DISCOUNT');
});

test('a discount cannot exceed the amount it applies to', () => {
  assert.equal(codeOf(() => settle({ discount: { target: 'buyerFee', mode: 'flat', toman: 4_000_000, reason: 'over the line', ownerApproved: true } })), 'DISCOUNT_OVERFLOW');
});

test('a proposed winner holds the money in place and issues no final invoice', () => {
  const result = settle({ outcome: { stage: 'proposed', hammerPriceToman: HAMMER_TOMAN }, paid: { entryFeeToman: 500_000, depositToman: 2_000_000 } });
  assert.equal(result.stage, 'proposed');
  assert.equal(result.finalInvoiceIssued, false);
  assert.equal(result.buyerPayableRial, null);
  assert.equal(result.sellerNetRial, null);
  assert.equal(result.refundableRial, 0n);
});

test('a cancelled auction refunds deposits and a rejected winner refunds the proposal it never approved', () => {
  const cancelled = settle({ outcome: { stage: 'cancelled' }, paid: { depositToman: 2_000_000 } });
  assert.equal(cancelled.finalInvoiceIssued, false);
  assert.equal(cancelled.refundableRial, 20_000_000n);
  assert.equal(cancelled.buyerPayableRial, 0n);
  assert.equal(cancelled.lines.entryFeeRial, 5_000_000n, 'cancelling a lot still keeps the entry fee');
  const rejected = settle({ outcome: { stage: 'rejected', hammerPriceToman: HAMMER_TOMAN, ownerDecisionAt: DAY }, paid: { depositToman: 2_000_000 } });
  assert.equal(rejected.finalInvoiceIssued, false);
  assert.equal(rejected.refundableRial, 20_000_000n);
  assert.equal(rejected.buyerPayableRial, 0n);
});

test('a confirmed winner needs a recorded owner decision, and a default leaves the deposit rule undecided', () => {
  assert.equal(codeOf(() => computeSettlement({ tariff: tariff(), outcome: { stage: 'confirmed', hammerPriceToman: HAMMER_TOMAN } })), 'INVALID_FIELD');
  assert.equal(codeOf(() => computeSettlement({ tariff: tariff(), outcome: { stage: 'ascended', hammerPriceToman: HAMMER_TOMAN } })), 'INVALID_OUTCOME');
  assert.equal(codeOf(() => computeSettlement({ tariff: tariff(), outcome: { stage: 'rejected', ownerDecisionAt: DAY } })), 'INVALID_OUTCOME');
  const defaulted = settle({ outcome: { stage: 'defaulted', hammerPriceToman: HAMMER_TOMAN, ownerDecisionAt: DAY } });
  assert.equal(defaulted.finalInvoiceIssued, false);
  assert.equal(defaulted.buyerPayableRial, null);
  assert.equal(defaulted.refundableRial, null);
  assert.ok(defaulted.pendingOwnerDecisions.includes(PENDING_OWNER_DECISIONS.depositCaptureOnDefault));
});

test('reconciling transactions catches a second refund of the same deposit', () => {
  const loser = settle({ outcome: { stage: 'not-winner', hammerPriceToman: HAMMER_TOMAN }, paid: { depositToman: 2_000_000 } });
  const once = reconcileSettlement({ settlement: loser, transactions: [{ id: 'rf-1', kind: 'deposit', direction: 'refund', rial: 20_000_000 }] });
  assert.equal(once.balanced, true);
  const twice = reconcileSettlement({ settlement: loser, transactions: [
    { id: 'rf-1', kind: 'deposit', direction: 'refund', rial: 20_000_000 },
    { id: 'rf-2', kind: 'deposit', direction: 'refund', toman: 2_000_000 }
  ] });
  assert.equal(twice.balanced, false);
  assert.ok(twice.issues.some((issue) => issue.code === 'OVER_REFUND'));
});

test('reconciling refuses to refund an entry fee and flags a repeated transaction id', () => {
  const winner = settle();
  const report = reconcileSettlement({ settlement: winner, transactions: [
    { id: 'in-1', kind: 'entry', direction: 'capture', toman: 500_000 },
    { id: 'in-1', kind: 'entry', direction: 'refund', toman: 500_000 }
  ] });
  assert.ok(report.issues.some((issue) => issue.code === 'ENTRY_FEE_IS_NOT_REFUNDABLE'));
  assert.ok(report.issues.some((issue) => issue.code === 'DUPLICATE_TRANSACTION_ID'));
  assert.equal(report.balanced, false);
});

test('an invoice reconciles against payments as open, settled, or overpaid', () => {
  const winner = settle();
  const open = reconcileSettlement({ settlement: winner, transactions: [{ id: 'p-1', kind: 'buyer', direction: 'capture', toman: 10_000_000 }] });
  assert.equal(open.status, 'invoice-open');
  assert.equal(open.balanced, true);
  const settled = reconcileSettlement({ settlement: winner, transactions: [{ id: 'p-1', kind: 'buyer', direction: 'capture', rial: 183_000_000 }] });
  assert.equal(settled.status, 'invoice-settled');
  const over = reconcileSettlement({ settlement: winner, transactions: [{ id: 'p-1', kind: 'buyer', direction: 'capture', toman: 19_000_000 }] });
  assert.equal(over.balanced, false);
  assert.ok(over.issues.some((issue) => issue.code === 'OVERPAYMENT'));
  const proposal = settle({ outcome: { stage: 'proposed', hammerPriceToman: HAMMER_TOMAN } });
  assert.equal(reconcileSettlement({ settlement: proposal, transactions: [] }).status, 'no-invoice');
});

test('reconciliation rejects a record from a different engine build or malformed ledger rows', () => {
  const winner = settle();
  assert.equal(codeOf(() => reconcileSettlement({ settlement: { ...winner, engineVersion: '0.1.0' }, transactions: [] })), 'ENGINE_VERSION_MISMATCH');
  const messy = reconcileSettlement({ settlement: winner, transactions: [null, { id: 'x', kind: 'graft', direction: 'capture', toman: 1 }, { id: 'y', kind: 'buyer', direction: 'mint', toman: 1 }] });
  assert.equal(messy.balanced, false);
  assert.deepEqual(messy.issues.map((issue) => issue.code), ['MALFORMED_TRANSACTION', 'UNKNOWN_KIND', 'UNKNOWN_DIRECTION']);
});

test('the customer-facing pre-entry disclosure states the entry fee, the deposit and the fee exposure', () => {
  const disclosure = discloseEntryCosts(tariff({ buyerFee: { mode: 'percent', ratePercent: '5' }, shipping: { payer: 'buyer', estimateToman: 100_000 } }));
  assert.equal(disclosure.entryFeeRial, 5_000_000n);
  assert.equal(disclosure.entryFeeRefundable, false);
  assert.equal(disclosure.entryFeeDeductedFromPrice, false);
  assert.equal(disclosure.depositRial, 20_000_000n);
  assert.equal(disclosure.depositRefundable, true);
  assert.equal(disclosure.payableNowRial, 25_000_000n);
  assert.equal(disclosure.buyerFee.mode, 'percent');
  assert.equal(disclosure.buyerFee.amountRial, null);
  assert.equal(disclosure.buyerFee.amountToman, null, 'a percentage of an unknown hammer price is not a number to display');
  assert.equal(disclosure.shippingEstimateRial, 1_000_000n);
  assert.equal(disclosure.shippingConfirmed, false);
  // Every figure a screen or a notice shows arrives in toman as well, so no consumer divides by ten itself. The
  // mirrors are BigInt like the rest of the engine; the route's wire replacer is what turns them into numbers.
  assert.equal(disclosure.entryFeeToman, 500_000n);
  assert.equal(disclosure.depositToman, 2_000_000n);
  assert.equal(disclosure.payableNowToman, 2_500_000n);
  assert.equal(disclosure.shippingEstimateToman, 100_000n);
  const flat = discloseEntryCosts(tariff({ buyerFee: { mode: 'flat', toman: 300_000 }, shipping: { payer: 'none' } }));
  assert.equal(flat.buyerFee.amountToman, 300_000n);
  assert.equal(flat.shippingEstimateToman, flat.shippingEstimateRial / 10n, 'the mirror matches the rial line rather than inventing a null');
  assert.throws(() => JSON.stringify(flat), /Do not know how to serialize a BigInt/, 'the engine never silently approximates its own numbers');
});

test('tariff input is validated narrowly and the accepted shape cannot be mutated', () => {
  const pinned = tariff();
  assert.ok(Object.isFrozen(pinned));
  assert.ok(Object.isFrozen(pinned.buyerFee));
  assert.equal(codeOf(() => validateTariff({ tariffId: 'x', buyerFee: { mode: 'flat', toman: 1 }, depositToman: 0, entryFeeToman: 0 })), null);
  assert.equal(codeOf(() => validateTariff({ entryFeeToman: 1 })), 'INVALID_FIELD');
  assert.equal(codeOf(() => validateTariff({ tariffId: 'x', commissionToman: 5 })), 'UNKNOWN_FIELD');
  assert.equal(codeOf(() => validateTariff({ tariffId: 'x', rounding: 'bankers' })), 'INVALID_TARIFF');
  assert.equal(codeOf(() => validateTariff({ tariffId: 'x', shipping: { payer: 'courier' } })), 'INVALID_TARIFF');
  assert.equal(codeOf(() => validateTariff({ tariffId: 'x', shipping: { payer: 'buyer' } })), 'INVALID_TARIFF');
  assert.equal(codeOf(() => validateTariff({ tariffId: 'x', buyerFee: { mode: 'percent', rateBps: 500, ratePercent: '5' } })), 'INVALID_FEE');
  assert.equal(codeOf(() => settle({ tariff: pinned, outcome: { stage: 'confirmed', hammerPriceToman: HAMMER_TOMAN, ownerDecisionAt: DAY, extra: 1 } })), 'UNKNOWN_FIELD');
  assert.equal(codeOf(() => settle({ tariff: pinned, outcome: { stage: 'open' }, paid: { bonusToman: 1 } })), 'UNKNOWN_FIELD');
});

test('the same inputs always produce the same record, and the record fingerprint is stable', async () => {
  const a = settle();
  const b = settle();
  assert.equal(canonicalSettlement(a), canonicalSettlement(b));
  assert.ok(Object.isFrozen(a));
  assert.ok(Object.isFrozen(a.pendingOwnerDecisions));
  assert.equal(a.pendingOwnerDecisions.length, 0);
  assert.ok(!a.pendingOwnerDecisions.includes(PENDING_OWNER_DECISIONS.buyerFeePercentBasis));
  const flatPercent = settle({ tariff: tariff({ buyerFee: { mode: 'percent', rateBps: 500 } }) });
  assert.ok(flatPercent.pendingOwnerDecisions.includes(PENDING_OWNER_DECISIONS.buyerFeePercentBasis));
  const digest = await fingerprint(a);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(digest, await fingerprint(b));
  assert.notEqual(digest, await fingerprint(flatPercent));
});

test('a stored tariff revives to exactly the amounts that were agreed', () => {
  const pinned = tariff({ buyerFee: { mode: 'percent', rateBps: 750 }, shipping: { payer: 'buyer', estimateToman: 100_000, toman: 150_000, confirmed: true } });
  const serialized = JSON.parse(JSON.stringify(pinned, (key, value) => (typeof value === 'bigint' ? Number(value) : value)));
  const revived = reviveTariff(serialized);
  assert.equal(canonicalSettlement(revived), canonicalSettlement(pinned));
  const settled = computeSettlement({ tariff: revived, outcome: { stage: 'confirmed', hammerPriceToman: HAMMER_TOMAN, ownerDecisionAt: DAY }, paid: { depositToman: 2_000_000 } });
  assert.equal(settled.lines.buyerFeeRial, applyRate(HAMMER_RIAL, 750n, 'half-up'));
  assert.equal(settled.lines.shippingRial, 1_500_000n);
  assert.equal(settled.buyerPayableRial, HAMMER_RIAL - 20_000_000n + 15_000_000n + 1_500_000n);
});

test('a stored tariff with a lost amount is refused instead of quietly becoming zero', () => {
  const base = { tariffId: 't', rounding: 'half-up', deposit: { rial: 0, toman: 0 }, buyerFee: { mode: 'none', rial: 0, rateBps: 0 }, sellerFee: { mode: 'none', rial: 0, rateBps: 0 }, shipping: { payer: 'none', confirmed: false, confirmedRial: 0, estimatedRial: 0 } };
  assert.equal(codeOf(() => reviveTariff({ ...base, entryFee: { rial: 1000, toman: 0 } })), 'AMOUNT_MISMATCH');
  assert.equal(codeOf(() => reviveTariff(base)), 'INVALID_TARIFF');
  assert.equal(codeOf(() => reviveTariff({ ...base, entryFee: { rial: 0, toman: 0 }, shipping: { payer: 'courier', confirmed: false } })), 'INVALID_TARIFF');
  assert.equal(codeOf(() => reviveTariff({ ...base, entryFee: { rial: 0, toman: 0 }, shipping: { payer: 'none', confirmed: 'yes' } })), 'INVALID_TARIFF');
  assert.equal(codeOf(() => reviveTariff({ ...base, entryFee: { rial: 0, toman: 0 }, currency: 'USD' })), 'INVALID_CURRENCY');
});

test('a percentage fee on an open stage carries no invented totals', () => {
  const open = settle({ outcome: { stage: 'open' }, paid: { entryFeeToman: 500_000, depositToman: 2_000_000 } });
  assert.equal(open.lines.hammerRial, null);
  assert.equal(open.buyerPayableRial, null);
  assert.equal(open.refundableRial, null);
  assert.equal(open.finalInvoiceIssued, false);
  assert.equal(open.lines.paidAlreadyRial, 25_000_000n);
});
