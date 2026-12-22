import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { execFileSync } from "node:child_process";
import { Pool } from "pg";
import {
  initiateDineInKhqrPayment,
  settleDineInCashOrder,
  verifyDineInKhqrPayment,
} from "../services/dineInWorkflow.js";
import {
  approveRefundCase,
  cancelOrderWithTracking,
  completeRefundCase,
  fetchBranchRefundQueue,
  getCustomerRefundStatus,
} from "../services/refundWorkflow.js";
import {
  closeCashierShift,
  getShiftClosingReport,
  openCashierShift,
} from "../services/shiftWorkflow.js";
import { handleAbaCallback } from "../controllers/paymentController.js";

const REPO_ROOT = process.cwd();
const PG_BIN_CANDIDATES = [
  "C:\\Program Files\\PostgreSQL\\18\\bin",
  "C:\\Program Files\\PostgreSQL\\17\\bin",
  "C:\\Program Files\\PostgreSQL\\16\\bin",
];

const TEST_ABA_ENV = {
  ABA_MERCHANT_ID: "ec_test_merchant",
  ABA_API_KEY: "test_secret_key_for_f2_only",
};

function findPgBinDir() {
  for (const dir of PG_BIN_CANDIDATES) {
    if (fs.existsSync(path.join(dir, "initdb.exe")) && fs.existsSync(path.join(dir, "pg_ctl.exe"))) {
      return dir;
    }
  }
  return null;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function createDisposablePgCluster({ maxMigration = null } = {}) {
  const pgBin = findPgBinDir();
  if (!pgBin) {
    throw new Error("PostgreSQL binaries (initdb/pg_ctl) not found on this machine.");
  }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sushi-f2-pg-"));
  const port = await getFreePort();
  const logFile = path.join(dataDir, "postgres.log");

  execFileSync(
    path.join(pgBin, "initdb.exe"),
    ["-D", dataDir, "-U", "postgres", "-A", "trust", "--encoding=UTF8", "--no-locale"],
    { stdio: "pipe" }
  );

  execFileSync(
    path.join(pgBin, "pg_ctl.exe"),
    ["-D", dataDir, "-l", logFile, "-o", `-p ${port} -h 127.0.0.1 -k ""`, "-w", "start"],
    { stdio: "ignore", timeout: 20000 }
  );

  const connConfig = {
    host: "127.0.0.1",
    port,
    user: "postgres",
    database: "postgres",
  };

  // Independent connection pools: worker A, worker B (concurrent actions), and read-only verification pool
  const poolA = new Pool(connConfig);
  const poolB = new Pool(connConfig);
  const verifyPool = new Pool(connConfig);

  await poolA.query(`
    CREATE TABLE users (
      id SERIAL PRIMARY KEY,
      email VARCHAR(255) NOT NULL UNIQUE,
      password VARCHAR(255),
      role VARCHAR(50) DEFAULT 'user',
      assigned_location_id INTEGER NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE locations (
      id SERIAL PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      address TEXT NOT NULL,
      status VARCHAR(20) DEFAULT 'Open',
      hours_mon_fri VARCHAR(50),
      hours_sat_sun VARCHAR(50)
    );
    CREATE TABLE products (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      category VARCHAR(100),
      price NUMERIC(12, 2) NOT NULL,
      image_url TEXT,
      is_best_seller BOOLEAN DEFAULT FALSE,
      discount_type VARCHAR(20) DEFAULT 'none',
      discount_value NUMERIC(12, 2) DEFAULT 0
    );
    CREATE TABLE orders (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id),
      total_price NUMERIC(12, 2) NOT NULL,
      payment_method VARCHAR(50),
      pickup_location VARCHAR(120),
      status VARCHAR(50) DEFAULT 'Pending',
      table_number VARCHAR(40),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE order_items (
      id SERIAL PRIMARY KEY,
      order_id INTEGER REFERENCES orders(id) ON DELETE CASCADE,
      product_id INTEGER REFERENCES products(id),
      quantity INTEGER NOT NULL,
      price NUMERIC(12, 2) NOT NULL
    );
    CREATE TABLE stocks (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      category VARCHAR(100),
      quantity INTEGER DEFAULT 0,
      unit VARCHAR(50) DEFAULT 'pcs',
      image_url TEXT
    );
    CREATE TABLE daily_inventory_logs (
      id SERIAL PRIMARY KEY,
      location_name VARCHAR(100),
      user_id VARCHAR(255),
      report_date DATE DEFAULT CURRENT_DATE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      is_unlocked BOOLEAN DEFAULT FALSE
    );
    CREATE TABLE daily_inventory_items (
      id SERIAL PRIMARY KEY,
      log_id INTEGER REFERENCES daily_inventory_logs(id) ON DELETE CASCADE,
      item_name VARCHAR(255),
      category VARCHAR(100),
      quantity INTEGER,
      unit VARCHAR(50)
    );
    CREATE TABLE stock_requests (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      location_name VARCHAR(100),
      status VARCHAR(20) DEFAULT 'Pending',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE stock_request_items (
      id SERIAL PRIMARY KEY,
      stock_request_id INTEGER,
      item_name VARCHAR(100),
      category VARCHAR(50),
      quantity INTEGER,
      request_id INTEGER
    );
    CREATE TABLE audit_logs (
      id SERIAL PRIMARY KEY,
      user_id VARCHAR(255),
      role VARCHAR(50),
      action VARCHAR(100),
      target_type VARCHAR(100),
      target_id VARCHAR(100),
      details TEXT,
      ip VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  const migrationFiles = fs
    .readdirSync(path.join(REPO_ROOT, "database/migrations"))
    .filter((f) => f.endsWith(".sql"))
    .filter((f) => !maxMigration || f <= maxMigration)
    .sort();
  for (const file of migrationFiles) {
    const sql = fs.readFileSync(path.join(REPO_ROOT, "database/migrations", file), "utf8");
    await poolA.query(sql);
  }

  // Seed branches, operators, product, and stock
  await poolA.query(`
    INSERT INTO locations (id, name, address, status, hours_mon_fri, hours_sat_sun)
    VALUES
      (1, 'Murakami Central', '123 Sakura Blvd', 'Open', '10:00 - 22:00', '10:00 - 23:00'),
      (2, 'Murakami Riverside', '456 River Rd', 'Open', '10:00 - 22:00', '10:00 - 23:00');

    INSERT INTO users (id, email, password, role, assigned_location_id)
    VALUES
      (50, 'cashier.central@opulent.com', 'hash', 'cashier', 1),
      (51, 'manager.central@opulent.com', 'hash', 'store_manager', 1),
      (52, 'manager.riverside@opulent.com', 'hash', 'store_manager', 2),
      (53, 'cashier.riverside@opulent.com', 'hash', 'cashier', 2);

    INSERT INTO products (id, name, category, price)
    VALUES (1, 'Salmon Nigiri (2 pcs)', 'Nigiri', 5.50);

    INSERT INTO stocks (id, name, category, quantity, unit, low_stock_threshold)
    VALUES (41, 'Atlantic Salmon', 'Supplies', 10, 'kg', 5);
  `);

  async function cleanup() {
    await poolA.end().catch(() => {});
    await poolB.end().catch(() => {});
    await verifyPool.end().catch(() => {});
    try {
      execFileSync(path.join(pgBin, "pg_ctl.exe"), ["-D", dataDir, "-m", "immediate", "stop"], {
        stdio: "pipe",
      });
    } catch {
      // ignore
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  return { poolA, poolB, verifyPool, cleanup, port };
}

function makeApprovedAbaClient({ amount = 11.0, apv = "APV_F2_001" } = {}) {
  return {
    generateAbaKhqr: async ({ tranId }) => ({
      ok: true,
      tranId,
      merchantId: TEST_ABA_ENV.ABA_MERCHANT_ID,
      providerStatusCode: "00",
      qrString: `000201KHQR_${tranId}`,
      qrImage: "data:image/png;base64,AAA",
      abapayDeeplink: `abamobile://pay?tran=${tranId}`,
      appStore: null,
      playStore: null,
      expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    }),
    checkAbaTransaction: async ({ tranId }) => ({
      status: { code: "00", tran_id: tranId, message: "Success!" },
      data: {
        tran_id: tranId,
        payment_status: "APPROVED",
        payment_status_code: 0,
        original_amount: amount,
        original_currency: "USD",
        total_amount: amount,
        payment_currency: "USD",
        apv,
      },
    }),
  };
}

async function seedDineInTableOrder(pool, { status = "Preparing", paymentStatus = "UNPAID", paymentMethod = "Unpaid", tableNumber = "7", total = 11.0 } = {}) {
  const orderRes = await pool.query(
    `INSERT INTO orders (
       user_id, total_price, payment_method, pickup_location, status,
       table_number, order_channel, payment_status, currency, fulfillment_type, paid_at
     )
     VALUES ($1, $2, $3, 'Murakami Central', $4, $5, 'counter', $6, 'USD', 'dine_in', $7)
     RETURNING *`,
    [
      50,
      total.toFixed(2),
      paymentMethod,
      status,
      tableNumber,
      paymentStatus,
      paymentStatus === "PAID" ? new Date() : null,
    ]
  );
  const order = orderRes.rows[0];
  await pool.query(
    `INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, 1, 2, 5.50)`,
    [order.id]
  );
  await pool.query(
    `INSERT INTO chef_tickets (order_id, ticket_number, branch, table_number, items_json)
     VALUES ($1, $2, 'Murakami Central', $3, $4)`,
    [order.id, `CHEF-${order.id}`, tableNumber, JSON.stringify([{ name: "Salmon Nigiri (2 pcs)", quantity: 2 }])]
  );
  await pool.query(
    `INSERT INTO stock_ledger_entries (
       branch_name, stock_id, entry_type, quantity_delta, unit, order_id, idempotency_key
     )
     VALUES ('Murakami Central', 41, 'RECIPE_DEDUCTION', -0.4, 'kg', $1, $2)`,
    [order.id, `order:${order.id}:stock:41`]
  );
  return order;
}

test("F2 Case 1 (Disposable PG 18): Cancelled table rejects cash checkout; payment, receipt, drawer, kitchen ticket, and stock stay unchanged", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const shiftRes = await openCashierShift({
    pool: pg.poolA,
    actor: cashier,
    branchName: "Murakami Central",
    openingFloat: 50,
  });
  assert.equal(shiftRes.ok, true);
  const shiftId = shiftRes.shift.id;

  const order = await seedDineInTableOrder(pg.poolA, {
    status: "Cancelled",
    paymentStatus: "UNPAID",
    paymentMethod: "Unpaid",
    tableNumber: "T-CANCEL-1",
  });

  // Attempt explicitly confirmed cash checkout on a Cancelled table
  const cashRes = await settleDineInCashOrder({
    pool: pg.poolA,
    orderId: order.id,
    actor: cashier,
    confirmCashReceived: true,
  });

  assert.equal(cashRes.ok, false, "Cancelled table MUST be rejected for cash checkout");
  assert.equal(cashRes.statusCode, 409);

  // Verify from independent connection that nothing changed
  const ordCheck = await pg.verifyPool.query(
    "SELECT status, payment_status, payment_method, paid_at FROM orders WHERE id = $1",
    [order.id]
  );
  const receiptCount = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM customer_receipts WHERE order_id = $1",
    [order.id]
  );
  const ticketCount = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM chef_tickets WHERE order_id = $1",
    [order.id]
  );
  const stockCount = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM stock_ledger_entries WHERE order_id = $1",
    [order.id]
  );
  const shiftReport = await getShiftClosingReport({ pool: pg.verifyPool, shiftId, actor: cashier });

  assert.equal(ordCheck.rows[0].status, "Cancelled");
  assert.equal(ordCheck.rows[0].payment_status, "UNPAID");
  assert.equal(ordCheck.rows[0].paid_at, null);
  assert.equal(receiptCount.rows[0].cnt, 0);
  assert.equal(ticketCount.rows[0].cnt, 1);
  assert.equal(stockCount.rows[0].cnt, 1);
  assert.equal(shiftReport.liveTotals.primary.cashSales, "0.00");
  assert.equal(shiftReport.liveTotals.primary.expectedCash, "50.00");
});

test("F2 Case 2 (Disposable PG 18): Unresolved KHQR blocks cash checkout, including after verification timeout, preserving original tran_id", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const shiftRes = await openCashierShift({
    pool: pg.poolA,
    actor: cashier,
    branchName: "Murakami Central",
    openingFloat: 50,
  });
  const shiftId = shiftRes.shift.id;

  const order = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-PENDING-2" });
  const abaClient = makeApprovedAbaClient();

  const initRes = await initiateDineInKhqrPayment({
    pool: pg.poolA,
    orderId: order.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient,
  });
  assert.equal(initRes.ok, true);
  const originalTranId = initRes.payload.payment.tranId;

  // Cash attempt while KHQR is unresolved PENDING -> MUST be blocked
  const cashWhilePending = await settleDineInCashOrder({
    pool: pg.poolB,
    orderId: order.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  assert.equal(cashWhilePending.ok, false, "Cash checkout MUST be blocked while KHQR is unresolved");
  assert.equal(cashWhilePending.statusCode, 409);

  // Simulate ABA verification timeout
  const timeoutVerify = await verifyDineInKhqrPayment({
    pool: pg.poolA,
    orderId: order.id,
    tranId: originalTranId,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: {
      checkAbaTransaction: async () => {
        const err = new Error("ABA verification timed out");
        err.code = "ABA_TIMEOUT";
        throw err;
      },
    },
  });
  assert.equal(timeoutVerify.payload.outcome, "UNCERTAIN");

  // Cash attempt AFTER verification timeout -> MUST STILL be blocked
  const cashAfterTimeout = await settleDineInCashOrder({
    pool: pg.poolB,
    orderId: order.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  assert.equal(cashAfterTimeout.ok, false, "Cash checkout MUST stay blocked after KHQR verification timeout");
  assert.equal(cashAfterTimeout.statusCode, 409);

  // Independent connection verifies original PENDING tran_id is preserved and no cash sale/receipt committed
  const txRows = await pg.verifyPool.query(
    "SELECT tran_id, status FROM payment_transactions WHERE order_id = $1",
    [order.id]
  );
  const ordCheck = await pg.verifyPool.query(
    "SELECT payment_status, payment_method, paid_at FROM orders WHERE id = $1",
    [order.id]
  );
  const receiptCount = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM customer_receipts WHERE order_id = $1",
    [order.id]
  );
  const shiftReport = await getShiftClosingReport({ pool: pg.verifyPool, shiftId, actor: cashier });

  assert.equal(txRows.rows.length, 1);
  assert.equal(txRows.rows[0].tran_id, originalTranId);
  assert.equal(txRows.rows[0].status, "PENDING");
  assert.equal(ordCheck.rows[0].payment_status, "PENDING");
  assert.equal(ordCheck.rows[0].paid_at, null);
  assert.equal(receiptCount.rows[0].cnt, 0);
  assert.equal(shiftReport.liveTotals.primary.cashSales, "0.00");
  assert.equal(shiftReport.liveTotals.primary.khqr.pendingCount, 1);
});

test("F2 Case 3 (Disposable PG 18): KHQR settles first -> concurrent and subsequent cash attempts cannot collect the bill again", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const shiftRes = await openCashierShift({
    pool: pg.poolA,
    actor: cashier,
    branchName: "Murakami Central",
    openingFloat: 50,
  });
  const shiftId = shiftRes.shift.id;

  const order = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-KHQR-FIRST-3" });
  const abaClient = makeApprovedAbaClient({ amount: 11.0, apv: "APV_KHQR_WIN_3" });

  const initRes = await initiateDineInKhqrPayment({
    pool: pg.poolA,
    orderId: order.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient,
  });
  const tranId = initRes.payload.payment.tranId;

  // Concurrent KHQR verify on poolA + Cash attempt on poolB
  const [khqrRes, concurrentCashRes] = await Promise.all([
    verifyDineInKhqrPayment({
      pool: pg.poolA,
      orderId: order.id,
      tranId,
      actor: { id: "aba-callback", role: "system" },
      env: TEST_ABA_ENV,
      abaClient,
    }),
    settleDineInCashOrder({
      pool: pg.poolB,
      orderId: order.id,
      actor: cashier,
      confirmCashReceived: true,
    }),
  ]);

  assert.equal(khqrRes.statusCode, 200);
  assert.equal(khqrRes.payload.paid, true);
  assert.equal(concurrentCashRes.ok, false);
  assert.equal(concurrentCashRes.statusCode, 409);

  // Subsequent cash attempt after KHQR settled -> MUST also be rejected 409 ALREADY_SETTLED
  const laterCashRes = await settleDineInCashOrder({
    pool: pg.poolB,
    orderId: order.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  assert.equal(laterCashRes.ok, false);
  assert.equal(laterCashRes.statusCode, 409);
  assert.equal(laterCashRes.code, "ALREADY_SETTLED");

  // Independent connection confirms 1 KHQR settlement, 1 KHQR receipt, 0 cash sales, 0 refund liabilities
  const ordCheck = await pg.verifyPool.query(
    "SELECT payment_status, payment_method FROM orders WHERE id = $1",
    [order.id]
  );
  const receipts = await pg.verifyPool.query(
    "SELECT payment_method, tran_id, apv FROM customer_receipts WHERE order_id = $1",
    [order.id]
  );
  const refundCount = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM refund_cases WHERE order_id = $1",
    [order.id]
  );
  const shiftReport = await getShiftClosingReport({ pool: pg.verifyPool, shiftId, actor: cashier });

  assert.equal(ordCheck.rows[0].payment_status, "PAID");
  assert.equal(ordCheck.rows[0].payment_method, "ABA_KHQR");
  assert.equal(receipts.rows.length, 1);
  assert.equal(receipts.rows[0].payment_method, "ABA_KHQR");
  assert.equal(receipts.rows[0].tran_id, tranId);
  assert.equal(receipts.rows[0].apv, "APV_KHQR_WIN_3");
  assert.equal(refundCount.rows[0].cnt, 0);
  assert.equal(shiftReport.liveTotals.primary.cashSales, "0.00");
  assert.equal(shiftReport.liveTotals.primary.khqr.verifiedSales, "11.00");
});

test("F2 Cases 4 & 5 (Disposable PG 18): Cash already settled + late verified KHQR (with overlapping callback/poll + replay) preserves Cash sale & receipt, opens ONE excess-payment liability excluded from sales, visible to refund operator", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const managerCentral = { id: 51, role: "store_manager", email: "manager.central@opulent.com", assigned_location_id: 1 };
  const managerRiverside = { id: 52, role: "store_manager", email: "manager.riverside@opulent.com", assigned_location_id: 2 };

  const shiftRes = await openCashierShift({
    pool: pg.poolA,
    actor: cashier,
    branchName: "Murakami Central",
    openingFloat: 50,
  });
  const shiftId = shiftRes.shift.id;

  // Seed table order already settled via Cash with its original Cash receipt
  const order = await seedDineInTableOrder(pg.poolA, {
    status: "Preparing",
    paymentStatus: "UNPAID",
    paymentMethod: "Unpaid",
    tableNumber: "T-LATE-KHQR-4",
    total: 11.0,
  });
  const cashSettlement = await settleDineInCashOrder({
    pool: pg.poolA,
    orderId: order.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  assert.equal(cashSettlement.ok, true);
  assert.equal(cashSettlement.payload.receipt.paymentMethod, "Cash");

  // Seed the original pending KHQR reference that was issued earlier on this table
  const lateTranId = `SS${order.id}LATEKHQR001`;
  await pg.poolA.query(
    `INSERT INTO payment_transactions (
       order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status
     )
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', $2, $3, 11.00, 'USD', 'PENDING')`,
    [order.id, lateTranId, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );

  const abaClient = makeApprovedAbaClient({ amount: 11.0, apv: "APV_LATE_DUPLICATE_4" });

  // Overlapping ABA callback (poolA) + cashier poll (poolB) confirming the late KHQR simultaneously
  const [callbackRes, pollRes] = await Promise.all([
    verifyDineInKhqrPayment({
      pool: pg.poolA,
      orderId: order.id,
      tranId: lateTranId,
      actor: { id: "aba-callback", role: "system" },
      env: TEST_ABA_ENV,
      abaClient,
    }),
    verifyDineInKhqrPayment({
      pool: pg.poolB,
      orderId: order.id,
      tranId: lateTranId,
      actor: cashier,
      env: TEST_ABA_ENV,
      abaClient,
    }),
  ]);

  // Both overlapping requests must report duplicate/excess payment conflict (409), never false 200 settlement
  assert.equal(callbackRes.statusCode, 409, "Callback on already-cash-settled order MUST return 409 duplicate/excess conflict");
  assert.equal(callbackRes.payload.duplicatePaymentDetected, true);
  assert.equal(pollRes.statusCode, 409, "Concurrent poll on already-cash-settled order MUST also return 409 duplicate/excess conflict");
  assert.equal(pollRes.payload.duplicatePaymentDetected, true);

  // Replay callback again after commit -> must remain idempotent 409 with same single liability
  const replayRes = await verifyDineInKhqrPayment({
    pool: pg.poolA,
    orderId: order.id,
    tranId: lateTranId,
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient,
  });
  assert.equal(replayRes.statusCode, 409);
  assert.equal(replayRes.payload.duplicatePaymentDetected, true);

  // Independent connection checks all committed financial, receipt, kitchen, stock, and refund records
  const ordCheck = await pg.verifyPool.query(
    "SELECT status, payment_status, payment_method, paid_at FROM orders WHERE id = $1",
    [order.id]
  );
  const receipts = await pg.verifyPool.query(
    "SELECT receipt_number, payment_method, total_amount FROM customer_receipts WHERE order_id = $1",
    [order.id]
  );
  const txRows = await pg.verifyPool.query(
    "SELECT tran_id, status, apv, amount FROM payment_transactions WHERE order_id = $1",
    [order.id]
  );
  const refundRows = await pg.verifyPool.query(
    "SELECT * FROM refund_cases WHERE order_id = $1",
    [order.id]
  );
  const ticketCount = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM chef_tickets WHERE order_id = $1",
    [order.id]
  );
  const stockCount = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM stock_ledger_entries WHERE order_id = $1",
    [order.id]
  );

  // 1) Cash sale and original Cash receipt preserved
  assert.equal(ordCheck.rows[0].payment_status, "PAID");
  assert.equal(ordCheck.rows[0].payment_method, "Cash");
  assert.equal(receipts.rows.length, 1);
  assert.equal(receipts.rows[0].payment_method, "Cash");
  assert.equal(Number(receipts.rows[0].total_amount).toFixed(2), "11.00");

  // 2) Provider reference and amount recorded once
  assert.equal(txRows.rows.length, 1);
  assert.equal(txRows.rows[0].tran_id, lateTranId);
  assert.equal(txRows.rows[0].status, "APPROVED");
  assert.equal(txRows.rows[0].apv, "APV_LATE_DUPLICATE_4");
  assert.equal(Number(txRows.rows[0].amount).toFixed(2), "11.00");

  // 3) Strictly ONE actionable excess-payment liability created
  assert.equal(refundRows.rows.length, 1, "MUST create strictly ONE excess-payment refund liability");
  assert.equal(refundRows.rows[0].status, "REFUND_REQUIRED");
  assert.equal(Number(refundRows.rows[0].amount_owed).toFixed(2), "11.00");
  assert.equal(refundRows.rows[0].original_tran_id, lateTranId);
  assert.equal(refundRows.rows[0].original_apv, "APV_LATE_DUPLICATE_4");

  // 4) Kitchen tickets & stock deductions unchanged
  assert.equal(ticketCount.rows[0].cnt, 1);
  assert.equal(stockCount.rows[0].cnt, 1);

  // 5) Excess KHQR amount EXCLUDED from shift sales (only the $11.00 Cash sale counts!)
  const shiftReport = await getShiftClosingReport({ pool: pg.verifyPool, shiftId, actor: cashier });
  assert.equal(shiftReport.liveTotals.primary.cashSales, "11.00");
  assert.equal(shiftReport.liveTotals.primary.expectedCash, "61.00");
  assert.equal(
    shiftReport.liveTotals.primary.khqr.verifiedSales,
    "0.00",
    "Excess late KHQR payment on a Cash-settled order MUST be excluded from KHQR sales"
  );

  // 6) Visible to the branch operator responsible for refunds, hidden from other branches
  const centralQueue = await fetchBranchRefundQueue(pg.verifyPool, {}, managerCentral);
  assert.equal(centralQueue.refundCases.length, 1);
  assert.equal(centralQueue.refundCases[0].orderId, order.id);
  assert.equal(centralQueue.refundCases[0].amountOwed, "11.00");
  assert.equal(centralQueue.refundCases[0].originalTranId, lateTranId);
  assert.equal(centralQueue.refundCases[0].status, "REFUND_REQUIRED");

  const riversideQueue = await fetchBranchRefundQueue(pg.verifyPool, {}, managerRiverside);
  assert.equal(riversideQueue.refundCases.length, 0);
});

test("F2 Case 5b (Disposable PG 18): Overlapping callback + polling on normal KHQR settlement produces one receipt, one sale, zero liabilities, unchanged ticket and stock", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const shiftRes = await openCashierShift({
    pool: pg.poolA,
    actor: cashier,
    branchName: "Murakami Central",
    openingFloat: 50,
  });
  const shiftId = shiftRes.shift.id;

  const order = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-OVERLAP-5" });
  const abaClient = makeApprovedAbaClient({ amount: 11.0, apv: "APV_OVERLAP_5" });

  const initRes = await initiateDineInKhqrPayment({
    pool: pg.poolA,
    orderId: order.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient,
  });
  const tranId = initRes.payload.payment.tranId;

  const [r1, r2, r3] = await Promise.all([
    verifyDineInKhqrPayment({
      pool: pg.poolA,
      orderId: order.id,
      tranId,
      actor: { id: "aba-callback", role: "system" },
      env: TEST_ABA_ENV,
      abaClient,
    }),
    verifyDineInKhqrPayment({
      pool: pg.poolB,
      orderId: order.id,
      tranId,
      actor: cashier,
      env: TEST_ABA_ENV,
      abaClient,
    }),
    verifyDineInKhqrPayment({
      pool: pg.poolA,
      orderId: order.id,
      tranId,
      actor: cashier,
      env: TEST_ABA_ENV,
      abaClient,
    }),
  ]);

  assert.equal(r1.statusCode, 200);
  assert.equal(r2.statusCode, 200);
  assert.equal(r3.statusCode, 200);

  const receipts = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM customer_receipts WHERE order_id = $1",
    [order.id]
  );
  const refunds = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM refund_cases WHERE order_id = $1",
    [order.id]
  );
  const tickets = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM chef_tickets WHERE order_id = $1",
    [order.id]
  );
  const stocks = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM stock_ledger_entries WHERE order_id = $1",
    [order.id]
  );
  const shiftReport = await getShiftClosingReport({ pool: pg.verifyPool, shiftId, actor: cashier });

  assert.equal(receipts.rows[0].cnt, 1);
  assert.equal(refunds.rows[0].cnt, 0);
  assert.equal(tickets.rows[0].cnt, 1);
  assert.equal(stocks.rows[0].cnt, 1);
  assert.equal(shiftReport.liveTotals.primary.cashSales, "0.00");
  assert.equal(shiftReport.liveTotals.primary.khqr.verifiedSales, "11.00");
});

test("F2 R1 (Disposable PG 18): Abandoned QR stays blocked on timeout/local expiry, then recovers cleanly after provider-confirmed EXPIRED or DECLINED", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };

  // Table A: test local expiry + timeout -> must stay blocked; then provider EXPIRED -> switch to Cash
  const orderA = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-R1-EXP", total: 11.0 });
  const initA = await initiateDineInKhqrPayment({
    pool: pg.poolA,
    orderId: orderA.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient(),
  });
  assert.equal(initA.ok, true);
  const tranIdA = initA.payload.payment.tranId;

  // Simulate local expiry timestamp passing WITHOUT provider confirmation
  await pg.poolA.query(
    "UPDATE payment_transactions SET expires_at = NOW() - INTERVAL '10 minutes' WHERE tran_id = $1",
    [tranIdA]
  );

  // Local expiry alone MUST keep original reference recoverable and block Cash
  const recoverA = await initiateDineInKhqrPayment({
    pool: pg.poolA,
    orderId: orderA.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient(),
  });
  assert.equal(recoverA.ok, true);
  assert.equal(recoverA.payload.reused, true);
  assert.equal(recoverA.payload.payment.tranId, tranIdA);

  const cashBlockedLocalExpiry = await settleDineInCashOrder({
    pool: pg.poolB,
    orderId: orderA.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  assert.equal(cashBlockedLocalExpiry.ok, false);
  assert.equal(cashBlockedLocalExpiry.statusCode, 409);
  assert.equal(cashBlockedLocalExpiry.code, "PENDING_KHQR_UNRESOLVED");

  // Now provider confirms EXPIRED definitively
  const expiredVerify = await verifyDineInKhqrPayment({
    pool: pg.poolA,
    orderId: orderA.id,
    tranId: tranIdA,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: {
      checkAbaTransaction: async ({ tranId }) => ({
        status: { code: "00", tran_id: tranId, message: "Success!" },
        data: { tran_id: tranId, payment_status: "EXPIRED", payment_status_code: 7 },
      }),
    },
  });
  assert.equal(expiredVerify.statusCode, 200);
  assert.equal(expiredVerify.payload.outcome, "EXPIRED");

  const txACheck = await pg.verifyPool.query(
    "SELECT status FROM payment_transactions WHERE tran_id = $1",
    [tranIdA]
  );
  assert.equal(txACheck.rows[0].status, "EXPIRED", "Provider-confirmed EXPIRED MUST be persisted on payment_transactions");

  // Eligible table can now switch to Cash cleanly
  const cashAfterExpired = await settleDineInCashOrder({
    pool: pg.poolB,
    orderId: orderA.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  assert.equal(cashAfterExpired.ok, true, "Table MUST be allowed to switch to Cash after provider-confirmed EXPIRED");
  assert.equal(cashAfterExpired.payload.paymentStatus, "PAID");

  // Table B: provider confirms DECLINED -> stop offering old QR and allow fresh KHQR attempt
  const orderB = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-R1-DEC", total: 11.0 });
  const initB1 = await initiateDineInKhqrPayment({
    pool: pg.poolA,
    orderId: orderB.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient(),
  });
  const tranIdB1 = initB1.payload.payment.tranId;

  const declinedVerify = await verifyDineInKhqrPayment({
    pool: pg.poolA,
    orderId: orderB.id,
    tranId: tranIdB1,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: {
      checkAbaTransaction: async ({ tranId }) => ({
        status: { code: "00", tran_id: tranId, message: "Success!" },
        data: { tran_id: tranId, payment_status: "DECLINED", payment_status_code: 3 },
      }),
    },
  });
  assert.equal(declinedVerify.statusCode, 200);
  assert.equal(declinedVerify.payload.outcome, "DECLINED");

  const txB1Check = await pg.verifyPool.query(
    "SELECT status FROM payment_transactions WHERE tran_id = $1",
    [tranIdB1]
  );
  assert.equal(txB1Check.rows[0].status, "DECLINED", "Provider-confirmed DECLINED MUST be persisted");

  const initB2 = await initiateDineInKhqrPayment({
    pool: pg.poolA,
    orderId: orderB.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient(),
  });
  assert.equal(initB2.ok, true);
  assert.equal(initB2.payload.reused, false, "MUST NOT re-offer declined QR; MUST start a fresh attempt");
  assert.notEqual(initB2.payload.payment.tranId, tranIdB1);
});

test("F2 R2 (Disposable PG 18): Genuine $12 verified KHQR sale remains $12 collected after cancellation with no payout (open shift + closing snapshot), while excess KHQR is excluded", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const manager = { id: 51, role: "store_manager", email: "manager.central@opulent.com", assigned_location_id: 1 };

  const shiftRes = await openCashierShift({
    pool: pg.poolA,
    actor: cashier,
    branchName: "Murakami Central",
    openingFloat: 50,
  });
  const shiftId = shiftRes.shift.id;

  // Order 1: $12.00 verified KHQR sale, later Cancelled with NO payout
  const khqrOrder = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-R2-12", total: 12.0 });
  const aba12 = makeApprovedAbaClient({ amount: 12.0, apv: "APV_R2_12" });
  const init12 = await initiateDineInKhqrPayment({
    pool: pg.poolA,
    orderId: khqrOrder.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: aba12,
  });
  const verify12 = await verifyDineInKhqrPayment({
    pool: pg.poolA,
    orderId: khqrOrder.id,
    tranId: init12.payload.payment.tranId,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: aba12,
  });
  assert.equal(verify12.statusCode, 200);
  assert.equal(verify12.payload.paid, true);

  const cancelRes = await cancelOrderWithTracking({
    pool: pg.poolA,
    orderId: khqrOrder.id,
    actor: manager,
    reason: "Customer cancelled after paying KHQR; payout pending",
  });
  assert.equal(cancelRes.ok, true);

  // Order 2: $11.00 Cash sale + late $11.00 excess KHQR (excluded from KHQR sales)
  const cashOrder = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-R2-11", total: 11.0 });
  await settleDineInCashOrder({
    pool: pg.poolA,
    orderId: cashOrder.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  const lateTranId = `SS${cashOrder.id}R2EXCESS01`;
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', $2, $3, 11.00, 'USD', 'PENDING')`,
    [cashOrder.id, lateTranId, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  const lateVerify = await verifyDineInKhqrPayment({
    pool: pg.poolA,
    orderId: cashOrder.id,
    tranId: lateTranId,
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_R2_EXCESS" }),
  });
  assert.equal(lateVerify.statusCode, 409);

  // Verify OPEN shift totals via independent connection
  const openReport = await getShiftClosingReport({ pool: pg.verifyPool, shiftId, actor: cashier });
  assert.equal(openReport.liveTotals.primary.cashSales, "11.00");
  assert.equal(
    openReport.liveTotals.primary.khqr.verifiedSales,
    "12.00",
    "Open shift MUST preserve $12 genuine KHQR collection after cancellation (no payout) and exclude $11 excess KHQR"
  );

  // Close shift and verify CLOSING SNAPSHOT agrees
  const closeRes = await closeCashierShift({
    pool: pg.poolA,
    shiftId,
    actor: cashier,
    countedCash: 61,
  });
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.closingReport.cashSales, "11.00");
  assert.equal(
    closeRes.closingReport.khqr.verifiedSales,
    "12.00",
    "Closing snapshot MUST preserve $12 genuine KHQR collection after cancellation and exclude $11 excess KHQR"
  );
});

test("F2 R3 (Disposable PG 18): Returning $11 excess payment preserves $11 Cash sale & receipt, $0 sales refunds, 1 traceable excess payout, $0 liability, and updates drawer when paid in Cash", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const manager = { id: 51, role: "store_manager", email: "manager.central@opulent.com", assigned_location_id: 1 };

  const shiftRes = await openCashierShift({
    pool: pg.poolA,
    actor: cashier,
    branchName: "Murakami Central",
    openingFloat: 50,
  });
  const shiftId = shiftRes.shift.id;
  const drawerId = shiftRes.shift.drawer_id;

  const order = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-R3-11", total: 11.0 });
  const cashRes = await settleDineInCashOrder({
    pool: pg.poolA,
    orderId: order.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  assert.equal(cashRes.ok, true);

  const lateTranId = `SS${order.id}R3EXCESS11`;
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', $2, $3, 11.00, 'USD', 'PENDING')`,
    [order.id, lateTranId, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );

  const lateRes = await verifyDineInKhqrPayment({
    pool: pg.poolA,
    orderId: order.id,
    tranId: lateTranId,
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_R3_11" }),
  });
  assert.equal(lateRes.statusCode, 409);
  const caseId = lateRes.payload.excessPaymentLiability.id;

  // Approve and return the $11 excess payment via CASH from the active drawer
  const approveRes = await approveRefundCase({
    pool: pg.poolA,
    refundCaseId: caseId,
    actor: manager,
  });
  assert.equal(approveRes.ok, true);

  const completeRes = await completeRefundCase({
    pool: pg.poolA,
    refundCaseId: caseId,
    actor: cashier,
    refundMethod: "CASH",
    confirmationReference: "CASH-EXCESS-RET-001",
    cashDrawerId: drawerId,
    evidenceNote: "Returned duplicate $11 KHQR in cash to guest at table",
  });
  assert.equal(completeRes.ok, true);

  // Verify via independent connection:
  // 1) Genuine $11 Cash sale & original Cash receipt preserved (order NOT marked Refunded!)
  const ordCheck = await pg.verifyPool.query(
    "SELECT status, payment_status, payment_method FROM orders WHERE id = $1",
    [order.id]
  );
  const receipts = await pg.verifyPool.query(
    "SELECT receipt_number, payment_method, total_amount FROM customer_receipts WHERE order_id = $1",
    [order.id]
  );
  assert.equal(ordCheck.rows[0].status, "Preparing", "Returning excess payment MUST NOT mark genuine Cash sale as Refunded");
  assert.equal(ordCheck.rows[0].payment_status, "PAID");
  assert.equal(ordCheck.rows[0].payment_method, "Cash");
  assert.equal(receipts.rows.length, 1);
  assert.equal(receipts.rows[0].payment_method, "Cash");
  assert.equal(Number(receipts.rows[0].total_amount).toFixed(2), "11.00");

  // 2) $0 outstanding liability on refund_cases
  const caseCheck = await pg.verifyPool.query(
    "SELECT status, case_type, amount_owed, refunded_amount FROM refund_cases WHERE id = $1",
    [caseId]
  );
  assert.equal(caseCheck.rows[0].status, "COMPLETED");
  assert.equal(caseCheck.rows[0].case_type, "EXCESS_PAYMENT");
  assert.equal(Number(caseCheck.rows[0].amount_owed).toFixed(2), "0.00");
  assert.equal(Number(caseCheck.rows[0].refunded_amount).toFixed(2), "11.00");

  // 3) Shift totals: $11 gross Cash sales, $0 sales refunds, 1 traceable $11 Cash excess payout, expectedCash = $50.00
  const shiftReport = await getShiftClosingReport({ pool: pg.verifyPool, shiftId, actor: cashier });
  assert.equal(shiftReport.liveTotals.primary.cashSales, "11.00");
  assert.equal(shiftReport.liveTotals.primary.khqr.verifiedSales, "0.00");
  assert.equal(shiftReport.liveTotals.primary.cashRefunds, "0.00", "Excess return MUST NOT count as sales refund");
  assert.equal(shiftReport.liveTotals.primary.khqr.refunds, "0.00");
  assert.equal(shiftReport.liveTotals.primary.excessPayouts.total, "11.00");
  assert.equal(shiftReport.liveTotals.primary.excessPayouts.cash, "11.00");
  assert.equal(shiftReport.liveTotals.primary.entries.excessPayouts.length, 1);
  assert.equal(
    shiftReport.liveTotals.primary.expectedCash,
    "50.00",
    "Cash excess payout MUST reduce expected drawer cash ($50 float + $11 cash sale - $11 cash excess return = $50.00)"
  );
});

test("F2 R4-R7 (Disposable PG 18): Callback preserves duplicate outcome & case ID, actual tender named in already-settled messages, ineligible unpaid order keeps actual status, and post-close excess approval labeled with liability ref", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };

  // R5: Ineligible unpaid cancelled table returns actual status (Cancelled / UNPAID)
  const cancelledOrder = await seedDineInTableOrder(pg.poolA, {
    status: "Cancelled",
    paymentStatus: "UNPAID",
    paymentMethod: "Unpaid",
    tableNumber: "T-R5-UNPAID",
  });
  const cancelledCash = await settleDineInCashOrder({
    pool: pg.poolA,
    orderId: cancelledOrder.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  assert.equal(cancelledCash.statusCode, 409);
  assert.equal(cancelledCash.orderStatus, "Cancelled");
  assert.equal(cancelledCash.paymentStatus, "UNPAID");

  // Open shift, settle an $11 table with Cash, seed a PENDING KHQR created during the shift, then CLOSE the shift
  const shiftRes = await openCashierShift({
    pool: pg.poolA,
    actor: cashier,
    branchName: "Murakami Central",
    openingFloat: 50,
  });
  const shiftId = shiftRes.shift.id;

  const order = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-R6-R7", total: 11.0 });
  await settleDineInCashOrder({
    pool: pg.poolA,
    orderId: order.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  const lateTranId = `SS${order.id}R6POSTCLOSE`;
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', $2, $3, 11.00, 'USD', 'PENDING')`,
    [order.id, lateTranId, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );

  // Close shift BEFORE late KHQR approval arrives
  const closeRes = await closeCashierShift({
    pool: pg.poolA,
    shiftId,
    actor: cashier,
    countedCash: 61,
  });
  assert.equal(closeRes.ok, true);

  // R7a: Invoke handleAbaCallback directly to confirm post-close duplicate KHQR
  let callbackStatus = null;
  let callbackBody = null;
  const mockReq = {
    pool: pg.poolA,
    body: { tran_id: lateTranId },
    query: {},
    ip: "127.0.0.1",
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_R6_POSTCLOSE" }),
  };
  const mockRes = {
    status(code) {
      callbackStatus = code;
      return this;
    },
    json(payload) {
      callbackBody = payload;
      return this;
    },
  };
  await handleAbaCallback(mockReq, mockRes);

  assert.equal(callbackStatus, 200);
  assert.equal(callbackBody.received, true);
  assert.equal(callbackBody.outcome, "DUPLICATE_PAYMENT", "Callback MUST preserve duplicate outcome");
  assert.equal(callbackBody.duplicatePaymentDetected, true);
  assert.equal(callbackBody.needsReconciliation, true);
  assert.ok(callbackBody.refundCaseId > 0, "Callback MUST preserve reconciliation case ID");

  // R7b: Both Cash retry and KHQR retry MUST name actual settling tender ('Cash'), NOT 'ABA_KHQR'
  const secondCash = await settleDineInCashOrder({
    pool: pg.poolB,
    orderId: order.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  assert.equal(secondCash.statusCode, 409);
  assert.equal(secondCash.paymentMethod, "Cash");
  assert.match(secondCash.error, /Cash/i);
  assert.doesNotMatch(secondCash.error, /ABA_KHQR/i);

  const secondKhqr = await initiateDineInKhqrPayment({
    pool: pg.poolB,
    orderId: order.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient(),
  });
  assert.equal(secondKhqr.statusCode, 409);
  assert.equal(secondKhqr.paymentMethod, "Cash");
  assert.match(secondKhqr.error, /Cash/i);

  // R6: Post-close reconciliation MUST label the excess approval with its liability reference
  const postCloseReport = await getShiftClosingReport({ pool: pg.verifyPool, shiftId, actor: cashier });
  assert.equal(postCloseReport.status, "CLOSED");
  assert.equal(postCloseReport.postCloseReconciliation.lateKhqrApprovals.length, 1);
  const lateEntry = postCloseReport.postCloseReconciliation.lateKhqrApprovals[0];
  assert.equal(lateEntry.isExcessPayment, true);
  assert.equal(lateEntry.classification, "EXCESS_PAYMENT");
  assert.equal(lateEntry.liabilityCaseId, callbackBody.refundCaseId);
  assert.equal(lateEntry.liabilityReference, `REFUND-CASE-${callbackBody.refundCaseId}`);
});

test("F2 D-F2-1 (Disposable PG 18): Migration 011 is idempotent on a seeded database with existing cases, approvals, and payouts, preserving IDs, balances, and links", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const manager = { id: 51, role: "store_manager", email: "manager.central@opulent.com", assigned_location_id: 1 };

  const order = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-MIG-011", total: 11.0 });
  await settleDineInCashOrder({ pool: pg.poolA, orderId: order.id, actor: cashier, confirmCashReceived: true });

  const tranId = `SS${order.id}MIG011EXC`;
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', $2, $3, 11.00, 'USD', 'PENDING')`,
    [order.id, tranId, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  const late = await verifyDineInKhqrPayment({
    pool: pg.poolA,
    orderId: order.id,
    tranId,
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_MIG_011" }),
  });
  assert.equal(late.statusCode, 409);

  await approveRefundCase({ pool: pg.poolA, refundCaseId: late.payload.refundCaseId, actor: manager });
  await completeRefundCase({
    pool: pg.poolA,
    refundCaseId: late.payload.refundCaseId,
    actor: manager,
    refundMethod: "ABA_KHQR_EXTERNAL",
    confirmationReference: "EXT-MIG-011",
    evidenceNote: "External ABA transfer proof EXT-MIG-011",
  });

  const beforeCases = (await pg.verifyPool.query("SELECT id, order_id, case_type, status, amount_owed, refunded_amount, source_payment_transaction_id FROM refund_cases ORDER BY id")).rows;
  const beforePayouts = (await pg.verifyPool.query("SELECT id, refund_case_id, order_id, amount, payout_type FROM refund_payouts ORDER BY id")).rows;
  const beforeTx = (await pg.verifyPool.query("SELECT id, tran_id, status, classification, refund_case_id FROM payment_transactions ORDER BY id")).rows;

  // Rerun migration 010 and 011 on the populated database
  const mig010 = fs.readFileSync(path.join(REPO_ROOT, "database/migrations/010_excess_payment_classification.sql"), "utf8");
  const mig011 = fs.readFileSync(path.join(REPO_ROOT, "database/migrations/011_per_transaction_liabilities_and_approvals.sql"), "utf8");
  await pg.poolA.query(mig010);
  await pg.poolA.query(mig011);
  await pg.poolA.query(mig011);

  const afterCases = (await pg.verifyPool.query("SELECT id, order_id, case_type, status, amount_owed, refunded_amount, source_payment_transaction_id FROM refund_cases ORDER BY id")).rows;
  const afterPayouts = (await pg.verifyPool.query("SELECT id, refund_case_id, order_id, amount, payout_type FROM refund_payouts ORDER BY id")).rows;
  const afterTx = (await pg.verifyPool.query("SELECT id, tran_id, status, classification, refund_case_id FROM payment_transactions ORDER BY id")).rows;

  assert.deepEqual(afterCases, beforeCases);
  assert.deepEqual(afterPayouts, beforePayouts);
  assert.deepEqual(afterTx, beforeTx);

  // Verify required unique indexes exist
  const indexes = (
    await pg.verifyPool.query(
      `SELECT indexname FROM pg_indexes WHERE tablename IN ('refund_cases', 'payment_transactions')`
    )
  ).rows.map((r) => r.indexname);
  assert.ok(indexes.includes("idx_refund_cases_unique_excess_per_tran"));
  assert.ok(indexes.includes("idx_refund_cases_unique_excess_per_tx_id"));
  assert.ok(indexes.includes("idx_payment_tx_unique_pending_order"));
  assert.ok(indexes.includes("idx_payment_tx_unique_order_payment_approved"));
});

test("F2 D-F2-2 (Disposable PG 18): Cancelled Cash sale with existing $11 SALES_REFUND + late $11 KHQR produces TWO separate liabilities totaling $22 owed", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const actor = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  await openCashierShift({ pool: pg.poolA, actor, branchName: "Murakami Central", openingFloat: 50 });

  const order = await seedDineInTableOrder(pg.poolA, {
    status: "Preparing",
    paymentStatus: "UNPAID",
    paymentMethod: "Unpaid",
    tableNumber: "D3",
    total: 11,
  });
  const sale = await settleDineInCashOrder({ pool: pg.poolA, orderId: order.id, actor, confirmCashReceived: true });
  assert.equal(sale.ok, true);

  await pg.poolA.query("UPDATE orders SET status='Cancelled' WHERE id=$1", [order.id]);
  const salesCaseRes = await pg.poolA.query(
    `INSERT INTO refund_cases (order_id, branch, original_payment_method, original_paid_amount, amount_owed, reason)
     VALUES ($1, 'Murakami Central', 'Cash', 11, 11, 'Cancellation')
     RETURNING id`,
    [order.id]
  );
  const salesRefundCaseId = salesCaseRes.rows[0].id;

  const tranId = "LATEKHQR001";
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', $2, $3, 11, 'USD', 'PENDING')`,
    [order.id, tranId, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );

  const result = await verifyDineInKhqrPayment({
    pool: pg.poolB,
    orderId: order.id,
    tranId,
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11, apv: "APV" + tranId }),
  });
  assert.equal(result.statusCode, 409);
  assert.equal(result.payload.duplicatePaymentDetected, true);
  assert.notEqual(result.payload.refundCaseId, salesRefundCaseId, "Late KHQR MUST create its own EXCESS_PAYMENT case, not reuse Cash SALES_REFUND");

  const rows = (
    await pg.verifyPool.query(
      `SELECT count(*)::int AS approvals,
              count(distinct refund_case_id)::int AS linked_cases,
              MAX(refund_case_id) AS linked_case_id,
              sum(amount) AS received
       FROM payment_transactions
       WHERE order_id = $1 AND status = 'APPROVED'`,
      [order.id]
    )
  ).rows[0];
  const debt = (
    await pg.verifyPool.query(
      "SELECT count(*)::int AS liabilities, sum(amount_owed) AS owed FROM refund_cases WHERE order_id = $1",
      [order.id]
    )
  ).rows[0];

  assert.equal(rows.approvals, 1);
  assert.equal(rows.linked_cases, 1);
  assert.notEqual(Number(rows.linked_case_id), salesRefundCaseId);
  assert.equal(debt.liabilities, 2);
  assert.equal(Number(debt.owed), 22);
});

test("F2 D-F2-3 (Disposable PG 18): Two distinct late KHQR approvals after Cash, replayed concurrently on pools A/B and a fresh pool, produce 2 distinct liabilities and 1 Cash receipt", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const order = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-DF2-3", total: 11.0 });

  // Two previously expired KHQR attempts, then Cash settles the table
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES
       ($1, 'ABA_PAYWAY', 'abapay_khqr', 'DF23_TRAN_A', $2, 11.00, 'USD', 'EXPIRED'),
       ($1, 'ABA_PAYWAY', 'abapay_khqr', 'DF23_TRAN_B', $2, 11.00, 'USD', 'EXPIRED')`,
    [order.id, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );

  const cashRes = await settleDineInCashOrder({ pool: pg.poolA, orderId: order.id, actor: cashier, confirmCashReceived: true });
  assert.equal(cashRes.ok, true);

  // Concurrent callback + poll for TRAN_A
  const [a1, a2] = await Promise.all([
    verifyDineInKhqrPayment({
      pool: pg.poolA,
      orderId: order.id,
      tranId: "DF23_TRAN_A",
      actor: { id: "aba-callback", role: "system" },
      env: TEST_ABA_ENV,
      abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_DF23_A" }),
    }),
    verifyDineInKhqrPayment({
      pool: pg.poolB,
      orderId: order.id,
      tranId: "DF23_TRAN_A",
      actor: cashier,
      env: TEST_ABA_ENV,
      abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_DF23_A" }),
    }),
  ]);
  assert.equal(a1.statusCode, 409);
  assert.equal(a2.statusCode, 409);

  // Concurrent callback + poll for TRAN_B
  const [b1, b2] = await Promise.all([
    verifyDineInKhqrPayment({
      pool: pg.poolA,
      orderId: order.id,
      tranId: "DF23_TRAN_B",
      actor: { id: "aba-callback", role: "system" },
      env: TEST_ABA_ENV,
      abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_DF23_B" }),
    }),
    verifyDineInKhqrPayment({
      pool: pg.poolB,
      orderId: order.id,
      tranId: "DF23_TRAN_B",
      actor: cashier,
      env: TEST_ABA_ENV,
      abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_DF23_B" }),
    }),
  ]);
  assert.equal(b1.statusCode, 409);
  assert.equal(b2.statusCode, 409);
  assert.notEqual(a1.payload.refundCaseId, b1.payload.refundCaseId);

  // Fresh pool replay simulating process restart
  const freshPool = new Pool({ host: "127.0.0.1", port: pg.port, user: "postgres", database: "postgres" });
  t.after(async () => freshPool.end().catch(() => {}));

  const replayA = await verifyDineInKhqrPayment({
    pool: freshPool,
    orderId: order.id,
    tranId: "DF23_TRAN_A",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_DF23_A" }),
  });
  const replayB = await verifyDineInKhqrPayment({
    pool: freshPool,
    orderId: order.id,
    tranId: "DF23_TRAN_B",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_DF23_B" }),
  });
  assert.equal(replayA.statusCode, 409);
  assert.equal(replayB.statusCode, 409);

  const txSummary = (
    await pg.verifyPool.query(
      "SELECT COUNT(*)::int AS approvals, COUNT(DISTINCT refund_case_id)::int AS distinct_cases FROM payment_transactions WHERE order_id = $1 AND status = 'APPROVED'",
      [order.id]
    )
  ).rows[0];
  const caseSummary = (
    await pg.verifyPool.query(
      "SELECT COUNT(*)::int AS cnt, SUM(amount_owed) AS total_owed FROM refund_cases WHERE order_id = $1 AND case_type = 'EXCESS_PAYMENT'",
      [order.id]
    )
  ).rows[0];
  const receiptCount = (
    await pg.verifyPool.query("SELECT COUNT(*)::int AS cnt FROM customer_receipts WHERE order_id = $1", [order.id])
  ).rows[0].cnt;

  assert.equal(txSummary.approvals, 2);
  assert.equal(txSummary.distinct_cases, 2);
  assert.equal(caseSummary.cnt, 2);
  assert.equal(Number(caseSummary.total_owed), 22);
  assert.equal(receiptCount, 1);
});

test("F2 D-F2-4 & D-F2-5 & D-F2-6 (Disposable PG 18): KHQR settles first + second distinct KHQR approval -> 409 reconciliation, 2 APPROVED tx, 1 receipt, 1 excess liability; shift close + independent per-case completion", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const manager = { id: 51, role: "store_manager", email: "manager.central@opulent.com", assigned_location_id: 1 };

  const shiftRes = await openCashierShift({ pool: pg.poolA, actor: cashier, branchName: "Murakami Central", openingFloat: 50 });
  const shiftId = shiftRes.shift.id;

  const order = await seedDineInTableOrder(pg.poolA, { tableNumber: "T-DF2-456", total: 11.0 });

  // Previous expired QR attempt #1, then fresh QR #2 settles the order
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', 'DF24_EXPIRED_1', $2, 11.00, 'USD', 'EXPIRED')`,
    [order.id, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  const init2 = await initiateDineInKhqrPayment({
    pool: pg.poolA,
    orderId: order.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_DF24_WIN" }),
  });
  const winningTranId = init2.payload.payment.tranId;
  const settleKhqr = await verifyDineInKhqrPayment({
    pool: pg.poolA,
    orderId: order.id,
    tranId: winningTranId,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_DF24_WIN" }),
  });
  assert.equal(settleKhqr.statusCode, 200);
  assert.equal(settleKhqr.payload.paid, true);

  // Now the previously expired QR #1 receives a late verified ABA approval!
  const lateSecondKhqr = await verifyDineInKhqrPayment({
    pool: pg.poolB,
    orderId: order.id,
    tranId: "DF24_EXPIRED_1",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_DF24_LATE" }),
  });
  assert.equal(lateSecondKhqr.statusCode, 409);
  assert.equal(lateSecondKhqr.payload.duplicatePaymentDetected, true);
  assert.equal(lateSecondKhqr.payload.needsReconciliation, true);
  const excessCaseId = lateSecondKhqr.payload.refundCaseId;
  assert.ok(excessCaseId > 0);

  // Also test R7b for KHQR-first: retrying Cash and KHQR both name 'ABA_KHQR'
  const cashRetry = await settleDineInCashOrder({ pool: pg.poolB, orderId: order.id, actor: cashier, confirmCashReceived: true });
  assert.equal(cashRetry.statusCode, 409);
  assert.equal(cashRetry.paymentMethod, "ABA_KHQR");
  assert.match(cashRetry.error, /ABA_KHQR/i);

  const khqrRetry = await initiateDineInKhqrPayment({
    pool: pg.poolB,
    orderId: order.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient(),
  });
  assert.equal(khqrRetry.statusCode, 409);
  assert.equal(khqrRetry.paymentMethod, "ABA_KHQR");
  assert.match(khqrRetry.error, /ABA_KHQR/i);

  // Verify 2 APPROVED tx rows, 1 receipt (for winningTranId), 1 EXCESS_PAYMENT liability (for DF24_EXPIRED_1)
  const txRows = (
    await pg.verifyPool.query(
      "SELECT tran_id, status, classification, refund_case_id FROM payment_transactions WHERE order_id = $1 ORDER BY id",
      [order.id]
    )
  ).rows;
  assert.equal(txRows.length, 2);
  assert.equal(txRows[0].tran_id, "DF24_EXPIRED_1");
  assert.equal(txRows[0].status, "APPROVED");
  assert.equal(txRows[0].classification, "EXCESS_PAYMENT");
  assert.equal(txRows[0].refund_case_id, excessCaseId);
  assert.equal(txRows[1].tran_id, winningTranId);
  assert.equal(txRows[1].status, "APPROVED");
  assert.equal(txRows[1].classification, "ORDER_PAYMENT");
  assert.equal(txRows[1].refund_case_id, null);

  const receipts = (await pg.verifyPool.query("SELECT tran_id, payment_method FROM customer_receipts WHERE order_id = $1", [order.id])).rows;
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].tran_id, winningTranId);

  // D-F2-6: Seed an unrelated $11 SALES_REFUND payout on the SAME order, then complete ONLY the EXCESS_PAYMENT case!
  const unrelatedSalesCase = (
    await pg.poolA.query(
      `INSERT INTO refund_cases (order_id, branch, original_payment_method, original_paid_amount, amount_owed, refunded_amount, status, case_type, reason)
       VALUES ($1, 'Murakami Central', 'ABA_KHQR', 11.00, 0.00, 11.00, 'COMPLETED', 'SALES_REFUND', 'Unrelated sales refund')
       RETURNING id`,
      [order.id]
    )
  ).rows[0].id;
  await pg.poolA.query(
    `INSERT INTO refund_payouts (refund_case_id, order_id, branch, amount, currency, refund_method, confirmation_reference, operator_id, operator_role, payout_type)
     VALUES ($1, $2, 'Murakami Central', 11.00, 'USD', 'ABA_KHQR_EXTERNAL', 'SALES-REF-001', '51', 'store_manager', 'SALES_REFUND')`,
    [unrelatedSalesCase, order.id]
  );

  // Completing the EXCESS_PAYMENT case MUST succeed (per-case payout cap, NOT blocked by unrelated sales payout!)
  const approveExcess = await approveRefundCase({ pool: pg.poolA, refundCaseId: excessCaseId, actor: manager });
  assert.equal(approveExcess.ok, true);
  const completeExcess = await completeRefundCase({
    pool: pg.poolA,
    refundCaseId: excessCaseId,
    actor: manager,
    refundMethod: "ABA_KHQR_EXTERNAL",
    confirmationReference: "EXCESS-RET-DF26",
    evidenceNote: "External ABA transfer proof EXCESS-RET-DF26",
  });
  assert.equal(completeExcess.ok, true, "Per-case payout cap MUST allow completing EXCESS_PAYMENT despite unrelated SALES_REFUND payout on same order");

  // D-F2-5: Shift close reports $11.00 gross KHQR sales and $11.00 excess payout separately
  const closeRes = await closeCashierShift({ pool: pg.poolA, shiftId, actor: cashier, countedCash: 50 });
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.closingReport.khqr.verifiedSales, "11.00");
  assert.equal(closeRes.closingReport.excessPayouts.total, "11.00");
});

test("F2 Audit #2 (Disposable PG 18): Real pre-011 upgrade on populated data, then rerun full 001-011 sequence TWICE with 2 approved payments on one order", async (t) => {
  // Start strictly at pre-011 schema (migrations 001..010 ONLY)
  const pg = await createDisposablePgCluster({ maxMigration: "010_excess_payment_classification.sql" });
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };

  // Confirm pre-011 constraints exist before upgrade
  const preIdx = (
    await pg.verifyPool.query(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'payment_transactions' AND indexname = 'idx_payment_tx_unique_active_order'"
    )
  ).rows;
  assert.equal(preIdx.length, 1, "Pre-011 schema must start with legacy idx_payment_tx_unique_active_order");

  // Seed populated pre-011 records: Order A (Cash + SALES_REFUND), Order B (Cash + EXCESS_PAYMENT + APPROVED tx + payout)
  const orderA = await seedDineInTableOrder(pg.poolA, { tableNumber: "PRE011-A", total: 11.0 });
  await settleDineInCashOrder({ pool: pg.poolA, orderId: orderA.id, actor: cashier, confirmCashReceived: true });
  await pg.poolA.query("UPDATE orders SET status = 'Cancelled' WHERE id = $1", [orderA.id]);
  const preCaseA = (
    await pg.poolA.query(
      `INSERT INTO refund_cases (order_id, branch, original_payment_method, original_paid_amount, amount_owed, status, case_type, reason)
       VALUES ($1, 'Murakami Central', 'Cash', 11.00, 11.00, 'REFUND_REQUIRED', 'SALES_REFUND', 'Pre-011 cancellation')
       RETURNING id`,
      [orderA.id]
    )
  ).rows[0].id;

  const orderB = await seedDineInTableOrder(pg.poolA, { tableNumber: "PRE011-B", total: 11.0 });
  await settleDineInCashOrder({ pool: pg.poolA, orderId: orderB.id, actor: cashier, confirmCashReceived: true });
  const preCaseB = (
    await pg.poolA.query(
      `INSERT INTO refund_cases (order_id, branch, original_payment_method, original_tran_id, original_apv, original_paid_amount, amount_owed, refunded_amount, status, case_type, reason)
       VALUES ($1, 'Murakami Central', 'ABA_KHQR', 'PRE011_TRAN_B', 'APV_PRE_B', 11.00, 0.00, 11.00, 'COMPLETED', 'EXCESS_PAYMENT', 'Pre-011 excess')
       RETURNING id`,
      [orderB.id]
    )
  ).rows[0].id;
  const preTxB = (
    await pg.poolA.query(
      `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status, classification, refund_case_id, apv, verified_at)
       VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', 'PRE011_TRAN_B', $2, 11.00, 'USD', 'APPROVED', 'EXCESS_PAYMENT', $3, 'APV_PRE_B', NOW())
       RETURNING id`,
      [orderB.id, TEST_ABA_ENV.ABA_MERCHANT_ID, preCaseB]
    )
  ).rows[0].id;
  const prePayoutB = (
    await pg.poolA.query(
      `INSERT INTO refund_payouts (refund_case_id, order_id, branch, amount, currency, refund_method, confirmation_reference, operator_id, operator_role, payout_type)
       VALUES ($1, $2, 'Murakami Central', 11.00, 'USD', 'ABA_KHQR_EXTERNAL', 'PRE011-PAY-B', '51', 'store_manager', 'EXCESS_PAYMENT_RETURN')
       RETURNING id`,
      [preCaseB, orderB.id]
    )
  ).rows[0].id;

  // Apply migration 011 on the populated pre-011 database
  const mig011Sql = fs.readFileSync(
    path.join(REPO_ROOT, "database/migrations/011_per_transaction_liabilities_and_approvals.sql"),
    "utf8"
  );
  await pg.poolA.query(mig011Sql);

  // Verify backfill linked preCaseB -> preTxB and preserved all IDs & balances
  const backfilledB = (
    await pg.verifyPool.query(
      "SELECT id, case_type, amount_owed, refunded_amount, source_payment_transaction_id FROM refund_cases WHERE id = $1",
      [preCaseB]
    )
  ).rows[0];
  assert.equal(backfilledB.source_payment_transaction_id, preTxB);
  assert.equal(Number(backfilledB.refunded_amount).toFixed(2), "11.00");

  // Now create Order C with TWO APPROVED payments on the same order (KHQR #1 + late KHQR #2)
  const orderC = await seedDineInTableOrder(pg.poolA, { tableNumber: "PRE011-C", total: 11.0 });
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', 'UPG_C_EXPIRED_1', $2, 11.00, 'USD', 'EXPIRED')`,
    [orderC.id, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  const initC2 = await initiateDineInKhqrPayment({
    pool: pg.poolA,
    orderId: orderC.id,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_C2" }),
  });
  await verifyDineInKhqrPayment({
    pool: pg.poolA,
    orderId: orderC.id,
    tranId: initC2.payload.payment.tranId,
    actor: cashier,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_C2" }),
  });
  const lateC1 = await verifyDineInKhqrPayment({
    pool: pg.poolB,
    orderId: orderC.id,
    tranId: "UPG_C_EXPIRED_1",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_C1_LATE" }),
  });
  assert.equal(lateC1.statusCode, 409);

  const snapCasesBefore = (await pg.verifyPool.query("SELECT id, order_id, case_type, amount_owed, refunded_amount, source_payment_transaction_id FROM refund_cases ORDER BY id")).rows;
  const snapPayoutsBefore = (await pg.verifyPool.query("SELECT id, refund_case_id, order_id, amount, payout_type FROM refund_payouts ORDER BY id")).rows;
  const snapTxBefore = (await pg.verifyPool.query("SELECT id, order_id, tran_id, status, classification, refund_case_id FROM payment_transactions ORDER BY id")).rows;

  // Rerun the ENTIRE sorted 001..011 migration sequence TWICE on the populated database with 2 APPROVED payments on Order C!
  const allMigrations = fs
    .readdirSync(path.join(REPO_ROOT, "database/migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (let pass = 1; pass <= 2; pass++) {
    for (const file of allMigrations) {
      const sql = fs.readFileSync(path.join(REPO_ROOT, "database/migrations", file), "utf8");
      await pg.poolA.query(sql);
    }
  }

  const snapCasesAfter = (await pg.verifyPool.query("SELECT id, order_id, case_type, amount_owed, refunded_amount, source_payment_transaction_id FROM refund_cases ORDER BY id")).rows;
  const snapPayoutsAfter = (await pg.verifyPool.query("SELECT id, refund_case_id, order_id, amount, payout_type FROM refund_payouts ORDER BY id")).rows;
  const snapTxAfter = (await pg.verifyPool.query("SELECT id, order_id, tran_id, status, classification, refund_case_id FROM payment_transactions ORDER BY id")).rows;

  assert.deepEqual(snapCasesAfter, snapCasesBefore);
  assert.deepEqual(snapPayoutsAfter, snapPayoutsBefore);
  assert.deepEqual(snapTxAfter, snapTxBefore);
  assert.equal(snapCasesAfter.find((c) => c.id === preCaseA).amount_owed, "11.00");
  assert.equal(snapPayoutsAfter.find((p) => p.id === prePayoutB).refund_case_id, preCaseB);

  // Confirm a 3rd distinct late KHQR approval on Order C still succeeds after the double 001-011 rerun
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', 'UPG_C_EXPIRED_3', $2, 11.00, 'USD', 'EXPIRED')`,
    [orderC.id, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  const lateC3 = await verifyDineInKhqrPayment({
    pool: pg.poolB,
    orderId: orderC.id,
    tranId: "UPG_C_EXPIRED_3",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_C3_LATE" }),
  });
  assert.equal(lateC3.statusCode, 409);
  assert.equal(lateC3.payload.duplicatePaymentDetected, true);
});

test("F2 Audit #3 & #4 (Disposable PG 18): Both cancellation orders retain Cash tender & receipt + separate KHQR ref/APV ($22 owed, replay +$0), explicit multi-case selection, customer status aggregation, and payout replay moves $0", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const manager = { id: 51, role: "store_manager", email: "manager.central@opulent.com", assigned_location_id: 1 };
  const shiftRes = await openCashierShift({ pool: pg.poolA, actor: cashier, branchName: "Murakami Central", openingFloat: 50 });
  const drawerId = shiftRes.shift.drawer_id;

  // === ORDER A: Cancel Cash sale BEFORE late KHQR ===
  const orderA = await seedDineInTableOrder(pg.poolA, { tableNumber: "ORD-CANCEL-FIRST", total: 11.0 });
  await settleDineInCashOrder({ pool: pg.poolA, orderId: orderA.id, actor: cashier, confirmCashReceived: true });
  const cancelA = await cancelOrderWithTracking({
    pool: pg.poolA,
    orderId: orderA.id,
    actor: manager,
    reason: "Guest cancelled after paying cash",
  });
  assert.equal(cancelA.ok, true);

  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', 'LATE_AFTER_CANCEL_A', $2, 11.00, 'USD', 'PENDING')`,
    [orderA.id, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  const lateA = await verifyDineInKhqrPayment({
    pool: pg.poolB,
    orderId: orderA.id,
    tranId: "LATE_AFTER_CANCEL_A",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_AFTER_A" }),
  });
  assert.equal(lateA.statusCode, 409);

  // Replay late approval -> adds $0
  const replayA = await verifyDineInKhqrPayment({
    pool: pg.poolB,
    orderId: orderA.id,
    tranId: "LATE_AFTER_CANCEL_A",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_AFTER_A" }),
  });
  assert.equal(replayA.statusCode, 409);

  const casesA = (await pg.verifyPool.query("SELECT * FROM refund_cases WHERE order_id = $1 ORDER BY id", [orderA.id])).rows;
  assert.equal(casesA.length, 2);
  const salesCaseA = casesA.find((c) => c.case_type === "SALES_REFUND");
  const excessCaseA = casesA.find((c) => c.case_type === "EXCESS_PAYMENT");
  assert.equal(salesCaseA.original_payment_method, "Cash");
  assert.equal(salesCaseA.original_tran_id, null);
  assert.equal(salesCaseA.original_apv, null);
  assert.equal(Number(salesCaseA.amount_owed).toFixed(2), "11.00");
  assert.equal(excessCaseA.original_payment_method, "ABA_KHQR");
  assert.equal(excessCaseA.original_tran_id, "LATE_AFTER_CANCEL_A");
  assert.equal(excessCaseA.original_apv, "APV_AFTER_A");
  assert.equal(Number(excessCaseA.amount_owed).toFixed(2), "11.00");
  assert.equal(Number(salesCaseA.amount_owed) + Number(excessCaseA.amount_owed), 22);

  // === ORDER B: Late KHQR arrives BEFORE Cash sale cancellation (reverse order!) ===
  const orderB = await seedDineInTableOrder(pg.poolA, { tableNumber: "ORD-LATE-FIRST", total: 11.0 });
  await settleDineInCashOrder({ pool: pg.poolA, orderId: orderB.id, actor: cashier, confirmCashReceived: true });
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', 'LATE_BEFORE_CANCEL_B', $2, 11.00, 'USD', 'PENDING')`,
    [orderB.id, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  const lateB = await verifyDineInKhqrPayment({
    pool: pg.poolB,
    orderId: orderB.id,
    tranId: "LATE_BEFORE_CANCEL_B",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_BEFORE_B" }),
  });
  assert.equal(lateB.statusCode, 409);

  const cancelB = await cancelOrderWithTracking({
    pool: pg.poolA,
    orderId: orderB.id,
    actor: manager,
    reason: "Guest cancelled after late KHQR arrived",
  });
  assert.equal(cancelB.ok, true);

  // Replay late approval on Order B -> adds $0
  await verifyDineInKhqrPayment({
    pool: pg.poolB,
    orderId: orderB.id,
    tranId: "LATE_BEFORE_CANCEL_B",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_BEFORE_B" }),
  });

  const casesB = (await pg.verifyPool.query("SELECT * FROM refund_cases WHERE order_id = $1 ORDER BY id", [orderB.id])).rows;
  assert.equal(casesB.length, 2);
  const salesCaseB = casesB.find((c) => c.case_type === "SALES_REFUND");
  const excessCaseB = casesB.find((c) => c.case_type === "EXCESS_PAYMENT");
  assert.equal(salesCaseB.original_payment_method, "Cash", "Reverse order: Cash cancellation MUST retain Cash tender, NOT ABA_KHQR");
  assert.equal(salesCaseB.original_tran_id, null, "Reverse order: Cash cancellation MUST NOT copy excess KHQR tran_id");
  assert.equal(salesCaseB.original_apv, null);
  assert.equal(excessCaseB.original_payment_method, "ABA_KHQR");
  assert.equal(excessCaseB.original_tran_id, "LATE_BEFORE_CANCEL_B");
  assert.equal(excessCaseB.original_apv, "APV_BEFORE_B");
  assert.equal(Number(salesCaseB.amount_owed) + Number(excessCaseB.amount_owed), 22);

  // Original Cash receipt preserved on both orders
  const receiptB = (await pg.verifyPool.query("SELECT payment_method, total_amount FROM customer_receipts WHERE order_id = $1", [orderB.id])).rows;
  assert.equal(receiptB.length, 1);
  assert.equal(receiptB[0].payment_method, "Cash");

  // === Audit #4: Ambiguous orderId-only selection rejected (409); explicit case selection, customer status, & payout replay ===
  const ambigApprove = await approveRefundCase({ pool: pg.poolA, orderId: orderB.id, actor: manager });
  assert.equal(ambigApprove.ok, false);
  assert.equal(ambigApprove.statusCode, 409);
  assert.equal(ambigApprove.code, "AMBIGUOUS_REFUND_CASE");

  const ambigComplete = await completeRefundCase({
    pool: pg.poolA,
    orderId: orderB.id,
    actor: manager,
    refundMethod: "ABA_KHQR_EXTERNAL",
    confirmationReference: "AMBIG-REF",
    evidenceNote: "Should be blocked",
  });
  assert.equal(ambigComplete.ok, false);
  assert.equal(ambigComplete.statusCode, 409);
  assert.equal(ambigComplete.code, "AMBIGUOUS_REFUND_CASE");

  // Customer refund status aggregates BOTH cases ($22.00 owed, PENDING)
  const custBefore = await getCustomerRefundStatus(pg.verifyPool, orderB.id);
  assert.equal(custBefore.status, "PENDING");
  assert.equal(custBefore.amountOwed, "22.00");
  assert.equal(custBefore.cases.length, 2);

  // Explicitly approve & complete ONLY excessCaseB
  const appExcess = await approveRefundCase({ pool: pg.poolA, refundCaseId: excessCaseB.id, actor: manager });
  assert.equal(appExcess.ok, true);
  const compExcess1 = await completeRefundCase({
    pool: pg.poolA,
    refundCaseId: excessCaseB.id,
    actor: manager,
    refundMethod: "ABA_KHQR_EXTERNAL",
    confirmationReference: "EXCESS-B-001",
    evidenceNote: "Bank transfer proof",
    idempotencyKey: "idem-excess-b-1",
  });
  assert.equal(compExcess1.ok, true);
  assert.equal(compExcess1.alreadyCompleted, false);

  // Replay payout (both with same idempotencyKey and without) -> moves $0, 0 extra payouts
  const compExcessReplay1 = await completeRefundCase({
    pool: pg.poolA,
    refundCaseId: excessCaseB.id,
    actor: manager,
    refundMethod: "ABA_KHQR_EXTERNAL",
    confirmationReference: "EXCESS-B-001",
    evidenceNote: "Bank transfer proof",
    idempotencyKey: "idem-excess-b-1",
  });
  assert.equal(compExcessReplay1.ok, true);
  assert.equal(compExcessReplay1.alreadyCompleted, true);

  const compExcessReplay2 = await completeRefundCase({
    pool: pg.poolA,
    refundCaseId: excessCaseB.id,
    actor: manager,
    refundMethod: "ABA_KHQR_EXTERNAL",
    confirmationReference: "EXCESS-B-002",
    evidenceNote: "Duplicate attempt without key",
  });
  assert.equal(compExcessReplay2.ok, true);
  assert.equal(compExcessReplay2.alreadyCompleted, true);

  const excessPayouts = (await pg.verifyPool.query("SELECT * FROM refund_payouts WHERE refund_case_id = $1", [excessCaseB.id])).rows;
  assert.equal(excessPayouts.length, 1, "Replaying payout MUST move $0 and create strictly 1 payout row");

  // Customer status now shows $11.00 still owed (salesCaseB still pending), $11.00 refunded
  const custMid = await getCustomerRefundStatus(pg.verifyPool, orderB.id);
  assert.equal(custMid.status, "PENDING");
  assert.equal(custMid.amountOwed, "11.00");
  assert.equal(custMid.refundedAmount, "11.00");

  // Now approve & complete Cash salesCaseB by caseType with default refundMethod (null) -> MUST default to CASH!
  const appSales = await approveRefundCase({ pool: pg.poolA, orderId: orderB.id, caseType: "SALES_REFUND", actor: manager });
  assert.equal(appSales.ok, true);
  const compSales = await completeRefundCase({
    pool: pg.poolA,
    orderId: orderB.id,
    caseType: "SALES_REFUND",
    actor: cashier,
    refundMethod: null,
    confirmationReference: "CASH-VOUCHER-B",
    cashDrawerId: drawerId,
  });
  assert.equal(compSales.ok, true);
  assert.equal(compSales.payout.refund_method, "CASH", "Cash cancellation refund MUST default to CASH payout method");

  const custDone = await getCustomerRefundStatus(pg.verifyPool, orderB.id);
  assert.equal(custDone.status, "COMPLETED");
  assert.equal(custDone.amountOwed, "0.00");
  assert.equal(custDone.refundedAmount, "22.00");
});

test("F2 Audit #5 (Disposable PG 18): Gross sales after shift close and post-close replay across TWO branches and TWO currencies (USD and KHR reported separately)", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashierCentral = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const cashierRiverside = { id: 53, role: "cashier", email: "cashier.riverside@opulent.com", assigned_location_id: 2 };

  const shiftCentral = (await openCashierShift({ pool: pg.poolA, actor: cashierCentral, branchName: "Murakami Central", openingFloat: 50 })).shift;
  const shiftRiverside = (await openCashierShift({ pool: pg.poolA, actor: cashierRiverside, branchName: "Murakami Riverside", openingFloat: 40 })).shift;

  // === Branch 1 (Murakami Central): $11 USD Cash + $11 late USD KHQR, AND 40,000 KHR Cash + 40,000 late KHR KHQR ===
  const cUsd = await seedDineInTableOrder(pg.poolA, { tableNumber: "C-USD", total: 11.0 });
  await settleDineInCashOrder({ pool: pg.poolA, orderId: cUsd.id, actor: cashierCentral, confirmCashReceived: true });
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', 'C_USD_EXCESS', $2, 11.00, 'USD', 'PENDING')`,
    [cUsd.id, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  await verifyDineInKhqrPayment({
    pool: pg.poolB,
    orderId: cUsd.id,
    tranId: "C_USD_EXCESS",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_C_USD" }),
  });

  // KHR Cash order at Murakami Central
  const cKhrId = (
    await pg.poolA.query(
      `INSERT INTO orders (user_id, total_price, payment_method, pickup_location, status, table_number, order_channel, payment_status, currency, fulfillment_type)
       VALUES (50, 40000.00, 'Unpaid', 'Murakami Central', 'Preparing', 'C-KHR', 'counter', 'UNPAID', 'KHR', 'dine_in')
       RETURNING id`
    )
  ).rows[0].id;
  await pg.poolA.query("INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, 1, 1, 40000.00)", [cKhrId]);
  await settleDineInCashOrder({ pool: pg.poolA, orderId: cKhrId, actor: cashierCentral, confirmCashReceived: true });
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', 'C_KHR_EXCESS', $2, 40000.00, 'KHR', 'PENDING')`,
    [cKhrId, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  await verifyDineInKhqrPayment({
    pool: pg.poolB,
    orderId: cKhrId,
    tranId: "C_KHR_EXCESS",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: {
      checkAbaTransaction: async ({ tranId }) => ({
        status: { code: "00", tran_id: tranId },
        data: { tran_id: tranId, payment_status: "APPROVED", payment_status_code: 0, original_amount: 40000, original_currency: "KHR", total_amount: 40000, payment_currency: "KHR", apv: "APV_C_KHR" },
      }),
    },
  });

  // === Branch 2 (Murakami Riverside): $15 USD KHQR + $15 excess USD KHQR, AND 60,000 KHR KHQR + 60,000 excess KHR KHQR ===
  const rUsdId = (
    await pg.poolA.query(
      `INSERT INTO orders (user_id, total_price, payment_method, pickup_location, status, table_number, order_channel, payment_status, currency, fulfillment_type)
       VALUES (53, 15.00, 'Unpaid', 'Murakami Riverside', 'Preparing', 'R-USD', 'counter', 'UNPAID', 'USD', 'dine_in')
       RETURNING id`
    )
  ).rows[0].id;
  await pg.poolA.query("INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, 1, 1, 15.00)", [rUsdId]);
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', 'R_USD_EXPIRED', $2, 15.00, 'USD', 'EXPIRED')`,
    [rUsdId, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  const rUsdInit = await initiateDineInKhqrPayment({
    pool: pg.poolA,
    orderId: rUsdId,
    actor: cashierRiverside,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 15.0, apv: "APV_R_USD_WIN" }),
  });
  await verifyDineInKhqrPayment({
    pool: pg.poolA,
    orderId: rUsdId,
    tranId: rUsdInit.payload.payment.tranId,
    actor: cashierRiverside,
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 15.0, apv: "APV_R_USD_WIN" }),
  });
  await verifyDineInKhqrPayment({
    pool: pg.poolB,
    orderId: rUsdId,
    tranId: "R_USD_EXPIRED",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 15.0, apv: "APV_R_USD_EXC" }),
  });

  const rKhrId = (
    await pg.poolA.query(
      `INSERT INTO orders (user_id, total_price, payment_method, pickup_location, status, table_number, order_channel, payment_status, currency, fulfillment_type)
       VALUES (53, 60000.00, 'Unpaid', 'Murakami Riverside', 'Preparing', 'R-KHR', 'counter', 'UNPAID', 'KHR', 'dine_in')
       RETURNING id`
    )
  ).rows[0].id;
  await pg.poolA.query("INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, 1, 1, 60000.00)", [rKhrId]);
  await pg.poolA.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES
       ($1, 'ABA_PAYWAY', 'abapay_khqr', 'R_KHR_WIN', $2, 60000.00, 'KHR', 'PENDING'),
       ($1, 'ABA_PAYWAY', 'abapay_khqr', 'R_KHR_EXCESS', $2, 60000.00, 'KHR', 'EXPIRED')`,
    [rKhrId, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  const khrAba = (apv) => ({
    checkAbaTransaction: async ({ tranId }) => ({
      status: { code: "00", tran_id: tranId },
      data: { tran_id: tranId, payment_status: "APPROVED", payment_status_code: 0, original_amount: 60000, original_currency: "KHR", total_amount: 60000, payment_currency: "KHR", apv },
    }),
  });
  await verifyDineInKhqrPayment({ pool: pg.poolA, orderId: rKhrId, tranId: "R_KHR_WIN", actor: cashierRiverside, env: TEST_ABA_ENV, abaClient: khrAba("APV_R_KHR_WIN") });
  await verifyDineInKhqrPayment({ pool: pg.poolB, orderId: rKhrId, tranId: "R_KHR_EXCESS", actor: { id: "aba-callback", role: "system" }, env: TEST_ABA_ENV, abaClient: khrAba("APV_R_KHR_EXC") });

  // Close BOTH shifts
  const closeCentral = await closeCashierShift({ pool: pg.poolA, shiftId: shiftCentral.id, actor: cashierCentral, countedCash: 61 });
  const closeRiverside = await closeCashierShift({ pool: pg.poolA, shiftId: shiftRiverside.id, actor: cashierRiverside, countedCash: 40 });
  assert.equal(closeCentral.ok, true);
  assert.equal(closeRiverside.ok, true);

  // Replay excess approvals AFTER shift close on both branches
  await verifyDineInKhqrPayment({ pool: pg.poolB, orderId: cUsd.id, tranId: "C_USD_EXCESS", actor: { id: "aba-callback", role: "system" }, env: TEST_ABA_ENV, abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_C_USD" }) });
  await verifyDineInKhqrPayment({ pool: pg.poolB, orderId: rKhrId, tranId: "R_KHR_EXCESS", actor: { id: "aba-callback", role: "system" }, env: TEST_ABA_ENV, abaClient: khrAba("APV_R_KHR_EXC") });

  // Verify immutable closing snapshots separately by branch AND by currency (USD vs KHR)
  const repCentral = await getShiftClosingReport({ pool: pg.verifyPool, shiftId: shiftCentral.id, actor: cashierCentral });
  const repRiverside = await getShiftClosingReport({ pool: pg.verifyPool, shiftId: shiftRiverside.id, actor: cashierRiverside });

  assert.equal(repCentral.closingSnapshot.byCurrency.USD.cashSales, "11.00");
  assert.equal(repCentral.closingSnapshot.byCurrency.USD.khqr.verifiedSales, "0.00");
  assert.equal(repCentral.closingSnapshot.byCurrency.KHR.cashSales, "40000.00");
  assert.equal(repCentral.closingSnapshot.byCurrency.KHR.khqr.verifiedSales, "0.00");

  assert.equal(repRiverside.closingSnapshot.byCurrency.USD.cashSales, "0.00");
  assert.equal(repRiverside.closingSnapshot.byCurrency.USD.khqr.verifiedSales, "15.00");
  assert.equal(repRiverside.closingSnapshot.byCurrency.KHR.cashSales, "0.00");
  assert.equal(repRiverside.closingSnapshot.byCurrency.KHR.khqr.verifiedSales, "60000.00");
});

