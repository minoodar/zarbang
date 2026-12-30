// Cleared-for-live gate. The wire contract below was reconciled against Zibal's own published IPG OpenAPI document
// (title "Zibal IPG API", server https://gateway.zibal.ir) — /v1/request, /start/{trackId}, /v1/verify, /v1/inquiry,
// both callback bodies, and the status and result-code tables — so no field name or code here is guessed. That review
// is one of the two things this flag waits on; the other is the Owner's authorization, with merchant credentials and a
// round-trip against the provider. Until both hold, the admin route refuses to enable the gateway and `/api/admin/ops`
// reports online payment as not ready.
export const ZIBAL_DOCS_VERIFIED = false;

const ZIBAL_API_BASE = "https://gateway.zibal.ir/v1";
const MIN_AMOUNT_TOMAN = 100;
const MAX_AMOUNT_TOMAN = 400_000_000;

// The status table from the official IPG documentation, collapsed into what the money is actually doing. Reconciliation
// needs this: a transaction the gateway reports as refunded must not be credited, and a value that is not in the table
// is reported as 'unknown' rather than being guessed at. Only 'paid' means money the platform holds and has confirmed.
const ZIBAL_MONEY_STATE = Object.freeze({
  "-1": "pending",
  "-2": "failed",
  1: "paid",
  2: "paid_unverified",
  3: "failed",
  4: "failed",
  5: "failed",
  6: "failed",
  7: "failed",
  8: "failed",
  9: "failed",
  10: "failed",
  11: "failed",
  12: "failed",
  15: "refunded",
  16: "refunding",
  18: "reversed",
  21: "failed",
});

function moneyStateOf(providerStatus) {
  if (typeof providerStatus !== "number") return "unknown";
  return ZIBAL_MONEY_STATE[providerStatus] ?? "unknown";
}

function integerOrNull(value) {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim()) && Number.isSafeInteger(Number(value.trim()))) {
    return Number(value.trim());
  }
  return null;
}

// The provider returns refNumber alongside trackId, and they are not the same thing: trackId identifies the payment
// session and refNumber is the reference of the transaction that settled. A ledger row is worth more with the
// settlement reference, so it is preferred and the session id is kept separately for later inquiry.
function transactionReference(refNumber, trackId) {
  return refNumber !== null ? String(refNumber) : (trackId !== null ? String(trackId) : null);
}

function validateAndConvertToman(amountToman) {
  if (typeof amountToman !== "number" || !Number.isSafeInteger(amountToman)) {
    throw new Error("amountToman must be a safe integer");
  }
  if (amountToman < MIN_AMOUNT_TOMAN || amountToman > MAX_AMOUNT_TOMAN) {
    throw new Error("amountToman is outside Zibal allowed range (100 to 400,000,000 Toman)");
  }
  const amountRial = amountToman * 10;
  if (!Number.isSafeInteger(amountRial)) {
    throw new Error("Converted amountRial exceeds safe integer limit");
  }
  return amountRial;
}

function assertInjectedTransport(transport) {
  if (typeof transport !== "function") {
    throw new Error("Injected transport is required; global fetch is prohibited");
  }
}

export const zibalAdapter = Object.freeze({
  key: "zibal",

  async createPayment({ orderId, amountToman, callbackUrl, merchant, mode, transport }) {
    assertInjectedTransport(transport);

    if (!merchant || typeof merchant !== "string" || !merchant.trim()) {
      throw new Error("Zibal merchant key is required");
    }
    if (!callbackUrl || typeof callbackUrl !== "string" || !callbackUrl.trim()) {
      throw new Error("Zibal callbackUrl is required");
    }

    const amountRial = validateAndConvertToman(amountToman);
    const payload = {
      merchant: merchant.trim(),
      amount: amountRial,
      callbackUrl: callbackUrl.trim(),
    };

    if (orderId !== undefined && orderId !== null && String(orderId).trim() !== "") {
      payload.orderId = String(orderId).trim();
    }

    const response = await transport(`${ZIBAL_API_BASE}/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    const resultCode = Number(response?.result);
    const trackIdCandidate = integerOrNull(response?.trackId);
    const trackId = trackIdCandidate !== null && trackIdCandidate > 0 ? trackIdCandidate : null;
    const ok = resultCode === 100 && trackId !== null;

    return {
      ok,
      gatewayKey: "zibal",
      mode: mode || "sandbox",
      resultCode: Number.isFinite(resultCode) ? resultCode : null,
      message: typeof response?.message === "string" ? response.message : null,
      trackId,
      reference: ok ? String(trackId) : null,
      amountToman,
      amountRial,
      paymentUrl: ok ? `https://gateway.zibal.ir/start/${trackId}` : null,
    };
  },

  // Two callback bodies are documented. The standard flow appends a query string to callbackUrl with a numeric
  // status; the lazy flow POSTs JSON whose values are strings and whose status is null until the merchant verifies.
  // Only the four payment fields are read: cardNumber and hashedCardNumber arrive in the lazy body and card data
  // never crosses this boundary, so they are not copied into anything a caller could persist.
  parseCallback(input) {
    let value = null;
    if (input instanceof URLSearchParams) {
      value = (key) => input.get(key);
    } else if (typeof input === "string") {
      const params = new URLSearchParams(input);
      value = (key) => params.get(key);
    } else if (input && typeof input === "object") {
      value = (key) => {
        const raw = input[key];
        if (raw === undefined || raw === null) return null;
        return typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean" ? String(raw) : null;
      };
    }

    if (!value) {
      return { gatewayKey: "zibal", trackId: null, reference: null, orderId: null, providerStatus: null, needsVerify: false };
    }

    const trackId = integerOrNull(value("trackId"));
    const orderId = value("orderId")?.trim() || null;
    const rawStatus = value("status");
    const providerStatus = rawStatus !== null && /^-?\d+$/.test(rawStatus) ? Number(rawStatus) : null;
    const successParam = value("success");

    const needsVerify =
      trackId !== null && (successParam === "1" || successParam === "true");

    return {
      gatewayKey: "zibal",
      trackId,
      reference: trackId !== null ? String(trackId) : null,
      orderId,
      providerStatus,
      needsVerify,
    };
  },

  async verifyPayment(input) {
    return settlePayment("verify", input);
  },

  // Inquiry is the read-only half of the contract: it answers what the gateway thinks of a session without changing
  // it, which is how a payment whose callback never arrived is reconciled. It is also the only endpoint that reports
  // the gateway's own fee, so settlement has the provider's figure instead of an estimate.
  async inquiryPayment({ trackId, merchant, transport }) {
    return settlePayment("inquiry", { callback: { trackId }, merchant, transport });
  },
});

async function settlePayment(operation, { callback, merchant, expectedAmountToman = null, expectedOrderId = null, transport }) {
  assertInjectedTransport(transport);

  if (!merchant || typeof merchant !== "string" || !merchant.trim()) {
    throw new Error(`Zibal merchant key is required for ${operation === "inquiry" ? "inquiry" : "verification"}`);
  }

  // Rejected before any request goes out: an amount this caller cannot state lawfully should not reach the gateway.
  const expectedAmountRial = operation === "verify" && expectedAmountToman !== null
    ? validateAndConvertToman(expectedAmountToman)
    : null;

  const trackId = integerOrNull(callback?.trackId);
  if (trackId === null || trackId <= 0) {
    return {
      verified: false,
      alreadyVerified: false,
      failureCode: "callback_invalid",
      resultCode: null,
      providerStatus: null,
      moneyState: "unknown",
      trackId: null,
      refNumber: null,
      reference: null,
      message: null,
    };
  }

  const response = await transport(`${ZIBAL_API_BASE}/${operation}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      merchant: merchant.trim(),
      trackId,
    }),
  });

  const resultCode = Number(response?.result);
  const providerStatus = Number.isInteger(response?.status) ? response.status : null;
  const refNumber = integerOrNull(response?.refNumber);
  const result = {
    verified: false,
    alreadyVerified: false,
    failureCode: null,
    resultCode: Number.isFinite(resultCode) ? resultCode : null,
    providerStatus,
    moneyState: moneyStateOf(providerStatus),
    trackId,
    refNumber,
    reference: transactionReference(refNumber, trackId),
    message: typeof response?.message === "string" ? response.message : null,
    amountRial: integerOrNull(response?.amount),
    feeRial: operation === "inquiry" ? integerOrNull(response?.wage) : null,
    orderId: response?.orderId != null ? String(response.orderId).trim() : null,
    paidAt: typeof response?.paidAt === "string" ? response.paidAt : null,
    verifiedAt: typeof response?.verifiedAt === "string" ? response.verifiedAt : null,
    createdAt: typeof response?.createdAt === "string" ? response.createdAt : null,
  };

  if (operation === "inquiry") {
    // An inquiry is a report, not an act of confirmation, so it never claims 'verified'.
    result.failureCode = resultCode === 100 ? null : "inquiry_failed";
    return result;
  }

  if (expectedAmountRial !== null && result.amountRial !== null && result.amountRial !== expectedAmountRial) {
    return { ...result, failureCode: "amount_mismatch" };
  }

  if (
    expectedOrderId !== undefined &&
    expectedOrderId !== null &&
    result.orderId !== null &&
    result.orderId !== String(expectedOrderId).trim()
  ) {
    return { ...result, failureCode: "order_mismatch" };
  }

  if (resultCode === 100 && providerStatus === 1) {
    return { ...result, verified: true };
  }

  if (resultCode === 201) {
    return { ...result, alreadyVerified: true };
  }

  return { ...result, failureCode: "verification_unpaid" };
}
