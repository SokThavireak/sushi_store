import { logAuditEvent } from "../middleware/security.js";
import { DEFAULT_CURRENCY } from "./abaPayment.js";
import {
  resolveStaffBranchScope,
  verifyStaffBranchAccessForOrder,
} from "./paymentWorkflow.js";

/**
 * Confirmed drawer unit model:
 * One shared physical cash drawer per branch by default (e.g. DRAWER-MURAKAMI-CENTRAL-01),
 * with support for explicit named drawers per branch and strictly one OPEN shift per drawer.
 */
export const SHIFT_POLICY = {
  drawerModel: "SHARED_BRANCH_DRAWER",
  canOpenAndCloseShift: ["admin", "manager", "store_manager", "cashier"],
  canRecordCashMovement: ["admin", "manager", "store_manager", "cashier"],
  canViewBranchSummaries: ["admin", "manager", "store_manager"],
};

const shiftLocks = new Map();

async function withShiftLock(key, fn) {
  const lockKey = String(key);
  const previous = shiftLocks.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  shiftLocks.set(lockKey, chained);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (shiftLocks.get(lockKey) === chained) {
      shiftLocks.delete(lockKey);
    }
  }
}

export function defaultDrawerIdForBranch(branchName) {
  const slug = String(branchName || "MAIN")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `DRAWER-${slug || "MAIN"}-01`;
}

function toCents(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return NaN;
  return Math.round(num * 100);
}

function formatCents(cents) {
  return (cents / 100).toFixed(2);
}

function parseJsonSafe(val) {
  if (!val) return null;
  if (typeof val === "object") return val;
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Pure, exact-cents shift total & traceability calculator grouped by currency.
 * Expected drawer cash = openingFloat + cashSales + cashIn - cashRefunds - cashOut.
 * Verified KHQR sales, KHQR refunds, and pending KHQR verifications are tracked separately.
 * Deduplicates refund payouts by ID so a refund payout is strictly counted once.
 */
export function calculateShiftTotals({
  shift,
  cashSales = [],
  cashRefunds = [],
  cashMovements = [],
  khqrPayments = [],
  khqrRefunds = [],
  pendingKhqr = [],
  excessPayouts = [],
}) {
  const primaryCurrency = String(shift.currency || DEFAULT_CURRENCY).toUpperCase();
  const buckets = new Map();

  function getBucket(cur) {
    const code = String(cur || primaryCurrency).toUpperCase();
    if (!buckets.has(code)) {
      buckets.set(code, {
        currency: code,
        openingFloatCents: code === primaryCurrency ? toCents(shift.opening_float || 0) : 0,
        cashSalesCents: 0,
        cashInCents: 0,
        cashRefundsCents: 0,
        cashOutCents: 0,
        khqrSalesCents: 0,
        khqrRefundsCents: 0,
        pendingKhqrCents: 0,
        excessPayoutsTotalCents: 0,
        excessPayoutsCashCents: 0,
        excessPayoutsNonCashCents: 0,
        entries: {
          cashSales: [],
          cashRefunds: [],
          cashIn: [],
          cashOut: [],
          khqrSales: [],
          khqrRefunds: [],
          pendingKhqr: [],
          excessPayouts: [],
        },
      });
    }
    return buckets.get(code);
  }

  // Ensure primary shift currency bucket always exists
  getBucket(primaryCurrency);

  for (const sale of cashSales) {
    const b = getBucket(sale.currency);
    const cents = toCents(sale.total_amount ?? sale.amount ?? 0);
    if (!Number.isFinite(cents)) continue;
    b.cashSalesCents += cents;
    b.entries.cashSales.push({
      receiptNumber: sale.receipt_number || `RCPT-${sale.order_id}`,
      orderId: sale.order_id,
      amount: formatCents(cents),
      currency: b.currency,
      paidAt: sale.paid_at || sale.issued_at || null,
      drawerId: sale.cash_drawer_id || shift.drawer_id,
    });
  }

  // Deduplicate cash refund payouts strictly by payout ID so a refund payout is counted once
  const seenCashRefundIds = new Set();
  for (const refund of cashRefunds) {
    const key = refund.id != null ? `id:${refund.id}` : `ref:${refund.order_id}:${refund.confirmation_reference}`;
    if (seenCashRefundIds.has(key)) continue;
    seenCashRefundIds.add(key);

    const b = getBucket(refund.currency);
    const cents = toCents(refund.amount ?? 0);
    if (!Number.isFinite(cents)) continue;
    b.cashRefundsCents += cents;
    b.entries.cashRefunds.push({
      payoutId: refund.id || null,
      orderId: refund.order_id,
      amount: formatCents(cents),
      currency: b.currency,
      confirmationReference: refund.confirmation_reference || null,
      drawerId: refund.cash_drawer_id || shift.drawer_id,
      completedAt: refund.completed_at || null,
    });
  }

  for (const mov of cashMovements) {
    const b = getBucket(mov.currency);
    const cents = toCents(mov.amount ?? 0);
    if (!Number.isFinite(cents)) continue;
    const type = String(mov.movement_type || "").toUpperCase();
    const entry = {
      movementId: mov.id || null,
      type,
      amount: formatCents(cents),
      currency: b.currency,
      reason: mov.reason,
      operatorEmail: mov.operator_email || mov.operator_id || null,
      recordedAt: mov.recorded_at || null,
    };
    if (type === "CASH_IN") {
      b.cashInCents += cents;
      b.entries.cashIn.push(entry);
    } else if (type === "CASH_OUT") {
      b.cashOutCents += cents;
      b.entries.cashOut.push(entry);
    }
  }

  for (const tx of khqrPayments) {
    const b = getBucket(tx.currency);
    const cents = toCents(tx.amount ?? 0);
    if (!Number.isFinite(cents)) continue;
    b.khqrSalesCents += cents;
    b.entries.khqrSales.push({
      orderId: tx.order_id,
      tranId: tx.tran_id,
      apv: tx.apv || null,
      amount: formatCents(cents),
      currency: b.currency,
      verifiedAt: tx.verified_at || null,
    });
  }

  const seenKhqrRefundIds = new Set();
  for (const refund of khqrRefunds) {
    const key = refund.id != null ? `id:${refund.id}` : `ref:${refund.order_id}:${refund.confirmation_reference}`;
    if (seenKhqrRefundIds.has(key)) continue;
    seenKhqrRefundIds.add(key);

    const b = getBucket(refund.currency);
    const cents = toCents(refund.amount ?? 0);
    if (!Number.isFinite(cents)) continue;
    b.khqrRefundsCents += cents;
    b.entries.khqrRefunds.push({
      payoutId: refund.id || null,
      orderId: refund.order_id,
      amount: formatCents(cents),
      currency: b.currency,
      refundMethod: refund.refund_method,
      confirmationReference: refund.confirmation_reference || null,
      completedAt: refund.completed_at || null,
    });
  }

  for (const pending of pendingKhqr) {
    const b = getBucket(pending.currency);
    const cents = toCents(pending.amount ?? 0);
    if (!Number.isFinite(cents)) continue;
    b.pendingKhqrCents += cents;
    b.entries.pendingKhqr.push({
      orderId: pending.order_id,
      tranId: pending.tran_id,
      amount: formatCents(cents),
      currency: b.currency,
      createdAt: pending.created_at || null,
    });
  }

  // Separately traceable excess-payment return payouts (never counted as sales refunds;
  // when paid in CASH from this drawer/shift, they reduce expected drawer cash accurately)
  const seenExcessPayoutIds = new Set();
  for (const ep of excessPayouts) {
    const key = ep.id != null ? `id:${ep.id}` : `ref:${ep.order_id}:${ep.confirmation_reference}`;
    if (seenExcessPayoutIds.has(key)) continue;
    seenExcessPayoutIds.add(key);

    const b = getBucket(ep.currency);
    const cents = toCents(ep.amount ?? 0);
    if (!Number.isFinite(cents)) continue;
    const method = String(ep.refund_method || "").toUpperCase();
    const affectsThisDrawer =
      method === "CASH" &&
      (ep.shift_id === shift.id || !ep.cash_drawer_id || ep.cash_drawer_id === shift.drawer_id);

    b.excessPayoutsTotalCents += cents;
    if (affectsThisDrawer) {
      b.excessPayoutsCashCents += cents;
    } else {
      b.excessPayoutsNonCashCents += cents;
    }
    b.entries.excessPayouts.push({
      payoutId: ep.id || null,
      refundCaseId: ep.refund_case_id || null,
      orderId: ep.order_id,
      amount: formatCents(cents),
      currency: b.currency,
      refundMethod: method,
      payoutType: ep.payout_type || "EXCESS_PAYMENT_RETURN",
      confirmationReference: ep.confirmation_reference || null,
      drawerId: ep.cash_drawer_id || null,
      completedAt: ep.completed_at || null,
    });
  }

  const byCurrency = {};
  for (const [code, b] of buckets.entries()) {
    const expectedCashCents =
      b.openingFloatCents +
      b.cashSalesCents +
      b.cashInCents -
      b.cashRefundsCents -
      b.excessPayoutsCashCents -
      b.cashOutCents;

    byCurrency[code] = {
      currency: code,
      openingFloat: formatCents(b.openingFloatCents),
      cashSales: formatCents(b.cashSalesCents),
      cashIn: formatCents(b.cashInCents),
      cashRefunds: formatCents(b.cashRefundsCents),
      cashOut: formatCents(b.cashOutCents),
      expectedCash: formatCents(expectedCashCents),
      khqr: {
        verifiedSales: formatCents(b.khqrSalesCents),
        refunds: formatCents(b.khqrRefundsCents),
        pendingCount: b.entries.pendingKhqr.length,
        pendingAmount: formatCents(b.pendingKhqrCents),
      },
      excessPayouts: {
        total: formatCents(b.excessPayoutsTotalCents),
        cash: formatCents(b.excessPayoutsCashCents),
        nonCash: formatCents(b.excessPayoutsNonCashCents),
        count: b.entries.excessPayouts.length,
      },
      entries: b.entries,
    };
  }

  return {
    primaryCurrency,
    primary: byCurrency[primaryCurrency],
    byCurrency,
  };
}

async function loadShiftEvents(client, shift, endTime) {
  const startTime = shift.opened_at;
  const branch = shift.branch_name;
  const drawerId = shift.drawer_id;

  const [
    cashSalesRes,
    cashRefundsRes,
    movementsRes,
    khqrSalesRes,
    khqrRefundsRes,
    pendingKhqrRes,
    excessPayoutsRes,
  ] = await Promise.all([
    client
      .query(
        `SELECT * FROM customer_receipts
         WHERE branch = $1
           AND payment_method = 'Cash'
           AND (shift_id = $2 OR (shift_id IS NULL AND (cash_drawer_id IS NULL OR cash_drawer_id = $3)))
           AND paid_at >= $4 AND paid_at <= $5
         ORDER BY paid_at ASC, id ASC`,
        [branch, shift.id, drawerId, startTime, endTime]
      )
      .catch(() => ({ rows: [] })),
    client
      .query(
        `SELECT * FROM refund_payouts
         WHERE branch = $1
           AND refund_method = 'CASH'
           AND COALESCE(payout_type, 'SALES_REFUND') = 'SALES_REFUND'
           AND (shift_id = $2 OR cash_drawer_id = $3)
           AND completed_at >= $4 AND completed_at <= $5
         ORDER BY completed_at ASC, id ASC`,
        [branch, shift.id, drawerId, startTime, endTime]
      )
      .catch(() => ({ rows: [] })),
    client
      .query(
        `SELECT * FROM shift_cash_movements
         WHERE shift_id = $1
           AND recorded_at <= $2
         ORDER BY recorded_at ASC, id ASC`,
        [shift.id, endTime]
      )
      .catch(() => ({ rows: [] })),
    client
      .query(
        `SELECT pt.*, o.pickup_location
         FROM payment_transactions pt
         INNER JOIN orders o ON o.id = pt.order_id
         WHERE o.pickup_location = $1
           AND pt.status = 'APPROVED'
           AND COALESCE(pt.classification, 'ORDER_PAYMENT') <> 'EXCESS_PAYMENT'
           AND NOT EXISTS (
             SELECT 1 FROM refund_cases rc
             WHERE rc.order_id = o.id
               AND rc.case_type = 'EXCESS_PAYMENT'
               AND rc.original_tran_id = pt.tran_id
           )
           AND pt.verified_at >= $2 AND pt.verified_at <= $3
         ORDER BY pt.verified_at ASC, pt.id ASC`,
        [branch, startTime, endTime]
      )
      .catch(() => ({ rows: [] })),
    client
      .query(
        `SELECT * FROM refund_payouts
         WHERE branch = $1
           AND refund_method <> 'CASH'
           AND COALESCE(payout_type, 'SALES_REFUND') = 'SALES_REFUND'
           AND completed_at >= $2 AND completed_at <= $3
         ORDER BY completed_at ASC, id ASC`,
        [branch, startTime, endTime]
      )
      .catch(() => ({ rows: [] })),
    client
      .query(
        `SELECT pt.*, o.pickup_location
         FROM payment_transactions pt
         INNER JOIN orders o ON o.id = pt.order_id
         WHERE o.pickup_location = $1
           AND pt.status = 'PENDING'
           AND pt.created_at >= $2 AND pt.created_at <= $3
         ORDER BY pt.created_at ASC, pt.id ASC`,
        [branch, startTime, endTime]
      )
      .catch(() => ({ rows: [] })),
    client
      .query(
        `SELECT * FROM refund_payouts
         WHERE branch = $1
           AND payout_type = 'EXCESS_PAYMENT_RETURN'
           AND completed_at >= $2 AND completed_at <= $3
         ORDER BY completed_at ASC, id ASC`,
        [branch, startTime, endTime]
      )
      .catch(() => ({ rows: [] })),
  ]);

  return {
    cashSales: cashSalesRes.rows,
    cashRefunds: cashRefundsRes.rows,
    cashMovements: movementsRes.rows,
    khqrPayments: khqrSalesRes.rows,
    khqrRefunds: khqrRefundsRes.rows,
    pendingKhqr: pendingKhqrRes.rows,
    excessPayouts: excessPayoutsRes.rows,
  };
}

/**
 * Open a cashier shift for a branch drawer.
 * Prevents conflicting open shifts for the same (branch_name, drawer_id).
 */
export async function openCashierShift({
  pool,
  branchName,
  drawerId = null,
  openingFloat,
  currency = DEFAULT_CURRENCY,
  actor,
  ip = "unknown",
  auditLogger = logAuditEvent,
}) {
  const role = String(actor?.role || "").toLowerCase();
  if (!actor || !SHIFT_POLICY.canOpenAndCloseShift.includes(role)) {
    return {
      ok: false,
      statusCode: 403,
      code: "SHIFT_FORBIDDEN",
      error: "Only authorized cashiers or managers can open a shift.",
    };
  }

  const cleanBranch = String(branchName || "").trim();
  if (!cleanBranch) {
    return { ok: false, statusCode: 400, error: "Branch name is required." };
  }

  const floatCents = toCents(openingFloat);
  if (!Number.isFinite(floatCents) || floatCents < 0) {
    return { ok: false, statusCode: 400, error: "Opening cash float must be a non-negative amount." };
  }

  const resolvedDrawer = String(drawerId || "").trim() || defaultDrawerIdForBranch(cleanBranch);
  const lockKey = `open:${cleanBranch}:${resolvedDrawer}`;

  return withShiftLock(lockKey, async () => {
    const client = await pool.connect();
    let inTransaction = false;
    try {
      await client.query("BEGIN");
      inTransaction = true;

      const branchCheck = await verifyStaffBranchAccessForOrder(client, actor, {
        pickup_location: cleanBranch,
      });
      if (!branchCheck.allowed) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return { ok: false, statusCode: branchCheck.statusCode, code: branchCheck.code, error: branchCheck.error };
      }

      const openRes = await client.query(
        `SELECT * FROM cashier_shifts
         WHERE branch_name = $1 AND drawer_id = $2 AND status = 'OPEN'
         FOR UPDATE`,
        [cleanBranch, resolvedDrawer]
      );
      if (openRes.rows.length > 0) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return {
          ok: false,
          statusCode: 409,
          code: "SHIFT_ALREADY_OPEN",
          error: `Drawer ${resolvedDrawer} at ${cleanBranch} already has an open shift (#${openRes.rows[0].id}).`,
          existingShift: openRes.rows[0],
        };
      }

      const insertRes = await client.query(
        `INSERT INTO cashier_shifts (
           branch_name, drawer_id, currency, status,
           opened_by, opened_by_email, opening_float
         )
         VALUES ($1, $2, $3, 'OPEN', $4, $5, $6)
         RETURNING *`,
        [
          cleanBranch,
          resolvedDrawer,
          String(currency || DEFAULT_CURRENCY).toUpperCase(),
          String(actor.id),
          actor.email || null,
          formatCents(floatCents),
        ]
      );

      await client.query("COMMIT");
      inTransaction = false;

      const shift = insertRes.rows[0];
      await auditLogger(pool, {
        userId: actor.id,
        role: actor.role,
        action: "OPEN_CASHIER_SHIFT",
        targetType: "CASHIER_SHIFT",
        targetId: shift.id,
        details: { branch: cleanBranch, drawerId: resolvedDrawer, openingFloat: formatCents(floatCents) },
        ip,
      });

      return { ok: true, statusCode: 201, shift };
    } catch (err) {
      if (inTransaction) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // ignore
        }
      }
      if (err && err.code === "23505") {
        return {
          ok: false,
          statusCode: 409,
          code: "SHIFT_ALREADY_OPEN",
          error: `Drawer ${resolvedDrawer} at ${cleanBranch} already has an open shift.`,
        };
      }
      console.error("[OPEN_SHIFT_ERROR]", err.message);
      return { ok: false, statusCode: 500, error: "Unable to open cashier shift." };
    } finally {
      client.release();
    }
  });
}

/**
 * Record an authorized CASH_IN or CASH_OUT drawer movement during an open shift.
 */
export async function recordShiftCashMovement({
  pool,
  shiftId,
  movementType,
  amount,
  currency = null,
  reason = "",
  actor,
  idempotencyKey = null,
  ip = "unknown",
  auditLogger = logAuditEvent,
}) {
  const role = String(actor?.role || "").toLowerCase();
  if (!actor || !SHIFT_POLICY.canRecordCashMovement.includes(role)) {
    return { ok: false, statusCode: 403, error: "Not authorized to record cash movements." };
  }

  const normalizedType = String(movementType || "").toUpperCase();
  if (!["CASH_IN", "CASH_OUT"].includes(normalizedType)) {
    return { ok: false, statusCode: 400, error: "Movement type must be CASH_IN or CASH_OUT." };
  }

  const cents = toCents(amount);
  if (!Number.isFinite(cents) || cents <= 0) {
    return { ok: false, statusCode: 400, error: "Movement amount must be greater than zero." };
  }

  const cleanReason = String(reason || "").trim();
  if (!cleanReason) {
    return { ok: false, statusCode: 400, error: "A reason is required for cash-in/cash-out movements." };
  }

  const client = await pool.connect();
  let inTransaction = false;
  try {
    await client.query("BEGIN");
    inTransaction = true;

    const shiftRes = await client.query("SELECT * FROM cashier_shifts WHERE id = $1 FOR UPDATE", [
      shiftId,
    ]);
    if (shiftRes.rows.length === 0) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return { ok: false, statusCode: 404, error: "Shift not found." };
    }
    const shift = shiftRes.rows[0];

    const branchCheck = await verifyStaffBranchAccessForOrder(client, actor, {
      pickup_location: shift.branch_name,
    });
    if (!branchCheck.allowed) {
      await client.query("ROLLBACK");
      inTransaction = false;
      return { ok: false, statusCode: branchCheck.statusCode, code: branchCheck.code, error: branchCheck.error };
    }

    if (shift.status !== "OPEN") {
      await client.query("ROLLBACK");
      inTransaction = false;
      return { ok: false, statusCode: 409, code: "SHIFT_CLOSED", error: "Cannot record movements on a closed shift." };
    }

    const insertRes = await client.query(
      `INSERT INTO shift_cash_movements (
         shift_id, branch_name, drawer_id, movement_type, amount, currency,
         reason, operator_id, operator_role, operator_email, idempotency_key
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING *`,
      [
        shift.id,
        shift.branch_name,
        shift.drawer_id,
        normalizedType,
        formatCents(cents),
        String(currency || shift.currency || DEFAULT_CURRENCY).toUpperCase(),
        cleanReason,
        String(actor.id),
        role,
        actor.email || null,
        idempotencyKey || null,
      ]
    );

    await client.query("COMMIT");
    inTransaction = false;

    await auditLogger(pool, {
      userId: actor.id,
      role: actor.role,
      action: `SHIFT_${normalizedType}`,
      targetType: "CASHIER_SHIFT",
      targetId: shift.id,
      details: { branch: shift.branch_name, drawerId: shift.drawer_id, amount: formatCents(cents), reason: cleanReason },
      ip,
    });

    return {
      ok: true,
      statusCode: 201,
      alreadyRecorded: insertRes.rows.length === 0,
      movement: insertRes.rows[0] || null,
    };
  } catch (err) {
    if (inTransaction) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
    }
    console.error("[SHIFT_MOVEMENT_ERROR]", err.message);
    return { ok: false, statusCode: 500, error: "Unable to record shift cash movement." };
  } finally {
    client.release();
  }
}

/**
 * Close an open cashier shift atomically and freeze an immutable closing snapshot.
 * Concurrent close attempts return 409 SHIFT_ALREADY_CLOSED without overwriting the snapshot.
 */
export async function closeCashierShift({
  pool,
  shiftId,
  countedCash,
  varianceExplanation = "",
  actor,
  ip = "unknown",
  auditLogger = logAuditEvent,
}) {
  const role = String(actor?.role || "").toLowerCase();
  if (!actor || !SHIFT_POLICY.canOpenAndCloseShift.includes(role)) {
    return { ok: false, statusCode: 403, error: "Not authorized to close a shift." };
  }

  const countedCents = toCents(countedCash);
  if (!Number.isFinite(countedCents) || countedCents < 0) {
    return { ok: false, statusCode: 400, error: "Counted cash must be a non-negative amount." };
  }

  return withShiftLock(`close:${shiftId}`, async () => {
    const client = await pool.connect();
    let inTransaction = false;
    try {
      await client.query("BEGIN");
      inTransaction = true;

      const shiftRes = await client.query("SELECT * FROM cashier_shifts WHERE id = $1 FOR UPDATE", [
        shiftId,
      ]);
      if (shiftRes.rows.length === 0) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return { ok: false, statusCode: 404, error: "Shift not found." };
      }

      const shift = shiftRes.rows[0];
      const branchCheck = await verifyStaffBranchAccessForOrder(client, actor, {
        pickup_location: shift.branch_name,
      });
      if (!branchCheck.allowed) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return { ok: false, statusCode: branchCheck.statusCode, code: branchCheck.code, error: branchCheck.error };
      }

      // Concurrent / duplicate close guard: preserve the frozen snapshot without rewriting
      if (shift.status === "CLOSED") {
        await client.query("COMMIT");
        inTransaction = false;
        return {
          ok: false,
          statusCode: 409,
          code: "SHIFT_ALREADY_CLOSED",
          error: `Shift #${shift.id} is already closed.`,
          closingReport: parseJsonSafe(shift.closing_snapshot_json),
        };
      }

      const closedAt = new Date();
      const events = await loadShiftEvents(client, shift, closedAt);
      const totals = calculateShiftTotals({ shift, ...events });
      const expectedCents = toCents(totals.primary.expectedCash);
      const varianceCents = countedCents - expectedCents;
      const cleanExplanation = String(varianceExplanation || "").trim();

      const closingSnapshot = {
        shiftId: shift.id,
        branchName: shift.branch_name,
        drawerId: shift.drawer_id,
        drawerModel: SHIFT_POLICY.drawerModel,
        currency: totals.primaryCurrency,
        openedBy: shift.opened_by_email || shift.opened_by,
        openedAt: shift.opened_at,
        closedBy: actor.email || String(actor.id),
        closedById: String(actor.id),
        closedAt: closedAt.toISOString(),
        openingFloat: totals.primary.openingFloat,
        cashSales: totals.primary.cashSales,
        cashIn: totals.primary.cashIn,
        cashRefunds: totals.primary.cashRefunds,
        cashOut: totals.primary.cashOut,
        expectedCash: formatCents(expectedCents),
        countedCash: formatCents(countedCents),
        variance: formatCents(varianceCents),
        varianceExplanation: cleanExplanation || null,
        khqr: totals.primary.khqr,
        excessPayouts: totals.primary.excessPayouts,
        byCurrency: totals.byCurrency,
      };

      const updateRes = await client.query(
        `UPDATE cashier_shifts
         SET status = 'CLOSED',
             closed_by = $2,
             closed_by_email = $3,
             closed_at = $4,
             counted_cash = $5,
             expected_cash = $6,
             cash_variance = $7,
             variance_explanation = $8,
             closing_snapshot_json = $9
         WHERE id = $1 AND status = 'OPEN'
         RETURNING *`,
        [
          shift.id,
          String(actor.id),
          actor.email || null,
          closedAt,
          formatCents(countedCents),
          formatCents(expectedCents),
          formatCents(varianceCents),
          cleanExplanation || null,
          JSON.stringify(closingSnapshot),
        ]
      );

      if (updateRes.rows.length === 0) {
        await client.query("ROLLBACK");
        inTransaction = false;
        return {
          ok: false,
          statusCode: 409,
          code: "SHIFT_ALREADY_CLOSED",
          error: `Shift #${shift.id} was closed concurrently.`,
        };
      }

      await client.query("COMMIT");
      inTransaction = false;

      await auditLogger(pool, {
        userId: actor.id,
        role: actor.role,
        action: "CLOSE_CASHIER_SHIFT",
        targetType: "CASHIER_SHIFT",
        targetId: shift.id,
        details: {
          branch: shift.branch_name,
          drawerId: shift.drawer_id,
          expectedCash: closingSnapshot.expectedCash,
          countedCash: closingSnapshot.countedCash,
          variance: closingSnapshot.variance,
          khqrVerifiedSales: closingSnapshot.khqr.verifiedSales,
        },
        ip,
      });

      return {
        ok: true,
        statusCode: 200,
        shift: updateRes.rows[0],
        closingReport: closingSnapshot,
      };
    } catch (err) {
      if (inTransaction) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // ignore
        }
      }
      console.error("[CLOSE_SHIFT_ERROR]", err.message);
      return { ok: false, statusCode: 500, error: "Unable to close cashier shift." };
    } finally {
      client.release();
    }
  });
}

/**
 * Retrieve a closed shift's immutable closing snapshot PLUS any post-close reconciliation events
 * (late KHQR approvals or refunds arriving strictly after closed_at for orders created during the shift).
 * Never silently rewrites the closed shift snapshot!
 */
export async function getShiftClosingReport({ pool, shiftId, actor }) {
  const shiftRes = await pool.query("SELECT * FROM cashier_shifts WHERE id = $1 LIMIT 1", [shiftId]);
  if (shiftRes.rows.length === 0) {
    return { ok: false, statusCode: 404, error: "Shift not found." };
  }
  const shift = shiftRes.rows[0];

  const branchCheck = await verifyStaffBranchAccessForOrder(pool, actor, {
    pickup_location: shift.branch_name,
  });
  if (!branchCheck.allowed) {
    return { ok: false, statusCode: branchCheck.statusCode, code: branchCheck.code, error: branchCheck.error };
  }

  const frozenSnapshot = parseJsonSafe(shift.closing_snapshot_json);
  if (shift.status !== "CLOSED" || !frozenSnapshot) {
    const liveEvents = await loadShiftEvents(pool, shift, new Date());
    const liveTotals = calculateShiftTotals({ shift, ...liveEvents });
    return {
      ok: true,
      statusCode: 200,
      status: "OPEN",
      liveTotals,
      closingSnapshot: null,
      postCloseReconciliation: { lateKhqrApprovals: [], lateRefunds: [] },
    };
  }

  // Query late KHQR approvals and late refunds arriving AFTER closed_at for orders originated during this shift
  const [lateKhqrRes, lateRefundsRes] = await Promise.all([
    pool
      .query(
        `SELECT pt.*, o.pickup_location, o.created_at AS order_created_at,
                rc.id AS liability_case_id, rc.case_type AS liability_case_type,
                rc.status AS liability_status, rc.amount_owed AS liability_amount_owed
         FROM payment_transactions pt
         INNER JOIN orders o ON o.id = pt.order_id
         LEFT JOIN refund_cases rc
           ON rc.id = pt.refund_case_id
           OR (rc.order_id = o.id AND rc.original_tran_id = pt.tran_id AND rc.case_type = 'EXCESS_PAYMENT')
         WHERE o.pickup_location = $1
           AND pt.status = 'APPROVED'
           AND pt.created_at >= $2 AND pt.created_at <= $3
           AND pt.verified_at > $3
         ORDER BY pt.verified_at ASC`,
        [shift.branch_name, shift.opened_at, shift.closed_at]
      )
      .catch(() => ({ rows: [] })),
    pool
      .query(
        `SELECT rp.*, o.created_at AS order_created_at
         FROM refund_payouts rp
         INNER JOIN orders o ON o.id = rp.order_id
         WHERE rp.branch = $1
           AND o.created_at >= $2 AND o.created_at <= $3
           AND rp.completed_at > $3
         ORDER BY rp.completed_at ASC`,
        [shift.branch_name, shift.opened_at, shift.closed_at]
      )
      .catch(() => ({ rows: [] })),
  ]);

  return {
    ok: true,
    statusCode: 200,
    status: "CLOSED",
    closingSnapshot: frozenSnapshot,
    postCloseReconciliation: {
      lateKhqrApprovals: lateKhqrRes.rows.map((tx) => {
        const isExcess =
          String(tx.classification || "").toUpperCase() === "EXCESS_PAYMENT" ||
          String(tx.liability_case_type || "").toUpperCase() === "EXCESS_PAYMENT";
        const liabilityCaseId = tx.liability_case_id ?? tx.refund_case_id ?? null;
        const liabilityReference = liabilityCaseId ? `REFUND-CASE-${liabilityCaseId}` : null;
        return {
          orderId: tx.order_id,
          tranId: tx.tran_id,
          apv: tx.apv || null,
          amount: Number(tx.amount).toFixed(2),
          currency: tx.currency || DEFAULT_CURRENCY,
          verifiedAt: tx.verified_at,
          classification: isExcess ? "EXCESS_PAYMENT" : "ORDER_PAYMENT",
          isExcessPayment: isExcess,
          liabilityCaseId,
          liabilityReference,
          liabilityStatus: tx.liability_status || null,
          note: isExcess
            ? `Excess KHQR approval after shift closed (${liabilityReference || "liability pending"}) — excluded from shift sales and preserved in reconciliation without modifying closed shift snapshot.`
            : "Approved after shift closed — preserved in reconciliation without modifying closed shift snapshot.",
        };
      }),
      lateRefunds: lateRefundsRes.rows.map((rp) => ({
        payoutId: rp.id,
        orderId: rp.order_id,
        amount: Number(rp.amount).toFixed(2),
        currency: rp.currency || DEFAULT_CURRENCY,
        refundMethod: rp.refund_method,
        confirmationReference: rp.confirmation_reference,
        completedAt: rp.completed_at,
        note: "Refund completed after shift closed — preserved in reconciliation without modifying closed shift snapshot.",
      })),
    },
  };
}

/**
 * Branch-scoped shift summaries for authorized managers and branch cashiers.
 */
export async function fetchBranchShiftSummaries(db, query = {}, actor = null) {
  const locRes = await db.query("SELECT * FROM locations ORDER BY name ASC");
  const scope = actor
    ? await resolveStaffBranchScope(db, actor)
    : { allowed: true, restricted: false, branchName: null };

  if (actor && !scope.allowed) {
    return { shifts: [], branchScopeName: null, locations: locRes.rows };
  }

  let branchScopeName = scope.restricted ? scope.branchName : null;
  if (!branchScopeName && query.branch && query.branch !== "All") {
    const matched = locRes.rows.find(
      (l) => String(l.id) === String(query.branch) || l.name === query.branch
    );
    branchScopeName = matched ? matched.name : query.branch;
  }

  const params = [];
  let whereSql = "";
  if (branchScopeName) {
    params.push(branchScopeName);
    whereSql = "WHERE branch_name = $1";
  }

  const res = await db.query(
    `SELECT * FROM cashier_shifts ${whereSql} ORDER BY opened_at DESC, id DESC`,
    params
  );

  return {
    shifts: res.rows.map((s) => ({
      ...s,
      closingSnapshot: parseJsonSafe(s.closing_snapshot_json),
    })),
    branchScopeName,
    locations: locRes.rows,
  };
}
