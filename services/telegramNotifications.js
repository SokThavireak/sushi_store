import { callTelegramBotApi, getTelegramConfig } from "./telegramService.js";

export const NOTIFICATION_TYPES = {
  PAYMENT_RECEIPT: "PAYMENT_RECEIPT",
  STORE_CONFIRMATION: "STORE_CONFIRMATION",
  REFUND_PENDING: "REFUND_PENDING",
  REFUND_COMPLETED: "REFUND_COMPLETED",
};

export function buildRefundPendingMessage(order, refundCase) {
  const amount = Number(
    (refundCase && refundCase.amount_owed) || (order && order.total_price) || 0
  ).toFixed(2);
  const currency = (refundCase && refundCase.currency) || (order && order.currency) || "USD";
  const reasonLine =
    refundCase && refundCase.reason ? `Reason: ${refundCase.reason}` : null;
  return [
    `Murakami Sushi — Refund Pending`,
    `Order #${order.id} (${order.pickup_location || "Murakami Atelier"}) has been cancelled.`,
    `Your verified payment of $${amount} ${currency} has been recorded and a refund case is now pending with the branch.`,
    reasonLine,
    `Do not pay again. You will receive another message once your refund is completed.`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildRefundCompletedMessage(order, refundCase, payout = null) {
  const amount = Number(
    (payout && payout.amount) ||
      (refundCase && refundCase.refunded_amount) ||
      (order && order.total_price) ||
      0
  ).toFixed(2);
  const currency =
    (payout && payout.currency) ||
    (refundCase && refundCase.currency) ||
    (order && order.currency) ||
    "USD";
  const method =
    (payout && payout.refund_method) || (refundCase && refundCase.refund_method) || "Bank/Cash";
  const ref =
    (payout && payout.confirmation_reference) ||
    (refundCase && refundCase.confirmation_reference) ||
    null;
  return [
    `Murakami Sushi — Refund Completed`,
    `Order #${order.id} (${order.pickup_location || "Murakami Atelier"})`,
    `Refund Amount: $${amount} ${currency}`,
    `Method: ${method}`,
    ref ? `Confirmation Ref: ${ref}` : null,
    `Your refund has been completed and recorded.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Format the Telegram receipt message sent immediately after server-verified ABA KHQR payment.
 */
export function buildPaymentReceiptMessage(order, tx) {
  const isDelivery = String(order.fulfillment_type || "pickup").toLowerCase() === "delivery";
  const fulfillmentLine = isDelivery
    ? `Fulfillment: Delivery to ${order.delivery_location || "customer address"}`
    : `Fulfillment: Self-pickup at ${order.pickup_location || "selected branch"}`;
  const timeLine = order.requested_time_local
    ? `Requested Time: ${order.requested_time_local.replace("T", " ")}`
    : null;
  const refLine = tx && tx.tran_id ? `ABA Ref: ${tx.tran_id}` : null;

  return [
    `Murakami Sushi — Payment Receipt`,
    `Order #${order.id}`,
    `Branch: ${order.pickup_location || "Murakami Atelier"}`,
    fulfillmentLine,
    timeLine,
    `Total Paid: $${Number(order.total_price).toFixed(2)} ${order.currency || "USD"}`,
    refLine,
    `Status: Paid / Awaiting store confirmation`,
    `You will receive a separate message once the branch confirms your order for preparation.`,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Format the separate Telegram store-confirmation message sent when a cashier confirms the order.
 */
export function buildStoreConfirmationMessage(order) {
  const isDelivery = String(order.fulfillment_type || "pickup").toLowerCase() === "delivery";
  const fulfillmentLine = isDelivery
    ? `Delivery Address: ${order.delivery_location || "on file"}`
    : `Pickup Branch: ${order.pickup_location || "selected branch"}`;
  const timeLine = order.requested_time_local
    ? `Requested Time: ${order.requested_time_local.replace("T", " ")}`
    : null;

  return [
    `Murakami Sushi — Store Confirmation`,
    `Order #${order.id} has been confirmed by ${order.pickup_location || "our branch"}!`,
    `Status: Preparing`,
    fulfillmentLine,
    timeLine,
    `You can also track live order updates on the Murakami Sushi website.`,
  ]
    .filter(Boolean)
    .join("\n");
}

function isLegacyMockMissingTableError(err) {
  return Boolean(
    err &&
    !err.code &&
    typeof err.message === "string" &&
    /^(Unhandled|Unsupported)\b.*(mock|fixture)/i.test(err.message)
  );
}

/**
 * Persist a Telegram notification intent inside an existing DB transaction (`dbClient`)
 * or pool. Propagates real PostgreSQL errors so transactional callers roll back atomically.
 */
export async function enqueueOrderNotificationIntent(
  dbClient,
  { order, notificationType, text }
) {
  if (!dbClient || dbClient.isMock || !order) {
    return { queued: false, skipped: true, row: null, alreadySent: false };
  }

  let chatId = null;
  try {
    const userRes = await dbClient.query(
      "SELECT telegram_chat_id, telegram_user_id FROM users WHERE id = $1 LIMIT 1",
      [order.user_id]
    );
    if (userRes.rows.length > 0) {
      chatId = userRes.rows[0].telegram_chat_id || userRes.rows[0].telegram_user_id || null;
    }
  } catch (userErr) {
    if (!isLegacyMockMissingTableError(userErr)) {
      throw userErr;
    }
    chatId = null;
  }

  let row;
  try {
    const inserted = await dbClient.query(
      `INSERT INTO telegram_notifications (
         order_id, user_id, telegram_chat_id, notification_type, payload_text, status
       )
       VALUES ($1, $2, $3, $4, $5, 'PENDING')
       ON CONFLICT (order_id, notification_type) DO NOTHING
       RETURNING *`,
      [order.id, order.user_id, chatId, notificationType, text]
    );

    if (inserted.rows.length > 0) {
      row = inserted.rows[0];
    } else {
      const existing = await dbClient.query(
        "SELECT * FROM telegram_notifications WHERE order_id = $1 AND notification_type = $2 LIMIT 1",
        [order.id, notificationType]
      );
      row = existing.rows[0] || null;
      if (!row) {
        return { queued: false, skipped: false, row: null, alreadySent: false };
      }
      if (row.status === "SENT") {
        return { queued: true, skipped: false, row, alreadySent: true };
      }
      if (!row.telegram_chat_id && chatId) {
        await dbClient.query(
          "UPDATE telegram_notifications SET telegram_chat_id = $1, updated_at = NOW() WHERE id = $2",
          [chatId, row.id]
        );
        row.telegram_chat_id = chatId;
      }
    }
  } catch (dbErr) {
    if (isLegacyMockMissingTableError(dbErr)) {
      return { queued: false, skipped: true, row: null, alreadySent: false };
    }
    throw dbErr;
  }

  return { queued: true, skipped: false, row, alreadySent: false };
}

/**
 * Idempotently enqueue and attempt to send a Telegram order notification.
 * - Uses UNIQUE (order_id, notification_type) so repeated callbacks/clicks never duplicate messages.
 * - If Telegram is unavailable or not linked, preserves the order and marks the outbox row for retry.
 */
export async function enqueueAndSendOrderNotification({
  pool,
  order,
  notificationType,
  text,
  env = process.env,
  fetchImpl = fetch,
}) {
  if (!pool || pool.isMock || !order) {
    return { queued: false, sent: false, skipped: true };
  }

  let intent;
  try {
    intent = await enqueueOrderNotificationIntent(pool, { order, notificationType, text });
  } catch (dbErr) {
    console.warn(`[TG_NOTIFY_ENQUEUE_WARN] orderId=${order.id} type=${notificationType} err=${dbErr.message}`);
    return { queued: false, sent: false, error: dbErr.message };
  }

  if (!intent.queued || !intent.row) {
    return { queued: false, sent: false, skipped: Boolean(intent.skipped) };
  }
  if (intent.alreadySent) {
    return { queued: true, sent: true, alreadySent: true, notificationId: intent.row.id };
  }

  return attemptNotificationDelivery({ pool, notification: intent.row, env, fetchImpl });
}

/**
 * Attempt delivery of a single outbox row; records SENT or schedules retry on failure.
 */
export async function attemptNotificationDelivery({
  pool,
  notification,
  env = process.env,
  fetchImpl = fetch,
}) {
  const cfg = getTelegramConfig(env);
  const targetChatId = notification.telegram_chat_id;

  if (!targetChatId) {
    const errMsg = "Customer has not connected Telegram yet.";
    await pool.query(
      `UPDATE telegram_notifications
       SET status = 'PENDING',
           attempts = attempts + 1,
           last_error = $1,
           next_retry_at = NOW() + INTERVAL '1 minute',
           updated_at = NOW()
       WHERE id = $2`,
      [errMsg, notification.id]
    );
    return { queued: true, sent: false, retryable: true, notificationId: notification.id, error: errMsg };
  }

  if (!cfg.isConfigured) {
    const errMsg = "TELEGRAM_BOT_TOKEN is not configured.";
    await pool.query(
      `UPDATE telegram_notifications
       SET status = 'FAILED',
           attempts = attempts + 1,
           last_error = $1,
           next_retry_at = NOW() + INTERVAL '1 minute',
           updated_at = NOW()
       WHERE id = $2`,
      [errMsg, notification.id]
    );
    return { queued: true, sent: false, retryable: true, notificationId: notification.id, error: errMsg };
  }

  try {
    await callTelegramBotApi(
      "sendMessage",
      {
        chat_id: targetChatId,
        text: notification.payload_text,
      },
      { botToken: cfg.botToken, fetchImpl }
    );

    await pool.query(
      `UPDATE telegram_notifications
       SET status = 'SENT',
           attempts = attempts + 1,
           last_error = NULL,
           next_retry_at = NULL,
           sent_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [notification.id]
    );
    return { queued: true, sent: true, notificationId: notification.id };
  } catch (err) {
    const errMsg = err.message || "Telegram sendMessage failed";
    await pool.query(
      `UPDATE telegram_notifications
       SET status = 'FAILED',
           attempts = attempts + 1,
           last_error = $1,
           next_retry_at = NOW() + INTERVAL '1 minute',
           updated_at = NOW()
       WHERE id = $2`,
      [errMsg, notification.id]
    );
    console.warn(
      `[TG_NOTIFY_RETRY_SCHEDULED] notificationId=${notification.id} orderId=${notification.order_id} err=${errMsg}`
    );
    return { queued: true, sent: false, retryable: true, notificationId: notification.id, error: errMsg };
  }
}

/**
 * Retry pending/failed Telegram notifications once Telegram recovers.
 */
export async function retryPendingTelegramNotifications({
  pool,
  env = process.env,
  fetchImpl = fetch,
  limit = 25,
} = {}) {
  if (!pool || pool.isMock) {
    return { attempted: 0, sent: 0, failed: 0 };
  }

  const res = await pool.query(
    `SELECT *
     FROM telegram_notifications
     WHERE status IN ('PENDING', 'FAILED')
       AND telegram_chat_id IS NOT NULL
     ORDER BY id ASC
     LIMIT $1`,
    [limit]
  );

  let sent = 0;
  let failed = 0;
  for (const row of res.rows) {
    const outcome = await attemptNotificationDelivery({ pool, notification: row, env, fetchImpl });
    if (outcome.sent) sent += 1;
    else failed += 1;
  }

  return { attempted: res.rows.length, sent, failed };
}
