/*
Copyright (c) 2017, ZOHO CORPORATION
License: MIT
*/

const express = require("express");
const bodyParser = require("body-parser");
const errorHandler = require("errorhandler");
const morgan = require("morgan");
const serveIndex = require("serve-index");
const fs = require("fs");
const path = require("path");
const chalk = require("chalk");
const fetch = global.fetch || require("node-fetch"); // Node<=18 fallback
const manifest = require("../plugin-manifest.json");
const { moduleSupport } = manifest;

/* =======================================================================
   Shopify config (from ENV in production; NO hardcoded secrets)
   ======================================================================= */
const SHOP_DOMAIN = process.env.SHOP_DOMAIN || "shopsolarkits.myshopify.com";
const API_VERSION = process.env.API_VERSION || "2025-01";
const ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN; // <-- set this on Render

const REST_BASE = `https://${SHOP_DOMAIN}/admin/api/${API_VERSION}`;
const GQL_URL = `${REST_BASE}/graphql.json`;
const ADMIN_BASE = `https://${SHOP_DOMAIN}/admin`;

function getAccessToken() {
  if (ACCESS_TOKEN) return ACCESS_TOKEN;
  // Optional: fallback to resources.json if you keep secrets there (but don't commit it)
  try {
    const resPath = path.join(__dirname, "..", "resources.json");
    if (fs.existsSync(resPath)) {
      const json = JSON.parse(fs.readFileSync(resPath, "utf8"));
      if (json?.secrets?.SHOPIFY_ACCESS_TOKEN) return json.secrets.SHOPIFY_ACCESS_TOKEN;
    }
  } catch (e) {}
  throw new Error("SHOPIFY_ACCESS_TOKEN not set");
}

async function shopifyRest(pathname) {
  const res = await fetch(`${REST_BASE}${pathname}`, {
    headers: {
      "X-Shopify-Access-Token": getAccessToken(),
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) throw new Error(`Shopify REST ${res.status}: ${await res.text()}`);
  return res.json();
}

async function shopifyGql(query, variables) {
  const res = await fetch(GQL_URL, {
    method: "POST",
    headers: {
      "X-Shopify-Access-Token": getAccessToken(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Shopify GQL ${res.status}: ${await res.text()}`);
  return res.json();
}

async function findCustomerIdByEmail(email) {
  const q = encodeURIComponent(`email:${email}`);
  const data = await shopifyRest(`/customers/search.json?query=${q}`);
  const cust = (data.customers || [])[0];
  return cust ? String(cust.id) : null;
}

/* =======================================================================
   Express app
   ======================================================================= */
process.env.PWD = process.env.PWD || process.cwd();

const expressApp = express();
const DEV_PORT = 5000; // used only locally; Render sets process.env.PORT below

// 👉 Load webpack dev middleware ONLY in development (not on Render)
const IS_PROD = process.env.NODE_ENV === "production";
if (moduleSupport && !IS_PROD) {
  try {
    const devMiddleware = require("webpack-dev-middleware");
    const webpack = require("webpack");
    const getWebpackConfig = require("../webpack.config.js");
    const compiler = webpack(getWebpackConfig("development"));
    expressApp.use(devMiddleware(compiler, { publicPath: "/app/" }));
    console.log(chalk.cyan("Dev middleware enabled (webpack hot reloading)."));
  } catch (e) {
    console.warn(
      chalk.yellow(
        "Skipping dev middleware: webpack-dev-middleware/webpack not installed. This is fine in production."
      )
    );
  }
} else {
  console.log(chalk.cyan("Production mode — dev middleware disabled."));
}

expressApp.set("port", DEV_PORT);
expressApp.use(morgan("dev"));
expressApp.use(bodyParser.json());
expressApp.use(bodyParser.urlencoded({ extended: false }));
expressApp.use(errorHandler());

// CORS (Zoho Desk widget will call this API)
expressApp.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

// CSP passthrough for local widget preview
expressApp.use("/", function (req, res, next) {
  let connectSrc = "";
  try {
    const mf = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "plugin-manifest.json")));
    if (mf?.cspDomains?.["connect-src"]) {
      const connectDomains = mf.cspDomains["connect-src"];
      if (validateDomains(connectDomains)) {
        console.log(chalk.bold.red(connectDomains + " - invalid URL(s) in connect-src"));
      } else {
        connectSrc = connectDomains.join(" ");
      }
    }
  } catch (_) {}
  res.setHeader(
    "Content-Security-Policy",
    "connect-src https://*.zohostatic.com https://*.sigmausercontent.com " + connectSrc
  );
  next();
});

// Static (optional)
expressApp.use("/app", express.static("app"));
expressApp.use("/app", serveIndex("app"));
expressApp.get("/", (req, res) => res.redirect("/app"));

/* ===================== diagnostics ===================== */
expressApp.use((req, res, next) => {
  if (req.path.startsWith("/server/")) {
    console.log(`[server] ${req.method} ${req.path}`, req.body || {});
  }
  next();
});

/* ===================== health ===================== */
expressApp.get("/server/ping", (req, res) => res.json({ ok: true, ts: Date.now() }));

/* ===================== ORDERS (REST) ===================== */
/**
 * POST /server/orders { email }
 * -> { orders: [{id,name,created_at,total_price,financial_status,fulfillment_status,admin_url}] }
 */
expressApp.post("/server/orders", async (req, res) => {
  try {
    const email = (req.body?.email || "").trim().toLowerCase();
    if (!email) return res.status(400).json({ error: "email required" });

    const custId = await findCustomerIdByEmail(email);
    const url = custId
      ? `/orders.json?status=any&limit=50&customer_id=${custId}&order=${encodeURIComponent("created_at desc")}`
      : `/orders.json?status=any&limit=50&email=${encodeURIComponent(email)}&order=${encodeURIComponent("created_at desc")}`;

    const data = await shopifyRest(url);
    const orders = (data.orders || []).map((o) => ({
      id: o.id,
      name: o.name, // "#61887"
      created_at: o.created_at,
      total_price: o.total_price,
      financial_status: o.financial_status,
      fulfillment_status: o.fulfillment_status,
      admin_url: `${ADMIN_BASE}/orders/${o.id}`,
    }));
    res.json({ orders });
  } catch (err) {
    console.error("Orders route error:", err);
    res.status(500).json({ error: String(err.message || err) });
  }
});

/* ===================== DRAFT ORDERS (GraphQL) ===================== */
function mapDraft(node) {
  const idNum = (node.id || "").split("/").pop();
  const total =
    node.totalPriceSet?.presentmentMoney?.amount ||
    node.totalPriceSet?.shopMoney?.amount ||
    null;

  return {
    id: idNum,
    name: node.name, // "#Dxxxxx"
    status: node.status || "OPEN",
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    total,
    invoiceUrl: node.invoiceUrl || null,
    adminUrl: `${ADMIN_BASE}/draft_orders/${idNum}`,
  };
}

/**
 * POST /server/drafts { email }
 * -> { drafts: [{id,name,status,createdAt,updatedAt,total,invoiceUrl,adminUrl}] }
 */
expressApp.post("/server/drafts", async (req, res) => {
  try {
    const email = (req.body?.email || "").trim().toLowerCase();
    if (!email) return res.status(400).json({ error: "email required" });

    const draftFields = `
      id name status createdAt updatedAt invoiceUrl
      totalPriceSet { presentmentMoney { amount } shopMoney { amount } }
      customer { id email }
    `;

    let nodes = [];
    const customerId = await findCustomerIdByEmail(email);

    // 1) by customer_id (best)
    if (customerId) {
      const q = `customer_id:${customerId}`;
      const query = `
        query($q:String!){
          draftOrders(first:100, query:$q, sortKey:UPDATED_AT, reverse:true){
            edges{ node { ${draftFields} } }
          }
        }`;
      const r = await shopifyGql(query, { q });
      nodes = r?.data?.draftOrders?.edges?.map((e) => e.node) || [];
    }

    // 2) fallback by email
    if (!nodes.length) {
      const q2 = `email:${email}`;
      const query2 = `
        query($q:String!){
          draftOrders(first:100, query:$q, sortKey:UPDATED_AT, reverse:true){
            edges{ node { ${draftFields} } }
          }
        }`;
      const r2 = await shopifyGql(query2, { q: q2 });
      nodes = r2?.data?.draftOrders?.edges?.map((e) => e.node) || [];
    }

    res.json({ drafts: nodes.map(mapDraft) });
  } catch (err) {
    console.error("Drafts route error:", err);
    res.status(500).json({ error: String(err.message || err) });
  }
});

/* =======================================================================
   Start server
   - On Render, PORT is injected (HTTP is terminated by Render's proxy)
   ======================================================================= */
const PORT = process.env.PORT || DEV_PORT;
expressApp.listen(PORT, "0.0.0.0", () => {
  console.log(chalk.green(`✅ Server running on port ${PORT}`));
});

process.on("unhandledRejection", (reason) => {
  console.error("UnhandledRejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("UncaughtException:", err);
});

/* =======================================================================
   Utils
   ======================================================================= */
function validateDomains(domainsList) {
  const invalid = (domainsList || []).filter((d) => !isValidURL(d));
  return invalid && invalid.length > 0;
}
function isValidURL(url) {
  try {
    const parsed = new URL(url);
    return ["http:", "https:", "wss:"].includes(parsed.protocol);
  } catch (e) {
    return false;
  }
}
