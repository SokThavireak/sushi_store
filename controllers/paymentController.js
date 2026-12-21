import { canAccessOrder } from "../middleware/auth.js";
import {
  isOnlineOrder,
  isOrderAwaitingCashierConfirmation,
  isOrderEligibleForKitchenRelease,
  isOrderPaidNeedingReconciliation,
  isOrderPaymentSettled,
  serializePaymentForClient,
  verifyOnlineOrderPayment,
} from "../services/paymentWorkflow.js";
import { verifyDineInKhqrPayment } from "../services/dineInWorkflow.js";
import { getCustomerRefundStatus } from "../services/refundWorkflow.js";

/**
 * GET /payment/:id
 * Render the ABA PayWay KHQR payment & verification page for an authorized order.
 */
export const renderPaymentPage = async (req, res) => {
  try {
    const orderId = req.params.id;
    const pool = req.pool;

    const orderRes = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    if (orderRes.rows.length === 0) return res.redirect("/");

    const order = orderRes.rows[0];

    if (!canAccessOrder(req.user, order)) {
      return res
        .status(403)
        .send("Access Denied: You do not have permission to view this payment page.");
    }

    let payment = null;
    if (!pool.isMock) {
      try {
        const txRes = await pool.query(
          "SELECT * FROM payment_transactions WHERE order_id = $1 ORDER BY id DESC LIMIT 1",
          [orderId]
        );
        if (txRes.rows.length > 0) {
          payment = serializePaymentForClient(txRes.rows[0]);
          if (isOrderPaymentSettled(order) || !isOrderEligibleForKitchenRelease(order)) {
            payment = {
              ...payment,
              qrImage: null,
              qrString: null,
              abapayDeeplink: null,
            };
          }
        }
      } catch (txErr) {
        console.error("[PAYMENT_PAGE_TX_LOOKUP_ERROR]", txErr.message);
      }
    }

    const amount = parseFloat(order.total_price).toFixed(2);
    const refundStatus = await getCustomerRefundStatus(pool, order.id);

    return res.render("website/payment", {
      title: "ABA PayWay KHQR Payment",
      layout: "layouts",
      orderId: order.id,
      amount,
      order,
      payment,
      refundStatus,
      isOnline: isOnlineOrder(order),
      awaitingConfirmation: isOrderAwaitingCashierConfirmation(order),
      needsReconciliation: isOrderPaidNeedingReconciliation(order),
    });
  } catch (err) {
    console.error("[PAYMENT_PAGE_ERROR]", err.message);
    return res.redirect("/orders");
  }
};

/**
 * POST /payment/confirm/:id
 * Legacy demo self-confirmation endpoint — permanently disabled.
 */
export const rejectDirectPaymentConfirm = (req, res) => {
  return res.status(410).json({
    error:
      "Direct payment confirmation is disabled. Online orders can only be settled through verified ABA PayWay KHQR.",
  });
};

/**
 * GET /api/payments/orders/:id/status
 * Authenticated order & payment status snapshot (owner or staff only).
 */
export const getOrderPaymentStatus = async (req, res) => {
  try {
    const orderId = req.params.id;
    const pool = req.pool;

    const orderRes = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    if (orderRes.rows.length === 0) {
      return res.status(404).json({ error: "Order not found" });
    }

    const order = orderRes.rows[0];
    if (!canAccessOrder(req.user, order)) {
      return res.status(403).json({ error: "Access Denied: You do not own this order." });
    }

    let payment = null;
    if (!pool.isMock) {
      const txRes = await pool.query(
        "SELECT * FROM payment_transactions WHERE order_id = $1 ORDER BY id DESC LIMIT 1",
        [orderId]
      );
      if (txRes.rows.length > 0) {
        payment = serializePaymentForClient(txRes.rows[0]);
      }
    }

    const refundStatus = await getCustomerRefundStatus(pool, order.id);

    return res.json({
      orderId: order.id,
      orderChannel: order.order_channel || "counter",
      fulfillmentType: order.fulfillment_type || "pickup",
      pickupLocation: order.pickup_location || null,
      refundStatus,
      deliveryLocation: order.delivery_location || null,
      customerPhone: order.customer_phone || null,
      requestedTimeLocal: order.requested_time_local || null,
      paymentMethod: order.payment_method,
      paymentStatus: order.payment_status || "UNPAID",
      orderStatus: order.status,
      amount: parseFloat(order.total_price).toFixed(2),
      currency: order.currency || "USD",
      paid: String(order.payment_status || "").toUpperCase() === "PAID",
      awaitingConfirmation: isOrderAwaitingCashierConfirmation(order),
      releasedToKitchenAt: order.released_to_kitchen_at || null,
      needsReconciliation: isOrderPaidNeedingReconciliation(order),
      payment,
    });
  } catch (err) {
    console.error("[PAYMENT_STATUS_ERROR]", err.message);
    return res.status(500).json({ error: "Unable to load payment status" });
  }
};

/**
 * POST /api/payments/orders/:id/verify
 * Authenticated server-side ABA PayWay check-transaction-2 verification.
 */
export const verifyOrderPayment = async (req, res) => {
  try {
    const orderId = req.params.id;
    const pool = req.pool;

    const orderRes = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    if (orderRes.rows.length === 0) {
      return res.status(404).json({ error: "Order not found" });
    }

    const order = orderRes.rows[0];
    if (!canAccessOrder(req.user, order)) {
      return res.status(403).json({ error: "Access Denied: You do not own this order." });
    }

    const result = await verifyOnlineOrderPayment({
      pool,
      orderId: order.id,
      actor: req.user,
      ip: req.ip,
      ...(req.abaClient ? { abaClient: req.abaClient } : {}),
    });

    return res.status(result.statusCode).json(result.payload);
  } catch (err) {
    console.error("[PAYMENT_VERIFY_ERROR]", err.message);
    return res.status(500).json({ error: "Error verifying payment" });
  }
};

/**
 * POST /api/payments/aba/callback
 * ABA PayWay callback trigger. NEVER trusts callback payload alone;
 * always re-verifies the persisted transaction via server-side check-transaction-2.
 */
export const handleAbaCallback = async (req, res) => {
  try {
    const pool = req.pool;
    if (!pool || pool.isMock) {
      return res.status(503).json({ received: false, error: "Durable storage unavailable" });
    }

    const tranId = String(req.body?.tran_id || req.query?.tran_id || "").trim();
    if (!tranId) {
      return res.status(400).json({ received: false, error: "Missing tran_id" });
    }

    const txRes = await pool.query(
      "SELECT order_id, tran_id FROM payment_transactions WHERE tran_id = $1 LIMIT 1",
      [tranId]
    );
    if (txRes.rows.length === 0) {
      return res.status(404).json({ received: false, error: "Unknown transaction reference" });
    }

    const { order_id } = txRes.rows[0];
    const orderLookup = await pool.query("SELECT * FROM orders WHERE id = $1", [order_id]);
    const isDineIn = orderLookup.rows[0] && String(orderLookup.rows[0].order_channel || "").toLowerCase() === "counter";

    const result = isDineIn
      ? await verifyDineInKhqrPayment({
          pool,
          orderId: order_id,
          tranId,
          actor: { id: "aba-callback", role: "system" },
          ip: req.ip,
          ...(req.abaClient ? { abaClient: req.abaClient } : {}),
        })
      : await verifyOnlineOrderPayment({
          pool,
          orderId: order_id,
          tranId,
          actor: { id: "aba-callback", role: "system" },
          ip: req.ip,
          ...(req.abaClient ? { abaClient: req.abaClient } : {}),
        });

    return res.status(200).json({
      received: true,
      verified: Boolean(result.payload?.paid),
      outcome:
        result.payload?.outcome ||
        (result.payload?.duplicatePaymentDetected ? "DUPLICATE_PAYMENT" : "UNCERTAIN"),
      duplicatePaymentDetected: Boolean(result.payload?.duplicatePaymentDetected),
      newlyReleased: Boolean(result.payload?.newlyReleased),
      needsReconciliation: Boolean(
        result.payload?.needsReconciliation || result.payload?.duplicatePaymentDetected
      ),
      refundCaseId:
        result.payload?.refundCaseId ??
        result.payload?.excessPaymentLiability?.id ??
        null,
      excessPaymentLiability: result.payload?.excessPaymentLiability || null,
      paymentStatus: result.payload?.paymentStatus || null,
      orderStatus: result.payload?.orderStatus || null,
      releasedToKitchenAt: result.payload?.releasedToKitchenAt || null,
    });
  } catch (err) {
    console.error("[ABA_CALLBACK_ERROR]", err.message);
    return res.status(500).json({ received: false, error: "Callback verification failed" });
  }
};
