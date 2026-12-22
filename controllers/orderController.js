import { logAuditEvent } from "../middleware/security.js";
import {
  confirmPaidOrderByCashier,
  updateStaffOrderStatusAtomically,
} from "../services/paymentWorkflow.js";
import {
  getChefTicketForOrder,
  getCustomerReceiptForOrder,
  getDineInCheckoutSummary,
  initiateDineInKhqrPayment,
  settleDineInCashOrder,
  verifyDineInKhqrPayment,
} from "../services/dineInWorkflow.js";
import { retryPendingTelegramNotifications } from "../services/telegramNotifications.js";

// POST /api/staff/checkout/:id
// Supports Cash (requires explicit confirm_cash_received: true) and order-specific ABA_KHQR/QR
export const processStaffCheckout = async (req, res) => {
  try {
    const orderId = req.params.id;
    const { payment_method, confirm_cash_received, currency } = req.body || {};
    const pool = req.pool;

    if (payment_method === "Cash") {
      const result = await settleDineInCashOrder({
        pool,
        orderId,
        actor: req.user,
        confirmCashReceived: confirm_cash_received === true,
        currency: currency || null,
        env: req.env || process.env,
        ip: req.ip,
      });
      if (!result.ok) {
        return res.status(result.statusCode).json({
          error: result.error,
          ...(result.code ? { code: result.code } : {}),
          ...(result.paymentStatus ? { paymentStatus: result.paymentStatus } : {}),
          ...(result.orderStatus ? { orderStatus: result.orderStatus } : {}),
          ...(result.paymentMethod ? { paymentMethod: result.paymentMethod } : {}),
          ...(result.pendingPayment ? { pendingPayment: result.pendingPayment } : {}),
          ...(result.receipt ? { receipt: result.receipt } : {}),
        });
      }
      return res.status(200).json(result.payload);
    }

    if (payment_method === "QR" || payment_method === "ABA_KHQR") {
      const result = await initiateDineInKhqrPayment({
        pool,
        orderId,
        actor: req.user,
        currency: currency || "USD",
        ip: req.ip,
        env: req.env || process.env,
        ...(req.abaClient ? { abaClient: req.abaClient } : {}),
      });
      if (!result.ok) {
        return res.status(result.statusCode).json({
          error: result.error,
          ...(result.code ? { code: result.code } : {}),
          ...(result.paymentStatus ? { paymentStatus: result.paymentStatus } : {}),
          ...(result.orderStatus ? { orderStatus: result.orderStatus } : {}),
          ...(result.paymentMethod ? { paymentMethod: result.paymentMethod } : {}),
          ...(result.pendingPayment ? { pendingPayment: result.pendingPayment } : {}),
          ...(result.receipt ? { receipt: result.receipt } : {}),
        });
      }
      return res.status(result.statusCode).json(result.payload);
    }

    return res.status(400).json({ error: "Invalid payment method" });
  } catch (err) {
    console.error("Checkout Error:", err);
    return res.status(500).json({ error: "Server Error" });
  }
};

// GET /api/staff/orders/:id/checkout-summary
export const getStaffCheckoutSummaryApi = async (req, res) => {
  try {
    const result = await getDineInCheckoutSummary({
      pool: req.pool,
      orderId: req.params.id,
      actor: req.user,
      env: req.env || process.env,
    });
    if (!result.ok) {
      return res.status(result.statusCode).json({ error: result.error, ...(result.code ? { code: result.code } : {}) });
    }
    return res.status(200).json({ success: true, ...result.summary });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

// POST /api/staff/orders/:id/verify-khqr
export const verifyDineInKhqrApi = async (req, res) => {
  try {
    const result = await verifyDineInKhqrPayment({
      pool: req.pool,
      orderId: req.params.id,
      actor: req.user,
      ip: req.ip,
      env: req.env || process.env,
      ...(req.abaClient ? { abaClient: req.abaClient } : {}),
    });
    return res.status(result.statusCode).json(result.payload);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

// GET /api/admin/orders/:id/chef-ticket
export const getOrderChefTicketApi = async (req, res) => {
  try {
    const result = await getChefTicketForOrder({
      pool: req.pool,
      orderId: req.params.id,
      actor: req.user,
    });
    if (!result.ok) {
      return res.status(result.statusCode).json({
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
      });
    }
    return res.status(200).json({ success: true, chefTicket: result.chefTicket });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

// GET /api/admin/orders/:id/receipt
export const getOrderReceiptApi = async (req, res) => {
  try {
    const result = await getCustomerReceiptForOrder({
      pool: req.pool,
      orderId: req.params.id,
      actor: req.user,
    });
    if (!result.ok) {
      return res.status(result.statusCode).json({
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
      });
    }
    return res.status(200).json({ success: true, receipt: result.receipt });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};

// PATCH /api/admin/orders/:id/status
export const updateAdminOrderStatusApi = async (req, res) => {
  try {
    const db = req.pool;
    const result = await updateStaffOrderStatusAtomically({
      pool: db,
      orderId: req.params.id,
      actor: req.user,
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
      actor: req.user,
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
      actor: req.user,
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
      chefTicket: result.chefTicket || null,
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
