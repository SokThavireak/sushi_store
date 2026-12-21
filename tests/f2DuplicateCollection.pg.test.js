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

async function createDisposablePgCluster() {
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
      (52, 'manager.riverside@opulent.com', 'hash', 'store_manager', 2);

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

