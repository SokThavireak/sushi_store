import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ejs from "ejs";
import {
  REFUND_CASE_STATUSES,
  REFUND_METHODS,
  REFUND_POLICY,
  approveRefundCase,
  cancelOrderWithTracking,
  completeRefundCase,
  fetchBranchRefundQueue,
  fetchRefundReportSummary,
  getCustomerRefundStatus,
} from "../services/refundWorkflow.js";
import { verifyOnlineOrderPayment } from "../services/paymentWorkflow.js";

const REPO_ROOT = process.cwd();

const TEST_ENV = {
  ABA_MERCHANT_ID: "ec_test_refund",
  ABA_API_KEY: "test_secret_refund_key",
  TELEGRAM_BOT_TOKEN: "123456:TEST_REFUND_BOT",
  BASE_URL: "https://sushi-store.example.com",
  DEMO_MODE: "false",
};

function createRefundMockPool() {
  const state = {
    locations: [
      { id: 1, name: "Murakami Central" },
      { id: 2, name: "Murakami Riverside" },
    ],
    users: [
      { id: 10, email: "customer@example.com", role: "user", telegram_chat_id: 77889900 },
      { id: 50, email: "cashier.central@opulent.com", role: "cashier", assigned_location_id: 1 },
      { id: 51, email: "mgr.central@opulent.com", role: "store_manager", assigned_location_id: 1 },
      { id: 52, email: "mgr.riverside@opulent.com", role: "store_manager", assigned_location_id: 2 },
      { id: 99, email: "admin@opulent.com", role: "admin", assigned_location_id: null },
    ],
    orders: [],
    paymentTransactions: [],
    refundCases: [],
    refundPayouts: [],
    telegramNotifications: [],
    nextRefundCaseId: 1,
    nextPayoutId: 1,
    nextNotifId: 1,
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
    if (sql.startsWith("SELECT telegram_chat_id, telegram_user_id FROM users WHERE id = $1")) {
      const u = state.users.find((x) => Number(x.id) === Number(params[0]));
      return { rows: u ? [u] : [] };
    }
    if (sql.startsWith("SELECT * FROM orders WHERE id = $1")) {
      const o = state.orders.find((x) => Number(x.id) === Number(params[0]));
      return { rows: o ? [o] : [] };
    }
    if (sql.startsWith("UPDATE orders SET status = 'Cancelled', cancelled_by =")) {
      const o = state.orders.find((x) => Number(x.id) === Number(params[0]));
      if (!o) return { rows: [] };
      o.status = "Cancelled";
      o.cancelled_by = o.cancelled_by || params[1];
      o.cancelled_by_role = o.cancelled_by_role || params[2];
      o.cancelled_by_email = o.cancelled_by_email || params[3];
      o.cancellation_reason = o.cancellation_reason || params[4];
      o.cancelled_at = o.cancelled_at || new Date();
      return { rows: [o] };
    }
    if (sql.startsWith("UPDATE orders SET payment_status = 'PAID', paid_at =")) {
      const o = state.orders.find((x) => Number(x.id) === Number(params[0]) && x.payment_status !== "PAID");
      if (!o) return { rows: [] };
      o.payment_status = "PAID";
      o.paid_at = o.paid_at || new Date();
      return { rows: [o] };
    }
    if (sql.startsWith("UPDATE orders SET status = 'Refunded' WHERE id = $1")) {
      const o = state.orders.find((x) => Number(x.id) === Number(params[0]));
      if (!o) return { rows: [] };
      o.status = "Refunded";
      return { rows: [o] };
    }
    if (sql.startsWith("SELECT * FROM payment_transactions WHERE id = $1")) {
      const tx = state.paymentTransactions.find((t) => Number(t.id) === Number(params[0]));
      return { rows: tx ? [tx] : [] };
    }
    if (sql.startsWith("SELECT * FROM payment_transactions WHERE order_id = $1")) {
      let rows = state.paymentTransactions.filter((t) => Number(t.order_id) === Number(params[0]));
      if (sql.includes("status = 'APPROVED'")) rows = rows.filter((t) => t.status === "APPROVED");
      rows.sort((a, b) => b.id - a.id);
      return { rows: rows.slice(0, 1) };
    }
    if (sql.startsWith("UPDATE payment_transactions SET status = 'APPROVED'")) {
      const tx = state.paymentTransactions.find((t) => Number(t.id) === Number(params[2]));
      if (!tx || tx.status === "APPROVED") return { rows: [] };
      tx.status = "APPROVED";
      tx.provider_status_code = params[0];
      tx.provider_payment_status = "APPROVED";
      tx.apv = params[1];
      tx.verified_at = new Date();
      return { rows: [tx] };
    }
    if (sql.startsWith("INSERT INTO refund_cases")) {
      const exists = state.refundCases.find((rc) => Number(rc.order_id) === Number(params[0]));
      if (exists) return { rows: [] };
      const isLateSql = sql.includes("'ABA_KHQR'");
      const row = isLateSql
        ? {
            id: state.nextRefundCaseId++,
            order_id: params[0],
            branch: params[1],
            original_payment_method: "ABA_KHQR",
            original_tran_id: params[2],
            original_apv: params[3],
            original_paid_amount: Number(params[4]),
            amount_owed: Number(params[4]),
            refunded_amount: 0,
            currency: params[5],
            is_partial: false,
            status: "REFUND_REQUIRED",
            reason: params[6],
            responsible_user_id: params[7],
            responsible_role: params[8],
            responsible_email: params[9],
            created_at: new Date(),
            updated_at: new Date(),
          }
        : {
            id: state.nextRefundCaseId++,
            order_id: params[0],
            branch: params[1],
            original_payment_method: params[2],
            original_tran_id: params[3],
            original_apv: params[4],
            original_paid_amount: Number(params[5]),
            amount_owed: Number(params[5]),
            refunded_amount: 0,
            currency: params[6],
            is_partial: false,
            status: "REFUND_REQUIRED",
            reason: params[7],
            responsible_user_id: params[8],
            responsible_role: params[9],
            responsible_email: params[10],
            created_at: new Date(),
            updated_at: new Date(),
          };
      state.refundCases.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith("SELECT * FROM refund_cases WHERE id = $1")) {
      const rc = state.refundCases.find((r) => Number(r.id) === Number(params[0]));
      return { rows: rc ? [rc] : [] };
    }
    if (sql.startsWith("SELECT * FROM refund_cases WHERE order_id = $1")) {
      const rc = state.refundCases.find((r) => Number(r.order_id) === Number(params[0]));
      return { rows: rc ? [rc] : [] };
    }
    if (sql.startsWith("UPDATE refund_cases SET status = 'APPROVED'")) {
      const rc = state.refundCases.find((r) => Number(r.id) === Number(params[0]));
      if (!rc) return { rows: [] };
      rc.status = "APPROVED";
      rc.amount_owed = Number(params[1]);
      rc.is_partial = Boolean(params[2]);
      rc.approved_by = params[3];
      rc.approved_at = rc.approved_at || new Date();
      rc.updated_at = new Date();
      return { rows: [rc] };
    }
    if (sql.startsWith("UPDATE refund_cases SET refunded_amount = $2")) {
      const rc = state.refundCases.find((r) => Number(r.id) === Number(params[0]));
      if (!rc) return { rows: [] };
      rc.refunded_amount = Number(params[1]);
      rc.status = "COMPLETED";
      rc.is_partial = Boolean(params[2]);
      rc.refund_method = params[3];
      rc.confirmation_reference = params[4];
      rc.evidence_note = params[5];
      rc.cash_drawer_id = params[6];
      rc.completed_by = params[7];
      rc.completed_by_email = params[8];
      rc.completed_at = new Date();
      rc.updated_at = new Date();
      return { rows: [rc] };
    }
    if (sql.startsWith("SELECT * FROM refund_payouts WHERE idempotency_key = $1")) {
      const p = state.refundPayouts.find((x) => x.idempotency_key === params[0]);
      return { rows: p ? [p] : [] };
    }
    if (sql.startsWith("SELECT COALESCE(SUM(amount), 0) AS total_refunded FROM refund_payouts WHERE refund_case_id = $1")) {
      const total = state.refundPayouts
        .filter((x) => Number(x.refund_case_id) === Number(params[0]))
        .reduce((sum, x) => sum + Number(x.amount), 0);
      return { rows: [{ total_refunded: total.toFixed(2) }] };
    }
    if (sql.startsWith("SELECT COALESCE(SUM(amount), 0) AS total_refunded FROM refund_payouts WHERE order_id = $1")) {
      const total = state.refundPayouts
        .filter((x) => Number(x.order_id) === Number(params[0]))
        .reduce((sum, x) => sum + Number(x.amount), 0);
      return { rows: [{ total_refunded: total.toFixed(2) }] };
    }
    if (sql.startsWith("INSERT INTO refund_payouts")) {
      const row = {
        id: state.nextPayoutId++,
        refund_case_id: params[0],
        order_id: params[1],
        branch: params[2],
        amount: Number(params[3]),
        currency: params[4],
        refund_method: params[5],
        confirmation_reference: params[6],
        evidence_note: params[7],
        cash_drawer_id: params[8],
        operator_id: params[9],
        operator_role: params[10],
        operator_email: params[11],
        idempotency_key: params[12],
        completed_at: new Date(),
      };
      state.refundPayouts.push(row);
      return { rows: [row] };
    }
    if (sql.includes("FROM refund_cases rc LEFT JOIN orders o")) {
      let rows = [...state.refundCases];
      if (sql.includes("rc.branch = $1")) {
        rows = rows.filter((r) => r.branch === params[0]);
      }
      return {
        rows: rows.map((r) => ({ ...r, customer_email: "customer@example.com" })),
      };
    }
    if (sql.includes("FROM refund_payouts rp LEFT JOIN refund_cases rc")) {
      let rows = [...state.refundPayouts];
      if (sql.includes("rp.branch =")) {
        const branchParam = params[params.length - 1];
        rows = rows.filter((r) => r.branch === branchParam);
      }
      return { rows };
    }
    if (sql.includes("SELECT COUNT(*) AS cnt, COALESCE(SUM(amount_owed), 0) AS total_owed FROM refund_cases")) {
      let rows = state.refundCases.filter((r) => r.status !== "COMPLETED");
      if (params.length > 0) rows = rows.filter((r) => r.branch === params[0]);
      return {
        rows: [
          {
            cnt: rows.length,
            total_owed: rows.reduce((s, r) => s + Number(r.amount_owed), 0),
          },
        ],
      };
    }
    if (sql.startsWith("INSERT INTO telegram_notifications")) {
      const exists = state.telegramNotifications.find(
        (n) => Number(n.order_id) === Number(params[0]) && n.notification_type === params[3]
      );
      if (exists) return { rows: [] };
      const row = {
        id: state.nextNotifId++,
        order_id: params[0],
        user_id: params[1],
        telegram_chat_id: params[2],
        notification_type: params[3],
        payload_text: params[4],
        status: "PENDING",
        attempts: 0,
      };
      state.telegramNotifications.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith("SELECT * FROM telegram_notifications WHERE order_id = $1")) {
      const row = state.telegramNotifications.find(
        (n) => Number(n.order_id) === Number(params[0]) && n.notification_type === params[1]
      );
      return { rows: row ? [row] : [] };
    }
    if (sql.startsWith("UPDATE telegram_notifications SET status = 'SENT'")) {
      const n = state.telegramNotifications.find((x) => Number(x.id) === Number(params[0]));
      if (n) {
        n.status = "SENT";
        n.attempts += 1;
        n.sent_at = new Date();
      }
      return { rows: [] };
    }

    throw new Error(`Unhandled refund mock SQL: ${sql}`);
  }

  return {
    state,
    query,
    async connect() {
      return { query, release() {} };
    },
  };
}

test("SUSHI-OPS-002 Case 1: Unpaid order cancelled records who and why with zero money owed and no refund case", async () => {
  const pool = createRefundMockPool();
  const cashierCentral = pool.state.users.find((u) => u.id === 50);

  pool.state.orders.push({
    id: 1001,
    user_id: 10,
    total_price: 22.0,
    payment_method: "Unpaid",
    payment_status: "UNPAID",
    order_channel: "counter",
    pickup_location: "Murakami Central",
    status: "Preparing",
    currency: "USD",
  });

  // Missing reason must be rejected
  const missingReason = await cancelOrderWithTracking({
    pool,
    orderId: 1001,
    actor: cashierCentral,
    reason: "   ",
    env: TEST_ENV,
  });
  assert.equal(missingReason.ok, false);
  assert.equal(missingReason.statusCode, 400);
  assert.equal(missingReason.code, "CANCELLATION_REASON_REQUIRED");

  const res = await cancelOrderWithTracking({
    pool,
    orderId: 1001,
    actor: cashierCentral,
    reason: "Customer left before food was served",
    env: TEST_ENV,
  });
  assert.equal(res.ok, true);
  assert.equal(res.order.status, "Cancelled");
  assert.equal(res.order.cancelled_by, "50");
  assert.equal(res.order.cancelled_by_email, "cashier.central@opulent.com");
  assert.equal(res.order.cancellation_reason, "Customer left before food was served");
  assert.equal(res.moneyOwed, "0.00");
  assert.equal(res.refundCase, null);
  assert.equal(pool.state.refundCases.length, 0);
  assert.equal(pool.state.telegramNotifications.length, 0);
});

test("SUSHI-OPS-002 Case 2 & Case 4: Paid order cancelled creates ONE refund case, enforces external ABA evidence / cash drawer / over-refund & duplicate safety, and notifies customer", async () => {
  const pool = createRefundMockPool();
  const mgrCentral = pool.state.users.find((u) => u.id === 51);
  const cashierCentral = pool.state.users.find((u) => u.id === 50);
  const telegramSent = [];
  const mockFetch = async (_url, opts) => {
    telegramSent.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  assert.equal(REFUND_POLICY.abaAutomatedRefundAvailable, false);

  pool.state.orders.push({
    id: 1002,
    user_id: 10,
    total_price: 29.0,
    payment_method: "ABA_KHQR",
    payment_status: "PAID",
    order_channel: "online",
    pickup_location: "Murakami Central",
    status: "Awaiting Confirmation",
    currency: "USD",
    paid_at: new Date(),
  });
  pool.state.paymentTransactions.push({
    id: 1,
    order_id: 1002,
    tran_id: "SS1002ABA01",
    apv: "APV1002",
    amount: 29.0,
    currency: "USD",
    status: "APPROVED",
  });

  // Cancel paid order -> preserves original payment + creates ONE REFUND_REQUIRED case + sends REFUND_PENDING Telegram
  const cancelled = await cancelOrderWithTracking({
    pool,
    orderId: 1002,
    actor: mgrCentral,
    reason: "Out of fresh salmon",
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.order.status, "Cancelled");
  assert.equal(cancelled.order.payment_status, "PAID");
  assert.equal(cancelled.moneyOwed, "29.00");
  assert.equal(cancelled.refundCase.status, REFUND_CASE_STATUSES.REFUND_REQUIRED);
  assert.equal(cancelled.refundCase.branch, "Murakami Central");
  assert.equal(pool.state.refundCases.length, 1);
  assert.equal(telegramSent.length, 1);
  assert.match(telegramSent[0].text, /Refund Pending/i);

  // Customer refund status shows PENDING
  const customerPending = await getCustomerRefundStatus(pool, 1002);
  assert.equal(customerPending.status, "PENDING");

  // Cashier cannot complete external ABA bank refund (owner policy)
  const cashierBlocked = await completeRefundCase({
    pool,
    refundCaseId: cancelled.refundCase.id,
    actor: cashierCentral,
    refundMethod: REFUND_METHODS.ABA_KHQR_EXTERNAL,
    confirmationReference: "ABA-PORTAL-999",
    evidenceNote: "Refunded in ABA Merchant Portal",
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  assert.equal(cashierBlocked.ok, false);
  assert.equal(cashierBlocked.statusCode, 403);
  assert.equal(cashierBlocked.code, "REFUND_COMPLETION_FORBIDDEN");

  // Local button click without external evidence/reference must be rejected
  const noEvidence = await completeRefundCase({
    pool,
    refundCaseId: cancelled.refundCase.id,
    actor: mgrCentral,
    refundMethod: REFUND_METHODS.ABA_KHQR_EXTERNAL,
    confirmationReference: "",
    evidenceNote: "",
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  assert.equal(noEvidence.ok, false);
  assert.equal(noEvidence.statusCode, 400);
  assert.equal(noEvidence.code, "REFUND_EVIDENCE_REQUIRED");

  // Partial refund without admin/manager explicit approval must be rejected
  const partialBlocked = await completeRefundCase({
    pool,
    refundCaseId: cancelled.refundCase.id,
    actor: mgrCentral,
    amount: 10.0,
    refundMethod: REFUND_METHODS.ABA_KHQR_EXTERNAL,
    confirmationReference: "ABA-PORTAL-999",
    evidenceNote: "Portal receipt",
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  assert.equal(partialBlocked.ok, false);
  assert.equal(partialBlocked.statusCode, 403);
  assert.equal(partialBlocked.code, "PARTIAL_REFUND_APPROVAL_REQUIRED");

  // Over-refund exceeding paid amount ($35 > $29) must be rejected
  const overRefund = await completeRefundCase({
    pool,
    refundCaseId: cancelled.refundCase.id,
    actor: mgrCentral,
    amount: 35.0,
    refundMethod: REFUND_METHODS.ABA_KHQR_EXTERNAL,
    confirmationReference: "ABA-PORTAL-999",
    evidenceNote: "Portal receipt",
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  assert.equal(overRefund.ok, false);
  assert.equal(overRefund.statusCode, 409);
  assert.equal(overRefund.code, "REFUND_EXCEEDS_PAID_AMOUNT");

  // Duplicate / concurrent completion calls produce strictly ONE payout and ONE REFUND_COMPLETED notification
  const [comp1, comp2] = await Promise.all([
    completeRefundCase({
      pool,
      refundCaseId: cancelled.refundCase.id,
      actor: mgrCentral,
      refundMethod: REFUND_METHODS.ABA_KHQR_EXTERNAL,
      confirmationReference: "ABA-REF-20261218-01",
      evidenceNote: "ABA Merchant Portal screenshot #442",
      env: TEST_ENV,
      fetchImpl: mockFetch,
    }),
    completeRefundCase({
      pool,
      refundCaseId: cancelled.refundCase.id,
      actor: mgrCentral,
      refundMethod: REFUND_METHODS.ABA_KHQR_EXTERNAL,
      confirmationReference: "ABA-REF-20261218-01",
      evidenceNote: "ABA Merchant Portal screenshot #442",
      env: TEST_ENV,
      fetchImpl: mockFetch,
    }),
  ]);
  assert.equal(comp1.ok, true);
  assert.equal(comp2.ok, true);
  assert.equal(pool.state.refundPayouts.length, 1, "Duplicate refund action must not create a second payout");
  assert.equal(comp1.refundCase.status, REFUND_CASE_STATUSES.COMPLETED);
  assert.equal(comp1.refundCase.confirmationReference, "ABA-REF-20261218-01");
  assert.equal(comp1.order.status, "Refunded");
  assert.equal(comp1.order.total_price, 29.0, "Original sale amount remains preserved");
  assert.equal(telegramSent.length, 2, "Only one Refund Completed notification sent");
  assert.match(telegramSent[1].text, /Refund Completed/i);
  assert.match(telegramSent[1].text, /ABA-REF-20261218-01/);

  // Customer refund status shows COMPLETED
  const customerCompleted = await getCustomerRefundStatus(pool, 1002);
  assert.equal(customerCompleted.status, "COMPLETED");
  assert.equal(customerCompleted.confirmationReference, "ABA-REF-20261218-01");

  // Cash refund requires cash drawer ID and succeeds for authorized branch cashier
  pool.state.orders.push({
    id: 1003,
    user_id: 10,
    total_price: 15.0,
    payment_method: "Cash",
    payment_status: "PAID",
    order_channel: "counter",
    pickup_location: "Murakami Central",
    status: "Completed",
    currency: "USD",
    paid_at: new Date(),
  });
  const cancelledCash = await cancelOrderWithTracking({
    pool,
    orderId: 1003,
    actor: cashierCentral,
    reason: "Wrong item served",
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  const missingDrawer = await completeRefundCase({
    pool,
    refundCaseId: cancelledCash.refundCase.id,
    actor: cashierCentral,
    refundMethod: REFUND_METHODS.CASH,
    confirmationReference: "VOUCHER-77",
    cashDrawerId: "",
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  assert.equal(missingDrawer.ok, false);
  assert.equal(missingDrawer.code, "CASH_DRAWER_REQUIRED");

  const cashRefunded = await completeRefundCase({
    pool,
    refundCaseId: cancelledCash.refundCase.id,
    actor: cashierCentral,
    refundMethod: REFUND_METHODS.CASH,
    confirmationReference: "VOUCHER-77",
    cashDrawerId: "DRAWER-CENTRAL-01",
    env: TEST_ENV,
    fetchImpl: mockFetch,
  });
  assert.equal(cashRefunded.ok, true);
  assert.equal(cashRefunded.refundCase.cashDrawerId, "DRAWER-CENTRAL-01");

  // Report summary preserves traceable completed refunds
  const report = await fetchRefundReportSummary(pool, { branchScopeName: "Murakami Central" });
  assert.equal(report.refundCount, 2);
  assert.equal(report.totalRefunded, "44.00");
});

test("SUSHI-OPS-002 Case 3: Late ABA approval after cancellation records payment, keeps order Cancelled & out of kitchen, creates/reuses refund case, and notifies customer", async () => {
  const pool = createRefundMockPool();
  const telegramSent = [];
  const mockFetch = async (_url, opts) => {
    telegramSent.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  pool.state.orders.push({
    id: 1004,
    user_id: 10,
    total_price: 18.5,
    payment_method: "ABA_KHQR",
    payment_status: "PENDING",
    order_channel: "online",
    pickup_location: "Murakami Central",
    status: "Cancelled",
    cancellation_reason: "Customer cancelled while ABA was processing",
    cancelled_by: "51",
    cancelled_by_role: "store_manager",
    cancelled_by_email: "mgr.central@opulent.com",
    released_to_kitchen_at: null,
    currency: "USD",
  });
  pool.state.paymentTransactions.push({
    id: 4,
    order_id: 1004,
    tran_id: "SS1004LATE",
    amount: 18.5,
    currency: "USD",
    status: "PENDING",
  });

  const verified = await verifyOnlineOrderPayment({
    pool,
    orderId: 1004,
    env: TEST_ENV,
    fetchImpl: mockFetch,
    abaClient: {
      checkAbaTransaction: async ({ tranId }) => ({
        ok: true,
        status: { code: "00", tran_id: tranId },
        data: {
          tran_id: tranId,
          payment_status: "APPROVED",
          payment_status_code: 0,
          original_amount: 18.5,
          original_currency: "USD",
          total_amount: 18.5,
          payment_currency: "USD",
          apv: "APV_LATE_1004",
        },
      }),
    },
  });

  assert.equal(verified.statusCode, 200);
  assert.equal(verified.payload.paid, true);
  assert.equal(verified.payload.orderStatus, "Cancelled");
  assert.equal(verified.payload.releasedToKitchenAt, null, "Must stay out of kitchen");
  assert.equal(verified.payload.needsReconciliation, true);
  assert.equal(verified.payload.refundStatus, "REFUND_REQUIRED");
  assert.equal(pool.state.refundCases.length, 1);
  assert.equal(pool.state.refundCases[0].original_tran_id, "SS1004LATE");
  assert.equal(telegramSent.length, 1);
  assert.match(telegramSent[0].text, /Refund Pending/i);
});

test("SUSHI-OPS-002 Cross-branch permissions, customer page rendering, and migration verification", async () => {
  const pool = createRefundMockPool();
  const mgrCentral = pool.state.users.find((u) => u.id === 51);
  const mgrRiverside = pool.state.users.find((u) => u.id === 52);

  pool.state.orders.push({
    id: 1005,
    user_id: 10,
    total_price: 20.0,
    payment_method: "ABA_KHQR",
    payment_status: "PAID",
    order_channel: "online",
    pickup_location: "Murakami Central",
    status: "Awaiting Confirmation",
    currency: "USD",
    paid_at: new Date(),
  });

  // Riverside manager cannot cancel Central's order
  const crossCancel = await cancelOrderWithTracking({
    pool,
    orderId: 1005,
    actor: mgrRiverside,
    reason: "Unauthorized cross-branch attempt",
    env: TEST_ENV,
  });
  assert.equal(crossCancel.ok, false);
  assert.equal(crossCancel.statusCode, 403);
  assert.equal(crossCancel.code, "WRONG_BRANCH");

  // Central manager cancels Central's order -> creates Central refund case
  const cancelled = await cancelOrderWithTracking({
    pool,
    orderId: 1005,
    actor: mgrCentral,
    reason: "Branch closure",
    env: TEST_ENV,
  });
  assert.equal(cancelled.ok, true);

  // Riverside manager sees 0 cases in refund queue, Central manager sees 1
  const riversideQueue = await fetchBranchRefundQueue(pool, {}, mgrRiverside);
  assert.equal(riversideQueue.refundCases.length, 0);
  const centralQueue = await fetchBranchRefundQueue(pool, {}, mgrCentral);
  assert.equal(centralQueue.refundCases.length, 1);

  // Riverside manager blocked from approving or completing Central's refund case
  const crossApprove = await approveRefundCase({
    pool,
    refundCaseId: cancelled.refundCase.id,
    actor: mgrRiverside,
  });
  assert.equal(crossApprove.ok, false);
  assert.equal(crossApprove.statusCode, 403);
  assert.equal(crossApprove.code, "WRONG_BRANCH");

  const crossComplete = await completeRefundCase({
    pool,
    refundCaseId: cancelled.refundCase.id,
    actor: mgrRiverside,
    refundMethod: REFUND_METHODS.ABA_KHQR_EXTERNAL,
    confirmationReference: "ABA-X",
    evidenceNote: "Cross branch",
  });
  assert.equal(crossComplete.ok, false);
  assert.equal(crossComplete.statusCode, 403);
  assert.equal(crossComplete.code, "WRONG_BRANCH");

  // Render customer payment.ejs showing Refund pending and Refund completed
  const paymentTpl = fs.readFileSync(path.join(REPO_ROOT, "views/website/payment.ejs"), "utf8");
  const pendingHtml = ejs.render(paymentTpl, {
    orderId: 1005,
    amount: "20.00",
    order: { id: 1005, status: "Cancelled", payment_status: "PAID", released_to_kitchen_at: null },
    payment: { tranId: "SS1005" },
    isOnline: true,
    awaitingConfirmation: false,
    needsReconciliation: true,
    refundStatus: { status: "PENDING", amountOwed: "20.00", currency: "USD" },
  });
  assert.match(pendingHtml, /Refund pending:/);

  const completedHtml = ejs.render(paymentTpl, {
    orderId: 1005,
    amount: "20.00",
    order: { id: 1005, status: "Refunded", payment_status: "PAID", released_to_kitchen_at: null },
    payment: { tranId: "SS1005" },
    isOnline: true,
    awaitingConfirmation: false,
    needsReconciliation: false,
    refundStatus: {
      status: "COMPLETED",
      refundedAmount: "20.00",
      currency: "USD",
      refundMethod: "ABA_KHQR_EXTERNAL",
      confirmationReference: "ABA-REF-1005",
    },
  });
  assert.match(completedHtml, /Refund completed:/);
  assert.match(completedHtml, /ABA-REF-1005/);

  // Render branch refunds.ejs
  const refundsTpl = fs.readFileSync(path.join(REPO_ROOT, "views/admin/orders/refunds.ejs"), "utf8");
  const refundsHtml = ejs.render(refundsTpl, {
    refundCases: centralQueue.refundCases,
    locations: pool.state.locations,
    branchScopeName: "Murakami Central",
    summary: centralQueue.summary,
    policy: REFUND_POLICY,
    query: {},
  });
  assert.match(refundsHtml, /Branch Refund Queue/);
  assert.match(refundsHtml, /#1005/);
  assert.match(refundsHtml, /Branch closure/);
  assert.match(refundsHtml, /Refund required/);

  // Verify migration SQL
  const migrationSql = fs.readFileSync(
    path.join(REPO_ROOT, "database/migrations/006_cancellation_and_refund_tracking.sql"),
    "utf8"
  );
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS refund_cases/i);
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS refund_payouts/i);
  assert.match(migrationSql, /cancellation_reason/i);
});
