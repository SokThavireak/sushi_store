import test from "node:test";
import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import vm from "vm";
import ejs from "ejs";
import express from "express";
import { createMockPool } from "../config/mockDb.js";
import { secureHeaders } from "../middleware/security.js";

import {
  validateTelegramInitData,
  resolveTelegramCustomer,
  configureTelegramBotMenuButton,
} from "../services/telegramService.js";
import { updateStaffOrderStatusAtomically } from "../services/paymentWorkflow.js";
import { closeAbaTransaction } from "../services/abaPayment.js";
import {
  handleTelegramWebhook,
  renderTelegramMiniApp,
  resolveAbaMobile,
  authenticateTelegramCustomer,
  authenticateTelegramSession,
  getTelegramBootstrap,
  getTelegramCart,
  addTelegramCartItem,
  updateTelegramCartItem,
  createTelegramOrder,
  cancelTelegramOrder,
  listTelegramOrders,
  getTelegramOrderStatus,
  verifyTelegramOrderPayment,
} from "../controllers/telegramController.js";

test("ABA Mobile links require a valid transaction proof and a pending PayWay destination", async () => {
  const env = { SESSION_SECRET: "test-secret" };
  const proof = crypto.createHmac("sha256", env.SESSION_SECRET).update("aba-mobile:SS123").digest("base64url");
  const link = "abamobilebank://ababank.com?type=payway&qrcode=TEST";
  const row = { abapay_deeplink: link, amount: "5.50", currency: "USD" };
  let rows = [row];
  let calls = 0;
  const pool = { async query(sql, params) {
    calls++;
    assert.deepEqual(params, ["SS123"]);
    assert.match(sql, /expires_at > NOW\(\)/);
    assert.match(sql, /o.payment_status = 'PENDING'/);
    return { rows };
  } };
  const res = { setHeader() {}, sendStatus: n => n, json: data => data };
  const resolve = token => resolveAbaMobile({ body: { token }, pool, env }, res);
  assert.equal(await resolve("SS456." + proof), 403);
  assert.equal(calls, 0);
  assert.equal((await resolve("SS123." + proof)).link, link);
  rows = [];
  assert.equal(await resolve("SS123." + proof), 410);
  rows = [{ ...row, abapay_deeplink: "https://example.org" }];
  assert.equal(await resolve("SS123." + proof), 410);
});

test("ABA handoff tries the native link on a phone and retains a tap fallback", async () => {
  const html = fs.readFileSync("public/aba-mobile.html", "utf8");
  const link = "abamobilebank://ababank.com?type=payway&qrcode=TEST";
  for (const userAgent of ["iPhone", "Android", "Windows"]) {
    const launch = { hidden: true };
    let opened;
    await vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
      location: { hash: "#test", pathname: "/aba-mobile.html", assign(url) { opened = url; throw Error(); } },
      history: { replaceState() {} }, navigator: { userAgent },
      document: { getElementById: id => id === "launch" ? launch : {} },
      fetch: async () => ({ ok: true, json: async () => ({ link, amount: "5.50", currency: "USD" }) }),
    });
    assert.equal(opened, userAgent === "Windows" ? undefined : link);
    assert.equal(launch.href, link);
    assert.equal(launch.hidden, false);
  }
});

test("Only the Telegram Mini App can be framed, including its trailing slash URL", async (t) => {
  const app = express();
  app.set("view engine", "ejs");
  app.use(secureHeaders);
  app.get("/tg", renderTelegramMiniApp);
  app.use((req, res) => res.send("protected"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise(resolve => server.once("listening", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  for (const url of ["/tg/", "/tg", "/TG?startapp=menu"]) {
    const response = await fetch(base + url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-frame-options"), null, url);
    assert.match(response.headers.get("cache-control") || "", /no-store/);
    assert.match(await response.text(), /Telegram Ordering/);
  }
  for (const url of ["/", "/payment/1", "/admin", "/api/tg/cart", "/telegram"]) {
    const response = await fetch(base + url);
    assert.equal(response.headers.get("x-frame-options"), "SAMEORIGIN", url);
  }
});

const TEST_ENV = {
  BASE_URL: "https://murakami.example.test",
  SESSION_SECRET: "test-session-secret-001",
  DEMO_MODE: "false",
  TELEGRAM_BOT_TOKEN: "123456789:TEST_BOT_TOKEN_NOT_REAL",
  TELEGRAM_MINI_APP_URL: "https://murakami.example.test/tg",
  TELEGRAM_WEBHOOK_SECRET: "tg-webhook-secret-xyz",
  TELEGRAM_INIT_DATA_MAX_AGE_SECONDS: "3600",
  ABA_MERCHANT_ID: "dummy_merchant_001",
  ABA_API_KEY: "dummy_super_secret_key_not_real",
};

function buildSignedInitData({ user, authDate, botToken = TEST_ENV.TELEGRAM_BOT_TOKEN }) {
  const params = new URLSearchParams();
  params.set("auth_date", String(authDate));
  params.set("query_id", "AAHdF6IQAAAAAN0XohDhrOrc");
  params.set("user", JSON.stringify(user));

  const pairs = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(botToken).digest();
  const hash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  params.set("hash", hash);
  return params.toString();
}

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

test("PayWay closure requires a successful response for the requested transaction", async () => {
  const env = { PAYWAY_MERCHANT_ID: "test", PAYWAY_API_KEY: "key" };
  for (const [code, tran_id, ok, expected] of [["00","T1",true,true],["00","T2",true,false],["1","T1",true,false],["00","T1",false,false]]) {
    const fetchImpl = async (url, options) => {
      assert.equal(url, "https://checkout-sandbox.payway.com.kh/api/payment-gateway/v1/payments/close-transaction");
      assert.equal(JSON.parse(options.body).tran_id, "T1");
      return { ok, json: async () => ({ status: { code, tran_id } }) };
    };
    assert.equal(await closeAbaTransaction({ tranId: "T1" }, { env, fetchImpl }), expected);
  }
});

test("Telegram cancellation is owner-only, blocks paid orders and commits only after ABA confirms", async () => {
  const order = { id: 7, status: "Awaiting Payment", payment_method: "ABA_KHQR", payment_status: "PENDING" };
  const tx = { id: 8, tran_id: "T1", merchant_id: "test", status: "PENDING", provider: "ABA_PAYWAY" };
  const writes = [];
  let calls = 0;
  let confirmed = false;
  const query = async (sql, params) => {
    if (sql.startsWith("SELECT * FROM orders")) {
      assert.match(sql, /user_id = \$2.*FOR UPDATE/);
      return { rows: params[1] === 10 ? [order] : [] };
    }
    if (sql.startsWith("SELECT * FROM payment_transactions")) return { rows: [tx] };
    if (sql.startsWith("UPDATE")) writes.push(sql);
  };
  async function cancel(id) {
    const res = createMockRes();
    await cancelTelegramOrder({
      tgUser: { id }, params: { id: "7" },
      env: { PAYWAY_MERCHANT_ID: "test", PAYWAY_API_KEY: "key" },
      pool: { connect: async () => ({ query, release() {} }) },
      abaClient: { closeAbaTransaction: async () => { calls++; return confirmed; } },
    }, res);
    return res.statusCode;
  }
  assert.equal(await cancel(11), 404);
  order.payment_status = "PAID";
  assert.equal(await cancel(10), 409);
  order.payment_status = "PENDING";
  tx.status = "APPROVED";
  assert.equal(await cancel(10), 409);
  assert.equal(calls, 0);
  tx.status = "PENDING";
  assert.equal(await cancel(10), 409);
  assert.equal(writes.length, 0);
  confirmed = true;
  assert.equal(await cancel(10), 200);
  assert.equal(writes.length, 2);
  assert.equal(calls, 2);
});

test("Demo Telegram login keeps username separate from role and restores the correct customer", async () => {
  const pool = createMockPool();
  const telegramUser = { id: 6754321, username: "sushi_fan" };
  const first = await resolveTelegramCustomer({ pool, telegramUser });
  assert.equal(first.ok, true);
  const again = await resolveTelegramCustomer({ pool, telegramUser });
  assert.equal(again.customer.id, first.customer.id);
  assert.equal(again.customer.username, "sushi_fan");
  assert.equal(again.customer.telegramUserId, telegramUser.id);
});

test("Mini App email login requires signed Telegram data and a customer password", async () => {
  const pool = createMockPool();
  const env = { ...TEST_ENV, DEMO_MODE: "true" };
  const nowSeconds = 1800000000;
  const initData = buildSignedInitData({ user: { id: 999999 }, authDate: nowSeconds });
  const credentials = { email: "customer@gmail.com", password: "123456", initData };
  async function login(overrides) {
    const res = createMockRes();
    await authenticateTelegramSession({
      pool, env, nowSeconds, headers: {}, body: { ...credentials, ...overrides }
    }, res);
    return res;
  }
  assert.equal((await login({ password: "wrong" })).statusCode, 401);
  assert.equal((await login({ initData: "" })).statusCode, 401);
  const admin = (await pool.query("SELECT * FROM users")).rows.find(u => u.role === "admin");
  assert.equal((await login({ email: admin.email })).statusCode, 401);
  const result = await login({});
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.customer.id, 3);
  assert.equal(result.body.customer.password, undefined);
  const req = { pool, env, nowSeconds, headers: { authorization: "Bearer " + result.body.token } };
  await authenticateTelegramCustomer(req, createMockRes(), () => {});
  assert.equal(req.tgUser.id, 3);
  const boot = createMockRes();
  await getTelegramBootstrap(req, boot);
  assert.ok(boot.body.products.length);
  assert.match(boot.body.products[0].description, /Atlantic salmon/);
  assert.equal(boot.body.customer.id, 3);
  const customer = (await pool.query("SELECT * FROM users WHERE id = $1", [3])).rows[0];
  assert.equal(customer.telegram_user_id, undefined);
  const otherPool = { isMock: false, query: pool.query };
  const rejected = createMockRes();
  await authenticateTelegramCustomer({ ...req, pool: otherPool }, rejected, () => assert.fail("Demo token crossed databases"));
  assert.equal(rejected.statusCode, 401);
});

test("Mini App sign-up creates only customers, rejects duplicates and supports later login", async () => {
  const pool = createMockPool();
  const env = { ...TEST_ENV, DEMO_MODE: "true" };
  const nowSeconds = 1800000000;
  const initData = buildSignedInitData({ user: { id: 778812 }, authDate: nowSeconds });
  const email = "new@example.org";
  const password = "test-password";
  async function submit(overrides = {}) {
    const res = createMockRes();
    const body = { mode: "register", email, password, initData, role: "admin", ...overrides };
    await authenticateTelegramSession({ pool, env, nowSeconds, headers: {}, body }, res);
    return res;
  }
  assert.equal((await submit({ initData: "" })).statusCode, 401);
  assert.equal((await submit({ email: "invalid" })).statusCode, 400);
  assert.equal((await submit({ password: "short" })).statusCode, 400);
  assert.equal((await submit({ email: "tg_123@telegram.murakami.local" })).statusCode, 400);
  const created = await submit({ email: " NEW@example.org " });
  assert.equal(created.body.customer.email, email);
  assert.equal(created.body.customer.role, "user");
  assert.equal(created.body.customer.password, undefined);
  const req = { pool, env, nowSeconds, headers: { authorization: "Bearer " + created.body.token } };
  await authenticateTelegramCustomer(req, createMockRes(), () => {});
  assert.equal(req.tgUser.id, created.body.customer.id);
  assert.equal((await submit({ password: "different" })).statusCode, 409);
  const login = await submit({ mode: "login" });
  assert.equal(login.body.customer.id, created.body.customer.id);
  const users = (await pool.query("SELECT * FROM users WHERE email = $1", [email])).rows;
  assert.equal(users.length, 1);
  assert.notEqual(users[0].password, password);
});

function createTelegramFixtureDb() {
  let state = {
    nextUserId: 200,
    nextCartId: 1,
    nextOrderId: 500,
    nextOrderItemId: 1,
    nextTxId: 1,
    users: [
      {
        id: 1,
        email: "admin@murakami.test",
        role: "admin",
        telegram_user_id: null,
        telegram_username: "boss_admin",
        telegram_display_name: "Admin Boss",
      },
      {
        id: 2,
        email: "alice@example.test",
        role: "user",
        telegram_user_id: null,
        telegram_username: "alice_existing",
        telegram_display_name: "Alice Existing",
      },
      {
        id: 3,
        email: "staff_linked@murakami.test",
        role: "cashier",
        telegram_user_id: 999999,
        telegram_username: "cashier_tg",
        telegram_display_name: "Cashier Staff",
      },
    ],
    categories: [
      { id: 1, name: "Nigiri" },
      { id: 2, name: "Rolls" },
    ],
    products: [
      { id: 1, name: "Salmon Nigiri", category: "Nigiri", price: 12.0, image_url: "/img/salmon.jpg", is_best_seller: true },
      { id: 2, name: "Tuna Maki", category: "Rolls", price: 8.5, image_url: "/img/tuna.jpg", is_best_seller: false },
    ],
    locations: [
      { id: 1, name: "Murakami Central", address: "123 Sakura Blvd", status: "Open", hours_mon_fri: "10:00 - 22:00", hours_sat_sun: "10:00 - 22:00" },
      { id: 2, name: "Closed Branch", address: "99 Closed Rd", status: "Closed" },
    ],
    cart: [],
    orders: [],
    order_items: [],
    payment_transactions: [],
  };

  const locks = new Map();

  function createClient() {
    let txSnapshot = null;
    let working = state;
    let held = [];

    async function lock(key) {
      const prev = locks.get(key) || Promise.resolve();
      let release;
      const next = new Promise((r) => {
        release = r;
      });
      const chain = prev.then(() => next);
      locks.set(key, chain);
      await prev;
      held.push({ key, release, chain });
    }

    function unlockAll() {
      for (const l of held) {
        l.release();
        if (locks.get(l.key) === l.chain) locks.delete(l.key);
      }
      held = [];
    }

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
        unlockAll();
        return { rows: [], rowCount: 0 };
      }
      if (upper === "ROLLBACK") {
        txSnapshot = null;
        working = state;
        unlockAll();
        return { rows: [], rowCount: 0 };
      }
      if (upper.startsWith("SELECT PG_ADVISORY_XACT_LOCK")) {
        await lock(`${params[0]}:${params[1]}`);
        if (txSnapshot) {
          txSnapshot = structuredClone(state);
          working = txSnapshot;
        }
        return { rows: [{ pg_advisory_xact_lock: "" }], rowCount: 1 };
      }

      // Upsert Telegram customer by unique numeric telegram_user_id ONLY
      if (upper.startsWith("INSERT INTO USERS") && upper.includes("ON CONFLICT (TELEGRAM_USER_ID)")) {
        const [email, tgId, username, displayName] = params;
        const existing = working.users.find(
          (u) => u.telegram_user_id !== null && Number(u.telegram_user_id) === Number(tgId)
        );
        if (existing) {
          existing.telegram_username = username;
          existing.telegram_display_name = displayName;
          return { rows: [{ ...existing }], rowCount: 1 };
        }
        const created = {
          id: working.nextUserId++,
          email,
          password: null,
          role: "user",
          telegram_user_id: Number(tgId),
          telegram_username: username,
          telegram_display_name: displayName,
        };
        working.users.push(created);
        return { rows: [{ ...created }], rowCount: 1 };
      }

      if (upper.includes("FROM USERS WHERE ID = $1 AND TELEGRAM_USER_ID = $2")) {
        const [uid, tgid] = params;
        const rows = working.users.filter(
          (u) => String(u.id) === String(uid) && Number(u.telegram_user_id) === Number(tgid)
        );
        return { rows, rowCount: rows.length };
      }

      if (upper.startsWith("SELECT ID, NAME, CATEGORY, PRICE, IMAGE_URL, IS_BEST_SELLER") && upper.includes("FROM PRODUCTS")) {
        return { rows: [...working.products], rowCount: working.products.length };
      }
      if (upper.startsWith("SELECT ID, NAME FROM CATEGORIES")) {
        return { rows: [...working.categories], rowCount: working.categories.length };
      }
      if (upper.startsWith("SELECT ID, NAME, STATUS, HOURS_MON_FRI, HOURS_SAT_SUN FROM LOCATIONS WHERE STATUS = 'OPEN'")) {
        const rows = working.locations.filter((l) => l.status === "Open");
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("SELECT ID, NAME, ADDRESS, STATUS, HOURS_MON_FRI, HOURS_SAT_SUN FROM LOCATIONS WHERE NAME = $1") ||
          upper.startsWith("SELECT ID, NAME, STATUS FROM LOCATIONS WHERE NAME = $1 AND STATUS = 'OPEN'")) {
        const rows = working.locations.filter((l) => l.name === params[0] && l.status === "Open");
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("SELECT ID, NAME, PRICE FROM PRODUCTS WHERE ID = $1") || upper.startsWith("SELECT ID FROM PRODUCTS WHERE ID = $1")) {
        const rows = working.products.filter((p) => Number(p.id) === Number(params[0]));
        return { rows, rowCount: rows.length };
      }

      // Cart queries
      if (upper.includes("FROM CART C JOIN PRODUCTS P ON C.PRODUCT_ID = P.ID WHERE C.USER_ID = $1")) {
        const userId = params[0];
        const rows = working.cart
          .filter((c) => String(c.user_id) === String(userId))
          .map((c) => {
            const p = working.products.find((prod) => prod.id === c.product_id);
            return {
              cart_id: c.id,
              product_id: c.product_id,
              quantity: c.quantity,
              name: p.name,
              category: p.category,
              price: p.price,
              image_url: p.image_url,
            };
          });
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("SELECT ID, QUANTITY FROM CART WHERE USER_ID = $1 AND PRODUCT_ID = $2")) {
        const rows = working.cart.filter(
          (c) => String(c.user_id) === String(params[0]) && Number(c.product_id) === Number(params[1])
        );
        return { rows, rowCount: rows.length };
      }
      if (upper.startsWith("INSERT INTO CART (USER_ID, PRODUCT_ID, QUANTITY)")) {
        const row = { id: working.nextCartId++, user_id: params[0], product_id: Number(params[1]), quantity: Number(params[2]) };
        working.cart.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (upper.startsWith("UPDATE CART SET QUANTITY = $1 WHERE ID = $2 AND USER_ID = $3")) {
        const item = working.cart.find((c) => c.id === params[1] && String(c.user_id) === String(params[2]));
        if (!item) return { rows: [], rowCount: 0 };
        item.quantity = Number(params[0]);
        return { rows: [item], rowCount: 1 };
      }
      if (upper.startsWith("UPDATE CART SET QUANTITY = $1 WHERE USER_ID = $2 AND PRODUCT_ID = $3")) {
        const item = working.cart.find(
          (c) => String(c.user_id) === String(params[1]) && Number(c.product_id) === Number(params[2])
        );
        if (!item) return { rows: [], rowCount: 0 };
        item.quantity = Number(params[0]);
        return { rows: [item], rowCount: 1 };
      }
      if (upper.startsWith("DELETE FROM CART WHERE USER_ID = $1 AND PRODUCT_ID = $2")) {
        working.cart = working.cart.filter(
          (c) => !(String(c.user_id) === String(params[0]) && Number(c.product_id) === Number(params[1]))
        );
        return { rows: [], rowCount: 1 };
      }
      if (upper.startsWith("DELETE FROM CART WHERE USER_ID = $1")) {
        working.cart = working.cart.filter((c) => String(c.user_id) !== String(params[0]));
        return { rows: [], rowCount: 1 };
      }

      // Orders & payment transactions (same semantics as abaPaywayKhqr fixture)
      if (upper.includes("FROM ORDERS O JOIN PAYMENT_TRANSACTIONS PT ON PT.ORDER_ID = O.ID")) {
        const [userId, fingerprint] = params;
        const rows = working.orders
          .filter(
            (o) =>
              String(o.user_id) === String(userId) &&
              o.order_channel === "online" &&
              o.checkout_fingerprint === fingerprint
          )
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

      if (upper.startsWith("INSERT INTO ORDERS") && upper.includes("'AWAITING PAYMENT'")) {
        const [userId, totalPrice, paymentMethod, pickupLocation, fingerprint] = params;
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

      if (upper.includes("FROM ORDERS WHERE USER_ID = $1 AND ORDER_CHANNEL = 'ONLINE' AND PAYMENT_STATUS = 'PENDING'")) {
        const rows = working.orders
          .filter(
            (o) =>
              String(o.user_id) === String(params[0]) &&
              o.order_channel === "online" &&
              o.payment_status === "PENDING" &&
              o.status !== "Cancelled" &&
              o.status !== "Refunded"
          )
          .sort((a, b) => b.id - a.id);
        return { rows: rows.slice(0, 1), rowCount: Math.min(1, rows.length) };
      }

      if (upper.startsWith("SELECT * FROM ORDERS WHERE USER_ID = $1 ORDER BY")) {
        const rows = working.orders
          .filter((o) => String(o.user_id) === String(params[0]))
          .sort((a, b) => b.id - a.id);
        return { rows, rowCount: rows.length };
      }

      if (upper.startsWith("SELECT * FROM ORDERS WHERE ID = $1")) {
        if (upper.includes("FOR UPDATE")) {
          await lock(`row:orders:${params[0]}`);
          if (txSnapshot) {
            txSnapshot = structuredClone(state);
            working = txSnapshot;
          }
        }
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

      if (upper.startsWith("UPDATE ORDERS SET PAYMENT_STATUS = 'PAID'")) {
        const isRelease = upper.includes("RELEASED_TO_KITCHEN_AT = COALESCE");
        const order = working.orders.find((o) => {
          if (String(o.id) !== String(params[0])) return false;
          if (o.payment_status === "PAID") return false;
          if (isRelease && (o.released_to_kitchen_at !== null || o.status === "Cancelled" || o.status === "Refunded")) {
            return false;
          }
          return true;
        });
        if (!order) return { rows: [], rowCount: 0 };
        order.payment_status = "PAID";
        order.paid_at = order.paid_at || new Date();
        if (isRelease) {
          order.released_to_kitchen_at = order.released_to_kitchen_at || new Date();
          if (order.status === "Awaiting Payment") order.status = "Pending";
        }
        return { rows: [order], rowCount: 1 };
      }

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

      if (upper.startsWith("INSERT INTO AUDIT_LOGS")) {
        return { rows: [], rowCount: 1 };
      }

      throw new Error(`Unhandled Telegram fixture SQL: ${normalized}`);
    }

    return { query, release: unlockAll };
  }

  return {
    isMock: false,
    getState: () => state,
    async connect() {
      return createClient();
    },
    async query(sql, params) {
      const c = createClient();
      try {
        return await c.query(sql, params);
      } finally {
        c.release();
      }
    },
  };
}

function createStubAba({ checkHandler } = {}) {
  let generateCalls = 0;
  return {
    getGenerateCalls: () => generateCalls,
    async generateAbaKhqr({ tranId, amount, currency }) {
      generateCalls++;
      return {
        tranId,
        merchantId: TEST_ENV.ABA_MERCHANT_ID,
        amount,
        currency,
        qrImage: "data:image/png;base64,TG_KHQR_PNG",
        qrString: "000201010212TGKHQR",
        abapayDeeplink: `abamobilebank://ababank.com?tran_id=${tranId}`,
        appStore: "https://apps.apple.com/aba",
        playStore: "https://play.google.com/aba",
        providerStatusCode: "00",
        expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      };
    },
    async checkAbaTransaction({ tranId }) {
      if (checkHandler) return checkHandler({ tranId });
      return {
        status: { code: "00", message: "Success.", tran_id: tranId },
        data: {
          original_amount: 24.0,
          payment_amount: 24.0,
          payment_currency: "USD",
          payment_status: "APPROVED",
          payment_status_code: 0,
          apv: "APV_TG_001",
        },
      };
    },
  };
}

// ============================================================================
// 1. Bot /start in private chat + menu button + webhook secret
// ============================================================================
test("SUSHI-TG-001: Bot /start in private chat sends Order Sushi web_app button, ignores group chats, and enforces webhook secret", async () => {
  const apiCalls = [];
  const fetchImpl = async (url, opts) => {
    apiCalls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
  };

  // Bad webhook secret -> 401
  const badSecretRes = createMockRes();
  await handleTelegramWebhook(
    {
      headers: { "x-telegram-bot-api-secret-token": "wrong-secret" },
      body: { message: { chat: { id: 777, type: "private" }, text: "/start" } },
      env: TEST_ENV,
      fetchImpl,
    },
    badSecretRes
  );
  assert.equal(badSecretRes.statusCode, 401);
  assert.equal(apiCalls.length, 0);

  // Valid private /start -> sendMessage with Order Sushi web_app button
  const okRes = createMockRes();
  await handleTelegramWebhook(
    {
      headers: { "x-telegram-bot-api-secret-token": TEST_ENV.TELEGRAM_WEBHOOK_SECRET },
      body: { message: { chat: { id: 777, type: "private" }, text: "/start" } },
      env: TEST_ENV,
      fetchImpl,
    },
    okRes
  );
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.handled, true);
  assert.equal(apiCalls.length, 1);
  assert.ok(apiCalls[0].url.endsWith("/sendMessage"));
  assert.equal(apiCalls[0].body.chat_id, 777);
  assert.equal(apiCalls[0].body.reply_markup.inline_keyboard[0][0].text, "Order Sushi");
  assert.equal(
    apiCalls[0].body.reply_markup.inline_keyboard[0][0].web_app.url,
    TEST_ENV.TELEGRAM_MINI_APP_URL
  );

  // Group chat /start -> ignored cleanly
  const groupRes = createMockRes();
  await handleTelegramWebhook(
    {
      headers: { "x-telegram-bot-api-secret-token": TEST_ENV.TELEGRAM_WEBHOOK_SECRET },
      body: { message: { chat: { id: -1001, type: "group" }, text: "/start" } },
      env: TEST_ENV,
      fetchImpl,
    },
    groupRes
  );
  assert.equal(groupRes.statusCode, 200);
  assert.equal(groupRes.body.handled, false);
  assert.equal(apiCalls.length, 1);

  // Menu button setup helper
  await configureTelegramBotMenuButton({ env: TEST_ENV, fetchImpl });
  assert.equal(apiCalls.length, 2);
  assert.ok(apiCalls[1].url.endsWith("/setChatMenuButton"));
  assert.equal(apiCalls[1].body.menu_button.type, "web_app");
  assert.equal(apiCalls[1].body.menu_button.text, "Order Sushi");
  assert.equal(apiCalls[1].body.menu_button.web_app.url, TEST_ENV.TELEGRAM_MINI_APP_URL);
});

// ============================================================================
// 2. initData HMAC-SHA256 validation, age check, unique user mapping & anti-impersonation
// ============================================================================
test("SUSHI-TG-001: Validates initData HMAC and age, deduplicates by numeric telegram_user_id, and blocks username/display-name spoofing or staff escalation", async () => {
  const now = 1766000000;

  // Valid initData
  const validRaw = buildSignedInitData({
    user: { id: 50001, first_name: "Admin", last_name: "Boss", username: "boss_admin" },
    authDate: now - 30,
  });
  const validCheck = validateTelegramInitData(validRaw, {
    botToken: TEST_ENV.TELEGRAM_BOT_TOKEN,
    maxAgeSeconds: 3600,
    nowSeconds: now,
  });
  assert.equal(validCheck.valid, true);
  assert.equal(validCheck.telegramUser.id, 50001);

  // Tampered initData rejected
  const tampered = validRaw.replace("50001", "50002");
  const tamperedCheck = validateTelegramInitData(tampered, {
    botToken: TEST_ENV.TELEGRAM_BOT_TOKEN,
    maxAgeSeconds: 3600,
    nowSeconds: now,
  });
  assert.equal(tamperedCheck.valid, false);
  assert.equal(tamperedCheck.code, "SIGNATURE_MISMATCH");

  // Expired initData rejected
  const expiredRaw = buildSignedInitData({
    user: { id: 50001, first_name: "Guest" },
    authDate: now - 7200,
  });
  const expiredCheck = validateTelegramInitData(expiredRaw, {
    botToken: TEST_ENV.TELEGRAM_BOT_TOKEN,
    maxAgeSeconds: 3600,
    nowSeconds: now,
  });
  assert.equal(expiredCheck.valid, false);
  assert.equal(expiredCheck.code, "INIT_DATA_EXPIRED");

  // Matching username ("boss_admin") & display name ("Admin Boss") NEVER grants access to admin account (id=1)!
  const db = createTelegramFixtureDb();
  const resolved1 = await resolveTelegramCustomer({ pool: db, telegramUser: validCheck.telegramUser });
  assert.equal(resolved1.ok, true);
  assert.equal(resolved1.customer.role, "user");
  assert.notEqual(resolved1.customer.id, 1, "Must never link to existing admin account by username/display name");

  // Reopening with same numeric ID (even after changing username) maps to the exact same customer row (no duplicate)
  const resolved2 = await resolveTelegramCustomer({
    pool: db,
    telegramUser: { id: 50001, username: "alice_existing", displayName: "Alice Existing" },
  });
  assert.equal(resolved2.ok, true);
  assert.equal(resolved2.customer.id, resolved1.customer.id);
  assert.equal(
    db.getState().users.filter((u) => Number(u.telegram_user_id) === 50001).length,
    1
  );

  // Staff-role row linked to telegram_user_id=999999 is refused (403)
  const staffAttempt = await resolveTelegramCustomer({
    pool: db,
    telegramUser: { id: 999999, username: "cashier_tg", displayName: "Cashier Staff" },
  });
  assert.equal(staffAttempt.ok, false);
  assert.equal(staffAttempt.statusCode, 403);
  assert.equal(staffAttempt.code, "STAFF_ROLE_FORBIDDEN");

  // Verify migration SQL defines unique index on telegram_user_id
  const migrationSql = fs.readFileSync(
    path.resolve("database/migrations/002_telegram_mini_app.sql"),
    "utf8"
  );
  assert.ok(/CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+idx_users_telegram_user_id_unique/i.test(migrationSql));
});

// ============================================================================
// 3. Cart survival across close/reopen, server validation, isolation & graceful payment unavailability
// ============================================================================
test("SUSHI-TG-001: Cart survives closing/reopening Telegram, validates items/quantities/locations on server, enforces customer isolation, and keeps browsing usable when payment is unavailable", async () => {
  const db = createTelegramFixtureDb();
  const now = 1766000000;
  const initDataA = buildSignedInitData({
    user: { id: 70001, first_name: "Sora", username: "sora_tg" },
    authDate: now - 10,
  });
  const initDataB = buildSignedInitData({
    user: { id: 70002, first_name: "Kenji", username: "kenji_tg" },
    authDate: now - 10,
  });

  // Authenticate Customer A (with ABA unconfigured -> payment unavailable)
  const envNoAba = { ...TEST_ENV, ABA_MERCHANT_ID: "", ABA_API_KEY: "" };
  const authResA = createMockRes();
  await authenticateTelegramSession(
    { body: { initData: initDataA }, headers: {}, pool: db, env: envNoAba, nowSeconds: now },
    authResA
  );
  assert.equal(authResA.statusCode, 200);
  assert.equal(authResA.body.paymentAvailable, false);
  const customerA = authResA.body.customer;

  // Add 2x Salmon Nigiri ($12.00 each -> $24.00 server-computed, ignoring any client price)
  const addRes = createMockRes();
  await addTelegramCartItem(
    { tgUser: customerA, pool: db, body: { productId: 1, quantity: 2, price: 0.01 } },
    addRes
  );
  assert.equal(addRes.statusCode, 200);
  assert.equal(addRes.body.itemCount, 2);
  assert.equal(addRes.body.subtotal, "24.00");

  // Reject unavailable product & invalid quantity
  const missingProdRes = createMockRes();
  await addTelegramCartItem({ tgUser: customerA, pool: db, body: { productId: 999, quantity: 1 } }, missingProdRes);
  assert.equal(missingProdRes.statusCode, 404);

  const badQtyRes = createMockRes();
  await updateTelegramCartItem({ tgUser: customerA, pool: db, params: { productId: "1" }, body: { quantity: -5 } }, badQtyRes);
  assert.equal(badQtyRes.statusCode, 400);

  // Close & reopen Telegram (fresh auth with initDataA -> bootstrap recovers persisted cart!)
  const reopenReq = { headers: { "x-telegram-init-data": initDataA }, pool: db, env: envNoAba, nowSeconds: now + 60 };
  let authedReopen = false;
  await authenticateTelegramCustomer(reopenReq, createMockRes(), () => {
    authedReopen = true;
  });
  assert.equal(authedReopen, true);
  assert.equal(reopenReq.tgUser.id, customerA.id);

  const bootRes = createMockRes();
  await getTelegramBootstrap(reopenReq, bootRes);
  assert.equal(bootRes.statusCode, 200);
  assert.equal(bootRes.body.paymentAvailable, false);
  assert.ok(bootRes.body.paymentUnavailableReason.includes("unavailable"));
  assert.equal(bootRes.body.cart.itemCount, 2);
  assert.equal(bootRes.body.cart.subtotal, "24.00");

  // Closed pickup location rejected with 400
  const closedLocRes = createMockRes();
  await createTelegramOrder(
    { tgUser: customerA, pool: db, env: envNoAba, ip: "127.0.0.1", body: { pickup_location: "Closed Branch" } },
    closedLocRes
  );
  assert.equal(closedLocRes.statusCode, 400);
  assert.equal(closedLocRes.body.code, "INVALID_PICKUP_LOCATION");

  // Valid Open location while ABA unavailable -> 503 and cart preserved!
  const unavailPayRes = createMockRes();
  await createTelegramOrder(
    { tgUser: customerA, pool: db, env: envNoAba, ip: "127.0.0.1", body: { pickup_location: "Murakami Central" } },
    unavailPayRes
  );
  assert.equal(unavailPayRes.statusCode, 503);
  const cartAfter503 = createMockRes();
  await getTelegramCart({ tgUser: customerA, pool: db }, cartAfter503);
  assert.equal(cartAfter503.body.itemCount, 2);

  // Customer B has an isolated empty cart
  const authResB = createMockRes();
  await authenticateTelegramSession(
    { body: { initData: initDataB }, headers: {}, pool: db, env: TEST_ENV, nowSeconds: now },
    authResB
  );
  const cartB = createMockRes();
  await getTelegramCart({ tgUser: authResB.body.customer, pool: db }, cartB);
  assert.equal(cartB.body.itemCount, 0);
});

// ============================================================================
// 4. ABA KHQR checkout, idempotency, return recovery, verified release, & late-approval cancellation
// ============================================================================
test("SUSHI-TG-001: Reuses ABA KHQR workflow for same-phone deep link + KHQR image, deduplicates repeated taps, recovers on return, enforces owner isolation, and preserves cancellation on late approval", async () => {
  const db = createTelegramFixtureDb();
  const abaClient = createStubAba();
  const now = 1766000000;

  const initDataA = buildSignedInitData({ user: { id: 80001, first_name: "Hana" }, authDate: now - 5 });
  const initDataB = buildSignedInitData({ user: { id: 80002, first_name: "Riku" }, authDate: now - 5 });

  const authA = createMockRes();
  await authenticateTelegramSession({ body: { initData: initDataA }, headers: {}, pool: db, env: TEST_ENV, nowSeconds: now }, authA);
  const customerA = authA.body.customer;

  const authB = createMockRes();
  await authenticateTelegramSession({ body: { initData: initDataB }, headers: {}, pool: db, env: TEST_ENV, nowSeconds: now }, authB);
  const customerB = authB.body.customer;

  // Add 2x Salmon Nigiri ($24.00)
  await addTelegramCartItem({ tgUser: customerA, pool: db, body: { productId: 1, quantity: 2 } }, createMockRes());

  // Checkout tap 1
  const idemKey = `tg-${customerA.id}-Murakami Central-1x2`;
  for (const [time, code] of [["", "MISSING_REQUESTED_TIME"], ["2099-01-01T22:00", "OUTSIDE_BRANCH_HOURS"], ["2001-01-01T12:00", "REQUESTED_TIME_IN_PAST"]]) {
    const rejected = createMockRes();
    await createTelegramOrder({ tgUser: customerA, pool: db, env: TEST_ENV, abaClient,
      body: { pickup_location: "Murakami Central", requested_time: time } }, rejected);
    assert.equal(rejected.statusCode, 400);
    assert.equal(rejected.body.code, code);
  }
  const checkout1 = createMockRes();
  await createTelegramOrder(
    {
      tgUser: customerA,
      pool: db,
      env: TEST_ENV,
      ip: "127.0.0.1",
      abaClient,
      body: { pickup_location: "Murakami Central", requested_time: "2099-01-01T12:00", idempotency_key: idemKey },
    },
    checkout1
  );
  assert.equal(checkout1.statusCode, 201);
  assert.ok(checkout1.body.payment.abapayDeeplink.startsWith("abamobilebank://"));
  assert.match(checkout1.body.payment.mobilePath, /^\/aba-mobile\.html#[A-Za-z0-9]+\.[\w-]{43}$/);
  assert.ok(checkout1.body.payment.qrImage.startsWith("data:image/png;base64,"));
  const orderId = checkout1.body.orderId;
  const tranId = checkout1.body.payment.tranId;

  // Repeated tap with same idempotency_key reuses exact order & transaction (no duplicate!)
  const checkout2 = createMockRes();
  await createTelegramOrder(
    {
      tgUser: customerA,
      pool: db,
      env: TEST_ENV,
      ip: "127.0.0.1",
      abaClient,
      body: { pickup_location: "Murakami Central", requested_time: "2099-01-01T12:00", idempotency_key: idemKey },
    },
    checkout2
  );
  assert.equal(checkout2.statusCode, 200);
  assert.equal(checkout2.body.reused, true);
  assert.equal(checkout2.body.orderId, orderId);
  assert.equal(checkout2.body.payment.tranId, tranId);
  assert.equal(abaClient.getGenerateCalls(), 1);
  assert.equal(db.getState().orders.length, 1);

  // Return recovery: bootstrap returns activeOrder with original orderId & tranId
  const bootReturn = createMockRes();
  await getTelegramBootstrap({ tgUser: customerA, pool: db, env: TEST_ENV }, bootReturn);
  assert.equal(bootReturn.body.activeOrder.orderId, orderId);
  assert.equal(bootReturn.body.activeOrder.payment.tranId, tranId);

  // Customer B cannot read status or verify Customer A's order (403)
  const otherStatus = createMockRes();
  await getTelegramOrderStatus({ tgUser: customerB, pool: db, params: { id: orderId } }, otherStatus);
  assert.equal(otherStatus.statusCode, 403);

  const otherVerify = createMockRes();
  await verifyTelegramOrderPayment({ tgUser: customerB, pool: db, env: TEST_ENV, params: { id: orderId }, abaClient }, otherVerify);
  assert.equal(otherVerify.statusCode, 403);

  // Verify eligible order -> PAID + released to kitchen ONCE (separate payment & preparation statuses)
  const verifyRes = createMockRes();
  await verifyTelegramOrderPayment(
    { tgUser: customerA, pool: db, env: TEST_ENV, ip: "127.0.0.1", params: { id: orderId }, abaClient },
    verifyRes
  );
  assert.equal(verifyRes.statusCode, 200);
  assert.equal(verifyRes.body.paid, true);
  assert.equal(verifyRes.body.newlyReleased, true);
  assert.equal(verifyRes.body.paymentStatus, "PAID");
  assert.equal(verifyRes.body.orderStatus, "Pending");
  assert.ok(verifyRes.body.releasedToKitchenAt);

  // Second order: cancelled while ABA verification is in flight -> late approval preserves Cancelled & empty release
  await addTelegramCartItem({ tgUser: customerA, pool: db, body: { productId: 1, quantity: 2 } }, createMockRes());
  let signalStarted;
  const started = new Promise((r) => {
    signalStarted = r;
  });
  let releaseCheck;
  const gate = new Promise((r) => {
    releaseCheck = r;
  });
  const lateAba = createStubAba({
    checkHandler: async ({ tranId: tid }) => {
      signalStarted();
      await gate;
      return {
        status: { code: "00", message: "Success.", tran_id: tid },
        data: {
          original_amount: 24.0,
          payment_amount: 24.0,
          payment_currency: "USD",
          payment_status: "APPROVED",
          payment_status_code: 0,
          apv: "APV_TG_LATE_02",
        },
      };
    },
  });

  const order2Res = createMockRes();
  await createTelegramOrder(
    { tgUser: customerA, pool: db, env: TEST_ENV, ip: "127.0.0.1", abaClient: lateAba, body: { pickup_location: "Murakami Central", requested_time: "2099-01-01T13:00" } },
    order2Res
  );
  const order2Id = order2Res.body.orderId;

  const verify2Res = createMockRes();
  const verify2Promise = verifyTelegramOrderPayment(
    { tgUser: customerA, pool: db, env: TEST_ENV, ip: "127.0.0.1", params: { id: order2Id }, abaClient: lateAba },
    verify2Res
  );
  await started;

  const cancel2 = await updateStaffOrderStatusAtomically({
    pool: db,
    orderId: order2Id,
    nextStatus: "Cancelled",
    expectedStatus: "Awaiting Payment",
    expectedPaymentStatus: "PENDING",
  });
  assert.equal(cancel2.ok, true);

  releaseCheck();
  await verify2Promise;

  assert.equal(verify2Res.statusCode, 200);
  assert.equal(verify2Res.body.paid, true);
  assert.equal(verify2Res.body.newlyReleased, false);
  assert.equal(verify2Res.body.needsReconciliation, true);
  assert.equal(verify2Res.body.paymentStatus, "PAID");
  assert.equal(verify2Res.body.orderStatus, "Cancelled");
  assert.equal(verify2Res.body.releasedToKitchenAt, null);

  // My Orders list shows both orders with separate statuses & strips QR/deeplink on paid/cancelled orders
  const listRes = createMockRes();
  await listTelegramOrders({ tgUser: customerA, pool: db }, listRes);
  assert.equal(listRes.statusCode, 200);
  assert.equal(listRes.body.orders.length, 2);
  const cancelledItem = listRes.body.orders.find((o) => o.orderId === order2Id);
  assert.equal(cancelledItem.paymentStatus, "PAID");
  assert.equal(cancelledItem.orderStatus, "Cancelled");
  assert.equal(cancelledItem.needsReconciliation, true);
  assert.equal(cancelledItem.payment.qrImage, null);
  assert.equal(cancelledItem.payment.abapayDeeplink, null);
});

// ============================================================================
// 5. Telegram Mini App EJS view renders cleanly with zero EJS tokens in <script>
// ============================================================================
test("Opening the Mini App shows login first, even with Telegram launch data", () => {
  const html = ejs.render(fs.readFileSync("views/telegram/app.ejs", "utf8"), { title: "Sushi" });
  const login = html.match(/<section id="tg-login"[^>]*>/)?.[0];
  assert.ok(login && !login.includes("hidden"));
  for (const id of ["view-menu", "view-cart", "view-payment", "view-orders", "tg-nav"]) {
    assert.match(html, new RegExp('id="' + id + '" class="hidden '));
  }
  const fields = { disabled: true };
  const listeners = {};
  const requests = [];
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][1][1];
  vm.runInNewContext(script, {
    window: { Telegram: { WebApp: { initData: "launch-data", ready() {}, expand() {} } }, addEventListener() {} },
    document: {
      getElementById: id => id === "tg-login-fields" ? fields : {
        addEventListener(event, fn) { listeners[id + ":" + event] = fn; },
      },
      querySelectorAll: () => [],
      addEventListener() {},
    },
    fetch: url => requests.push(url),
  });
  assert.equal(fields.disabled, false);
  assert.equal(typeof listeners["tg-continue:click"], "function");
  assert.equal(typeof listeners["tg-login-form:submit"], "function");
  assert.deepEqual(requests, []);
});

test("SUSHI-TG-001: views/telegram/app.ejs renders cleanly and inline script parses with zero EJS tokens", () => {
  const tpl = fs.readFileSync(path.resolve("views/telegram/app.ejs"), "utf8");
  const rendered = ejs.render(tpl, { title: "Murakami Sushi · Telegram Ordering" });
  assert.ok(rendered.includes("telegram-web-app.js"));
  assert.ok(rendered.includes("Continue with Telegram"));
  assert.ok(rendered.includes('id="tg-switch-auth"'));
  assert.ok(rendered.includes('Sign Up'));
  assert.ok(rendered.includes('autocomplete="current-password"'));
  assert.ok(rendered.includes('autocomplete="username"'));
  assert.ok(rendered.includes('id="view-menu"'));
  assert.ok(rendered.includes('id="view-cart"'));
  assert.ok(rendered.includes('id="view-payment"'));
  assert.ok(rendered.includes('id="view-orders"'));

  const scripts = [...tpl.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 2);
  assert.equal(/<%|%>/.test(scripts[1][1]), false);
  new vm.Script(scripts[1][1], { filename: "telegram.app.ejs.js" });
});
