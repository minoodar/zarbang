// Owner-supplied docs and mock-transport tests do not constitute independent
// verification. B4 allows only the local simulator and unverified interfaces.
export const ZIBAL_DOCS_VERIFIED = false;

const ZIBAL_API_BASE = "https://gateway.zibal.ir/v1";
const MIN_AMOUNT_TOMAN = 100;
const MAX_AMOUNT_TOMAN = 400_000_000;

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
    const rawTrackId = response?.trackId;
    const trackId =
      typeof rawTrackId === "number" && Number.isSafeInteger(rawTrackId) && rawTrackId > 0
        ? rawTrackId
        : typeof rawTrackId === "string" && /^\d+$/.test(rawTrackId)
          ? Number(rawTrackId)
          : null;

    const ok = resultCode === 100 && trackId !== null;

    return {
      ok,
      gatewayKey: "zibal",
      mode: mode || "sandbox",
      resultCode: Number.isFinite(resultCode) ? resultCode : null,
      trackId,
      reference: trackId !== null ? String(trackId) : null,
      amountToman,
      amountRial,
      paymentUrl: ok ? `https://gateway.zibal.ir/start/${trackId}` : null,
    };
  },

  parseCallback(input) {
    const params =
      input instanceof URLSearchParams
        ? input
        : new URLSearchParams(typeof input === "string" ? input : "");

    const rawTrackId = params.get("trackId");
    const trackId =
      rawTrackId && /^\d+$/.test(rawTrackId) && Number.isSafeInteger(Number(rawTrackId))
        ? Number(rawTrackId)
        : null;

    const orderId = params.get("orderId")?.trim() || null;
    const rawStatus = params.get("status");
    const providerStatus =
      rawStatus !== null && /^-?\d+$/.test(rawStatus) ? Number(rawStatus) : null;
    const successParam = params.get("success");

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

  async verifyPayment({ callback, merchant, expectedAmountToman, expectedOrderId, mode, transport }) {
    assertInjectedTransport(transport);

    if (!merchant || typeof merchant !== "string" || !merchant.trim()) {
      throw new Error("Zibal merchant key is required for verification");
    }

    const trackId = callback?.trackId;
    if (typeof trackId !== "number" || !Number.isSafeInteger(trackId) || trackId <= 0) {
      return {
        verified: false,
        alreadyVerified: false,
        failureCode: "callback_invalid",
        resultCode: null,
        providerStatus: null,
        reference: null,
      };
    }

    const expectedAmountRial = validateAndConvertToman(expectedAmountToman);

    const response = await transport(`${ZIBAL_API_BASE}/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        merchant: merchant.trim(),
        trackId,
      }),
    });

    const resultCode = Number(response?.result);
    const providerStatus = Number(response?.status);
    const returnedAmountRial =
      response?.amount !== undefined && response?.amount !== null ? Number(response.amount) : null;
    const returnedOrderId =
      response?.orderId !== undefined && response?.orderId !== null
        ? String(response.orderId).trim()
        : null;

    if (returnedAmountRial !== null && returnedAmountRial !== expectedAmountRial) {
      return {
        verified: false,
        alreadyVerified: false,
        failureCode: "amount_mismatch",
        resultCode: Number.isFinite(resultCode) ? resultCode : null,
        providerStatus: Number.isFinite(providerStatus) ? providerStatus : null,
        reference: String(trackId),
      };
    }

    if (
      expectedOrderId !== undefined &&
      expectedOrderId !== null &&
      returnedOrderId !== null &&
      returnedOrderId !== String(expectedOrderId).trim()
    ) {
      return {
        verified: false,
        alreadyVerified: false,
        failureCode: "order_mismatch",
        resultCode: Number.isFinite(resultCode) ? resultCode : null,
        providerStatus: Number.isFinite(providerStatus) ? providerStatus : null,
        reference: String(trackId),
      };
    }

    if (resultCode === 100 && providerStatus === 1) {
      return {
        verified: true,
        alreadyVerified: false,
        failureCode: null,
        resultCode,
        providerStatus,
        reference: String(trackId),
      };
    }

    if (resultCode === 201) {
      return {
        verified: false,
        alreadyVerified: true,
        failureCode: null,
        resultCode,
        providerStatus: Number.isFinite(providerStatus) ? providerStatus : null,
        reference: String(trackId),
      };
    }

    return {
      verified: false,
      alreadyVerified: false,
      failureCode: "verification_unpaid",
      resultCode: Number.isFinite(resultCode) ? resultCode : null,
      providerStatus: Number.isFinite(providerStatus) ? providerStatus : null,
      reference: String(trackId),
    };
  },
});
