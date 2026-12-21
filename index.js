import express from "express";
import cors from "cors";
import expressLayouts from "express-ejs-layouts";
import passport from "passport";
import session from "express-session";
import env from "dotenv";
import connectPgSimple from "connect-pg-simple";
import methodOverride from "method-override";
import path from "path";
import { fileURLToPath } from "url";

import pool from "./config/db.js";
import upload from "./config/cloudinary.js";
import setupPassport from "./config/passportSetup.js";

import authController from "./controllers/authController.js";
import publicController from "./controllers/publicController.js";
import adminController from "./controllers/adminController.js";
import managerController from "./controllers/managerController.js";

import crypto from "crypto";
import { secureHeaders, authRateLimiter, paymentRateLimiter } from "./middleware/security.js";
import { checkAuthenticated, checkRole } from "./middleware/auth.js";
import {
  renderPaymentPage,
  rejectDirectPaymentConfirm,
  getOrderPaymentStatus,
  verifyOrderPayment,
  handleAbaCallback,
} from "./controllers/paymentController.js";
import {
  processStaffCheckout,
  getStaffCheckoutSummaryApi,
  verifyDineInKhqrApi,
  getOrderChefTicketApi,
  getOrderReceiptApi,
} from "./controllers/orderController.js";
import {
  renderTelegramMiniApp,
  resolveAbaMobile,
  handleTelegramWebhook,
  authenticateTelegramCustomer,
  authenticateTelegramSession,
  getTelegramBootstrap,
  getTelegramCart,
  addTelegramCartItem,
  updateTelegramCartItem,
  removeTelegramCartItem,
  createTelegramOrder,
  cancelTelegramOrder,
  listTelegramOrders,
  getTelegramOrderStatus,
  verifyTelegramOrderPayment,
} from "./controllers/telegramController.js";

env.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set("view engine", "ejs");
app.use(expressLayouts);
app.set("layout", "layout");

// Apply Security Headers (Equivalent to Helmet)
app.use(secureHeaders);

const port = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === "production";
const isDemoMode = process.env.DEMO_MODE === "true" || pool.isMock;

export default app;

// Middleware Setup

app.set("trust proxy", 1);

let sessionSecret = process.env.SESSION_SECRET;
if (!sessionSecret) {
  if (isProduction) {
    throw new Error("FATAL SECURITY CONFIGURATION: SESSION_SECRET environment variable is missing in production!");
  }
  console.warn("⚠️ Security Notice: Generating dynamic ephemeral session secret (for local/dev only).");
  sessionSecret = crypto.randomBytes(32).toString("hex");
}

const sessionOptions = {
  secret: sessionSecret,
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: isProduction,
    httpOnly: true,
    sameSite: "lax",
    maxAge: 24 * 60 * 60 * 1000,
  },
};

if (!isDemoMode && pool && !pool.isMock) {
  try {
    const pgSession = connectPgSimple(session);
    sessionOptions.store = new pgSession({
      pool: pool,
      tableName: "session",
    });
  } catch (err) {
    console.warn("⚠️ pgSession initialization error, using MemoryStore:", err.message);
  }
} else {
  console.log("🔒 Using In-Memory Session Store (Demo Mode)");
}

app.use(session(sessionOptions));

app.use(cors({ origin: "http://localhost:5173", credentials: true }));
app.use(express.static("public"));
app.use(express.static(path.join(__dirname, "client/dist")));
app.use(express.urlencoded({ extended: true, limit: "1mb" }));
app.use(express.json({ limit: "1mb" }));
app.use(methodOverride("_method"));

// Setup & Initialize Passport

setupPassport();
app.use(passport.initialize());
app.use(passport.session());

// Global Template Variables

app.use((req, res, next) => {
  req.pool = pool;
  res.locals.user = req.user;
  next();
});

// Admin layout removed as it's now handled by React

app.post(
  "/api/staff/checkout/:id",
  checkAuthenticated,
  checkRole(["manager", "admin", "store_manager", "staff", "cashier"]),
  processStaffCheckout
);
app.get(
  "/api/staff/orders/:id/checkout-summary",
  checkAuthenticated,
  checkRole(["manager", "admin", "store_manager", "staff", "cashier"]),
  getStaffCheckoutSummaryApi
);
app.post(
  "/api/staff/orders/:id/verify-khqr",
  checkAuthenticated,
  checkRole(["manager", "admin", "store_manager", "staff", "cashier"]),
  verifyDineInKhqrApi
);
app.get(
  "/api/admin/orders/:id/chef-ticket",
  checkAuthenticated,
  checkRole(["manager", "admin", "store_manager", "staff", "cashier"]),
  getOrderChefTicketApi
);
app.get(
  "/api/admin/orders/:id/receipt",
  checkAuthenticated,
  checkRole(["manager", "admin", "store_manager", "staff", "cashier"]),
  getOrderReceiptApi
);

// PAYMENT ROUTES (VERIFIED ABA PAYWAY KHQR)
app.get("/payment/:id", checkAuthenticated, renderPaymentPage);
app.post("/payment/confirm/:id", checkAuthenticated, paymentRateLimiter, rejectDirectPaymentConfirm);
app.get("/api/payments/orders/:id/status", checkAuthenticated, getOrderPaymentStatus);
app.post("/api/payments/orders/:id/verify", checkAuthenticated, paymentRateLimiter, verifyOrderPayment);
app.post("/api/payments/aba/callback", paymentRateLimiter, handleAbaCallback);

// TELEGRAM MINI APP & BOT ROUTES (SUSHI-TG-001)
app.get("/tg", renderTelegramMiniApp);
app.post("/api/tg/aba-mobile", paymentRateLimiter, resolveAbaMobile);
app.post("/api/telegram/webhook", handleTelegramWebhook);
app.post("/api/tg/auth", authRateLimiter, authenticateTelegramSession);
app.get("/api/tg/bootstrap", authenticateTelegramCustomer, getTelegramBootstrap);
app.get("/api/tg/cart", authenticateTelegramCustomer, getTelegramCart);
app.post("/api/tg/cart/items", authenticateTelegramCustomer, addTelegramCartItem);
app.patch("/api/tg/cart/items/:productId", authenticateTelegramCustomer, updateTelegramCartItem);
app.delete("/api/tg/cart/items/:productId", authenticateTelegramCustomer, removeTelegramCartItem);
app.post("/api/tg/orders", authenticateTelegramCustomer, paymentRateLimiter, createTelegramOrder);
app.post("/api/tg/orders/:id/cancel", authenticateTelegramCustomer, paymentRateLimiter, cancelTelegramOrder);
app.get("/api/tg/orders", authenticateTelegramCustomer, listTelegramOrders);
app.get("/api/tg/orders/:id/status", authenticateTelegramCustomer, getTelegramOrderStatus);
app.post("/api/tg/orders/:id/verify", authenticateTelegramCustomer, paymentRateLimiter, verifyTelegramOrderPayment);

// Register Routers

app.use("/", authController);
app.use("/", publicController);
app.use("/", adminController);
app.use("/", managerController);

// Fallback route for SPA page navigation (if frontend dist exists)
app.get("/{*splat}", (req, res, next) => {
  if (req.path.startsWith("/api") || req.path.startsWith("/auth") || req.path.includes(".")) {
    return next();
  }
  const clientDist = path.join(__dirname, "client/dist/index.html");
  res.sendFile(clientDist, (err) => {
    if (err) {
      next();
    }
  });
});

// Start Server

if (process.env.NODE_ENV !== "production" || !process.env.VERCEL) {
  app.listen(port, () => {
    console.log(`Server running on port ${port}`);
  });
}
