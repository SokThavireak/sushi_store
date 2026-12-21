import crypto from "crypto";

export const DEFAULT_ABA_SANDBOX_BASE_URL = "https://checkout-sandbox.payway.com.kh";
export const ABA_GENERATE_QR_PATH = "/api/payment-gateway/v1/payments/generate-qr";
export const ABA_CHECK_TRANSACTION_PATH = "/api/payment-gateway/v1/payments/check-transaction-2";
export const DEFAULT_QR_LIFETIME_MINUTES = 15;
export const DEFAULT_QR_IMAGE_TEMPLATE = "template3_color";
export const DEFAULT_CURRENCY = "USD";

/**
 * Format UTC timestamp as YYYYMMDDHHmmss required by ABA PayWay.
 */
export function formatPayWayReqTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    date.getUTCFullYear().toString() +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds())
  );
}

/**
 * Normalize amount to exact 2-decimal string and integer cents.
 */
export function normalizeAmount(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error("Invalid payment amount");
  }
  const cents = Math.round(num * 100);
  return {
    cents,
    numeric: cents / 100,
    formatted: (cents / 100).toFixed(2),
  };
}

/**
 * Resolve ABA PayWay configuration from environment (sandbox default).
 * Never returns or logs API keys in client-facing responses.
 */
export function getAbaConfig(env = process.env) {
  const usePayway = Boolean(env.PAYWAY_MERCHANT_ID?.trim() || env.PAYWAY_API_KEY?.trim());
  const merchantId = ((usePayway ? env.PAYWAY_MERCHANT_ID : env.ABA_MERCHANT_ID) || "").trim();
  const apiKey = ((usePayway ? env.PAYWAY_API_KEY : env.ABA_API_KEY) || "").trim();
  const mode = env.PAYWAY_MODE?.trim().toLowerCase();
  const apiUrl = env.PAYWAY_API_URL?.trim();
  const production = "https://checkout.payway.com.kh";
  let valid = true;
  const rawBase = (env.ABA_BASE_URL || "").trim();

  let baseUrl = DEFAULT_ABA_SANDBOX_BASE_URL;
  if (mode || apiUrl || usePayway) {
    const live = mode === "production" || mode === "live";
    valid = !mode || mode === "sandbox" || live;
    baseUrl = live ? production : DEFAULT_ABA_SANDBOX_BASE_URL;
    if (apiUrl) {
      try {
        const { origin } = new URL(apiUrl);
        valid &&= mode ? origin === baseUrl : [production, DEFAULT_ABA_SANDBOX_BASE_URL].includes(origin);
        if (valid) baseUrl = origin;
      } catch {
        valid = false;
      }
    }
  } else if (rawBase) {
    baseUrl = rawBase.replace(/\/+$/, "");
  } else if (env.ABA_API_URL) {
    try {
      const parsed = new URL(env.ABA_API_URL.trim());
      baseUrl = `${parsed.protocol}//${parsed.host}`;
    } catch {
      baseUrl = DEFAULT_ABA_SANDBOX_BASE_URL;
    }
  }

  const appBaseUrl = (env.BASE_URL || "").trim().replace(/\/+$/, "");
  const lifetimeMinutes = Number(env.ABA_QR_LIFETIME_MINUTES) || DEFAULT_QR_LIFETIME_MINUTES;

  return {
    merchantId,
    apiKey,
    baseUrl,
    generateQrUrl: `${baseUrl}${ABA_GENERATE_QR_PATH}`,
    checkTransactionUrl: `${baseUrl}${ABA_CHECK_TRANSACTION_PATH}`,
    appBaseUrl,
    lifetimeMinutes,
    isConfigured: Boolean(valid && merchantId && apiKey),
  };
}

/**
 * Generate a unique alphanumeric transaction reference <= 20 characters
 * compliant with ABA PayWay tran_id constraints.
 */
export function generateTranId(orderId) {
  const tsPart = Date.now().toString(36).toUpperCase().slice(-7);
  const randPart = crypto.randomBytes(3).toString("hex").toUpperCase();
  const orderPart = String(orderId || "0").replace(/[^0-9A-Za-z]/g, "").slice(-5);
  return `SS${orderPart}${tsPart}${randPart}`.slice(0, 20);
}

/**
 * Compute Base64 HMAC-SHA512 signature for ABA PayWay.
 */
export function signPayWayPayload(b4hash, apiKey) {
  if (!apiKey) {
    throw new Error("ABA PayWay API key is not configured");
  }
  return crypto.createHmac("sha512", apiKey).update(b4hash).digest("base64");
}

/**
 * Build signed request payload for ABA PayWay /api/payment-gateway/v1/payments/generate-qr.
 * Exact concatenation order per ABA PayWay QR API specification:
 * req_time + merchant_id + tran_id + amount + items + first_name + last_name + email + phone +
 * purchase_type + payment_option + callback_url + return_deeplink + currency + custom_fields +
 * return_params + payout + lifetime + qr_image_template
 */
export function buildGenerateQrPayload({
  tranId,
  amount,
  currency = DEFAULT_CURRENCY,
  items = [],
  customer = {},
  callbackUrl = "",
  returnDeeplink = "",
  customFields = "",
  returnParams = "",
  payout = "",
  lifetime = DEFAULT_QR_LIFETIME_MINUTES,
  qrImageTemplate = DEFAULT_QR_IMAGE_TEMPLATE,
  reqTime = formatPayWayReqTime(),
  config = getAbaConfig(),
}) {
  if (!config.isConfigured) {
    const err = new Error("ABA PayWay is not configured");
    err.code = "ABA_NOT_CONFIGURED";
    throw err;
  }

  const normalized = normalizeAmount(amount);
  const upperCurrency = String(currency || DEFAULT_CURRENCY).toUpperCase();
  if (upperCurrency !== "USD") {
    throw new Error("Only USD currency is supported for online ABA PayWay KHQR");
  }

  const encodedItems =
    Array.isArray(items) && items.length > 0
      ? Buffer.from(
          JSON.stringify(
            items.map((item) => ({
              name: String(item.name || "Sushi Item").slice(0, 80),
              quantity: Number(item.quantity) || 1,
              price: Number(Number(item.price || 0).toFixed(2)),
            }))
          )
        ).toString("base64")
      : "";

  const firstName = String(customer.firstName || "Murakami").slice(0, 50);
  const lastName = String(customer.lastName || "Guest").slice(0, 50);
  const email = String(customer.email || "").slice(0, 100);
  const phone = String(customer.phone || "").slice(0, 30);
  const purchaseType = "purchase";
  const paymentOption = "abapay_khqr";

  const encodedCallbackUrl = callbackUrl
    ? Buffer.from(callbackUrl).toString("base64")
    : "";
  const encodedReturnDeeplink = returnDeeplink
    ? Buffer.from(returnDeeplink).toString("base64")
    : "";
  const encodedCustomFields = customFields
    ? Buffer.from(typeof customFields === "string" ? customFields : JSON.stringify(customFields)).toString("base64")
    : "";
  const lifetimeInt = Number.isInteger(lifetime) && lifetime > 0 ? lifetime : DEFAULT_QR_LIFETIME_MINUTES;

  const b4hash =
    `${reqTime}${config.merchantId}${tranId}${normalized.formatted}${encodedItems}` +
    `${firstName}${lastName}${email}${phone}${purchaseType}${paymentOption}` +
    `${encodedCallbackUrl}${encodedReturnDeeplink}${upperCurrency}${encodedCustomFields}` +
    `${returnParams}${payout}${lifetimeInt}${qrImageTemplate}`;

  const hash = signPayWayPayload(b4hash, config.apiKey);

  return {
    req_time: reqTime,
    merchant_id: config.merchantId,
    tran_id: tranId,
    // PayWay verifies the exact signed text. JSON numbers drop trailing zeros.
    amount: normalized.formatted,
    items: encodedItems,
    first_name: firstName,
    last_name: lastName,
    email,
    phone,
    purchase_type: purchaseType,
    payment_option: paymentOption,
    callback_url: encodedCallbackUrl,
    return_deeplink: encodedReturnDeeplink,
    currency: upperCurrency,
    custom_fields: encodedCustomFields,
    return_params: returnParams,
    payout,
    lifetime: lifetimeInt,
    qr_image_template: qrImageTemplate,
    hash,
  };
}

/**
 * Build signed request payload for ABA PayWay /api/payment-gateway/v1/payments/check-transaction-2.
 * Exact concatenation order: req_time + merchant_id + tran_id
 */
export function buildCheckTransactionPayload({
  tranId,
  reqTime = formatPayWayReqTime(),
  config = getAbaConfig(),
}) {
  if (!config.isConfigured) {
    const err = new Error("ABA PayWay is not configured");
    err.code = "ABA_NOT_CONFIGURED";
    throw err;
  }

  const b4hash = `${reqTime}${config.merchantId}${tranId}`;
  const hash = signPayWayPayload(b4hash, config.apiKey);

  return {
    req_time: reqTime,
    merchant_id: config.merchantId,
    tran_id: tranId,
    hash,
  };
}

// Close uses the same signed fields as check-transaction-2. A timeout or an
// ambiguous reply must never be treated as confirmation of cancellation.
export async function closeAbaTransaction({ tranId }, { env = process.env, fetchImpl = fetch } = {}) {
  const config = getAbaConfig(env);
  const response = await fetchImpl(config.baseUrl + "/api/payment-gateway/v1/payments/close-transaction", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(buildCheckTransactionPayload({ tranId, config })),
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  });
  const { status } = await response.json();
  return response.ok && ["00", "0"].includes(String(status?.code)) && status?.tran_id === tranId;
}

/**
 * Call ABA PayWay generate-qr endpoint.
 */
export async function generateAbaKhqr(params, { fetchImpl = fetch, env = process.env, timeoutMs = 15000 } = {}) {
  const config = getAbaConfig(env);
  if (!config.isConfigured) {
    const err = new Error("ABA PayWay credentials are not configured");
    err.code = "ABA_NOT_CONFIGURED";
    throw err;
  }

  const callbackUrl =
    params.callbackUrl !== undefined
      ? params.callbackUrl
      : config.appBaseUrl && config.appBaseUrl.startsWith("https://")
        ? `${config.appBaseUrl}/api/payments/aba/callback`
        : "";

  const payload = buildGenerateQrPayload({
    ...params,
    callbackUrl,
    lifetime: params.lifetime || config.lifetimeMinutes,
    config,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchImpl(config.generateQrUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (networkErr) {
    const err = new Error("ABA PayWay service is currently unreachable");
    err.code = networkErr.name === "AbortError" ? "ABA_TIMEOUT" : "ABA_UNAVAILABLE";
    throw err;
  } finally {
    clearTimeout(timer);
  }

  let body;
  try {
    body = await response.json();
  } catch {
    const err = new Error("ABA PayWay returned an unreadable response");
    err.code = "ABA_INVALID_RESPONSE";
    throw err;
  }

  const statusCode = body?.status?.code !== undefined ? String(body.status.code) : "";
  const isApiSuccess = response.ok && (statusCode === "0" || statusCode === "00");

  if (!isApiSuccess || (!body.qrImage && !body.qrString)) {
    const err = new Error("ABA PayWay could not issue a KHQR payment code");
    err.code = "ABA_QR_GENERATION_FAILED";
    err.providerCode = statusCode || String(response.status);
    throw err;
  }

  const expiresAt = new Date(Date.now() + payload.lifetime * 60 * 1000);

  return {
    tranId: payload.tran_id,
    merchantId: config.merchantId,
    amount: normalizeAmount(params.amount).formatted,
    currency: payload.currency,
    qrImage: body.qrImage || null,
    qrString: body.qrString || null,
    abapayDeeplink: body.abapay_deeplink || null,
    appStore: body.app_store || null,
    playStore: body.play_store || null,
    providerStatusCode: statusCode,
    expiresAt,
  };
}

/**
 * Call ABA PayWay check-transaction-2 endpoint.
 */
export async function checkAbaTransaction({ tranId }, { fetchImpl = fetch, env = process.env, timeoutMs = 15000 } = {}) {
  const config = getAbaConfig(env);
  if (!config.isConfigured) {
    const err = new Error("ABA PayWay credentials are not configured");
    err.code = "ABA_NOT_CONFIGURED";
    throw err;
  }

  const payload = buildCheckTransactionPayload({ tranId, config });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetchImpl(config.checkTransactionUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (networkErr) {
    const err = new Error("ABA PayWay verification request timed out or failed");
    err.code = networkErr.name === "AbortError" ? "ABA_TIMEOUT" : "ABA_UNAVAILABLE";
    throw err;
  } finally {
    clearTimeout(timer);
  }

  let body;
  try {
    body = await response.json();
  } catch {
    const err = new Error("ABA PayWay verification returned an invalid response");
    err.code = "ABA_INVALID_RESPONSE";
    throw err;
  }

  if (!response.ok) {
    const err = new Error("ABA PayWay verification returned an HTTP error");
    err.code = "ABA_HTTP_ERROR";
    err.httpStatus = response.status;
    throw err;
  }

  return body;
}

/**
 * Strictly evaluate a check-transaction-2 response against the stored transaction record.
 * NEVER trusts API status.code alone; requires data.payment_status === "APPROVED",
 * matching tran_id (when present), exact original_amount, and exact original_currency.
 */
export function evaluateAbaCheckResponse(providerBody, expectedTx) {
  const apiCode = providerBody?.status?.code !== undefined ? String(providerBody.status.code) : "";
  const apiSuccess = apiCode === "0" || apiCode === "00";
  const data = providerBody?.data;

  if (!apiSuccess || !data || typeof data !== "object") {
    return {
      outcome: "UNCERTAIN",
      verified: false,
      reason: "Provider API did not return transaction data",
      providerStatusCode: apiCode || null,
      providerPaymentStatus: null,
      apv: null,
    };
  }

  const paymentStatus = String(data.payment_status || "").toUpperCase();
  const paymentStatusCode =
    data.payment_status_code !== undefined && data.payment_status_code !== null
      ? Number(data.payment_status_code)
      : null;

  // Strictly verify echoed transaction reference (ABA check-transaction-2 echoes status.tran_id and/or data.tran_id)
  const expectedTranId = String(expectedTx.tran_id || "").trim();
  const statusTranId =
    providerBody?.status?.tran_id !== undefined && providerBody?.status?.tran_id !== null
      ? String(providerBody.status.tran_id).trim()
      : "";
  const dataTranId =
    data.tran_id !== undefined && data.tran_id !== null
      ? String(data.tran_id).trim()
      : "";

  // Missing echoed reference must NEVER be accepted as verified
  if (!statusTranId && !dataTranId) {
    return {
      outcome: "MISMATCH",
      verified: false,
      reason: "Missing echoed transaction reference (status.tran_id / data.tran_id) in provider verification response",
      providerStatusCode: apiCode,
      providerPaymentStatus: paymentStatus || null,
      apv: data.apv || null,
    };
  }

  // Contradictory references between status.tran_id and data.tran_id must be rejected
  if (statusTranId && dataTranId && statusTranId !== dataTranId) {
    return {
      outcome: "MISMATCH",
      verified: false,
      reason: "Contradictory transaction references between status.tran_id and data.tran_id",
      providerStatusCode: apiCode,
      providerPaymentStatus: paymentStatus || null,
      apv: data.apv || null,
    };
  }

  const echoedTranId = statusTranId || dataTranId;
  if (!expectedTranId || echoedTranId !== expectedTranId) {
    return {
      outcome: "MISMATCH",
      verified: false,
      reason: "Transaction reference mismatch between persisted transaction and provider response",
      providerStatusCode: apiCode,
      providerPaymentStatus: paymentStatus || null,
      apv: data.apv || null,
    };
  }

  if (paymentStatus === "APPROVED") {
    // Must also not contradict numeric status code when provided (0 = APPROVED)
    if (paymentStatusCode !== null && paymentStatusCode !== 0) {
      return {
        outcome: "UNCERTAIN",
        verified: false,
        reason: "Contradictory payment_status_code for APPROVED status",
        providerStatusCode: String(paymentStatusCode),
        providerPaymentStatus: paymentStatus,
        apv: data.apv || null,
      };
    }

    // Strict original amount verification
    if (data.original_amount === undefined || data.original_amount === null || data.original_amount === "") {
      return {
        outcome: "MISMATCH",
        verified: false,
        reason: "Missing original_amount in provider verification response",
        providerStatusCode: apiCode,
        providerPaymentStatus: paymentStatus,
        apv: data.apv || null,
      };
    }

    const expectedCents = Math.round(Number(expectedTx.amount) * 100);
    const returnedOriginalCents = Math.round(Number(data.original_amount) * 100);
    if (!Number.isFinite(returnedOriginalCents) || returnedOriginalCents !== expectedCents) {
      return {
        outcome: "MISMATCH",
        verified: false,
        reason: "Amount mismatch between order and verified transaction",
        providerStatusCode: apiCode,
        providerPaymentStatus: paymentStatus,
        apv: data.apv || null,
      };
    }

    // Reject contradictory payment_amount when present and less than expected amount
    if (data.payment_amount !== undefined && data.payment_amount !== null && data.payment_amount !== "") {
      const returnedPaymentCents = Math.round(Number(data.payment_amount) * 100);
      if (!Number.isFinite(returnedPaymentCents) || returnedPaymentCents !== expectedCents) {
        return {
          outcome: "MISMATCH",
          verified: false,
          reason: "Contradictory payment_amount in provider verification response",
          providerStatusCode: apiCode,
          providerPaymentStatus: paymentStatus,
          apv: data.apv || null,
        };
      }
    }

    // Strict original currency verification
    const expectedCurrency = String(expectedTx.currency || DEFAULT_CURRENCY).toUpperCase();
    const returnedOriginalCurrency = data.original_currency
      ? String(data.original_currency).toUpperCase()
      : "";
    const returnedPaymentCurrency = data.payment_currency
      ? String(data.payment_currency).toUpperCase()
      : "";
    const effectiveCurrency = returnedOriginalCurrency || returnedPaymentCurrency;

    if (!effectiveCurrency || effectiveCurrency !== expectedCurrency) {
      return {
        outcome: "MISMATCH",
        verified: false,
        reason: "Currency mismatch between order and verified transaction",
        providerStatusCode: apiCode,
        providerPaymentStatus: paymentStatus,
        apv: data.apv || null,
      };
    }

    if (returnedOriginalCurrency && returnedPaymentCurrency && returnedOriginalCurrency !== returnedPaymentCurrency) {
      return {
        outcome: "MISMATCH",
        verified: false,
        reason: "Original currency and payment currency mismatch",
        providerStatusCode: apiCode,
        providerPaymentStatus: paymentStatus,
        apv: data.apv || null,
      };
    }

    return {
      outcome: "APPROVED",
      verified: true,
      reason: "Payment verified as APPROVED",
      providerStatusCode: apiCode,
      providerPaymentStatus: "APPROVED",
      apv: data.apv ? String(data.apv) : null,
    };
  }

  if (paymentStatus === "PENDING" || paymentStatusCode === 2) {
    return {
      outcome: "PENDING",
      verified: false,
      reason: "Payment is still pending",
      providerStatusCode: paymentStatusCode !== null ? String(paymentStatusCode) : apiCode,
      providerPaymentStatus: paymentStatus || "PENDING",
      apv: null,
    };
  }

  if (paymentStatus === "DECLINED" || paymentStatusCode === 3) {
    return {
      outcome: "DECLINED",
      verified: false,
      reason: "Payment was declined",
      providerStatusCode: paymentStatusCode !== null ? String(paymentStatusCode) : apiCode,
      providerPaymentStatus: "DECLINED",
      apv: null,
    };
  }

  if (paymentStatus === "CANCELLED" || paymentStatus === "EXPIRED" || paymentStatusCode === 7) {
    return {
      outcome: "EXPIRED",
      verified: false,
      reason: "Payment expired or was cancelled",
      providerStatusCode: paymentStatusCode !== null ? String(paymentStatusCode) : apiCode,
      providerPaymentStatus: paymentStatus || "EXPIRED",
      apv: null,
    };
  }

  return {
    outcome: "UNCERTAIN",
    verified: false,
    reason: `Unrecognized payment status: ${paymentStatus || "UNKNOWN"}`,
    providerStatusCode: paymentStatusCode !== null ? String(paymentStatusCode) : apiCode,
    providerPaymentStatus: paymentStatus || "UNKNOWN",
    apv: null,
  };
}
