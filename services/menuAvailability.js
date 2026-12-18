import { logAuditEvent } from "../middleware/security.js";
import {
  resolveStaffBranchScope,
  verifyStaffBranchAccessForOrder,
} from "./paymentWorkflow.js";

export const AVAILABILITY_POLICY = {
  restorePolicy: "EXPLICIT_ONLY",
  allowedRoles: ["admin", "manager", "store_manager", "cashier", "staff"],
};

export async function getBranchAvailabilityMap(db, branchName) {
  const map = new Map();
  if (!db || db.isMock || !branchName) return map;
  try {
    const res = await db.query(
      `SELECT product_id, is_available, updated_by, updated_by_role, updated_by_email, updated_at
       FROM branch_menu_availability
       WHERE branch_name = $1`,
      [branchName]
    );
    for (const row of res.rows) {
      map.set(Number(row.product_id), {
        isAvailable: row.is_available !== false,
        updatedBy: row.updated_by || null,
        updatedByRole: row.updated_by_role || null,
        updatedByEmail: row.updated_by_email || null,
        updatedAt: row.updated_at || null,
      });
    }
  } catch {
    // Allow legacy minimal fixtures without branch_menu_availability table
  }
  return map;
}

export function annotateProductsWithBranchAvailability(products = [], availabilityMap = new Map(), branchName = null) {
  return products.map((product) => {
    const entry = availabilityMap.get(Number(product.id));
    const isAvailable = entry ? entry.isAvailable : true;
    return {
      ...product,
      branch_name: branchName,
      is_available: isAvailable,
      availability_status: isAvailable ? "AVAILABLE" : "SOLD_OUT",
      availability_updated_by: entry ? entry.updatedByEmail || entry.updatedBy : null,
      availability_updated_at: entry ? entry.updatedAt : null,
    };
  });
}

/**
 * Mark a menu item Sold out or Available at a specific branch.
 * - Enforces branch permissions on the server.
 * - Records branch, item, operator, and timestamp.
 * - Independent per branch (Branch A change never affects Branch B).
 * - Explicit restore policy (remains sold out until explicitly restored).
 */
export async function setBranchItemAvailability({
  pool,
  branchName,
  productId,
  isAvailable,
  actor,
  ip = "unknown",
  auditLogger = logAuditEvent,
}) {
  const role = String(actor?.role || "").toLowerCase();
  if (!actor || !AVAILABILITY_POLICY.allowedRoles.includes(role)) {
    return {
      ok: false,
      statusCode: 403,
      code: "AVAILABILITY_FORBIDDEN",
      error: "Staff privileges required to change menu availability.",
    };
  }

  const cleanBranch = String(branchName || "").trim();
  if (!cleanBranch) {
    return { ok: false, statusCode: 400, error: "Branch name is required." };
  }

  const numericProductId = Number(productId);
  if (!Number.isInteger(numericProductId) || numericProductId <= 0) {
    return { ok: false, statusCode: 400, error: "Valid product ID is required." };
  }

  const nextAvailable = Boolean(isAvailable);

  const branchCheck = await verifyStaffBranchAccessForOrder(pool, actor, {
    pickup_location: cleanBranch,
  });
  if (!branchCheck.allowed) {
    return {
      ok: false,
      statusCode: branchCheck.statusCode,
      code: branchCheck.code,
      error: branchCheck.error,
    };
  }

  const prodRes = await pool.query("SELECT id, name, category FROM products WHERE id = $1 LIMIT 1", [
    numericProductId,
  ]);
  if (prodRes.rows.length === 0) {
    return { ok: false, statusCode: 404, error: "Menu item not found." };
  }
  const product = prodRes.rows[0];

  const upsertRes = await pool.query(
    `INSERT INTO branch_menu_availability (
       branch_name, product_id, is_available, updated_by, updated_by_role, updated_by_email, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (branch_name, product_id)
     DO UPDATE SET
       is_available = EXCLUDED.is_available,
       updated_by = EXCLUDED.updated_by,
       updated_by_role = EXCLUDED.updated_by_role,
       updated_by_email = EXCLUDED.updated_by_email,
       updated_at = NOW()
     RETURNING *`,
    [
      cleanBranch,
      numericProductId,
      nextAvailable,
      String(actor.id),
      role,
      actor.email || null,
    ]
  );

  const row = upsertRes.rows[0];

  await auditLogger(pool, {
    userId: actor.id,
    role: actor.role,
    action: nextAvailable ? "BRANCH_MENU_ITEM_AVAILABLE" : "BRANCH_MENU_ITEM_SOLD_OUT",
    targetType: "PRODUCT",
    targetId: numericProductId,
    details: {
      branch: cleanBranch,
      productName: product.name,
      isAvailable: nextAvailable,
      restorePolicy: AVAILABILITY_POLICY.restorePolicy,
    },
    ip,
  });

  return {
    ok: true,
    statusCode: 200,
    availability: {
      branchName: row.branch_name,
      productId: Number(row.product_id),
      productName: product.name,
      isAvailable: row.is_available !== false,
      status: row.is_available !== false ? "AVAILABLE" : "SOLD_OUT",
      updatedBy: row.updated_by,
      updatedByRole: row.updated_by_role,
      updatedByEmail: row.updated_by_email,
      updatedAt: row.updated_at,
    },
  };
}

/**
 * Validate a cart or order's items against branch availability.
 * Never removes items silently; returns exact unavailable items so customer can adjust cart or switch branch.
 */
export async function validateCartForBranchAvailability(db, { branchName, cartItems = [] }) {
  if (!branchName || !Array.isArray(cartItems) || cartItems.length === 0) {
    return {
      ok: true,
      branch: branchName || null,
      unavailableItems: [],
      availableItems: cartItems || [],
    };
  }

  const availabilityMap = await getBranchAvailabilityMap(db, branchName);
  const unavailableItems = [];
  const availableItems = [];

  for (const item of cartItems) {
    const pid = Number(item.product_id ?? item.productId ?? item.id);
    const entry = availabilityMap.get(pid);
    if (entry && entry.isAvailable === false) {
      unavailableItems.push({
        productId: pid,
        name: item.name || `Item #${pid}`,
        quantity: Number(item.quantity || 1),
        branch: branchName,
      });
    } else {
      availableItems.push(item);
    }
  }

  if (unavailableItems.length > 0) {
    const names = unavailableItems.map((i) => i.name).join(", ");
    return {
      ok: false,
      statusCode: 409,
      code: "ITEMS_SOLD_OUT",
      branch: branchName,
      unavailableItems,
      availableItems,
      error: `Sold out at ${branchName}: ${names}. Your cart has been preserved — please remove unavailable items or switch to another branch.`,
    };
  }

  return {
    ok: true,
    branch: branchName,
    unavailableItems: [],
    availableItems,
  };
}

/**
 * Load branch-scoped menu availability management view for authorized staff.
 */
export async function fetchStaffBranchMenuAvailability(db, query = {}, actor = null) {
  const locRes = await db.query("SELECT * FROM locations ORDER BY name ASC");
  const scope = actor
    ? await resolveStaffBranchScope(db, actor)
    : { allowed: true, restricted: false, branchName: null };

  if (actor && !scope.allowed) {
    return {
      branchName: null,
      locations: locRes.rows,
      products: [],
      soldOutCount: 0,
      policy: AVAILABILITY_POLICY,
    };
  }

  let branchName = scope.restricted ? scope.branchName : null;
  if (!branchName && query.branch) {
    const matched = locRes.rows.find(
      (l) => String(l.id) === String(query.branch) || l.name === query.branch
    );
    branchName = matched ? matched.name : query.branch;
  }
  if (!branchName && locRes.rows.length > 0) {
    branchName = locRes.rows[0].name;
  }

  const prodRes = await db.query("SELECT * FROM products ORDER BY category ASC, name ASC");
  const availMap = await getBranchAvailabilityMap(db, branchName);
  const products = annotateProductsWithBranchAvailability(prodRes.rows, availMap, branchName);
  const soldOutCount = products.filter((p) => !p.is_available).length;

  return {
    branchName,
    locations: locRes.rows,
    products,
    soldOutCount,
    policy: AVAILABILITY_POLICY,
  };
}
