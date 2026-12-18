import test from "node:test";
import assert from "node:assert/strict";

import {
  createOrderFromCart,
  fetchStaffOrdersAndReconciliation,
} from "../services/paymentWorkflow.js";
import {
  getChefTicketForOrder,
  getCustomerReceiptForOrder,
  getDineInCheckoutSummary,
  initiateDineInKhqrPayment,
  settleDineInCashOrder,
  verifyDineInKhqrPayment,
} from "../services/dineInWorkflow.js";
import {
  processStaffCheckout,
  getStaffCheckoutSummaryApi,
  verifyDineInKhqrApi,
  getOrderChefTicketApi,
  getOrderReceiptApi,
} from "../controllers/orderController.js";

const TEST_ENV = {
  DEMO_MODE: "false",
  ABA_MERCHANT_ID: "dummy_merchant_001",
  ABA_API_KEY: "dummy_super_secret_key_not_real",
  BASE_URL: "https://murakami.example.test",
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

function createDineInFixtureDb() {
  let state = {
    nextOrderId: 700,
    nextOrderItemId: 1,
    nextTxId: 1,
    nextTicketId: 1,
    nextReceiptId: 1,
    products: [
      { id: 1, name: "Salmon Nigiri (2 pcs)", price: 5.5 },
      { id: 2, name: "Dragon Special Roll", price: 14.5 },
    ],
    locations: [
      { id: 1, name: "Murakami Central", address: "123 Sakura Blvd", status: "Open" },
      { id: 2, name: "Murakami Riverside", address: "88 Sisowath Quay", status: "Open" },
    ],
    cart: [
      { id: 1, user_id: 90, product_id: 1, quantity: 2 }, // $11.00
      { id: 2, user_id: 90, product_id: 2, quantity: 1 }, // $14.50 -> Total $25.50
    ],
    orders: [],
    order_items: [],
    payment_transactions: [],
    chef_tickets: [],
    customer_receipts: [],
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

      if (upper.startsWith("SELECT NAME FROM LOCATIONS WHERE ID = $1")) {
        const rows = working.locations.filter((l) => String(l.id) === String(params[0]));
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("SELECT * FROM LOCATIONS")) {
        return { rows: [...working.locations], rowCount: working.locations.length };
      }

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

      if (upper.includes("FROM ORDERS WHERE USER_ID = $1 AND ORDER_CHANNEL = 'COUNTER' AND CHECKOUT_FINGERPRINT = $2")) {
        const rows = working.orders.filter(
          (o) => String(o.user_id) === String(params[0]) && o.order_channel === "counter" && o.checkout_fingerprint === params[1]
        );
        return { rows: rows.slice(-1), rowCount: Math.min(1, rows.length) };
      }

      if (upper.startsWith("INSERT INTO ORDERS") && upper.includes("'COUNTER'")) {
        const [userId, totalPrice, paymentMethod, pickupLocation, tableNumber, fingerprint, prepNotes] = params;
        const order = {
          id: working.nextOrderId++,
          user_id: userId,
          total_price: totalPrice,
          payment_method: paymentMethod,
          pickup_location: pickupLocation,
          status: "Pending",
          table_number: tableNumber,
          order_channel: "counter",
          fulfillment_type: "dine_in",
          payment_status: "UNPAID",
          currency: "USD",
          paid_at: null,
          released_to_kitchen_at: new Date(),
          checkout_fingerprint: fingerprint,
          preparation_notes: prepNotes,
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

      if (upper.startsWith("SELECT OI.PRODUCT_ID, OI.QUANTITY, OI.PRICE, P.NAME FROM ORDER_ITEMS OI")) {
        const rows = working.order_items
          .filter((oi) => String(oi.order_id) === String(params[0]))
          .map((oi) => {
            const p = working.products.find((prod) => prod.id === oi.product_id);
            return { ...oi, name: p ? p.name : `Item #${oi.product_id}` };
          });
        return { rows, rowCount: rows.length };
      }

      // Chef tickets
      if (upper.startsWith("INSERT INTO CHEF_TICKETS")) {
        const [orderId, ticketNumber, branch, tableNumber, itemsJson, prepNotes] = params;
        if (working.chef_tickets.some((t) => t.order_id === orderId)) {
          return { rows: [], rowCount: 0 };
        }
        const ticket = {
          id: working.nextTicketId++,
          order_id: orderId,
          ticket_number: ticketNumber,
          branch,
          table_number: tableNumber,
          items_json: itemsJson,
          preparation_notes: prepNotes,
          issued_at: new Date(),
        };
        working.chef_tickets.push(ticket);
        return { rows: [ticket], rowCount: 1 };
      }
      if (upper.startsWith("SELECT * FROM CHEF_TICKETS WHERE ORDER_ID = $1")) {
        const rows = working.chef_tickets.filter((t) => String(t.order_id) === String(params[0]));
        return { rows: rows.slice(0, 1), rowCount: Math.min(1, rows.length) };
      }

      // Customer receipts
      if (upper.startsWith("INSERT INTO CUSTOMER_RECEIPTS")) {
        const [
          orderId,
          receiptNumber,
          branch,
          tableNumber,
          fulfillmentType,
          itemsJson,
          totalAmount,
          currency,
          paymentMethod,
          tranId,
          apv,
          settledBy,
          paidAt,
        ] = params;
        if (working.customer_receipts.some((r) => r.order_id === orderId)) {
          return { rows: [], rowCount: 0 };
        }
        const receipt = {
          id: working.nextReceiptId++,
          order_id: orderId,
          receipt_number: receiptNumber,
          branch,
          table_number: tableNumber,
          fulfillment_type: fulfillmentType,
          items_json: itemsJson,
          total_amount: totalAmount,
          currency,
          payment_method: paymentMethod,
          tran_id: tranId,
          apv,
          settled_by: settledBy,
          paid_at: paidAt || new Date(),
          issued_at: new Date(),
        };
        working.customer_receipts.push(receipt);
        return { rows: [receipt], rowCount: 1 };
      }
      if (upper.startsWith("SELECT * FROM CUSTOMER_RECEIPTS WHERE ORDER_ID = $1")) {
        const rows = working.customer_receipts.filter((r) => String(r.order_id) === String(params[0]));
        return { rows: rows.slice(0, 1), rowCount: Math.min(1, rows.length) };
      }

      // Orders lookup & updates
      if (upper.startsWith("SELECT * FROM ORDERS WHERE ID = $1")) {
        const rows = working.orders.filter((o) => String(o.id) === String(params[0]));
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("UPDATE ORDERS SET PAYMENT_METHOD = 'CASH', PAYMENT_STATUS = 'PAID'")) {
        const order = working.orders.find((o) => String(o.id) === String(params[0]) && o.payment_status !== "PAID");
        if (!order) return { rows: [], rowCount: 0 };
        order.payment_method = "Cash";
        order.payment_status = "PAID";
        order.paid_at = order.paid_at || new Date();
        return { rows: [order], rowCount: 1 };
      }
      if (upper.startsWith("UPDATE ORDERS SET PAYMENT_METHOD = 'ABA_KHQR', PAYMENT_STATUS = 'PENDING'")) {
        const order = working.orders.find((o) => String(o.id) === String(params[0]) && o.payment_status !== "PAID");
        if (!order) return { rows: [], rowCount: 0 };
        order.payment_method = "ABA_KHQR";
        order.payment_status = "PENDING";
        return { rows: [order], rowCount: 1 };
      }
      if (upper.startsWith("UPDATE ORDERS SET PAYMENT_STATUS = 'PAID', PAYMENT_METHOD = 'ABA_KHQR'")) {
        const order = working.orders.find((o) => String(o.id) === String(params[0]) && o.payment_status !== "PAID");
        if (!order) return { rows: [], rowCount: 0 };
        order.payment_status = "PAID";
        order.payment_method = "ABA_KHQR";
        order.paid_at = order.paid_at || new Date();
        return { rows: [order], rowCount: 1 };
      }

      // Payment transactions
      if (upper.startsWith("SELECT * FROM PAYMENT_TRANSACTIONS WHERE ORDER_ID = $1 AND STATUS = 'PENDING'")) {
        const rows = working.payment_transactions.filter(
          (t) => String(t.order_id) === String(params[0]) && t.status === "PENDING"
        );
        return { rows: rows.slice(-1), rowCount: Math.min(1, rows.length) };
      }
      if (upper.startsWith("SELECT * FROM PAYMENT_TRANSACTIONS WHERE ORDER_ID = $1 AND STATUS = 'APPROVED'")) {
        const rows = working.payment_transactions.filter(
          (t) => String(t.order_id) === String(params[0]) && t.status === "APPROVED"
        );
        return { rows: rows.slice(-1), rowCount: Math.min(1, rows.length) };
      }
      if (upper.startsWith("SELECT * FROM PAYMENT_TRANSACTIONS WHERE ORDER_ID = $1")) {
        const rows = working.payment_transactions
          .filter((t) => String(t.order_id) === String(params[0]))
          .sort((a, b) => b.id - a.id);
        return { rows: rows.slice(0, 1), rowCount: Math.min(1, rows.length) };
      }
      if (upper.startsWith("SELECT * FROM PAYMENT_TRANSACTIONS WHERE ID = $1")) {
        const rows = working.payment_transactions.filter((t) => String(t.id) === String(params[0]));
        return { rows, rowCount: rows.length };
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
      if (upper.startsWith("UPDATE PAYMENT_TRANSACTIONS SET STATUS = 'APPROVED'")) {
        const [providerStatusCode, apv, txId] = params;
        const tx = working.payment_transactions.find((t) => t.id === txId);
        if (!tx) return { rows: [], rowCount: 0 };
        tx.status = "APPROVED";
        tx.provider_status_code = providerStatusCode;
        tx.provider_payment_status = "APPROVED";
        tx.apv = apv;
        tx.verified_at = new Date();
        tx.last_checked_at = new Date();
        return { rows: [tx], rowCount: 1 };
      }
      if (upper.startsWith("UPDATE PAYMENT_TRANSACTIONS SET LAST_CHECKED_AT = NOW()")) {
        return { rows: [], rowCount: 1 };
      }

      // Branch-scoped cashier dashboard query
      if (upper.includes("FROM ORDERS O LEFT JOIN USERS U") && upper.includes("AWAITING CONFIRMATION")) {
        let rows = [...working.orders];
        if (upper.includes("O.PICKUP_LOCATION = $1")) {
          rows = rows.filter((o) => o.pickup_location === params[0]);
        }
        return { rows, rowCount: rows.length };
      }
      if (upper.includes("O.STATUS IN ('CANCELLED', 'REFUNDED')")) {
        return { rows: [], rowCount: 0 };
      }
      if (upper.startsWith("INSERT INTO AUDIT_LOGS")) {
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unhandled dine-in fixture SQL: ${normalized}`);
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

function createStubAba({ expectedAmount = 25.5, shouldTimeout = false } = {}) {
  let generateCalls = 0;
  let timeoutFlag = shouldTimeout;
  return {
    getGenerateCalls: () => generateCalls,
    setTimeoutFlag: (v) => {
      timeoutFlag = v;
    },
    async generateAbaKhqr({ tranId, amount, currency }) {
      generateCalls++;
      return {
        tranId,
        merchantId: TEST_ENV.ABA_MERCHANT_ID,
        amount,
        currency,
        qrImage: "data:image/png;base64,DINEIN_KHQR_PNG",
        qrString: "000201010212DINEINKHQR",
        abapayDeeplink: `abamobilebank://ababank.com?tran_id=${tranId}`,
        appStore: "https://apps.apple.com/aba",
        playStore: "https://play.google.com/aba",
        providerStatusCode: "00",
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      };
    },
    async checkAbaTransaction({ tranId }) {
      if (timeoutFlag) {
        const err = new Error("ABA Timeout");
        err.code = "ABA_TIMEOUT";
        throw err;
      }
      return {
        status: { code: "00", message: "Success.", tran_id: tranId },
        data: {
          original_amount: expectedAmount,
          payment_amount: expectedAmount,
          payment_currency: "USD",
          payment_status: "APPROVED",
          payment_status_code: 0,
          apv: "APV_DINEIN_701",
        },
      };
    },
  };
}

// ============================================================================
// 1. Table number required, server pricing, branch queue, single chef ticket (no prices/payment)
// ============================================================================
test("Dine-in Req 1 & 2: requires table number, calculates prices on server, shows unpaid order on correct branch cashier dashboard, and issues strictly one chef ticket without prices or payment data", async () => {
  const db = createDineInFixtureDb();
  const centralStaff = { id: 90, email: "waiter.central@murakami.test", role: "staff", assigned_location_id: 1 };
  const centralCashier = { id: 91, email: "cashier.central@murakami.test", role: "cashier", assigned_location_id: 1 };
  const riversideCashier = { id: 92, email: "cashier.river@murakami.test", role: "cashier", assigned_location_id: 2 };

  // Missing table number -> 400 + cart preserved
  const missingTable = await createOrderFromCart({
    pool: db,
    user: centralStaff,
    body: { table_number: "", preparation_notes: "No wasabi" },
    env: TEST_ENV,
  });
  assert.equal(missingTable.statusCode, 400);
  assert.equal(missingTable.payload.code, "TABLE_NUMBER_REQUIRED");
  assert.equal(db.getState().cart.length, 2);

  // Valid dine-in submission with table number & preparation notes (client price ignored)
  const submitted = await createOrderFromCart({
    pool: db,
    user: centralStaff,
    body: {
      table_number: "12",
      preparation_notes: "No wasabi, extra ginger",
      total_price: 0.01,
      idempotency_key: "dinein-table12-001",
    },
    env: TEST_ENV,
  });
  assert.equal(submitted.statusCode, 201);
  assert.equal(submitted.payload.paymentStatus, "UNPAID");
  assert.equal(submitted.payload.orderStatus, "Pending");
  assert.equal(submitted.payload.branch, "Murakami Central");
  assert.equal(submitted.payload.tableNumber, "12");

  const orderId = submitted.payload.orderId;
  const dbOrder = db.getState().orders[0];
  assert.equal(Number(dbOrder.total_price), 25.5); // Server-calculated: 2*5.50 + 1*14.50
  assert.ok(dbOrder.released_to_kitchen_at, "Dine-in sends chef ticket immediately on submission");

  // Single chef ticket: has branch, table, order number, items, quantities, notes — ZERO prices or payment fields!
  const ticket = submitted.payload.chefTicket;
  assert.equal(ticket.ticketNumber, `CHEF-${orderId}`);
  assert.equal(ticket.branch, "Murakami Central");
  assert.equal(ticket.tableNumber, "12");
  assert.equal(ticket.orderId, orderId);
  assert.equal(ticket.preparationNotes, "No wasabi, extra ginger");
  assert.deepEqual(ticket.items, [
    { name: "Salmon Nigiri (2 pcs)", quantity: 2 },
    { name: "Dragon Special Roll", quantity: 1 },
  ]);
  const ticketJson = JSON.stringify(ticket);
  assert.equal(ticketJson.includes("price"), false, "Chef ticket must omit prices");
  assert.equal(ticketJson.includes("total"), false, "Chef ticket must omit totals");
  assert.equal(ticketJson.includes("payment"), false, "Chef ticket must omit payment data");

  // Repeated submission with same idempotency_key -> reuses order & returns same single chef ticket!
  const repeated = await createOrderFromCart({
    pool: db,
    user: centralStaff,
    body: { table_number: "12", idempotency_key: "dinein-table12-001" },
    env: TEST_ENV,
  });
  assert.equal(repeated.statusCode, 200);
  assert.equal(repeated.payload.reused, true);
  assert.equal(repeated.payload.orderId, orderId);
  assert.equal(db.getState().orders.length, 1);
  assert.equal(db.getState().chef_tickets.length, 1);

  // Dashboard refresh / ticket lookup never creates a second ticket
  const ticketRes = createMockRes();
  await getOrderChefTicketApi({ params: { id: orderId }, pool: db }, ticketRes);
  assert.equal(ticketRes.statusCode, 200);
  assert.equal(ticketRes.body.chefTicket.ticketNumber, `CHEF-${orderId}`);
  assert.equal(db.getState().chef_tickets.length, 1);

  // Unpaid order appears on Murakami Central cashier dashboard, NOT Murakami Riverside
  const centralDash = await fetchStaffOrdersAndReconciliation(db, {}, centralCashier);
  assert.equal(centralDash.orders.length, 1);
  assert.equal(centralDash.orders[0].payment_status, "UNPAID");
  const riversideDash = await fetchStaffOrdersAndReconciliation(db, {}, riversideCashier);
  assert.equal(riversideDash.orders.length, 0);
});

// ============================================================================
// 2. Cash explicit confirmation, single receipt & reprint, kitchen progress preserved
// ============================================================================
test("Dine-in Req 3, 4 & 5 (Cash): requires explicit Confirm cash received, preserves kitchen progress, issues one receipt, and reprints existing receipt", async () => {
  const db = createDineInFixtureDb();
  const centralStaff = { id: 90, email: "waiter@murakami.test", role: "staff", assigned_location_id: 1 };
  const centralCashier = { id: 91, email: "cashier@murakami.test", role: "cashier", assigned_location_id: 1 };

  const created = await createOrderFromCart({
    pool: db,
    user: centralStaff,
    body: { table_number: "7", preparation_notes: "Less rice" },
    env: TEST_ENV,
  });
  const orderId = created.payload.orderId;
  // Kitchen moves order to Preparing while customer is still dining (unpaid)
  db.getState().orders[0].status = "Preparing";

  // Cashier opens checkout summary for Table 7
  const summaryRes = createMockRes();
  await getStaffCheckoutSummaryApi({ params: { id: orderId }, user: centralCashier, pool: db }, summaryRes);
  assert.equal(summaryRes.statusCode, 200);
  assert.equal(summaryRes.body.tableNumber, "7");
  assert.equal(summaryRes.body.totalAmount, "25.50");
  assert.equal(summaryRes.body.orderStatus, "Preparing");
  assert.equal(summaryRes.body.paymentStatus, "UNPAID");

  // Cash WITHOUT explicit confirm_cash_received -> 400
  const unconfirmedRes = createMockRes();
  await processStaffCheckout(
    { params: { id: orderId }, body: { payment_method: "Cash" }, user: centralCashier, pool: db, ip: "127.0.0.1" },
    unconfirmedRes
  );
  assert.equal(unconfirmedRes.statusCode, 400);
  assert.equal(unconfirmedRes.body.code, "CASH_CONFIRMATION_REQUIRED");
  assert.equal(db.getState().orders[0].payment_status, "UNPAID");

  // Cash WITH explicit confirm_cash_received: true -> 200, single receipt, kitchen status stays Preparing!
  const paidRes = createMockRes();
  await processStaffCheckout(
    {
      params: { id: orderId },
      body: { payment_method: "Cash", confirm_cash_received: true },
      user: centralCashier,
      pool: db,
      ip: "127.0.0.1",
    },
    paidRes
  );
  assert.equal(paidRes.statusCode, 200);
  assert.equal(paidRes.body.paymentStatus, "PAID");
  assert.equal(paidRes.body.orderStatus, "Preparing", "Settling payment must not overwrite kitchen progress");
  assert.equal(paidRes.body.receipt.receiptNumber, `RCPT-${orderId}`);
  assert.equal(paidRes.body.receipt.totalAmount, "25.50");
  assert.equal(paidRes.body.receipt.paymentMethod, "Cash");
  assert.equal(paidRes.body.receipt.reprint, false);
  assert.equal(db.getState().customer_receipts.length, 1);

  // Reprint uses the existing receipt without issuing a second one
  const reprintRes = createMockRes();
  await getOrderReceiptApi({ params: { id: orderId }, pool: db }, reprintRes);
  assert.equal(reprintRes.statusCode, 200);
  assert.equal(reprintRes.body.receipt.receiptNumber, `RCPT-${orderId}`);
  assert.equal(reprintRes.body.receipt.reprint, true);
  assert.equal(db.getState().customer_receipts.length, 1);
});

// ============================================================================
// 3. Dine-in KHQR recovery on timeout/refresh + prevents second settlement vs Cash race
// ============================================================================
test("Dine-in Req 3 & 4 (KHQR + Cash race): recovers same pending KHQR after timeout/refresh, settles once with one receipt, and blocks second settlement if KHQR confirms while cashier attempts Cash", async () => {
  const db = createDineInFixtureDb();
  const abaClient = createStubAba({ expectedAmount: 25.5, shouldTimeout: true });
  const centralStaff = { id: 90, email: "waiter@murakami.test", role: "staff", assigned_location_id: 1 };
  const centralCashier = { id: 91, email: "cashier@murakami.test", role: "cashier", assigned_location_id: 1 };

  const created = await createOrderFromCart({
    pool: db,
    user: centralStaff,
    body: { table_number: "14" },
    env: TEST_ENV,
  });
  const orderId = created.payload.orderId;
  db.getState().orders[0].status = "Preparing";

  // Initiate order-specific KHQR
  const khqrInit1 = createMockRes();
  await processStaffCheckout(
    { params: { id: orderId }, body: { payment_method: "ABA_KHQR" }, user: centralCashier, pool: db, env: TEST_ENV, ip: "127.0.0.1", abaClient },
    khqrInit1
  );
  assert.equal(khqrInit1.statusCode, 201);
  assert.equal(khqrInit1.body.reused, false);
  const originalTranId = khqrInit1.body.payment.tranId;

  // Verification times out -> keeps original tran_id PENDING
  const timeoutRes = createMockRes();
  await verifyDineInKhqrApi(
    { params: { id: orderId }, user: centralCashier, pool: db, env: TEST_ENV, ip: "127.0.0.1", abaClient },
    timeoutRes
  );
  assert.equal(timeoutRes.statusCode, 200);
  assert.equal(timeoutRes.body.paid, false);
  assert.equal(timeoutRes.body.uncertain, true);
  assert.equal(timeoutRes.body.payment.tranId, originalTranId);

  // Page refresh / re-opening KHQR recovers the EXACT same pending payment (zero duplicate QR!)
  const khqrRecovered = await initiateDineInKhqrPayment({
    pool: db,
    orderId,
    actor: centralCashier,
    env: TEST_ENV,
    abaClient,
  });
  assert.equal(khqrRecovered.statusCode, 200);
  assert.equal(khqrRecovered.payload.reused, true);
  assert.equal(khqrRecovered.payload.payment.tranId, originalTranId);
  assert.equal(abaClient.getGenerateCalls(), 1);

  // ABA confirms payment -> settles order ONCE, preserves kitchen Preparing status, issues ONE receipt
  abaClient.setTimeoutFlag(false);
  const verifiedRes = createMockRes();
  await verifyDineInKhqrApi(
    { params: { id: orderId }, user: centralCashier, pool: db, env: TEST_ENV, ip: "127.0.0.1", abaClient },
    verifiedRes
  );
  assert.equal(verifiedRes.statusCode, 200);
  assert.equal(verifiedRes.body.paid, true);
  assert.equal(verifiedRes.body.paymentStatus, "PAID");
  assert.equal(verifiedRes.body.orderStatus, "Preparing");
  assert.equal(verifiedRes.body.receipt.receiptNumber, `RCPT-${orderId}`);
  assert.equal(verifiedRes.body.receipt.paymentMethod, "ABA_KHQR");
  assert.equal(verifiedRes.body.receipt.tranId, originalTranId);
  assert.equal(db.getState().customer_receipts.length, 1);

  // Cashier attempting Cash checkout after KHQR confirmation -> refused with 409 ALREADY_SETTLED (no second settlement/receipt!)
  const lateCashAttempt = await settleDineInCashOrder({
    pool: db,
    orderId,
    actor: centralCashier,
    confirmCashReceived: true,
  });
  assert.equal(lateCashAttempt.ok, false);
  assert.equal(lateCashAttempt.statusCode, 409);
  assert.equal(lateCashAttempt.code, "ALREADY_SETTLED");
  assert.equal(lateCashAttempt.paymentMethod, "ABA_KHQR");
  assert.equal(db.getState().customer_receipts.length, 1);

  // Verify chef ticket & customer receipt lookups still return the exact single records
  const ticketCheck = await getChefTicketForOrder({ pool: db, orderId });
  assert.equal(ticketCheck.ok, true);
  const receiptCheck = await getCustomerReceiptForOrder({ pool: db, orderId });
  assert.equal(receiptCheck.ok, true);
  assert.equal(receiptCheck.receipt.reprint, true);
});
