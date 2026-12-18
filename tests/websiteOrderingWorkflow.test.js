import test from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import vm from "vm";
import ejs from "ejs";

import {
  parseHoursRange,
  validateRequestedTimeForBranch,
} from "../services/branchSchedule.js";
import {
  createTelegramLinkToken,
  handleTelegramUpdate,
} from "../services/telegramService.js";
import {
  retryPendingTelegramNotifications,
} from "../services/telegramNotifications.js";
import {
  createOrderFromCart,
  verifyOnlineOrderPayment,
  confirmPaidOrderByCashier,
  fetchStaffOrdersAndReconciliation,
} from "../services/paymentWorkflow.js";
import {
  confirmAdminOrderApi,
  updateAdminOrderStatusApi,
  retryTelegramNotificationsApi,
} from "../controllers/orderController.js";
import { getOrderPaymentStatus } from "../controllers/paymentController.js";

const TEST_ENV = {
  BASE_URL: "https://murakami.example.test",
  STORE_TIMEZONE: "Asia/Phnom_Penh",
  DEMO_MODE: "false",
  TELEGRAM_BOT_TOKEN: "123456789:TEST_BOT_TOKEN_NOT_REAL",
  TELEGRAM_BOT_USERNAME: "MurakamiSushiBot",
  TELEGRAM_MINI_APP_URL: "https://murakami.example.test/tg",
  ABA_MERCHANT_ID: "dummy_merchant_001",
  ABA_API_KEY: "dummy_super_secret_key_not_real",
};

function createMockRes() {
  return {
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
  };
}

function createWorkflowFixtureDb() {
  let state = {
    nextOrderId: 300,
    nextOrderItemId: 1,
    nextTxId: 1,
    nextNotifId: 1,
    users: [
      {
        id: 10,
        email: "customer@example.test",
        role: "user",
        phone: null,
        telegram_user_id: null,
        telegram_chat_id: null,
        telegram_username: null,
        telegram_display_name: null,
        telegram_link_token: null,
        telegram_link_expires_at: null,
      },
    ],
    products: [
      { id: 1, name: "Salmon Nigiri", price: 10.0 },
      { id: 2, name: "Dragon Roll", price: 15.0 },
    ],
    locations: [
      {
        id: 1,
        name: "Murakami Central",
        address: "123 Sakura Blvd, Central",
        status: "Open",
        hours_mon_fri: "10:00 - 22:00",
        hours_sat_sun: "11:00 - 23:00",
      },
      {
        id: 2,
        name: "Murakami Riverside",
        address: "88 Sisowath Quay, Riverside",
        status: "Open",
        hours_mon_fri: "11:00 - 22:00",
        hours_sat_sun: "12:00 - 00:00",
      },
    ],
    cart: [
      { id: 1, user_id: 10, product_id: 1, quantity: 2 }, // $20.00
    ],
    orders: [],
    order_items: [],
    payment_transactions: [],
    telegram_notifications: [],
  };

  function createClient() {
    let txSnapshot = null;
    let working = state;

    async function query(sql, params = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      const upper = normalized.toUpperCase();

      if (upper === "BEGIN") {
        txSnapshot = structuredClone(state);
        working = txSnapshot;
        return { rows: [], rowCount: 0 };
      }
      if (upper === "COMMIT") {
        if (txSnapshot) {
          state = txSnapshot;
          txSnapshot = null;
          working = state;
        }
        return { rows: [], rowCount: 0 };
      }
      if (upper === "ROLLBACK") {
        txSnapshot = null;
        working = state;
        return { rows: [], rowCount: 0 };
      }
      if (upper.startsWith("SELECT PG_ADVISORY_XACT_LOCK")) {
        return { rows: [{ pg_advisory_xact_lock: "" }], rowCount: 1 };
      }

      // Users & Telegram linking
      if (upper.startsWith("UPDATE USERS SET TELEGRAM_LINK_TOKEN = $1")) {
        const [token, expiresAt, userId] = params;
        const u = working.users.find((x) => String(x.id) === String(userId));
        if (!u) return { rows: [], rowCount: 0 };
        u.telegram_link_token = token;
        u.telegram_link_expires_at = expiresAt;
        return { rows: [u], rowCount: 1 };
      }
      if (upper.startsWith("UPDATE USERS SET TELEGRAM_USER_ID = $1")) {
        const [tgUserId, tgChatId, tgUsername, displayName, linkToken] = params;
        const u = working.users.find(
          (x) => x.telegram_link_token === linkToken && (!x.telegram_link_expires_at || new Date(x.telegram_link_expires_at) > new Date())
        );
        if (!u) return { rows: [], rowCount: 0 };
        u.telegram_user_id = tgUserId;
        u.telegram_chat_id = tgChatId;
        u.telegram_username = tgUsername;
        u.telegram_display_name = displayName;
        u.telegram_link_token = null;
        u.telegram_link_expires_at = null;
        return { rows: [u], rowCount: 1 };
      }
      if (upper.startsWith("UPDATE USERS SET PHONE = $1 WHERE ID = $2")) {
        const u = working.users.find((x) => String(x.id) === String(params[1]));
        if (u) u.phone = params[0];
        return { rows: u ? [u] : [], rowCount: u ? 1 : 0 };
      }
      if (upper.startsWith("SELECT TELEGRAM_CHAT_ID, TELEGRAM_USER_ID FROM USERS WHERE ID = $1")) {
        const rows = working.users.filter((x) => String(x.id) === String(params[0]));
        return { rows, rowCount: rows.length };
      }

      // Locations
      if (upper.startsWith("SELECT ID, NAME, ADDRESS, STATUS, HOURS_MON_FRI, HOURS_SAT_SUN FROM LOCATIONS WHERE NAME = $1")) {
        const rows = working.locations.filter((l) => l.name === params[0]);
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("SELECT NAME FROM LOCATIONS WHERE ID = $1")) {
        const rows = working.locations.filter((l) => String(l.id) === String(params[0]));
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("SELECT * FROM LOCATIONS")) {
        return { rows: [...working.locations], rowCount: working.locations.length };
      }

      // Cart
      if (upper.includes("FROM CART C JOIN PRODUCTS P ON C.PRODUCT_ID = P.ID WHERE C.USER_ID = $1")) {
        const rows = working.cart
          .filter((c) => String(c.user_id) === String(params[0]))
          .map((c) => {
            const p = working.products.find((prod) => prod.id === c.product_id);
            return { product_id: c.product_id, quantity: c.quantity, name: p.name, price: p.price };
          });
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("DELETE FROM CART WHERE USER_ID = $1")) {
        working.cart = working.cart.filter((c) => String(c.user_id) !== String(params[0]));
        return { rows: [], rowCount: 1 };
      }

      // Existing idempotent order lookup
      if (upper.includes("FROM ORDERS O JOIN PAYMENT_TRANSACTIONS PT ON PT.ORDER_ID = O.ID")) {
        const [userId, fingerprint] = params;
        const rows = working.orders
          .filter((o) => String(o.user_id) === String(userId) && o.checkout_fingerprint === fingerprint)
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

      // Insert website ordering workflow order
      if (upper.startsWith("INSERT INTO ORDERS") && upper.includes("REQUIRES_CASHIER_CONFIRMATION")) {
        const [
          userId,
          totalPrice,
          paymentMethod,
          pickupLocation,
          fingerprint,
          fulfillmentType,
          deliveryLocation,
          customerPhone,
          requestedTimeIso,
          requestedTimeLocal,
        ] = params;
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
          fulfillment_type: fulfillmentType,
          delivery_location: deliveryLocation,
          customer_phone: customerPhone,
          requested_time: requestedTimeIso,
          requested_time_local: requestedTimeLocal,
          requires_cashier_confirmation: true,
          confirmed_at: null,
          confirmed_by: null,
          created_at: new Date(),
        };
        working.orders.push(order);
        return { rows: [order], rowCount: 1 };
      }

      if (upper.startsWith("INSERT INTO ORDER_ITEMS")) {
        const [orderId, productId, quantity, price] = params;
        const item = { id: working.nextOrderItemId++, order_id: orderId, product_id: productId, quantity, price };
        working.order_items.push(item);
        return { rows: [item], rowCount: 1 };
      }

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

      if (upper.startsWith("SELECT * FROM ORDERS WHERE ID = $1")) {
        const rows = working.orders.filter((o) => String(o.id) === String(params[0]));
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("SELECT * FROM PAYMENT_TRANSACTIONS WHERE ID = $1")) {
        const rows = working.payment_transactions.filter((t) => String(t.id) === String(params[0]));
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("SELECT * FROM PAYMENT_TRANSACTIONS WHERE ORDER_ID = $1")) {
        const rows = working.payment_transactions
          .filter((t) => String(t.order_id) === String(params[0]))
          .sort((a, b) => b.id - a.id);
        return { rows: rows.slice(0, 1), rowCount: Math.min(1, rows.length) };
      }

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

      // Paid -> Awaiting Confirmation (cashier confirmation gate)
      if (upper.startsWith("UPDATE ORDERS SET PAYMENT_STATUS = 'PAID'") && upper.includes("'AWAITING CONFIRMATION'")) {
        const order = working.orders.find(
          (o) =>
            String(o.id) === String(params[0]) &&
            o.payment_status !== "PAID" &&
            o.status !== "Cancelled" &&
            o.status !== "Refunded"
        );
        if (!order) return { rows: [], rowCount: 0 };
        order.payment_status = "PAID";
        order.paid_at = order.paid_at || new Date();
        if (order.status === "Awaiting Payment") {
          order.status = "Awaiting Confirmation";
        }
        return { rows: [order], rowCount: 1 };
      }

      // Cashier confirm -> Preparing + released_to_kitchen_at
      if (upper.startsWith("UPDATE ORDERS SET STATUS = 'PREPARING', CONFIRMED_AT =")) {
        const [orderId, confirmedBy] = params;
        const order = working.orders.find(
          (o) =>
            String(o.id) === String(orderId) &&
            o.payment_status === "PAID" &&
            o.status === "Awaiting Confirmation"
        );
        if (!order) return { rows: [], rowCount: 0 };
        order.status = "Preparing";
        order.confirmed_at = new Date();
        order.confirmed_by = confirmedBy;
        order.released_to_kitchen_at = new Date();
        return { rows: [order], rowCount: 1 };
      }

      // Guarded atomic staff status update (fulfillment transitions)
      if (upper.startsWith("UPDATE ORDERS SET STATUS = $1 WHERE ID = $2 AND STATUS = $3")) {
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

      // Staff cashier queue query (branch-scoped + Awaiting Confirmation included)
      if (upper.includes("FROM ORDERS O LEFT JOIN USERS U") && upper.includes("AWAITING CONFIRMATION")) {
        let rows = working.orders.filter(
          (o) =>
            !(
              o.order_channel === "online" &&
              (o.payment_status !== "PAID" || (!o.released_to_kitchen_at && o.status !== "Awaiting Confirmation"))
            )
        );
        if (upper.includes("O.PICKUP_LOCATION = $1")) {
          rows = rows.filter((o) => o.pickup_location === params[0]);
        }
        return { rows, rowCount: rows.length };
      }

      if (upper.includes("O.STATUS IN ('CANCELLED', 'REFUNDED')")) {
        return { rows: [], rowCount: 0 };
      }

      // Telegram notification outbox
      if (upper.startsWith("INSERT INTO TELEGRAM_NOTIFICATIONS")) {
        const [orderId, userId, chatId, notificationType, payloadText] = params;
        const dup = working.telegram_notifications.find(
          (n) => n.order_id === orderId && n.notification_type === notificationType
        );
        if (dup) return { rows: [], rowCount: 0 };
        const row = {
          id: working.nextNotifId++,
          order_id: orderId,
          user_id: userId,
          telegram_chat_id: chatId,
          notification_type: notificationType,
          payload_text: payloadText,
          status: "PENDING",
          attempts: 0,
          last_error: null,
          next_retry_at: null,
          sent_at: null,
        };
        working.telegram_notifications.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (upper.startsWith("SELECT * FROM TELEGRAM_NOTIFICATIONS WHERE ORDER_ID = $1 AND NOTIFICATION_TYPE = $2")) {
        const rows = working.telegram_notifications.filter(
          (n) => n.order_id === params[0] && n.notification_type === params[1]
        );
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("SELECT * FROM TELEGRAM_NOTIFICATIONS WHERE STATUS IN ('PENDING', 'FAILED')")) {
        const rows = working.telegram_notifications.filter(
          (n) => (n.status === "PENDING" || n.status === "FAILED") && n.telegram_chat_id !== null
        );
        return { rows: rows.slice(0, params[0] || 25), rowCount: rows.length };
      }
      if (upper.startsWith("UPDATE TELEGRAM_NOTIFICATIONS SET STATUS = 'SENT'")) {
        const n = working.telegram_notifications.find((x) => x.id === params[0]);
        if (n) {
          n.status = "SENT";
          n.attempts += 1;
          n.last_error = null;
          n.sent_at = new Date();
        }
        return { rows: n ? [n] : [], rowCount: n ? 1 : 0 };
      }
      if (upper.startsWith("UPDATE TELEGRAM_NOTIFICATIONS SET STATUS = 'FAILED'") || upper.startsWith("UPDATE TELEGRAM_NOTIFICATIONS SET STATUS = 'PENDING'")) {
        const [errMsg, id] = params;
        const n = working.telegram_notifications.find((x) => x.id === id);
        if (n) {
          n.status = upper.includes("'FAILED'") ? "FAILED" : "PENDING";
          n.attempts += 1;
          n.last_error = errMsg;
          n.next_retry_at = new Date(Date.now() + 60000);
        }
        return { rows: n ? [n] : [], rowCount: n ? 1 : 0 };
      }

      if (upper.startsWith("INSERT INTO AUDIT_LOGS")) {
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unhandled workflow fixture SQL: ${normalized}`);
    }

    return { query, release() {} };
  }

  return {
    isMock: false,
    getState: () => state,
    seedCart(items) {
      state.cart = items;
    },
    async connect() {
      return createClient();
    },
    async query(sql, params) {
      const c = createClient();
      return c.query(sql, params);
    },
  };
}

function createStubAba(expectedAmount = 20.0) {
  return {
    async generateAbaKhqr({ tranId, amount, currency }) {
      return {
        tranId,
        merchantId: TEST_ENV.ABA_MERCHANT_ID,
        amount,
        currency,
        qrImage: "data:image/png;base64,WEB_KHQR_PNG",
        qrString: "000201010212WEBKHQR",
        abapayDeeplink: `abamobilebank://ababank.com?tran_id=${tranId}`,
        appStore: "https://apps.apple.com/aba",
        playStore: "https://play.google.com/aba",
        providerStatusCode: "00",
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      };
    },
    async checkAbaTransaction({ tranId }) {
      return {
        status: { code: "00", message: "Success.", tran_id: tranId },
        data: {
          original_amount: expectedAmount,
          payment_amount: expectedAmount,
          payment_currency: "USD",
          payment_status: "APPROVED",
          payment_status_code: 0,
          apv: "APV_WEB_901",
        },
      };
    },
  };
}

// ============================================================================
// 1. Branch local opening-hours validation & cart preservation
// ============================================================================
test("Website ordering: validates branch local opening hours (including midnight close) and preserves cart on invalid time or missing delivery address", async () => {
  assert.deepEqual(parseHoursRange("12:00 - 00:00"), {
    closed: false,
    openMinutes: 720,
    closeMinutes: 1440,
    label: "12:00 - 00:00",
  });

  const db = createWorkflowFixtureDb();
  const abaClient = createStubAba(20.0);
  const customer = { id: 10, email: "customer@example.test", role: "user" };
  // Fixed reference "now": Friday 2026-12-18 11:00 Asia/Phnom_Penh (04:00 UTC)
  const fixedNow = new Date("2026-12-18T04:00:00Z");

  // Outside branch hours (22:30 > 22:00 close on Friday at Murakami Central) -> 400 + cart preserved
  const lateTimeRes = await createOrderFromCart({
    pool: db,
    user: customer,
    now: fixedNow,
    env: TEST_ENV,
    abaClient,
    body: {
      pickup_location: "Murakami Central",
      fulfillment_type: "pickup",
      customer_phone: "+855 12 345 678",
      requested_time: "2026-12-18T22:30",
      requires_cashier_confirmation: true,
    },
  });
  assert.equal(lateTimeRes.statusCode, 400);
  assert.equal(lateTimeRes.payload.code, "OUTSIDE_BRANCH_HOURS");
  assert.equal(db.getState().cart.length, 1, "Cart must be preserved when requested time is outside branch hours");
  assert.equal(db.getState().orders.length, 0);

  // Delivery without delivery_location -> 400 + cart preserved
  const noAddrRes = await createOrderFromCart({
    pool: db,
    user: customer,
    now: fixedNow,
    env: TEST_ENV,
    abaClient,
    body: {
      pickup_location: "Murakami Central",
      fulfillment_type: "delivery",
      delivery_location: "",
      customer_phone: "+855 12 345 678",
      requested_time: "2026-12-18T18:30",
      requires_cashier_confirmation: true,
    },
  });
  assert.equal(noAddrRes.statusCode, 400);
  assert.equal(noAddrRes.payload.code, "DELIVERY_LOCATION_REQUIRED");
  assert.equal(db.getState().cart.length, 1);

  // Valid weekend late night (Saturday 23:30 at Murakami Riverside 12:00 - 00:00) -> valid
  const weekendCheck = validateRequestedTimeForBranch({
    location: db.getState().locations[1],
    requestedTime: "2026-12-19T23:30",
    now: fixedNow,
    timeZone: "Asia/Phnom_Penh",
  });
  assert.equal(weekendCheck.valid, true);
});

// ============================================================================
// 2. Evidence #1: End-to-end DELIVERY order
// ============================================================================
test("Website ordering (Delivery E2E): Connect Telegram -> checkout -> ABA verify -> branch cashier queue (Paid/Awaiting Confirmation) + receipt -> cashier confirm (Preparing) + store confirmation -> Out for delivery -> Delivered", async () => {
  const db = createWorkflowFixtureDb();
  const abaClient = createStubAba(20.0);
  const customer = { id: 10, email: "customer@example.test", role: "user" };
  const centralCashier = { id: 50, email: "cashier.central@murakami.test", role: "cashier", assigned_location_id: 1 };
  const riversideCashier = { id: 51, email: "cashier.river@murakami.test", role: "cashier", assigned_location_id: 2 };
  const fixedNow = new Date("2026-12-18T04:00:00Z"); // Fri 11:00 Phnom Penh

  const sentTelegramMessages = [];
  const fetchImpl = async (_url, opts) => {
    sentTelegramMessages.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: sentTelegramMessages.length } }) };
  };

  // Step 1: Customer connects Telegram from website
  const linkInfo = await createTelegramLinkToken({ pool: db, userId: customer.id, env: TEST_ENV });
  assert.equal(linkInfo.ok, true);
  assert.ok(linkInfo.deepLinkUrl.startsWith("https://t.me/MurakamiSushiBot?start=link_"));

  const linkWebhook = await handleTelegramUpdate({
    update: {
      message: {
        chat: { id: 888001, type: "private" },
        from: { id: 888001, first_name: "Dara", username: "dara_kh" },
        text: `/start link_${linkInfo.token}`,
      },
    },
    pool: db,
    env: TEST_ENV,
    fetchImpl,
  });
  assert.equal(linkWebhook.handled, true);
  assert.equal(linkWebhook.linked, true);
  assert.equal(sentTelegramMessages.length, 1); // Link confirmation

  // Step 2: Create Delivery order within Murakami Central's opening hours
  const created = await createOrderFromCart({
    pool: db,
    user: customer,
    now: fixedNow,
    env: TEST_ENV,
    abaClient,
    body: {
      pickup_location: "Murakami Central",
      fulfillment_type: "delivery",
      delivery_location: "No. 18, Street 240, Daun Penh, Phnom Penh",
      customer_phone: "+855 12 345 678",
      requested_time: "2026-12-18T18:30",
      requires_cashier_confirmation: true,
      idempotency_key: "delivery-idem-001",
    },
  });
  assert.equal(created.statusCode, 201);
  const orderId = created.payload.orderId;
  assert.equal(created.payload.fulfillmentType, "delivery");
  assert.equal(created.payload.orderStatus, "Awaiting Payment");

  // Step 3: Server-verified ABA KHQR payment (plus repeated callback idempotency!)
  const verified1 = await verifyOnlineOrderPayment({
    pool: db,
    orderId,
    actor: customer,
    env: TEST_ENV,
    abaClient,
    fetchImpl,
  });
  assert.equal(verified1.statusCode, 200);
  assert.equal(verified1.payload.paid, true);
  assert.equal(verified1.payload.awaitingConfirmation, true);
  assert.equal(verified1.payload.newlyReleased, false);
  assert.equal(verified1.payload.paymentStatus, "PAID");
  assert.equal(verified1.payload.orderStatus, "Awaiting Confirmation");
  assert.equal(verified1.payload.releasedToKitchenAt, null);
  assert.equal(verified1.payload.receiptNotification.sent, true);

  // Repeated payment callback is safe (no duplicate receipt!)
  const verified2 = await verifyOnlineOrderPayment({
    pool: db,
    orderId,
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ENV,
    abaClient,
    fetchImpl,
  });
  assert.equal(verified2.payload.alreadySettled, true);
  assert.equal(sentTelegramMessages.length, 2); // 1 link + 1 receipt ONLY
  assert.ok(sentTelegramMessages[1].text.includes("Payment Receipt"));
  assert.ok(sentTelegramMessages[1].text.includes("Delivery to No. 18, Street 240"));

  // Step 4: Branch cashier queue shows order ONLY for Murakami Central, not Murakami Riverside
  const centralQueue = await fetchStaffOrdersAndReconciliation(db, {}, centralCashier);
  assert.equal(centralQueue.orders.length, 1);
  assert.equal(centralQueue.orders[0].status, "Awaiting Confirmation");
  const riversideQueue = await fetchStaffOrdersAndReconciliation(db, {}, riversideCashier);
  assert.equal(riversideQueue.orders.length, 0);

  // Wrong-branch cashier cannot confirm
  const wrongConfirm = await confirmPaidOrderByCashier({
    pool: db,
    orderId,
    actor: riversideCashier,
    env: TEST_ENV,
    fetchImpl,
  });
  assert.equal(wrongConfirm.ok, false);
  assert.equal(wrongConfirm.statusCode, 403);
  assert.equal(wrongConfirm.code, "WRONG_BRANCH");

  // Step 5: Authorized branch cashier confirms (and second click is idempotent!)
  const confirmRes1 = createMockRes();
  await confirmAdminOrderApi(
    { params: { id: orderId }, user: centralCashier, pool: db, env: TEST_ENV, ip: "127.0.0.1", fetchImpl },
    confirmRes1
  );
  assert.equal(confirmRes1.statusCode, 200);
  assert.equal(confirmRes1.body.newlyConfirmed, true);
  assert.equal(confirmRes1.body.order.status, "Preparing");
  assert.ok(confirmRes1.body.order.released_to_kitchen_at);
  assert.equal(sentTelegramMessages.length, 3); // +1 separate Store Confirmation
  assert.ok(sentTelegramMessages[2].text.includes("Store Confirmation"));
  assert.ok(sentTelegramMessages[2].text.includes("Preparing"));

  const confirmRes2 = createMockRes();
  await confirmAdminOrderApi(
    { params: { id: orderId }, user: centralCashier, pool: db, env: TEST_ENV, ip: "127.0.0.1", fetchImpl },
    confirmRes2
  );
  assert.equal(confirmRes2.statusCode, 200);
  assert.equal(confirmRes2.body.alreadyConfirmed, true);
  assert.equal(sentTelegramMessages.length, 3, "Repeated cashier click must not send duplicate store confirmation");

  // Step 6: Delivery lifecycle Preparing -> Out for delivery -> Delivered (rejects pickup-only status)
  const badPickupStatus = createMockRes();
  await updateAdminOrderStatusApi(
    {
      params: { id: orderId },
      body: { status: "Ready for pickup", expected_status: "Preparing", expected_payment_status: "PAID" },
      user: centralCashier,
      pool: db,
      ip: "127.0.0.1",
    },
    badPickupStatus
  );
  assert.equal(badPickupStatus.statusCode, 400);

  const outRes = createMockRes();
  await updateAdminOrderStatusApi(
    {
      params: { id: orderId },
      body: { status: "Out for delivery", expected_status: "Preparing", expected_payment_status: "PAID" },
      user: centralCashier,
      pool: db,
      ip: "127.0.0.1",
    },
    outRes
  );
  assert.equal(outRes.statusCode, 200);
  assert.equal(db.getState().orders[0].status, "Out for delivery");

  const deliveredRes = createMockRes();
  await updateAdminOrderStatusApi(
    {
      params: { id: orderId },
      body: { status: "Delivered", expected_status: "Out for delivery", expected_payment_status: "PAID" },
      user: centralCashier,
      pool: db,
      ip: "127.0.0.1",
    },
    deliveredRes
  );
  assert.equal(deliveredRes.statusCode, 200);
  assert.equal(db.getState().orders[0].status, "Delivered");
});

// ============================================================================
// 3. Evidence #2: End-to-end SELF-PICKUP order + Telegram outage & retry
// ============================================================================
test("Website ordering (Self-pickup E2E + Telegram retry): preserves paid order during Telegram outage, retries receipt when Telegram recovers, confirms to Preparing -> Ready for pickup -> Collected, and keeps website status visible", async () => {
  const db = createWorkflowFixtureDb();
  const abaClient = createStubAba(20.0);
  const customer = { id: 10, email: "customer@example.test", role: "user" };
  const riversideCashier = { id: 51, email: "cashier.river@murakami.test", role: "cashier", assigned_location_id: 2 };
  const fixedNow = new Date("2026-12-18T04:00:00Z");

  // Pre-link customer's Telegram chat
  db.getState().users[0].telegram_user_id = 777002;
  db.getState().users[0].telegram_chat_id = 777002;

  let telegramDown = true;
  const deliveredMessages = [];
  const fetchImpl = async (_url, opts) => {
    if (telegramDown) {
      throw new Error("Telegram API 503 Service Unavailable");
    }
    deliveredMessages.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: deliveredMessages.length } }) };
  };

  // Create Self-pickup order at Murakami Riverside (Saturday 23:00 within 12:00 - 00:00)
  const created = await createOrderFromCart({
    pool: db,
    user: customer,
    now: fixedNow,
    env: TEST_ENV,
    abaClient,
    body: {
      pickup_location: "Murakami Riverside",
      fulfillment_type: "pickup",
      customer_phone: "+855 98 765 432",
      requested_time: "2026-12-19T23:00",
      requires_cashier_confirmation: true,
    },
  });
  assert.equal(created.statusCode, 201);
  const orderId = created.payload.orderId;
  assert.equal(created.payload.fulfillmentType, "pickup");
  assert.equal(created.payload.deliveryLocation, null);

  // Payment verified while Telegram is DOWN -> paid order is preserved & notification queued for retry!
  const verified = await verifyOnlineOrderPayment({
    pool: db,
    orderId,
    actor: customer,
    env: TEST_ENV,
    abaClient,
    fetchImpl,
  });
  assert.equal(verified.statusCode, 200);
  assert.equal(verified.payload.paid, true);
  assert.equal(verified.payload.orderStatus, "Awaiting Confirmation");
  assert.equal(verified.payload.receiptNotification.sent, false);
  assert.equal(verified.payload.receiptNotification.retryable, true);
  assert.equal(db.getState().telegram_notifications[0].status, "FAILED");

  // Website status endpoint still shows accurate Paid / Awaiting Confirmation status
  const webStatusRes = createMockRes();
  await getOrderPaymentStatus({ params: { id: orderId }, user: customer, pool: db }, webStatusRes);
  assert.equal(webStatusRes.statusCode, 200);
  assert.equal(webStatusRes.body.paid, true);
  assert.equal(webStatusRes.body.awaitingConfirmation, true);
  assert.equal(webStatusRes.body.orderStatus, "Awaiting Confirmation");
  assert.equal(webStatusRes.body.fulfillmentType, "pickup");
  assert.equal(webStatusRes.body.pickupLocation, "Murakami Riverside");

  // Telegram recovers -> retry delivers the receipt!
  telegramDown = false;
  const retryRes = createMockRes();
  await retryTelegramNotificationsApi({ pool: db, env: TEST_ENV, fetchImpl }, retryRes);
  assert.equal(retryRes.statusCode, 200);
  assert.equal(retryRes.body.sent, 1);
  assert.equal(db.getState().telegram_notifications[0].status, "SENT");
  assert.equal(deliveredMessages.length, 1);
  assert.ok(deliveredMessages[0].text.includes("Self-pickup at Murakami Riverside"));

  // Authorized Murakami Riverside cashier confirms -> Preparing + separate store confirmation
  const confirmRes = createMockRes();
  await confirmAdminOrderApi(
    { params: { id: orderId }, user: riversideCashier, pool: db, env: TEST_ENV, ip: "127.0.0.1", fetchImpl },
    confirmRes
  );
  assert.equal(confirmRes.statusCode, 200);
  assert.equal(confirmRes.body.order.status, "Preparing");
  assert.equal(deliveredMessages.length, 2);
  assert.ok(deliveredMessages[1].text.includes("Store Confirmation"));

  // Pickup lifecycle Preparing -> Ready for pickup -> Collected (rejects delivery-only status)
  const badDeliveryStatus = createMockRes();
  await updateAdminOrderStatusApi(
    {
      params: { id: orderId },
      body: { status: "Out for delivery", expected_status: "Preparing", expected_payment_status: "PAID" },
      user: riversideCashier,
      pool: db,
      ip: "127.0.0.1",
    },
    badDeliveryStatus
  );
  assert.equal(badDeliveryStatus.statusCode, 400);

  const readyRes = createMockRes();
  await updateAdminOrderStatusApi(
    {
      params: { id: orderId },
      body: { status: "Ready for pickup", expected_status: "Preparing", expected_payment_status: "PAID" },
      user: riversideCashier,
      pool: db,
      ip: "127.0.0.1",
    },
    readyRes
  );
  assert.equal(readyRes.statusCode, 200);

  const collectedRes = createMockRes();
  await updateAdminOrderStatusApi(
    {
      params: { id: orderId },
      body: { status: "Collected", expected_status: "Ready for pickup", expected_payment_status: "PAID" },
      user: riversideCashier,
      pool: db,
      ip: "127.0.0.1",
    },
    collectedRes
  );
  assert.equal(collectedRes.statusCode, 200);
  assert.equal(db.getState().orders[0].status, "Collected");

  // Retry when nothing pending is a clean no-op
  const retryIdle = await retryPendingTelegramNotifications({ pool: db, env: TEST_ENV, fetchImpl });
  assert.equal(retryIdle.attempted, 0);
});

// ============================================================================
// 4. Checkout & payment views render cleanly with zero EJS tokens in <script>
// ============================================================================
test("Website ordering: checkout.ejs and payment.ejs render cleanly with zero EJS tokens in inline <script>", () => {
  const checkoutTpl = fs.readFileSync(path.resolve("views/website/checkout.ejs"), "utf8");
  const checkoutHtml = ejs.render(checkoutTpl, {
    cart: [{ name: "Salmon Nigiri", price: 10, quantity: 2 }],
    locations: [
      { name: "Murakami Central", address: "123 Sakura Blvd", hours_mon_fri: "10:00 - 22:00", hours_sat_sun: "11:00 - 23:00" },
    ],
    customerProfile: { phone: "+855 12 345 678", telegramConnected: true, telegramUsername: "dara_kh" },
    storeTimezone: "Asia/Phnom_Penh",
  });
  assert.ok(checkoutHtml.includes("Connect Telegram") || checkoutHtml.includes("Reconnect Telegram"));
  assert.ok(checkoutHtml.includes("Delivery"));
  assert.ok(checkoutHtml.includes("Self-Pickup"));
  assert.ok(checkoutHtml.includes('id="requested-time"'));
  const checkoutScript = checkoutTpl.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.equal(/<%|%>/.test(checkoutScript), false);
  new vm.Script(checkoutScript, { filename: "checkout.ejs.js" });

  const paymentTpl = fs.readFileSync(path.resolve("views/website/payment.ejs"), "utf8");
  const awaitingHtml = ejs.render(paymentTpl, {
    orderId: 300,
    amount: "20.00",
    isOnline: true,
    awaitingConfirmation: true,
    needsReconciliation: false,
    order: { id: 300, payment_status: "PAID", status: "Awaiting Confirmation", released_to_kitchen_at: null },
    payment: { tranId: "SS300TEST" },
  });
  assert.ok(awaitingHtml.includes("awaiting store confirmation"));
  const paymentScript = paymentTpl.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.equal(/<%|%>/.test(paymentScript), false);
  new vm.Script(paymentScript, { filename: "payment.ejs.js" });
});
