import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { execFileSync } from "node:child_process";
import ejs from "ejs";
import { Pool } from "pg";
import {
  buildGenerateQrPayload,
  convertUsdToSettlementCurrency,
  getAbaConfig,
  getStoreKhrPerUsd,
  resolveOrderSettlementQuote,
} from "../services/abaPayment.js";
import {
  getCustomerReceiptForOrder,
  getDineInCheckoutSummary,
  initiateDineInKhqrPayment,
  settleDineInCashOrder,
} from "../services/dineInWorkflow.js";
import {
  getStaffCheckoutSummaryApi,
  processStaffCheckout,
} from "../controllers/orderController.js";
import { createOrderFromCart } from "../services/paymentWorkflow.js";

function invokeController(handler, req) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      body: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        this.body = payload;
        resolve({ statusCode: this.statusCode, body: payload });
        return this;
      },
    };
    Promise.resolve(handler(req, res)).catch(reject);
  });
}

const REPO_ROOT = process.cwd();
const TEST_ENV = {
  ABA_MERCHANT_ID: "ec_currency_test",
  ABA_API_KEY: "test_secret_currency_key",
  STORE_KHR_PER_USD: "4100",
};

function findPgBinDir() {
  for (const dir of [
    "C:\\Program Files\\PostgreSQL\\18\\bin",
    "C:\\Program Files\\PostgreSQL\\17\\bin",
    "C:\\Program Files\\PostgreSQL\\16\\bin",
  ]) {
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
  if (!pgBin) throw new Error("PostgreSQL binaries not found.");
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sushi-currency-pg-"));
  const port = await getFreePort();
  execFileSync(path.join(pgBin, "initdb.exe"), ["-D", dataDir, "-U", "postgres", "-A", "trust", "--encoding=UTF8", "--no-locale"], { stdio: "pipe" });
  execFileSync(path.join(pgBin, "pg_ctl.exe"), ["-D", dataDir, "-l", path.join(dataDir, "pg.log"), "-o", `-p ${port} -h 127.0.0.1 -k ""`, "-w", "start"], { stdio: "ignore", timeout: 20000 });

  const pool = new Pool({ host: "127.0.0.1", port, user: "postgres", database: "postgres" });
  const verifyPool = new Pool({ host: "127.0.0.1", port, user: "postgres", database: "postgres" });

  await pool.query(`
    CREATE TABLE users (id SERIAL PRIMARY KEY, email VARCHAR(255) NOT NULL UNIQUE, password VARCHAR(255), role VARCHAR(50) DEFAULT 'user', assigned_location_id INTEGER NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE locations (id SERIAL PRIMARY KEY, name VARCHAR(100) NOT NULL, address TEXT NOT NULL, status VARCHAR(20) DEFAULT 'Open', hours_mon_fri VARCHAR(50), hours_sat_sun VARCHAR(50));
    CREATE TABLE products (id SERIAL PRIMARY KEY, name VARCHAR(255) NOT NULL, category VARCHAR(100), price NUMERIC(12,2) NOT NULL, image_url TEXT, is_best_seller BOOLEAN DEFAULT FALSE, discount_type VARCHAR(20) DEFAULT 'none', discount_value NUMERIC(12,2) DEFAULT 0);
    CREATE TABLE cart (id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id), product_id INTEGER REFERENCES products(id), quantity INTEGER NOT NULL);
    CREATE TABLE orders (id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id), total_price NUMERIC(12,2) NOT NULL, payment_method VARCHAR(50), pickup_location VARCHAR(120), status VARCHAR(50) DEFAULT 'Pending', table_number VARCHAR(40), created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE order_items (id SERIAL PRIMARY KEY, order_id INTEGER REFERENCES orders(id) ON DELETE CASCADE, product_id INTEGER REFERENCES products(id), quantity INTEGER NOT NULL, price NUMERIC(12,2) NOT NULL);
    CREATE TABLE stocks (id SERIAL PRIMARY KEY, name VARCHAR(255) NOT NULL, category VARCHAR(100), quantity INTEGER DEFAULT 0, unit VARCHAR(50) DEFAULT 'pcs', image_url TEXT);
    CREATE TABLE daily_inventory_logs (id SERIAL PRIMARY KEY, location_name VARCHAR(100), user_id VARCHAR(255), report_date DATE DEFAULT CURRENT_DATE, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, is_unlocked BOOLEAN DEFAULT FALSE);
    CREATE TABLE daily_inventory_items (id SERIAL PRIMARY KEY, log_id INTEGER REFERENCES daily_inventory_logs(id) ON DELETE CASCADE, item_name VARCHAR(255), category VARCHAR(100), quantity INTEGER, unit VARCHAR(50));
    CREATE TABLE stock_requests (id SERIAL PRIMARY KEY, user_id INTEGER, location_name VARCHAR(100), status VARCHAR(20) DEFAULT 'Pending', created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE stock_request_items (id SERIAL PRIMARY KEY, stock_request_id INTEGER, item_name VARCHAR(100), category VARCHAR(50), quantity INTEGER, request_id INTEGER);
    CREATE TABLE audit_logs (id SERIAL PRIMARY KEY, user_id VARCHAR(255), role VARCHAR(50), action VARCHAR(100), target_type VARCHAR(100), target_id VARCHAR(100), details TEXT, ip VARCHAR(100), created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP);
  `);

  for (const file of fs.readdirSync(path.join(REPO_ROOT, "database/migrations")).filter((f) => f.endsWith(".sql")).sort()) {
    await pool.query(fs.readFileSync(path.join(REPO_ROOT, "database/migrations", file), "utf8"));
  }

  await pool.query(`
    INSERT INTO locations (id, name, address, status, hours_mon_fri, hours_sat_sun)
    VALUES (1, 'Murakami Central', '123 Sakura Blvd', 'Open', '10:00 - 22:00', '10:00 - 23:00');
    INSERT INTO users (id, email, password, role, assigned_location_id)
    VALUES
      (10, 'guest@example.com', 'hash', 'user', NULL),
      (50, 'cashier.central@opulent.com', 'hash', 'cashier', 1);
    INSERT INTO products (id, name, category, price)
    VALUES (1, 'Salmon Nigiri (2 pcs)', 'Nigiri', 5.50);
  `);

  return {
    pool,
    verifyPool,
    async cleanup() {
      await pool.end().catch(() => {});
      await verifyPool.end().catch(() => {});
      try { execFileSync(path.join(pgBin, "pg_ctl.exe"), ["-D", dataDir, "-m", "immediate", "stop"], { stdio: "ignore" }); } catch {}
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    },
  };
}

test("Currency conversion: $11.00 USD at 4,100 KHR/USD converts to 45,100 KHR; legacy 44,000 KHR stays 44,000 KHR; ABA KHQR enforces USD-only even if ABA_KHQR_SUPPORTS_KHR=true", () => {
  assert.equal(getStoreKhrPerUsd(TEST_ENV), 4100);
  const khr = convertUsdToSettlementCurrency(11.0, "KHR", TEST_ENV);
  assert.equal(khr.currency, "KHR");
  assert.equal(khr.baseUsdAmount, "11.00");
  assert.equal(khr.exchangeRate, 4100);
  assert.equal(khr.amountNumeric, 45100);
  assert.equal(khr.amountFormatted, "45100.00");
  assert.equal(khr.displayAmount, "45,100 KHR");

  const usd = convertUsdToSettlementCurrency(11.0, "USD", TEST_ENV);
  assert.equal(usd.currency, "USD");
  assert.equal(usd.amountFormatted, "11.00");

  // Legacy KHR order quote starts from stored KHR amount and never multiplies by 4,100
  const legacyKhr = resolveOrderSettlementQuote({ total_price: "44000.00", currency: "KHR" }, "KHR", TEST_ENV);
  assert.equal(legacyKhr.currency, "KHR");
  assert.equal(legacyKhr.amountFormatted, "44000.00");
  assert.equal(legacyKhr.displayAmount, "44,000 KHR");
  assert.equal(legacyKhr.exchangeRate, 1);

  assert.throws(
    () => resolveOrderSettlementQuote({ total_price: "44000.00", currency: "KHR" }, "USD", TEST_ENV),
    (err) => err.code === "PAYMENT_METHOD_CURRENCY_UNSUPPORTED"
  );

  // ABA_KHQR_SUPPORTS_KHR=true must not advertise or enable KHR in USD-only provider integration
  const flagOnConfig = getAbaConfig({ ...TEST_ENV, ABA_KHQR_SUPPORTS_KHR: "true" });
  assert.equal(flagOnConfig.supportsKhr, false);
  assert.deepEqual(flagOnConfig.supportedCurrencies, ["USD"]);

  // Never send a riel amount to ABA labeled as USD or unsupported KHR
  assert.throws(
    () =>
      buildGenerateQrPayload({
        tranId: "SS1TESTKHR01",
        amount: 45100,
        currency: "KHR",
        config: { merchantId: "ec_test", apiKey: "secret", isConfigured: true },
      }),
    /Only USD currency is supported/i
  );
});

test("Disposable PG 18 ($11 order at 4,100 KHR/USD): online requests USD 11.00; in-store KHR Cash collects 45,100 KHR on receipt while preserving USD order total; unsupported KHR KHQR stops before issuing QR", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const customer = { id: 10, role: "user", email: "guest@example.com" };
  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };

  // 1) Online checkout for $11.00 (2 x $5.50) MUST request exact USD 11.00 even if body tries currency: 'KHR'
  await pg.pool.query("INSERT INTO cart (user_id, product_id, quantity) VALUES (10, 1, 2)");
  const abaRequests = [];
  const onlineRes = await createOrderFromCart({
    pool: pg.pool,
    user: customer,
    now: new Date("2026-12-18T04:00:00Z"),
    env: TEST_ENV,
    body: {
      payment_method: "ABA_KHQR",
      currency: "KHR",
      pickup_location: "Murakami Central",
      fulfillment_type: "pickup",
      customer_phone: "+855 12 345 678",
      requested_time: "2026-12-18T18:30",
    },
    abaClient: {
      generateAbaKhqr: async (params) => {
        abaRequests.push(params);
        return {
          ok: true,
          tranId: params.tranId,
          merchantId: TEST_ENV.ABA_MERCHANT_ID,
          providerStatusCode: "00",
          qrString: "000201KHQR_USD11",
          qrImage: "data:image/png;base64,AAA",
          abapayDeeplink: "abamobile://pay",
          expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        };
      },
    },
  });

  assert.equal(onlineRes.statusCode, 201);
  assert.equal(abaRequests.length, 1);
  assert.equal(abaRequests[0].amount, "11.00");
  assert.equal(abaRequests[0].currency, "USD");

  const onlineOrderRow = (
    await pg.verifyPool.query("SELECT total_price, currency FROM orders WHERE id = $1", [onlineRes.payload.orderId])
  ).rows[0];
  assert.equal(Number(onlineOrderRow.total_price).toFixed(2), "11.00");
  assert.equal(onlineOrderRow.currency, "USD");

  // 2) In-store $11.00 table order: summary shows USD 11.00, rate 4,100, and 45,100 KHR due before payment
  const dineInOrderId = (
    await pg.pool.query(
      `INSERT INTO orders (user_id, total_price, payment_method, pickup_location, status, table_number, order_channel, payment_status, currency, fulfillment_type)
       VALUES (50, 11.00, 'Unpaid', 'Murakami Central', 'Preparing', 'T-KHR-11', 'counter', 'UNPAID', 'USD', 'dine_in')
       RETURNING id`
    )
  ).rows[0].id;
  await pg.pool.query("INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, 1, 2, 5.50)", [dineInOrderId]);

  const summary = await getDineInCheckoutSummary({
    pool: pg.pool,
    orderId: dineInOrderId,
    actor: cashier,
    env: TEST_ENV,
  });
  assert.equal(summary.ok, true);
  assert.equal(summary.summary.totalAmount, "11.00");
  assert.equal(summary.summary.currency, "USD");
  assert.equal(summary.summary.currencyOptions.storeKhrPerUsd, 4100);
  assert.equal(summary.summary.currencyOptions.khr.amountNumeric, 45100);
  assert.equal(summary.summary.currencyOptions.khr.displayAmount, "45,100 KHR");
  assert.equal(summary.summary.currencyOptions.khr.khqrSupported, false);

  // 3) Attempting ABA KHQR in KHR MUST stop BEFORE issuing a QR and NEVER call ABA
  let khqrProviderCalled = false;
  const blockedKhrQr = await initiateDineInKhqrPayment({
    pool: pg.pool,
    orderId: dineInOrderId,
    actor: cashier,
    currency: "KHR",
    env: TEST_ENV,
    abaClient: {
      generateAbaKhqr: async () => {
        khqrProviderCalled = true;
        throw new Error("ABA MUST NOT be called when KHR is unsupported");
      },
    },
  });
  assert.equal(blockedKhrQr.ok, false);
  assert.equal(blockedKhrQr.statusCode, 400);
  assert.equal(blockedKhrQr.code, "PAYMENT_METHOD_CURRENCY_UNSUPPORTED");
  assert.equal(khqrProviderCalled, false);

  const txAfterBlocked = (
    await pg.verifyPool.query("SELECT COUNT(*)::int AS cnt FROM payment_transactions WHERE order_id = $1", [dineInOrderId])
  ).rows[0].cnt;
  assert.equal(txAfterBlocked, 0);

  // 4) In-store Cash in KHR collects 45,100 KHR, records 45,100.00 KHR on receipt, and keeps order total in USD 11.00
  const khrCash = await settleDineInCashOrder({
    pool: pg.pool,
    orderId: dineInOrderId,
    actor: cashier,
    confirmCashReceived: true,
    currency: "KHR",
    env: TEST_ENV,
  });
  assert.equal(khrCash.ok, true);
  assert.equal(khrCash.payload.collectedCurrency, "KHR");
  assert.equal(khrCash.payload.collectedAmount, "45100.00");
  assert.equal(khrCash.payload.displayAmount, "45,100 KHR");
  assert.equal(khrCash.payload.exchangeRate, 4100);
  assert.equal(khrCash.payload.baseUsdAmount, "11.00");
  assert.equal(khrCash.payload.receipt.totalAmount, "45100.00");
  assert.equal(khrCash.payload.receipt.currency, "KHR");

  // Independent readback: orders stays USD 11.00; customer_receipts records KHR 45,100.00
  const ordFinal = (
    await pg.verifyPool.query("SELECT total_price, currency, payment_status, payment_method FROM orders WHERE id = $1", [dineInOrderId])
  ).rows[0];
  assert.equal(Number(ordFinal.total_price).toFixed(2), "11.00");
  assert.equal(ordFinal.currency, "USD");
  assert.equal(ordFinal.payment_status, "PAID");
  assert.equal(ordFinal.payment_method, "Cash");

  const rcptFinal = await getCustomerReceiptForOrder({ pool: pg.verifyPool, orderId: dineInOrderId, actor: cashier });
  assert.equal(rcptFinal.ok, true);
  assert.equal(rcptFinal.receipt.totalAmount, "45100.00");
  assert.equal(rcptFinal.receipt.currency, "KHR");

  // 5) USD $11 order through staff checkout route: KHR QR MUST be rejected even when ABA_KHQR_SUPPORTS_KHR=true
  const usdRouteOrderId = (
    await pg.pool.query(
      `INSERT INTO orders (user_id, total_price, payment_method, pickup_location, status, table_number, order_channel, payment_status, currency, fulfillment_type)
       VALUES (50, 11.00, 'Unpaid', 'Murakami Central', 'Preparing', 'T-USD-FLAG', 'counter', 'UNPAID', 'USD', 'dine_in')
       RETURNING id`
    )
  ).rows[0].id;
  await pg.pool.query("INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, 1, 2, 5.50)", [usdRouteOrderId]);

  let usdKhrQrCalls = 0;
  const usdKhrQrRes = await invokeController(processStaffCheckout, {
    params: { id: String(usdRouteOrderId) },
    body: { payment_method: "ABA_KHQR", currency: "KHR" },
    user: cashier,
    pool: pg.pool,
    ip: "127.0.0.1",
    env: { ...TEST_ENV, ABA_KHQR_SUPPORTS_KHR: "true" },
    abaClient: {
      generateAbaKhqr: async () => {
        usdKhrQrCalls += 1;
        throw new Error("ABA must not be called for KHR QR even when ABA_KHQR_SUPPORTS_KHR=true");
      },
    },
  });
  assert.equal(usdKhrQrRes.statusCode, 400);
  assert.equal(usdKhrQrRes.body.code, "PAYMENT_METHOD_CURRENCY_UNSUPPORTED");
  assert.equal(usdKhrQrCalls, 0);
  assert.equal(
    (await pg.verifyPool.query("SELECT COUNT(*)::int AS cnt FROM payment_transactions WHERE order_id = $1", [usdRouteOrderId])).rows[0].cnt,
    0
  );
});

test("Disposable PG 18 (legacy 44,000 KHR order via staff checkout route): all 6 QR matrix attempts produce 0 provider calls & 0 payment rows; KHR cash produces 44,000 KHR receipt; USD cash is rejected", async (t) => {
  const pg = await createDisposablePgCluster();
  t.after(async () => pg.cleanup());

  const cashier = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };

  const legacyOrderId = (
    await pg.pool.query(
      `INSERT INTO orders (user_id, total_price, payment_method, pickup_location, status, table_number, order_channel, payment_status, currency, fulfillment_type)
       VALUES (50, 44000.00, 'Unpaid', 'Murakami Central', 'Preparing', 'T-LEG-KHR-1', 'counter', 'UNPAID', 'KHR', 'dine_in')
       RETURNING id`
    )
  ).rows[0].id;
  await pg.pool.query("INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, 1, 2, 22000.00)", [legacyOrderId]);

  // 1) Checkout summary API reflects stored 44,000 KHR without multiplying by 4,100 and marks KHQR & USD unsupported even with flag=true
  const summaryRes = await invokeController(getStaffCheckoutSummaryApi, {
    params: { id: String(legacyOrderId) },
    user: cashier,
    pool: pg.pool,
    env: { ...TEST_ENV, ABA_KHQR_SUPPORTS_KHR: "true" },
  });
  assert.equal(summaryRes.statusCode, 200);
  assert.equal(summaryRes.body.totalAmount, "44000.00");
  assert.equal(summaryRes.body.currency, "KHR");
  assert.equal(summaryRes.body.currencyOptions.baseCurrency, "KHR");
  assert.equal(summaryRes.body.currencyOptions.defaultCurrency, "KHR");
  assert.equal(summaryRes.body.currencyOptions.khqrSupported, false);
  assert.equal(summaryRes.body.currencyOptions.usd.supported, false);
  assert.equal(summaryRes.body.currencyOptions.usd.cashSupported, false);
  assert.equal(summaryRes.body.currencyOptions.usd.khqrSupported, false);
  assert.equal(summaryRes.body.currencyOptions.khr.amount, "44000.00");
  assert.equal(summaryRes.body.currencyOptions.khr.amountNumeric, 44000);
  assert.equal(summaryRes.body.currencyOptions.khr.displayAmount, "44,000 KHR");
  assert.equal(summaryRes.body.currencyOptions.khr.cashSupported, true);
  assert.equal(summaryRes.body.currencyOptions.khr.khqrSupported, false);

  // 2) Full 6-case QR matrix through processStaffCheckout:
  //    ABA_KHQR_SUPPORTS_KHR (true / false) x requested currency ("USD" / "KHR" / omitted)
  let providerCalls = 0;
  const flagValues = ["true", "false"];
  const requestedCurrencies = ["USD", "KHR", undefined];

  for (const flag of flagValues) {
    for (const reqCurrency of requestedCurrencies) {
      const body = { payment_method: "ABA_KHQR" };
      if (reqCurrency !== undefined) {
        body.currency = reqCurrency;
      }

      const qrRes = await invokeController(processStaffCheckout, {
        params: { id: String(legacyOrderId) },
        body,
        user: cashier,
        pool: pg.pool,
        ip: "127.0.0.1",
        env: { ...TEST_ENV, ABA_KHQR_SUPPORTS_KHR: flag },
        abaClient: {
          generateAbaKhqr: async () => {
            providerCalls += 1;
            throw new Error(`ABA MUST NOT be called (flag=${flag}, currency=${String(reqCurrency)})`);
          },
        },
      });

      assert.equal(
        qrRes.statusCode,
        400,
        `Expected 400 for legacy KHR QR with ABA_KHQR_SUPPORTS_KHR=${flag}, currency=${String(reqCurrency)}`
      );
      assert.equal(qrRes.body.code, "PAYMENT_METHOD_CURRENCY_UNSUPPORTED");
    }
  }

  assert.equal(providerCalls, 0);
  const txCountAfterSixQr = (
    await pg.verifyPool.query("SELECT COUNT(*)::int AS cnt FROM payment_transactions WHERE order_id = $1", [legacyOrderId])
  ).rows[0].cnt;
  assert.equal(txCountAfterSixQr, 0);

  const orderStateAfterSixQr = (
    await pg.verifyPool.query("SELECT payment_status, payment_method, total_price, currency FROM orders WHERE id = $1", [legacyOrderId])
  ).rows[0];
  assert.equal(orderStateAfterSixQr.payment_status, "UNPAID");
  assert.equal(orderStateAfterSixQr.payment_method, "Unpaid");
  assert.equal(Number(orderStateAfterSixQr.total_price).toFixed(2), "44000.00");
  assert.equal(orderStateAfterSixQr.currency, "KHR");

  // 3) Unsupported cross-currency Cash (USD on legacy 44,000 KHR order) MUST be rejected before recording payment
  const rejectedUsdCash = await invokeController(processStaffCheckout, {
    params: { id: String(legacyOrderId) },
    body: { payment_method: "Cash", confirm_cash_received: true, currency: "USD" },
    user: cashier,
    pool: pg.pool,
    ip: "127.0.0.1",
    env: TEST_ENV,
  });
  assert.equal(rejectedUsdCash.statusCode, 400);
  assert.equal(rejectedUsdCash.body.code, "PAYMENT_METHOD_CURRENCY_UNSUPPORTED");

  const verifyAfterUsdCashReject = (
    await pg.verifyPool.query("SELECT payment_status, payment_method FROM orders WHERE id = $1", [legacyOrderId])
  ).rows[0];
  assert.equal(verifyAfterUsdCashReject.payment_status, "UNPAID");
  assert.equal(
    (await pg.verifyPool.query("SELECT COUNT(*)::int AS cnt FROM customer_receipts WHERE order_id = $1", [legacyOrderId])).rows[0].cnt,
    0
  );

  // 4) Legacy 44,000 KHR order paid in KHR Cash -> 44,000 KHR receipt (never multiplied by 4,100)
  const khrCashRes = await invokeController(processStaffCheckout, {
    params: { id: String(legacyOrderId) },
    body: { payment_method: "Cash", confirm_cash_received: true, currency: "KHR" },
    user: cashier,
    pool: pg.pool,
    ip: "127.0.0.1",
    env: TEST_ENV,
  });
  assert.equal(khrCashRes.statusCode, 200);
  assert.equal(khrCashRes.body.collectedCurrency, "KHR");
  assert.equal(khrCashRes.body.collectedAmount, "44000.00");
  assert.equal(khrCashRes.body.displayAmount, "44,000 KHR");
  assert.equal(khrCashRes.body.exchangeRate, 1);
  assert.equal(khrCashRes.body.receipt.totalAmount, "44000.00");
  assert.equal(khrCashRes.body.receipt.currency, "KHR");

  // Verify committed cash receipt from independent connection (verifyPool)
  const verifyOrder1 = (
    await pg.verifyPool.query("SELECT total_price, currency, payment_status, payment_method FROM orders WHERE id = $1", [legacyOrderId])
  ).rows[0];
  assert.equal(Number(verifyOrder1.total_price).toFixed(2), "44000.00");
  assert.equal(verifyOrder1.currency, "KHR");
  assert.equal(verifyOrder1.payment_status, "PAID");
  assert.equal(verifyOrder1.payment_method, "Cash");

  const verifyReceipt1 = (
    await pg.verifyPool.query("SELECT total_amount, currency, payment_method FROM customer_receipts WHERE order_id = $1", [legacyOrderId])
  ).rows[0];
  assert.equal(Number(verifyReceipt1.total_amount).toFixed(2), "44000.00");
  assert.equal(verifyReceipt1.currency, "KHR");
  assert.equal(verifyReceipt1.payment_method, "Cash");

  // 5) Second legacy 44,000 KHR order with omitted currency defaults to stored KHR -> 44,000 KHR receipt on verifyPool
  const legacyOrderId2 = (
    await pg.pool.query(
      `INSERT INTO orders (user_id, total_price, payment_method, pickup_location, status, table_number, order_channel, payment_status, currency, fulfillment_type)
       VALUES (50, 44000.00, 'Unpaid', 'Murakami Central', 'Preparing', 'T-LEG-KHR-2', 'counter', 'UNPAID', 'KHR', 'dine_in')
       RETURNING id`
    )
  ).rows[0].id;
  await pg.pool.query("INSERT INTO order_items (order_id, product_id, quantity, price) VALUES ($1, 1, 2, 22000.00)", [legacyOrderId2]);

  const omittedCashRes = await invokeController(processStaffCheckout, {
    params: { id: String(legacyOrderId2) },
    body: { payment_method: "Cash", confirm_cash_received: true },
    user: cashier,
    pool: pg.pool,
    ip: "127.0.0.1",
    env: TEST_ENV,
  });
  assert.equal(omittedCashRes.statusCode, 200);
  assert.equal(omittedCashRes.body.collectedCurrency, "KHR");
  assert.equal(omittedCashRes.body.collectedAmount, "44000.00");

  const verifyReceipt2 = (
    await pg.verifyPool.query("SELECT total_amount, currency, payment_method FROM customer_receipts WHERE order_id = $1", [legacyOrderId2])
  ).rows[0];
  assert.equal(Number(verifyReceipt2.total_amount).toFixed(2), "44000.00");
  assert.equal(verifyReceipt2.currency, "KHR");
  assert.equal(verifyReceipt2.payment_method, "Cash");
});

test("Cashier orders.ejs renders USD/KHR selector, store rate preview, and KHR KHQR guard note cleanly", async () => {
  const html = await ejs.renderFile(path.join(REPO_ROOT, "views/admin/orders/orders.ejs"), {
    user: { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 },
    currentPath: "/admin/orders",
    orders: [],
    reconciliationOrders: [],
    locations: [{ id: 1, name: "Murakami Central" }],
    filters: { status: "", date: "", location: "All" },
    branchScopeName: "Murakami Central",
    error: null,
    success: null,
  });
  assert.match(html, /cashier-currency-select/);
  assert.match(html, /cashier-amount-due-preview/);
  assert.match(html, /cashier-khr-khqr-note/);
});
