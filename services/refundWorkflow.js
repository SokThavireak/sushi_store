import { logAuditEvent } from "../middleware/security.js";
import { DEFAULT_CURRENCY } from "./abaPayment.js";
import {
  isOrderPaymentSettled,
  resolveStaffBranchScope,
  verifyStaffBranchAccessForOrder,
} from "./paymentWorkflow.js";
import {
  NOTIFICATION_TYPES,
  buildRefundCompletedMessage,
  buildRefundPendingMessage,
  enqueueAndSendOrderNotification,
} from "./telegramNotifications.js";

export const REFUND_CASE_STATUSES = {
  REFUND_REQUIRED: "REFUND_REQUIRED",
  APPROVED: "APPROVED",
  COMPLETED: "COMPLETED",
};

export const REFUND_METHODS = {
  ABA_KHQR_EXTERNAL: "ABA_KHQR_EXTERNAL",
  BANK_TRANSFER: "BANK_TRANSFER",
  CASH: "CASH",
};

/**
 * Agreed owner policy for cancellation & refund permissions.
 * ABA PayWay refund execution API is not available in this integration,
 * so ABA/bank refunds require external execution evidence + confirmation reference.
 */
export const REFUND_POLICY = {
  abaAutomatedRefundAvailable: false,
  canCancelAndOpenRefund: ["admin", "manager", "store_manager", "cashier", "staff"],
  canApproveRefund: ["admin", "manager", "store_manager"],
  canApprovePartialRefund: ["admin", "manager"],
  canCompleteExternalBankRefund: ["admin", "manager", "store_manager"],
  canCompleteCashDrawerRefund: ["admin", "manager", "store_manager", "cashier"],
};

const refundLocks = new Map();

async function withRefundLock(key, fn) {
  const lockKey = String(key);
  const previous = refundLocks.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  refundLocks.set(lockKey, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (refundLocks.get(lockKey) === chained) {
      refundLocks.delete(lockKey);
    }
  }
}

function toCents(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return NaN;
  return Math.round(num * 100);
}

function centsToDecimal(cents) {
  return Number((cents / 100).toFixed(2));
}

export function formatRefundCaseForDisplay(row) {
  if (!row) return null;
  const status = String(row.status || REFUND_CASE_STATUSES.REFUND_REQUIRED).toUpperCase();
  let statusLabel = "Refund required";
  let customerStatus = "PENDING";
  let customerLabel = "Refund pending";
  if (status === REFUND_CASE_STATUSES.APPROVED) {
    statusLabel = "Approved · Pending payout";
    customerStatus = "PENDING";
    customerLabel = "Refund pending";
  } else if (status === REFUND_CASE_STATUSES.COMPLETED) {
    statusLabel = "Completed";
    customerStatus = "COMPLETED";
    customerLabel = "Refund completed";
  }

  return {
    id: row.id,
    orderId: row.order_id,
    branch: row.branch,
    originalPaymentMethod: row.original_payment_method,
    originalTranId: row.original_tran_id || null,
    originalApv: row.original_apv || null,
    originalPaidAmount: Number(row.original_paid_amount).toFixed(2),
    amountOwed: Number(row.amount_owed).toFixed(2),
    refundedAmount: Number(row.refunded_amount || 0).toFixed(2),
    currency: row.currency || DEFAULT_CURRENCY,
    isPartial: Boolean(row.is_partial),
    caseType: row.case_type || "SALES_REFUND",
    status,
    statusLabel,
    customerStatus,
    customerLabel,
    reason: row.reason,
    responsibleUserId: row.responsible_user_id || null,
    responsibleRole: row.responsible_role || null,
    responsibleEmail: row.responsible_email || null,
    approvedBy: row.approved_by || null,
    approvedAt: row.approved_at || null,
    refundMethod: row.refund_method || null,
    confirmationReference: row.confirmation_reference || null,
    evidenceNote: row.evidence_note || null,
    cashDrawerId: row.cash_drawer_id || null,
    completedBy: row.completed_by || null,
    completedByEmail: row.completed_by_email || null,
    completedAt: row.completed_at || null,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null,
  };
}

/**
 * Idempotently create or reuse ONE refund_cases row for a paid cancelled order.
 * Safe under repeated cancellations or late ABA approvals after cancellation.
 */
export async function ensureRefundCaseForPaidCancelledOrder(
  client,
  { order, tx = null, reason = "Paid order cancelled", actor = null }
) {
  const paidAmount = Number(order.total_price);
  if (!Number.isFinite(paidAmount) || paidAmount <= 0) {
    return { row: null, created: false };
  }

  const isCashOrder =
    String(order.payment_method || "").trim().toLowerCase() === "cash" &&
    String(order.order_channel || "").trim().toLowerCase() !== "online";

  let approvedTx = tx;
  if (!approvedTx && !isCashOrder) {
    try {
      const txRes = await client.query(
        `SELECT * FROM payment_transactions
         WHERE order_id = $1
           AND status = 'APPROVED'
           AND COALESCE(classification, 'ORDER_PAYMENT') <> 'EXCESS_PAYMENT'
         ORDER BY id DESC LIMIT 1`,
        [order.id]
      );
      approvedTx = txRes.rows[0] || null;
    } catch {
      approvedTx = null;
    }
  }

  const cleanReason =
    String(reason || order.cancellation_reason || "Paid order cancelled").trim() ||
    "Paid order cancelled";
  const branch = order.pickup_location || "Main Branch";
  const originalMethod = isCashOrder
    ? "Cash"
    : approvedTx || String(order.order_channel || "").toLowerCase() === "online"
      ? "ABA_KHQR"
      : order.payment_method || "Cash";

  const responsibleUserId =
    (actor && actor.id != null ? String(actor.id) : null) ||
    order.cancelled_by ||
    null;
  const responsibleRole =
    (actor && actor.role ? String(actor.role) : null) ||
    order.cancelled_by_role ||
    null;
  const responsibleEmail =
    (actor && actor.email ? String(actor.email) : null) ||
    order.cancelled_by_email ||
    null;

  const insertRes = await client.query(
    `INSERT INTO refund_cases (
       order_id, branch, original_payment_method, original_tran_id, original_apv,
       original_paid_amount, amount_owed, refunded_amount, currency, status, case_type,
       reason, responsible_user_id, responsible_role, responsible_email
     )
     VALUES ($1, $2, $3, $4, $5, $6, $6, 0, $7, 'REFUND_REQUIRED', 'SALES_REFUND', $8, $9, $10, $11)
     ON CONFLICT (order_id) WHERE case_type = 'SALES_REFUND' DO NOTHING
     RETURNING *`,
    [
      order.id,
      branch,
      originalMethod,
      approvedTx ? approvedTx.tran_id : null,
      approvedTx ? approvedTx.apv : null,
      paidAmount.toFixed(2),
      order.currency || DEFAULT_CURRENCY,
      cleanReason,
      responsibleUserId,
      responsibleRole,
      responsibleEmail,
    ]
  );

  if (insertRes.rows.length > 0) {
    return { row: insertRes.rows[0], created: true };
  }

  const existingRes = await client.query(
    "SELECT * FROM refund_cases WHERE order_id = $1 AND case_type = 'SALES_REFUND' LIMIT 1",
    [order.id]
  );
  return { row: existingRes.rows[0] || null, created: false };
}

/**
 * Cancel an order with mandatory reason and operator tracking:
 * - Case 1 (Unpaid): records who cancelled it and why; no money is owed, no refund case created.
 * - Case 2 (Paid): preserves original payment, records cancellation metadata, creates/reuses
 *   ONE branch-scoped REFUND_REQUIRED case, and sends customer Refund Pending notification.
 */
export async function cancelOrderWithTracking({
  pool,
  orderId,
  actor,
  reason,
  ip = "unknown",
  env = process.env,
  fetchImpl = fetch,
  auditLogger = logAuditEvent,
}) {
  if (!actor || !REFUND_POLICY.canCancelAndOpenRefund.includes(String(actor.role || "").toLowerCase())) {
    return {
      ok: false,
      statusCode: 403,
      code: "CANCEL_FORBIDDEN",
      error: "You do not have permission to cancel orders.",
    };
  }

  const cleanReason = String(reason || "").trim();
  if (!cleanReason) {
    return {
      ok: false,
      statusCode: 400,
      code: "CANCELLATION_REASON_REQUIRED",
      error: "A cancellation reason is required.",
    };
  }

  const client = await pool.connect();
  let inTransaction = false;
  try {
    await client.query("BEGIN");
    inTransaction = true;

    const lockedRes = await client.query(
      "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
      [orderId]
    );
    if (lockedRes.rows.length === 0) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return { ok: false, statusCode: 404, error: "Order not found" };
    }

    const lockedOrder = lockedRes.rows[0];
    const branchCheck = await verifyStaffBranchAccessForOrder(client, actor, lockedOrder);
    if (!branchCheck.allowed) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return {
        ok: false,
        statusCode: branchCheck.statusCode,
        code: branchCheck.code,
        error: branchCheck.error,
      };
    }

    if (lockedOrder.status === "Refunded") {
      await client.query("ROLLBACK");
      inTransaction = false;
      return {
        ok: false,
        statusCode: 409,
        code: "ALREADY_REFUNDED",
        error: "Order is already refunded.",
      };
    }

    const updateRes = await client.query(
      `UPDATE orders
       SET status = 'Cancelled',
           cancelled_by = COALESCE(cancelled_by, $2),
           cancelled_by_role = COALESCE(cancelled_by_role, $3),
           cancelled_by_email = COALESCE(cancelled_by_email, $4),
           cancellation_reason = COALESCE(cancellation_reason, $5),
           cancelled_at = COALESCE(cancelled_at, NOW())
       WHERE id = $1
       RETURNING *`,
      [
        lockedOrder.id,
        String(actor.id),
        String(actor.role),
        actor.email || null,
        cleanReason,
      ]
    );
    const updatedOrder = updateRes.rows[0] || lockedOrder;
    const isPaid = isOrderPaymentSettled(updatedOrder);

    let refundCaseRow = null;
    let refundCaseCreated = false;
    if (isPaid) {
      const outcome = await ensureRefundCaseForPaidCancelledOrder(client, {
        order: updatedOrder,
        reason: cleanReason,
        actor,
      });
      refundCaseRow = outcome.row;
      refundCaseCreated = outcome.created;
    }

    await client.query("COMMIT");
    inTransaction = false;

    await auditLogger(pool, {
      userId: actor.id,
      role: actor.role,
      action: isPaid ? "CANCEL_PAID_ORDER_REFUND_REQUIRED" : "CANCEL_UNPAID_ORDER",
      targetType: "ORDER",
      targetId: updatedOrder.id,
      details: {
        branch: updatedOrder.pickup_location,
        reason: cleanReason,
        isPaid,
        refundCaseId: refundCaseRow ? refundCaseRow.id : null,
      },
      ip,
    });

    let customerNotification = null;
    if (isPaid && refundCaseRow) {
      try {
        customerNotification = await enqueueAndSendOrderNotification({
          pool,
          order: updatedOrder,
          notificationType: NOTIFICATION_TYPES.REFUND_PENDING,
          text: buildRefundPendingMessage(updatedOrder, refundCaseRow),
          env,
          fetchImpl,
        });
      } catch (tgErr) {
        customerNotification = { sent: false, error: tgErr.message };
      }
    }

    return {
      ok: true,
      statusCode: 200,
      order: updatedOrder,
      moneyOwed: isPaid ? Number(updatedOrder.total_price).toFixed(2) : "0.00",
      refundCase: formatRefundCaseForDisplay(refundCaseRow),
      refundCaseCreated,
      customerNotification,
    };
  } catch (err) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
    }
    console.error("[CANCEL_ORDER_TRACKING_ERROR]", err.message);
    return { ok: false, statusCode: 500, error: "Unable to cancel order right now." };
  } finally {
    client.release();
  }
}

/**
 * Approve a refund case (full-order by default; partial requires admin/manager explicit approval).
 */
export async function approveRefundCase({
  pool,
  refundCaseId = null,
  orderId = null,
  caseType = null,
  actor,
  approvedAmount = null,
  allowPartialOverride = false,
  ip = "unknown",
  auditLogger = logAuditEvent,
}) {
  const role = String(actor?.role || "").toLowerCase();
  if (!actor || !REFUND_POLICY.canApproveRefund.includes(role)) {
    return {
      ok: false,
      statusCode: 403,
      code: "REFUND_APPROVAL_FORBIDDEN",
      error: "Only managers, store managers, or admins can approve refunds.",
    };
  }

  const client = await pool.connect();
  let inTransaction = false;
  try {
    await client.query("BEGIN");
    inTransaction = true;

    const cleanCaseType = caseType ? String(caseType).trim().toUpperCase() : null;
    const caseRes = refundCaseId
      ? await client.query("SELECT * FROM refund_cases WHERE id = $1 FOR UPDATE", [refundCaseId])
      : cleanCaseType
        ? await client.query(
            "SELECT * FROM refund_cases WHERE order_id = $1 AND case_type = $2 ORDER BY id ASC FOR UPDATE",
            [orderId, cleanCaseType]
          )
        : await client.query(
            "SELECT * FROM refund_cases WHERE order_id = $1 ORDER BY id ASC FOR UPDATE",
            [orderId]
          );

    if (caseRes.rows.length === 0) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return { ok: false, statusCode: 404, error: "Refund case not found." };
    }
    if (!refundCaseId && caseRes.rows.length > 1) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return {
        ok: false,
        statusCode: 409,
        code: "AMBIGUOUS_REFUND_CASE",
        error: `Order #${orderId} has ${caseRes.rows.length} refund cases. Specify refundCaseId to select the intended case.`,
        cases: caseRes.rows.map(formatRefundCaseForDisplay),
      };
    }

    const refundCase = caseRes.rows[0];
    const branchCheck = await verifyStaffBranchAccessForOrder(client, actor, {
      pickup_location: refundCase.branch,
    });
    if (!branchCheck.allowed) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return {
        ok: false,
        statusCode: branchCheck.statusCode,
        code: branchCheck.code,
        error: branchCheck.error,
      };
    }

    if (refundCase.status === REFUND_CASE_STATUSES.COMPLETED) {
      await client.query("COMMIT");
      inTransaction = false;
      return {
        ok: true,
        statusCode: 200,
        alreadyCompleted: true,
        refundCase: formatRefundCaseForDisplay(refundCase),
      };
    }

    const paidCents = toCents(refundCase.original_paid_amount);
    const targetCents =
      approvedAmount !== null && approvedAmount !== undefined && String(approvedAmount).trim() !== ""
        ? toCents(approvedAmount)
        : paidCents;

    if (!Number.isFinite(targetCents) || targetCents <= 0) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return { ok: false, statusCode: 400, error: "Approved refund amount must be greater than zero." };
    }
    if (targetCents > paidCents) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return {
        ok: false,
        statusCode: 409,
        code: "REFUND_EXCEEDS_PAID_AMOUNT",
        error: "Refund amount cannot exceed the original paid amount.",
      };
    }

    const isPartial = targetCents < paidCents;
    if (isPartial && (!allowPartialOverride || !REFUND_POLICY.canApprovePartialRefund.includes(role))) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return {
        ok: false,
        statusCode: 403,
        code: "PARTIAL_REFUND_APPROVAL_REQUIRED",
        error: "Full-order refund is required unless an admin or manager explicitly approves a partial refund.",
      };
    }

    const updateRes = await client.query(
      `UPDATE refund_cases
       SET status = 'APPROVED',
           amount_owed = $2,
           is_partial = $3,
           approved_by = $4,
           approved_at = COALESCE(approved_at, NOW()),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [refundCase.id, centsToDecimal(targetCents).toFixed(2), isPartial, String(actor.id)]
    );

    await client.query("COMMIT");
    inTransaction = false;

    const updated = updateRes.rows[0] || refundCase;
    await auditLogger(pool, {
      userId: actor.id,
      role: actor.role,
      action: "APPROVE_REFUND_CASE",
      targetType: "REFUND_CASE",
      targetId: updated.id,
      details: {
        orderId: updated.order_id,
        branch: updated.branch,
        amountOwed: updated.amount_owed,
        isPartial,
      },
      ip,
    });

    return {
      ok: true,
      statusCode: 200,
      refundCase: formatRefundCaseForDisplay(updated),
    };
  } catch (err) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
    }
    console.error("[APPROVE_REFUND_ERROR]", err.message);
    return { ok: false, statusCode: 500, error: "Unable to approve refund case." };
  } finally {
    client.release();
  }
}

/**
 * Complete a refund case (externally completed ABA/bank refund with evidence, or cash drawer refund).
 * - Prevents over-refunding (SUM(payouts) <= original_paid_amount).
 * - Safe on duplicate clicks / retries (idempotent when already COMPLETED or same idempotencyKey).
 * - Preserves original sale and records traceable payout metadata.
 * - Sends customer Refund Completed Telegram notification.
 */
export async function completeRefundCase({
  pool,
  refundCaseId = null,
  orderId = null,
  caseType = null,
  actor,
  amount = null,
  refundMethod = null,
  confirmationReference = "",
  evidenceNote = "",
  cashDrawerId = "",
  allowPartialOverride = false,
  idempotencyKey = null,
  ip = "unknown",
  env = process.env,
  fetchImpl = fetch,
  auditLogger = logAuditEvent,
}) {
  const lockKey = refundCaseId ? `case:${refundCaseId}` : `order:${orderId}:${caseType || "any"}`;
  return withRefundLock(lockKey, async () => {
    const role = String(actor?.role || "").toLowerCase();
    const client = await pool.connect();
    let inTransaction = false;

    try {
      await client.query("BEGIN");
      inTransaction = true;

      const cleanCaseType = caseType ? String(caseType).trim().toUpperCase() : null;
      const caseRes = refundCaseId
        ? await client.query("SELECT * FROM refund_cases WHERE id = $1 FOR UPDATE", [refundCaseId])
        : cleanCaseType
          ? await client.query(
              "SELECT * FROM refund_cases WHERE order_id = $1 AND case_type = $2 ORDER BY id ASC FOR UPDATE",
              [orderId, cleanCaseType]
            )
          : await client.query(
              "SELECT * FROM refund_cases WHERE order_id = $1 ORDER BY id ASC FOR UPDATE",
              [orderId]
            );

      if (caseRes.rows.length === 0) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return { ok: false, statusCode: 404, error: "Refund case not found." };
      }
      if (!refundCaseId && caseRes.rows.length > 1) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return {
          ok: false,
          statusCode: 409,
          code: "AMBIGUOUS_REFUND_CASE",
          error: `Order #${orderId} has ${caseRes.rows.length} refund cases. Specify refundCaseId to select the intended case.`,
          cases: caseRes.rows.map(formatRefundCaseForDisplay),
        };
      }

      const refundCase = caseRes.rows[0];
      const orderRes = await client.query(
        "SELECT * FROM orders WHERE id = $1 FOR UPDATE",
        [refundCase.order_id]
      );
      const lockedOrder = orderRes.rows[0];
      if (!lockedOrder) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return { ok: false, statusCode: 404, error: "Order not found." };
      }

      const branchCheck = await verifyStaffBranchAccessForOrder(client, actor, lockedOrder);
      if (!branchCheck.allowed) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return {
          ok: false,
          statusCode: branchCheck.statusCode,
          code: branchCheck.code,
          error: branchCheck.error,
        };
      }

      // Idempotent guard: already completed case returns safely without creating a second payout
      if (refundCase.status === REFUND_CASE_STATUSES.COMPLETED) {
        await client.query("COMMIT");
        inTransaction = false;
        return {
          ok: true,
          statusCode: 200,
          alreadyCompleted: true,
          refundCase: formatRefundCaseForDisplay(refundCase),
          order: lockedOrder,
        };
      }

      if (idempotencyKey) {
        const dupRes = await client.query(
          "SELECT * FROM refund_payouts WHERE idempotency_key = $1 LIMIT 1",
          [idempotencyKey]
        );
        if (dupRes.rows.length > 0) {
          await client.query("COMMIT");
          inTransaction = false;
          return {
            ok: true,
            statusCode: 200,
            alreadyCompleted: true,
            refundCase: formatRefundCaseForDisplay(refundCase),
            payout: dupRes.rows[0],
            order: lockedOrder,
          };
        }
      }

      const normalizedMethod = String(
        refundMethod ||
          (refundCase.original_payment_method === "Cash"
            ? REFUND_METHODS.CASH
            : REFUND_METHODS.ABA_KHQR_EXTERNAL)
      ).toUpperCase();

      if (!Object.values(REFUND_METHODS).includes(normalizedMethod)) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return {
          ok: false,
          statusCode: 400,
          code: "INVALID_REFUND_METHOD",
          error: "Invalid refund method. Use ABA_KHQR_EXTERNAL, BANK_TRANSFER, or CASH.",
        };
      }

      const isCashRefund = normalizedMethod === REFUND_METHODS.CASH;
      const allowedRoles = isCashRefund
        ? REFUND_POLICY.canCompleteCashDrawerRefund
        : REFUND_POLICY.canCompleteExternalBankRefund;

      if (!actor || !allowedRoles.includes(role)) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return {
          ok: false,
          statusCode: 403,
          code: "REFUND_COMPLETION_FORBIDDEN",
          error: isCashRefund
            ? "Only authorized cashiers, store managers, managers, or admins can record cash drawer refunds."
            : "Only store managers, managers, or admins can record externally completed bank/ABA refunds.",
        };
      }

      const cleanRef = String(confirmationReference || "").trim();
      const cleanEvidence = String(evidenceNote || "").trim();
      const cleanDrawer = String(cashDrawerId || "").trim();

      if (!isCashRefund) {
        // ABA refund execution is unavailable: a local button click alone cannot prove a bank refund
        if (!cleanRef || !cleanEvidence) {
          await client.query("ROLLBACK");
          inTransaction = false;
          return {
            ok: false,
            statusCode: 400,
            code: "REFUND_EVIDENCE_REQUIRED",
            error:
              "Automated ABA refund execution is unavailable. Recording an external bank refund requires both a bank confirmation reference and evidence note.",
          };
        }
      } else {
        if (!cleanDrawer) {
          await client.query("ROLLBACK");
          inTransaction = false;
          return {
            ok: false,
            statusCode: 400,
            code: "CASH_DRAWER_REQUIRED",
            error: "Cash refunds must record the cash drawer ID that paid out the cash.",
          };
        }
        if (!cleanRef) {
          await client.query("ROLLBACK");
          inTransaction = false;
          return {
            ok: false,
            statusCode: 400,
            code: "REFUND_REFERENCE_REQUIRED",
            error: "A voucher or confirmation reference is required to complete a cash refund.",
          };
        }
      }

      const sumRes = await client.query(
        "SELECT COALESCE(SUM(amount), 0) AS total_refunded FROM refund_payouts WHERE refund_case_id = $1",
        [refundCase.id]
      );
      const alreadyRefundedCents = toCents(sumRes.rows[0]?.total_refunded || 0);
      const paidCents = toCents(refundCase.original_paid_amount);
      const owedCents = toCents(refundCase.amount_owed);
      const defaultRemainingCents = Math.max(0, owedCents - alreadyRefundedCents);

      const payoutCents =
        amount !== null && amount !== undefined && String(amount).trim() !== ""
          ? toCents(amount)
          : defaultRemainingCents;

      if (!Number.isFinite(payoutCents) || payoutCents <= 0) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return {
          ok: false,
          statusCode: 400,
          error: "Refund amount must be greater than zero.",
        };
      }

      if (alreadyRefundedCents + payoutCents > paidCents) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return {
          ok: false,
          statusCode: 409,
          code: "REFUND_EXCEEDS_PAID_AMOUNT",
          error: `Total completed refunds ($${centsToDecimal(alreadyRefundedCents + payoutCents).toFixed(2)}) cannot exceed the amount actually paid ($${centsToDecimal(paidCents).toFixed(2)}).`,
        };
      }

      const isPartialPayout = alreadyRefundedCents + payoutCents < paidCents;
      if (
        isPartialPayout &&
        !refundCase.is_partial &&
        (!allowPartialOverride || !REFUND_POLICY.canApprovePartialRefund.includes(role))
      ) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return {
          ok: false,
          statusCode: 403,
          code: "PARTIAL_REFUND_APPROVAL_REQUIRED",
          error: "Full-order refund is required unless an admin or manager explicitly approves a partial refund.",
        };
      }

      const isExcessCase =
        String(refundCase.case_type || "SALES_REFUND").toUpperCase() === "EXCESS_PAYMENT";
      const payoutType = isExcessCase ? "EXCESS_PAYMENT_RETURN" : "SALES_REFUND";

      const payoutRes = await client.query(
        `INSERT INTO refund_payouts (
           refund_case_id, order_id, branch, amount, currency, refund_method,
           confirmation_reference, evidence_note, cash_drawer_id,
           operator_id, operator_role, operator_email, idempotency_key, payout_type
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING *`,
        [
          refundCase.id,
          lockedOrder.id,
          refundCase.branch,
          centsToDecimal(payoutCents).toFixed(2),
          refundCase.currency || DEFAULT_CURRENCY,
          normalizedMethod,
          cleanRef,
          cleanEvidence || null,
          cleanDrawer || null,
          String(actor.id),
          role,
          actor.email || null,
          idempotencyKey || null,
          payoutType,
        ]
      );
      const payoutRow = payoutRes.rows[0];
      const newTotalRefundedCents = alreadyRefundedCents + payoutCents;
      const remainingOwedCents = Math.max(0, paidCents - newTotalRefundedCents);

      const updatedCaseRes = await client.query(
        `UPDATE refund_cases
         SET refunded_amount = $2,
             amount_owed = $10,
             status = 'COMPLETED',
             is_partial = $3,
             refund_method = $4,
             confirmation_reference = $5,
             evidence_note = $6,
             cash_drawer_id = $7,
             completed_by = $8,
             completed_by_email = $9,
             completed_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          refundCase.id,
          centsToDecimal(newTotalRefundedCents).toFixed(2),
          isPartialPayout,
          normalizedMethod,
          cleanRef,
          cleanEvidence || null,
          cleanDrawer || null,
          String(actor.id),
          actor.email || null,
          centsToDecimal(remainingOwedCents).toFixed(2),
        ]
      );

      // Preserve genuine sale (orders.status, payment_status, payment_method, customer_receipts)
      // when returning an excess duplicate payment! Only mark orders.status='Refunded' for sales refunds.
      let updatedOrder = lockedOrder;
      if (!isExcessCase) {
        const updatedOrderRes = await client.query(
          `UPDATE orders
           SET status = 'Refunded'
           WHERE id = $1
           RETURNING *`,
          [lockedOrder.id]
        );
        updatedOrder = updatedOrderRes.rows[0] || lockedOrder;
      }

      await client.query("COMMIT");
      inTransaction = false;

      const updatedCase = updatedCaseRes.rows[0] || refundCase;

      await auditLogger(pool, {
        userId: actor.id,
        role: actor.role,
        action: "COMPLETE_REFUND_CASE",
        targetType: "REFUND_CASE",
        targetId: updatedCase.id,
        details: {
          orderId: updatedOrder.id,
          branch: updatedCase.branch,
          amount: payoutRow.amount,
          currency: payoutRow.currency,
          refundMethod: normalizedMethod,
          confirmationReference: cleanRef,
          cashDrawerId: cleanDrawer || null,
        },
        ip,
      });

      let customerNotification = null;
      try {
        customerNotification = await enqueueAndSendOrderNotification({
          pool,
          order: updatedOrder,
          notificationType: NOTIFICATION_TYPES.REFUND_COMPLETED,
          text: buildRefundCompletedMessage(updatedOrder, updatedCase, payoutRow),
          env,
          fetchImpl,
        });
      } catch (tgErr) {
        customerNotification = { sent: false, error: tgErr.message };
      }

      return {
        ok: true,
        statusCode: 200,
        alreadyCompleted: false,
        refundCase: formatRefundCaseForDisplay(updatedCase),
        payout: payoutRow,
        order: updatedOrder,
        customerNotification,
      };
    } catch (err) {
      if (inTransaction) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // ignore
        }
      }
      console.error("[COMPLETE_REFUND_ERROR]", err.message);
      return { ok: false, statusCode: 500, error: "Unable to complete refund right now." };
    } finally {
      client.release();
    }
  });
}

/**
 * Branch-scoped Refund Queue loader for authorized staff.
 */
export async function fetchBranchRefundQueue(db, query = {}, actor = null) {
  const locResult = await db.query("SELECT * FROM locations ORDER BY name ASC");
  const scope = actor
    ? await resolveStaffBranchScope(db, actor)
    : { allowed: true, restricted: false, branchName: null };

  if (actor && !scope.allowed) {
    return {
      refundCases: [],
      locations: locResult.rows,
      branchScopeName: null,
      summary: { pendingCount: 0, pendingAmount: "0.00", completedCount: 0, completedAmount: "0.00" },
    };
  }

  let branchScopeName = scope.restricted ? scope.branchName : null;
  if (!branchScopeName && query.location && query.location !== "All") {
    const matched = locResult.rows.find(
      (l) => String(l.id) === String(query.location) || l.name === query.location
    );
    branchScopeName = matched ? matched.name : query.location;
  }

  const params = [];
  const clauses = [];
  if (branchScopeName) {
    params.push(branchScopeName);
    clauses.push(`rc.branch = $${params.length}`);
  }
  if (query.status) {
    params.push(String(query.status).toUpperCase());
    clauses.push(`rc.status = $${params.length}`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const res = await db.query(
    `SELECT rc.*, u.email AS customer_email
     FROM refund_cases rc
     LEFT JOIN orders o ON o.id = rc.order_id
     LEFT JOIN users u ON u.id = o.user_id
     ${whereSql}
     ORDER BY
       CASE rc.status WHEN 'REFUND_REQUIRED' THEN 0 WHEN 'APPROVED' THEN 1 ELSE 2 END ASC,
       rc.created_at DESC`,
    params
  );

  const refundCases = res.rows.map((r) => ({
    ...formatRefundCaseForDisplay(r),
    customerEmail: r.customer_email || "Guest",
  }));

  let pendingCents = 0;
  let pendingCount = 0;
  let completedCents = 0;
  let completedCount = 0;
  for (const rc of refundCases) {
    if (rc.status === REFUND_CASE_STATUSES.COMPLETED) {
      completedCount += 1;
      completedCents += toCents(rc.refundedAmount);
    } else {
      pendingCount += 1;
      pendingCents += toCents(rc.amountOwed);
    }
  }

  return {
    refundCases,
    locations: locResult.rows,
    branchScopeName,
    summary: {
      pendingCount,
      pendingAmount: centsToDecimal(pendingCents).toFixed(2),
      completedCount,
      completedAmount: centsToDecimal(completedCents).toFixed(2),
    },
  };
}

/**
 * Customer-facing refund status lookup for payment/order pages.
 */
export async function getCustomerRefundStatus(db, orderId) {
  if (!db || db.isMock) return null;
  try {
    const res = await db.query(
      "SELECT * FROM refund_cases WHERE order_id = $1 ORDER BY id ASC",
      [orderId]
    );
    if (res.rows.length === 0) return null;
    const cases = res.rows.map(formatRefundCaseForDisplay);
    if (cases.length === 1) {
      const formatted = cases[0];
      return {
        status: formatted.customerStatus,
        label: formatted.customerLabel,
        amountOwed: formatted.amountOwed,
        refundedAmount: formatted.refundedAmount,
        currency: formatted.currency,
        refundMethod: formatted.refundMethod,
        confirmationReference: formatted.confirmationReference,
        completedAt: formatted.completedAt,
        cases,
      };
    }

    const totalOwedCents = cases.reduce(
      (sum, c) => sum + (c.status === REFUND_CASE_STATUSES.COMPLETED ? 0 : toCents(c.amountOwed)),
      0
    );
    const totalRefundedCents = cases.reduce((sum, c) => sum + toCents(c.refundedAmount), 0);
    const allCompleted = cases.every((c) => c.status === REFUND_CASE_STATUSES.COMPLETED);
    const latestCompleted = [...cases].reverse().find((c) => c.status === REFUND_CASE_STATUSES.COMPLETED) || null;

    return {
      status: allCompleted ? "COMPLETED" : "PENDING",
      label: allCompleted ? "Refund completed" : "Refund pending",
      amountOwed: centsToDecimal(totalOwedCents).toFixed(2),
      refundedAmount: centsToDecimal(totalRefundedCents).toFixed(2),
      currency: cases[0].currency || DEFAULT_CURRENCY,
      refundMethod: latestCompleted ? latestCompleted.refundMethod : null,
      confirmationReference: latestCompleted ? latestCompleted.confirmationReference : null,
      completedAt: latestCompleted ? latestCompleted.completedAt : null,
      cases,
    };
  } catch {
    return null;
  }
}

/**
 * Traceable refund summary for /admin/reports and /api/admin/reports.
 */
export async function fetchRefundReportSummary(db, { selectedDate = null, branchScopeName = null } = {}) {
  if (!db || db.isMock) {
    return {
      totalRefunded: "0.00",
      refundCount: 0,
      pendingRefundCount: 0,
      pendingRefundAmount: "0.00",
      payouts: [],
    };
  }

  try {
    const payoutParams = [];
    const payoutClauses = [];
    if (selectedDate) {
      payoutParams.push(selectedDate);
      payoutClauses.push(`DATE(rp.completed_at) = $${payoutParams.length}`);
    }
    if (branchScopeName) {
      payoutParams.push(branchScopeName);
      payoutClauses.push(`rp.branch = $${payoutParams.length}`);
    }
    const payoutWhere = payoutClauses.length > 0 ? `WHERE ${payoutClauses.join(" AND ")}` : "";

    const payoutsRes = await db.query(
      `SELECT rp.*, rc.original_paid_amount, rc.original_tran_id, rc.reason
       FROM refund_payouts rp
       LEFT JOIN refund_cases rc ON rc.id = rp.refund_case_id
       ${payoutWhere}
       ORDER BY rp.completed_at DESC`,
      payoutParams
    );

    const pendingParams = [];
    const pendingClauses = ["status IN ('REFUND_REQUIRED', 'APPROVED')"];
    if (branchScopeName) {
      pendingParams.push(branchScopeName);
      pendingClauses.push(`branch = $${pendingParams.length}`);
    }
    const pendingRes = await db.query(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(amount_owed), 0) AS total_owed
       FROM refund_cases
       WHERE ${pendingClauses.join(" AND ")}`,
      pendingParams
    );

    let totalRefundedCents = 0;
    for (const row of payoutsRes.rows) {
      totalRefundedCents += toCents(row.amount);
    }

    return {
      totalRefunded: centsToDecimal(totalRefundedCents).toFixed(2),
      refundCount: payoutsRes.rows.length,
      pendingRefundCount: Number(pendingRes.rows[0]?.cnt || 0),
      pendingRefundAmount: Number(pendingRes.rows[0]?.total_owed || 0).toFixed(2),
      payouts: payoutsRes.rows,
    };
  } catch {
    return {
      totalRefunded: "0.00",
      refundCount: 0,
      pendingRefundCount: 0,
      pendingRefundAmount: "0.00",
      payouts: [],
    };
  }
}
