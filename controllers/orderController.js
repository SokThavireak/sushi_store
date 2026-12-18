import { logAuditEvent } from "../middleware/security.js";
import {
  confirmPaidOrderByCashier,
  updateStaffOrderStatusAtomically,
  validateStaffOrderMutation,
} from "../services/paymentWorkflow.js";
import { retryPendingTelegramNotifications } from "../services/telegramNotifications.js";

// POST: Process staff counter checkout for Cash or QR (preserves staff counter workflow, blocks online shortcuts)
export const processStaffCheckout = async (req, res) => {
  try {
    const orderId = req.params.id;
    const { payment_method } = req.body;
    const pool = req.pool;

    const orderRes = await pool.query("SELECT * FROM orders WHERE id = $1", [orderId]);
    if (orderRes.rows.length === 0) {
      return res.status(404).json({ error: "Order not found" });
    }

    const order = orderRes.rows[0];
    const guard = validateStaffOrderMutation(order, {
      nextPaymentMethod: payment_method,
      isStaffCheckout: true,
    });
    if (!guard.allowed) {
      return res.status(guard.statusCode).json({ error: guard.error });
    }

    if (payment_method === "Cash") {
      await pool.query(
        "UPDATE orders SET status = 'Completed', payment_method = 'Cash', payment_status = 'PAID', paid_at = COALESCE(paid_at, NOW()) WHERE id = $1",
        [orderId]
      );
      await logAuditEvent(pool, {
        userId: req.user?.id,
        role: req.user?.role,
        action: "STAFF_COUNTER_CASH_CHECKOUT",
        targetType: "ORDER",
        targetId: orderId,
        details: { payment_method: "Cash", order_channel: order.order_channel || "counter" },
        ip: req.ip,
      });
      return res.json({ success: true, method: "Cash" });
    } else if (payment_method === "QR") {
      await pool.query("UPDATE orders SET payment_method = 'QR' WHERE id = $1", [orderId]);
      return res.json({ success: true, method: "QR", redirectUrl: `/payment/${orderId}` });
    } else {
      return res.status(400).json({ error: "Invalid payment method" });
    }
  } catch (err) {
    console.error("Checkout Error:", err);
    return res.status(500).json({ error: "Server Error" });
  }
};

// PATCH /api/admin/orders/:id/status
export const updateAdminOrderStatusApi = async (req, res) => {
  try {
    const db = req.pool;
    const result = await updateStaffOrderStatusAtomically({
      pool: db,
      orderId: req.params.id,
      nextStatus: req.body.status,
      expectedStatus: req.body.expected_status,
      expectedPaymentStatus: req.body.expected_payment_status,
    });
    if (!result.ok) {
      return res.status(result.statusCode).json({
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
      });
    }
    await logAuditEvent(db, {
      userId: req.user?.id,
      role: req.user?.role,
      action: "UPDATE_ORDER_STATUS",
      targetType: "ORDER",
      targetId: req.params.id,
      details: { newStatus: req.body.status },
      ip: req.ip,
    });
    return res.json({
      success: true,
      message: `Order status updated to ${req.body.status}`,
      order: result.order,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

// POST /api/admin/orders/handle-request/:id
export const handleAdminOrderRequestApi = async (req, res) => {
  const { action } = req.body || {};
  let newStatus = "";
  let expectedStatus = "";
  if (action === "approve_cancel") { newStatus = "Cancelled"; expectedStatus = "Cancel Requested"; }
  if (action === "reject_cancel") { newStatus = "Pending"; expectedStatus = "Cancel Requested"; }
  if (action === "approve_refund") { newStatus = "Refunded"; expectedStatus = "Refund Requested"; }
  if (action === "reject_refund") { newStatus = "Completed"; expectedStatus = "Refund Requested"; }
  if (!newStatus) {
    return res.status(400).json({ error: "Invalid order request action" });
  }
  try {
    const db = req.pool;
    const result = await updateStaffOrderStatusAtomically({
      pool: db,
      orderId: req.params.id,
      nextStatus: newStatus,
      expectedStatus,
      expectedPaymentStatus: req.body.expected_payment_status,
    });
    if (!result.ok) {
      return res.status(result.statusCode).json({
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
      });
    }
    await logAuditEvent(db, {
      userId: req.user?.id,
      role: req.user?.role,
      action: `HANDLE_REQUEST_${action.toUpperCase()}`,
      targetType: "ORDER",
      targetId: req.params.id,
      details: { newStatus },
      ip: req.ip,
    });
    return res.json({
      success: true,
      message: `Request handled successfully: ${newStatus}`,
      order: result.order,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

// PUT /api/admin/orders/update/:id
export const updateAdminOrderDetailsApi = async (req, res) => {
  try {
    const db = req.pool;
    const result = await updateStaffOrderStatusAtomically({
      pool: db,
      orderId: req.params.id,
      nextStatus: req.body.status,
      nextPaymentMethod: req.body.payment_method,
      pickupLocation: req.body.pickup_location,
      tableNumber: req.body.table_number,
      expectedStatus: req.body.expected_status,
      expectedPaymentStatus: req.body.expected_payment_status,
      includeDetails: true,
    });
    if (!result.ok) {
      return res.status(result.statusCode).json({
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
      });
    }
    await logAuditEvent(db, {
      userId: req.user?.id,
      role: req.user?.role,
      action: "UPDATE_ORDER_DETAILS",
      targetType: "ORDER",
      targetId: req.params.id,
      details: { status: req.body.status, method: req.body.payment_method, table: req.body.table_number },
      ip: req.ip,
    });
    return res.json({
      success: true,
      message: "Order updated successfully",
      order: result.order,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

// POST /api/admin/orders/:id/confirm
export const confirmAdminOrderApi = async (req, res) => {
  try {
    const result = await confirmPaidOrderByCashier({
      pool: req.pool,
      orderId: req.params.id,
      actor: req.user,
      ip: req.ip,
      env: req.env || process.env,
      ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    });
    if (!result.ok) {
      return res.status(result.statusCode).json({
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
      });
    }
    return res.status(200).json({
      success: true,
      alreadyConfirmed: result.alreadyConfirmed,
      newlyConfirmed: result.newlyConfirmed,
      order: result.order,
      confirmationNotification: result.confirmationNotification || null,
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

// POST /api/admin/notifications/retry
export const retryTelegramNotificationsApi = async (req, res) => {
  try {
    const summary = await retryPendingTelegramNotifications({
      pool: req.pool,
      env: req.env || process.env,
      ...(req.fetchImpl ? { fetchImpl: req.fetchImpl } : {}),
    });
    return res.status(200).json({ success: true, ...summary });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
