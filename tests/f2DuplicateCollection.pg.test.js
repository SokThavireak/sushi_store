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
import { fetchBranchRefundQueue } from "../services/refundWorkflow.js";
import { getShiftClosingReport, openCashierShift } from "../services/shiftWorkflow.js";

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
