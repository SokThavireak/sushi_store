import express from "express";
import pool from "../config/db.js";
import crypto from "crypto";
import { checkAuthenticated, checkRole, canAccessOrder } from "../middleware/auth.js";
import {
  createOrderFromCart,
  isOrderPaidNeedingReconciliation,
} from "../services/paymentWorkflow.js";
import { createTelegramLinkToken } from "../services/telegramService.js";
import {
  annotateProductsWithBranchAvailability,
  getBranchAvailabilityMap,
  validateCartForBranchAvailability,
} from "../services/menuAvailability.js";

const router = express.Router();

router.get("/api/products", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM products");
    const products = result.rows;
    const categories = [{ name: "Most Sales" }, ...[...new Set(products.map((p) => p.category))].map((c) => ({ name: c }))];
    res.json({ products, categories });
  } catch (err) {
    res.status(500).json({ error: "Server Error", products: [], categories: [] });
  }
});

router.get("/api/locations", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM locations ORDER BY id ASC");
    res.json({ locations: result.rows });
  } catch (err) {
    res.status(500).json({ error: "Server Error" });
  }
});

router.get("/api/offers", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM products ORDER BY id DESC");
    const discountedProducts = result.rows.filter(p => p.discount_type && p.discount_type !== "none" && p.discount_value > 0);
    res.json({ products: discountedProducts });
  } catch (err) {
    res.status(500).json({ error: "Server Error", products: [] });
  }
});

router.get("/api/menu", async (req, res) => {
  try {
    const [productsRes, categoriesRes, locationsRes] = await Promise.all([
      pool.query("SELECT * FROM products ORDER BY id ASC"),
      pool.query("SELECT * FROM categories ORDER BY id ASC"),
      pool.query("SELECT * FROM locations ORDER BY id ASC"),
    ]);
    const locations = locationsRes.rows;
    const requestedBranch = String(req.query.branch || "").trim();
    const matched = locations.find(
      (l) => l.name === requestedBranch || String(l.id) === requestedBranch
    );
    const selectedBranch = matched ? matched.name : locations[0]?.name || null;
    const availMap = await getBranchAvailabilityMap(pool, selectedBranch);
    const products = annotateProductsWithBranchAvailability(productsRes.rows, availMap, selectedBranch);
    res.json({ products, categories: categoriesRes.rows, locations, selectedBranch });
  } catch (err) {
    res.status(500).json({ error: "Database Error" });
  }
});

router.get("/api/cart/validate-branch", checkAuthenticated, async (req, res) => {
  try {
    const branchName = String(req.query.branch || "").trim();
    if (!branchName) {
      return res.status(400).json({ error: "Branch is required." });
    }
    const cartRes = await pool.query(
      `SELECT c.product_id, c.quantity, p.name, p.price
       FROM cart c
       JOIN products p ON c.product_id = p.id
       WHERE c.user_id = $1`,
      [req.user.id]
    );
    const validation = await validateCartForBranchAvailability(pool, {
      branchName,
      cartItems: cartRes.rows,
    });
    return res.status(validation.ok ? 200 : 200).json(validation);
  } catch (err) {
    res.status(500).json({ error: "Unable to validate cart availability." });
  }
});

router.get("/api/cart", async (req, res) => {
  if (!req.user || (typeof req.user.id === "string" && req.user.id.startsWith("env-"))) return res.json([]);
  try {
    const result = await pool.query(`SELECT c.id as cart_id, c.quantity, p.id as product_id, p.name, p.price, p.image_url FROM cart c JOIN products p ON c.product_id = p.id WHERE c.user_id = $1 ORDER BY c.id ASC`, [req.user.id]);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.post("/api/cart", async (req, res) => {
  if (!req.user) return res.status(401).json({ error: "Please login to add items" });
  if (typeof req.user.id === "string" && req.user.id.startsWith("env-")) return res.status(403).json({ error: "Super Admins cannot use the shopping cart." });
  const { productId } = req.body;
  try {
    const check = await pool.query("SELECT * FROM cart WHERE product_id = $1 AND user_id = $2", [productId, req.user.id]);
    if (check.rows.length > 0) await pool.query("UPDATE cart SET quantity = quantity + 1 WHERE product_id = $1 AND user_id = $2", [productId, req.user.id]);
    else await pool.query("INSERT INTO cart (user_id, product_id, quantity) VALUES ($1, $2, 1)", [req.user.id, productId]);
    res.json({ message: "Item added" });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.patch("/api/cart/:id", async (req, res) => { // Update quantity (increment/decrement)
  if (!req.user) return res.status(401).json({ error: "Login required" });
  try {
    const cartId = req.params.id;
    const userId = req.user.id;
    if (req.body.action === "increment") {
      await pool.query("UPDATE cart SET quantity = quantity + 1 WHERE id = $1 AND user_id = $2", [cartId, userId]);
    } else if (req.body.action === "decrement") {
      const current = await pool.query("SELECT quantity FROM cart WHERE id = $1 AND user_id = $2", [cartId, userId]);
      if (current.rows.length > 0 && current.rows[0].quantity > 1) {
        await pool.query("UPDATE cart SET quantity = quantity - 1 WHERE id = $1 AND user_id = $2", [cartId, userId]);
      } else {
        await pool.query("DELETE FROM cart WHERE id = $1 AND user_id = $2", [cartId, userId]);
      }
    }
    res.json({ message: "Updated" });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.delete("/api/cart/:id", async (req, res) => {
  if (!req.user) return res.status(401).json({ error: "Login required" });
  try {
    await pool.query("DELETE FROM cart WHERE id = $1 AND user_id = $2", [req.params.id, req.user.id]);
    res.json({ message: "Item removed" });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

router.get("/api/checkout", checkAuthenticated, async (req, res) => {
  if (typeof req.user.id === "string" && req.user.id.startsWith("env-")) return res.status(403).json({ error: "Super Admins cannot checkout" });
  try {
    const cartRes = await pool.query(`SELECT c.*, p.name, p.price FROM cart c JOIN products p ON c.product_id = p.id WHERE c.user_id = $1`, [req.user.id]);
    const locRes = await pool.query("SELECT * FROM locations WHERE status = 'Open'");
    res.json({ cart: cartRes.rows, locations: locRes.rows });
  } catch (err) {
    res.status(500).json({ error: "Server Error" });
  }
});

router.post("/api/orders", checkAuthenticated, async (req, res) => {
  if (typeof req.user.id === "string" && req.user.id.startsWith("env-")) {
    return res.status(403).json({ error: "Super Admins cannot place customer orders." });
  }

  const result = await createOrderFromCart({
    pool: req.pool || pool,
    user: req.user,
    body: req.body || {},
    ip: req.ip,
    ...(req.abaClient ? { abaClient: req.abaClient } : {}),
  });

  const wantsJson =
    req.xhr ||
    (req.headers.accept && req.headers.accept.includes("application/json")) ||
    (req.headers["content-type"] && req.headers["content-type"].includes("application/json"));

  if (!wantsJson && result.statusCode >= 200 && result.statusCode < 300 && result.payload?.paymentUrl) {
    return res.redirect(result.payload.paymentUrl);
  }

  return res.status(result.statusCode).json(result.payload);
});

router.get("/api/orders", checkAuthenticated, async (req, res) => {
  if (typeof req.user.id === "string" && req.user.id.startsWith("env-")) return res.json({ orders: [] });
  try {
    const result = await pool.query("SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC", [req.user.id]);
    res.json({ orders: result.rows });
  } catch (err) {
    res.status(500).json({ error: "Server Error" });
  }
});

router.post("/api/orders/request-cancel/:id", checkAuthenticated, async (req, res) => {
  try {
    await pool.query("UPDATE orders SET status = 'Cancel Requested' WHERE id = $1 AND user_id = $2 AND status = 'Pending'", [req.params.id, req.user.id]);
    res.json({ message: "Cancel requested" });
  } catch (err) { res.status(500).json({ error: "Server Error" }); }
});

router.post("/api/orders/request-refund/:id", checkAuthenticated, async (req, res) => {
  try {
    await pool.query("UPDATE orders SET status = 'Refund Requested' WHERE id = $1 AND user_id = $2 AND status = 'Completed'", [req.params.id, req.user.id]);
    res.json({ message: "Refund requested" });
  } catch (err) { res.status(500).json({ error: "Server Error" }); }
});

// --- WEBSITE EJS RENDERING ROUTES ---

// Website Home Page
router.get("/", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM products");
    res.render("website/main/index", {
      title: "Murakami Sushi",
      products: result.rows,
      layout: "layouts",
    });
  } catch (err) {
    console.error("Error loading home page:", err);
    res.render("website/main/index", {
      title: "Murakami Sushi",
      products: [],
      layout: "layouts",
    });
  }
});

// Menu Page
router.get("/menu", async (req, res) => {
  try {
    const [productsRes, categoriesRes, locationsRes] = await Promise.all([
      pool.query("SELECT * FROM products ORDER BY id ASC"),
      pool.query("SELECT * FROM categories ORDER BY id ASC"),
      pool.query("SELECT * FROM locations ORDER BY id ASC"),
    ]);
    const locations = locationsRes.rows;
    const requestedBranch = String(req.query.branch || "").trim();
    const matched = locations.find(
      (l) => l.name === requestedBranch || String(l.id) === requestedBranch
    );
    const selectedBranch = matched ? matched.name : locations[0]?.name || null;
    const availMap = await getBranchAvailabilityMap(pool, selectedBranch);
    const products = annotateProductsWithBranchAvailability(productsRes.rows, availMap, selectedBranch);

    res.render("website/menu", {
      title: "Our Menu - Murakami Sushi",
      products,
      categories: categoriesRes.rows,
      locations,
      selectedBranch,
      layout: "layouts",
    });
  } catch (err) {
    console.error("Error loading menu:", err);
    res.status(500).send("Error loading menu");
  }
});

// About Page
router.get("/about", (req, res) => {
  res.render("website/about", { title: "About Us - Murakami Sushi", layout: "layouts" });
});

// Locations Page
router.get("/location", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM locations ORDER BY id ASC");
    res.render("website/location", {
      title: "Our Locations - Murakami Sushi",
      locations: result.rows,
      layout: "layouts",
    });
  } catch (err) {
    console.error("Error loading locations:", err);
    res.status(500).send("Error loading locations");
  }
});

// Offers Page
router.get("/offers", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM products ORDER BY id DESC");
    const discountedProducts = result.rows.filter(
      (p) => p.discount_type && p.discount_type !== "none" && p.discount_value > 0
    );
    res.render("website/offers", {
      title: "Special Offers - Murakami Sushi",
      products: discountedProducts,
      layout: "layouts",
    });
  } catch (err) {
    console.error("Error loading offers:", err);
    res.status(500).send("Error loading offers");
  }
});

// Checkout Page
router.get("/checkout", checkAuthenticated, async (req, res) => {
  try {
    const db = req.pool || pool;
    const cartRes = await db.query(
      `SELECT c.id as cart_id, c.quantity, p.id as product_id, p.name, p.price, p.image_url 
       FROM cart c 
       JOIN products p ON c.product_id = p.id 
       WHERE c.user_id = $1 
       ORDER BY c.id ASC`,
      [req.user.id]
    );
    const locRes = await db.query("SELECT * FROM locations WHERE status = 'Open' ORDER BY id ASC");

    let customerProfile = {
      phone: "",
      telegramConnected: false,
      telegramUsername: null,
    };
    if (!db.isMock && !(typeof req.user.id === "string" && req.user.id.startsWith("env-"))) {
      try {
        const userRes = await db.query(
          "SELECT phone, telegram_chat_id, telegram_user_id, telegram_username FROM users WHERE id = $1 LIMIT 1",
          [req.user.id]
        );
        if (userRes.rows.length > 0) {
          const u = userRes.rows[0];
          customerProfile = {
            phone: u.phone || "",
            telegramConnected: Boolean(u.telegram_chat_id || u.telegram_user_id),
            telegramUsername: u.telegram_username || null,
          };
        }
      } catch {
        // Ignore if optional columns not yet migrated
      }
    }

    res.render("website/checkout", {
      title: "Checkout - Murakami Sushi",
      cart: cartRes.rows,
      locations: locRes.rows,
      customerProfile,
      storeTimezone: process.env.STORE_TIMEZONE || "Asia/Phnom_Penh",
      layout: "layouts",
    });
  } catch (err) {
    console.error("Error loading checkout page:", err);
    res.status(500).send("Error loading checkout");
  }
});

// Connect Telegram deep-link token generator for website checkout
router.post("/api/website/telegram/link", checkAuthenticated, async (req, res) => {
  try {
    const db = req.pool || pool;
    const result = await createTelegramLinkToken({ pool: db, userId: req.user.id });
    if (!result.ok) {
      return res.status(result.statusCode).json({ error: result.error });
    }
    return res.status(200).json(result);
  } catch (err) {
    return res.status(500).json({ error: "Unable to create Telegram link." });
  }
});

// Check whether authenticated website customer has connected Telegram
router.get("/api/website/telegram/status", checkAuthenticated, async (req, res) => {
  try {
    const db = req.pool || pool;
    if (db.isMock) {
      return res.json({ connected: false, telegramUsername: null });
    }
    const userRes = await db.query(
      "SELECT telegram_chat_id, telegram_user_id, telegram_username FROM users WHERE id = $1 LIMIT 1",
      [req.user.id]
    );
    const u = userRes.rows[0] || {};
    return res.json({
      connected: Boolean(u.telegram_chat_id || u.telegram_user_id),
      telegramUsername: u.telegram_username || null,
    });
  } catch (err) {
    return res.status(500).json({ error: "Unable to load Telegram status." });
  }
});

// Profile Page
router.get("/profile", checkAuthenticated, (req, res) => {
  res.render("website/profile", { title: "My Profile - Murakami Sushi", layout: "layouts" });
});

// Login / Register Page (website/auth)
router.get("/login", (req, res) => {
  if (req.isAuthenticated()) {
    return res.redirect("/");
  }
  res.render("website/auth", {
    title: "Member Sign In · Murakami Atelier",
    layout: false,
    initialMode: "login",
  });
});

router.get("/register", (req, res) => {
  if (req.isAuthenticated()) {
    return res.redirect("/");
  }
  res.render("website/auth", {
    title: "Create Account · Murakami Atelier",
    layout: false,
    initialMode: "register",
  });
});

// Staff Menu Page
router.get("/staff/menu", checkAuthenticated, checkRole(["manager", "admin", "store_manager", "staff", "cashier"]), async (req, res) => {
  try {
    const [productsRes, categoriesRes, locationsRes] = await Promise.all([
      pool.query("SELECT * FROM products ORDER BY id ASC"),
      pool.query("SELECT * FROM categories ORDER BY id ASC"),
      pool.query("SELECT * FROM locations ORDER BY id ASC"),
    ]);
    const locations = locationsRes.rows;
    let selectedBranch = null;
    if (["store_manager", "staff", "cashier"].includes(req.user.role) && req.user.assigned_location_id) {
      const assigned = locations.find((l) => String(l.id) === String(req.user.assigned_location_id));
      selectedBranch = assigned ? assigned.name : null;
    } else if (req.query.branch) {
      const matched = locations.find((l) => l.name === req.query.branch || String(l.id) === String(req.query.branch));
      selectedBranch = matched ? matched.name : req.query.branch;
    } else if (locations.length > 0) {
      selectedBranch = locations[0].name;
    }
    const availMap = await getBranchAvailabilityMap(pool, selectedBranch);
    const products = annotateProductsWithBranchAvailability(productsRes.rows, availMap, selectedBranch);

    res.render("website/menu_staff", {
      title: "Staff POS - Murakami Sushi",
      products,
      categories: categoriesRes.rows,
      locations,
      selectedBranch,
      layout: "layouts",
    });
  } catch (err) {
    console.error("Error loading staff menu:", err);
    res.status(500).send("Error loading staff menu");
  }
});

// Orders List Page
router.get("/orders", checkAuthenticated, async (req, res) => {
  if (typeof req.user.id === "string" && req.user.id.startsWith("env-")) {
    return res.render("orders", {
      title: "My Orders - Murakami Sushi",
      orders: [],
      layout: "layouts",
    });
  }
  try {
    const result = await pool.query(
      "SELECT * FROM orders WHERE user_id = $1 ORDER BY created_at DESC",
      [req.user.id]
    );
    res.render("orders", {
      title: "My Orders - Murakami Sushi",
      orders: result.rows,
      layout: "layouts", // Use layouts.ejs layout for the website navbar
    });
  } catch (err) {
    console.error("Error loading orders page:", err);
    res.status(500).send("Error loading orders");
  }
});

// Cancel Order Request (Form POST)
router.post("/orders/request-cancel/:id", checkAuthenticated, async (req, res) => {
  try {
    await pool.query(
      "UPDATE orders SET status = 'Cancel Requested' WHERE id = $1 AND user_id = $2 AND status = 'Pending'",
      [req.params.id, req.user.id]
    );
    res.redirect("/orders");
  } catch (err) {
    console.error(err);
    res.status(500).send("Error requesting cancellation");
  }
});

// Refund Order Request (Form POST)
router.post("/orders/request-refund/:id", checkAuthenticated, async (req, res) => {
  try {
    await pool.query(
      "UPDATE orders SET status = 'Refund Requested' WHERE id = $1 AND user_id = $2 AND status = 'Completed'",
      [req.params.id, req.user.id]
    );
    res.redirect("/orders");
  } catch (err) {
    console.error(err);
    res.status(500).send("Error requesting refund");
  }
});

// GET: Fetch payment details as JSON
router.get("/api/payment/:id", checkAuthenticated, async (req, res) => {
  try {
    const orderRes = await pool.query("SELECT * FROM orders WHERE id = $1", [req.params.id]);
    if (orderRes.rows.length === 0) return res.status(404).json({ error: "Order not found" });
    const order = orderRes.rows[0];

    // Verify user owns this order or has staff/admin privileges
    if (!canAccessOrder(req.user, order)) {
      return res.status(403).json({ error: "Access Denied" });
    }

    res.json({
      orderId: order.id,
      amount: parseFloat(order.total_price).toFixed(2),
      currency: order.currency || "USD",
      orderChannel: order.order_channel || "counter",
      paymentMethod: order.payment_method,
      paymentStatus: order.payment_status || "UNPAID",
      status: order.status,
      paid: String(order.payment_status || "").toUpperCase() === "PAID",
      releasedToKitchenAt: order.released_to_kitchen_at || null,
      needsReconciliation: isOrderPaidNeedingReconciliation(order)
    });
  } catch (err) {
    res.status(500).json({ error: "Server error" });
  }
});

export default router;