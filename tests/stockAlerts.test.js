import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import ejs from "ejs";
import {
  annotateMasterStocks,
  buildLowStockDashboard,
  classifyStockLevel,
  createMasterStockItem,
  getLowStockDashboardData,
  parseDecimalQuantity,
  resolvePermittedBranches,
  updateMasterStockItem,
} from "../services/stockAlerts.js";

const REPO_ROOT = process.cwd();

test("parseDecimalQuantity supports decimal quantities like 9.5 and rejects invalid/negative values", () => {
  assert.deepEqual(parseDecimalQuantity("9.5"), { ok: true, value: 9.5 });
  assert.deepEqual(parseDecimalQuantity(10), { ok: true, value: 10 });
  assert.deepEqual(parseDecimalQuantity("0"), { ok: true, value: 0 });
  assert.deepEqual(parseDecimalQuantity("", { allowNull: true }), { ok: true, value: null });
  assert.deepEqual(parseDecimalQuantity(null, { allowNull: true }), { ok: true, value: null });

  assert.equal(parseDecimalQuantity("", { allowNull: false }).ok, false);
  assert.equal(parseDecimalQuantity("-1", { allowNull: true }).ok, false);
  assert.equal(parseDecimalQuantity("abc", { allowNull: true }).ok, false);
});

test("classifyStockLevel distinguishes unknown, out of stock (even without threshold), low stock, and ok", () => {
  // Missing stock count -> unknown, never zero
  assert.deepEqual(classifyStockLevel({ balance: null, threshold: 10 }), {
    status: "unknown",
    label: "Unknown",
    isAlert: false,
    severityRank: 3,
  });
  assert.deepEqual(classifyStockLevel({ balance: undefined, threshold: null }), {
    status: "unknown",
    label: "Unknown",
    isAlert: false,
    severityRank: 3,
  });

  // Recorded zero -> Out of stock even when threshold is not configured
  assert.deepEqual(classifyStockLevel({ balance: 0, threshold: null }), {
    status: "out_of_stock",
    label: "Out of stock",
    isAlert: true,
    severityRank: 0,
  });

  // Positive balance at or below threshold -> Low stock (including exact 10 L and decimal 9.5 L)
  assert.deepEqual(classifyStockLevel({ balance: 10, threshold: 10 }), {
    status: "low_stock",
    label: "Low stock",
    isAlert: true,
    severityRank: 1,
  });
  assert.deepEqual(classifyStockLevel({ balance: 9.5, threshold: 10 }), {
    status: "low_stock",
    label: "Low stock",
    isAlert: true,
    severityRank: 1,
  });

  // Positive balance above threshold -> cleared (ok)
  assert.deepEqual(classifyStockLevel({ balance: 10.5, threshold: 10 }), {
    status: "ok",
    label: "In stock",
    isAlert: false,
    severityRank: 2,
  });
});

test("resolvePermittedBranches scopes store_manager to assigned branch and allows admin/manager filtering", () => {
  const locations = [
    { id: 1, name: "Murakami Central" },
    { id: 2, name: "Murakami Riverside" },
  ];

  assert.deepEqual(
    resolvePermittedBranches({
      user: { role: "store_manager", assigned_location_id: 2 },
      locations,
      requestedLocation: "All",
    }),
    ["Murakami Riverside"]
  );

  assert.deepEqual(
    resolvePermittedBranches({
      user: { role: "store_manager", assigned_location_id: 2 },
      locations,
      requestedLocation: "Murakami Central",
    }),
    ["Murakami Riverside"]
  );

  assert.deepEqual(
    resolvePermittedBranches({
      user: { role: "admin" },
      locations,
      requestedLocation: "All",
    }),
    ["Murakami Central", "Murakami Riverside"]
  );

  assert.deepEqual(
    resolvePermittedBranches({
      user: { role: "manager" },
      locations,
      requestedLocation: "Murakami Central",
    }),
    ["Murakami Central"]
  );

  assert.deepEqual(
    resolvePermittedBranches({
      user: { role: "staff", assigned_location_id: 1 },
      locations,
      requestedLocation: "All",
    }),
    []
  );
});

test("buildLowStockDashboard shows one row per item per branch, groups by category, and refreshes from latest recorded balance", () => {
  const masterItems = [
    { id: 36, name: "Olive Oil", category: "Cook", unit: "liter", low_stock_threshold: 10 },
    { id: 38, name: "Milk", category: "Drink", unit: "pcs", low_stock_threshold: null },
    { id: 33, name: "Salt", category: "Cook", unit: "kg", low_stock_threshold: 5 },
    { id: 41, name: "Beef", category: "Supplies", unit: "kg", low_stock_threshold: 8 },
  ];

  // Earlier log had Olive Oil at 9.5 L, latest log has Olive Oil at 10 L (still Low stock)
  // Salt has NO recorded Daily Stock count -> treated as unknown, must NOT appear
  // Milk has recorded 0 with NO threshold -> must still appear as Out of stock
  // Beef was 6 kg earlier, then replenished and recorded at 12.5 kg -> must clear
  const latestBalances = [
    {
      log_id: 10,
      location_name: "Murakami Central",
      item_name: "Olive Oil",
      category: "Cook",
      quantity: 9.5,
      unit: "liter",
      report_date: "2026-12-17",
      created_at: "2026-12-17T08:00:00Z",
    },
    {
      log_id: 11,
      location_name: "Murakami Central",
      item_name: "Olive Oil",
      category: "Cook",
      quantity: 10,
      unit: "liter",
      report_date: "2026-12-18",
      created_at: "2026-12-18T08:00:00Z",
    },
    {
      log_id: 11,
      location_name: "Murakami Central",
      item_name: "Milk",
      category: "Drink",
      quantity: 0,
      unit: "pcs",
      report_date: "2026-12-18",
      created_at: "2026-12-18T08:00:00Z",
    },
    {
      log_id: 10,
      location_name: "Murakami Central",
      item_name: "Beef",
      category: "Supplies",
      quantity: 6,
      unit: "kg",
      report_date: "2026-12-17",
      created_at: "2026-12-17T08:00:00Z",
    },
    {
      log_id: 11,
      location_name: "Murakami Central",
      item_name: "Beef",
      category: "Supplies",
      quantity: 12.5,
      unit: "kg",
      report_date: "2026-12-18",
      created_at: "2026-12-18T08:00:00Z",
    },
    // Different branch out of scope for Murakami Central
    {
      log_id: 12,
      location_name: "Murakami Riverside",
      item_name: "Olive Oil",
      category: "Cook",
      quantity: 4.5,
      unit: "liter",
      report_date: "2026-12-18",
      created_at: "2026-12-18T09:00:00Z",
    },
  ];

  const dashboard = buildLowStockDashboard({
    masterItems,
    latestBalances,
    permittedBranches: ["Murakami Central"],
  });

  assert.equal(dashboard.summary.totalAlerts, 2);
  assert.equal(dashboard.summary.outOfStockCount, 1);
  assert.equal(dashboard.summary.lowStockCount, 1);
  assert.equal(dashboard.summary.missingThresholdCount, 1);

  assert.deepEqual(
    dashboard.groups.map((g) => g.category),
    ["Cook", "Drink"]
  );

  const cookItem = dashboard.groups[0].items[0];
  assert.equal(cookItem.itemName, "Olive Oil");
  assert.equal(cookItem.branchName, "Murakami Central");
  assert.equal(cookItem.balance, 10);
  assert.equal(cookItem.balanceDisplay, "10 L");
  assert.equal(cookItem.thresholdDisplay, "10 L");
  assert.equal(cookItem.status, "low_stock");
  assert.equal(cookItem.statusLabel, "Low stock");

  const drinkItem = dashboard.groups[1].items[0];
  assert.equal(drinkItem.itemName, "Milk");
  assert.equal(drinkItem.branchName, "Murakami Central");
  assert.equal(drinkItem.balance, 0);
  assert.equal(drinkItem.balanceDisplay, "0 pcs");
  assert.equal(drinkItem.thresholdDisplay, "Not set");
  assert.equal(drinkItem.status, "out_of_stock");
  assert.equal(drinkItem.statusLabel, "Out of stock");

  // Salt (missing count) and Beef (12.5 > 8) and Riverside (out of scope) must NOT appear
  assert.equal(dashboard.alerts.some((a) => a.itemName === "Salt"), false);
  assert.equal(dashboard.alerts.some((a) => a.itemName === "Beef"), false);
  assert.equal(dashboard.alerts.some((a) => a.branchName === "Murakami Riverside"), false);
});

test("pending restock requests do not clear alerts; only recorded Daily Stock balance above threshold clears it", async () => {
  const state = {
    stocks: [
      { id: 36, name: "Olive Oil", category: "Cook", unit: "liter", low_stock_threshold: 10 },
    ],
    dailyBalances: [
      {
        log_id: 1,
        location_name: "Murakami Central",
        item_name: "Olive Oil",
        category: "Cook",
        quantity: 9.5,
        unit: "liter",
        report_date: "2026-12-18",
        created_at: "2026-12-18T08:00:00Z",
      },
    ],
    pendingStockRequests: [
      { id: 99, location_name: "Murakami Central", status: "Pending", item_name: "Olive Oil", quantity: 20 },
    ],
  };

  const mockPool = {
    async query(sql, params) {
      if (sql.includes("FROM stocks")) {
        return { rows: state.stocks };
      }
      if (sql.includes("FROM daily_inventory_items")) {
        const branches = params[0];
        return {
          rows: state.dailyBalances.filter((r) => branches.includes(r.location_name)),
        };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };

  const locations = [{ id: 1, name: "Murakami Central" }];
  const user = { role: "admin" };

  // With 9.5 L on hand and a Pending restock request of 20 L, alert MUST remain active
  const beforeReceive = await getLowStockDashboardData({ pool: mockPool, user, locations });
  assert.equal(beforeReceive.summary.totalAlerts, 1);
  assert.equal(beforeReceive.alerts[0].balanceDisplay, "9.5 L");
  assert.equal(beforeReceive.alerts[0].status, "low_stock");

  // Once received stock is recorded in Daily Stock at 15.5 L (> 10 L), alert clears
  state.dailyBalances.push({
    log_id: 2,
    location_name: "Murakami Central",
    item_name: "Olive Oil",
    category: "Cook",
    quantity: 15.5,
    unit: "liter",
    report_date: "2026-12-18",
    created_at: "2026-12-18T11:00:00Z",
  });

  const afterReceive = await getLowStockDashboardData({ pool: mockPool, user, locations });
  assert.equal(afterReceive.summary.totalAlerts, 0);
});

test("createMasterStockItem and updateMasterStockItem validate decimal thresholds and flag missing thresholds", async () => {
  const rows = [
    { id: 36, name: "Olive Oil", category: "Cook", unit: "liter", image_url: "", low_stock_threshold: 10 },
    { id: 38, name: "Milk", category: "Drink", unit: "pcs", image_url: "", low_stock_threshold: null },
  ];

  const mockPool = {
    async query(sql, params) {
      if (sql.startsWith("INSERT INTO stocks")) {
        const created = {
          id: 51,
          name: params[0],
          category: params[1],
          unit: params[2],
          image_url: params[3],
          quantity: 0,
          low_stock_threshold: params[4],
        };
        rows.push(created);
        return { rows: [created] };
      }
      if (sql.startsWith("UPDATE stocks")) {
        const idx = rows.findIndex((r) => String(r.id) === String(params[5]));
        if (idx === -1) return { rows: [] };
        rows[idx] = {
          ...rows[idx],
          name: params[0],
          category: params[1],
          unit: params[2],
          image_url: params[3],
          low_stock_threshold: params[4],
        };
        return { rows: [rows[idx]] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };

  const invalidRes = await updateMasterStockItem({
    pool: mockPool,
    id: 36,
    name: "Olive Oil",
    category: "Cook",
    unit: "liter",
    lowStockThreshold: -2,
  });
  assert.equal(invalidRes.ok, false);
  assert.equal(invalidRes.statusCode, 400);

  const createdRes = await createMasterStockItem({
    pool: mockPool,
    name: "Soy Sauce",
    category: "Cook",
    unit: "liter",
    lowStockThreshold: "4.5",
  });
  assert.equal(createdRes.ok, true);
  assert.equal(createdRes.stock.low_stock_threshold, 4.5);

  const annotated = annotateMasterStocks(rows);
  assert.equal(annotated.missingThresholdCount, 1);
  assert.equal(annotated.stocks.find((s) => s.name === "Olive Oil").thresholdDisplay, "10 L");
  assert.equal(annotated.stocks.find((s) => s.name === "Milk").hasThreshold, false);
});

test("dashboard.ejs and stock_menu.ejs render Low Stock alerts and missing threshold flags cleanly", async () => {
  const dashboardTpl = fs.readFileSync(
    path.join(REPO_ROOT, "views/admin/dashboard.ejs"),
    "utf8"
  );
  const lowStock = buildLowStockDashboard({
    masterItems: [
      { id: 36, name: "Olive Oil", category: "Cook", unit: "liter", low_stock_threshold: 10 },
      { id: 38, name: "Milk", category: "Drink", unit: "pcs", low_stock_threshold: null },
      { id: 33, name: "Salt", category: "Cook", unit: "kg", low_stock_threshold: 5 },
    ],
    latestBalances: [
      {
        log_id: 11,
        location_name: "Murakami Central",
        item_name: "Olive Oil",
        category: "Cook",
        quantity: 10,
        unit: "liter",
        report_date: "2026-12-18",
        created_at: "2026-12-18T08:00:00Z",
      },
      {
        log_id: 11,
        location_name: "Murakami Central",
        item_name: "Milk",
        category: "Drink",
        quantity: 0,
        unit: "pcs",
        report_date: "2026-12-18",
        created_at: "2026-12-18T08:00:00Z",
      },
    ],
    permittedBranches: ["Murakami Central"],
  });

  const dashboardHtml = ejs.render(dashboardTpl, {
    user: { email: "admin@opulent.com", role: "admin" },
    currentFilter: "Murakami Central",
    locations: [{ id: 1, name: "Murakami Central" }],
    totalRevenue: "1240.00",
    ordersCount: 42,
    userCount: 18,
    productsCount: 24,
    chartData: [{ day: "Dec 18", daily_sales: 320 }],
    statusData: [{ status: "Completed", count: 30 }],
    lowStock,
  });

  assert.match(dashboardHtml, /id="low-stock-section"/);
  assert.match(dashboardHtml, /Olive Oil/);
  assert.match(dashboardHtml, /10 L/);
  assert.match(dashboardHtml, /Low stock/);
  assert.match(dashboardHtml, /Milk/);
  assert.match(dashboardHtml, /0 pcs/);
  assert.match(dashboardHtml, /Out of stock/);
  assert.match(dashboardHtml, /data-low-stock-category="Cook"/);
  assert.match(dashboardHtml, /data-low-stock-category="Drink"/);
  assert.doesNotMatch(dashboardHtml, /Salt/);

  const stockMenuTpl = fs.readFileSync(
    path.join(REPO_ROOT, "views/admin/stock/stock_menu.ejs"),
    "utf8"
  );
  const annotated = annotateMasterStocks([
    { id: 36, name: "Olive Oil", category: "Cook", unit: "liter", image_url: "", low_stock_threshold: 10 },
    { id: 38, name: "Milk", category: "Drink", unit: "pcs", image_url: "", low_stock_threshold: null },
  ]);
  const stockMenuHtml = ejs.render(stockMenuTpl, {
    stocks: annotated.stocks,
    missingThresholdCount: annotated.missingThresholdCount,
  });

  assert.match(stockMenuHtml, /Low at: 10 L/);
  assert.match(stockMenuHtml, /Threshold not set/);
  assert.match(stockMenuHtml, /missing a low-stock threshold/);
});

test("005_stock_low_threshold.sql configures low_stock_threshold, decimal quantities, and Olive Oil at 10 L", () => {
  const sql = fs.readFileSync(
    path.join(REPO_ROOT, "database/migrations/005_stock_low_threshold.sql"),
    "utf8"
  );
  assert.match(sql, /ADD COLUMN IF NOT EXISTS low_stock_threshold NUMERIC\(12, 3\)/i);
  assert.match(sql, /ALTER TABLE daily_inventory_items[\s\S]*TYPE NUMERIC\(12, 3\)/i);
  assert.match(sql, /SET low_stock_threshold = 10/i);
});
