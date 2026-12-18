import { getBranchReconciledStockBalances } from "./stockLedger.js";

const CATEGORY_ORDER = ["Cook", "Drink", "Supplies", "Packaging"];

export function normalizeKey(value) {
  return String(value || "").trim().toLowerCase();
}

export function parseDecimalQuantity(rawValue, { allowNull = false } = {}) {
  if (rawValue === null || rawValue === undefined || String(rawValue).trim() === "") {
    if (allowNull) {
      return { ok: true, value: null };
    }
    return { ok: false, error: "Quantity is required." };
  }

  const parsed = Number(String(rawValue).trim());
  if (!Number.isFinite(parsed)) {
    return { ok: false, error: "Quantity must be a valid number." };
  }
  if (parsed < 0) {
    return { ok: false, error: "Quantity cannot be negative." };
  }

  const rounded = Math.round(parsed * 1000) / 1000;
  return { ok: true, value: rounded };
}

export function formatQuantity(value) {
  if (value === null || value === undefined || value === "") return "";
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value);
  const rounded = Math.round(num * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

export function formatUnit(unit) {
  const raw = String(unit || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (lower === "liter" || lower === "litre" || lower === "liters" || lower === "litres" || lower === "l") {
    return "L";
  }
  return raw;
}

export function classifyStockLevel({ balance, threshold }) {
  // Missing stock count is treated as unknown, NEVER as zero.
  if (balance === null || balance === undefined || String(balance).trim() === "") {
    return {
      status: "unknown",
      label: "Unknown",
      isAlert: false,
      severityRank: 3,
    };
  }

  const numBalance = Number(balance);
  if (!Number.isFinite(numBalance) || numBalance < 0) {
    return {
      status: "unknown",
      label: "Unknown",
      isAlert: false,
      severityRank: 3,
    };
  }

  const hasThreshold =
    threshold !== null &&
    threshold !== undefined &&
    String(threshold).trim() !== "" &&
    Number.isFinite(Number(threshold)) &&
    Number(threshold) >= 0;

  const numThreshold = hasThreshold ? Number(threshold) : null;

  // Recorded zero must always appear as Out of stock, even without a configured threshold.
  if (numBalance === 0) {
    return {
      status: "out_of_stock",
      label: "Out of stock",
      isAlert: true,
      severityRank: 0,
    };
  }

  // Positive balance at or below configured threshold is Low stock.
  if (numThreshold !== null && numBalance <= numThreshold) {
    return {
      status: "low_stock",
      label: "Low stock",
      isAlert: true,
      severityRank: 1,
    };
  }

  return {
    status: "ok",
    label: "In stock",
    isAlert: false,
    severityRank: 2,
  };
}

export function resolvePermittedBranches({ user, locations = [], requestedLocation = null }) {
  if (!user || !user.role) return [];
  const role = String(user.role).toLowerCase();

  if (role === "store_manager") {
    if (!user.assigned_location_id) return [];
    const assigned = locations.find(
      (loc) => String(loc.id) === String(user.assigned_location_id)
    );
    return assigned ? [assigned.name] : [];
  }

  if (role === "admin" || role === "manager") {
    const allNames = locations.map((loc) => loc.name).filter(Boolean);
    if (requestedLocation && requestedLocation !== "All") {
      const targetKey = normalizeKey(requestedLocation);
      const matched = allNames.find((name) => normalizeKey(name) === targetKey);
      return matched ? [matched] : [requestedLocation];
    }
    return allNames;
  }

  return [];
}

function compareBalanceRecency(a, b) {
  const dateA = a.report_date ? new Date(a.report_date).getTime() : 0;
  const dateB = b.report_date ? new Date(b.report_date).getTime() : 0;
  if (dateA !== dateB) return dateB - dateA;

  const createdA = a.created_at ? new Date(a.created_at).getTime() : 0;
  const createdB = b.created_at ? new Date(b.created_at).getTime() : 0;
  if (createdA !== createdB) return createdB - createdA;

  return Number(b.log_id || b.id || 0) - Number(a.log_id || a.id || 0);
}

export function annotateMasterStocks(masterItems = []) {
  let missingThresholdCount = 0;
  const annotated = masterItems.map((item) => {
    const parsed = parseDecimalQuantity(item.low_stock_threshold, { allowNull: true });
    const hasThreshold = parsed.ok && parsed.value !== null;
    if (!hasThreshold) missingThresholdCount += 1;

    const unitDisplay = formatUnit(item.unit);
    return {
      ...item,
      low_stock_threshold: hasThreshold ? parsed.value : null,
      hasThreshold,
      unitDisplay,
      thresholdDisplay: hasThreshold
        ? `${formatQuantity(parsed.value)}${unitDisplay ? ` ${unitDisplay}` : ""}`
        : "Not set",
    };
  });

  return {
    stocks: annotated,
    missingThresholdCount,
  };
}

export function buildLowStockDashboard({
  masterItems = [],
  latestBalances = [],
  permittedBranches = [],
}) {
  const permittedSet = new Set(permittedBranches.map(normalizeKey));
  const masterByName = new Map();

  let missingThresholdCount = 0;
  for (const item of masterItems) {
    const key = normalizeKey(item.name);
    if (!key) continue;
    const parsedThreshold = parseDecimalQuantity(item.low_stock_threshold, { allowNull: true });
    const threshold = parsedThreshold.ok ? parsedThreshold.value : null;
    if (threshold === null) missingThresholdCount += 1;
    masterByName.set(key, {
      ...item,
      low_stock_threshold: threshold,
    });
  }

  // Deduplicate to one authoritative latest on-hand balance per (branch, item).
  // Daily Stock stores point-in-time on-hand balances, not movements.
  // Pending stock_requests are intentionally excluded and never clear alerts.
  const latestByBranchAndItem = new Map();
  const sortedBalances = [...latestBalances].sort(compareBalanceRecency);

  for (const row of sortedBalances) {
    const branchKey = normalizeKey(row.location_name);
    const itemKey = normalizeKey(row.item_name);
    if (!branchKey || !itemKey) continue;
    if (permittedSet.size > 0 && !permittedSet.has(branchKey)) continue;
    if (permittedSet.size === 0) continue;

    const compositeKey = `${branchKey}::${itemKey}`;
    if (!latestByBranchAndItem.has(compositeKey)) {
      latestByBranchAndItem.set(compositeKey, row);
    }
  }

  const alerts = [];
  for (const row of latestByBranchAndItem.values()) {
    const itemKey = normalizeKey(row.item_name);
    const master = masterByName.get(itemKey);

    const threshold = master ? master.low_stock_threshold : null;
    const classification = classifyStockLevel({
      balance: row.quantity,
      threshold,
    });

    if (!classification.isAlert) continue;

    const unit = (master && master.unit) || row.unit || "";
    const unitDisplay = formatUnit(unit);
    const category = (master && master.category) || row.category || "Uncategorized";
    const itemName = (master && master.name) || row.item_name;
    const balanceNum = Number(row.quantity);

    alerts.push({
      stockId: master ? master.id : null,
      itemName,
      category,
      branchName: row.location_name,
      balance: Math.round(balanceNum * 1000) / 1000,
      balanceDisplay: `${formatQuantity(balanceNum)}${unitDisplay ? ` ${unitDisplay}` : ""}`,
      threshold,
      thresholdDisplay:
        threshold !== null
          ? `${formatQuantity(threshold)}${unitDisplay ? ` ${unitDisplay}` : ""}`
          : "Not set",
      unit,
      unitDisplay,
      status: classification.status,
      statusLabel: classification.label,
      severityRank: classification.severityRank,
      reportDate: row.report_date || null,
      recordedAt: row.created_at || null,
    });
  }

  alerts.sort((a, b) => {
    if (a.severityRank !== b.severityRank) return a.severityRank - b.severityRank;
    const itemCmp = a.itemName.localeCompare(b.itemName);
    if (itemCmp !== 0) return itemCmp;
    return a.branchName.localeCompare(b.branchName);
  });

  const groupMap = new Map();
  for (const alert of alerts) {
    if (!groupMap.has(alert.category)) {
      groupMap.set(alert.category, {
        category: alert.category,
        outOfStockCount: 0,
        lowStockCount: 0,
        items: [],
      });
    }
    const group = groupMap.get(alert.category);
    if (alert.status === "out_of_stock") group.outOfStockCount += 1;
    if (alert.status === "low_stock") group.lowStockCount += 1;
    group.items.push(alert);
  }

  const groups = Array.from(groupMap.values()).sort((a, b) => {
    const idxA = CATEGORY_ORDER.indexOf(a.category);
    const idxB = CATEGORY_ORDER.indexOf(b.category);
    if (idxA !== -1 && idxB !== -1) return idxA - idxB;
    if (idxA !== -1) return -1;
    if (idxB !== -1) return 1;
    return a.category.localeCompare(b.category);
  });

  const outOfStockCount = alerts.filter((a) => a.status === "out_of_stock").length;
  const lowStockCount = alerts.filter((a) => a.status === "low_stock").length;

  return {
    groups,
    alerts,
    summary: {
      totalAlerts: alerts.length,
      outOfStockCount,
      lowStockCount,
      missingThresholdCount,
      totalMasterItems: masterItems.length,
      permittedBranches,
    },
  };
}

export async function getLowStockDashboardData({
  pool,
  user,
  locations = [],
  requestedLocation = null,
}) {
  const permittedBranches = resolvePermittedBranches({
    user,
    locations,
    requestedLocation,
  });

  const masterRes = await pool.query(
    "SELECT id, name, category, unit, low_stock_threshold FROM stocks ORDER BY category, name ASC"
  );

  if (permittedBranches.length === 0) {
    return buildLowStockDashboard({
      masterItems: masterRes.rows,
      latestBalances: [],
      permittedBranches: [],
    });
  }

  // Prefer reconciled count-anchored ledger balances (preventing double-deduction with Daily Stock)
  // and fall back to latest daily_inventory_items for branches/items not yet in stock_ledger_entries.
  const ledgerBalances = await getBranchReconciledStockBalances(pool, {
    branchNames: permittedBranches,
  });

  let dailyBalances = [];
  try {
    const latestRes = await pool.query(
      `SELECT DISTINCT ON (LOWER(TRIM(dil.location_name)), LOWER(TRIM(dii.item_name)))
         dil.id AS log_id,
         dil.location_name,
         dil.report_date,
         dil.created_at,
         dii.item_name,
         dii.category,
         dii.quantity,
         dii.unit
       FROM daily_inventory_items dii
       INNER JOIN daily_inventory_logs dil ON dil.id = dii.log_id
       WHERE dil.location_name = ANY($1::text[])
       ORDER BY
         LOWER(TRIM(dil.location_name)),
         LOWER(TRIM(dii.item_name)),
         dil.report_date DESC,
         dil.created_at DESC,
         dil.id DESC`,
      [permittedBranches]
    );
    dailyBalances = latestRes.rows;
  } catch {
    dailyBalances = [];
  }

  const ledgerKeys = new Set(
    ledgerBalances.map((r) => `${normalizeKey(r.location_name)}::${normalizeKey(r.item_name)}`)
  );
  const mergedBalances = [
    ...ledgerBalances,
    ...dailyBalances.filter(
      (r) => !ledgerKeys.has(`${normalizeKey(r.location_name)}::${normalizeKey(r.item_name)}`)
    ),
  ];

  return buildLowStockDashboard({
    masterItems: masterRes.rows,
    latestBalances: mergedBalances,
    permittedBranches,
  });
}

export async function createMasterStockItem({
  pool,
  name,
  category,
  unit,
  imageUrl = "",
  lowStockThreshold = null,
}) {
  const trimmedName = String(name || "").trim();
  if (!trimmedName) {
    return { ok: false, statusCode: 400, error: "Item name is required." };
  }

  const parsedThreshold = parseDecimalQuantity(lowStockThreshold, { allowNull: true });
  if (!parsedThreshold.ok) {
    return { ok: false, statusCode: 400, error: `Invalid low-stock threshold: ${parsedThreshold.error}` };
  }

  const result = await pool.query(
    `INSERT INTO stocks (name, category, unit, image_url, quantity, low_stock_threshold)
     VALUES ($1, $2, $3, $4, 0, $5)
     RETURNING *`,
    [trimmedName, category, unit, imageUrl, parsedThreshold.value]
  );

  return { ok: true, statusCode: 201, stock: result.rows[0] };
}

export async function updateMasterStockItem({
  pool,
  id,
  name,
  category,
  unit,
  imageUrl = "",
  lowStockThreshold = null,
}) {
  const trimmedName = String(name || "").trim();
  if (!trimmedName) {
    return { ok: false, statusCode: 400, error: "Item name is required." };
  }

  const parsedThreshold = parseDecimalQuantity(lowStockThreshold, { allowNull: true });
  if (!parsedThreshold.ok) {
    return { ok: false, statusCode: 400, error: `Invalid low-stock threshold: ${parsedThreshold.error}` };
  }

  const result = await pool.query(
    `UPDATE stocks
     SET name = $1, category = $2, unit = $3, image_url = $4, low_stock_threshold = $5
     WHERE id = $6
     RETURNING *`,
    [trimmedName, category, unit, imageUrl, parsedThreshold.value, id]
  );

  if (result.rows.length === 0) {
    return { ok: false, statusCode: 404, error: "Stock item not found." };
  }

  return { ok: true, statusCode: 200, stock: result.rows[0] };
}
