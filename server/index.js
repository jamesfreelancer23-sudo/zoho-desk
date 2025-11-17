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
   Process-level safety logs
   ======================================================================= */
process.on("unhandledRejection", (reason) => {
  console.error("UnhandledRejection:", reason);
});
process.on("uncaughtException", (err) => {
  console.error("UncaughtException:", err);
});

/* =======================================================================
   Shopify config (from ENV in production; NO hardcoded secrets)
   ======================================================================= */
const SHOP_DOMAIN = process.env.SHOP_DOMAIN || "shopsolarkits.myshopify.com";
const API_VERSION = process.env.API_VERSION || "2025-01";
const ACCESS_TOKEN = process.env.SHOPIFY_ACCESS_TOKEN; // set on Render

const REST_BASE = `https://${SHOP_DOMAIN}/admin/api/${API_VERSION}`;
const GQL_URL = `${REST_BASE}/graphql.json`;
const ADMIN_BASE = `https://${SHOP_DOMAIN}/admin`;

function getAccessToken() {
  if (ACCESS_TOKEN) return ACCESS_TOKEN;
  // Optional: fallback to resources.json if you keep secrets there (not committed)
  try {
    const resPath = path.join(__dirname, "..", "resources.json");
    if (fs.existsSync(resPath)) {
      const json = JSON.parse(fs.readFileSync(resPath, "utf8"));
      if (json?.secrets?.SHOPIFY_ACCESS_TOKEN) {
        return json.secrets.SHOPIFY_ACCESS_TOKEN;
      }
    }
  } catch (_) {}
  throw new Error("SHOPIFY_ACCESS_TOKEN not set");
}

async function shopifyRest(pathname) {
  const res = await fetch(`${REST_BASE}${pathname}`, {
    headers: {
      "X-Shopify-Access-Token": getAccessToken(),
      "Content-Type": "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`Shopify REST ${res.status}: ${await res.text()}`);
  }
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
  if (!res.ok) {
    throw new Error(`Shopify GQL ${res.status}: ${await res.text()}`);
  }
  return res.json();
}

/**
 * Find customer by email using an **exact** match.
 */
async function findCustomerIdByEmail(email) {
  if (!email) return null;
  // quoted exact match
  const q = encodeURIComponent(`email:"${email}"`);
  const data = await shopifyRest(`/customers/search.json?query=${q}`);
  const cust = (data.customers || [])[0];
  return cust ? String(cust.id) : null;
}

/* =======================================================================
   Express app
   ======================================================================= */
process.env.PWD = process.env.PWD || process.cwd();

const expressApp = express();
const DEV_PORT = 5000; // used only locally; Render injects PORT

// Only use webpack dev middleware in local dev – NOT on Render
if (moduleSupport && process.env.NODE_ENV !== "production") {
  const devMiddleware = require("webpack-dev-middleware");
  const webpack = require("webpack");
  const getWebpackConfig = require("../webpack.config.js");
  const compiler = webpack(getWebpackConfig("development"));
  expressApp.use(devMiddleware(compiler, { publicPath: "/app/" }));
}

expressApp.set("port", DEV_PORT);
expressApp.use(morgan("dev"));
expressApp.use(bodyParser.json());
expressApp.use(bodyParser.urlencoded({ extended: false }));
expressApp.use(errorHandler());

/* =======================================================================
   CORS (Zoho Desk widget will call this API)
   ======================================================================= */
expressApp.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});

/* =======================================================================
   CSP passthrough for local widget preview
   ======================================================================= */
expressApp.use("/", function (req, res, next) {
  let connectSrc = "";
  try {
    const mf = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "plugin-manifest.json"))
    );
    if (mf?.cspDomains?.["connect-src"]) {
      const connectDomains = mf.cspDomains["connect-src"];
      if (validateDomains(connectDomains)) {
        console.log(
          chalk.bold.red(
            connectDomains + " - invalid URL(s) in connect-src"
          )
        );
      } else {
        connectSrc = connectDomains.join(" ");
      }
    }
  } catch (_) {}
  res.setHeader(
    "Content-Security-Policy",
    "connect-src https://*.zohostatic.com https://*.sigmausercontent.com " +
      connectSrc
  );
  next();
});

/* =======================================================================
   Static (for local preview)
   ======================================================================= */
expressApp.use("/app", express.static("app"));
expressApp.use("/app", serveIndex("app"));
expressApp.get("/", (req, res) => res.redirect("/app"));

/* =======================================================================
   Diagnostics
   ======================================================================= */
expressApp.use((req, res, next) => {
  if (req.path.startsWith("/server/")) {
    console.log(`[server] ${req.method} ${req.path}`, req.body || {});
  }
  next();
});

/* =======================================================================
   Health check
   ======================================================================= */
expressApp.get("/server/ping", (req, res) =>
  res.json({ ok: true, ts: Date.now() })
);

/* =======================================================================
   ORDERS (REST) – strict to requester email
   ======================================================================= */
/**
 * POST /server/orders { email }
 * -> { orders: [{id,name,created_at,total_price,financial_status,fulfillment_status,admin_url}] }
 */
expressApp.post("/server/orders", async (req, res) => {
  try {
    const email = (req.body?.email || "").trim().toLowerCase();
    if (!email) return res.json({ orders: [] });

    const custId = await findCustomerIdByEmail(email);

    // Prefer customer_id (fast & precise), otherwise fall back to email query
    const url = custId
      ? `/orders.json?status=any&limit=50&customer_id=${custId}&order=${encodeURIComponent(
          "created_at desc"
        )}`
      : `/orders.json?status=any&limit=50&email=${encodeURIComponent(
          email
        )}&order=${encodeURIComponent("created_at desc")}`;

    const data = await shopifyRest(url);

    // Extra safety: filter by email exact-match to requester
    const orders = (data.orders || [])
      .filter(
        (o) => (o.email || "").trim().toLowerCase() === email
      )
      .map((o) => ({
        id: o.id,
        name: o.name, // e.g. "#61887"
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

/* =======================================================================
   DRAFT ORDERS (GraphQL) – strict to requester email
   ======================================================================= */

function mapDraft(node) {
  const idNum = (node.id || "").split("/").pop();
  const total =
    node.totalPriceSet?.presentmentMoney?.amount ??
    node.totalPriceSet?.shopMoney?.amount ??
    null;

  return {
    id: idNum,
    name: node.name, // "#Dxxxxx"
    status: node.status || "OPEN",
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    total,
    adminUrl: `${ADMIN_BASE}/draft_orders/${idNum}`,
  };
}

/**
 * POST /server/drafts { email }
 * -> { drafts: [{id,name,status,createdAt,updatedAt,total,adminUrl}] }
 */
expressApp.post("/server/drafts", async (req, res) => {
  try {
    const email = (req.body?.email || "").trim().toLowerCase();
    if (!email) return res.json({ drafts: [] });

    // include explicit email field for filtering
    const draftFields = `
      id name status createdAt updatedAt invoiceUrl email
      totalPriceSet { presentmentMoney { amount } shopMoney { amount } }
      customer { id email }
    `;

    const matchEmail = (node) => {
      const e = (
        node.email ||
        node.customer?.email ||
        ""
      )
        .trim()
        .toLowerCase();
      return e === email;
    };

    let nodes = [];
    const customerId = await findCustomerIdByEmail(email);

    // 1) by customer_id (best)
    if (customerId) {
      const q = `customer_id:${customerId}`;
      const query = `
        query($q:String!){
          draftOrders(first:100, query:$q, sortKey:UPDATED_AT, reverse:true){
            edges { node { ${draftFields} } }
          }
        }`;
      const r = await shopifyGql(query, { q });
      nodes = r?.data?.draftOrders?.edges?.map((e) => e.node) || [];
    }

    // 2) fallback by exact email string
    if (!nodes.length) {
      const q2 = `email:"${email}"`;
      const query2 = `
        query($q:String!){
          draftOrders(first:100, query:$q, sortKey:UPDATED_AT, reverse:true){
            edges { node { ${draftFields} } }
          }
        }`;
      const r2 = await shopifyGql(query2, { q: q2 });
      nodes = r2?.data?.draftOrders?.edges?.map((e) => e.node) || [];
    }

    // Final safety filter: ONLY drafts whose email matches requester
    const filtered = nodes.filter(matchEmail);

    res.json({ drafts: filtered.map(mapDraft) });
  } catch (err) {
    console.error("Drafts route error:", err);
    res.status(500).json({ error: String(err.message || err) });
  }
});

/* =======================================================================
   Start server
   ======================================================================= */
const PORT = process.env.PORT || DEV_PORT;
expressApp.listen(PORT, "0.0.0.0", () => {
  const mode =
    process.env.NODE_ENV === "production" ? "production" : "development";
  console.log(
    chalk.green(
      `✅ Server running in ${mode} mode on port ${PORT} (Shopify Orders API)`
    )
  );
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
