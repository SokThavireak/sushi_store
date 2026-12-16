import { logAuditEvent } from "../middleware/security.js";
import { validateStaffOrderMutation } from "../services/paymentWorkflow.js";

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
