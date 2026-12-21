import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import ejs from "ejs";
import express from "express";
import pgPkg from "pg";
import adminController from "../controllers/adminController.js";
import {
  settleDineInCashOrder,
  verifyDineInKhqrPayment,
} from "../services/dineInWorkflow.js";
import {
  cancelOrderWithTracking,
  fetchBranchRefundQueue,
} from "../services/refundWorkflow.js";
import { openCashierShift } from "../services/shiftWorkflow.js";

const { Pool } = pgPkg;

const TEST_ABA_ENV = {
  ABA_MERCHANT_ID: "TEST_MERCHANT_001",
  ABA_API_KEY: "test_ephemeral_api_key_not_real",
  ABA_BASE_URL: "https://checkout-sandbox.payway.com.kh",
};

function findPgBinDir() {
  const candidates = [
    process.env.PG_BIN_DIR,
    "C:\\Program Files\\PostgreSQL\\18\\bin",
    "C:\\Program Files\\PostgreSQL\\17\\bin",
    "C:\\Program Files\\PostgreSQL\\16\\bin",
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "initdb.exe")) || fs.existsSync(path.join(dir, "initdb"))) {
      return dir;
    }
  }
  throw new Error("PostgreSQL binaries not found for disposable PG test");
}

function makeApprovedAbaClient({ amount = 11.0, apv = "APV_OK" } = {}) {
  return {
    async checkAbaTransaction({ tranId }) {
      return {
        status: { code: "00", tran_id: tranId },
        data: {
          payment_status_code: 0,
          payment_status: "APPROVED",
          original_amount: amount,
          original_currency: "USD",
          total_amount: amount,
          payment_currency: "USD",
          apv,
          tran_id: tranId,
        },
      };
    },
  };
}

async function createDisposablePgCluster() {
  const pgBin = findPgBinDir();
  const exe = (name) => path.join(pgBin, process.platform === "win32" ? `${name}.exe` : name);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sushi-f2-ui-pg-"));
  const logFile = path.join(dataDir, "postgres.log");
  const port = 15500 + Math.floor(Math.random() * 400);

  execFileSync(exe("initdb"), ["-D", dataDir, "-U", "postgres", "-A", "trust", "--encoding=UTF8", "--no-locale"], {
    stdio: "ignore",
  });
  execFileSync(exe("pg_ctl"), ["-D", dataDir, "-l", logFile, "-o", `-p ${port} -h 127.0.0.1`, "start"], {
    stdio: "ignore",
  });
  execFileSync(exe("createdb"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "sushi_f2_ui"], {
    stdio: "ignore",
  });

  const conn = { host: "127.0.0.1", port, user: "postgres", database: "sushi_f2_ui" };
  const pool = new Pool(conn);
  const verifyPool = new Pool(conn);

  await pool.query(`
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
      user_id INTEGER NULL REFERENCES users(id),
      total_price NUMERIC(12, 2) NOT NULL DEFAULT 0,
      status VARCHAR(50) NOT NULL DEFAULT 'Pending',
      payment_method VARCHAR(50) NOT NULL DEFAULT 'Unpaid',
      payment_status VARCHAR(30) DEFAULT 'UNPAID',
      order_type VARCHAR(30) DEFAULT 'dine_in',
      pickup_location VARCHAR(100) DEFAULT 'Murakami Central',
      table_number VARCHAR(30),
      paid_at TIMESTAMP NULL,
      currency VARCHAR(10) DEFAULT 'USD',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE order_items (
      id SERIAL PRIMARY KEY,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      product_id INTEGER NULL REFERENCES products(id),
      quantity INTEGER NOT NULL DEFAULT 1,
      price NUMERIC(12, 2) NOT NULL DEFAULT 0
    );
    CREATE TABLE stocks (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255),
      quantity NUMERIC(12, 2) DEFAULT 0,
      unit VARCHAR(50)
    );
    CREATE TABLE daily_inventory_logs (
      id SERIAL PRIMARY KEY,
      location_name VARCHAR(100),
      log_date DATE DEFAULT CURRENT_DATE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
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
    INSERT INTO locations (id, name, address) VALUES
      (1, 'Murakami Central', '123 Central Ave'),
      (2, 'Murakami Riverside', '456 River Rd');
    INSERT INTO users (id, email, role, assigned_location_id) VALUES
      (50, 'cashier.central@opulent.com', 'cashier', 1),
      (51, 'manager.central@opulent.com', 'store_manager', 1),
      (52, 'cashier.riverside@opulent.com', 'cashier', 2);
    INSERT INTO products (id, name, category, price) VALUES (1, 'Salmon Maki', 'Sushi', 11.00);
  `);

  const migrationFiles = fs
    .readdirSync(path.resolve("database/migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  for (const file of migrationFiles) {
    const sql = fs.readFileSync(path.resolve("database/migrations", file), "utf8");
    await pool.query(sql);
  }

  return {
    pool,
    verifyPool,
    migrationFiles,
    async cleanup() {
      await pool.end();
      await verifyPool.end();
      spawnSync(exe("pg_ctl"), ["-D", dataDir, "-m", "immediate", "stop"], { stdio: "ignore" });
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("F2 Primary $22 Case (PostgreSQL + Cashier Refund Queue UI): $11 cash cancelled + $11 late KHQR = $22 owed; replay stays $22; distinct 2nd KHQR adds separate collection without another sale", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const manager = { id: 51, role: "store_manager", email: "manager.central@opulent.com", assigned_location_id: 1 };

  await openCashierShift({ pool: pg.pool, actor: cashier, branchName: "Murakami Central", openingFloat: 50 });

  const orderRes = await pg.pool.query(
    `INSERT INTO orders (total_price, status, payment_method, payment_status, order_type, pickup_location, table_number, currency)
     VALUES (11.00, 'Preparing', 'Unpaid', 'UNPAID', 'dine_in', 'Murakami Central', 'D-22', 'USD')
     RETURNING *`
  );
  const order = orderRes.rows[0];
  await pg.pool.query(
    "INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, 1, 1, 11.00)",
    [order.id]
  );

  // 1. Customer pays $11 Cash
  const cashRes = await settleDineInCashOrder({
    pool: pg.pool,
    orderId: order.id,
    actor: cashier,
    confirmCashReceived: true,
  });
  assert.equal(cashRes.ok, true);

  // 2. Order is cancelled with $11 Cash refund still unpaid
  const cancelRes = await cancelOrderWithTracking({
    pool: pg.pool,
    orderId: order.id,
    reason: "Customer cancelled after cash payment",
    actor: manager,
  });
  assert.equal(cancelRes.ok, true);

  // 3. Distinct $11 KHQR payment settles late
  await pg.pool.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', 'LATEKHQR_22_A', $2, 11.00, 'USD', 'PENDING')`,
    [order.id, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  const late1 = await verifyDineInKhqrPayment({
    pool: pg.pool,
    orderId: order.id,
    tranId: "LATEKHQR_22_A",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_22_A" }),
  });
  assert.equal(late1.statusCode, 409);
  assert.equal(late1.payload.duplicatePaymentDetected, true);

  // Verify PostgreSQL totals: $22.00 owed ($11 SALES_REFUND Cash + $11 EXCESS_PAYMENT ABA_KHQR)
  const dbCases = (
    await pg.verifyPool.query(
      "SELECT id, case_type, original_payment_method, amount_owed FROM refund_cases WHERE order_id = $1 ORDER BY id ASC",
      [order.id]
    )
  ).rows;
  assert.equal(dbCases.length, 2);
  assert.equal(dbCases[0].case_type, "SALES_REFUND");
  assert.equal(Number(dbCases[0].amount_owed), 11);
  assert.equal(dbCases[1].case_type, "EXCESS_PAYMENT");
  assert.equal(Number(dbCases[1].amount_owed), 11);
  const dbTotalOwed = dbCases.reduce((sum, r) => sum + Number(r.amount_owed), 0);
  assert.equal(dbTotalOwed, 22);

  // Verify Cashier Refund Queue UI renders BOTH $11 amounts and Pending: 2 ($22.00)
  const queueData = await fetchBranchRefundQueue(pg.verifyPool, {}, cashier);
  assert.equal(queueData.summary.pendingCount, 2);
  assert.equal(queueData.summary.pendingAmount, "22.00");
  const renderedHtml = await ejs.renderFile(path.resolve("views/admin/orders/refunds.ejs"), {
    refundCases: queueData.refundCases,
    locations: queueData.locations,
    branchScopeName: queueData.branchScopeName,
    summary: queueData.summary,
  });
  assert.match(renderedHtml, /Pending:\s*2\s*\(\$22\.00\)/);
  assert.match(renderedHtml, /Cancellation Refund/);
  assert.match(renderedHtml, /Excess Collection/);
  assert.match(renderedHtml, /LATEKHQR_22_A/);

  // 4. Authenticated browser navigation: click actual Refund Queue link from orders.ejs modal -> GET /admin/refunds
  const app = express();
  app.set("view engine", "ejs");
  app.set("views", path.resolve("views"));
  let activeSessionUser = cashier;
  app.use((req, res, next) => {
    req.pool = pg.verifyPool;
    req.user = activeSessionUser;
    req.isAuthenticated = () => true;
    next();
  });
  app.use("/", adminController);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Execute actual orders.ejs script to obtain the duplicate warning modal link, then navigate to it
  const { sandbox: navSandbox, swalCalls: navSwals } = loadOrdersCashierScript({
    async fetchImpl(url) {
      if (url.includes("/api/staff/checkout/")) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { success: true, method: "ABA_KHQR", payment: { tranId: "LATEKHQR_22_A", qrImage: "" } };
          },
        };
      }
      return {
        ok: false,
        status: 409,
        async json() {
          return late1.payload;
        },
      };
    },
  });
  await navSandbox.processPayment(order.id, "ABA_KHQR", false);
  await new Promise((r) => setImmediate(r));
  const dupModal = navSwals.find((c) => c.title === "Duplicate KHQR Payment Received");
  assert.ok(dupModal, "Duplicate warning modal must render");
  const hrefMatch = dupModal.html.match(/href="([^"]+)"/);
  assert.ok(hrefMatch, "Duplicate warning modal must include a Refund Queue link");
  const clickedHref = hrefMatch[1];
  assert.equal(clickedHref, "/admin/refunds");

  // Click the actual link as authenticated Branch A cashier and verify destination URL + rendered $22 queue
  const navRes = await fetch(`${baseUrl}${clickedHref}`);
  assert.equal(navRes.status, 200, "Clicked Refund Queue link must return HTTP 200");
  assert.equal(new URL(navRes.url).pathname, "/admin/refunds", "Final URL must be /admin/refunds");
  const navHtml = await navRes.text();
  assert.match(navHtml, /Branch Refund Queue/);
  assert.match(navHtml, /Pending:\s*2\s*\(\$22\.00\)/);
  assert.match(navHtml, /Cancellation Refund/);
  assert.match(navHtml, /Excess Collection/);
  assert.match(navHtml, /LATEKHQR_22_A/);

  // Branch isolation check: Branch B cashier visiting /admin/refunds sees Pending: 0 ($0.00) and no Branch A cases
  activeSessionUser = { id: 52, role: "cashier", email: "cashier.riverside@opulent.com", assigned_location_id: 2 };
  const otherBranchRes = await fetch(`${baseUrl}/admin/refunds`);
  assert.equal(otherBranchRes.status, 200);
  const otherBranchHtml = await otherBranchRes.text();
  assert.match(otherBranchHtml, /Pending:\s*0\s*\(\$0\.00\)/);
  assert.doesNotMatch(otherBranchHtml, /LATEKHQR_22_A/);
  activeSessionUser = cashier;

  // 5. Replay the SAME KHQR approval -> total MUST stay $22.00 in PG and Cashier UI
  const replay1 = await verifyDineInKhqrPayment({
    pool: pg.pool,
    orderId: order.id,
    tranId: "LATEKHQR_22_A",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_22_A" }),
  });
  assert.equal(replay1.statusCode, 409);
  const queueAfterReplay = await fetchBranchRefundQueue(pg.verifyPool, {}, cashier);
  assert.equal(queueAfterReplay.summary.pendingCount, 2);
  assert.equal(queueAfterReplay.summary.pendingAmount, "22.00");

  // 6. Genuinely distinct 2nd KHQR approval -> recorded as a separate collection without creating another sale
  await pg.pool.query(
    `INSERT INTO payment_transactions (order_id, provider, payment_option, tran_id, merchant_id, amount, currency, status)
     VALUES ($1, 'ABA_PAYWAY', 'abapay_khqr', 'LATEKHQR_22_B', $2, 11.00, 'USD', 'EXPIRED')`,
    [order.id, TEST_ABA_ENV.ABA_MERCHANT_ID]
  );
  const late2 = await verifyDineInKhqrPayment({
    pool: pg.pool,
    orderId: order.id,
    tranId: "LATEKHQR_22_B",
    actor: { id: "aba-callback", role: "system" },
    env: TEST_ABA_ENV,
    abaClient: makeApprovedAbaClient({ amount: 11.0, apv: "APV_22_B" }),
  });
  assert.equal(late2.statusCode, 409);
  assert.notEqual(late2.payload.refundCaseId, late1.payload.refundCaseId);

  const receiptsAfter = (await pg.verifyPool.query("SELECT * FROM customer_receipts WHERE order_id = $1", [order.id])).rows;
  assert.equal(receiptsAfter.length, 1, "No second sale/receipt may be created");
  const queueAfterDistinct = await fetchBranchRefundQueue(pg.verifyPool, {}, cashier);
  assert.equal(queueAfterDistinct.summary.pendingCount, 3);
  assert.equal(queueAfterDistinct.summary.pendingAmount, "33.00");

  // 7. Complete 001-011 migration rerun on already-upgraded DB with 2 distinct APPROVED payments on the same order
  const captureSnapshot = async () => ({
    payments: (
      await pg.verifyPool.query(
        "SELECT id, order_id, tran_id, status, classification, refund_case_id, amount::text FROM payment_transactions WHERE order_id = $1 ORDER BY id ASC",
        [order.id]
      )
    ).rows,
    receiptCount: Number(
      (await pg.verifyPool.query("SELECT count(*)::int AS c FROM customer_receipts WHERE order_id = $1", [order.id])).rows[0].c
    ),
    liabilities: (
      await pg.verifyPool.query(
        "SELECT id, order_id, case_type, original_payment_method, original_tran_id, amount_owed::text, status, source_payment_transaction_id FROM refund_cases WHERE order_id = $1 ORDER BY id ASC",
        [order.id]
      )
    ).rows,
  });

  const beforeRerun = await captureSnapshot();
  assert.equal(beforeRerun.payments.length, 2);
  assert.equal(beforeRerun.payments.filter((p) => p.status === "APPROVED").length, 2);
  assert.equal(beforeRerun.receiptCount, 1);
  assert.equal(beforeRerun.liabilities.length, 3);

  for (const file of pg.migrationFiles) {
    const sql = fs.readFileSync(path.resolve("database/migrations", file), "utf8");
    await pg.pool.query(sql);
  }

  const afterRerun = await captureSnapshot();
  assert.deepEqual(afterRerun, beforeRerun, "Full 001-011 rerun must preserve payment identities, sale count, and liabilities");
});

function loadOrdersCashierScript({ fetchImpl }) {
  const ejsSource = fs.readFileSync(path.resolve("views/admin/orders/orders.ejs"), "utf8");
  const scriptMatches = [...ejsSource.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const cashierScript = scriptMatches.map((m) => m[1]).find((s) => s.includes("async function processPayment"));
  assert.ok(cashierScript, "Expected cashier processPayment script in views/admin/orders/orders.ejs");

  const swalCalls = [];
  const clearedTimers = [];
  let nextTimerId = 1;
  const activeTimers = new Map();

  const sandbox = {
    console,
    Number,
    String,
    JSON,
    Promise,
    fetch: fetchImpl,
    setInterval(fn, ms) {
      const id = nextTimerId++;
      activeTimers.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      clearedTimers.push(id);
      activeTimers.delete(id);
    },
    document: {
      documentElement: { classList: { contains: () => false, toggle: () => {} } },
      getElementById: () => ({ textContent: "", addEventListener: () => {} }),
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    window: {
      location: { reload: () => {} },
      addEventListener: () => {},
    },
    Swal: {
      showLoading: () => {},
      fire(arg1, arg2, arg3) {
        const record = typeof arg1 === "object" ? arg1 : { title: arg1, text: arg2, icon: arg3 };
        swalCalls.push(record);
        return Promise.resolve({ isConfirmed: false, isDenied: false });
      },
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(cashierScript, sandbox);
  return { sandbox, swalCalls, activeTimers, clearedTimers };
}

test("F2 Browser / Cashier UI (R4, R1, R5, R7): duplicate stops polling with case ref + refund queue link; terminal QR recovery; ineligible 409; separate Cash and QR tender messages", async () => {
  // R4: Duplicate KHQR during polling stops interval, warns cashier with case ref & /admin/orders/refunds link
  {
    const { sandbox, swalCalls, activeTimers, clearedTimers } = loadOrdersCashierScript({
      async fetchImpl(url) {
        if (url.includes("/api/staff/checkout/")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                success: true,
                method: "ABA_KHQR",
                payment: { tranId: "SS1_DUP_UI", qrImage: "" },
              };
            },
          };
        }
        return {
          ok: false,
          status: 409,
          async json() {
            return {
              duplicatePaymentDetected: true,
              needsReconciliation: true,
              refundCaseId: 7,
              error: "Order #10 was already settled via Cash. Second settlement prevented; excess KHQR liability recorded for refund reconciliation.",
              payment: { tranId: "SS1_DUP_UI" },
              excessPaymentLiability: { id: 7, amountOwed: "11.00", currency: "USD" },
            };
          },
        };
      },
    });

    await sandbox.processPayment(10, "ABA_KHQR", false);
    await new Promise((r) => setImmediate(r));

    assert.equal(activeTimers.size, 0, "R4: QR polling timer must stop on duplicate payment");
    assert.ok(clearedTimers.length >= 1, "R4: clearInterval must be invoked");
    const warning = swalCalls.find((c) => c.title === "Duplicate KHQR Payment Received");
    assert.ok(warning, "R4: Cashier duplicate warning modal must appear");
    assert.match(warning.html, /REFUND-CASE-7/);
    assert.match(warning.html, /\$11\.00 USD/);
    assert.match(warning.html, /href="\/admin\/refunds"/);
    assert.match(warning.html, /already settled via Cash/);
  }

  // R1: Terminal EXPIRED and DECLINED QR responses stop polling and offer recovery
  for (const outcome of ["EXPIRED", "DECLINED"]) {
    const { sandbox, swalCalls, activeTimers } = loadOrdersCashierScript({
      async fetchImpl(url) {
        if (url.includes("/api/staff/checkout/")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return { success: true, method: "ABA_KHQR", payment: { tranId: "SS1_TERM", qrImage: "" } };
            },
          };
        }
        return {
          ok: false,
          status: 409,
          async json() {
            return { terminal: true, outcome, message: `QR ${outcome}. Switch to Cash or generate a fresh KHQR.` };
          },
        };
      },
    });
    await sandbox.processPayment(11, "ABA_KHQR", false);
    await new Promise((r) => setImmediate(r));
    assert.equal(activeTimers.size, 0, `R1: Polling must stop on ${outcome}`);
    const modal = swalCalls.find((c) => c.title === (outcome === "DECLINED" ? "ABA KHQR Declined" : "ABA KHQR Expired"));
    assert.ok(modal, `R1: Terminal ${outcome} modal must appear`);
  }

  // R5: Ineligible unpaid cancelled order 409 stops polling and shows Payment Not Eligible
  {
    const { sandbox, swalCalls, activeTimers } = loadOrdersCashierScript({
      async fetchImpl(url) {
        if (url.includes("/api/staff/checkout/")) {
          return {
            ok: true,
            status: 200,
            async json() {
              return { success: true, method: "ABA_KHQR", payment: { tranId: "SS1_CANCEL", qrImage: "" } };
            },
          };
        }
        return {
          ok: false,
          status: 409,
          async json() {
            return { error: "Cancelled order cannot be settled." };
          },
        };
      },
    });
    await sandbox.processPayment(12, "ABA_KHQR", false);
    await new Promise((r) => setImmediate(r));
    assert.equal(activeTimers.size, 0, "R5: Polling must stop on 409 ineligible");
    const modal = swalCalls.find((c) => c.title === "Payment Not Eligible");
    assert.ok(modal, "R5: Payment Not Eligible warning must appear");
  }

  // R7: Separate Cash-path and QR-path already-settled messages name the actual settling tender
  {
    // Cash attempt on ABA_KHQR-settled order
    const cashEnv = loadOrdersCashierScript({
      async fetchImpl() {
        return {
          ok: false,
          status: 409,
          async json() {
            return { error: "Order #13 was already settled via ABA_KHQR." };
          },
        };
      },
    });
    await cashEnv.sandbox.processPayment(13, "Cash", true);
    const cashNotice = cashEnv.swalCalls.find((c) => c.title === "Checkout Notice");
    assert.ok(cashNotice);
    assert.match(cashNotice.text, /ABA_KHQR/);

    // QR attempt on Cash-settled order
    const qrEnv = loadOrdersCashierScript({
      async fetchImpl() {
        return {
          ok: false,
          status: 409,
          async json() {
            return { error: "Order #14 was already settled via Cash." };
          },
        };
      },
    });
    await qrEnv.sandbox.processPayment(14, "ABA_KHQR", false);
    const qrNotice = qrEnv.swalCalls.find((c) => c.title === "Checkout Notice");
    assert.ok(qrNotice);
    assert.match(qrNotice.text, /Cash/);
  }
});
