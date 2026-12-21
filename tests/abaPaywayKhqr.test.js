import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import vm from "vm";
import ejs from "ejs";

import {
  DEFAULT_ABA_SANDBOX_BASE_URL,
  buildGenerateQrPayload,
  generateAbaKhqr,
  buildCheckTransactionPayload,
  evaluateAbaCheckResponse,
  getAbaConfig,
} from "../services/abaPayment.js";
import {
  createOrderFromCart,
  verifyOnlineOrderPayment,
  validateStaffOrderMutation,
  updateStaffOrderStatusAtomically,
  fetchStaffOrdersAndReconciliation,
  STAFF_VISIBLE_ORDER_SQL,
  STAFF_RECONCILIATION_ORDER_SQL,
} from "../services/paymentWorkflow.js";
import {
  renderPaymentPage,
  rejectDirectPaymentConfirm,
  getOrderPaymentStatus,
  verifyOrderPayment,
  handleAbaCallback,
} from "../controllers/paymentController.js";
import {
  processStaffCheckout,
  updateAdminOrderStatusApi,
  handleAdminOrderRequestApi,
  updateAdminOrderDetailsApi,
} from "../controllers/orderController.js";

const DUMMY_ENV = {
  ABA_MERCHANT_ID: "dummy_merchant_001",
  ABA_API_KEY: "dummy_super_secret_key_not_real",
  DEMO_MODE: "false",
  BASE_URL: "https://example.test",
};

/**
 * Isolated transactional in-memory PostgreSQL fixture for deterministic regression tests.
 * Supports BEGIN/COMMIT/ROLLBACK, advisory locks, FOR UPDATE, unique constraints, and queue filtering.
 */
function createIsolatedFixtureDb() {
  let state = {
    nextOrderId: 100,
    nextOrderItemId: 1,
    nextTxId: 1,
    products: [
      { id: 1, name: "Salmon Nigiri Set", price: 10.0 },
      { id: 2, name: "Tuna Roll", price: 5.0 },
    ],
    locations: [
      { id: 1, name: "Murakami Central", address: "123 Sakura Blvd", status: "Open" },
    ],
    cart: [
      { id: 1, user_id: 10, product_id: 1, quantity: 1 }, // $10.00 customer cart
      { id: 2, user_id: 99, product_id: 1, quantity: 1 }, // $10.00 staff cart
    ],
    orders: [],
    order_items: [],
    payment_transactions: [],
  };

  const advisoryLocks = new Map();

  function cloneState(s) {
    return structuredClone(s);
  }

  function createClient() {
    let txSnapshot = null;
    let working = state;
    let heldLocks = [];

    async function acquireAdvisoryLock(key) {
      const prev = advisoryLocks.get(key) || Promise.resolve();
      let release;
      const next = new Promise((r) => {
        release = r;
      });
      const chain = prev.then(() => next);
      advisoryLocks.set(key, chain);
      await prev;
      heldLocks.push({ key, release, chain });
    }

    function releaseLocks() {
      for (const lock of heldLocks) {
        lock.release();
        if (advisoryLocks.get(lock.key) === lock.chain) {
          advisoryLocks.delete(lock.key);
        }
      }
      heldLocks = [];
    }

    async function query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      const upper = normalized.toUpperCase();

      if (upper === "BEGIN") {
        txSnapshot = cloneState(state);
        working = txSnapshot;
        return { rows: [], rowCount: 0 };
      }
      if (upper === "COMMIT") {
        if (txSnapshot) {
          state = txSnapshot;
          txSnapshot = null;
          working = state;
        }
        releaseLocks();
        return { rows: [], rowCount: 0 };
      }
      if (upper === "ROLLBACK") {
        txSnapshot = null;
        working = state;
        releaseLocks();
        return { rows: [], rowCount: 0 };
      }

      if (upper.startsWith("SELECT PG_ADVISORY_XACT_LOCK")) {
        const lockKey = `${params[0]}:${params[1]}`;
        await acquireAdvisoryLock(lockKey);
        // Refresh snapshot after acquiring lock so we see committed changes from prior lock holder
        if (txSnapshot) {
          txSnapshot = cloneState(state);
          working = txSnapshot;
        }
        return { rows: [{ pg_advisory_xact_lock: "" }], rowCount: 1 };
      }

      // Cart join products
      if (upper.includes("FROM CART C JOIN PRODUCTS P ON C.PRODUCT_ID = P.ID WHERE C.USER_ID = $1")) {
        const userId = params[0];
        const rows = working.cart
          .filter((c) => String(c.user_id) === String(userId))
          .map((c) => {
            const p = working.products.find((prod) => prod.id === c.product_id);
            return { product_id: c.product_id, quantity: c.quantity, name: p.name, price: p.price };
          });
        return { rows, rowCount: rows.length };
      }

      // Locations list / lookup
      if (upper.includes("SELECT NAME FROM LOCATIONS WHERE ID = $1")) {
        const rows = working.locations.filter((l) => String(l.id) === String(params[0]));
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("SELECT * FROM LOCATIONS")) {
        return { rows: [...working.locations], rowCount: working.locations.length };
      }

      // Existing online order by checkout_fingerprint + active payment_transactions
      if (upper.includes("FROM ORDERS O JOIN PAYMENT_TRANSACTIONS PT ON PT.ORDER_ID = O.ID")) {
        const [userId, fingerprint] = params;
        const rows = working.orders
          .filter(
            (o) =>
              String(o.user_id) === String(userId) &&
              o.order_channel === "online" &&
              o.checkout_fingerprint === fingerprint
          )
          .flatMap((o) =>
            working.payment_transactions
              .filter((pt) => pt.order_id === o.id && (pt.status === "PENDING" || pt.status === "APPROVED"))
              .map((pt) => ({
                ...o,
                tx_id: pt.id,
                tran_id: pt.tran_id,
                provider: pt.provider,
                payment_option: pt.payment_option,
                tx_amount: pt.amount,
                tx_currency: pt.currency,
                tx_status: pt.status,
                qr_image: pt.qr_image,
                qr_string: pt.qr_string,
                abapay_deeplink: pt.abapay_deeplink,
                app_store: pt.app_store,
                play_store: pt.play_store,
                expires_at: pt.expires_at,
                last_checked_at: pt.last_checked_at,
                verified_at: pt.verified_at,
              }))
          );
        return { rows: rows.slice(-1), rowCount: Math.min(1, rows.length) };
      }

      // Insert online order
      if (upper.startsWith("INSERT INTO ORDERS") && upper.includes("'AWAITING PAYMENT'")) {
        const [userId, totalPrice, paymentMethod, pickupLocation, fingerprint] = params;
        // Enforce partial unique index on (user_id, checkout_fingerprint) for active pending online orders
        const dup = working.orders.find(
          (o) =>
            String(o.user_id) === String(userId) &&
            o.order_channel === "online" &&
            o.payment_status === "PENDING" &&
            o.checkout_fingerprint === fingerprint
        );
        if (dup) {
          const err = new Error("duplicate key value violates unique constraint");
          err.code = "23505";
          throw err;
        }
        const order = {
          id: working.nextOrderId++,
          user_id: userId,
          total_price: totalPrice,
          payment_method: paymentMethod,
          pickup_location: pickupLocation,
          status: "Awaiting Payment",
          table_number: null,
          order_channel: "online",
          payment_status: "PENDING",
          currency: "USD",
          paid_at: null,
          released_to_kitchen_at: null,
          checkout_fingerprint: fingerprint,
          created_at: new Date(),
        };
        working.orders.push(order);
        return { rows: [order], rowCount: 1 };
      }

      // Insert counter order
      if (upper.startsWith("INSERT INTO ORDERS") && upper.includes("'COUNTER'")) {
        const [userId, totalPrice, paymentMethod, pickupLocation, tableNumber] = params;
        const order = {
          id: working.nextOrderId++,
          user_id: userId,
          total_price: totalPrice,
          payment_method: paymentMethod,
          pickup_location: pickupLocation,
          status: "Pending",
          table_number: tableNumber,
          order_channel: "counter",
          payment_status: "UNPAID",
          currency: "USD",
          paid_at: null,
          released_to_kitchen_at: new Date(),
          checkout_fingerprint: null,
          created_at: new Date(),
        };
        working.orders.push(order);
        return { rows: [order], rowCount: 1 };
      }

      // Insert order_items
      if (upper.startsWith("INSERT INTO ORDER_ITEMS")) {
        const [orderId, productId, quantity, price] = params;
        const item = { id: working.nextOrderItemId++, order_id: orderId, product_id: productId, quantity, price };
        working.order_items.push(item);
        return { rows: [item], rowCount: 1 };
      }

      // Insert payment_transactions
      if (upper.startsWith("INSERT INTO PAYMENT_TRANSACTIONS")) {
        const [
          orderId,
          tranId,
          merchantId,
          amount,
          providerStatusCode,
          qrString,
          qrImage,
          abapayDeeplink,
          appStore,
          playStore,
          expiresAt,
        ] = params;
        if (working.payment_transactions.some((t) => t.tran_id === tranId)) {
          const err = new Error("duplicate tran_id");
          err.code = "23505";
          throw err;
        }
        const tx = {
          id: working.nextTxId++,
          order_id: orderId,
          provider: "ABA_PAYWAY",
          payment_option: "abapay_khqr",
          tran_id: tranId,
          merchant_id: merchantId,
          amount,
          currency: "USD",
          status: "PENDING",
          provider_status_code: providerStatusCode,
          provider_payment_status: null,
          apv: null,
          qr_string: qrString,
          qr_image: qrImage,
          abapay_deeplink: abapayDeeplink,
          app_store: appStore,
          play_store: playStore,
          expires_at: expiresAt,
          last_checked_at: null,
          verified_at: null,
        };
        working.payment_transactions.push(tx);
        return { rows: [tx], rowCount: 1 };
      }

      // Delete cart
      if (upper.startsWith("DELETE FROM CART WHERE USER_ID = $1")) {
        working.cart = working.cart.filter((c) => String(c.user_id) !== String(params[0]));
        return { rows: [], rowCount: 1 };
      }

      // Select order by id (with or without FOR UPDATE)
      if (upper.startsWith("SELECT * FROM ORDERS WHERE ID = $1")) {
        if (upper.includes("FOR UPDATE")) {
          await acquireAdvisoryLock(`row:orders:${params[0]}`);
          if (txSnapshot) {
            txSnapshot = cloneState(state);
            working = txSnapshot;
          }
        }
        const rows = working.orders.filter((o) => String(o.id) === String(params[0]));
        return { rows, rowCount: rows.length };
      }

      // Select payment_transactions by id (FOR UPDATE)
      if (upper.startsWith("SELECT * FROM PAYMENT_TRANSACTIONS WHERE ID = $1")) {
        if (upper.includes("FOR UPDATE")) {
          await acquireAdvisoryLock(`row:payment_transactions:${params[0]}`);
        }
        const rows = working.payment_transactions.filter((t) => String(t.id) === String(params[0]));
        return { rows, rowCount: rows.length };
      }

      // Select payment_transactions by tran_id
      if (upper.startsWith("SELECT ORDER_ID, TRAN_ID FROM PAYMENT_TRANSACTIONS WHERE TRAN_ID = $1")) {
        const rows = working.payment_transactions
          .filter((t) => t.tran_id === params[0])
          .map((t) => ({ order_id: t.order_id, tran_id: t.tran_id }));
        return { rows, rowCount: rows.length };
      }

      // Select payment_transactions by order_id + optional tran_id
      if (upper.startsWith("SELECT * FROM PAYMENT_TRANSACTIONS WHERE ORDER_ID = $1")) {
        let rows = working.payment_transactions.filter((t) => String(t.order_id) === String(params[0]));
        if (params.length > 1) {
          rows = rows.filter((t) => t.tran_id === params[1]);
        }
        rows.sort((a, b) => b.id - a.id);
        return { rows: rows.slice(0, 1), rowCount: Math.min(1, rows.length) };
      }

      // Update payment_transactions APPROVED
      if (upper.startsWith("UPDATE PAYMENT_TRANSACTIONS SET STATUS = 'APPROVED'")) {
        const [providerStatusCode, apv, txId] = params;
        const tx = working.payment_transactions.find((t) => t.id === txId && t.status !== "APPROVED");
        if (!tx) return { rows: [], rowCount: 0 };
        tx.status = "APPROVED";
        tx.provider_status_code = providerStatusCode;
        tx.provider_payment_status = "APPROVED";
        tx.apv = apv;
        tx.verified_at = new Date();
        tx.last_checked_at = new Date();
        return { rows: [tx], rowCount: 1 };
      }

      // Update payment_transactions DECLINED/EXPIRED
      if (upper.startsWith("UPDATE PAYMENT_TRANSACTIONS SET STATUS = $1")) {
        const [status, providerStatusCode, providerPaymentStatus, txId] = params;
        const tx = working.payment_transactions.find((t) => t.id === txId && t.status !== "APPROVED");
        if (!tx) return { rows: [], rowCount: 0 };
        tx.status = status;
        tx.provider_status_code = providerStatusCode;
        tx.provider_payment_status = providerPaymentStatus;
        tx.last_checked_at = new Date();
        return { rows: [tx], rowCount: 1 };
      }

      // Update payment_transactions pending check metadata
      if (upper.startsWith("UPDATE PAYMENT_TRANSACTIONS SET PROVIDER_STATUS_CODE = $1")) {
        const [providerStatusCode, providerPaymentStatus, txId] = params;
        const tx = working.payment_transactions.find((t) => t.id === txId);
        if (!tx) return { rows: [], rowCount: 0 };
        tx.provider_status_code = providerStatusCode;
        tx.provider_payment_status = providerPaymentStatus;
        tx.last_checked_at = new Date();
        return { rows: [tx], rowCount: 1 };
      }

      if (upper.startsWith("UPDATE PAYMENT_TRANSACTIONS SET LAST_CHECKED_AT = NOW()")) {
        const tx = working.payment_transactions.find((t) => t.id === params[0]);
        if (tx) tx.last_checked_at = new Date();
        return { rows: [], rowCount: tx ? 1 : 0 };
      }

      // Atomic order settle & single release (eligible orders) vs settle-without-release (cancelled/ineligible)
      if (upper.startsWith("UPDATE ORDERS SET PAYMENT_STATUS = 'PAID'")) {
        const isReleaseUpdate = upper.includes("RELEASED_TO_KITCHEN_AT = COALESCE");
        const order = working.orders.find((o) => {
          if (String(o.id) !== String(params[0])) return false;
          if (o.payment_status === "PAID") return false;
          if (isReleaseUpdate) {
            if (o.released_to_kitchen_at !== null) return false;
            if (o.status === "Cancelled" || o.status === "Refunded") return false;
          }
          return true;
        });
        if (!order) return { rows: [], rowCount: 0 };
        order.payment_status = "PAID";
        order.paid_at = order.paid_at || new Date();
        if (isReleaseUpdate) {
          order.released_to_kitchen_at = order.released_to_kitchen_at || new Date();
          if (order.status === "Awaiting Payment") {
            order.status = "Pending";
          }
        }
        return { rows: [order], rowCount: 1 };
      }

      // Guarded atomic staff status + details update (precision-safe release nullness guard)
      if (upper.startsWith("UPDATE ORDERS SET STATUS = $1, PAYMENT_METHOD = $2")) {
        const [
          nextStatus,
          nextPaymentMethod,
          pickupLocation,
          tableNumber,
          orderId,
          expectedStatus,
          expectedPaymentStatus,
          expectedIsReleased,
        ] = params;
        const order = working.orders.find(
          (o) =>
            String(o.id) === String(orderId) &&
            o.status === expectedStatus &&
            o.payment_status === expectedPaymentStatus &&
            Boolean(o.released_to_kitchen_at !== null) === Boolean(expectedIsReleased)
        );
        if (!order) return { rows: [], rowCount: 0 };
        order.status = nextStatus;
        order.payment_method = nextPaymentMethod;
        order.pickup_location = pickupLocation;
        order.table_number = tableNumber;
        return { rows: [order], rowCount: 1 };
      }

      // Guarded atomic staff status update (precision-safe release nullness guard)
      if (
        upper.startsWith("UPDATE ORDERS SET STATUS = $1 WHERE ID = $2 AND STATUS = $3")
      ) {
        const [nextStatus, orderId, expectedStatus, expectedPaymentStatus, expectedIsReleased] = params;
        const order = working.orders.find(
          (o) =>
            String(o.id) === String(orderId) &&
            o.status === expectedStatus &&
            o.payment_status === expectedPaymentStatus &&
            Boolean(o.released_to_kitchen_at !== null) === Boolean(expectedIsReleased)
        );
        if (!order) return { rows: [], rowCount: 0 };
        order.status = nextStatus;
        return { rows: [order], rowCount: 1 };
      }

      // Update order status (e.g., direct test helper)
      if (upper.startsWith("UPDATE ORDERS SET STATUS = $1 WHERE ID = $2")) {
        const [nextStatus, orderId] = params;
        const order = working.orders.find((o) => String(o.id) === String(orderId));
        if (!order) return { rows: [], rowCount: 0 };
        order.status = nextStatus;
        return { rows: [order], rowCount: 1 };
      }

      // Order payment_status DECLINED/EXPIRED
      if (upper.startsWith("UPDATE ORDERS SET PAYMENT_STATUS = $1")) {
        const [paymentStatus, orderId] = params;
        const order = working.orders.find(
          (o) => String(o.id) === String(orderId) && o.payment_status !== "PAID"
        );
        if (!order) return { rows: [], rowCount: 0 };
        order.payment_status = paymentStatus;
        return { rows: [order], rowCount: 1 };
      }

      // Staff counter cash checkout (keeps kitchen progress status separate from payment status)
      if (
        upper.startsWith("UPDATE ORDERS SET STATUS = 'COMPLETED', PAYMENT_METHOD = 'CASH'") ||
        upper.startsWith("UPDATE ORDERS SET PAYMENT_METHOD = 'CASH', PAYMENT_STATUS = 'PAID'")
      ) {
        const order = working.orders.find((o) => String(o.id) === String(params[0]) && o.payment_status !== "PAID");
        if (!order) return { rows: [], rowCount: 0 };
        order.payment_method = "Cash";
        order.payment_status = "PAID";
        order.paid_at = order.paid_at || new Date();
        return { rows: [order], rowCount: 1 };
      }

      if (upper.startsWith("SELECT * FROM PAYMENT_TRANSACTIONS WHERE ORDER_ID = $1 AND STATUS = 'APPROVED'")) {
        const rows = working.payment_transactions.filter(
          (t) => String(t.order_id) === String(params[0]) && t.status === "APPROVED"
        );
        return { rows: rows.slice(-1), rowCount: Math.min(1, rows.length) };
      }

      if (upper.startsWith("INSERT INTO CHEF_TICKETS") || upper.startsWith("INSERT INTO CUSTOMER_RECEIPTS") || upper.startsWith("SELECT OI.PRODUCT_ID")) {
        return { rows: [], rowCount: 0 };
      }

      // Audit logs (no-op in fixture)
      if (upper.startsWith("INSERT INTO AUDIT_LOGS")) {
        return { rows: [], rowCount: 1 };
      }

      // Staff reconciliation query (paid online orders never released to kitchen)
      if (upper.includes(STAFF_RECONCILIATION_ORDER_SQL.toUpperCase())) {
        const rows = working.orders
          .filter(
            (o) => o.order_channel === "online" && o.payment_status === "PAID" && !o.released_to_kitchen_at
          )
          .map((o) => {
            const approvedTx = working.payment_transactions
              .filter((t) => t.order_id === o.id && t.status === "APPROVED")
              .sort((a, b) => b.id - a.id)[0];
            return {
              ...o,
              email: "guest@example.test",
              location_address: "123 Sakura Blvd",
              payment_tran_id: approvedTx ? approvedTx.tran_id : null,
              payment_apv: approvedTx ? approvedTx.apv : null,
              payment_verified_at: approvedTx ? approvedTx.verified_at : null,
              payment_amount: approvedTx ? approvedTx.amount : null,
              payment_currency: approvedTx ? approvedTx.currency : null,
            };
          });
        return { rows, rowCount: rows.length };
      }

      // Staff visible orders queue query
      if (upper.includes(STAFF_VISIBLE_ORDER_SQL.toUpperCase())) {
        const rows = working.orders.filter(
          (o) => !(o.order_channel === "online" && (o.payment_status !== "PAID" || !o.released_to_kitchen_at))
        );
        return { rows, rowCount: rows.length };
      }

      throw new Error(`Unhandled fixture SQL: ${normalized}`);
    }

    return {
      query,
      release() {
        releaseLocks();
      },
    };
  }

  return {
    isMock: false,
    getState: () => state,
    async connect() {
      return createClient();
    },
    async query(sql, params) {
      const c = createClient();
      try {
        return await c.query(sql, params);
      } finally {
        c.release();
      }
    },
  };
}

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
    render(view, locals) {
      this.view = view;
      this.locals = locals;
      return this;
    },
    redirect(url) {
      this.redirectUrl = url;
      return this;
    },
  };
  return res;
}

function createStubAbaClient({ qrDelayMs = 0, failGenerate = false, checkHandler } = {}) {
  let generateCalls = 0;
  let checkCalls = 0;
  return {
    getCounts: () => ({ generateCalls, checkCalls }),
    async generateAbaKhqr({ tranId, amount, currency }) {
      generateCalls++;
      if (qrDelayMs > 0) {
        await new Promise((r) => setTimeout(r, qrDelayMs));
      }
      if (failGenerate) {
        const err = new Error("Provider offline");
        err.code = "ABA_UNAVAILABLE";
        throw err;
      }
      return {
        tranId,
        merchantId: DUMMY_ENV.ABA_MERCHANT_ID,
        amount,
        currency,
        qrImage: "data:image/png;base64,DUMMY_QR_PNG",
        qrString: "000201010212DUMMYKHQR",
        abapayDeeplink: `abamobilebank://ababank.com?tran_id=${tranId}`,
        appStore: "https://apps.apple.com/aba",
        playStore: "https://play.google.com/aba",
        providerStatusCode: "00",
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      };
    },
    async checkAbaTransaction({ tranId }) {
      checkCalls++;
      if (checkHandler) {
        return checkHandler({ tranId, checkCalls });
      }
      return {
        status: { code: "00", message: "Success.", tran_id: tranId },
        data: {
          original_amount: 10.0,
          payment_amount: 10.0,
          payment_currency: "USD",
          payment_status: "APPROVED",
          payment_status_code: 0,
          apv: "APV999",
        },
      };
    },
  };
}

// ============================================================================
// AC2: Official Signed ABA Sandbox Payloads & Key Hygiene
// ============================================================================
test("PayWay environment selects matching endpoints and keeps credentials together", () => {
  const env = {
    PAYWAY_MERCHANT_ID: "merchant",
    PAYWAY_API_KEY: "test-key",
    PAYWAY_MODE: "sandbox",
    PAYWAY_API_URL: DEFAULT_ABA_SANDBOX_BASE_URL + "/api/payment-gateway/v1/payments/generate-qr",
  };
  const config = getAbaConfig(env);
  assert.equal(config.isConfigured, true);
  assert.equal(config.generateQrUrl, env.PAYWAY_API_URL);
  assert.equal(config.checkTransactionUrl, DEFAULT_ABA_SANDBOX_BASE_URL + "/api/payment-gateway/v1/payments/check-transaction-2");
  assert.equal(getAbaConfig({ ...env, PAYWAY_MODE: "production" }).isConfigured, false);
  assert.equal(getAbaConfig({ ...env, PAYWAY_MODE: "production", PAYWAY_API_URL: "" }).baseUrl, "https://checkout.payway.com.kh");
  assert.equal(getAbaConfig({ ...env, PAYWAY_API_KEY: "", ABA_API_KEY: "legacy" }).isConfigured, false);
});

test("AC2: ABA config defaults to sandbox and generate-qr/check-transaction-2 signatures match spec", () => {
  const cfg = getAbaConfig(DUMMY_ENV);
  assert.equal(cfg.baseUrl, DEFAULT_ABA_SANDBOX_BASE_URL);
  assert.equal(cfg.generateQrUrl, `${DEFAULT_ABA_SANDBOX_BASE_URL}/api/payment-gateway/v1/payments/generate-qr`);
  assert.equal(cfg.checkTransactionUrl, `${DEFAULT_ABA_SANDBOX_BASE_URL}/api/payment-gateway/v1/payments/check-transaction-2`);

  const qrPayload = buildGenerateQrPayload({
    tranId: "SS100TEST01",
    amount: 10,
    currency: "USD",
    items: [{ name: "Salmon Nigiri", quantity: 1, price: 10 }],
    customer: { email: "guest@example.test" },
    reqTime: "20261216110000",
    config: cfg,
  });

  const expectedQrB4Hash =
    `${qrPayload.req_time}${qrPayload.merchant_id}${qrPayload.tran_id}10.00${qrPayload.items}` +
    `${qrPayload.first_name}${qrPayload.last_name}${qrPayload.email}${qrPayload.phone}` +
    `${qrPayload.purchase_type}${qrPayload.payment_option}${qrPayload.callback_url}` +
    `${qrPayload.return_deeplink}${qrPayload.currency}${qrPayload.custom_fields}` +
    `${qrPayload.return_params}${qrPayload.payout}${qrPayload.lifetime}${qrPayload.qr_image_template}`;
  const expectedQrHash = crypto
    .createHmac("sha512", DUMMY_ENV.ABA_API_KEY)
    .update(expectedQrB4Hash)
    .digest("base64");

  assert.equal(qrPayload.payment_option, "abapay_khqr");
  assert.equal(qrPayload.currency, "USD");
  assert.equal(qrPayload.amount, "10.00");
  assert.equal(qrPayload.hash, expectedQrHash);

  const checkPayload = buildCheckTransactionPayload({
    tranId: "SS100TEST01",
    reqTime: "20261216110100",
    config: cfg,
  });
  const expectedCheckHash = crypto
    .createHmac("sha512", DUMMY_ENV.ABA_API_KEY)
    .update(`20261216110100${DUMMY_ENV.ABA_MERCHANT_ID}SS100TEST01`)
    .digest("base64");
  assert.equal(checkPayload.hash, expectedCheckHash);
});

// ============================================================================
// AC1: Online ABA KHQR Only, AuthZ, Counter Cash Preserved, No Staff Shortcuts
// ============================================================================
test("AC1: Online checkout rejects Cash/alternate methods, preserves staff counter Cash, blocks staff shortcuts on unpaid online orders", async () => {
  const db = createIsolatedFixtureDb();
  const abaClient = createStubAbaClient();
  const customer = { id: 10, email: "guest@example.test", role: "user" };
  const otherCustomer = { id: 20, email: "other@example.test", role: "user" };
  const staff = { id: 99, email: "staff@example.test", role: "cashier", assigned_location_id: 1 };

  // Reject Cash online
  const cashAttempt = await createOrderFromCart({
    pool: db,
    user: customer,
    body: { pickup_location: "Murakami Central", payment_method: "Cash" },
    env: DUMMY_ENV,
    abaClient,
  });
  assert.equal(cashAttempt.statusCode, 400);
  assert.equal(db.getState().orders.length, 0);
  assert.equal(db.getState().cart.filter((c) => c.user_id === 10).length, 1);

  // Valid online ABA KHQR checkout
  const onlineRes = await createOrderFromCart({
    pool: db,
    user: customer,
    body: { pickup_location: "Murakami Central", payment_method: "ABA_KHQR" },
    env: DUMMY_ENV,
    abaClient,
  });
  assert.equal(onlineRes.statusCode, 201);
  assert.equal(onlineRes.payload.orderChannel, "online");
  assert.equal(onlineRes.payload.paymentMethod, "ABA_KHQR");
  assert.equal(onlineRes.payload.paymentStatus, "PENDING");
  assert.equal(onlineRes.payload.orderStatus, "Awaiting Payment");
  assert.ok(onlineRes.payload.payment.qrImage);
  assert.ok(onlineRes.payload.payment.abapayDeeplink);
  // API key must never leak into response
  assert.equal(JSON.stringify(onlineRes.payload).includes(DUMMY_ENV.ABA_API_KEY), false);

  const onlineOrderId = onlineRes.payload.orderId;

  // Unauthorized customer cannot check status or verify another customer's order
  const unauthStatusRes = createMockRes();
  await getOrderPaymentStatus(
    { params: { id: onlineOrderId }, user: otherCustomer, pool: db },
    unauthStatusRes
  );
  assert.equal(unauthStatusRes.statusCode, 403);

  const unauthVerifyRes = createMockRes();
  await verifyOrderPayment(
    { params: { id: onlineOrderId }, user: otherCustomer, pool: db, ip: "127.0.0.1", abaClient },
    unauthVerifyRes
  );
  assert.equal(unauthVerifyRes.statusCode, 403);

  // Staff shortcut via /api/staff/checkout/:id blocked for online order
  const staffShortcutRes = createMockRes();
  await processStaffCheckout(
    { params: { id: onlineOrderId }, body: { payment_method: "Cash" }, user: staff, pool: db, ip: "127.0.0.1" },
    staffShortcutRes
  );
  assert.equal(staffShortcutRes.statusCode, 403);

  // Admin status/method shortcut guards reject releasing or marking unpaid online order paid
  const unpaidOrder = db.getState().orders.find((o) => o.id === onlineOrderId);
  assert.equal(validateStaffOrderMutation(unpaidOrder, { nextStatus: "Completed" }).allowed, false);
  assert.equal(validateStaffOrderMutation(unpaidOrder, { nextStatus: "Pending" }).allowed, false);
  assert.equal(validateStaffOrderMutation(unpaidOrder, { nextPaymentMethod: "Cash" }).allowed, false);

  // Existing staff counter workflow + Cash settlement still works!
  const counterRes = await createOrderFromCart({
    pool: db,
    user: staff,
    body: { table_number: "5", payment_method: "Cash" },
    env: DUMMY_ENV,
    abaClient,
  });
  assert.equal(counterRes.statusCode, 201);
  assert.equal(counterRes.payload.orderChannel, "counter");

  const counterCashRes = createMockRes();
  await processStaffCheckout(
    {
      params: { id: counterRes.payload.orderId },
      body: { payment_method: "Cash", confirm_cash_received: true },
      user: staff,
      pool: db,
      ip: "127.0.0.1",
    },
    counterCashRes
  );
  assert.equal(counterCashRes.statusCode, 200);
  assert.equal(counterCashRes.body.success, true);
  assert.equal(counterCashRes.body.method, "Cash");
});

// ============================================================================
// AC3: Strict check-transaction-2 Fixtures & Direct Confirm Rejection
// ============================================================================
test("PayWay receives the exact USD amount used for signing, including trailing zeros", async () => {
  for (const [amount, expected] of [[20, "20.00"], [5.5, "5.50"], [3.25, "3.25"]]) {
    let sent;
    await generateAbaKhqr({ tranId: "SS100TEST01", amount }, {
      env: DUMMY_ENV,
      fetchImpl: async (_, options) => {
        sent = JSON.parse(options.body);
        return { ok: true, json: async () => ({ status: { code: "0" }, qrImage: "test" }) };
      },
    });
    assert.equal(sent.amount, expected);
    const signed = [
      sent.req_time, sent.merchant_id, sent.tran_id, sent.amount, sent.items,
      sent.first_name, sent.last_name, sent.email, sent.phone, sent.purchase_type,
      sent.payment_option, sent.callback_url, sent.return_deeplink, sent.currency,
      sent.custom_fields, sent.return_params, sent.payout, sent.lifetime, sent.qr_image_template,
    ].join("");
    assert.equal(sent.hash, crypto.createHmac("sha512", DUMMY_ENV.ABA_API_KEY).update(signed).digest("base64"));
  }
});

test("AC3: evaluateAbaCheckResponse enforces echoed status.tran_id/data.tran_id, exact amount, currency, and APPROVED", () => {
  const expectedTx = { tran_id: "SS100ABC123", amount: 10.0, currency: "USD" };

  // Official ABA check-transaction-2 example shape: status.tran_id + data.original_amount + data.payment_currency + data.payment_status
  const validOfficialShape = evaluateAbaCheckResponse(
    {
      status: { code: "00", message: "Success.", tran_id: "SS100ABC123" },
      data: {
        original_amount: 10.0,
        payment_amount: 10.0,
        payment_currency: "USD",
        payment_status: "APPROVED",
        payment_status_code: 0,
        apv: "123456",
      },
    },
    expectedTx
  );
  assert.equal(validOfficialShape.verified, true);
  assert.equal(validOfficialShape.outcome, "APPROVED");

  // Wrong status.tran_id MUST be rejected
  const wrongStatusTranId = evaluateAbaCheckResponse(
    {
      status: { code: "00", message: "Success.", tran_id: "SS999OTHER" },
      data: {
        original_amount: 10.0,
        payment_currency: "USD",
        payment_status: "APPROVED",
      },
    },
    expectedTx
  );
  assert.equal(wrongStatusTranId.verified, false);
  assert.equal(wrongStatusTranId.outcome, "MISMATCH");

  // Missing echoed reference (neither status.tran_id nor data.tran_id) MUST be rejected
  const missingTranId = evaluateAbaCheckResponse(
    {
      status: { code: "00", message: "Success." },
      data: {
        original_amount: 10.0,
        payment_currency: "USD",
        payment_status: "APPROVED",
      },
    },
    expectedTx
  );
  assert.equal(missingTranId.verified, false);
  assert.equal(missingTranId.outcome, "MISMATCH");

  // Contradictory status.tran_id vs data.tran_id MUST be rejected
  const contradictoryTranId = evaluateAbaCheckResponse(
    {
      status: { code: "00", message: "Success.", tran_id: "SS100ABC123" },
      data: {
        tran_id: "SS999OTHER",
        original_amount: 10.0,
        payment_currency: "USD",
        payment_status: "APPROVED",
      },
    },
    expectedTx
  );
  assert.equal(contradictoryTranId.verified, false);
  assert.equal(contradictoryTranId.outcome, "MISMATCH");

  // Wrong amount MUST be rejected
  const wrongAmount = evaluateAbaCheckResponse(
    {
      status: { code: "00", message: "Success.", tran_id: "SS100ABC123" },
      data: {
        original_amount: 9.5,
        payment_currency: "USD",
        payment_status: "APPROVED",
      },
    },
    expectedTx
  );
  assert.equal(wrongAmount.verified, false);
  assert.equal(wrongAmount.outcome, "MISMATCH");

  // Contradictory payment_amount MUST be rejected
  const contradictoryAmount = evaluateAbaCheckResponse(
    {
      status: { code: "00", message: "Success.", tran_id: "SS100ABC123" },
      data: {
        original_amount: 10.0,
        payment_amount: 1.0,
        payment_currency: "USD",
        payment_status: "APPROVED",
      },
    },
    expectedTx
  );
  assert.equal(contradictoryAmount.verified, false);
  assert.equal(contradictoryAmount.outcome, "MISMATCH");

  // Wrong currency MUST be rejected
  const wrongCurrency = evaluateAbaCheckResponse(
    {
      status: { code: "00", message: "Success.", tran_id: "SS100ABC123" },
      data: {
        original_amount: 10.0,
        payment_currency: "KHR",
        payment_status: "APPROVED",
      },
    },
    expectedTx
  );
  assert.equal(wrongCurrency.verified, false);
  assert.equal(wrongCurrency.outcome, "MISMATCH");

  // API status.code 00 with PENDING / DECLINED / EXPIRED / UNKNOWN never marks paid
  for (const status of ["PENDING", "DECLINED", "EXPIRED", "MYSTERY"]) {
    const res = evaluateAbaCheckResponse(
      {
        status: { code: "00", message: "Success.", tran_id: "SS100ABC123" },
        data: {
          original_amount: 10.0,
          payment_currency: "USD",
          payment_status: status,
        },
      },
      expectedTx
    );
    assert.equal(res.verified, false);
  }
});

test("AC3: Direct customer self-confirmation is disabled (410) and forged callback alone cannot settle", async () => {
  const directRes = createMockRes();
  rejectDirectPaymentConfirm({ params: { id: 100 } }, directRes);
  assert.equal(directRes.statusCode, 410);

  const db = createIsolatedFixtureDb();
  const abaClient = createStubAbaClient({
    checkHandler: ({ tranId }) => ({
      status: { code: "00", message: "Success.", tran_id: tranId },
      data: {
        original_amount: 10.0,
        payment_currency: "USD",
        payment_status: "PENDING",
        payment_status_code: 2,
      },
    }),
  });
  const customer = { id: 10, email: "guest@example.test", role: "user" };
  const created = await createOrderFromCart({
    pool: db,
    user: customer,
    body: { pickup_location: "Murakami Central" },
    env: DUMMY_ENV,
    abaClient,
  });

  // Forged callback claiming APPROVED must still query PayWay (which returns PENDING) and remain unpaid
  const cbRes = createMockRes();
  await handleAbaCallback(
    {
      pool: db,
      body: { tran_id: created.payload.payment.tranId, status: "APPROVED" },
      ip: "127.0.0.1",
      abaClient,
    },
    cbRes
  );
  assert.equal(cbRes.statusCode, 200);
  assert.equal(cbRes.body.verified, false);

  const order = db.getState().orders.find((o) => o.id === created.payload.orderId);
  assert.equal(order.payment_status, "PENDING");
  assert.equal(order.status, "Awaiting Payment");
  assert.equal(order.released_to_kitchen_at, null);
});

// ============================================================================
// AC4: Queue Visibility, Single Durable Parallel Initiation, Atomic Single Release, Non-Durable Refusal
// ============================================================================
test("AC4: Parallel checkouts for one $10 cart create strictly one order and one transaction", async () => {
  const db = createIsolatedFixtureDb();
  const abaClient = createStubAbaClient({ qrDelayMs: 30 });
  const customer = { id: 10, email: "guest@example.test", role: "user" };

  // Two parallel checkouts with the same $10 cart (no idempotency key)
  const [resA, resB] = await Promise.all([
    createOrderFromCart({
      pool: db,
      user: customer,
      body: { pickup_location: "Murakami Central" },
      env: DUMMY_ENV,
      abaClient,
    }),
    createOrderFromCart({
      pool: db,
      user: customer,
      body: { pickup_location: "Murakami Central" },
      env: DUMMY_ENV,
      abaClient,
    }),
  ]);

  assert.equal(db.getState().orders.length, 1);
  assert.equal(db.getState().payment_transactions.length, 1);
  assert.equal(abaClient.getCounts().generateCalls, 1);
  assert.ok([resA.statusCode, resB.statusCode].includes(201));
  assert.ok([resA.statusCode, resB.statusCode].includes(400)); // Second sees empty cart after lock
});

test("AC4: Queue excludes unpaid online order, releases atomically once under concurrent verify calls", async () => {
  const db = createIsolatedFixtureDb();
  const abaClient = createStubAbaClient();
  const customer = { id: 10, email: "guest@example.test", role: "user" };
  const auditEvents = [];
  const auditLogger = async (_pool, evt) => auditEvents.push(evt);

  const created = await createOrderFromCart({
    pool: db,
    user: customer,
    body: { pickup_location: "Murakami Central", idempotency_key: "same-checkout-key" },
    env: DUMMY_ENV,
    abaClient,
    auditLogger,
  });
  assert.equal(created.statusCode, 201);
  const orderId = created.payload.orderId;

  // Retry with same idempotency_key reuses existing pending order without creating duplicate
  const retried = await createOrderFromCart({
    pool: db,
    user: customer,
    body: { pickup_location: "Murakami Central", idempotency_key: "same-checkout-key" },
    env: DUMMY_ENV,
    abaClient,
    auditLogger,
  });
  assert.equal(retried.statusCode, 200);
  assert.equal(retried.payload.reused, true);
  assert.equal(retried.payload.orderId, orderId);
  assert.equal(db.getState().orders.length, 1);

  // Unpaid online order MUST NOT appear in staff preparation queue
  const queueBefore = await db.query(`SELECT o.* FROM orders o WHERE ${STAFF_VISIBLE_ORDER_SQL}`);
  assert.equal(queueBefore.rows.length, 0);

  // Concurrent verifications release atomically ONCE
  const [v1, v2, v3] = await Promise.all([
    verifyOnlineOrderPayment({ pool: db, orderId, actor: customer, env: DUMMY_ENV, abaClient, auditLogger }),
    verifyOnlineOrderPayment({ pool: db, orderId, actor: customer, env: DUMMY_ENV, abaClient, auditLogger }),
    verifyOnlineOrderPayment({ pool: db, orderId, actor: customer, env: DUMMY_ENV, abaClient, auditLogger }),
  ]);

  assert.equal(v1.payload.paid, true);
  assert.equal(v2.payload.paid, true);
  assert.equal(v3.payload.paid, true);

  const newlyReleasedCount = [v1, v2, v3].filter((v) => v.payload.newlyReleased === true).length;
  assert.equal(newlyReleasedCount, 1);

  const verifiedAudits = auditEvents.filter((e) => e.action === "ABA_KHQR_PAYMENT_VERIFIED");
  assert.equal(verifiedAudits.length, 1);

  // Paid state and fulfillment state remain distinct: payment_status='PAID', status='Pending'
  const settledOrder = db.getState().orders.find((o) => o.id === orderId);
  assert.equal(settledOrder.payment_status, "PAID");
  assert.equal(settledOrder.status, "Pending");
  assert.ok(settledOrder.released_to_kitchen_at);

  // Now visible in staff preparation queue
  const queueAfter = await db.query(`SELECT o.* FROM orders o WHERE ${STAFF_VISIBLE_ORDER_SQL}`);
  assert.equal(queueAfter.rows.length, 1);
  assert.equal(queueAfter.rows[0].id, orderId);
});

test("AC4: Refuses to issue payable QR on non-durable mockDb fallback and migration does not backfill legacy Completed as PAID", async () => {
  const mockPool = { isMock: true };
  const customer = { id: 10, email: "guest@example.test", role: "user" };
  const res = await createOrderFromCart({
    pool: mockPool,
    user: customer,
    body: { pickup_location: "Murakami Central" },
    env: DUMMY_ENV,
  });
  assert.equal(res.statusCode, 503);
  assert.equal(res.payload.code, "DURABLE_STORAGE_REQUIRED");

  const migrationSql = fs.readFileSync(
    path.resolve("database/migrations/001_aba_payway_khqr.sql"),
    "utf8"
  );
  assert.equal(/UPDATE\s+orders\s+SET\s+payment_status\s*=\s*'PAID'/i.test(migrationSql), false);
});

// ============================================================================
// AC5: Downtime Cart Preservation & Uncertain Verification Recovery
// ============================================================================
test("AC5: Missing config or provider outage before QR issuance preserves cart and creates no order", async () => {
  const db = createIsolatedFixtureDb();
  const customer = { id: 10, email: "guest@example.test", role: "user" };

  // Missing credentials
  const unconfigured = await createOrderFromCart({
    pool: db,
    user: customer,
    body: { pickup_location: "Murakami Central" },
    env: { DEMO_MODE: "false" },
  });
  assert.equal(unconfigured.statusCode, 503);
  assert.equal(db.getState().orders.length, 0);
  assert.equal(db.getState().cart.filter((c) => c.user_id === 10).length, 1);

  // Provider outage before QR issuance -> rollback & cart preserved
  const failingAba = createStubAbaClient({ failGenerate: true });
  const outage = await createOrderFromCart({
    pool: db,
    user: customer,
    body: { pickup_location: "Murakami Central" },
    env: DUMMY_ENV,
    abaClient: failingAba,
  });
  assert.equal(outage.statusCode, 503);
  assert.equal(db.getState().orders.length, 0);
  assert.equal(db.getState().payment_transactions.length, 0);
  assert.equal(db.getState().cart.filter((c) => c.user_id === 10).length, 1);
});

test("AC5: Verification timeout keeps original tran_id PENDING and resumes cleanly on recovery", async () => {
  const db = createIsolatedFixtureDb();
  let shouldTimeout = true;
  const abaClient = createStubAbaClient({
    checkHandler: ({ tranId }) => {
      if (shouldTimeout) {
        const err = new Error("Timeout");
        err.code = "ABA_TIMEOUT";
        throw err;
      }
      return {
        status: { code: "00", message: "Success.", tran_id: tranId },
        data: {
          original_amount: 10.0,
          payment_currency: "USD",
          payment_status: "APPROVED",
          payment_status_code: 0,
          apv: "RECOVERED01",
        },
      };
    },
  });

  const customer = { id: 10, email: "guest@example.test", role: "user" };
  const created = await createOrderFromCart({
    pool: db,
    user: customer,
    body: { pickup_location: "Murakami Central" },
    env: DUMMY_ENV,
    abaClient,
  });
  const orderId = created.payload.orderId;
  const originalTranId = created.payload.payment.tranId;

  // Timeout during verification -> stays PENDING with same tran_id
  const timedOut = await verifyOnlineOrderPayment({
    pool: db,
    orderId,
    actor: customer,
    env: DUMMY_ENV,
    abaClient,
  });
  assert.equal(timedOut.statusCode, 200);
  assert.equal(timedOut.payload.paid, false);
  assert.equal(timedOut.payload.uncertain, true);
  assert.equal(timedOut.payload.payment.tranId, originalTranId);
  assert.equal(db.getState().orders.find((o) => o.id === orderId).payment_status, "PENDING");

  // Provider recovers -> resuming verification settles the exact same original tran_id
  shouldTimeout = false;
  const recovered = await verifyOnlineOrderPayment({
    pool: db,
    orderId,
    actor: customer,
    env: DUMMY_ENV,
    abaClient,
  });
  assert.equal(recovered.statusCode, 200);
  assert.equal(recovered.payload.paid, true);
  assert.equal(recovered.payload.newlyReleased, true);
  assert.equal(recovered.payload.payment.tranId, originalTranId);
  assert.equal(db.getState().payment_transactions.length, 1);
});

// ============================================================================
// SUSHI-PAY-002: Cancellation During In-Flight Verification, Lock-Safe Release,
// Concurrent Callback + Polling, Reconciliation Visibility & Customer Refresh
// ============================================================================
test("SUSHI-PAY-002 AC1: Cancellation during in-flight ABA verification records payment against original ref, preserves Cancelled, leaves release empty, surfaces reconciliation to staff, and shows payment received on customer refresh", async () => {
  const db = createIsolatedFixtureDb();
  const customer = { id: 10, email: "guest@example.test", role: "user" };
  const auditEvents = [];
  const auditLogger = async (_pool, evt) => auditEvents.push(evt);

  let signalCheckStarted;
  const checkStarted = new Promise((resolve) => {
    signalCheckStarted = resolve;
  });
  let releaseCheck;
  const checkGate = new Promise((resolve) => {
    releaseCheck = resolve;
  });

  const abaClient = createStubAbaClient({
    checkHandler: async ({ tranId }) => {
      signalCheckStarted();
      await checkGate;
      return {
        status: { code: "00", message: "Success.", tran_id: tranId },
        data: {
          original_amount: 10.0,
          payment_amount: 10.0,
          payment_currency: "USD",
          payment_status: "APPROVED",
          payment_status_code: 0,
          apv: "APV_CANCEL_RACE_01",
        },
      };
    },
  });

  const created = await createOrderFromCart({
    pool: db,
    user: customer,
    body: { pickup_location: "Murakami Central" },
    env: DUMMY_ENV,
    abaClient,
    auditLogger,
  });
  assert.equal(created.statusCode, 201);
  const orderId = created.payload.orderId;
  const originalTranId = created.payload.payment.tranId;

  // Start ABA verification (pauses inside checkAbaTransaction before DB lock)
  const verifyPromise = verifyOnlineOrderPayment({
    pool: db,
    orderId,
    actor: customer,
    env: DUMMY_ENV,
    abaClient,
    auditLogger,
  });
  await checkStarted;

  // While verification is in flight, staff cancels the unpaid online order atomically
  const cancelRes = await updateStaffOrderStatusAtomically({
    pool: db,
    orderId,
    nextStatus: "Cancelled",
    expectedStatus: "Awaiting Payment",
    expectedPaymentStatus: "PENDING",
  });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.statusCode, 200);
  assert.equal(cancelRes.order.status, "Cancelled");

  // 0. Refresh BEFORE late approval: Cancelled + PENDING must NEVER offer QR, deep link, or payment solicitation
  const preApprovalPageRes = createMockRes();
  await renderPaymentPage({ params: { id: orderId }, user: customer, pool: db }, preApprovalPageRes);
  assert.equal(preApprovalPageRes.view, "website/payment");
  assert.equal(preApprovalPageRes.locals.payment.tranId, originalTranId);
  assert.equal(preApprovalPageRes.locals.payment.qrImage, null);
  assert.equal(preApprovalPageRes.locals.payment.qrString, null);
  assert.equal(preApprovalPageRes.locals.payment.abapayDeeplink, null);

  const paymentTpl = fs.readFileSync(path.resolve("views/website/payment.ejs"), "utf8");
  const preApprovalHtml = ejs.render(paymentTpl, preApprovalPageRes.locals);
  const preApprovalMarkup = preApprovalHtml.replace(/<script>[\s\S]*?<\/script>/g, "");
  assert.ok(preApprovalMarkup.includes("Order Cancelled"));
  assert.ok(preApprovalMarkup.includes("Do not pay"));
  assert.equal(preApprovalMarkup.includes("Complete Payment"), false);
  assert.equal(preApprovalMarkup.includes("Total Due"), false);
  assert.equal(preApprovalMarkup.includes('id="qr-section"'), false);
  assert.equal(preApprovalMarkup.includes('id="aba-deeplink-btn"'), false);
  assert.equal(preApprovalMarkup.includes('id="check-status-btn"'), false);
  assert.ok(preApprovalMarkup.includes('data-is-closed="true"'));

  // Refreshed Cancelled + PENDING page script does not poll
  const preScriptMatch = preApprovalHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(preScriptMatch);
  const preFetchCalls = [];
  const preIntervalCalls = [];
  const preIcon = { className: "" };
  vm.runInNewContext(preScriptMatch[1], {
    window: {},
    encodeURIComponent,
    document: {
      getElementById: (id) => {
        if (id === "payment-page") {
          return {
            dataset: {
              orderId: String(orderId),
              isOnline: "true",
              isPaid: "false",
              isClosed: "true",
              needsReconciliation: "false",
            },
          };
        }
        if (id === "verify-status-icon") return preIcon;
        return null;
      },
    },
    fetch: async (url) => preFetchCalls.push(url),
    setInterval: (fn, ms) => preIntervalCalls.push(ms),
    clearInterval: () => {},
  });
  assert.equal(preFetchCalls.length, 0);
  assert.equal(preIntervalCalls.length, 0);
  assert.ok(preIcon.className.includes("fa-ban"));

  // ABA now confirms payment for the original reference
  releaseCheck();
  const verifyResult = await verifyPromise;

  // 1. Committed DB state: payment recorded against original ref, Cancelled preserved, kitchen release empty
  assert.equal(db.getState().payment_transactions.length, 1);
  const settledTx = db.getState().payment_transactions[0];
  assert.equal(settledTx.tran_id, originalTranId);
  assert.equal(settledTx.status, "APPROVED");
  assert.equal(settledTx.apv, "APV_CANCEL_RACE_01");
  assert.ok(settledTx.verified_at);

  const settledOrder = db.getState().orders.find((o) => o.id === orderId);
  assert.equal(settledOrder.payment_status, "PAID");
  assert.ok(settledOrder.paid_at);
  assert.equal(settledOrder.status, "Cancelled");
  assert.equal(settledOrder.released_to_kitchen_at, null);

  // 2. Verify response agrees with committed DB state
  assert.equal(verifyResult.statusCode, 200);
  assert.equal(verifyResult.payload.paid, true);
  assert.equal(verifyResult.payload.newlyReleased, false);
  assert.equal(verifyResult.payload.needsReconciliation, true);
  assert.equal(verifyResult.payload.paymentStatus, "PAID");
  assert.equal(verifyResult.payload.orderStatus, "Cancelled");
  assert.equal(verifyResult.payload.releasedToKitchenAt, null);
  assert.equal(verifyResult.payload.payment.tranId, originalTranId);
  assert.equal(verifyResult.payload.payment.status, "APPROVED");

  assert.equal(
    auditEvents.filter((e) => e.action === "ABA_KHQR_PAYMENT_RECONCILIATION_REQUIRED").length,
    1
  );
  assert.equal(
    auditEvents.filter((e) => e.action === "ABA_KHQR_PAYMENT_VERIFIED").length,
    0
  );

  // 3. Payment status endpoint agrees with committed DB state
  const statusRes = createMockRes();
  await getOrderPaymentStatus({ params: { id: orderId }, user: customer, pool: db }, statusRes);
  assert.equal(statusRes.statusCode, 200);
  assert.equal(statusRes.body.paid, true);
  assert.equal(statusRes.body.paymentStatus, "PAID");
  assert.equal(statusRes.body.orderStatus, "Cancelled");
  assert.equal(statusRes.body.releasedToKitchenAt, null);
  assert.equal(statusRes.body.needsReconciliation, true);
  assert.equal(statusRes.body.payment.tranId, originalTranId);
  assert.equal(statusRes.body.payment.status, "APPROVED");

  // 4. Staff preparation queue excludes cancelled order; staff reconciliation list identifies it
  const staffData = await fetchStaffOrdersAndReconciliation(db, {});
  assert.equal(staffData.orders.length, 0, "Cancelled paid order must NOT enter kitchen preparation queue");
  assert.equal(staffData.reconciliationOrders.length, 1, "Staff must see cancelled paid order for reconciliation");
  assert.equal(staffData.reconciliationOrders[0].id, orderId);
  assert.equal(staffData.reconciliationOrders[0].payment_tran_id, originalTranId);
  assert.equal(staffData.reconciliationOrders[0].payment_apv, "APV_CANCEL_RACE_01");
  assert.equal(staffData.reconciliationOrders[0].released_to_kitchen_at, null);

  // Staff mutation guard: cannot release to kitchen, CAN mark Refunded for reconciliation
  assert.equal(validateStaffOrderMutation(settledOrder, { nextStatus: "Pending" }).allowed, false);
  assert.equal(validateStaffOrderMutation(settledOrder, { nextStatus: "Completed" }).allowed, false);
  assert.equal(validateStaffOrderMutation(settledOrder, { nextStatus: "Refunded" }).allowed, true);

  // Staff orders template renders the reconciliation panel with the original reference
  const adminOrdersTpl = fs.readFileSync(path.resolve("views/admin/orders/orders.ejs"), "utf8");
  const adminHtml = ejs.render(adminOrdersTpl, {
    user: { role: "admin" },
    orders: staffData.orders,
    reconciliationOrders: staffData.reconciliationOrders,
    locations: staffData.locations,
    query: {},
  });
  assert.ok(adminHtml.includes("Payment Reconciliation Required"));
  assert.ok(adminHtml.includes(originalTranId));
  assert.ok(adminHtml.includes("APV_CANCEL_RACE_01"));

  // 5. Customer payment page refresh: sees payment received, never prompted to pay again, does not poll
  const pageRes = createMockRes();
  await renderPaymentPage({ params: { id: orderId }, user: customer, pool: db }, pageRes);
  assert.equal(pageRes.view, "website/payment");
  assert.equal(pageRes.locals.needsReconciliation, true);
  assert.equal(pageRes.locals.payment.qrImage, null);
  assert.equal(pageRes.locals.payment.abapayDeeplink, null);

  const rawScriptMatch = paymentTpl.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(rawScriptMatch);
  assert.equal(/<%|%>/.test(rawScriptMatch[1]), false, "payment.ejs inline script must contain no EJS tokens");
  new vm.Script(rawScriptMatch[1], { filename: "payment.ejs.raw.js" });

  const customerHtml = ejs.render(paymentTpl, pageRes.locals);
  const customerMarkupWithoutScript = customerHtml.replace(/<script>[\s\S]*?<\/script>/g, "");
  assert.ok(customerMarkupWithoutScript.includes("Payment Received"));
  assert.ok(customerMarkupWithoutScript.includes("Payment received and recorded by ABA PayWay"));
  assert.ok(customerMarkupWithoutScript.includes("Do not pay again"));
  assert.equal(customerMarkupWithoutScript.includes("Complete Payment"), false);
  assert.equal(customerMarkupWithoutScript.includes("Total Due"), false);
  assert.equal(customerMarkupWithoutScript.includes("Your order has been released to the kitchen"), false);
  assert.equal(customerMarkupWithoutScript.includes('id="qr-section"'), false, "QR section must not be shown after payment received");
  assert.equal(customerMarkupWithoutScript.includes('id="aba-deeplink-btn"'), false, "Deep link must not be shown after payment received");
  assert.equal(customerMarkupWithoutScript.includes('id="check-status-btn"'), false, "Check status button must not prompt to pay again");
  assert.ok(customerMarkupWithoutScript.includes('data-is-paid="true"'));
  assert.ok(customerMarkupWithoutScript.includes('data-is-closed="true"'));
  assert.ok(customerMarkupWithoutScript.includes('data-needs-reconciliation="true"'));

  const renderedScriptMatch = customerHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(renderedScriptMatch);
  const fetchCalls = [];
  const intervalCalls = [];
  const iconEl = { className: "" };
  vm.runInNewContext(renderedScriptMatch[1], {
    window: {},
    encodeURIComponent,
    document: {
      getElementById: (id) => {
        if (id === "payment-page") {
          return {
            dataset: {
              orderId: String(orderId),
              isOnline: "true",
              isPaid: "true",
              needsReconciliation: "true",
            },
          };
        }
        if (id === "verify-status-icon") return iconEl;
        return null;
      },
    },
    fetch: async (url) => fetchCalls.push(url),
    setInterval: (fn, ms) => intervalCalls.push(ms),
    clearInterval: () => {},
  });
  assert.equal(fetchCalls.length, 0, "Refreshed paid cancelled order must not poll");
  assert.equal(intervalCalls.length, 0, "Refreshed paid cancelled order must not start poll timer");
  assert.ok(iconEl.className.includes("fa-circle-info"));

  // 6. Repeat verification short-circuits idempotently without calling ABA again or releasing
  const countBeforeRepeat = abaClient.getCounts().checkCalls;
  const repeatResult = await verifyOnlineOrderPayment({
    pool: db,
    orderId,
    actor: customer,
    env: DUMMY_ENV,
    abaClient,
    auditLogger,
  });
  assert.equal(abaClient.getCounts().checkCalls, countBeforeRepeat);
  assert.equal(repeatResult.payload.paid, true);
  assert.equal(repeatResult.payload.alreadySettled, true);
  assert.equal(repeatResult.payload.newlyReleased, false);
  assert.equal(repeatResult.payload.needsReconciliation, true);
  assert.equal(repeatResult.payload.releasedToKitchenAt, null);
});

test("SUSHI-PAY-002 AC2 & AC3: Concurrent callback and polling requests for the same approval produce one settlement, at most one kitchen release, and API agreement with committed DB", async () => {
  const db = createIsolatedFixtureDb();
  const customer = { id: 10, email: "guest@example.test", role: "user" };
  const abaClient = createStubAbaClient({
    checkHandler: async ({ tranId }) => {
      await new Promise((r) => setTimeout(r, 15));
      return {
        status: { code: "00", message: "Success.", tran_id: tranId },
        data: {
          original_amount: 10.0,
          payment_amount: 10.0,
          payment_currency: "USD",
          payment_status: "APPROVED",
          payment_status_code: 0,
          apv: "APV_CONCURRENT_01",
        },
      };
    },
  });

  const created = await createOrderFromCart({
    pool: db,
    user: customer,
    body: { pickup_location: "Murakami Central" },
    env: DUMMY_ENV,
    abaClient,
  });
  const orderId = created.payload.orderId;
  const tranId = created.payload.payment.tranId;

  const cbRes = createMockRes();
  const pollRes = createMockRes();

  await Promise.all([
    handleAbaCallback(
      { pool: db, body: { tran_id: tranId }, ip: "127.0.0.1", abaClient },
      cbRes
    ),
    verifyOrderPayment(
      { params: { id: String(orderId) }, user: customer, pool: db, ip: "127.0.0.1", abaClient },
      pollRes
    ),
  ]);

  assert.equal(cbRes.statusCode, 200);
  assert.equal(pollRes.statusCode, 200);
  assert.equal(cbRes.body.received, true);
  assert.equal(cbRes.body.verified, true);
  assert.equal(pollRes.body.paid, true);

  // Strictly one settlement and one kitchen release across callback + polling
  const newlyReleasedCount = [cbRes.body.newlyReleased, pollRes.body.newlyReleased].filter(Boolean).length;
  assert.equal(newlyReleasedCount, 1);
  assert.equal(db.getState().payment_transactions.length, 1);

  const dbOrder = db.getState().orders.find((o) => o.id === orderId);
  assert.equal(dbOrder.payment_status, "PAID");
  assert.equal(dbOrder.status, "Pending");
  assert.ok(dbOrder.released_to_kitchen_at);

  // Both API responses and status endpoint agree with committed DB state
  assert.equal(pollRes.body.paymentStatus, dbOrder.payment_status);
  assert.equal(pollRes.body.orderStatus, dbOrder.status);
  assert.equal(pollRes.body.needsReconciliation, false);
  assert.deepEqual(pollRes.body.releasedToKitchenAt, dbOrder.released_to_kitchen_at);

  assert.equal(cbRes.body.paymentStatus, dbOrder.payment_status);
  assert.equal(cbRes.body.orderStatus, dbOrder.status);
  assert.equal(cbRes.body.needsReconciliation, false);
  assert.deepEqual(cbRes.body.releasedToKitchenAt, dbOrder.released_to_kitchen_at);

  const statusRes = createMockRes();
  await getOrderPaymentStatus({ params: { id: orderId }, user: customer, pool: db }, statusRes);
  assert.equal(statusRes.statusCode, 200);
  assert.equal(statusRes.body.paid, true);
  assert.equal(statusRes.body.paymentStatus, dbOrder.payment_status);
  assert.equal(statusRes.body.orderStatus, dbOrder.status);
  assert.equal(statusRes.body.needsReconciliation, false);
  assert.deepEqual(statusRes.body.releasedToKitchenAt, dbOrder.released_to_kitchen_at);
});

test("SUSHI-PAY-002 AC1 (approval wins): Stale staff cancellation cannot overwrite an already-released online order (409), and an open payment page stops polling and removes payment controls when it learns of cancellation", async () => {
  const db = createIsolatedFixtureDb();
  const customer = { id: 10, email: "guest@example.test", role: "user" };
  const abaClient = createStubAbaClient();

  const created = await createOrderFromCart({
    pool: db,
    user: customer,
    body: { pickup_location: "Murakami Central" },
    env: DUMMY_ENV,
    abaClient,
  });
  assert.equal(created.statusCode, 201);
  const orderId = created.payload.orderId;

  // Approval wins first: payment recorded and order released to kitchen
  const verified = await verifyOnlineOrderPayment({
    pool: db,
    orderId,
    actor: customer,
    env: DUMMY_ENV,
    abaClient,
  });
  assert.equal(verified.statusCode, 200);
  assert.equal(verified.payload.paid, true);
  assert.equal(verified.payload.newlyReleased, true);
  assert.equal(verified.payload.orderStatus, "Pending");
  assert.ok(verified.payload.releasedToKitchenAt);

  const staff = { id: 99, email: "staff@example.test", role: "admin" };

  // Stale staff cancellation via real PATCH /api/admin/orders/:id/status (old expected state) -> HTTP 409
  const stalePatchExpectedRes = createMockRes();
  await updateAdminOrderStatusApi(
    {
      params: { id: orderId },
      body: { status: "Cancelled", expected_status: "Awaiting Payment", expected_payment_status: "PENDING" },
      user: staff,
      pool: db,
      ip: "127.0.0.1",
    },
    stalePatchExpectedRes
  );
  assert.equal(stalePatchExpectedRes.statusCode, 409);
  assert.equal(stalePatchExpectedRes.body.code, "STALE_ORDER_STATE");

  // Stale unguarded staff cancellation via real PATCH /api/admin/orders/:id/status (no expected fields) -> HTTP 409
  const stalePatchBareRes = createMockRes();
  await updateAdminOrderStatusApi(
    {
      params: { id: orderId },
      body: { status: "Cancelled" },
      user: staff,
      pool: db,
      ip: "127.0.0.1",
    },
    stalePatchBareRes
  );
  assert.equal(stalePatchBareRes.statusCode, 409);
  assert.equal(stalePatchBareRes.body.code, "STALE_ORDER_STATE");

  // Stale detail update via real PUT /api/admin/orders/update/:id -> HTTP 409
  const stalePutDetailsRes = createMockRes();
  await updateAdminOrderDetailsApi(
    {
      params: { id: orderId },
      body: {
        status: "Cancelled",
        payment_method: "ABA_KHQR",
        pickup_location: "Murakami Central",
        table_number: null,
        expected_status: "Awaiting Payment",
        expected_payment_status: "PENDING",
      },
      user: staff,
      pool: db,
      ip: "127.0.0.1",
    },
    stalePutDetailsRes
  );
  assert.equal(stalePutDetailsRes.statusCode, 409);
  assert.equal(stalePutDetailsRes.body.code, "STALE_ORDER_STATE");

  // Stale handle-request via real POST /api/admin/orders/handle-request/:id (expects Cancel Requested) -> HTTP 409
  const staleHandleReqRes = createMockRes();
  await handleAdminOrderRequestApi(
    {
      params: { id: orderId },
      body: { action: "approve_cancel" },
      user: staff,
      pool: db,
      ip: "127.0.0.1",
    },
    staleHandleReqRes
  );
  assert.equal(staleHandleReqRes.statusCode, 409);
  assert.equal(staleHandleReqRes.body.code, "STALE_ORDER_STATE");

  // Committed DB state remains PAID, Pending, released to kitchen, and visible in active queue
  const dbOrder = db.getState().orders.find((o) => o.id === orderId);
  assert.equal(dbOrder.payment_status, "PAID");
  assert.equal(dbOrder.status, "Pending");
  assert.ok(dbOrder.released_to_kitchen_at);

  const staffData = await fetchStaffOrdersAndReconciliation(db, {});
  assert.equal(staffData.orders.length, 1);
  assert.equal(staffData.orders[0].id, orderId);
  assert.equal(staffData.reconciliationOrders.length, 0);

  // Normal successful staff transitions via real API handlers on the released paid order
  // (including Preparing right after verified release with NOW() without false 409)
  const normalPreparingRes = createMockRes();
  await updateAdminOrderStatusApi(
    {
      params: { id: orderId },
      body: { status: "Preparing", expected_status: "Pending", expected_payment_status: "PAID" },
      user: staff,
      pool: db,
      ip: "127.0.0.1",
    },
    normalPreparingRes
  );
  assert.equal(normalPreparingRes.statusCode, 200);
  assert.equal(normalPreparingRes.body.success, true);
  assert.equal(db.getState().orders.find((o) => o.id === orderId).status, "Preparing");

  const normalDetailsRes = createMockRes();
  await updateAdminOrderDetailsApi(
    {
      params: { id: orderId },
      body: {
        status: "Completed",
        payment_method: "ABA_KHQR",
        pickup_location: "Murakami Central",
        table_number: null,
        expected_status: "Preparing",
        expected_payment_status: "PAID",
      },
      user: staff,
      pool: db,
      ip: "127.0.0.1",
    },
    normalDetailsRes
  );
  assert.equal(normalDetailsRes.statusCode, 200);
  assert.equal(normalDetailsRes.body.success, true);
  assert.equal(db.getState().orders.find((o) => o.id === orderId).status, "Completed");

  // Counter order created with released_to_kitchen_at = NOW() also transitions to Preparing without false 409
  const counterCreated = await createOrderFromCart({
    pool: db,
    user: { id: 99, email: "staff@example.test", role: "cashier", assigned_location_id: 1 },
    body: { table_number: "7", payment_method: "Cash" },
    env: DUMMY_ENV,
    abaClient,
  });
  assert.equal(counterCreated.statusCode, 201);
  const counterOrderId = counterCreated.payload.orderId;
  const counterPreparingRes = createMockRes();
  await updateAdminOrderStatusApi(
    {
      params: { id: counterOrderId },
      body: { status: "Preparing", expected_status: "Pending", expected_payment_status: "UNPAID" },
      user: staff,
      pool: db,
      ip: "127.0.0.1",
    },
    counterPreparingRes
  );
  assert.equal(counterPreparingRes.statusCode, 200);
  assert.equal(counterPreparingRes.body.success, true);
  assert.equal(db.getState().orders.find((o) => o.id === counterOrderId).status, "Preparing");

  // Normal handle-request approve_cancel succeeds (HTTP 200) when order is genuinely in Cancel Requested
  await db.query("UPDATE orders SET status = $1 WHERE id = $2", ["Cancel Requested", orderId]);
  const validHandleReqRes = createMockRes();
  await handleAdminOrderRequestApi(
    {
      params: { id: orderId },
      body: { action: "approve_cancel" },
      user: staff,
      pool: db,
      ip: "127.0.0.1",
    },
    validHandleReqRes
  );
  assert.equal(validHandleReqRes.statusCode, 200);
  assert.equal(validHandleReqRes.body.success, true);
  assert.equal(db.getState().orders.find((o) => o.id === orderId).status, "Cancelled");

  // Open customer payment page that learns of cancellation during polling stops polling and strips payment controls
  const paymentTpl = fs.readFileSync(path.resolve("views/website/payment.ejs"), "utf8");
  const openHtml = ejs.render(paymentTpl, {
    orderId: 555,
    amount: "10.00",
    isOnline: true,
    order: { id: 555, status: "Awaiting Payment", payment_status: "PENDING", released_to_kitchen_at: null },
    payment: {
      tranId: "SS555OPEN",
      qrImage: "data:image/png;base64,QR",
      abapayDeeplink: "abamobilebank://pay?id=555",
    },
  });
  const openScriptMatch = openHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(openScriptMatch);

  let qrRemoved = false;
  let btnRemoved = false;
  let clearedTimerId = null;
  let fetchCount = 0;
  const elements = {
    "payment-page": {
      dataset: {
        orderId: "555",
        isOnline: "true",
        isPaid: "false",
        isClosed: "false",
        needsReconciliation: "false",
      },
    },
    "payment-status-badge": { textContent: "PENDING" },
    "order-status-badge": { textContent: "Awaiting Payment" },
    "verify-status-text": { textContent: "" },
    "verify-status-icon": { className: "" },
    "payment-heading": { textContent: "Complete Payment" },
    "payment-amount-label": { textContent: "Total Due (USD)" },
    "qr-section": {
      classList: { add() {} },
      remove() {
        qrRemoved = true;
      },
    },
    "check-status-btn": {
      disabled: false,
      classList: { add() {} },
      remove() {
        btnRemoved = true;
      },
    },
  };

  const sandbox = {
    window: {},
    encodeURIComponent,
    document: { getElementById: (id) => elements[id] || null },
    fetch: async () => {
      fetchCount++;
      return {
        ok: true,
        json: async () => ({
          success: true,
          paid: false,
          outcome: "PENDING",
          paymentStatus: "PENDING",
          orderStatus: "Cancelled",
        }),
      };
    },
    setInterval: () => 42,
    clearInterval: (id) => {
      clearedTimerId = id;
    },
  };

  vm.runInNewContext(openScriptMatch[1], sandbox);
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(fetchCount, 1);
  assert.equal(clearedTimerId, 42, "Poll timer must be cleared when page learns of cancellation");
  assert.equal(qrRemoved, true, "QR section must be removed when page learns of cancellation");
  assert.equal(btnRemoved, true, "Check status button must be removed when page learns of cancellation");
  assert.equal(elements["payment-heading"].textContent, "Order Cancelled");
  assert.equal(elements["payment-amount-label"].textContent, "Order Total (USD)");
  assert.ok(elements["verify-status-text"].textContent.includes("Do not pay"));
  assert.ok(elements["verify-status-icon"].className.includes("fa-ban"));

  // Manual retry after cancellation must not poll again
  await sandbox.window.checkPaymentStatus(true);
  assert.equal(fetchCount, 1);
});
