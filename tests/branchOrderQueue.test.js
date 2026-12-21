import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ejs from "ejs";
import {
  confirmPaidOrderByCashier,
  createOrderFromCart,
  enrichOrderForCashierQueue,
  fetchBranchChefTickets,
  fetchStaffOrdersAndReconciliation,
  updateStaffOrderStatusAtomically,
  verifyOnlineOrderPayment,
} from "../services/paymentWorkflow.js";
import {
  getChefTicketForOrder,
  getCustomerReceiptForOrder,
  settleDineInCashOrder,
} from "../services/dineInWorkflow.js";

const REPO_ROOT = process.cwd();

const TEST_ENV = {
  ABA_MERCHANT_ID: "ec_test_ops",
  ABA_API_KEY: "test_secret_ops_key",
  ABA_BASE_URL: "https://checkout-sandbox.payway.com.kh",
  TELEGRAM_BOT_TOKEN: "123456:TEST_OPS_BOT",
  BASE_URL: "https://sushi-store.example.com",
  STORE_TIMEZONE: "Asia/Phnom_Penh",
  DEMO_MODE: "false",
};

function createOpsMockPool() {
  const state = {
    locations: [
      {
        id: 1,
        name: "Murakami Central",
        address: "123 Sakura Blvd",
        status: "Open",
        hours_mon_fri: "10:00 - 22:00",
        hours_sat_sun: "10:00 - 23:00",
      },
      {
        id: 2,
        name: "Murakami Riverside",
        address: "88 Sisowath Quay",
        status: "Open",
        hours_mon_fri: "10:00 - 22:00",
        hours_sat_sun: "10:00 - 23:00",
      },
    ],
    users: [
      { id: 10, email: "guest@example.com", role: "user", telegram_chat_id: 99887766 },
      { id: 50, email: "cashier.central@opulent.com", role: "cashier", assigned_location_id: 1 },
      { id: 51, email: "cashier.riverside@opulent.com", role: "cashier", assigned_location_id: 2 },
      { id: 52, email: "staff.central@opulent.com", role: "staff", assigned_location_id: 1 },
    ],
    products: [
      { id: 1, name: "Salmon Nigiri (2 pcs)", price: 5.5, discount_type: "none", discount_value: 0 },
      { id: 3, name: "Dragon Special Roll", price: 14.5, discount_type: "none", discount_value: 0 },
    ],
    cart: [],
    orders: [],
    orderItems: [],
    paymentTransactions: [],
    chefTickets: [],
    customerReceipts: [],
    telegramNotifications: [],
    nextOrderId: 900,
    nextTxId: 1,
    nextTicketId: 1,
    nextReceiptId: 1,
    nextNotifId: 1,
  };

  async function query(rawSql, params = []) {
    const sql = rawSql.replace(/\s+/g, " ").trim();

    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
      return { rows: [] };
    }
    if (sql.startsWith("INSERT INTO audit_logs")) {
      return { rows: [] };
    }
    if (sql.startsWith("SELECT * FROM locations")) {
      return { rows: [...state.locations] };
    }
    if (sql.startsWith("SELECT name FROM locations WHERE id = $1")) {
      const loc = state.locations.find((l) => String(l.id) === String(params[0]));
      return { rows: loc ? [{ name: loc.name }] : [] };
    }
    if (sql.includes("FROM locations WHERE name = $1")) {
      const loc = state.locations.find((l) => l.name === params[0]);
      return { rows: loc ? [loc] : [] };
    }
    if (sql.includes("FROM cart c JOIN products p")) {
      const rows = state.cart
        .filter((c) => Number(c.user_id) === Number(params[0]))
        .map((c) => {
          const p = state.products.find((pr) => pr.id === c.product_id);
          return {
            product_id: p.id,
            name: p.name,
            quantity: c.quantity,
            price: p.price,
            discount_type: p.discount_type,
            discount_value: p.discount_value,
          };
        });
      return { rows };
    }
    if (sql.startsWith("DELETE FROM cart WHERE user_id = $1")) {
      state.cart = state.cart.filter((c) => Number(c.user_id) !== Number(params[0]));
      return { rows: [] };
    }
    if (sql.startsWith("SELECT * FROM users WHERE id = $1")) {
      const u = state.users.find((x) => Number(x.id) === Number(params[0]));
      return { rows: u ? [u] : [] };
    }
    if (sql.startsWith("SELECT telegram_chat_id, telegram_user_id FROM users WHERE id = $1")) {
      const u = state.users.find((x) => Number(x.id) === Number(params[0]));
      return { rows: u ? [u] : [] };
    }
    if (sql.startsWith("UPDATE users SET phone =")) {
      return { rows: [] };
    }
    if (sql.includes("checkout_fingerprint = $2") && sql.includes("order_channel = 'online'")) {
      const found = state.orders.find(
        (o) =>
          Number(o.user_id) === Number(params[0]) &&
          o.order_channel === "online" &&
          o.payment_status === "PENDING" &&
          o.checkout_fingerprint === params[1]
      );
      return { rows: found ? [found] : [] };
    }
    if (sql.includes("FROM orders WHERE user_id = $1 AND order_channel = 'counter' AND checkout_fingerprint = $2")) {
      const found = state.orders.find(
        (o) =>
          Number(o.user_id) === Number(params[0]) &&
          o.order_channel === "counter" &&
          o.checkout_fingerprint === params[1]
      );
      return { rows: found ? [found] : [] };
    }
    if (sql.startsWith("INSERT INTO orders")) {
      const isOnline = sql.includes("'online'");
      const id = state.nextOrderId++;
      const now = new Date();
      let order;
      if (isOnline) {
        order = {
          id,
          user_id: params[0],
          total_price: Number(params[1]),
          payment_method: params[2] || "ABA_KHQR",
          pickup_location: params[3],
          status: "Pending",
          order_channel: "online",
          payment_status: "PENDING",
          currency: params[4] || "USD",
          checkout_fingerprint: params[5] || null,
          fulfillment_type: params[6] || "pickup",
          delivery_location: params[7] || null,
          customer_phone: params[8] || null,
          requested_time: params[9] || null,
          requested_time_local: params[10] || null,
          requires_cashier_confirmation: Boolean(params[11] ?? true),
          preparation_notes: params[12] || null,
          paid_at: null,
          confirmed_at: null,
          confirmed_by: null,
          released_to_kitchen_at: null,
          created_at: now,
        };
      } else {
        order = {
          id,
          user_id: params[0],
          total_price: Number(params[1]),
          payment_method: params[2] || "Unpaid",
          pickup_location: params[3],
          status: params[4] || "Preparing",
          table_number: params[5] || null,
          order_channel: "counter",
          payment_status: params[6] || "UNPAID",
          currency: params[7] || "USD",
          fulfillment_type: "dine_in",
          preparation_notes: params[8] || null,
          checkout_fingerprint: params[9] || null,
          paid_at: null,
          confirmed_at: null,
          confirmed_by: null,
          released_to_kitchen_at: now,
          created_at: now,
        };
      }
      state.orders.push(order);
      return { rows: [order] };
    }
    if (sql.startsWith("INSERT INTO order_items")) {
      state.orderItems.push({
        id: state.orderItems.length + 1,
        order_id: params[0],
        product_id: params[1],
        quantity: Number(params[2]),
        price: Number(params[3]),
      });
      return { rows: [] };
    }
    if (sql.includes("FROM order_items oi LEFT JOIN products p ON oi.product_id = p.id WHERE oi.order_id = $1")) {
      const rows = state.orderItems
        .filter((oi) => Number(oi.order_id) === Number(params[0]))
        .map((oi) => {
          const p = state.products.find((pr) => pr.id === oi.product_id);
          return {
            product_id: oi.product_id,
            quantity: oi.quantity,
            price: oi.price,
            name: p ? p.name : `Item #${oi.product_id}`,
          };
        });
      return { rows };
    }
    if (sql.startsWith("INSERT INTO payment_transactions")) {
      const tx = {
        id: state.nextTxId++,
        order_id: params[0],
        tran_id: params[1],
        merchant_id: params[2],
        amount: Number(params[3]),
        currency: "USD",
        status: "PENDING",
        provider_status_code: params[4],
        qr_string: params[5],
        qr_image: params[6],
        abapay_deeplink: params[7],
        app_store: params[8],
        play_store: params[9],
        expires_at: params[10],
        apv: null,
        verified_at: null,
      };
      state.paymentTransactions.push(tx);
      return { rows: [tx] };
    }
    if (sql.startsWith("SELECT * FROM payment_transactions WHERE id = $1")) {
      const tx = state.paymentTransactions.find((t) => Number(t.id) === Number(params[0]));
      return { rows: tx ? [tx] : [] };
    }
    if (sql.startsWith("SELECT * FROM payment_transactions WHERE order_id = $1")) {
      let matches = state.paymentTransactions.filter((t) => Number(t.order_id) === Number(params[0]));
      if (sql.includes("status = 'APPROVED'")) matches = matches.filter((t) => t.status === "APPROVED");
      if (sql.includes("status = 'PENDING'")) matches = matches.filter((t) => t.status === "PENDING");
      matches.sort((a, b) => b.id - a.id);
      return { rows: matches.slice(0, 1) };
    }
    if (sql.startsWith("UPDATE payment_transactions SET status = 'APPROVED'")) {
      const tx = state.paymentTransactions.find((t) => Number(t.id) === Number(params[params.length - 1]) || Number(t.id) === Number(params[0]));
      if (tx) {
        tx.status = "APPROVED";
        tx.provider_status_code = params[0];
        tx.provider_payment_status = params[1];
        tx.apv = params[2];
        tx.verified_at = new Date();
      }
      return { rows: tx ? [tx] : [] };
    }
    if (sql.startsWith("UPDATE payment_transactions SET")) {
      const tx = state.paymentTransactions.find((t) => Number(t.id) === Number(params[params.length - 1]));
      return { rows: tx ? [tx] : [] };
    }
    if (sql.startsWith("SELECT * FROM orders WHERE id = $1")) {
      const o = state.orders.find((x) => Number(x.id) === Number(params[0]));
      return { rows: o ? [o] : [] };
    }
    if (sql.includes("UPDATE orders SET payment_status = 'PAID'") && sql.includes("status = CASE WHEN")) {
      const o = state.orders.find((x) => Number(x.id) === Number(params[0]));
      if (!o) return { rows: [] };
      const isCancelled = o.status === "Cancelled" || o.status === "Refunded";
      o.payment_status = "PAID";
      o.paid_at = o.paid_at || new Date();
      if (!isCancelled) {
        if (o.requires_cashier_confirmation) {
          o.status = "Awaiting Confirmation";
        } else {
          o.status = "Preparing";
          o.released_to_kitchen_at = o.released_to_kitchen_at || new Date();
        }
      }
      return { rows: [o] };
    }
    if (sql.includes("UPDATE orders SET status = 'Preparing'") && sql.includes("confirmed_at = COALESCE")) {
      const o = state.orders.find(
        (x) =>
          Number(x.id) === Number(params[0]) &&
          x.payment_status === "PAID" &&
          x.status === "Awaiting Confirmation"
      );
      if (!o) return { rows: [] };
      o.status = "Preparing";
      o.confirmed_at = o.confirmed_at || new Date();
      o.confirmed_by = params[1];
      o.released_to_kitchen_at = o.released_to_kitchen_at || new Date();
      return { rows: [o] };
    }
    if (sql.includes("UPDATE orders SET payment_method = 'Cash', payment_status = 'PAID'")) {
      const o = state.orders.find((x) => Number(x.id) === Number(params[0]) && x.payment_status !== "PAID");
      if (!o) return { rows: [] };
      o.payment_method = "Cash";
      o.payment_status = "PAID";
      o.paid_at = o.paid_at || new Date();
      return { rows: [o] };
    }
    if (sql.startsWith("UPDATE orders SET status = $1 WHERE id = $2")) {
      const o = state.orders.find(
        (x) => Number(x.id) === Number(params[1]) && x.status === params[2]
      );
      if (!o) return { rows: [] };
      o.status = params[0];
      return { rows: [o] };
    }
    if (sql.startsWith("INSERT INTO chef_tickets")) {
      const exists = state.chefTickets.find((t) => Number(t.order_id) === Number(params[0]));
      if (exists) return { rows: [] };
      const row = {
        id: state.nextTicketId++,
        order_id: params[0],
        ticket_number: params[1],
        branch: params[2],
        table_number: params[3],
        items_json: params[4],
        preparation_notes: params[5],
        issued_at: new Date(),
      };
      state.chefTickets.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith("SELECT * FROM chef_tickets WHERE order_id = $1")) {
      const row = state.chefTickets.find((t) => Number(t.order_id) === Number(params[0]));
      return { rows: row ? [row] : [] };
    }
    if (sql.startsWith("SELECT order_id, ticket_number, issued_at FROM chef_tickets WHERE order_id = ANY($1::int[])")) {
      const ids = params[0].map(Number);
      return { rows: state.chefTickets.filter((t) => ids.includes(Number(t.order_id))) };
    }
    if (sql.includes("FROM chef_tickets ct INNER JOIN orders o ON o.id = ct.order_id")) {
      const branch = params[0] || null;
      const rows = state.chefTickets
        .map((ct) => {
          const o = state.orders.find((ord) => Number(ord.id) === Number(ct.order_id));
          if (!o || o.status === "Cancelled" || o.status === "Refunded") return null;
          if (branch && (ct.branch || o.pickup_location) !== branch) return null;
          return {
            ...ct,
            order_status: o.status,
            order_channel: o.order_channel,
            fulfillment_type: o.fulfillment_type,
          };
        })
        .filter(Boolean);
      return { rows };
    }
    if (sql.startsWith("INSERT INTO customer_receipts")) {
      const exists = state.customerReceipts.find((r) => Number(r.order_id) === Number(params[0]));
      if (exists) return { rows: [] };
      const row = {
        id: state.nextReceiptId++,
        order_id: params[0],
        receipt_number: params[1],
        branch: params[2],
        table_number: params[3],
        fulfillment_type: params[4],
        items_json: params[5],
        total_amount: Number(params[6]),
        currency: params[7],
        payment_method: params[8],
        tran_id: params[9],
        apv: params[10],
        settled_by: params[11],
        paid_at: params[12] || new Date(),
        issued_at: new Date(),
      };
      state.customerReceipts.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith("SELECT * FROM customer_receipts WHERE order_id = $1")) {
      const row = state.customerReceipts.find((r) => Number(r.order_id) === Number(params[0]));
      return { rows: row ? [row] : [] };
    }
    if (sql.startsWith("INSERT INTO telegram_notifications")) {
      const exists = state.telegramNotifications.find(
        (n) => Number(n.order_id) === Number(params[0]) && n.notification_type === params[3]
      );
      if (exists) return { rows: [exists] };
      const row = {
        id: state.nextNotifId++,
        order_id: params[0],
        user_id: params[1],
        telegram_chat_id: params[2],
        notification_type: params[3],
        payload_text: params[4],
        status: "PENDING",
        attempts: 0,
      };
      state.telegramNotifications.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith("SELECT * FROM telegram_notifications WHERE order_id = $1")) {
      const row = state.telegramNotifications.find(
        (n) => Number(n.order_id) === Number(params[0]) && n.notification_type === params[1]
      );
      return { rows: row ? [row] : [] };
    }
    if (sql.startsWith("UPDATE telegram_notifications SET status = 'SENT'")) {
      const n = state.telegramNotifications.find((x) => Number(x.id) === Number(params[0]));
      if (n) {
        n.status = "SENT";
        n.attempts += 1;
        n.sent_at = new Date();
      }
      return { rows: [] };
    }
    if (sql.startsWith("UPDATE telegram_notifications SET status = 'FAILED'")) {
      const n = state.telegramNotifications.find((x) => Number(x.id) === Number(params[0]));
      if (n) {
        n.status = "FAILED";
        n.attempts += 1;
        n.last_error = params[1];
      }
      return { rows: [] };
    }
    if (sql.includes("FROM orders o LEFT JOIN users u ON o.user_id = u.id LEFT JOIN locations l") && sql.includes("LEFT JOIN LATERAL")) {
      // Reconciliation query
      const branch = params[0] || null;
      const rows = state.orders
        .filter((o) => {
          const isRecon =
            o.order_channel === "online" &&
            o.payment_status === "PAID" &&
            !o.released_to_kitchen_at &&
            (o.status === "Cancelled" || o.status === "Refunded");
          if (!isRecon) return false;
          if (branch && o.pickup_location !== branch) return false;
          return true;
        })
        .map((o) => {
          const tx = state.paymentTransactions.find((t) => t.order_id === o.id && t.status === "APPROVED");
          return {
            ...o,
            email: "guest@example.com",
            payment_tran_id: tx ? tx.tran_id : null,
            payment_apv: tx ? tx.apv : null,
          };
        });
      return { rows };
    }
    if (sql.includes("FROM orders o LEFT JOIN users u ON o.user_id = u.id LEFT JOIN locations l")) {
      // Staff queue query
      const branch = params.length > 0 ? params[params.length - 1] : null;
      const filtered = state.orders.filter((o) => {
        const visible =
          o.order_channel !== "online" ||
          (o.payment_status === "PAID" &&
            (Boolean(o.released_to_kitchen_at) || o.status === "Awaiting Confirmation"));
        if (!visible) return false;
        if (branch && o.pickup_location !== branch) return false;
        return true;
      });
      const rank = (o) => {
        if (o.status === "Awaiting Confirmation") return 0;
        if (o.order_channel !== "online" && o.payment_status !== "PAID" && o.status !== "Cancelled" && o.status !== "Refunded") return 1;
        if (String(o.status).includes("Requested")) return 2;
        if (["Preparing", "Ready for pickup", "Out for delivery", "Processing", "Pending"].includes(o.status)) return 3;
        return 4;
      };
      filtered.sort((a, b) => rank(a) - rank(b) || new Date(a.created_at) - new Date(b.created_at));
      return { rows: filtered.map((o) => ({ ...o, email: "guest@example.com" })) };
    }

    throw new Error(`Unhandled mock SQL: ${sql}`);
  }

  return {
    state,
    query,
    async connect() {
      return {
        query,
        release() {},
      };
    },
  };
}

test("SUSHI-OPS-001: Paid online pickup -> Awaiting confirmation -> cashier acceptance creates ONE chef ticket + store confirmation -> Ready for pickup -> Collected", async () => {
  const pool = createOpsMockPool();
  const telegramSent = [];
  const mockFetch = async (url, opts) => {
    telegramSent.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  pool.state.cart.push({ user_id: 10, product_id: 3, quantity: 2 });

  const created = await createOrderFromCart({
    now: new Date("2026-12-18T08:00:00Z"),
    pool,
    user: { id: 10, role: "user", email: "guest@example.com" },
    body: {
      payment_method: "ABA_KHQR",
      pickup_location: "Murakami Central",
      fulfillment_type: "pickup",
      customer_phone: "+855 12 345 678",
      requested_time: "2026-12-18T18:30",
      preparation_notes: "Extra ginger",
      require_cashier_confirmation: true,
    },
    env: TEST_ENV,
    abaClient: {
      generateAbaKhqr: async ({ tranId }) => ({
        ok: true,
        tranId,
        qrString: "000201KHQR",
        qrImage: "data:image/png;base64,AAA",
        abapayDeeplink: "abamobilebank://pay",
      }),
    },
  });
  assert.equal(created.statusCode, 201, JSON.stringify(created.payload));
  const orderId = created.payload.orderId;

  // Before payment verification: no chef ticket, not in branch queue
  assert.equal(pool.state.chefTickets.length, 0);

  // Verify ABA KHQR payment
  const verified = await verifyOnlineOrderPayment({
    pool,
    orderId,
    env: TEST_ENV,
    fetchImpl: mockFetch,
    abaClient: {
      checkAbaTransaction: async ({ tranId }) => ({
        ok: true,
        status: { code: "00", tran_id: tranId },
        data: {
          tran_id: tranId,
          payment_status: "APPROVED",
          payment_status_code: 0,
          original_amount: 29.0,
          original_currency: "USD",
          total_amount: 29.0,
          payment_currency: "USD",
          apv: "APV_OPS_01",
        },
        raw: {
          status: { code: "00", tran_id: tranId },
          data: {
            tran_id: tranId,
            payment_status: "APPROVED",
            payment_status_code: 0,
            original_amount: 29.0,
            original_currency: "USD",
            total_amount: 29.0,
            payment_currency: "USD",
            apv: "APV_OPS_01",
          },
        },
      }),
    },
  });
  assert.equal(verified.statusCode, 200);
  assert.equal(verified.payload.orderStatus, "Awaiting Confirmation");
  assert.equal(pool.state.chefTickets.length, 0, "Online order must not create a chef ticket before cashier acceptance");
  assert.equal(telegramSent.length, 1, "First Telegram receipt acknowledges payment");

  // Repeated & simultaneous cashier acceptance must produce strictly ONE chef ticket and ONE store confirmation
  const cashierCentral = pool.state.users.find((u) => u.id === 50);
  const [accept1, accept2] = await Promise.all([
    confirmPaidOrderByCashier({ pool, orderId, actor: cashierCentral, env: TEST_ENV, fetchImpl: mockFetch }),
    confirmPaidOrderByCashier({ pool, orderId, actor: cashierCentral, env: TEST_ENV, fetchImpl: mockFetch }),
  ]);
  const accept3 = await confirmPaidOrderByCashier({ pool, orderId, actor: cashierCentral, env: TEST_ENV, fetchImpl: mockFetch });

  assert.equal(accept1.ok, true);
  assert.equal(accept2.ok, true);
  assert.equal(accept3.ok, true);
  assert.equal(pool.state.chefTickets.length, 1, "Simultaneous & repeated acceptance must produce strictly one chef ticket");
  assert.equal(accept1.chefTicket.ticketNumber, `CHEF-${orderId}`);
  assert.equal(accept2.chefTicket.ticketNumber, `CHEF-${orderId}`);
  assert.equal(accept3.chefTicket.ticketNumber, `CHEF-${orderId}`);
  assert.equal(accept1.chefTicket.items[0].name, "Dragon Special Roll");
  assert.equal(accept1.chefTicket.items[0].quantity, 2);
  assert.equal(accept1.chefTicket.branch, "Murakami Central");
  assert.equal(accept1.chefTicket.tableNumber, "Pickup");
  assert.equal("price" in accept1.chefTicket.items[0], false, "Chef ticket must omit prices");
  assert.equal(telegramSent.length, 2, "Only one additional Telegram store-confirmation message sent");

  // Pickup fulfillment stages: Preparing -> Ready for pickup -> Collected
  const readyRes = await updateStaffOrderStatusAtomically({
    pool,
    orderId,
    actor: cashierCentral,
    nextStatus: "Ready for pickup",
    expectedStatus: "Preparing",
    expectedPaymentStatus: "PAID",
  });
  assert.equal(readyRes.ok, true);
  assert.equal(readyRes.order.status, "Ready for pickup");

  const collectedRes = await updateStaffOrderStatusAtomically({
    pool,
    orderId,
    actor: cashierCentral,
    nextStatus: "Collected",
    expectedStatus: "Ready for pickup",
    expectedPaymentStatus: "PAID",
  });
  assert.equal(collectedRes.ok, true);
  assert.equal(collectedRes.order.status, "Collected");
});

test("SUSHI-OPS-001: Unpaid dine-in table creates chef ticket immediately, stays unpaid for cashier, and Telegram failure never undoes accepted online order", async () => {
  const pool = createOpsMockPool();
  const staffCentral = pool.state.users.find((u) => u.id === 52);
  const cashierCentral = pool.state.users.find((u) => u.id === 50);

  pool.state.cart.push({ user_id: 52, product_id: 1, quantity: 3 });

  const dineIn = await createOrderFromCart({
    pool,
    user: staffCentral,
    body: {
      table_number: "12",
      pickup_location: "Murakami Central",
      preparation_notes: "No wasabi",
      payment_method: "Unpaid",
    },
    env: TEST_ENV,
  });
  assert.equal(dineIn.statusCode, 201, JSON.stringify(dineIn.payload));
  const dineInOrderId = dineIn.payload.orderId;
  assert.equal(dineIn.payload.paymentStatus, "UNPAID");
  assert.equal(dineIn.payload.chefTicket.ticketNumber, `CHEF-${dineInOrderId}`);
  assert.equal(dineIn.payload.chefTicket.tableNumber, "12");
  assert.equal(dineIn.payload.chefTicket.preparationNotes, "No wasabi");

  // Cash requires explicit confirmation
  const noConfirm = await settleDineInCashOrder({
    pool,
    orderId: dineInOrderId,
    actor: cashierCentral,
    confirmCashReceived: false,
  });
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.statusCode, 400);

  // Explicit cash confirmation settles once and issues one receipt
  const cashOk = await settleDineInCashOrder({
    pool,
    orderId: dineInOrderId,
    actor: cashierCentral,
    confirmCashReceived: true,
  });
  assert.equal(cashOk.ok, true);
  assert.equal(cashOk.payload.paymentStatus, "PAID");
  assert.equal(cashOk.payload.receipt.receiptNumber, `RCPT-${dineInOrderId}`);

  // Telegram outage during online cashier acceptance must NOT undo accepted order or chef ticket
  pool.state.cart.push({ user_id: 10, product_id: 1, quantity: 2 });
  const onlineOrder = await createOrderFromCart({
    now: new Date("2026-12-18T08:00:00Z"),
    pool,
    user: { id: 10, role: "user", email: "guest@example.com" },
    body: {
      payment_method: "ABA_KHQR",
      pickup_location: "Murakami Central",
      fulfillment_type: "pickup",
      customer_phone: "+855 12 345 678",
      requested_time: "2026-12-18T19:00",
      require_cashier_confirmation: true,
    },
    env: TEST_ENV,
    abaClient: {
      generateAbaKhqr: async ({ tranId }) => ({
        ok: true,
        tranId,
        qrString: "000201KHQR",
        qrImage: "data:image/png;base64,AAA",
      }),
    },
  });
  const onlineOrderId = onlineOrder.payload.orderId;
  const failingTelegramFetch = async () => {
    throw new Error("Telegram 503 outage");
  };
  await verifyOnlineOrderPayment({
    pool,
    orderId: onlineOrderId,
    env: TEST_ENV,
    fetchImpl: failingTelegramFetch,
    abaClient: {
      checkAbaTransaction: async ({ tranId }) => ({
        ok: true,
        status: { code: "00", tran_id: tranId },
        data: {
          tran_id: tranId,
          payment_status: "APPROVED",
          payment_status_code: 0,
          original_amount: 11.0,
          original_currency: "USD",
          total_amount: 11.0,
          payment_currency: "USD",
          apv: "APV_TG_DOWN",
        },
        raw: {
          status: { code: "00", tran_id: tranId },
          data: {
            tran_id: tranId,
            payment_status: "APPROVED",
            payment_status_code: 0,
            original_amount: 11.0,
            original_currency: "USD",
            total_amount: 11.0,
            payment_currency: "USD",
            apv: "APV_TG_DOWN",
          },
        },
      }),
    },
  });

  const acceptedDuringOutage = await confirmPaidOrderByCashier({
    pool,
    orderId: onlineOrderId,
    actor: cashierCentral,
    env: TEST_ENV,
    fetchImpl: failingTelegramFetch,
  });
  assert.equal(acceptedDuringOutage.ok, true);
  assert.equal(acceptedDuringOutage.order.status, "Preparing");
  assert.equal(acceptedDuringOutage.chefTicket.ticketNumber, `CHEF-${onlineOrderId}`);
  assert.equal(acceptedDuringOutage.confirmationNotification.sent, false);
});

test("SUSHI-OPS-001: Server enforces branch access on reads and actions for a cashier from a different branch, and cancelled+paid orders create no chef ticket", async () => {
  const pool = createOpsMockPool();
  const cashierCentral = pool.state.users.find((u) => u.id === 50);
  const cashierRiverside = pool.state.users.find((u) => u.id === 51);
  const staffCentral = pool.state.users.find((u) => u.id === 52);

  // Create a Central dine-in order (with chef ticket) and a Central online order awaiting confirmation
  pool.state.cart.push({ user_id: 52, product_id: 1, quantity: 1 });
  const centralDineIn = await createOrderFromCart({
    pool,
    user: staffCentral,
    body: { table_number: "4", pickup_location: "Murakami Central", payment_method: "Unpaid" },
    env: TEST_ENV,
  });
  const centralDineInId = centralDineIn.payload.orderId;

  // Also add a cancelled+paid Central online order (payment review, NO chef ticket)
  pool.state.orders.push({
    id: 950,
    user_id: 10,
    total_price: 14.5,
    payment_method: "ABA_KHQR",
    pickup_location: "Murakami Central",
    status: "Cancelled",
    order_channel: "online",
    payment_status: "PAID",
    fulfillment_type: "pickup",
    paid_at: new Date(),
    released_to_kitchen_at: null,
    created_at: new Date(),
  });
  pool.state.paymentTransactions.push({
    id: 99,
    order_id: 950,
    tran_id: "SS950LATE",
    apv: "APV950",
    status: "APPROVED",
    amount: 14.5,
    currency: "USD",
  });

  // Cashier from Riverside cannot see Central's queue, reconciliation, or chef tickets
  const riversideQueue = await fetchStaffOrdersAndReconciliation(pool, {}, cashierRiverside);
  assert.equal(riversideQueue.orders.length, 0);
  assert.equal(riversideQueue.reconciliationOrders.length, 0);

  const riversideKitchen = await fetchBranchChefTickets(pool, {}, cashierRiverside);
  assert.equal(riversideKitchen.tickets.length, 0);

  // Cashier from Central sees Central's dine-in order, reconciliation order, and chef ticket (but NO chef ticket for cancelled order #950)
  const centralQueue = await fetchStaffOrdersAndReconciliation(pool, {}, cashierCentral);
  assert.equal(centralQueue.orders.length, 1);
  assert.equal(centralQueue.reconciliationOrders.length, 1);
  assert.equal(centralQueue.reconciliationOrders[0].id, 950);

  const centralKitchen = await fetchBranchChefTickets(pool, {}, cashierCentral);
  assert.equal(centralKitchen.tickets.length, 1);
  assert.equal(centralKitchen.tickets[0].orderId, centralDineInId);
  assert.equal(centralKitchen.tickets.some((t) => t.orderId === 950), false);

  // Riverside cashier is blocked (403 WRONG_BRANCH) on ALL actions targeting Central's order
  const wrongConfirm = await confirmPaidOrderByCashier({
    pool,
    orderId: centralDineInId,
    actor: cashierRiverside,
    env: TEST_ENV,
  });
  assert.equal(wrongConfirm.ok, false);
  assert.equal(wrongConfirm.statusCode, 403);
  assert.equal(wrongConfirm.code, "WRONG_BRANCH");

  const wrongStatus = await updateStaffOrderStatusAtomically({
    pool,
    orderId: centralDineInId,
    actor: cashierRiverside,
    nextStatus: "Completed",
  });
  assert.equal(wrongStatus.ok, false);
  assert.equal(wrongStatus.statusCode, 403);
  assert.equal(wrongStatus.code, "WRONG_BRANCH");

  const wrongCash = await settleDineInCashOrder({
    pool,
    orderId: centralDineInId,
    actor: cashierRiverside,
    confirmCashReceived: true,
  });
  assert.equal(wrongCash.ok, false);
  assert.equal(wrongCash.statusCode, 403);
  assert.equal(wrongCash.code, "WRONG_BRANCH");

  const wrongTicket = await getChefTicketForOrder({
    pool,
    orderId: centralDineInId,
    actor: cashierRiverside,
  });
  assert.equal(wrongTicket.ok, false);
  assert.equal(wrongTicket.statusCode, 403);
  assert.equal(wrongTicket.code, "WRONG_BRANCH");

  // Settle as Central cashier, then verify Riverside cashier cannot read Central's receipt
  await settleDineInCashOrder({
    pool,
    orderId: centralDineInId,
    actor: cashierCentral,
    confirmCashReceived: true,
  });
  const wrongReceipt = await getCustomerReceiptForOrder({
    pool,
    orderId: centralDineInId,
    actor: cashierRiverside,
  });
  assert.equal(wrongReceipt.ok, false);
  assert.equal(wrongReceipt.statusCode, 403);
  assert.equal(wrongReceipt.code, "WRONG_BRANCH");
});

test("SUSHI-OPS-001: Cashier queue and Chef ticket views render required fields and omit prices/payment from Chef view", () => {
  const now = new Date("2026-12-18T12:20:00Z");
  const orders = [
    enrichOrderForCashierQueue(
      {
        id: 901,
        pickup_location: "Murakami Central",
        order_channel: "online",
        fulfillment_type: "pickup",
        payment_status: "PAID",
        payment_method: "ABA_KHQR",
        status: "Awaiting Confirmation",
        total_price: 29.0,
        email: "guest@example.com",
        paid_at: new Date("2026-12-18T12:14:00Z"),
        created_at: new Date("2026-12-18T12:12:00Z"),
      },
      now
    ),
    enrichOrderForCashierQueue(
      {
        id: 902,
        pickup_location: "Murakami Central",
        order_channel: "counter",
        fulfillment_type: "dine_in",
        table_number: "12",
        payment_status: "UNPAID",
        payment_method: "Unpaid",
        status: "Preparing",
        total_price: 16.5,
        chef_ticket_number: "CHEF-902",
        created_at: new Date("2026-12-18T12:05:00Z"),
      },
      now
    ),
  ];

  const ordersTpl = fs.readFileSync(path.join(REPO_ROOT, "views/admin/orders/orders.ejs"), "utf8");
  const ordersHtml = ejs.render(ordersTpl, {
    user: { role: "cashier", email: "cashier.central@opulent.com" },
    orders,
    reconciliationOrders: [],
    locations: [{ id: 1, name: "Murakami Central" }],
    query: {},
    branchScopeName: "Murakami Central",
  });

  assert.match(ordersHtml, /Branch Order Queue/);
  assert.match(ordersHtml, /#901/);
  assert.match(ordersHtml, /6m/);
  assert.match(ordersHtml, /Awaiting cashier confirmation/);
  assert.match(ordersHtml, /Accept & Send to Kitchen/);
  assert.match(ordersHtml, /#902/);
  assert.match(ordersHtml, /Table 12/);
  assert.match(ordersHtml, /15m/);
  assert.match(ordersHtml, /Unpaid/);
  assert.match(ordersHtml, /Checkout/);

  const chefTpl = fs.readFileSync(path.join(REPO_ROOT, "views/admin/orders/chef_queue.ejs"), "utf8");
  const chefHtml = ejs.render(chefTpl, {
    user: { role: "cashier", email: "cashier.central@opulent.com" },
    tickets: [
      {
        ticketNumber: "CHEF-902",
        orderId: 902,
        branch: "Murakami Central",
        tableNumber: "12",
        orderChannel: "counter",
        fulfillmentType: "dine_in",
        orderStatus: "Preparing",
        items: [{ name: "Salmon Nigiri (2 pcs)", quantity: 3 }],
        preparationNotes: "No wasabi",
        issuedAt: new Date("2026-12-18T12:05:00Z"),
        elapsedDisplay: "15m",
      },
    ],
    locations: [{ id: 1, name: "Murakami Central" }],
    query: {},
    branchScopeName: "Murakami Central",
  });

  assert.match(chefHtml, /CHEF-902/);
  assert.match(chefHtml, /Table 12/);
  assert.match(chefHtml, /Salmon Nigiri \(2 pcs\)/);
  assert.match(chefHtml, /x3/);
  assert.match(chefHtml, /No wasabi/);
  assert.doesNotMatch(chefHtml, /\$|USD|PAID|UNPAID|ABA_KHQR/i);
});
