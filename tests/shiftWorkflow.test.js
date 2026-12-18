import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  SHIFT_POLICY,
  calculateShiftTotals,
  closeCashierShift,
  defaultDrawerIdForBranch,
  fetchBranchShiftSummaries,
  getShiftClosingReport,
  openCashierShift,
  recordShiftCashMovement,
} from "../services/shiftWorkflow.js";

const REPO_ROOT = process.cwd();

function createShiftMockPool() {
  const state = {
    locations: [
      { id: 1, name: "Murakami Central" },
      { id: 2, name: "Murakami Riverside" },
    ],
    shifts: [],
    movements: [],
    customerReceipts: [],
    refundPayouts: [],
    paymentTransactions: [],
    orders: [],
    nextShiftId: 1,
    nextMovementId: 1,
  };

  async function query(rawSql, params = []) {
    const sql = rawSql.replace(/\s+/g, " ").trim();

    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
    if (sql.startsWith("INSERT INTO audit_logs")) return { rows: [] };
    if (sql.startsWith("SELECT * FROM locations")) return { rows: [...state.locations] };
    if (sql.startsWith("SELECT name FROM locations WHERE id = $1")) {
      const loc = state.locations.find((l) => String(l.id) === String(params[0]));
      return { rows: loc ? [{ name: loc.name }] : [] };
    }
    if (sql.startsWith("SELECT * FROM cashier_shifts WHERE branch_name = $1 AND drawer_id = $2 AND status = 'OPEN'")) {
      return {
        rows: state.shifts.filter(
          (s) => s.branch_name === params[0] && s.drawer_id === params[1] && s.status === "OPEN"
        ),
      };
    }
    if (sql.startsWith("INSERT INTO cashier_shifts")) {
      const row = {
        id: state.nextShiftId++,
        branch_name: params[0],
        drawer_id: params[1],
        currency: params[2],
        status: "OPEN",
        opened_by: params[3],
        opened_by_email: params[4],
        opening_float: Number(params[5]),
        opened_at: new Date(Date.now() - 60 * 60 * 1000),
        closed_by: null,
        closed_by_email: null,
        closed_at: null,
        counted_cash: null,
        expected_cash: null,
        cash_variance: null,
        variance_explanation: null,
        closing_snapshot_json: null,
      };
      state.shifts.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith("SELECT * FROM cashier_shifts WHERE id = $1")) {
      const s = state.shifts.find((x) => Number(x.id) === Number(params[0]));
      return { rows: s ? [s] : [] };
    }
    if (sql.startsWith("SELECT * FROM cashier_shifts")) {
      let rows = [...state.shifts];
      if (sql.includes("WHERE branch_name = $1")) {
        rows = rows.filter((s) => s.branch_name === params[0]);
      }
      return { rows };
    }
    if (sql.startsWith("INSERT INTO shift_cash_movements")) {
      const idemKey = params[10];
      if (idemKey && state.movements.some((m) => m.idempotency_key === idemKey)) {
        return { rows: [] };
      }
      const row = {
        id: state.nextMovementId++,
        shift_id: Number(params[0]),
        branch_name: params[1],
        drawer_id: params[2],
        movement_type: params[3],
        amount: Number(params[4]),
        currency: params[5],
        reason: params[6],
        operator_id: params[7],
        operator_role: params[8],
        operator_email: params[9],
        idempotency_key: idemKey,
        recorded_at: new Date(Date.now() - 15 * 60 * 1000),
      };
      state.movements.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith("SELECT * FROM shift_cash_movements WHERE shift_id = $1")) {
      const endTime = new Date(params[1]).getTime();
      return {
        rows: state.movements.filter(
          (m) => Number(m.shift_id) === Number(params[0]) && new Date(m.recorded_at).getTime() <= endTime
        ),
      };
    }
    if (sql.startsWith("SELECT * FROM customer_receipts WHERE branch = $1")) {
      const [branch, shiftId, drawerId, startTime, endTime] = params;
      return {
        rows: state.customerReceipts.filter(
          (r) =>
            r.branch === branch &&
            r.payment_method === "Cash" &&
            (Number(r.shift_id) === Number(shiftId) || (!r.shift_id && (!r.cash_drawer_id || r.cash_drawer_id === drawerId))) &&
            new Date(r.paid_at).getTime() >= new Date(startTime).getTime() &&
            new Date(r.paid_at).getTime() <= new Date(endTime).getTime()
        ),
      };
    }
    if (sql.startsWith("SELECT * FROM refund_payouts WHERE branch = $1 AND refund_method = 'CASH'")) {
      const [branch, shiftId, drawerId, startTime, endTime] = params;
      return {
        rows: state.refundPayouts.filter(
          (r) =>
            r.branch === branch &&
            r.refund_method === "CASH" &&
            (Number(r.shift_id) === Number(shiftId) || r.cash_drawer_id === drawerId) &&
            new Date(r.completed_at).getTime() >= new Date(startTime).getTime() &&
            new Date(r.completed_at).getTime() <= new Date(endTime).getTime()
        ),
      };
    }
    if (sql.startsWith("SELECT * FROM refund_payouts WHERE branch = $1 AND refund_method <> 'CASH'")) {
      const [branch, startTime, endTime] = params;
      return {
        rows: state.refundPayouts.filter(
          (r) =>
            r.branch === branch &&
            r.refund_method !== "CASH" &&
            new Date(r.completed_at).getTime() >= new Date(startTime).getTime() &&
            new Date(r.completed_at).getTime() <= new Date(endTime).getTime()
        ),
      };
    }
    if (sql.includes("FROM payment_transactions pt INNER JOIN orders o ON o.id = pt.order_id") && sql.includes("pt.verified_at > $3")) {
      // Post-close late KHQR approvals
      const [branch, openTime, closeTime] = params;
      return {
        rows: state.paymentTransactions.filter((tx) => {
          const ord = state.orders.find((o) => Number(o.id) === Number(tx.order_id));
          return (
            ord &&
            ord.pickup_location === branch &&
            tx.status === "APPROVED" &&
            new Date(tx.created_at).getTime() >= new Date(openTime).getTime() &&
            new Date(tx.created_at).getTime() <= new Date(closeTime).getTime() &&
            new Date(tx.verified_at).getTime() > new Date(closeTime).getTime()
          );
        }),
      };
    }
    if (sql.includes("FROM payment_transactions pt INNER JOIN orders o ON o.id = pt.order_id") && sql.includes("pt.status = 'APPROVED'")) {
      const [branch, startTime, endTime] = params;
      return {
        rows: state.paymentTransactions.filter((tx) => {
          const ord = state.orders.find((o) => Number(o.id) === Number(tx.order_id));
          return (
            ord &&
            ord.pickup_location === branch &&
            tx.status === "APPROVED" &&
            new Date(tx.verified_at).getTime() >= new Date(startTime).getTime() &&
            new Date(tx.verified_at).getTime() <= new Date(endTime).getTime()
          );
        }),
      };
    }
    if (sql.includes("FROM payment_transactions pt INNER JOIN orders o ON o.id = pt.order_id") && sql.includes("pt.status = 'PENDING'")) {
      const [branch, startTime, endTime] = params;
      return {
        rows: state.paymentTransactions.filter((tx) => {
          const ord = state.orders.find((o) => Number(o.id) === Number(tx.order_id));
          return (
            ord &&
            ord.pickup_location === branch &&
            tx.status === "PENDING" &&
            new Date(tx.created_at).getTime() >= new Date(startTime).getTime() &&
            new Date(tx.created_at).getTime() <= new Date(endTime).getTime()
          );
        }),
      };
    }
    if (sql.includes("FROM refund_payouts rp INNER JOIN orders o ON o.id = rp.order_id") && sql.includes("rp.completed_at > $3")) {
      const [branch, openTime, closeTime] = params;
      return {
        rows: state.refundPayouts.filter((rp) => {
          const ord = state.orders.find((o) => Number(o.id) === Number(rp.order_id));
          return (
            ord &&
            rp.branch === branch &&
            new Date(ord.created_at).getTime() >= new Date(openTime).getTime() &&
            new Date(ord.created_at).getTime() <= new Date(closeTime).getTime() &&
            new Date(rp.completed_at).getTime() > new Date(closeTime).getTime()
          );
        }),
      };
    }
    if (sql.startsWith("UPDATE cashier_shifts SET status = 'CLOSED'")) {
      const s = state.shifts.find((x) => Number(x.id) === Number(params[0]) && x.status === "OPEN");
      if (!s) return { rows: [] };
      s.status = "CLOSED";
      s.closed_by = params[1];
      s.closed_by_email = params[2];
      s.closed_at = params[3];
      s.counted_cash = Number(params[4]);
      s.expected_cash = Number(params[5]);
      s.cash_variance = Number(params[6]);
      s.variance_explanation = params[7];
      s.closing_snapshot_json = params[8];
      return { rows: [s] };
    }

    throw new Error(`Unhandled shift mock SQL: ${sql}`);
  }

  return {
    state,
    query,
    async connect() {
      return { query, release() {} };
    },
  };
}

test("SUSHI-OPS-005 Acceptance Example: $50 float + $100 cash sales - $10 cash refund - $5 cash-out = $135 expected; $133 counted -> -$2 variance; $40 KHQR separate; concurrent close & late KHQR approval", async () => {
  const pool = createShiftMockPool();
  const cashierCentral = { id: 50, role: "cashier", email: "cashier.central@opulent.com", assigned_location_id: 1 };
  const cashierRiverside = { id: 51, role: "cashier", email: "cashier.riverside@opulent.com", assigned_location_id: 2 };
  const drawerId = defaultDrawerIdForBranch("Murakami Central");

  assert.equal(SHIFT_POLICY.drawerModel, "SHARED_BRANCH_DRAWER");

  // 1. Open shift with $50 opening float
  const opened = await openCashierShift({
    pool,
    branchName: "Murakami Central",
    drawerId,
    openingFloat: 50,
    actor: cashierCentral,
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.statusCode, 201);
  const shiftId = opened.shift.id;

  // Conflicting open shift on same drawer must be rejected (409)
  const conflictOpen = await openCashierShift({
    pool,
    branchName: "Murakami Central",
    drawerId,
    openingFloat: 50,
    actor: cashierCentral,
  });
  assert.equal(conflictOpen.ok, false);
  assert.equal(conflictOpen.statusCode, 409);
  assert.equal(conflictOpen.code, "SHIFT_ALREADY_OPEN");

  // Cross-branch cashier cannot open/close/view Central's drawer
  const crossClose = await closeCashierShift({
    pool,
    shiftId,
    countedCash: 133,
    actor: cashierRiverside,
  });
  assert.equal(crossClose.ok, false);
  assert.equal(crossClose.statusCode, 403);
  assert.equal(crossClose.code, "WRONG_BRANCH");

  const midShiftTime = new Date(Date.now() - 20 * 60 * 1000);

  // 2. Record shift events:
  // Cash sales: $60 + $40 = $100
  pool.state.customerReceipts.push(
    { id: 1, order_id: 2001, receipt_number: "RCPT-2001", branch: "Murakami Central", payment_method: "Cash", total_amount: 60.0, currency: "USD", cash_drawer_id: drawerId, paid_at: midShiftTime },
    { id: 2, order_id: 2002, receipt_number: "RCPT-2002", branch: "Murakami Central", payment_method: "Cash", total_amount: 40.0, currency: "USD", cash_drawer_id: drawerId, paid_at: midShiftTime }
  );

  // Cash refund: $10 (linked to drawer)
  pool.state.refundPayouts.push({
    id: 10,
    order_id: 2003,
    branch: "Murakami Central",
    refund_method: "CASH",
    amount: 10.0,
    currency: "USD",
    confirmation_reference: "VOUCHER-2003",
    cash_drawer_id: drawerId,
    completed_at: midShiftTime,
  });

  // Cash-out: $5
  const cashOut = await recordShiftCashMovement({
    pool,
    shiftId,
    movementType: "CASH_OUT",
    amount: 5,
    reason: "Ice & lime petty cash",
    actor: cashierCentral,
  });
  assert.equal(cashOut.ok, true);

  // Verified KHQR sales: $25 + $15 = $40 (tracked separately from drawer cash)
  pool.state.orders.push(
    { id: 2004, pickup_location: "Murakami Central", created_at: midShiftTime },
    { id: 2005, pickup_location: "Murakami Central", created_at: midShiftTime },
    { id: 2006, pickup_location: "Murakami Central", created_at: midShiftTime }
  );
  pool.state.paymentTransactions.push(
    { id: 1, order_id: 2004, tran_id: "SS2004ABA", apv: "APV2004", amount: 25.0, currency: "USD", status: "APPROVED", created_at: midShiftTime, verified_at: midShiftTime },
    { id: 2, order_id: 2005, tran_id: "SS2005ABA", apv: "APV2005", amount: 15.0, currency: "USD", status: "APPROVED", created_at: midShiftTime, verified_at: midShiftTime },
    // Pending KHQR during shift (will approve AFTER close!)
    { id: 3, order_id: 2006, tran_id: "SS2006LATE", apv: null, amount: 18.0, currency: "USD", status: "PENDING", created_at: midShiftTime, verified_at: null }
  );

  // 3. Concurrent close attempts: counted cash $133 -> expected $135, variance -$2.00
  const [close1, close2] = await Promise.all([
    closeCashierShift({
      pool,
      shiftId,
      countedCash: 133,
      varianceExplanation: "Short $2 change discrepancy on table 4",
      actor: cashierCentral,
    }),
    closeCashierShift({
      pool,
      shiftId,
      countedCash: 133,
      varianceExplanation: "Duplicate close click",
      actor: cashierCentral,
    }),
  ]);

  const outcomes = [close1, close2];
  const winner = outcomes.find((r) => r.ok);
  const loser = outcomes.find((r) => !r.ok);

  assert.ok(winner, "Exactly one concurrent close attempt must succeed");
  assert.ok(loser, "Second concurrent close attempt must be rejected");
  assert.equal(loser.statusCode, 409);
  assert.equal(loser.code, "SHIFT_ALREADY_CLOSED");

  const snap = winner.closingReport;
  assert.equal(snap.openingFloat, "50.00");
  assert.equal(snap.cashSales, "100.00");
  assert.equal(snap.cashRefunds, "10.00");
  assert.equal(snap.cashOut, "5.00");
  assert.equal(snap.expectedCash, "135.00");
  assert.equal(snap.countedCash, "133.00");
  assert.equal(snap.variance, "-2.00");
  assert.equal(snap.varianceExplanation, "Short $2 change discrepancy on table 4");
  assert.equal(snap.khqr.verifiedSales, "40.00");
  assert.equal(snap.khqr.pendingCount, 1);
  assert.equal(snap.khqr.pendingAmount, "18.00");

  // 4. Late KHQR approval arrives AFTER shift close -> must NOT rewrite closed snapshot, must appear in postCloseReconciliation!
  const lateTx = pool.state.paymentTransactions.find((t) => t.tran_id === "SS2006LATE");
  lateTx.status = "APPROVED";
  lateTx.apv = "APV_LATE_2006";
  lateTx.verified_at = new Date(Date.now() + 5 * 60 * 1000);

  const report = await getShiftClosingReport({ pool, shiftId, actor: cashierCentral });
  assert.equal(report.ok, true);
  assert.equal(report.closingSnapshot.expectedCash, "135.00", "Closed snapshot must remain immutable");
  assert.equal(report.closingSnapshot.khqr.verifiedSales, "40.00", "Closed KHQR total must not be silently rewritten");
  assert.equal(report.postCloseReconciliation.lateKhqrApprovals.length, 1);
  assert.equal(report.postCloseReconciliation.lateKhqrApprovals[0].tranId, "SS2006LATE");
  assert.equal(report.postCloseReconciliation.lateKhqrApprovals[0].amount, "18.00");

  // Branch summary scoping: Riverside cashier sees 0 Central shifts, Central cashier sees 1
  const riversideSummary = await fetchBranchShiftSummaries(pool, {}, cashierRiverside);
  assert.equal(riversideSummary.shifts.length, 0);
  const centralSummary = await fetchBranchShiftSummaries(pool, {}, cashierCentral);
  assert.equal(centralSummary.shifts.length, 1);
});

test("SUSHI-OPS-005: Multi-currency grouping and refund payout deduplication + migration check", () => {
  const totals = calculateShiftTotals({
    shift: { id: 1, drawer_id: "DRAWER-1", currency: "USD", opening_float: 50 },
    cashSales: [
      { order_id: 1, total_amount: 100, currency: "USD" },
      { order_id: 2, total_amount: 40000, currency: "KHR" },
    ],
    // Duplicate refund payout row with same id=99 must be counted strictly ONCE
    cashRefunds: [
      { id: 99, order_id: 3, amount: 10, currency: "USD", confirmation_reference: "V-99" },
      { id: 99, order_id: 3, amount: 10, currency: "USD", confirmation_reference: "V-99" },
    ],
    cashMovements: [{ id: 1, movement_type: "CASH_OUT", amount: 5, currency: "USD", reason: "Petty cash" }],
    khqrPayments: [{ order_id: 4, tran_id: "SS4", amount: 40, currency: "USD" }],
  });

  assert.equal(totals.byCurrency.USD.expectedCash, "135.00");
  assert.equal(totals.byCurrency.USD.cashRefunds, "10.00");
  assert.equal(totals.byCurrency.USD.khqr.verifiedSales, "40.00");
  assert.equal(totals.byCurrency.KHR.expectedCash, "40000.00");

  const sql = fs.readFileSync(
    path.join(REPO_ROOT, "database/migrations/009_cashier_shifts.sql"),
    "utf8"
  );
  assert.match(sql, /CREATE TABLE IF NOT EXISTS cashier_shifts/i);
  assert.match(sql, /idx_cashier_shifts_one_open_per_drawer/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS shift_cash_movements/i);
});
