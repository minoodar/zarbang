// Auction Fee Engine — the single source of truth for auction money.
//
// Pure computation only: no D1, no fetch, no env. Routes and the admin panel must call this module
// instead of re-deriving amounts, so a bid sheet, an invoice and a settlement report can never
// disagree. It is deliberately inert until a route consumes it.
//
// Two invariants that no caller may relax:
//   - Money is exact integer arithmetic. Every amount is a BigInt in rial; percentages are integer
//     basis points. No floating-point value ever enters a total.
//   - A proposed winner is not a winner. Until the owner confirms, no payable invoice exists.

export const FEE_ENGINE_VERSION = '1.0.0';

export const TOMAN_IN_RIAL = 10n;
export const CURRENCY = 'IRR';

export const FEE_MODES = Object.freeze(['flat', 'percent', 'none']);
export const SHIPPING_PAYERS = Object.freeze(['buyer', 'seller', 'none']);
export const ROUNDING_MODES = Object.freeze(['half-up', 'ceil', 'floor']);
export const DISCOUNT_TARGETS = Object.freeze(['hammer', 'buyerFee', 'sellerFee', 'shipping']);

export const SETTLEMENT_STAGES = Object.freeze([
  'pre-entry', 'open', 'proposed', 'confirmed', 'not-winner', 'rejected', 'cancelled', 'defaulted'
]);

// Rules the Owner has not decided yet. The engine refuses to guess a value for these; a caller
// that needs one must take an owner decision first and record it. `latePaymentPenalty` is listed but
// never emitted, because no settlement rule computes one: there is no payment due date in the schema,
// so the decision has to be taken and coded before any invoice can carry such a line.
export const PENDING_OWNER_DECISIONS = Object.freeze({
  depositCaptureOnDefault: 'deposit-capture-on-default-fee-penalty',
  latePaymentPenalty: 'late-payment-penalty-rate',
  buyerFeePercentBasis: 'buyer-fee-percent-basis-hammer-only'
});

const AMOUNT_LIMIT_RIAL = 4_000_000_000_000n;
const RATE_BPS_LIMIT = 100_000n;

export class FeeEngineError extends Error {
  constructor(code, detail) {
    super(`${code}: ${detail}`);
    this.name = 'FeeEngineError';
    this.code = code;
    this.detail = detail;
  }
}

function fail(code, detail) { throw new FeeEngineError(code, detail); }

function exactRial(value, field) {
  if (typeof value === 'bigint') {
    if (value < 0n) fail('NEGATIVE_AMOUNT', `${field} may not be negative`);
    if (value > AMOUNT_LIMIT_RIAL) fail('AMOUNT_OVERFLOW', `${field} exceeds the supported ceiling`);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail('NON_INTEGER_AMOUNT', `${field} must be an integer`);
    if (value < 0) fail('NEGATIVE_AMOUNT', `${field} may not be negative`);
    if (value > 1_000_000_000_000) fail('AMOUNT_OVERFLOW', `${field} exceeds the supported ceiling`);
    return BigInt(value);
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = BigInt(value);
    if (parsed > AMOUNT_LIMIT_RIAL) fail('AMOUNT_OVERFLOW', `${field} exceeds the supported ceiling`);
    return parsed;
  }
  return fail('INVALID_AMOUNT', `${field} must be an integer amount, got ${typeof value}`);
}

function tomanInput(value, field) { return exactRial(value, field) * TOMAN_IN_RIAL; }

function tomanAmount(value, field) {
  const rial = tomanInput(value, field);
  return { rial, toman: rial / TOMAN_IN_RIAL };
}

export function toRial({ toman, rial }) {
  if (rial != null && toman != null) {
    if (exactRial(rial, 'rial') !== tomanInput(toman, 'toman')) fail('AMOUNT_MISMATCH', 'rial and toman disagree');
  }
  if (rial != null) return exactRial(rial, 'rial');
  if (toman != null) return tomanInput(toman, 'toman');
  return fail('INVALID_AMOUNT', 'an amount needs either toman or rial');
}

function integerPart(value, field, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail('INVALID_RATE', `${field} must be an integer between ${min} and ${max}`);
  }
  return BigInt(value);
}

function requiredText(value, field, max = 200) {
  if (typeof value !== 'string' || !value.trim()) fail('INVALID_FIELD', `${field} must be a non-empty string`);
  if (value.length > max) fail('INVALID_FIELD', `${field} is longer than ${max} characters`);
  return value.trim();
}

function knownKeys(source, allowed, label) {
  Object.keys(source).forEach((key) => {
    if (!allowed.includes(key)) fail('UNKNOWN_FIELD', `${label} does not accept "${key}"`);
  });
}

// "7.5" -> 750. Decimal text is expanded digit by digit so no float ever represents a rate.
export function rateToBps(input) {
  if (typeof input === 'number' && Number.isSafeInteger(input) && input >= 0) return integerPart(input * 100, 'rateBps', 0, Number(RATE_BPS_LIMIT));
  if (typeof input !== 'string' || !/^\d{1,4}(\.\d{1,4})?$/.test(input.trim())) fail('INVALID_RATE', 'a percent rate must be plain decimal text such as "7" or "7.5"');
  const [whole, fraction = ''] = input.trim().split('.');
  const padded = (fraction + '0000').slice(0, 4);
  const bps = BigInt(whole) * 100n + BigInt(padded.slice(0, 2));
  if (bps > RATE_BPS_LIMIT) fail('INVALID_RATE', 'a fee rate may not exceed 1000 percent');
  return bps;
}

function normalizeFee(raw, label) {
  if (raw == null) return Object.freeze({ mode: 'none', rateBps: 0n, rial: 0n });
  if (typeof raw !== 'object') fail('INVALID_FEE', `${label} must be an object`);
  knownKeys(raw, ['mode', 'toman', 'rial', 'rateBps', 'ratePercent'], label);
  const mode = raw.mode === undefined ? (raw.rateBps !== undefined || raw.ratePercent !== undefined ? 'percent' : 'flat') : raw.mode;
  if (!FEE_MODES.includes(mode)) fail('INVALID_FEE', `${label}.mode must be one of ${FEE_MODES.join(', ')}`);
  if (mode === 'none') {
    if (raw.toman != null || raw.rial != null || raw.rateBps != null || raw.ratePercent != null) fail('INVALID_FEE', `${label} with mode "none" carries no amount or rate`);
    return Object.freeze({ mode: 'none', rateBps: 0n, rial: 0n });
  }
  if (mode === 'flat') {
    if (raw.rateBps != null || raw.ratePercent != null) fail('INVALID_FEE', `${label} with mode "flat" carries no rate`);
    if (raw.toman == null && raw.rial == null) fail('INVALID_FEE', `${label} with mode "flat" needs an amount`);
    return Object.freeze({ mode: 'flat', rateBps: 0n, rial: toRial(raw) });
  }
  if (raw.toman != null || raw.rial != null) fail('INVALID_FEE', `${label} with mode "percent" carries a rate, not an amount`);
  if (raw.rateBps != null && raw.ratePercent != null) fail('INVALID_FEE', `${label} takes either rateBps or ratePercent`);
  const bps = raw.rateBps != null ? integerPart(raw.rateBps, `${label}.rateBps`, 0, Number(RATE_BPS_LIMIT)) : rateToBps(raw.ratePercent);
  return Object.freeze({ mode: 'percent', rateBps: bps, rial: 0n });
}

const TARIFF_KEYS = ['tariffId', 'entryFeeToman', 'depositToman', 'buyerFee', 'sellerFee', 'shipping', 'rounding', 'notes'];

export function validateTariff(input) {
  if (!input || typeof input !== 'object') fail('INVALID_TARIFF', 'a tariff must be an object');
  knownKeys(input, TARIFF_KEYS, 'tariff');
  const tariffId = requiredText(input.tariffId, 'tariffId', 64);
  const rounding = input.rounding === undefined ? 'half-up' : input.rounding;
  if (!ROUNDING_MODES.includes(rounding)) fail('INVALID_TARIFF', `rounding must be one of ${ROUNDING_MODES.join(', ')}`);
  const shipping = input.shipping === undefined ? {} : input.shipping;
  if (typeof shipping !== 'object') fail('INVALID_TARIFF', 'shipping must be an object');
  knownKeys(shipping, ['payer', 'toman', 'rial', 'confirmed', 'estimateToman', 'estimateRial'], 'shipping');
  const payer = shipping.payer === undefined ? 'none' : shipping.payer;
  if (!SHIPPING_PAYERS.includes(payer)) fail('INVALID_TARIFF', `shipping.payer must be one of ${SHIPPING_PAYERS.join(', ')}`);
  const hasConfirmed = shipping.toman != null || shipping.rial != null;
  const hasEstimate = shipping.estimateToman != null || shipping.estimateRial != null;
  if (!hasConfirmed && !hasEstimate && payer !== 'none') fail('INVALID_TARIFF', 'shipping.payer is set without any shipping amount');
  const confirmedAmount = hasConfirmed ? toRial(shipping) : null;
  const estimatedAmount = hasEstimate
    ? toRial({ toman: shipping.estimateToman, rial: shipping.estimateRial })
    : confirmedAmount;
  if (confirmedAmount == null && shipping.confirmed === true) fail('INVALID_TARIFF', 'shipping.confirmed is true with no confirmed amount');
  const normalized = {
    tariffId,
    currency: CURRENCY,
    rounding,
    entryFee: tomanAmount(input.entryFeeToman ?? 0, 'entryFeeToman'),
    deposit: tomanAmount(input.depositToman ?? 0, 'depositToman'),
    buyerFee: normalizeFee(input.buyerFee, 'buyerFee'),
    sellerFee: normalizeFee(input.sellerFee, 'sellerFee'),
    shipping: Object.freeze({
      payer,
      confirmed: confirmedAmount != null && shipping.confirmed === true,
      confirmedRial: confirmedAmount ?? 0n,
      estimatedRial: estimatedAmount ?? 0n
    })
  };
  if (input.notes !== undefined) normalized.notes = requiredText(input.notes, 'notes', 500);
  normalized.entryFee = Object.freeze(normalized.entryFee);
  normalized.deposit = Object.freeze(normalized.deposit);
  return Object.freeze(normalized);
}

// Reading back a tariff this module stored. validateTariff takes an owner's input; this takes the engine's own
// serialized shape, where a missing amount must never silently become zero, because that number is what a
// customer is charged. Anything inconsistent is refused instead of approximated.
export function reviveTariff(stored) {
  if (!stored || typeof stored !== 'object') fail('INVALID_TARIFF', 'a stored tariff must be an object');
  const tariffId = requiredText(stored.tariffId, 'tariffId', 64);
  const rounding = stored.rounding;
  if (!ROUNDING_MODES.includes(rounding)) fail('INVALID_TARIFF', 'a stored tariff needs a known rounding rule');
  if (stored.currency !== undefined && stored.currency !== CURRENCY) fail('INVALID_CURRENCY', `unsupported stored currency ${String(stored.currency)}`);
  const amount = (raw, field) => {
    if (!raw || typeof raw !== 'object') fail('INVALID_TARIFF', `${field} must be a stored amount`);
    const rial = exactRial(raw.rial, `${field}.rial`);
    const toman = exactRial(raw.toman, `${field}.toman`);
    if (rial !== toman * TOMAN_IN_RIAL) fail('AMOUNT_MISMATCH', `${field} rial and toman disagree`);
    return Object.freeze({ rial, toman });
  };
  const fee = (raw, label) => {
    if (!raw || typeof raw !== 'object' || !FEE_MODES.includes(raw.mode)) fail('INVALID_TARIFF', `${label} must be a stored fee`);
    const rateBps = exactRial(raw.rateBps ?? 0, `${label}.rateBps`);
    if (rateBps > RATE_BPS_LIMIT) fail('INVALID_RATE', `${label} rate is out of range`);
    return Object.freeze({ mode: raw.mode, rateBps, rial: exactRial(raw.rial ?? 0, `${label}.rial`) });
  };
  const shipping = stored.shipping;
  if (!shipping || typeof shipping !== 'object' || !SHIPPING_PAYERS.includes(shipping.payer)) fail('INVALID_TARIFF', 'shipping must be a stored delivery rule');
  if (shipping.confirmed !== true && shipping.confirmed !== false) fail('INVALID_TARIFF', 'shipping.confirmed must be a boolean');
  const revived = {
    tariffId,
    currency: CURRENCY,
    rounding,
    entryFee: amount(stored.entryFee, 'entryFee'),
    deposit: amount(stored.deposit, 'deposit'),
    buyerFee: fee(stored.buyerFee, 'buyerFee'),
    sellerFee: fee(stored.sellerFee, 'sellerFee'),
    shipping: Object.freeze({
      payer: shipping.payer,
      confirmed: shipping.confirmed,
      confirmedRial: exactRial(shipping.confirmedRial ?? 0, 'shipping.confirmedRial'),
      estimatedRial: exactRial(shipping.estimatedRial ?? 0, 'shipping.estimatedRial')
    })
  };
  if (stored.notes !== undefined) revived.notes = requiredText(stored.notes, 'notes', 500);
  return Object.freeze(revived);
}

// Percent math in one place: (base * bps) / 10000, exact, with the tariff's rounding rule.
export function applyRate(baseRial, rateBps, rounding = 'half-up') {
  const base = exactRial(baseRial, 'baseRial');
  const rate = typeof rateBps === 'bigint' ? rateBps : BigInt(integerPart(rateBps, 'rateBps', 0, Number(RATE_BPS_LIMIT)));
  if (rate < 0n) fail('NEGATIVE_RATE', 'a fee rate may not be negative');
  if (rate > RATE_BPS_LIMIT) fail('INVALID_RATE', 'a fee rate may not exceed 1000 percent');
  if (rate === 0n || base === 0n) return 0n;
  const product = base * rate;
  const quotient = product / 10000n;
  const remainder = product % 10000n;
  if (rounding === 'ceil' && remainder > 0n) return quotient + 1n;
  if (rounding === 'half-up' && remainder * 2n >= 10000n) return quotient + 1n;
  return quotient;
}

export function rialToToman(rial, rounding = 'half-up') {
  const amount = exactRial(rial, 'rial');
  const quotient = amount / TOMAN_IN_RIAL;
  const remainder = amount % TOMAN_IN_RIAL;
  if (remainder === 0n) return quotient;
  if (rounding === 'ceil') return quotient + 1n;
  if (rounding === 'half-up' && remainder * 2n >= TOMAN_IN_RIAL) return quotient + 1n;
  return quotient;
}

function normalizeDiscount(raw) {
  if (raw == null) return Object.freeze({ applied: false, rial: 0n });
  if (typeof raw !== 'object') fail('INVALID_DISCOUNT', 'a discount must be an object');
  knownKeys(raw, ['target', 'mode', 'toman', 'rial', 'ratePercent', 'rateBps', 'reason', 'ownerApproved'], 'discount');
  const target = raw.target;
  if (!DISCOUNT_TARGETS.includes(target)) fail('INVALID_DISCOUNT', `target must be one of ${DISCOUNT_TARGETS.join(', ')}`);
  const ownerApproved = raw.ownerApproved === true;
  if (!ownerApproved) fail('DISCOUNT_NOT_APPROVED', 'a discount or exemption needs ownerApproved === true');
  const reason = requiredText(raw.reason, 'discount.reason', 500);
  const mode = raw.mode === undefined ? (raw.rateBps != null || raw.ratePercent != null ? 'percent' : 'flat') : raw.mode;
  if (!FEE_MODES.includes(mode) || mode === 'none') fail('INVALID_DISCOUNT', 'discount.mode must be "flat" or "percent"');
  return Object.freeze({
    applied: true, target, mode, reason, ownerApproved,
    flatRial: mode === 'flat' ? toRial(raw) : 0n,
    rateBps: mode === 'percent'
      ? (raw.rateBps != null ? BigInt(integerPart(raw.rateBps, 'discount.rateBps', 0, Number(RATE_BPS_LIMIT))) : rateToBps(raw.ratePercent))
      : 0n
  });
}

// What the customer must see before entering, from §6.5: entry fee, deposit, and the fee exposure.
// Every amount carries a toman mirror so no consumer — the public page, a notice, the owner panel — ever divides by
// ten itself. The mirror is exact because a tariff is authored in whole toman; `rialToToman` still decides the
// rounding rather than a caller silently truncating.
export function discloseEntryCosts(tariffInput) {
  const tariff = tariffInput && tariffInput.tariffId ? tariffInput : validateTariff(tariffInput);
  const hammerUnknown = null;
  const percentageExposure = (fee) => fee.mode === 'percent'
    ? { mode: 'percent', rateBps: fee.rateBps, amountRial: hammerUnknown, amountToman: hammerUnknown }
    : { mode: fee.mode, rateBps: 0n, amountRial: fee.rial, amountToman: rialToToman(fee.rial) };
  const payableNow = tariff.entryFee.rial + tariff.deposit.rial;
  return Object.freeze({
    stage: 'pre-entry',
    tariffId: tariff.tariffId,
    currency: CURRENCY,
    entryFeeRial: tariff.entryFee.rial,
    entryFeeToman: rialToToman(tariff.entryFee.rial),
    entryFeeRefundable: false,
    entryFeeDeductedFromPrice: false,
    depositRial: tariff.deposit.rial,
    depositToman: rialToToman(tariff.deposit.rial),
    depositRefundable: true,
    buyerFee: percentageExposure(tariff.buyerFee),
    shippingPayer: tariff.shipping.payer,
    shippingEstimateRial: tariff.shipping.estimatedRial,
    shippingEstimateToman: rialToToman(tariff.shipping.estimatedRial),
    shippingConfirmed: tariff.shipping.confirmed,
    // A deposit plus an entry fee are what the customer actually pays to take part; the hammer price
    // and the percentage fee are not knowable yet, so they are never summed into a fake total.
    payableNowRial: payableNow,
    payableNowToman: rialToToman(payableNow)
  });
}

const DECISION_STAGES = ['confirmed', 'rejected', 'defaulted'];
const HAMMER_STAGES = ['confirmed', 'rejected', 'defaulted'];

function assertOutcome(outcome) {
  if (!outcome || typeof outcome !== 'object') fail('INVALID_OUTCOME', 'an outcome must be an object');
  knownKeys(outcome, ['stage', 'hammerPriceToman', 'hammerPriceRial', 'ownerDecisionAt'], 'outcome');
  const stage = requiredText(outcome.stage, 'outcome.stage', 32);
  if (!SETTLEMENT_STAGES.includes(stage)) fail('INVALID_OUTCOME', `outcome.stage must be one of ${SETTLEMENT_STAGES.join(', ')}`);
  const hasHammer = outcome.hammerPriceRial != null || outcome.hammerPriceToman != null;
  const hammer = () => toRial({ toman: outcome.hammerPriceToman, rial: outcome.hammerPriceRial });
  // An owner decision must be attributable in the record, so an invoice cannot be produced by a
  // silent auto-confirmation path that never stores who decided and when.
  const ownerDecisionAt = DECISION_STAGES.includes(stage)
    ? requiredText(outcome.ownerDecisionAt, 'outcome.ownerDecisionAt', 64)
    : (outcome.ownerDecisionAt === undefined ? null : requiredText(outcome.ownerDecisionAt, 'outcome.ownerDecisionAt', 64));
  if (HAMMER_STAGES.includes(stage) && !hasHammer) fail('INVALID_OUTCOME', `${stage} needs a hammer price`);
  if (!hasHammer) return { stage, hammerRial: stage === 'pre-entry' || stage === 'open' ? null : 0n, ownerDecisionAt };
  return { stage, hammerRial: hammer(), ownerDecisionAt };
}

function paidInput(raw) {
  if (raw == null) return { entryRial: 0n, depositRial: 0n, buyerRial: 0n };
  if (typeof raw !== 'object') fail('INVALID_PAID', 'paid must be an object');
  knownKeys(raw, ['entryFeeToman', 'entryFeeRial', 'depositToman', 'depositRial', 'buyerToman', 'buyerRial'], 'paid');
  return {
    entryRial: raw.entryFeeRial != null || raw.entryFeeToman != null ? toRial({ rial: raw.entryFeeRial, toman: raw.entryFeeToman }) : 0n,
    depositRial: raw.depositRial != null || raw.depositToman != null ? toRial({ rial: raw.depositRial, toman: raw.depositToman }) : 0n,
    buyerRial: raw.buyerRial != null || raw.buyerToman != null ? toRial({ rial: raw.buyerRial, toman: raw.buyerToman }) : 0n
  };
}

export function computeSettlement(input) {
  if (!input || typeof input !== 'object') fail('INVALID_INPUT', 'computeSettlement takes one object');
  knownKeys(input, ['tariff', 'outcome', 'paid', 'discount'], 'input');
  const tariff = input.tariff && input.tariff.tariffId ? input.tariff : validateTariff(input.tariff);
  const outcome = assertOutcome(input.outcome);
  const paid = paidInput(input.paid);
  const discount = normalizeDiscount(input.discount);
  const rounding = tariff.rounding;

  if (paid.entryRial > tariff.entryFee.rial) fail('OVERPAID_ENTRY', 'entry fee paid exceeds the pinned tariff amount');
  if (paid.depositRial > tariff.deposit.rial) fail('OVERPAID_DEPOSIT', 'deposit paid exceeds the pinned tariff amount');

  const hammer = outcome.hammerRial ?? 0n;
  const feeOn = (fee) => fee.mode === 'percent' ? applyRate(hammer, fee.rateBps, rounding) : fee.rial;
  let buyerFeeRial = feeOn(tariff.buyerFee);
  let sellerFeeRial = feeOn(tariff.sellerFee);
  const discountOn = (amount) => discount.mode === 'percent' ? applyRate(amount, discount.rateBps, rounding) : discount.flatRial;
  const shippingFull = tariff.shipping.confirmed ? tariff.shipping.confirmedRial : tariff.shipping.estimatedRial;
  let discountRial = 0n;
  if (discount.applied) {
    const base = discount.target === 'buyerFee' ? buyerFeeRial
      : discount.target === 'sellerFee' ? sellerFeeRial
        : discount.target === 'shipping' ? shippingFull
          : hammer;
    discountRial = discountOn(base);
    if (discountRial > base) fail('DISCOUNT_OVERFLOW', 'a discount may not exceed the amount it applies to');
    if (discount.target === 'buyerFee') buyerFeeRial -= discountRial;
    if (discount.target === 'sellerFee') sellerFeeRial -= discountRial;
  }

  const shipping = discount.applied && discount.target === 'shipping' ? shippingFull - discountRial : shippingFull;
  const buyerShipping = tariff.shipping.payer === 'buyer' ? shipping : 0n;
  const sellerShipping = tariff.shipping.payer === 'seller' ? shipping : 0n;
  const hammerNet = discount.applied && discount.target === 'hammer' ? hammer - discountRial : hammer;

  const pendingOwnerDecisions = [];
  let buyerPayableRial = null;
  let refundableRial = null;
  let sellerNetRial = null;
  let finalInvoiceIssued = false;
  // How much of the captured deposit the invoice absorbs. It is a number in the record, not an inference, because the
  // deposit state and the ledger have to agree on it afterwards: applying a deposit to an invoice is a credit and is
  // never booked as a refund. Null wherever the deposit's fate is still an owner decision.
  let depositCreditRial = 0n;

  if (outcome.stage === 'confirmed') {
    // §6.3: price, minus the deposit already taken, plus the buyer's own fee and delivery share.
    // The entry fee is absent on purpose: it was paid separately and never reduces the price.
    const credit = paid.depositRial > hammerNet ? hammerNet : paid.depositRial;
    buyerPayableRial = hammerNet - credit + buyerFeeRial + buyerShipping;
    if (buyerPayableRial < 0n) fail('NEGATIVE_BALANCE', 'the computed buyer balance is negative');
    refundableRial = paid.depositRial - credit;
    depositCreditRial = credit;
    sellerNetRial = hammerNet - sellerFeeRial - sellerShipping;
    finalInvoiceIssued = true;
  } else if (outcome.stage === 'proposed') {
    // Nothing is payable and nothing is refunded until the owner decides.
    refundableRial = 0n;
    sellerNetRial = null;
  } else if (outcome.stage === 'not-winner' || outcome.stage === 'rejected' || outcome.stage === 'cancelled') {
    refundableRial = paid.depositRial;
    buyerPayableRial = 0n;
    sellerNetRial = 0n;
  } else if (outcome.stage === 'defaulted') {
    buyerPayableRial = null;
    sellerNetRial = null;
    // Forfeiting a deposit is a legal rule the Owner has not set, so it stays uncomputed.
    refundableRial = null;
    depositCreditRial = null;
    pendingOwnerDecisions.push(PENDING_OWNER_DECISIONS.depositCaptureOnDefault);
  }

  if (finalInvoiceIssued) {
    if (tariff.buyerFee.mode === 'percent') pendingOwnerDecisions.push(PENDING_OWNER_DECISIONS.buyerFeePercentBasis);
    if (!tariff.shipping.confirmed && buyerShipping > 0n) pendingOwnerDecisions.push('shipping-amount-is-estimated-not-confirmed');
  }

  const paidAlreadyRial = paid.entryRial + paid.depositRial + paid.buyerRial;
  const lines = Object.freeze({
    entryFeeRial: tariff.entryFee.rial,
    depositRial: tariff.deposit.rial,
    hammerRial: outcome.stage === 'pre-entry' || outcome.stage === 'open' ? null : hammer,
    hammerNetRial: outcome.stage === 'pre-entry' || outcome.stage === 'open' ? null : hammerNet,
    buyerFeeRial,
    sellerFeeRial,
    shippingRial: shipping,
    shippingBuyerRial: buyerShipping,
    shippingSellerRial: sellerShipping,
    discountRial,
    depositCreditRial,
    paidAlreadyRial
  });

  return Object.freeze({
    engineVersion: FEE_ENGINE_VERSION,
    stage: outcome.stage,
    tariffId: tariff.tariffId,
    ownerDecisionAt: outcome.ownerDecisionAt,
    currency: CURRENCY,
    rounding,
    lines,
    buyerFeeMode: tariff.buyerFee.mode,
    buyerFeeRateBps: tariff.buyerFee.rateBps,
    sellerFeeMode: tariff.sellerFee.mode,
    sellerFeeRateBps: tariff.sellerFee.rateBps,
    shippingPayer: tariff.shipping.payer,
    shippingConfirmed: tariff.shipping.confirmed,
    discountApplied: discount.applied,
    discountReason: discount.applied ? discount.reason : null,
    finalInvoiceIssued,
    buyerPayableRial,
    buyerPayableToman: buyerPayableRial == null ? null : rialToToman(buyerPayableRial, rounding),
    refundableRial,
    refundableToman: refundableRial == null ? null : rialToToman(refundableRial, rounding),
    sellerNetRial,
    sellerNetToman: sellerNetRial == null ? null : rialToToman(sellerNetRial, rounding),
    pendingOwnerDecisions: Object.freeze(pendingOwnerDecisions)
  });
}

// A settlement must be reproducible: store the inputs and this record together, then recompute from
// the inputs instead of trusting a saved figure.
export function canonicalSettlement(settlement) {
  const stringify = (value) => typeof value === 'bigint' ? `${value}R` : value;
  const visit = (node) => Array.isArray(node)
    ? `[${node.map(visit).join(',')}]`
    : node && typeof node === 'object'
      ? `{${Object.keys(node).sort().map((key) => `${key}:${visit(node[key])}`).join(',')}}`
      : JSON.stringify(stringify(node) === undefined ? null : stringify(node));
  return visit(settlement);
}

export async function fingerprint(value) {
  const bytes = new TextEncoder().encode(typeof value === 'string' ? value : canonicalSettlement(value));
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

// Reconciliation is where a double refund or a double capture is caught, so it compares against what
// actually moved rather than what should move.
export function reconcileSettlement({ settlement, transactions }) {
  if (!settlement || typeof settlement !== 'object') fail('INVALID_SETTLEMENT', 'a settlement record is required');
  if (settlement.engineVersion !== FEE_ENGINE_VERSION) fail('ENGINE_VERSION_MISMATCH', `record was produced by ${String(settlement.engineVersion)}`);
  if (!Array.isArray(transactions)) fail('INVALID_TRANSACTIONS', 'transactions must be an array');
  const seen = new Set();
  const captured = { entry: 0n, deposit: 0n, buyer: 0n };
  const refunded = { entry: 0n, deposit: 0n, buyer: 0n };
  const issues = [];
  transactions.forEach((txn, index) => {
    if (!txn || typeof txn !== 'object') { issues.push({ index, code: 'MALFORMED_TRANSACTION' }); return; }
    const id = requiredText(txn.id, `transactions[${index}].id`, 120);
    if (seen.has(id)) issues.push({ index, code: 'DUPLICATE_TRANSACTION_ID', id });
    seen.add(id);
    const kind = txn.kind;
    if (!['entry', 'deposit', 'buyer'].includes(kind)) { issues.push({ index, code: 'UNKNOWN_KIND', kind: String(kind) }); return; }
    const amount = exactRial(txn.rial != null ? txn.rial : tomanInput(txn.toman, `transactions[${index}].toman`), `transactions[${index}]`);
    if (txn.direction === 'capture') captured[kind] += amount;
    else if (txn.direction === 'refund') refunded[kind] += amount;
    else issues.push({ index, code: 'UNKNOWN_DIRECTION', direction: String(txn.direction) });
  });
  const totalCaptured = captured.entry + captured.deposit + captured.buyer;
  const totalRefunded = refunded.entry + refunded.deposit + refunded.buyer;
  if (refunded.entry > 0n) issues.push({ code: 'ENTRY_FEE_IS_NOT_REFUNDABLE', amountRial: refunded.entry });
  if (settlement.lines.entryFeeRial != null && captured.entry > settlement.lines.entryFeeRial) issues.push({ code: 'ENTRY_OVERCAPTURE' });
  if (settlement.refundableRial != null && totalRefunded > settlement.refundableRial) issues.push({ code: 'OVER_REFUND', refundableRial: settlement.refundableRial, refundedRial: totalRefunded });
  if (settlement.buyerPayableRial != null && captured.buyer > settlement.buyerPayableRial) issues.push({ code: 'OVERPAYMENT', payableRial: settlement.buyerPayableRial, capturedRial: captured.buyer });
  let status = 'no-invoice';
  if (settlement.finalInvoiceIssued) {
    const outstanding = settlement.buyerPayableRial - captured.buyer;
    if (outstanding < 0n) issues.push({ code: 'OVERPAYMENT', payableRial: settlement.buyerPayableRial, capturedRial: captured.buyer });
    else status = outstanding > 0n ? 'invoice-open' : 'invoice-settled';
  }
  if (settlement.refundableRial != null) {
    const outstanding = settlement.refundableRial - (refunded.deposit + refunded.buyer);
    if (outstanding > 0n && status === 'no-invoice') status = 'refund-outstanding';
  }
  return Object.freeze({
    balanced: issues.length === 0,
    status,
    totalCapturedRial: totalCaptured,
    totalRefundedRial: totalRefunded,
    issues: Object.freeze(issues)
  });
}
