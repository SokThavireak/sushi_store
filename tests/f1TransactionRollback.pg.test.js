import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { execFileSync } from "node:child_process";
import { Pool } from "pg";
import { settleDineInCashOrder } from "../services/dineInWorkflow.js";
import { confirmPaidOrderByCashier } from "../services/paymentWorkflow.js";

const REPO_ROOT = process.cwd();
const PG_BIN_CANDIDATES = [
  "C:\\Program Files\\PostgreSQL\\18\\bin",
  "C:\\Program Files\\PostgreSQL\\17\\bin",
  "C:\\Program Files\\PostgreSQL\\16\\bin",
];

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

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sushi-f1-pg-"));
  const port = await getFreePort();
  const logFile = path.join(dataDir, "postgres.log");

  execFileSync(path.join(pgBin, "initdb.exe"), ["-D", dataDir, "-U", "postgres", "-A", "trust", "--encoding=UTF8", "--no-locale"], {
    stdio: "pipe",
  });

  execFileSync(
    path.join(pgBin, "pg_ctl.exe"),
    ["-D", dataDir, "-l", logFile, "-o", `-p ${port} -h 127.0.0.1 -k ""`, "-w", "start"],
    { stdio: "ignore", timeout: 20000 }
  );

  const pool = new Pool({
    host: "127.0.0.1",
    port,
    user: "postgres",
    database: "postgres",
  });

  // Create minimal base schema matching production tables, then apply real migrations 001..009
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
    await pool.query(sql);
  }

  // Seed common branch, users, product, and stock
  await pool.query(`
    INSERT INTO locations (id, name, address, status, hours_mon_fri, hours_sat_sun)
    VALUES (1, 'Murakami Central', '123 Sakura Blvd', 'Open', '10:00 - 22:00', '10:00 - 23:00');

    INSERT INTO users (id, email, password, role, assigned_location_id, telegram_chat_id)
    VALUES
      (10, 'customer@example.com', 'hash', 'user', NULL, 77889900),
      (50, 'cashier.central@opulent.com', 'hash', 'cashier', 1, NULL);

    INSERT INTO products (id, name, category, price)
    VALUES (1, 'Salmon Nigiri (2 pcs)', 'Nigiri', 5.50);

    INSERT INTO stocks (id, name, category, quantity, unit, low_stock_threshold)
    VALUES (41, 'Atlantic Salmon', 'Supplies', 0, 'kg', 5);

    INSERT INTO menu_recipes (product_id, current_version, updated_by, updated_by_email)
    VALUES (1, 1, '50', 'cashier.central@opulent.com');

    INSERT INTO menu_recipe_items (product_id, recipe_version, stock_id, quantity_per_portion, unit, is_active)
    VALUES (1, 1, 41, 200, 'g', TRUE);
  `);

  const verifyPool = new Pool({
    host: "127.0.0.1",
    port,
    user: "postgres",
    database: "postgres",
  });

  async function cleanup() {
    await pool.end().catch(() => {});
    await verifyPool.end().catch(() => {});
    try {
      execFileSync(path.join(pgBin, "pg_ctl.exe"), ["-D", dataDir, "-m", "immediate", "stop"], {
        stdio: "pipe",
      });
    } catch {
      // ignore stop error
    }
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error on Windows file lock
    }
  }

  return { pool, verifyPool, cleanup, port };
}

test("F1 Regression (Disposable PostgreSQL 18): Dine-in cash settlement rolls back completely on receipt failure, then succeeds cleanly on retry", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashierCentral = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };

  // Seed unpaid dine-in order
  const orderRes = await pg.pool.query(
    `INSERT INTO orders (user_id, total_price, payment_method, pickup_location, status, table_number, order_channel, payment_status, currency, fulfillment_type)
     VALUES (50, 11.00, 'Unpaid', 'Murakami Central', 'Preparing', '7', 'counter', 'UNPAID', 'USD', 'dine_in')
     RETURNING id`
  );
  const orderId = orderRes.rows[0].id;
  await pg.pool.query(
    `INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, 1, 2, 5.50)`,
    [orderId]
  );

  // Inject mandatory customer_receipts insert failure trigger
  await pg.pool.query(`
    CREATE OR REPLACE FUNCTION fail_receipt_insert() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'FORCED_RECEIPT_INSERT_FAILURE';
    END;
    $$ LANGUAGE plpgsql;

    CREATE TRIGGER trg_fail_receipt_insert
      BEFORE INSERT ON customer_receipts
      FOR EACH ROW EXECUTE FUNCTION fail_receipt_insert();
  `);

  // Attempt cash settlement -> MUST report failure
  const failedAttempt = await settleDineInCashOrder({
    pool: pg.pool,
    orderId,
    actor: cashierCentral,
    confirmCashReceived: true,
  });
  assert.equal(failedAttempt.ok, false, "Cash settlement MUST fail when mandatory receipt insert fails");
  assert.equal(failedAttempt.statusCode, 500);

  // Separate connection MUST see unchanged durable state: UNPAID, 0 receipts
  const checkOrderAfterFail = await pg.verifyPool.query(
    "SELECT payment_status, paid_at FROM orders WHERE id = $1",
    [orderId]
  );
  const checkReceiptsAfterFail = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM customer_receipts WHERE order_id = $1",
    [orderId]
  );
  assert.equal(checkOrderAfterFail.rows[0].payment_status, "UNPAID");
  assert.equal(checkOrderAfterFail.rows[0].paid_at, null);
  assert.equal(checkReceiptsAfterFail.rows[0].cnt, 0);

  // Remove fault and retry the exact same checkout
  await pg.pool.query("DROP TRIGGER trg_fail_receipt_insert ON customer_receipts");

  const retryAttempt = await settleDineInCashOrder({
    pool: pg.pool,
    orderId,
    actor: cashierCentral,
    confirmCashReceived: true,
  });
  assert.equal(retryAttempt.ok, true);
  assert.equal(retryAttempt.statusCode, 200);
  assert.equal(retryAttempt.payload.paymentStatus, "PAID");
  assert.equal(retryAttempt.payload.receipt.receiptNumber, `RCPT-${orderId}`);

  // Separate connection MUST see 1 settled order and 1 receipt
  const checkOrderAfterRetry = await pg.verifyPool.query(
    "SELECT payment_status, paid_at FROM orders WHERE id = $1",
    [orderId]
  );
  const checkReceiptsAfterRetry = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM customer_receipts WHERE order_id = $1",
    [orderId]
  );
  assert.equal(checkOrderAfterRetry.rows[0].payment_status, "PAID");
  assert.notEqual(checkOrderAfterRetry.rows[0].paid_at, null);
  assert.equal(checkReceiptsAfterRetry.rows[0].cnt, 1);
});

test("F1 Regression (Disposable PostgreSQL 18): Online cashier acceptance rolls back completely on stock deduction failure, preserves original payment receipt, then succeeds cleanly on retry", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashierCentral = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const testEnv = { TELEGRAM_BOT_TOKEN: "123456:TEST_F1_BOT" };
  const telegramDeliveries = [];
  const mockFetch = async (_url, opts) => {
    telegramDeliveries.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  // Seed already-paid online order awaiting confirmation + its original PAYMENT_RECEIPT notification
  const orderRes = await pg.pool.query(
    `INSERT INTO orders (
       user_id, total_price, payment_method, pickup_location, status,
       order_channel, payment_status, currency, paid_at, fulfillment_type, requires_cashier_confirmation
     )
     VALUES (10, 11.00, 'ABA_KHQR', 'Murakami Central', 'Awaiting Confirmation', 'online', 'PAID', 'USD', NOW(), 'pickup', TRUE)
     RETURNING id`
  );
  const orderId = orderRes.rows[0].id;
  await pg.pool.query(
    `INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, 1, 2, 5.50)`,
    [orderId]
  );
  await pg.pool.query(
    `INSERT INTO telegram_notifications (order_id, user_id, telegram_chat_id, notification_type, payload_text, status, attempts, sent_at)
     VALUES ($1, 10, 77889900, 'PAYMENT_RECEIPT', 'Original payment receipt', 'SENT', 1, NOW())`,
    [orderId]
  );

  // Inject stock_ledger_entries insert failure trigger
  await pg.pool.query(`
    CREATE OR REPLACE FUNCTION fail_stock_ledger_insert() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'FORCED_STOCK_DEDUCTION_FAILURE';
    END;
    $$ LANGUAGE plpgsql;

    CREATE TRIGGER trg_fail_stock_ledger_insert
      BEFORE INSERT ON stock_ledger_entries
      FOR EACH ROW EXECUTE FUNCTION fail_stock_ledger_insert();
  `);

  // Attempt online cashier acceptance -> MUST report failure and NOT deliver Telegram message
  const failedAccept = await confirmPaidOrderByCashier({
    pool: pg.pool,
    orderId,
    actor: cashierCentral,
    env: testEnv,
    fetchImpl: mockFetch,
  });
  assert.equal(failedAccept.ok, false, "Cashier acceptance MUST fail when mandatory stock deduction fails");
  assert.equal(failedAccept.statusCode, 500);
  assert.equal(telegramDeliveries.length, 0, "Must NOT deliver Telegram confirmation when transaction rolled back");

  // Separate connection MUST see unchanged durable state
  const ordAfterFail = await pg.verifyPool.query(
    "SELECT payment_status, status, confirmed_at, released_to_kitchen_at FROM orders WHERE id = $1",
    [orderId]
  );
  const ticketsAfterFail = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM chef_tickets WHERE order_id = $1",
    [orderId]
  );
  const ledgerAfterFail = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM stock_ledger_entries WHERE order_id = $1",
    [orderId]
  );
  const confirmNotifAfterFail = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM telegram_notifications WHERE order_id = $1 AND notification_type = 'STORE_CONFIRMATION'",
    [orderId]
  );
  const receiptNotifAfterFail = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM telegram_notifications WHERE order_id = $1 AND notification_type = 'PAYMENT_RECEIPT'",
    [orderId]
  );

  assert.equal(ordAfterFail.rows[0].payment_status, "PAID");
  assert.equal(ordAfterFail.rows[0].status, "Awaiting Confirmation");
  assert.equal(ordAfterFail.rows[0].confirmed_at, null);
  assert.equal(ordAfterFail.rows[0].released_to_kitchen_at, null);
  assert.equal(ticketsAfterFail.rows[0].cnt, 0);
  assert.equal(ledgerAfterFail.rows[0].cnt, 0);
  assert.equal(confirmNotifAfterFail.rows[0].cnt, 0);
  assert.equal(receiptNotifAfterFail.rows[0].cnt, 1, "Original payment receipt must be preserved");

  // Remove fault and retry acceptance
  await pg.pool.query("DROP TRIGGER trg_fail_stock_ledger_insert ON stock_ledger_entries");

  const retryAccept = await confirmPaidOrderByCashier({
    pool: pg.pool,
    orderId,
    actor: cashierCentral,
    env: testEnv,
    fetchImpl: mockFetch,
  });
  assert.equal(retryAccept.ok, true);
  assert.equal(retryAccept.statusCode, 200);
  assert.equal(retryAccept.order.status, "Preparing");
  assert.equal(retryAccept.chefTicket.ticketNumber, `CHEF-${orderId}`);
  assert.equal(telegramDeliveries.length, 1, "Store confirmation delivered once after commit");

  // Separate connection MUST see 1 ticket, 1 deduction, 1 store confirmation, and 1 preserved payment receipt
  const ordAfterRetry = await pg.verifyPool.query(
    "SELECT payment_status, status, confirmed_at, released_to_kitchen_at FROM orders WHERE id = $1",
    [orderId]
  );
  const ticketsAfterRetry = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM chef_tickets WHERE order_id = $1",
    [orderId]
  );
  const ledgerAfterRetry = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt, SUM(quantity_delta)::numeric AS total_delta FROM stock_ledger_entries WHERE order_id = $1",
    [orderId]
  );
  const confirmNotifAfterRetry = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt, MAX(status) AS status FROM telegram_notifications WHERE order_id = $1 AND notification_type = 'STORE_CONFIRMATION'",
    [orderId]
  );
  const receiptNotifAfterRetry = await pg.verifyPool.query(
    "SELECT COUNT(*)::int AS cnt FROM telegram_notifications WHERE order_id = $1 AND notification_type = 'PAYMENT_RECEIPT'",
    [orderId]
  );

  assert.equal(ordAfterRetry.rows[0].status, "Preparing");
  assert.notEqual(ordAfterRetry.rows[0].confirmed_at, null);
  assert.notEqual(ordAfterRetry.rows[0].released_to_kitchen_at, null);
  assert.equal(ticketsAfterRetry.rows[0].cnt, 1);
  assert.equal(ledgerAfterRetry.rows[0].cnt, 1);
  assert.equal(Number(ledgerAfterRetry.rows[0].total_delta), -0.4);
  assert.equal(confirmNotifAfterRetry.rows[0].cnt, 1);
  assert.equal(confirmNotifAfterRetry.rows[0].status, "SENT");
  assert.equal(receiptNotifAfterRetry.rows[0].cnt, 1);
});
