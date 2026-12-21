import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ejs from "ejs";
import {
  AVAILABILITY_POLICY,
  annotateProductsWithBranchAvailability,
  fetchStaffBranchMenuAvailability,
  getBranchAvailabilityMap,
  setBranchItemAvailability,
  validateCartForBranchAvailability,
} from "../services/menuAvailability.js";
import {
  createOrderFromCart,
  verifyOnlineOrderPayment,
} from "../services/paymentWorkflow.js";
import { cancelOrderWithTracking } from "../services/refundWorkflow.js";

const REPO_ROOT = process.cwd();

const TEST_ENV = {
  ABA_MERCHANT_ID: "ec_test_avail",
  ABA_API_KEY: "test_secret_avail_key",
  TELEGRAM_BOT_TOKEN: "123456:TEST_AVAIL_BOT",
  BASE_URL: "https://sushi-store.example.com",
  STORE_TIMEZONE: "Asia/Phnom_Penh",
  DEMO_MODE: "false",
};

function createAvailabilityMockPool() {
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
      { id: 10, email: "guest@example.com", role: "user", telegram_chat_id: 44556677 },
      { id: 50, email: "mgr.central@opulent.com", role: "store_manager", assigned_location_id: 1 },
      { id: 51, email: "mgr.riverside@opulent.com", role: "store_manager", assigned_location_id: 2 },
    ],
    products: [
      { id: 5, name: "Spicy Salmon Crunch Roll", category: "Special Rolls", price: 9.5, discount_type: "none", discount_value: 0 },
      { id: 9, name: "Traditional Miso Soup", category: "Appetizers", price: 3.5, discount_type: "none", discount_value: 0 },
    ],
    availability: [],
    cart: [],
    orders: [],
    orderItems: [],
    paymentTransactions: [],
    refundCases: [],
    telegramNotifications: [],
    nextOrderId: 1100,
    nextTxId: 1,
    nextRefundId: 1,
  };

  async function query(rawSql, params = []) {
    const sql = rawSql.replace(/\s+/g, " ").trim();

    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
    if (sql.startsWith("INSERT INTO audit_logs")) return { rows: [] };
    if (sql.startsWith("SELECT * FROM locations")) return { rows: [...state.locations] };
    if (sql.startsWith("SELECT name FROM locations WHERE id = $1")) {
      const loc = state.locations.find((l) => String(l.id) === String(params[0]));
      return { rows: loc ? [{ name: loc.name }] : [] };
    }
    if (sql.includes("FROM locations WHERE name = $1")) {
      const loc = state.locations.find((l) => l.name === params[0]);
      return { rows: loc ? [loc] : [] };
    }
    if (sql.startsWith("SELECT id, name, category FROM products WHERE id = $1")) {
      const p = state.products.find((x) => Number(x.id) === Number(params[0]));
      return { rows: p ? [p] : [] };
    }
    if (sql.startsWith("SELECT * FROM products")) {
      return { rows: [...state.products] };
    }
    if (sql.startsWith("INSERT INTO branch_menu_availability")) {
      const idx = state.availability.findIndex(
        (a) => a.branch_name === params[0] && Number(a.product_id) === Number(params[1])
      );
      const row = {
        id: idx >= 0 ? state.availability[idx].id : state.availability.length + 1,
        branch_name: params[0],
        product_id: Number(params[1]),
        is_available: Boolean(params[2]),
        updated_by: params[3],
        updated_by_role: params[4],
        updated_by_email: params[5],
        updated_at: new Date(),
      };
      if (idx >= 0) state.availability[idx] = row;
      else state.availability.push(row);
      return { rows: [row] };
    }
    if (sql.includes("FROM branch_menu_availability WHERE branch_name = $1")) {
      return { rows: state.availability.filter((a) => a.branch_name === params[0]) };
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
    if (sql.startsWith("SELECT * FROM users WHERE id = $1") || sql.startsWith("SELECT telegram_chat_id, telegram_user_id FROM users WHERE id = $1")) {
      const u = state.users.find((x) => Number(x.id) === Number(params[0]));
      return { rows: u ? [u] : [] };
    }
    if (sql.startsWith("UPDATE users SET phone =")) return { rows: [] };
    if (sql.includes("checkout_fingerprint = $2")) return { rows: [] };
    if (sql.startsWith("INSERT INTO orders")) {
      const isOnline = sql.includes("'online'");
      const id = state.nextOrderId++;
      const order = isOnline
        ? {
            id,
            user_id: params[0],
            total_price: Number(params[1]),
            payment_method: params[2] || "ABA_KHQR",
            pickup_location: params[3],
            status: "Awaiting Payment",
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
            paid_at: null,
            released_to_kitchen_at: null,
            fulfillment_conflict: false,
            fulfillment_conflict_reason: null,
            created_at: new Date(),
          }
        : {
            id,
            user_id: params[0],
            total_price: Number(params[1]),
            payment_method: params[2] || "Cash",
            pickup_location: params[3],
            status: "Pending",
            table_number: params[4],
            order_channel: "counter",
            payment_status: "UNPAID",
            currency: "USD",
            released_to_kitchen_at: new Date(),
            created_at: new Date(),
          };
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
          return { product_id: oi.product_id, quantity: oi.quantity, name: p ? p.name : "Item" };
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
      };
      state.paymentTransactions.push(tx);
      return { rows: [tx] };
    }
    if (sql.startsWith("SELECT * FROM payment_transactions WHERE id = $1")) {
      const tx = state.paymentTransactions.find((t) => Number(t.id) === Number(params[0]));
      return { rows: tx ? [tx] : [] };
    }
    if (sql.startsWith("SELECT * FROM payment_transactions WHERE order_id = $1")) {
      let rows = state.paymentTransactions.filter((t) => Number(t.order_id) === Number(params[0]));
      if (sql.includes("status = 'APPROVED'")) rows = rows.filter((t) => t.status === "APPROVED");
      return { rows: rows.slice(-1) };
    }
    if (sql.startsWith("UPDATE payment_transactions SET status = 'APPROVED'")) {
      const tx = state.paymentTransactions.find((t) => Number(t.id) === Number(params[2]));
      if (!tx || tx.status === "APPROVED") return { rows: [] };
      tx.status = "APPROVED";
      tx.provider_status_code = params[0];
      tx.apv = params[1];
      tx.verified_at = new Date();
      return { rows: [tx] };
    }
    if (sql.startsWith("SELECT * FROM orders WHERE id = $1")) {
      const o = state.orders.find((x) => Number(x.id) === Number(params[0]));
      return { rows: o ? [o] : [] };
    }
    if (sql.includes("fulfillment_conflict = TRUE")) {
      const o = state.orders.find((x) => Number(x.id) === Number(params[0]));
      if (!o) return { rows: [] };
      o.payment_status = "PAID";
      o.paid_at = new Date();
      o.status = "Awaiting Confirmation";
      o.fulfillment_conflict = true;
      o.fulfillment_conflict_reason = params[1];
      return { rows: [o] };
    }
    if (sql.startsWith("UPDATE orders SET status = 'Cancelled', cancelled_by =")) {
      const o = state.orders.find((x) => Number(x.id) === Number(params[0]));
      if (!o) return { rows: [] };
      o.status = "Cancelled";
      o.cancelled_by = params[1];
      o.cancelled_by_role = params[2];
      o.cancelled_by_email = params[3];
      o.cancellation_reason = params[4];
      o.cancelled_at = new Date();
      return { rows: [o] };
    }
    if (sql.startsWith("INSERT INTO refund_cases")) {
      const exists = state.refundCases.find((r) => Number(r.order_id) === Number(params[0]));
      if (exists) return { rows: [] };
      const row = {
        id: state.nextRefundId++,
        order_id: params[0],
        branch: params[1],
        original_payment_method: params[2],
        original_tran_id: params[3],
        original_apv: params[4],
        original_paid_amount: Number(params[5]),
        amount_owed: Number(params[5]),
        refunded_amount: 0,
        currency: params[6],
        status: "REFUND_REQUIRED",
        reason: params[7],
      };
      state.refundCases.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith("INSERT INTO telegram_notifications")) {
      const row = { id: state.telegramNotifications.length + 1, order_id: params[0], telegram_chat_id: params[2], notification_type: params[3], payload_text: params[4], status: "PENDING" };
      state.telegramNotifications.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith("UPDATE telegram_notifications SET status = 'SENT'")) return { rows: [] };
    if (sql.startsWith("INSERT INTO chef_tickets")) return { rows: [{ ticket_number: `CHEF-${params[0]}`, order_id: params[0], branch: params[2], table_number: params[3], items_json: params[4] }] };

    throw new Error(`Unhandled availability mock SQL: ${sql}`);
  }

  return {
    state,
    query,
    async connect() {
      return { query, release() {} };
    },
  };
}

test("SUSHI-OPS-003: Mark salmon rolls sold out at Branch A, independent at Branch B, blocks existing cart (preserving it), succeeds on branch switch, and restores explicitly", async () => {
  const pool = createAvailabilityMockPool();
  const mgrCentral = pool.state.users.find((u) => u.id === 50);
  const mgrRiverside = pool.state.users.find((u) => u.id === 51);
  const customer = pool.state.users.find((u) => u.id === 10);

  assert.equal(AVAILABILITY_POLICY.restorePolicy, "EXPLICIT_ONLY");

  // 1. Mark Spicy Salmon Crunch Roll sold out at Branch A (Murakami Central)
  const soldOutRes = await setBranchItemAvailability({
    pool,
    branchName: "Murakami Central",
    productId: 5,
    isAvailable: false,
    actor: mgrCentral,
  });
  assert.equal(soldOutRes.ok, true);
  assert.equal(soldOutRes.availability.branchName, "Murakami Central");
  assert.equal(soldOutRes.availability.status, "SOLD_OUT");
  assert.equal(soldOutRes.availability.updatedByEmail, "mgr.central@opulent.com");
  assert.ok(soldOutRes.availability.updatedAt);

  // Cross-branch guard: Riverside manager cannot modify Central's availability
  const crossBranch = await setBranchItemAvailability({
    pool,
    branchName: "Murakami Central",
    productId: 5,
    isAvailable: true,
    actor: mgrRiverside,
  });
  assert.equal(crossBranch.ok, false);
  assert.equal(crossBranch.statusCode, 403);
  assert.equal(crossBranch.code, "WRONG_BRANCH");

  // 2. Verify Branch B (Murakami Riverside) remains completely available
  const centralMap = await getBranchAvailabilityMap(pool, "Murakami Central");
  const riversideMap = await getBranchAvailabilityMap(pool, "Murakami Riverside");
  const centralMenu = annotateProductsWithBranchAvailability(pool.state.products, centralMap, "Murakami Central");
  const riversideMenu = annotateProductsWithBranchAvailability(pool.state.products, riversideMap, "Murakami Riverside");

  assert.equal(centralMenu.find((p) => p.id === 5).is_available, false);
  assert.equal(centralMenu.find((p) => p.id === 9).is_available, true);
  assert.equal(riversideMenu.find((p) => p.id === 5).is_available, true);

  // 3. Existing cart with Spicy Salmon Crunch Roll + Miso Soup at Branch A -> rejected 409, cart preserved!
  pool.state.cart.push(
    { user_id: 10, product_id: 5, quantity: 2 },
    { user_id: 10, product_id: 9, quantity: 1 }
  );

  const blockedOnline = await createOrderFromCart({
    now: new Date("2026-12-18T08:00:00Z"),
    pool,
    user: customer,
    body: {
      payment_method: "ABA_KHQR",
      pickup_location: "Murakami Central",
      fulfillment_type: "pickup",
      customer_phone: "+855 12 345 678",
      requested_time: "2026-12-18T18:30",
      require_cashier_confirmation: true,
    },
    env: TEST_ENV,
    abaClient: {
      generateAbaKhqr: async () => {
        throw new Error("Must never issue KHQR for sold-out cart");
      },
    },
  });
  assert.equal(blockedOnline.statusCode, 409);
  assert.equal(blockedOnline.payload.code, "ITEMS_SOLD_OUT");
  assert.equal(blockedOnline.payload.cartPreserved, true);
  assert.equal(blockedOnline.payload.unavailableItems[0].name, "Spicy Salmon Crunch Roll");
  assert.equal(pool.state.cart.length, 2, "Remaining cart must be preserved untouched");
  assert.equal(pool.state.orders.length, 0);

  // Dine-in submission at Branch A also blocked when item is sold out
  pool.state.cart.push({ user_id: 50, product_id: 5, quantity: 1 });
  const blockedDineIn = await createOrderFromCart({
    pool,
    user: mgrCentral,
    body: { table_number: "8", pickup_location: "Murakami Central" },
    env: TEST_ENV,
  });
  assert.equal(blockedDineIn.statusCode, 409);
  assert.equal(blockedDineIn.payload.code, "ITEMS_SOLD_OUT");

  // 4. Branch switch to Branch B (Murakami Riverside) recalculates availability -> succeeds!
  const branchSwitchCheck = await validateCartForBranchAvailability(pool, {
    branchName: "Murakami Riverside",
    cartItems: [
      { product_id: 5, name: "Spicy Salmon Crunch Roll", quantity: 2 },
      { product_id: 9, name: "Traditional Miso Soup", quantity: 1 },
    ],
  });
  assert.equal(branchSwitchCheck.ok, true);

  const riversideCheckout = await createOrderFromCart({
    now: new Date("2026-12-18T08:00:00Z"),
    pool,
    user: customer,
    body: {
      payment_method: "ABA_KHQR",
      pickup_location: "Murakami Riverside",
      fulfillment_type: "pickup",
      customer_phone: "+855 12 345 678",
      requested_time: "2026-12-18T18:30",
      require_cashier_confirmation: true,
    },
    env: TEST_ENV,
    abaClient: {
      generateAbaKhqr: async ({ tranId }) => ({
        ok: true,
        tranId,
        statusCode: "00",
        qrString: "000201KHQR",
        qrImage: "data:image/png;base64,AAA",
      }),
    },
  });
  assert.equal(riversideCheckout.statusCode, 201);

  // 5. Explicit restore at Branch A -> Spicy Salmon Crunch Roll is available again
  const restored = await setBranchItemAvailability({
    pool,
    branchName: "Murakami Central",
    productId: 5,
    isAvailable: true,
    actor: mgrCentral,
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.availability.status, "AVAILABLE");

  const recheckCentral = await validateCartForBranchAvailability(pool, {
    branchName: "Murakami Central",
    cartItems: [{ product_id: 5, name: "Spicy Salmon Crunch Roll", quantity: 1 }],
  });
  assert.equal(recheckCentral.ok, true);
});

test("SUSHI-OPS-003: Pending KHQR paid after item becomes sold out records payment, routes fulfillment conflict to cashier (not kitchen), and supports refund workflow", async () => {
  const pool = createAvailabilityMockPool();
  const mgrCentral = pool.state.users.find((u) => u.id === 50);
  const customer = pool.state.users.find((u) => u.id === 10);
  const mockFetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });

  // Customer issues KHQR while Spicy Salmon Crunch Roll is available at Murakami Central
  pool.state.cart.push({ user_id: 10, product_id: 5, quantity: 2 });
  const created = await createOrderFromCart({
    now: new Date("2026-12-18T08:00:00Z"),
    pool,
    user: customer,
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
        statusCode: "00",
        qrString: "000201KHQR",
        qrImage: "data:image/png;base64,AAA",
      }),
    },
  });
  assert.equal(created.statusCode, 201);
  const orderId = created.payload.orderId;

  // Before customer finishes paying, Branch A marks Spicy Salmon Crunch Roll SOLD OUT
  await setBranchItemAvailability({
    pool,
    branchName: "Murakami Central",
    productId: 5,
    isAvailable: false,
    actor: mgrCentral,
  });

  // Customer completes the already-pending KHQR -> payment IS recorded, routed to cashier as fulfillment conflict (NOT released to kitchen)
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
          original_amount: 19.0,
          original_currency: "USD",
          total_amount: 19.0,
          payment_currency: "USD",
          apv: "APV_CONFLICT_01",
        },
      }),
    },
  });

  assert.equal(verified.statusCode, 200);
  assert.equal(verified.payload.paid, true);
  assert.equal(verified.payload.paymentStatus, "PAID");
  assert.equal(verified.payload.orderStatus, "Awaiting Confirmation");
  assert.equal(verified.payload.releasedToKitchenAt, null);
  assert.equal(verified.payload.fulfillmentConflict, true);
  assert.equal(verified.payload.needsCashierResolution, true);
  assert.equal(verified.payload.unavailableItems[0].name, "Spicy Salmon Crunch Roll");

  // Cashier resolves conflict via SUSHI-OPS-002 refund workflow
  const cancelledForRefund = await cancelOrderWithTracking({
    pool,
    orderId,
    actor: mgrCentral,
    reason: "Fulfillment conflict: Spicy Salmon Crunch Roll sold out while payment was pending",
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  assert.equal(cancelledForRefund.ok, true);
  assert.equal(cancelledForRefund.refundCase.status, "REFUND_REQUIRED");
  assert.equal(cancelledForRefund.refundCase.amountOwed, "19.00");
});

test("SUSHI-OPS-003: Staff availability control, Customer menu, and migration render cleanly", async () => {
  const pool = createAvailabilityMockPool();
  const mgrCentral = pool.state.users.find((u) => u.id === 50);

  await setBranchItemAvailability({
    pool,
    branchName: "Murakami Central",
    productId: 5,
    isAvailable: false,
    actor: mgrCentral,
  });

  const staffData = await fetchStaffBranchMenuAvailability(pool, {}, mgrCentral);
  assert.equal(staffData.branchName, "Murakami Central");
  assert.equal(staffData.soldOutCount, 1);

  const staffTpl = fs.readFileSync(path.join(REPO_ROOT, "views/admin/orders/menu_availability.ejs"), "utf8");
  const staffHtml = ejs.render(staffTpl, {
    user: mgrCentral,
    ...staffData,
  });
  assert.match(staffHtml, /Branch Menu Availability/);
  assert.match(staffHtml, /Spicy Salmon Crunch Roll/);
  assert.match(staffHtml, /Sold out/);
  assert.match(staffHtml, /Restore Available/);
  assert.match(staffHtml, /Mark Sold Out/);

  const menuTpl = fs.readFileSync(path.join(REPO_ROOT, "views/website/menu.ejs"), "utf8");
  const menuHtml = ejs.render(menuTpl, {
    products: staffData.products,
    categories: [{ name: "Special Rolls" }, { name: "Appetizers" }],
    locations: pool.state.locations,
    selectedBranch: "Murakami Central",
  });
  assert.match(menuHtml, /Ordering Branch/);
  assert.match(menuHtml, /Sold Out at Murakami Central/);
  assert.match(menuHtml, /data-dish-available="false"/);
  assert.match(menuHtml, /data-dish-available="true"/);

  const migrationSql = fs.readFileSync(
    path.join(REPO_ROOT, "database/migrations/007_branch_menu_availability.sql"),
    "utf8"
  );
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS branch_menu_availability/i);
  assert.match(migrationSql, /fulfillment_conflict/i);
});
