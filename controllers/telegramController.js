import crypto from "crypto";
import bcrypt from "bcrypt";
import { closeAbaTransaction, getAbaConfig } from "../services/abaPayment.js";
import {
  ONLINE_PAYMENT_METHOD,
  createOrderFromCart,
  isOrderEligibleForKitchenRelease,
  isOrderPaidNeedingReconciliation,
  isOrderPaymentSettled,
  serializePaymentForClient,
  verifyOnlineOrderPayment,
} from "../services/paymentWorkflow.js";
import {
  getTelegramConfig,
  handleTelegramUpdate,
  resolveTelegramCustomer,
  signTelegramSessionToken,
  validateTelegramInitData,
  verifyTelegramSessionToken,
} from "../services/telegramService.js";
import { getBranchAvailabilityMap } from "../services/menuAvailability.js";
import { DEFAULT_STORE_TIMEZONE, getLocalDateParts } from "../services/branchSchedule.js";

const MAX_ITEM_QUANTITY = 99;

function getPaymentAvailability(pool, env) {
  if (!pool || pool.isMock || env.DEMO_MODE === "true") {
    return {
      paymentAvailable: false,
      paymentUnavailableReason:
        "ABA PayWay KHQR checkout requires durable storage and is currently unavailable. You can still browse the menu and edit your cart.",
    };
  }
  const abaConfig = getAbaConfig(env);
  if (!abaConfig.isConfigured) {
    return {
      paymentAvailable: false,
      paymentUnavailableReason:
        "ABA PayWay KHQR payment is currently unavailable. You can continue browsing the menu and saving items in your cart.",
    };
  }
  return {
    paymentAvailable: true,
    paymentUnavailableReason: null,
  };
}

// External browsers do not share Telegram's authenticated session. Scope the
// handoff to one transaction, and keep the token out of HTTP URLs and logs.
function mobileProof(tranId, env) {
  const secret = getTelegramConfig(env).sessionSecret;
  return secret ? crypto.createHmac("sha256", secret).update("aba-mobile:" + tranId).digest("base64url") : null;
}

function withMobileLink(payment, env) {
  if (!payment?.abapayDeeplink || !payment.tranId) return payment;
  const proof = mobileProof(payment.tranId, env);
  if (!proof) return payment;
  return { ...payment, mobilePath: `/aba-mobile.html#${payment.tranId}.${proof}` };
}

export async function resolveAbaMobile(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const match = /^([A-Za-z0-9]{1,20})\.([A-Za-z0-9_-]{43})$/.exec(String(req.body?.token || ""));
  const expected = match && mobileProof(match[1], req.env || process.env);
  if (!expected || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(match[2]))) {
    return res.sendStatus(403);
  }
  try {
    const { rows } = await req.pool.query(
      `SELECT pt.abapay_deeplink, pt.amount, pt.currency
         FROM payment_transactions pt JOIN orders o ON o.id = pt.order_id
        WHERE pt.tran_id = $1 AND pt.status = 'PENDING' AND pt.expires_at > NOW()
          AND o.order_channel = 'online' AND o.payment_status = 'PENDING'
          AND o.status = 'Awaiting Payment' AND pt.amount = o.total_price
          AND pt.currency = o.currency AND pt.provider = 'ABA_PAYWAY'`,
      [match[1]]
    );
    const tx = rows[0];
    if (!tx?.abapay_deeplink?.startsWith("abamobilebank://ababank.com?type=payway&qrcode=")) {
      return res.sendStatus(410);
    }
    return res.json({ link: tx.abapay_deeplink, amount: Number(tx.amount).toFixed(2), currency: tx.currency });
  } catch {
    return res.sendStatus(503);
  }
}

function sanitizePaymentForOrder(order, rawTx, env) {
  if (!rawTx) return null;
  const serialized = serializePaymentForClient(rawTx);
  if (isOrderPaymentSettled(order) || !isOrderEligibleForKitchenRelease(order)) {
    return {
      ...serialized,
      qrImage: null,
      qrString: null,
      abapayDeeplink: null,
    };
  }
  return withMobileLink(serialized, env);
}

async function loadCustomerCart(pool, userId) {
  const res = await pool.query(
    `SELECT c.id AS cart_id, c.product_id, c.quantity, p.name, p.category, p.price, p.image_url
     FROM cart c
     JOIN products p ON c.product_id = p.id
     WHERE c.user_id = $1
     ORDER BY c.id ASC`,
    [userId]
  );

  const items = res.rows.map((row) => {
    const unitPrice = Number(row.price);
    const quantity = Number(row.quantity);
    return {
      cartId: row.cart_id,
      productId: row.product_id,
      name: row.name,
      category: row.category,
      imageUrl: row.image_url || null,
      unitPrice: Number(unitPrice.toFixed(2)),
      quantity,
      lineTotal: Number((unitPrice * quantity).toFixed(2)),
    };
  });

  const subtotal = Number(
    items.reduce((sum, item) => sum + item.lineTotal, 0).toFixed(2)
  );
  const itemCount = items.reduce((sum, item) => sum + item.quantity, 0);

  return {
    items,
    itemCount,
    subtotal: subtotal.toFixed(2),
    currency: "USD",
  };
}

async function loadActiveOnlineOrder(pool, userId, env) {
  if (!pool || pool.isMock) return null;
  try {
    const orderRes = await pool.query(
      `SELECT *
       FROM orders
       WHERE user_id = $1
         AND order_channel = 'online'
         AND payment_status = 'PENDING'
         AND status NOT IN ('Cancelled', 'Refunded')
       ORDER BY id DESC
       LIMIT 1`,
      [userId]
    );
    if (orderRes.rows.length === 0) return null;
    const order = orderRes.rows[0];
    const txRes = await pool.query(
      "SELECT * FROM payment_transactions WHERE order_id = $1 ORDER BY id DESC LIMIT 1",
      [order.id]
    );
    const tx = txRes.rows[0] || null;
    return {
      orderId: order.id,
      orderChannel: order.order_channel || "online",
      pickupLocation: order.pickup_location,
      amount: Number(order.total_price).toFixed(2),
      currency: order.currency || "USD",
      paymentMethod: order.payment_method || ONLINE_PAYMENT_METHOD,
      paymentStatus: order.payment_status || "PENDING",
      orderStatus: order.status,
      paid: isOrderPaymentSettled(order),
      releasedToKitchenAt: order.released_to_kitchen_at || null,
      needsReconciliation: isOrderPaidNeedingReconciliation(order),
      createdAt: order.created_at || null,
      payment: sanitizePaymentForOrder(order, tx, env),
    };
  } catch {
    return null;
  }
}

/**
 * GET /tg
 * Render the mobile-first Murakami Telegram Mini App shell.
 */
export const renderTelegramMiniApp = (req, res) => {
  // Let Express match the route so /tg and /tg/ share Telegram's framing policy.
  res.removeHeader("X-Frame-Options");
  res.setHeader("Cache-Control", "no-store");
  return res.render("telegram/app", {
    title: "Murakami Sushi · Telegram Ordering",
    layout: false,
  });
};

/**
 * POST /api/telegram/webhook
 * Telegram Bot webhook handler for /start in private chats.
 */
export const handleTelegramWebhook = async (req, res) => {
  try {
    const env = req.env || process.env;
    const cfg = getTelegramConfig(env);

    if (cfg.webhookSecret) {
      const provided = String(req.headers["x-telegram-bot-api-secret-token"] || "");
      const providedBuf = Buffer.from(provided, "utf8");
      const expectedBuf = Buffer.from(cfg.webhookSecret, "utf8");
      if (
        providedBuf.length !== expectedBuf.length ||
        !crypto.timingSafeEqual(providedBuf, expectedBuf)
      ) {
        return res.status(401).json({ ok: false, error: "Invalid webhook secret token" });
      }
    }

    const result = await handleTelegramUpdate({
      update: req.body,
      pool: req.pool || null,
      env,
      ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    });

    if (result.statusCode && result.statusCode >= 400) {
      return res.status(result.statusCode).json({ ok: false, error: result.error });
    }

    return res.status(200).json({ ok: true, ...result });
  } catch (err) {
    console.error("[TELEGRAM_WEBHOOK_ERROR]", err.message);
    return res.status(500).json({ ok: false, error: "Webhook processing failed" });
  }
};

/**
 * Authenticate Telegram Mini App requests via validated initData or signed bearer token.
 * Strictly maps numeric Telegram user ID to a customer ('user') account.
 */
export const authenticateTelegramCustomer = async (req, res, next) => {
  try {
    const env = req.env || process.env;
    const cfg = getTelegramConfig(env);
    if (!cfg.isConfigured) {
      return res.status(503).json({
        error: "Telegram Mini App authentication is not configured on the server.",
        code: "TELEGRAM_NOT_CONFIGURED",
      });
    }

    const pool = req.pool;
    const initDataHeader = String(req.headers["x-telegram-init-data"] || "").trim();
    const authHeader = String(req.headers.authorization || "").trim();

    if (initDataHeader) {
      const validation = validateTelegramInitData(initDataHeader, {
        botToken: cfg.botToken,
        maxAgeSeconds: cfg.maxAgeSeconds,
        ...(typeof req.nowSeconds === "number" ? { nowSeconds: req.nowSeconds } : {}),
      });
      if (!validation.valid) {
        return res.status(401).json({ error: validation.error, code: validation.code });
      }
      const resolved = await resolveTelegramCustomer({
        pool,
        telegramUser: validation.telegramUser,
      });
      if (!resolved.ok) {
        return res.status(resolved.statusCode).json({
          error: resolved.error,
          ...(resolved.code ? { code: resolved.code } : {}),
        });
      }
      req.tgUser = resolved.customer;
      return next();
    }

    if (authHeader.toLowerCase().startsWith("bearer ")) {
      const token = authHeader.slice(7).trim();
      const verified = verifyTelegramSessionToken(token, {
        secret: cfg.sessionSecret,
        ...(typeof req.nowSeconds === "number" ? { nowSeconds: req.nowSeconds } : {}),
      });
      if (!verified.valid) {
        return res.status(401).json({ error: verified.error, code: "INVALID_SESSION_TOKEN" });
      }

      if (verified.loginEmail && verified.demo !== Boolean(pool.isMock)) {
        return res.status(401).json({ error: "Please log in again." });
      }
      const userRes = verified.loginEmail
        ? await pool.query("SELECT id, email, role FROM users WHERE id = $1 AND email = $2 LIMIT 1",
            [verified.userId, verified.loginEmail])
        : await pool.query(
            "SELECT id, email, role, telegram_user_id, telegram_username, telegram_display_name FROM users WHERE id = $1 AND telegram_user_id = $2 LIMIT 1",
            [verified.userId, verified.telegramUserId]
          );
      if (userRes.rows.length === 0) {
        return res.status(401).json({ error: "Telegram customer account not found." });
      }
      const user = userRes.rows[0];
      if (String(user.role || "").toLowerCase() !== "user") {
        return res.status(403).json({
          error: "Telegram Mini App access is restricted to customer accounts.",
          code: "STAFF_ROLE_FORBIDDEN",
        });
      }

      req.tgUser = {
        id: user.id,
        email: user.email,
        role: "user",
        telegramUserId: verified.telegramUserId,
        username: user.telegram_username || null,
        displayName: verified.loginEmail ? user.email.split("@")[0] : user.telegram_display_name || `Guest ${user.telegram_user_id}`,
      };
      return next();
    }

    return res.status(401).json({
      error: "Telegram authentication required. Open this Mini App from Telegram.",
      code: "MISSING_TELEGRAM_AUTH",
    });
  } catch (err) {
    console.error("[TELEGRAM_AUTH_ERROR]", err.message);
    return res.status(500).json({ error: "Authentication error" });
  }
};

/**
 * POST /api/tg/auth
 * Validate Telegram initData, upsert customer by numeric Telegram ID, return signed token.
 */
export const authenticateTelegramSession = async (req, res) => {
  try {
    const env = req.env || process.env;
    const cfg = getTelegramConfig(env);
    if (!cfg.isConfigured) {
      return res.status(503).json({
        error: "Telegram Mini App authentication is not configured on the server.",
        code: "TELEGRAM_NOT_CONFIGURED",
      });
    }

    const rawInitData = String(
      req.body?.initData || req.headers["x-telegram-init-data"] || ""
    ).trim();
    const validation = validateTelegramInitData(rawInitData, {
      botToken: cfg.botToken,
      maxAgeSeconds: cfg.maxAgeSeconds,
      ...(typeof req.nowSeconds === "number" ? { nowSeconds: req.nowSeconds } : {}),
    });

    if (!validation.valid) {
      return res.status(401).json({ error: validation.error, code: validation.code });
    }

    // Email accounts remain separate from Telegram-only customer records.
    const registering = req.body?.mode === "register";
    const byEmail = registering || req.body?.email !== undefined || req.body?.password !== undefined;
    let resolved;
    if (byEmail) {
      const { email, password } = req.body;
      if (typeof email !== "string" || !email.trim() || email.length > 254 ||
          typeof password !== "string" || !password || password.length > 1024) {
        return res.status(400).json({ error: "Enter your email and password." });
      }
      if (req.pool.isMock && env.DEMO_MODE !== "true") {
        return res.status(503).json({ error: "Customer login is temporarily unavailable." });
      }
      const address = email.trim().toLowerCase();
      let account;
      if (registering) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) || address.endsWith("@telegram.murakami.local")) {
          return res.status(400).json({ error: "Enter a valid email address." });
        }
        if (password.length < 6 || Buffer.byteLength(password) > 72) {
          return res.status(400).json({ error: "Use at least 6 characters and no more than 72 bytes for your password." });
        }
        const result = await req.pool.query(
          `INSERT INTO users (email, password, role) VALUES ($1, $2, 'user')
           ON CONFLICT (email) DO NOTHING RETURNING id, email, role`,
          [address, await bcrypt.hash(password, 10)]
        );
        account = result.rows[0];
        if (!account) {
          return res.status(409).json({ error: "This email already has an account. Log in instead." });
        }
      } else {
        const result = await req.pool.query(
          `SELECT id, email, role, password FROM users WHERE email = $1 OR email = $2
           ORDER BY (email = $1) DESC LIMIT 1`, [email.trim(), address]
        );
        account = result.rows[0];
        if (account?.role !== "user" || !account.password || !(await bcrypt.compare(password, account.password))) {
          return res.status(401).json({ error: "Check your customer email and password." });
        }
      }
      resolved = { ok: true, customer: {
        id: account.id, email: account.email, role: "user",
        displayName: account.email.split("@")[0], telegramUserId: validation.telegramUser.id,
      } };
    } else {
      resolved = await resolveTelegramCustomer({
        pool: req.pool,
        telegramUser: validation.telegramUser,
      });
    }
    if (!resolved.ok) {
      return res.status(resolved.statusCode).json({
        error: resolved.error,
        ...(resolved.code ? { code: resolved.code } : {}),
      });
    }

    const token = signTelegramSessionToken(
      {
        userId: resolved.customer.id,
        loginEmail: byEmail ? resolved.customer.email : undefined,
        demo: req.pool.isMock,
        telegramUserId: resolved.customer.telegramUserId,
        ttlSeconds: cfg.maxAgeSeconds,
      },
      {
        secret: cfg.sessionSecret,
        ...(typeof req.nowSeconds === "number" ? { nowSeconds: req.nowSeconds } : {}),
      }
    );

    const availability = getPaymentAvailability(req.pool, env);

    return res.status(200).json({
      authenticated: true,
      token,
      customer: resolved.customer,
      ...availability,
    });
  } catch (err) {
    console.error("[TELEGRAM_AUTH_ENDPOINT_ERROR]", err.message);
    return res.status(500).json({ error: "Unable to authenticate Telegram session." });
  }
};

/**
 * GET /api/tg/bootstrap
 * Load catalog, open pickup locations, persisted cart, active pending order, and payment status.
 */
export const getTelegramBootstrap = async (req, res) => {
  try {
    const pool = req.pool;
    const env = req.env || process.env;

    const [productsRes, categoriesRes, locationsRes, cart, activeOrder] = await Promise.all([
      // Older catalogs have no description column.
      pool.query(`SELECT id, name, category, price, image_url, is_best_seller,
                         to_jsonb(products)->>'description' AS description
                  FROM products ORDER BY id ASC`),
      pool.query("SELECT id, name FROM categories ORDER BY id ASC"),
      pool.query("SELECT id, name, status, hours_mon_fri, hours_sat_sun FROM locations WHERE status = 'Open' ORDER BY id ASC"),
      loadCustomerCart(pool, req.tgUser.id),
      loadActiveOnlineOrder(pool, req.tgUser.id, env),
    ]);

    const availability = getPaymentAvailability(pool, env);
    const requestedBranch = String(req.query?.branch || "").trim();
    const matchedLoc = locationsRes.rows.find(
      (l) => l.name === requestedBranch || String(l.id) === requestedBranch
    );
    const selectedBranch = matchedLoc ? matchedLoc.name : locationsRes.rows[0]?.name || null;
    const branchAvailMap = await getBranchAvailabilityMap(pool, selectedBranch);

    return res.status(200).json({
      customer: req.tgUser,
      categories: categoriesRes.rows,
      selectedBranch,
      products: productsRes.rows.map((p) => {
        const entry = branchAvailMap.get(Number(p.id));
        const isAvailable = entry ? entry.isAvailable : true;
        return {
          id: p.id,
          name: p.name,
          category: p.category,
          price: Number(Number(p.price).toFixed(2)),
          imageUrl: p.image_url || null,
          isBestSeller: Boolean(p.is_best_seller),
          description: p.description || null,
          isAvailable,
          availabilityStatus: isAvailable ? "AVAILABLE" : "SOLD_OUT",
        };
      }),
      locations: locationsRes.rows,
      storeTimezone: env.STORE_TIMEZONE || DEFAULT_STORE_TIMEZONE,
      storeTime: getLocalDateParts(new Date(), env.STORE_TIMEZONE || DEFAULT_STORE_TIMEZONE).localIso,
      cart,
      activeOrder,
      ...availability,
    });
  } catch (err) {
    console.error("[TELEGRAM_BOOTSTRAP_ERROR]", err.message);
    return res.status(500).json({ error: "Unable to load Telegram storefront." });
  }
};

/**
 * GET /api/tg/cart
 */
export const getTelegramCart = async (req, res) => {
  try {
    const cart = await loadCustomerCart(req.pool, req.tgUser.id);
    return res.status(200).json(cart);
  } catch (err) {
    console.error("[TELEGRAM_GET_CART_ERROR]", err.message);
    return res.status(500).json({ error: "Unable to load cart." });
  }
};

/**
 * POST /api/tg/cart/items
 * Server-validated add/increment item to the authenticated customer's persisted cart.
 */
export const addTelegramCartItem = async (req, res) => {
  try {
    const pool = req.pool;
    const productId = Number(req.body?.productId);
    const rawQty = req.body?.quantity === undefined ? 1 : Number(req.body.quantity);

    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ error: "Invalid productId." });
    }
    if (!Number.isInteger(rawQty) || rawQty < 1 || rawQty > MAX_ITEM_QUANTITY) {
      return res.status(400).json({ error: `Quantity must be an integer between 1 and ${MAX_ITEM_QUANTITY}.` });
    }

    const prodRes = await pool.query("SELECT id, name, price FROM products WHERE id = $1 LIMIT 1", [productId]);
    if (prodRes.rows.length === 0) {
      return res.status(404).json({ error: "Selected menu item is unavailable." });
    }

    const existing = await pool.query(
      "SELECT id, quantity FROM cart WHERE user_id = $1 AND product_id = $2 LIMIT 1",
      [req.tgUser.id, productId]
    );

    if (existing.rows.length > 0) {
      const nextQty = Math.min(MAX_ITEM_QUANTITY, Number(existing.rows[0].quantity) + rawQty);
      await pool.query(
        "UPDATE cart SET quantity = $1 WHERE id = $2 AND user_id = $3",
        [nextQty, existing.rows[0].id, req.tgUser.id]
      );
    } else {
      await pool.query(
        "INSERT INTO cart (user_id, product_id, quantity) VALUES ($1, $2, $3)",
        [req.tgUser.id, productId, rawQty]
      );
    }

    const cart = await loadCustomerCart(pool, req.tgUser.id);
    return res.status(200).json(cart);
  } catch (err) {
    console.error("[TELEGRAM_ADD_CART_ERROR]", err.message);
    return res.status(500).json({ error: "Unable to update cart." });
  }
};

/**
 * PATCH /api/tg/cart/items/:productId
 * Set exact quantity (0 removes item) for the authenticated customer's persisted cart.
 */
export const updateTelegramCartItem = async (req, res) => {
  try {
    const pool = req.pool;
    const productId = Number(req.params.productId);
    const quantity = Number(req.body?.quantity);

    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ error: "Invalid productId." });
    }
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_ITEM_QUANTITY) {
      return res.status(400).json({ error: `Quantity must be an integer between 0 and ${MAX_ITEM_QUANTITY}.` });
    }

    if (quantity === 0) {
      await pool.query("DELETE FROM cart WHERE user_id = $1 AND product_id = $2", [
        req.tgUser.id,
        productId,
      ]);
    } else {
      const prodRes = await pool.query("SELECT id FROM products WHERE id = $1 LIMIT 1", [productId]);
      if (prodRes.rows.length === 0) {
        return res.status(404).json({ error: "Selected menu item is unavailable." });
      }
      const updated = await pool.query(
        "UPDATE cart SET quantity = $1 WHERE user_id = $2 AND product_id = $3 RETURNING id",
        [quantity, req.tgUser.id, productId]
      );
      if (updated.rows.length === 0) {
        await pool.query(
          "INSERT INTO cart (user_id, product_id, quantity) VALUES ($1, $2, $3)",
          [req.tgUser.id, productId, quantity]
        );
      }
    }

    const cart = await loadCustomerCart(pool, req.tgUser.id);
    return res.status(200).json(cart);
  } catch (err) {
    console.error("[TELEGRAM_UPDATE_CART_ERROR]", err.message);
    return res.status(500).json({ error: "Unable to update cart item." });
  }
};

/**
 * DELETE /api/tg/cart/items/:productId
 */
export const removeTelegramCartItem = async (req, res) => {
  try {
    const productId = Number(req.params.productId);
    if (!Number.isInteger(productId) || productId <= 0) {
      return res.status(400).json({ error: "Invalid productId." });
    }
    await req.pool.query("DELETE FROM cart WHERE user_id = $1 AND product_id = $2", [
      req.tgUser.id,
      productId,
    ]);
    const cart = await loadCustomerCart(req.pool, req.tgUser.id);
    return res.status(200).json(cart);
  } catch (err) {
    console.error("[TELEGRAM_DELETE_CART_ERROR]", err.message);
    return res.status(500).json({ error: "Unable to remove cart item." });
  }
};

/**
 * POST /api/tg/orders
 * Server-validated pickup checkout reusing the reviewed ABA PayWay KHQR workflow.
 */
export const createTelegramOrder = async (req, res) => {
  try {
    const pool = req.pool;
    const env = req.env || process.env;
    const pickupLocation = String(req.body?.pickup_location || req.body?.pickupLocation || "").trim();
    const idempotencyKey = String(req.body?.idempotency_key || req.body?.idempotencyKey || "").trim();

    if (!pickupLocation) {
      return res.status(400).json({ error: "Please select an open pickup location." });
    }

    // Validate pickup location against existing Open locations on the server
    const locRes = await pool.query(
      "SELECT id, name, status FROM locations WHERE name = $1 AND status = 'Open' LIMIT 1",
      [pickupLocation]
    );
    if (locRes.rows.length === 0) {
      return res.status(400).json({
        error: "Selected pickup location is invalid or currently closed.",
        code: "INVALID_PICKUP_LOCATION",
      });
    }

    // Reuse the reviewed ABA KHQR online order creation workflow
    const result = await createOrderFromCart({
      pool,
      user: req.tgUser,
      telegramPickupTime: String(req.body?.requested_time || "").trim(),
      body: {
        pickup_location: locRes.rows[0].name,
        payment_method: ONLINE_PAYMENT_METHOD,
        idempotency_key: idempotencyKey || undefined,
      },
      ip: req.ip,
      env,
      ...(req.abaClient ? { abaClient: req.abaClient } : {}),
      ...(req.auditLogger ? { auditLogger: req.auditLogger } : {}),
    });

    if (result.payload.payment) result.payload.payment = withMobileLink(result.payload.payment, env);
    return res.status(result.statusCode).json(result.payload);
  } catch (err) {
    console.error("[TELEGRAM_CREATE_ORDER_ERROR]", err.message);
    return res.status(500).json({ error: "Unable to create Telegram order." });
  }
};

export async function cancelTelegramOrder(req, res) {
  const env = req.env || process.env;
  const config = getAbaConfig(env);
  const userId = req.tgUser.id;
  const id = req.params.id;
  if (!/^[1-9]\d{0,9}$/.test(id) || Number(id) > 2147483647) {
    return res.status(400).json({ error: "Invalid order number." });
  }
  let client;
  try {
    client = await req.pool.connect();
    await client.query("BEGIN");
    const { rows: [order] } = await client.query(
      "SELECT * FROM orders WHERE id = $1 AND user_id = $2 AND order_channel = 'online' FOR UPDATE",
      [id, userId]
    );
    const reject = async (code, error) => {
      await client.query("ROLLBACK");
      return res.status(code).json({ error });
    };
    if (!order) return await reject(404, "Order not found.");
    const cancelled = { orderId: order.id, orderStatus: "Cancelled", paymentStatus: "CANCELLED", paid: false, payment: null };
    if (order.status === "Cancelled" && order.payment_status === "CANCELLED") {
      await client.query("COMMIT");
      return res.json(cancelled);
    }
    const unpaid = ["PENDING", "DECLINED", "EXPIRED"];
    if (order.status !== "Awaiting Payment" || !unpaid.includes(order.payment_status) ||
        order.payment_method !== ONLINE_PAYMENT_METHOD || order.paid_at || order.released_to_kitchen_at) {
      return await reject(409, "Only unpaid pickup orders can be cancelled here. Contact the branch for help.");
    }
    const { rows: [tx] } = await client.query(
      "SELECT * FROM payment_transactions WHERE order_id = $1 ORDER BY id DESC LIMIT 1 FOR UPDATE", [order.id]
    );
    if (!tx || tx.provider !== "ABA_PAYWAY" || !unpaid.includes(tx.status) ||
        !config.isConfigured || tx.merchant_id !== config.merchantId) {
      return await reject(409, "Unable to confirm payment status. Check your order before trying again.");
    }
    // Lock in the same order as verification. Never close an already settled payment.
    if (tx.status === "PENDING") {
      const close = req.abaClient?.closeAbaTransaction || closeAbaTransaction;
      if (!await close({ tranId: tx.tran_id }, { env })) {
        return await reject(409, "ABA did not confirm cancellation. Check payment status before trying again.");
      }
      await client.query(
        `UPDATE payment_transactions SET status = 'CANCELLED', provider_payment_status = 'CANCELLED',
         updated_at = NOW() WHERE id = $1`, [tx.id]
      );
    }
    await client.query(
      `UPDATE orders SET status = 'Cancelled', payment_status = 'CANCELLED',
       cancelled_at = NOW(), cancelled_by = $2, cancelled_by_role = 'user',
       cancellation_reason = 'Customer cancelled unpaid order in Telegram' WHERE id = $1`,
      [order.id, String(userId)]
    );
    await client.query("COMMIT");
    return res.json(cancelled);
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    console.error("[TELEGRAM_CANCEL_ERROR]", err.code || err.name);
    return res.status(503).json({ error: "Cancellation could not be confirmed. Check your order before paying." });
  } finally {
    client?.release();
  }
}

/**
 * GET /api/tg/orders
 * List orders belonging strictly to the authenticated Telegram customer.
 */
export const listTelegramOrders = async (req, res) => {
  try {
    const pool = req.pool;
    const ordersRes = await pool.query(
      "SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC, id DESC",
      [req.tgUser.id]
    );

    const orders = [];
    for (const order of ordersRes.rows) {
      let tx = null;
      if (!pool.isMock) {
        try {
          const txRes = await pool.query(
            "SELECT * FROM payment_transactions WHERE order_id = $1 ORDER BY id DESC LIMIT 1",
            [order.id]
          );
          tx = txRes.rows[0] || null;
        } catch {
          tx = null;
        }
      }
      orders.push({
        orderId: order.id,
        pickupLocation: order.pickup_location,
        requestedTimeLocal: order.requested_time_local,
        amount: Number(order.total_price).toFixed(2),
        currency: order.currency || "USD",
        paymentMethod: order.payment_method,
        paymentStatus: order.payment_status || "UNPAID",
        orderStatus: order.status,
        paid: isOrderPaymentSettled(order),
        releasedToKitchenAt: order.released_to_kitchen_at || null,
        needsReconciliation: isOrderPaidNeedingReconciliation(order),
        createdAt: order.created_at || null,
        payment: sanitizePaymentForOrder(order, tx, req.env || process.env),
      });
    }

    return res.status(200).json({ orders });
  } catch (err) {
    console.error("[TELEGRAM_LIST_ORDERS_ERROR]", err.message);
    return res.status(500).json({ error: "Unable to load orders." });
  }
};

/**
 * GET /api/tg/orders/:id/status
 * Authenticated owner-only order & payment status snapshot (used on return from ABA Mobile).
 */
export const getTelegramOrderStatus = async (req, res) => {
  try {
    const pool = req.pool;
    const orderId = req.params.id;

    const orderRes = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    if (orderRes.rows.length === 0) {
      return res.status(404).json({ error: "Order not found" });
    }

    const order = orderRes.rows[0];
    if (String(order.user_id) !== String(req.tgUser.id)) {
      return res.status(403).json({ error: "Access Denied: You do not own this order." });
    }

    let tx = null;
    if (!pool.isMock) {
      const txRes = await pool.query(
        "SELECT * FROM payment_transactions WHERE order_id = $1 ORDER BY id DESC LIMIT 1",
        [order.id]
      );
      tx = txRes.rows[0] || null;
    }

    return res.status(200).json({
      orderId: order.id,
      orderChannel: order.order_channel || "online",
      pickupLocation: order.pickup_location,
      paymentMethod: order.payment_method,
      paymentStatus: order.payment_status || "UNPAID",
      orderStatus: order.status,
      amount: Number(order.total_price).toFixed(2),
      currency: order.currency || "USD",
      paid: isOrderPaymentSettled(order),
      releasedToKitchenAt: order.released_to_kitchen_at || null,
      needsReconciliation: isOrderPaidNeedingReconciliation(order),
      payment: sanitizePaymentForOrder(order, tx, req.env || process.env),
    });
  } catch (err) {
    console.error("[TELEGRAM_ORDER_STATUS_ERROR]", err.message);
    return res.status(500).json({ error: "Unable to load order status." });
  }
};

/**
 * POST /api/tg/orders/:id/verify
 * Authenticated owner-only server-side ABA PayWay verification reusing verifyOnlineOrderPayment.
 */
export const verifyTelegramOrderPayment = async (req, res) => {
  try {
    const pool = req.pool;
    const env = req.env || process.env;
    const orderId = req.params.id;

    const orderRes = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    if (orderRes.rows.length === 0) {
      return res.status(404).json({ error: "Order not found" });
    }

    const order = orderRes.rows[0];
    if (String(order.user_id) !== String(req.tgUser.id)) {
      return res.status(403).json({ error: "Access Denied: You do not own this order." });
    }

    const result = await verifyOnlineOrderPayment({
      pool,
      orderId: order.id,
      actor: req.tgUser,
      ip: req.ip,
      env,
      ...(req.abaClient ? { abaClient: req.abaClient } : {}),
      ...(req.auditLogger ? { auditLogger: req.auditLogger } : {}),
    });

    if (result.payload.payment) result.payload.payment = withMobileLink(result.payload.payment, env);
    return res.status(result.statusCode).json(result.payload);
  } catch (err) {
    console.error("[TELEGRAM_VERIFY_ORDER_ERROR]", err.message);
    return res.status(500).json({ error: "Unable to verify payment." });
  }
};
