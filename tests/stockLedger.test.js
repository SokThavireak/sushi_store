import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  LEDGER_ENTRY_TYPES,
  computeReconciledBalanceFromLedgerEntries,
  convertUnitQuantity,
  deductRecipeIngredientsOnKitchenRelease,
  getBranchReconciledStockBalances,
  recordMeasuredUsage,
  recordPhysicalStockCount,
  recordStockReceipt,
  recordWasteOrAdjustment,
  saveMenuItemRecipe,
} from "../services/stockLedger.js";
import { getLowStockDashboardData } from "../services/stockAlerts.js";

const REPO_ROOT = process.cwd();

function createLedgerMockPool() {
  const state = {
    locations: [
      { id: 1, name: "Murakami Central" },
      { id: 2, name: "Murakami Riverside" },
    ],
    products: [
      { id: 1, name: "Salmon Nigiri (2 pcs)", category: "Nigiri", price: 5.5 },
    ],
    stocks: [
      { id: 36, name: "Olive Oil", category: "Cook", unit: "liter", low_stock_threshold: 10 },
      { id: 41, name: "Atlantic Salmon", category: "Supplies", unit: "kg", low_stock_threshold: 5 },
    ],
    menuRecipes: [],
    menuRecipeItems: [],
    ledgerEntries: [],
    stockRequests: [],
    nextLedgerId: 1,
    clockMs: Date.parse("2026-12-18T08:00:00Z"),
  };

  function tick() {
    state.clockMs += 60000;
    return new Date(state.clockMs);
  }

  async function query(rawSql, params = []) {
    const sql = rawSql.replace(/\s+/g, " ").trim();

    if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
    if (sql.startsWith("INSERT INTO audit_logs")) return { rows: [] };
    if (sql.startsWith("SELECT * FROM locations")) return { rows: [...state.locations] };
    if (sql.startsWith("SELECT name FROM locations WHERE id = $1")) {
      const loc = state.locations.find((l) => String(l.id) === String(params[0]));
      return { rows: loc ? [{ name: loc.name }] : [] };
    }
    if (sql.startsWith("SELECT id, name FROM products WHERE id = $1")) {
      const p = state.products.find((x) => Number(x.id) === Number(params[0]));
      return { rows: p ? [p] : [] };
    }
    if (sql.startsWith("SELECT id, name, unit FROM stocks WHERE id = $1")) {
      const s = state.stocks.find((x) => Number(x.id) === Number(params[0]));
      return { rows: s ? [s] : [] };
    }
    if (sql.startsWith("SELECT id, name, category, unit, low_stock_threshold FROM stocks")) {
      return { rows: [...state.stocks] };
    }
    if (sql.startsWith("SELECT * FROM menu_recipes WHERE product_id = $1")) {
      const r = state.menuRecipes.find((x) => Number(x.product_id) === Number(params[0]));
      return { rows: r ? [r] : [] };
    }
    if (sql.startsWith("INSERT INTO menu_recipes")) {
      const row = { product_id: Number(params[0]), current_version: 1, updated_by: params[1], updated_by_email: params[2] };
      state.menuRecipes.push(row);
      return { rows: [row] };
    }
    if (sql.startsWith("UPDATE menu_recipes SET current_version = $2")) {
      const r = state.menuRecipes.find((x) => Number(x.product_id) === Number(params[0]));
      if (r) r.current_version = Number(params[1]);
      return { rows: r ? [r] : [] };
    }
    if (sql.startsWith("UPDATE menu_recipe_items SET is_active = FALSE")) {
      for (const item of state.menuRecipeItems) {
        if (Number(item.product_id) === Number(params[0])) item.is_active = false;
      }
      return { rows: [] };
    }
    if (sql.startsWith("INSERT INTO menu_recipe_items")) {
      const row = {
        id: state.menuRecipeItems.length + 1,
        product_id: Number(params[0]),
        recipe_version: Number(params[1]),
        stock_id: Number(params[2]),
        quantity_per_portion: Number(params[3]),
        unit: params[4],
        is_active: true,
      };
      state.menuRecipeItems.push(row);
      return { rows: [row] };
    }
    if (sql.includes("FROM menu_recipe_items mri INNER JOIN stocks s ON s.id = mri.stock_id")) {
      const rows = state.menuRecipeItems
        .filter((m) => Number(m.product_id) === Number(params[0]) && m.is_active)
        .map((m) => {
          const s = state.stocks.find((st) => st.id === m.stock_id);
          return {
            ...m,
            recipe_unit: m.unit,
            stock_name: s.name,
            stock_unit: s.unit,
          };
        });
      return { rows };
    }
    if (sql.startsWith("SELECT * FROM stock_ledger_entries WHERE branch_name = $1 AND stock_id = $2")) {
      return {
        rows: state.ledgerEntries.filter(
          (e) => e.branch_name === params[0] && Number(e.stock_id) === Number(params[1])
        ),
      };
    }
    if (sql.includes("FROM stock_ledger_entries sle INNER JOIN stocks s ON s.id = sle.stock_id")) {
      const branches = params[0];
      return {
        rows: state.ledgerEntries
          .filter((e) => branches.includes(e.branch_name))
          .map((e) => {
            const s = state.stocks.find((st) => st.id === e.stock_id);
            return { ...e, item_name: s.name, category: s.category, stock_unit: s.unit };
          }),
      };
    }
    if (sql.startsWith("INSERT INTO stock_ledger_entries")) {
      // Handle idempotency_key conflict for RECIPE_DEDUCTION and RECEIPT
      let entry;
      if (sql.includes("'RECIPE_DEDUCTION'")) {
        const idemKey = params[10];
        if (idemKey && state.ledgerEntries.some((e) => e.idempotency_key === idemKey)) {
          return { rows: [] };
        }
        entry = {
          id: state.nextLedgerId++,
          branch_name: params[0],
          stock_id: Number(params[1]),
          entry_type: "RECIPE_DEDUCTION",
          quantity_delta: Number(params[2]),
          counted_balance: null,
          unit: params[3],
          order_id: params[4],
          recipe_version: params[5],
          recipe_snapshot_json: params[6],
          operator_id: params[7],
          operator_role: params[8],
          operator_email: params[9],
          note: params[10],
          idempotency_key: params[11],
          recorded_at: tick(),
        };
        if (entry.idempotency_key && state.ledgerEntries.some((e) => e.idempotency_key === entry.idempotency_key)) {
          return { rows: [] };
        }
      } else if (sql.includes("'PHYSICAL_COUNT'")) {
        entry = {
          id: state.nextLedgerId++,
          branch_name: params[0],
          stock_id: Number(params[1]),
          entry_type: "PHYSICAL_COUNT",
          quantity_delta: Number(params[2]),
          counted_balance: Number(params[3]),
          unit: params[4],
          operator_id: params[5],
          operator_role: params[6],
          operator_email: params[7],
          note: params[8],
          recorded_at: tick(),
        };
      } else if (sql.includes("'MEASURED_USAGE'")) {
        entry = {
          id: state.nextLedgerId++,
          branch_name: params[0],
          stock_id: Number(params[1]),
          entry_type: "MEASURED_USAGE",
          quantity_delta: Number(params[2]),
          counted_balance: null,
          unit: params[3],
          operator_id: params[4],
          operator_role: params[5],
          operator_email: params[6],
          note: params[7],
          recorded_at: tick(),
        };
      } else if (sql.includes("'RECEIPT'")) {
        const idemKey = params[9];
        if (idemKey && state.ledgerEntries.some((e) => e.idempotency_key === idemKey)) {
          return { rows: [] };
        }
        entry = {
          id: state.nextLedgerId++,
          branch_name: params[0],
          stock_id: Number(params[1]),
          entry_type: "RECEIPT",
          quantity_delta: Number(params[2]),
          counted_balance: null,
          unit: params[3],
          stock_request_id: params[4],
          operator_id: params[5],
          operator_role: params[6],
          operator_email: params[7],
          note: params[8],
          idempotency_key: idemKey,
          recorded_at: tick(),
        };
      } else {
        // WASTE or ADJUSTMENT
        entry = {
          id: state.nextLedgerId++,
          branch_name: params[0],
          stock_id: Number(params[1]),
          entry_type: params[2],
          quantity_delta: Number(params[3]),
          counted_balance: null,
          unit: params[4],
          order_id: params[5],
          operator_id: params[6],
          operator_role: params[7],
          operator_email: params[8],
          note: params[9],
          recorded_at: tick(),
        };
      }
      state.ledgerEntries.push(entry);
      return { rows: [entry] };
    }
    if (sql.startsWith("UPDATE stock_requests SET status = 'Received'")) {
      const reqRow = state.stockRequests.find((r) => Number(r.id) === Number(params[0]));
      if (reqRow) reqRow.status = "Received";
      return { rows: [] };
    }
    if (sql.includes("FROM daily_inventory_items")) {
      return { rows: [] };
    }

    throw new Error(`Unhandled ledger mock SQL: ${sql}`);
  }

  return {
    state,
    query,
    async connect() {
      return { query, release() {} };
    },
  };
}

test("SUSHI-OPS-004: Compatible unit conversions (g->kg, ml->L) and incompatible unit rejection", () => {
  assert.deepEqual(convertUnitQuantity(250, "g", "kg"), { ok: true, value: 0.25, unit: "kg" });
  assert.deepEqual(convertUnitQuantity(500, "ml", "liter"), { ok: true, value: 0.5, unit: "liter" });
  assert.deepEqual(convertUnitQuantity(9.5, "L", "liter"), { ok: true, value: 9.5, unit: "liter" });
  assert.equal(convertUnitQuantity(100, "g", "liter").ok, false);
});

test("SUSHI-OPS-004: Prepare 2 portions, retry release (exact-once), change recipe (immutable history), reconcile physical count (no double-deduction), and verify two branches", async () => {
  const pool = createLedgerMockPool();
  const manager = { id: 2, role: "manager", email: "boss@opulent.com" };
  const mgrCentral = { id: 50, role: "store_manager", email: "mgr.central@opulent.com", assigned_location_id: 1 };
  const mgrRiverside = { id: 51, role: "store_manager", email: "mgr.riverside@opulent.com", assigned_location_id: 2 };

  // 1. Configure Recipe v1: 200 g Atlantic Salmon (stored in kg) per portion
  const recipeV1 = await saveMenuItemRecipe({
    pool,
    productId: 1,
    ingredients: [{ stockId: 41, quantityPerPortion: 200, unit: "g" }],
    actor: manager,
  });
  assert.equal(recipeV1.ok, true);
  assert.equal(recipeV1.recipe.version, 1);
  assert.equal(recipeV1.recipe.ingredients[0].convertedPerPortion, 0.2);

  // Initial physical counts at two branches
  await recordPhysicalStockCount({ pool, branchName: "Murakami Central", stockId: 41, countedQuantity: 5.3, unit: "kg", actor: mgrCentral });
  await recordPhysicalStockCount({ pool, branchName: "Murakami Riverside", stockId: 41, countedQuantity: 6.0, unit: "kg", actor: mgrRiverside });

  // 2. Prepare 2 portions at Murakami Central -> deducts 0.4 kg (5.3 -> 4.9 kg, now Low stock <= 5 kg)
  const release1 = await deductRecipeIngredientsOnKitchenRelease(pool, {
    orderId: 5001,
    branchName: "Murakami Central",
    orderItems: [{ product_id: 1, name: "Salmon Nigiri (2 pcs)", quantity: 2 }],
    actor: mgrCentral,
  });
  assert.equal(release1.deductedEntries.length, 1);
  assert.equal(release1.deductedEntries[0].quantity_delta, -0.4);
  assert.equal(release1.deductedEntries[0].recipe_version, 1);

  // 3. Retry the release -> idempotency_key prevents double-deduction!
  const releaseRetry = await deductRecipeIngredientsOnKitchenRelease(pool, {
    orderId: 5001,
    branchName: "Murakami Central",
    orderItems: [{ product_id: 1, name: "Salmon Nigiri (2 pcs)", quantity: 2 }],
    actor: mgrCentral,
  });
  assert.equal(releaseRetry.deductedEntries.length, 0);
  assert.equal(releaseRetry.skippedDuplicates, 1);

  // Verify balances at both branches
  const afterReleaseBalances = await getBranchReconciledStockBalances(pool, {
    branchNames: ["Murakami Central", "Murakami Riverside"],
  });
  assert.equal(afterReleaseBalances.find((b) => b.location_name === "Murakami Central" && b.stock_id === 41).quantity, 4.9);
  assert.equal(afterReleaseBalances.find((b) => b.location_name === "Murakami Riverside" && b.stock_id === 41).quantity, 6.0);

  // 4. Change recipe to v2 (350 g per portion) -> historical deduction for Order #5001 MUST remain -0.4 kg (v1)
  const recipeV2 = await saveMenuItemRecipe({
    pool,
    productId: 1,
    ingredients: [{ stockId: 41, quantityPerPortion: 350, unit: "g" }],
    actor: manager,
  });
  assert.equal(recipeV2.ok, true);
  assert.equal(recipeV2.recipe.version, 2);

  const historicalEntry = pool.state.ledgerEntries.find((e) => e.order_id === 5001);
  assert.equal(historicalEntry.recipe_version, 1);
  assert.equal(historicalEntry.quantity_delta, -0.4);
  const snapshot = JSON.parse(historicalEntry.recipe_snapshot_json);
  assert.equal(snapshot[0].quantityPerPortion, 200);
  assert.equal(snapshot[0].recipeUnit, "g");

  // New order at Riverside uses v2 (1 portion = 0.35 kg -> 6.0 - 0.35 = 5.65 kg)
  await deductRecipeIngredientsOnKitchenRelease(pool, {
    orderId: 5002,
    branchName: "Murakami Riverside",
    orderItems: [{ product_id: 1, name: "Salmon Nigiri (2 pcs)", quantity: 1 }],
    actor: mgrRiverside,
  });

  // 5. Physical count reconciliation: Daily Stock count of 4.9 kg at Central does NOT double-deduct 0.4 kg!
  const reconciledCount = await recordPhysicalStockCount({
    pool,
    branchName: "Murakami Central",
    stockId: 41,
    countedQuantity: 4.9,
    unit: "kg",
    actor: mgrCentral,
  });
  assert.equal(reconciledCount.ok, true);
  assert.equal(reconciledCount.variance, 0);
  assert.equal(reconciledCount.balanceAfter, 4.9);

  // 6. Waste after prep reduces balance explicitly (no automatic return on post-prep cancel)
  const wasteRes = await recordWasteOrAdjustment({
    pool,
    branchName: "Murakami Central",
    stockId: 41,
    entryType: LEDGER_ENTRY_TYPES.WASTE,
    quantityDelta: 200,
    unit: "g",
    orderId: 5001,
    actor: mgrCentral,
    reason: "Dropped portion during plating",
  });
  assert.equal(wasteRes.ok, true);
  assert.equal(wasteRes.balanceAfter, 4.7);
});

test("SUSHI-OPS-004: Oil threshold (10 L) across two branches — missing=unknown, 10.1 L healthy, 10 L & 9.5 L low, 0 L out of stock, restock request vs recorded receipt", async () => {
  const pool = createLedgerMockPool();
  const admin = { id: 1, role: "admin", email: "admin@opulent.com" };
  const mgrCentral = { id: 50, role: "store_manager", email: "mgr.central@opulent.com", assigned_location_id: 1 };
  const mgrRiverside = { id: 51, role: "store_manager", email: "mgr.riverside@opulent.com", assigned_location_id: 2 };

  // Missing oil count -> unknown (NOT zero, NOT out of stock)
  assert.deepEqual(computeReconciledBalanceFromLedgerEntries([]).balance, null);
  const initialAlerts = await getLowStockDashboardData({
    pool,
    user: admin,
    locations: pool.state.locations,
  });
  assert.equal(initialAlerts.summary.totalAlerts, 0);

  // Branch A (Central): 10.1 L -> healthy (no alert)
  await recordPhysicalStockCount({ pool, branchName: "Murakami Central", stockId: 36, countedQuantity: 10.1, unit: "L", actor: mgrCentral });
  const healthyAlerts = await getLowStockDashboardData({ pool, user: admin, locations: pool.state.locations });
  assert.equal(healthyAlerts.summary.totalAlerts, 0);

  // Branch A measured usage 100 ml (0.1 L) -> 10.0 L -> Low stock!
  await recordMeasuredUsage({ pool, branchName: "Murakami Central", stockId: 36, quantityUsed: 100, unit: "ml", actor: mgrCentral });
  const atTenAlerts = await getLowStockDashboardData({ pool, user: admin, locations: pool.state.locations });
  assert.equal(atTenAlerts.summary.lowStockCount, 1);
  assert.equal(atTenAlerts.alerts[0].balanceDisplay, "10 L");
  assert.equal(atTenAlerts.alerts[0].status, "low_stock");

  // Branch A physical oil count 9.5 L -> Low stock!
  await recordPhysicalStockCount({ pool, branchName: "Murakami Central", stockId: 36, countedQuantity: 9.5, unit: "L", actor: mgrCentral });
  // Branch B (Riverside) physical oil count 0 L -> Out of stock!
  await recordPhysicalStockCount({ pool, branchName: "Murakami Riverside", stockId: 36, countedQuantity: 0, unit: "L", actor: mgrRiverside });

  // Pending restock request at Branch A does NOT increase balance or clear alert
  pool.state.stockRequests.push({ id: 77, location_name: "Murakami Central", status: "Pending", item_name: "Olive Oil", quantity: 15 });

  const beforeReceiptAlerts = await getLowStockDashboardData({ pool, user: admin, locations: pool.state.locations });
  assert.equal(beforeReceiptAlerts.summary.totalAlerts, 2);
  assert.equal(beforeReceiptAlerts.summary.outOfStockCount, 1);
  assert.equal(beforeReceiptAlerts.summary.lowStockCount, 1);
  assert.equal(beforeReceiptAlerts.alerts.find((a) => a.branchName === "Murakami Central").balanceDisplay, "9.5 L");
  assert.equal(beforeReceiptAlerts.alerts.find((a) => a.branchName === "Murakami Riverside").balanceDisplay, "0 L");
  assert.equal(beforeReceiptAlerts.alerts.find((a) => a.branchName === "Murakami Riverside").status, "out_of_stock");

  // Receive restock (+15 L) at Branch A -> balance becomes 24.5 L -> Central alert clears, Riverside stays Out of stock!
  const receipt = await recordStockReceipt({
    pool,
    branchName: "Murakami Central",
    stockId: 36,
    quantityReceived: 15,
    unit: "L",
    stockRequestId: 77,
    actor: mgrCentral,
    idempotencyKey: "receipt:req:77:stock:36",
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.balanceAfter, 24.5);
  assert.equal(pool.state.stockRequests[0].status, "Received");

  const afterReceiptAlerts = await getLowStockDashboardData({ pool, user: admin, locations: pool.state.locations });
  assert.equal(afterReceiptAlerts.summary.totalAlerts, 1);
  assert.equal(afterReceiptAlerts.alerts[0].branchName, "Murakami Riverside");
  assert.equal(afterReceiptAlerts.alerts[0].status, "out_of_stock");

  // Verify migration SQL exists and defines all three tables
  const migrationSql = fs.readFileSync(
    path.join(REPO_ROOT, "database/migrations/008_recipe_and_stock_ledger.sql"),
    "utf8"
  );
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS menu_recipes/i);
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS menu_recipe_items/i);
  assert.match(migrationSql, /CREATE TABLE IF NOT EXISTS stock_ledger_entries/i);
});
