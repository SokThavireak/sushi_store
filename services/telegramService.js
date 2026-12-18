import crypto from "crypto";

export const DEFAULT_TELEGRAM_INIT_DATA_MAX_AGE_SECONDS = 86400; // 24 hours
export const TELEGRAM_FUTURE_SKEW_SECONDS = 60;
export const TELEGRAM_API_BASE_URL = "https://api.telegram.org";

/**
 * Load Telegram Bot & Mini App configuration from server environment.
 * Never exposes secrets to client responses.
 */
export function getTelegramConfig(env = process.env) {
  const botToken = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  const botUsername = String(env.TELEGRAM_BOT_USERNAME || "").trim().replace(/^@/, "");
  const webhookSecret = String(env.TELEGRAM_WEBHOOK_SECRET || "").trim();
  const baseUrl = String(env.BASE_URL || "").trim().replace(/\/+$/, "");
  const rawMiniAppUrl = String(env.TELEGRAM_MINI_APP_URL || "").trim();
  const miniAppUrl = rawMiniAppUrl || (baseUrl ? `${baseUrl}/tg` : "");

  const parsedMaxAge = Number(env.TELEGRAM_INIT_DATA_MAX_AGE_SECONDS);
  const maxAgeSeconds =
    Number.isFinite(parsedMaxAge) && parsedMaxAge > 0
      ? Math.floor(parsedMaxAge)
      : DEFAULT_TELEGRAM_INIT_DATA_MAX_AGE_SECONDS;

  const sessionSecret = String(env.SESSION_SECRET || "").trim() || botToken;

  return {
    botToken,
    botUsername,
    webhookSecret,
    miniAppUrl,
    maxAgeSeconds,
    sessionSecret,
    isConfigured: Boolean(botToken),
    hasHttpsMiniAppUrl: /^https:\/\//i.test(miniAppUrl),
  };
}

/**
 * Validate Telegram WebApp initData HMAC-SHA256 signature and auth_date age on the server.
 * Spec: https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function validateTelegramInitData(
  rawInitData,
  {
    botToken,
    maxAgeSeconds = DEFAULT_TELEGRAM_INIT_DATA_MAX_AGE_SECONDS,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = {}
) {
  if (!botToken || typeof botToken !== "string" || !botToken.trim()) {
    return {
      valid: false,
      code: "TELEGRAM_NOT_CONFIGURED",
      error: "Telegram bot token is not configured on the server.",
    };
  }

  if (!rawInitData || typeof rawInitData !== "string" || !rawInitData.trim()) {
    return {
      valid: false,
      code: "MISSING_INIT_DATA",
      error: "Missing Telegram initData.",
    };
  }

  const params = new URLSearchParams(rawInitData);
  const providedHash = String(params.get("hash") || "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(providedHash)) {
    return {
      valid: false,
      code: "INVALID_HASH",
      error: "Invalid Telegram initData signature.",
    };
  }

  const rawAuthDate = params.get("auth_date");
  const authDate = Number(rawAuthDate);
  if (!rawAuthDate || !Number.isInteger(authDate) || authDate <= 0) {
    return {
      valid: false,
      code: "INVALID_AUTH_DATE",
      error: "Invalid Telegram auth_date.",
    };
  }

  if (authDate - nowSeconds > TELEGRAM_FUTURE_SKEW_SECONDS) {
    return {
      valid: false,
      code: "FUTURE_AUTH_DATE",
      error: "Telegram initData timestamp is in the future.",
    };
  }

  if (nowSeconds - authDate > maxAgeSeconds) {
    return {
      valid: false,
      code: "INIT_DATA_EXPIRED",
      error: "Telegram session has expired. Please reopen the Mini App from Telegram.",
    };
  }

  // Build data_check_string from sorted key=value pairs excluding hash
  const pairs = [];
  for (const [key, value] of params.entries()) {
    if (key === "hash") continue;
    pairs.push([key, value]);
  }
  pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.map(([k, v]) => `${k}=${v}`).join("\n");

  const secretKey = crypto
    .createHmac("sha256", "WebAppData")
    .update(botToken.trim())
    .digest();
  const expectedHash = crypto
    .createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  const providedBuf = Buffer.from(providedHash, "hex");
  const expectedBuf = Buffer.from(expectedHash, "hex");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return {
      valid: false,
      code: "SIGNATURE_MISMATCH",
      error: "Telegram initData signature verification failed.",
    };
  }

  const rawUser = params.get("user");
  if (!rawUser) {
    return {
      valid: false,
      code: "MISSING_USER",
      error: "Telegram initData does not contain a user payload.",
    };
  }

  let parsedUser;
  try {
    parsedUser = JSON.parse(rawUser);
  } catch {
    return {
      valid: false,
      code: "INVALID_USER_JSON",
      error: "Telegram user payload is malformed.",
    };
  }

  const numericId = Number(parsedUser?.id);
  if (!Number.isSafeInteger(numericId) || numericId <= 0) {
    return {
      valid: false,
      code: "INVALID_USER_ID",
      error: "Telegram user ID must be a valid positive integer.",
    };
  }

  const firstName = String(parsedUser.first_name || "").trim();
  const lastName = String(parsedUser.last_name || "").trim();
  const username = parsedUser.username ? String(parsedUser.username).trim() : null;
  const displayName = [firstName, lastName].filter(Boolean).join(" ").trim() || username || `Guest ${numericId}`;

  return {
    valid: true,
    authDate,
    telegramUser: {
      id: numericId,
      username,
      firstName,
      lastName,
      displayName,
    },
  };
}

/**
 * Map a verified numeric Telegram user ID to a customer account in `users`.
 * - Uses ONLY numeric telegram_user_id (unique DB constraint prevents duplicates).
 * - NEVER matches by username, display_name, or email.
 * - NEVER grants access to a staff/admin role.
 */
export async function resolveTelegramCustomer({ pool, telegramUser }) {
  if (!pool) {
    return { ok: false, statusCode: 503, error: "Database unavailable." };
  }

  const tgId = Number(telegramUser?.id);
  if (!Number.isSafeInteger(tgId) || tgId <= 0) {
    return { ok: false, statusCode: 400, error: "Invalid numeric Telegram user ID." };
  }

  const syntheticEmail = `tg_${tgId}@telegram.murakami.local`;
  const username = telegramUser.username ? String(telegramUser.username).slice(0, 100) : null;
  const displayName = String(telegramUser.displayName || `Guest ${tgId}`).slice(0, 200);

  const upsertRes = await pool.query(
    `INSERT INTO users (email, password, role, telegram_user_id, telegram_username, telegram_display_name)
     VALUES ($1, NULL, 'user', $2, $3, $4)
     ON CONFLICT (telegram_user_id) WHERE telegram_user_id IS NOT NULL
     DO UPDATE SET
       telegram_username = EXCLUDED.telegram_username,
       telegram_display_name = EXCLUDED.telegram_display_name
     RETURNING id, email, role, telegram_user_id, telegram_username, telegram_display_name`,
    [syntheticEmail, tgId, username, displayName]
  );

  const user = upsertRes.rows[0];
  if (!user) {
    return { ok: false, statusCode: 500, error: "Unable to resolve Telegram customer account." };
  }

  // Strictly enforce customer-only access; Telegram Mini App auth can never grant staff/admin roles.
  if (String(user.role || "").toLowerCase() !== "user") {
    return {
      ok: false,
      statusCode: 403,
      code: "STAFF_ROLE_FORBIDDEN",
      error: "Telegram Mini App access is restricted to customer accounts.",
    };
  }

  return {
    ok: true,
    statusCode: 200,
    customer: {
      id: user.id,
      email: user.email,
      role: "user",
      telegramUserId: Number(user.telegram_user_id),
      username: user.telegram_username || null,
      displayName: user.telegram_display_name || displayName,
    },
  };
}

/**
 * Create a short-lived HMAC-signed bearer token bound to the verified customer ID & Telegram user ID.
 */
export function signTelegramSessionToken(
  { userId, telegramUserId, loginEmail, demo, ttlSeconds = DEFAULT_TELEGRAM_INIT_DATA_MAX_AGE_SECONDS },
  { secret, nowSeconds = Math.floor(Date.now() / 1000) }
) {
  const payload = {
    uid: userId,
    tgid: Number(telegramUserId),
    ...(loginEmail ? { loginEmail, demo: Boolean(demo) } : {}),
    role: "user",
    exp: nowSeconds + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyTelegramSessionToken(
  token,
  { secret, nowSeconds = Math.floor(Date.now() / 1000) }
) {
  if (!token || typeof token !== "string" || !secret) {
    return { valid: false, error: "Missing session token." };
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, error: "Malformed session token." };
  }
  const [encoded, providedSig] = parts;
  const expectedSig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { valid: false, error: "Invalid session token signature." };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return { valid: false, error: "Malformed session token payload." };
  }

  if (!payload || payload.role !== "user" || !payload.uid || !Number.isSafeInteger(payload.tgid)) {
    return { valid: false, error: "Invalid session token claims." };
  }
  if (!Number.isFinite(payload.exp) || nowSeconds >= payload.exp) {
    return { valid: false, error: "Telegram session token expired." };
  }

  return {
    valid: true,
    userId: payload.uid,
    telegramUserId: payload.tgid,
    ...(payload.loginEmail ? { loginEmail: payload.loginEmail, demo: payload.demo } : {}),
  };
}

/**
 * Call Telegram Bot API method via HTTPS fetch.
 */
export async function callTelegramBotApi(
  method,
  body,
  { botToken, fetchImpl = fetch }
) {
  if (!botToken) {
    throw new Error("TELEGRAM_BOT_TOKEN is required to call Telegram Bot API.");
  }
  const url = `${TELEGRAM_API_BASE_URL}/bot${botToken}/${method}`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) {
    const err = new Error(json.description || `Telegram Bot API error (${res.status})`);
    err.statusCode = res.status;
    err.telegramResponse = json;
    throw err;
  }
  return json;
}

/**
 * Build the /start reply payload for a private Telegram bot chat.
 */
export function buildStartCommandReply({ chatId, miniAppUrl }) {
  return {
    chat_id: chatId,
    text:
      "Welcome to Murakami Sushi Atelier.\n\nTap Order Sushi below to browse our menu, build your pickup cart, and pay with ABA PayWay KHQR.",
    reply_markup: {
      inline_keyboard: [
        [
          {
            text: "Order Sushi",
            web_app: { url: miniAppUrl },
          },
        ],
      ],
    },
  };
}

/**
 * Generate a one-time deep-link token so an authenticated website customer can link
 * their Telegram chat via https://t.me/<bot>?start=link_<token>.
 */
export async function createTelegramLinkToken({ pool, userId, env = process.env }) {
  if (!pool || pool.isMock) {
    return { ok: false, statusCode: 503, error: "Telegram account linking requires durable storage." };
  }
  const cfg = getTelegramConfig(env);
  const token = crypto.randomBytes(18).toString("hex");
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

  await pool.query(
    `UPDATE users
     SET telegram_link_token = $1,
         telegram_link_expires_at = $2
     WHERE id = $3`,
    [token, expiresAt, userId]
  );

  const deepLinkUrl = cfg.botUsername
    ? `https://t.me/${cfg.botUsername}?start=link_${token}`
    : null;

  return {
    ok: true,
    statusCode: 200,
    token,
    botUsername: cfg.botUsername || null,
    deepLinkUrl,
    startCommand: `/start link_${token}`,
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * Handle an incoming Telegram Bot webhook update.
 * - Supports `/start link_<token>` in private chats to link a website customer's Telegram chat.
 * - Responds to `/start` in private chats with an "Order Sushi" web_app button.
 */
export async function handleTelegramUpdate({
  update,
  pool = null,
  env = process.env,
  fetchImpl = fetch,
}) {
  const message = update?.message;
  if (!message || !message.chat || message.chat.type !== "private") {
    return { handled: false, reason: "ignored_non_private_or_non_message" };
  }

  const text = String(message.text || "").trim();
  const startMatch = text.match(/^\/start(?:@\w+)?(?:\s+(\S+))?$/i);
  if (!startMatch) {
    return { handled: false, reason: "ignored_non_start_command" };
  }

  const cfg = getTelegramConfig(env);
  if (!cfg.isConfigured) {
    return {
      handled: false,
      statusCode: 503,
      reason: "bot_token_missing",
      error: "TELEGRAM_BOT_TOKEN is not configured.",
    };
  }

  const startArg = startMatch[1] ? String(startMatch[1]).trim() : "";
  if (startArg.startsWith("link_") && pool && !pool.isMock) {
    const linkToken = startArg.slice(5);
    const tgUserId = Number(message.from?.id);
    const tgChatId = Number(message.chat.id);
    const tgUsername = message.from?.username ? String(message.from.username).slice(0, 100) : null;
    const displayName = [message.from?.first_name, message.from?.last_name]
      .filter(Boolean)
      .join(" ")
      .trim() || tgUsername || `Guest ${tgUserId}`;

    const linkRes = await pool.query(
      `UPDATE users
       SET telegram_user_id = $1,
           telegram_chat_id = $2,
           telegram_username = $3,
           telegram_display_name = $4,
           telegram_link_token = NULL,
           telegram_link_expires_at = NULL
       WHERE telegram_link_token = $5
         AND (telegram_link_expires_at IS NULL OR telegram_link_expires_at > NOW())
       RETURNING id, email, telegram_user_id, telegram_chat_id`,
      [tgUserId, tgChatId, tgUsername, displayName, linkToken]
    );

    const linked = linkRes.rows.length > 0;
    const replyText = linked
      ? "Your Telegram chat is now connected to Murakami Sushi. You will receive payment receipts and branch confirmations here."
      : "This Telegram connection link is invalid or has expired. Please request a new Connect Telegram link from the checkout page.";

    const apiResult = await callTelegramBotApi(
      "sendMessage",
      {
        chat_id: tgChatId,
        text: replyText,
      },
      { botToken: cfg.botToken, fetchImpl }
    );

    return {
      handled: true,
      command: "/start link",
      linked,
      userId: linked ? linkRes.rows[0].id : null,
      chatId: tgChatId,
      telegramResult: apiResult,
    };
  }

  if (!cfg.hasHttpsMiniAppUrl) {
    return {
      handled: false,
      statusCode: 503,
      reason: "https_mini_app_url_required",
      error: "TELEGRAM_MINI_APP_URL must be a valid https:// URL.",
    };
  }

  const payload = buildStartCommandReply({
    chatId: message.chat.id,
    miniAppUrl: cfg.miniAppUrl,
  });

  const apiResult = await callTelegramBotApi("sendMessage", payload, {
    botToken: cfg.botToken,
    fetchImpl,
  });

  return {
    handled: true,
    command: "/start",
    chatId: message.chat.id,
    miniAppUrl: cfg.miniAppUrl,
    telegramResult: apiResult,
  };
}

/**
 * Configure the Telegram Bot persistent Menu Button to open the Mini App.
 */
export async function configureTelegramBotMenuButton({
  env = process.env,
  fetchImpl = fetch,
}) {
  const cfg = getTelegramConfig(env);
  if (!cfg.isConfigured) {
    throw new Error("TELEGRAM_BOT_TOKEN is required.");
  }
  if (!cfg.hasHttpsMiniAppUrl) {
    throw new Error("TELEGRAM_MINI_APP_URL must be a valid https:// URL.");
  }
  return callTelegramBotApi(
    "setChatMenuButton",
    {
      menu_button: {
        type: "web_app",
        text: "Order Sushi",
        web_app: { url: cfg.miniAppUrl },
      },
    },
    { botToken: cfg.botToken, fetchImpl }
  );
}

/**
 * Configure the Telegram Bot webhook URL (with optional secret token).
 */
export async function configureTelegramWebhook({
  webhookUrl,
  env = process.env,
  fetchImpl = fetch,
}) {
  const cfg = getTelegramConfig(env);
  if (!cfg.isConfigured) {
    throw new Error("TELEGRAM_BOT_TOKEN is required.");
  }
  const targetUrl =
    String(webhookUrl || "").trim() ||
    (env.BASE_URL ? `${String(env.BASE_URL).replace(/\/+$/, "")}/api/telegram/webhook` : "");
  if (!/^https:\/\//i.test(targetUrl)) {
    throw new Error("Webhook URL must be a valid https:// URL.");
  }

  const body = {
    url: targetUrl,
    allowed_updates: ["message"],
  };
  if (cfg.webhookSecret) {
    body.secret_token = cfg.webhookSecret;
  }

  return callTelegramBotApi("setWebhook", body, {
    botToken: cfg.botToken,
    fetchImpl,
  });
}
