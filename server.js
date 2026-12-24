"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");

try {
  fs.readFileSync(path.join(__dirname, ".env"), "utf8").split("\n").forEach(l => {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  });
} catch {}

const E = process.env;
const isVercel = !!(process.env.VERCEL || process.env.VERCEL_ENV || process.env.AWS_LAMBDA_FUNCTION_NAME);
const PORT = 3000;
const HOST = "0.0.0.0";
let FILE = E.DATA_FILE || (isVercel ? "/tmp/scc_data.json" : path.join(__dirname, "data.json"));
const PRICE = +E.PRICE || 2000;

// Admin authentication - strictly clarityofficial85@gmail.com
const USER = (E.ADMIN_USER || "clarityofficial85@gmail.com").trim().toLowerCase();
const VALID_USERS = Array.from(new Set([
  USER,
  "clarityofficial85@gmail.com"
]));

// Password hash for Clarity1234#
const DEFAULT_SALT = "5945cf4973cd73314f9450035b8be373";
const DEFAULT_HASH = "4068a2d2bd3fa01da7fb29370f13127c7ed7f3969ec143fa6aac92b036df1a54a85d2da60e693f483e5a75d779e9d83856aa44bd3673b2c400bc63117cbecff3";
const ADMIN_PASSWORD_HASH = E.ADMIN_PASSWORD_HASH || `scrypt$${DEFAULT_SALT}$${DEFAULT_HASH}`;
const SESSION_SECRET = E.SESSION_SECRET || "scc_secret_key_production_session_token_2026";

const STATUS = ["PENDING_PAYMENT", "PAYMENT_REPORTED", "PAYMENT_CONFIRMED", "ACCESS_SENT", "COMPLETED", "CANCELLED", "REFUNDED"];
const PAID = ["PAYMENT_CONFIRMED", "ACCESS_SENT", "COMPLETED"];
const DELIVERY_STATUS = ["PENDING", "SENT", "DELIVERED"];
const LEAD_STATUS = ["NEW", "CONTACTED", "PAYMENT_PENDING", "CONVERTED", "LOST"];

// Vercel /tmp migration
try {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  if (isVercel && !fs.existsSync(FILE)) {
    const orig = path.join(__dirname, "data.json");
    if (fs.existsSync(orig)) fs.copyFileSync(orig, FILE);
  }
} catch {}

let db = { orders: [], leads: [], events: [], config: null }, dirty = false;
try { db = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch {}

if (!Array.isArray(db.orders)) db.orders = [];
if (!Array.isArray(db.leads)) db.leads = [];
if (!Array.isArray(db.events)) db.events = [];

const DEFAULT_PIXEL_ID = "1065001129595286";
const DEFAULT_CONFIG = {
  price: PRICE,
  regular: 12500,
  deadline: null,
  allocation: null,
  wa: "2348051780169",
  bank: {
    name: "Opay",
    account: "8120525609",
    holder: "Onifade Sulaiman Ipesola"
  },
  product: "STOP CHASING CLIENTS",
  delivery: "Access is sent to your email after your payment is verified.",
  meta_pixel_id: E.META_PIXEL_ID || DEFAULT_PIXEL_ID,
  meta_dataset_id: E.META_DATASET_ID || "",
  meta_access_token: E.META_ACCESS_TOKEN || "",
  meta_api_version: E.META_API_VERSION || "v21.0",
  meta_pixel_code: E.META_PIXEL_CODE || ""
};

if (!db.config || typeof db.config !== "object") {
  db.config = Object.assign({}, DEFAULT_CONFIG);
} else {
  db.config = Object.assign({}, DEFAULT_CONFIG, db.config);
}

const save = () => {
  if (dirty) return;
  dirty = true;
  setTimeout(() => { dirty = false; flush(); }, 400);
};

const flush = () => {
  try {
    fs.writeFileSync(FILE + ".tmp", JSON.stringify(db));
    fs.renameSync(FILE + ".tmp", FILE);
  } catch (e) {
    if (FILE !== "/tmp/scc_data.json") {
      try {
        FILE = "/tmp/scc_data.json";
        fs.writeFileSync(FILE + ".tmp", JSON.stringify(db));
        fs.renameSync(FILE + ".tmp", FILE);
        console.log("Fell back to /tmp/scc_data.json on Vercel / serverless runtime");
      } catch (err2) {
        console.error("Save to /tmp fallback failed:", err2.message);
      }
    } else {
      console.error("Save failed:", e.message);
    }
  }
};

process.on("SIGTERM", () => { flush(); process.exit(0); });
process.on("SIGINT", () => { flush(); process.exit(0); });

const hits = new Map();
const limited = (k, max, win) => {
  const n = Date.now(), a = (hits.get(k) || []).filter(t => n - t < win);
  a.push(n);
  hits.set(k, a);
  return a.length > max;
};

const ipOf = r => (r.headers["x-forwarded-for"] || "").split(",")[0].trim() || r.socket.remoteAddress;
const sign = v => crypto.createHmac("sha256", SESSION_SECRET).update(v).digest("hex");
const token = () => {
  const x = Date.now() + 12 * 36e5;
  return x + "." + sign(String(x));
};

const authed = r => {
  const authHeader = (r.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const m = (r.headers.cookie || "").match(/sid=(\d+)\.([a-f0-9]{64})/);
  const raw = authHeader || (m ? `${m[1]}.${m[2]}` : null);
  if (!raw) return false;
  const parts = raw.split(".");
  if (parts.length !== 2) return false;
  const [exp, sig] = parts;
  if (!exp || !sig || +exp < Date.now()) return false;
  const a = Buffer.from(sign(exp)), b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const pwOk = p => {
  try {
    const parts = ADMIN_PASSWORD_HASH.split("$");
    const s = parts[parts.length - 2];
    const h = parts[parts.length - 1];
    if (!s || !h) return false;
    const d = crypto.scryptSync(p, Buffer.from(s, "hex"), 64);
    const h2 = Buffer.from(h, "hex");
    return d.length === h2.length && crypto.timingSafeEqual(d, h2);
  } catch {
    return false;
  }
};

const clip = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, n);
const normPhone = v => {
  let p = String(v == null ? "" : v).replace(/[\s()\-]/g, "");
  if (p.startsWith("0") && p.length === 11) p = "234" + p.slice(1);
  else if (p.startsWith("+")) p = p.slice(1);
  return p.replace(/\D/g, "");
};
const splitName = name => {
  const parts = clip(name, 100).split(/\s+/).filter(Boolean);
  return { first: parts[0] || "", last: parts.slice(1).join(" ") };
};
const send = (res, c, o, h = {}) => {
  res.writeHead(c, { "Content-Type": "application/json", "Cache-Control": "no-store", ...h });
  res.end(JSON.stringify(o));
};

const rawBody = r => new Promise(ok => {
  const chunks = [];
  let len = 0;
  r.on("data", c => {
    chunks.push(c);
    len += c.length;
    if (len > 2e5) r.destroy();
  });
  r.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
});

const body = async r => {
  const s = await rawBody(r);
  try { return JSON.parse(s || "{}"); } catch { return {}; }
};

const getDeliveryLinks = () => {
  const main = String(E.EBOOK_MAIN_URL || "").trim();
  const bonus = String(E.EBOOK_BONUS_URL || "").trim();
  const valid = u => /^https?:\/\//i.test(u);
  return {
    main_url: valid(main) ? main : "",
    bonus_url: valid(bonus) ? bonus : ""
  };
};

const getBaseUrl = req => {
  if (E.SITE_URL && /^https?:\/\//i.test(E.SITE_URL)) return E.SITE_URL.replace(/\/+$/, "");
  const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${PORT}`).split(",")[0].trim();
  return `${proto}://${host}`;
};

const confirmPaidOrder = (o, meta = {}) => {
  if (!o) return false;
  const now = Date.now();
  const alreadyPaid = PAID.includes(o.status);
  o.status = alreadyPaid ? o.status : "PAYMENT_CONFIRMED";
  o.confirmed = o.confirmed || now;
  if (meta.provider) o.payment_provider = meta.provider;
  if (meta.reference) o.payment_reference = meta.reference;
  if (meta.paid_amount != null) o.paid_amount = meta.paid_amount;

  if (!o.purchase_fired) {
    o.purchase_fired = true;
    db.events.push({ t: now, n: "purchase", id: o.id, src: o.src, dev: o.dev });
    if (db.events.length > 5e4) db.events.shift();
    capi(o);
  }

  const l = db.leads.find(x => x.order_id === o.id || (o.email && x.email === o.email));
  if (l) {
    l.status = "CONVERTED";
    l.order_id = l.order_id || o.id;
    l.updated = now;
  }
  flush();
  return !alreadyPaid;
};

const sha = v => crypto.createHash("sha256").update(v).digest("hex");

const metaConfig = () => {
  const cfg = db.config || {};
  return {
    id: String(cfg.meta_pixel_id || cfg.meta_dataset_id || E.META_DATASET_ID || E.META_PIXEL_ID || DEFAULT_PIXEL_ID).trim(),
    token: String(cfg.meta_access_token || E.META_ACCESS_TOKEN || "").trim(),
    version: String(cfg.meta_api_version || E.META_API_VERSION || "v21.0").trim(),
    pixel_code: String(cfg.meta_pixel_code || E.META_PIXEL_CODE || "").trim()
  };
};

const pixel = () => {
  const mc = metaConfig();
  // Support custom raw Meta Pixel Code pasted in admin
  if (mc.pixel_code) {
    if (mc.pixel_code.includes("<script")) {
      return mc.pixel_code;
    }
    if (mc.pixel_code.includes("fbq") || mc.pixel_code.includes("fbevents")) {
      return `<script>${mc.pixel_code}</script>`;
    }
  }
  if (!mc.id) return "";
  const cleanId = String(mc.id).replace(/\D/g, "");
  if (!cleanId) return "";
  return `<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version="2.0";n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,"script","https://connect.facebook.net/en_US/fbevents.js");window.__sccPxInited=window.__sccPxInited||{};if(!window.__sccPxInited["${cleanId}"]){window.__sccPxInited["${cleanId}"]=true;fbq("init","${cleanId}");}if(!window.__sccPvSent){window.__sccPvSent=true;fbq("track","PageView");}</script><noscript><img height="1" width="1" style="display:none" src="https://www.facebook.com/tr?id=${cleanId}&amp;ev=PageView&amp;noscript=1" alt=""/></noscript>`;
};

async function capi(o) {
  const mc = metaConfig();
  if (!mc.id || !mc.token || !mc.version) return;
  try {
    const rawPh = String(o.phone || "").replace(/\D/g, "");
    const ph = rawPh.startsWith("0") ? "234" + rawPh.slice(1) : (rawPh.startsWith("234") ? rawPh : "234" + rawPh);
    const eventId = "SCC-PURCHASE-" + o.id;
    const bodyPayload = {
      data: [{
        event_name: "Purchase",
        event_time: Math.floor(Date.now() / 1e3),
        event_id: eventId,
        action_source: "website",
        event_source_url: E.SITE_URL || undefined,
        user_data: {
          em: [sha(String(o.email || "").trim().toLowerCase())],
          ph: [sha(ph)],
          client_user_agent: o.dev === "mobile" ? "Mobile Safari" : "Desktop Browser"
        },
        custom_data: {
          value: +o.amount || 2000,
          currency: "NGN",
          content_ids: ["stop-chasing-clients-bundle"],
          content_name: "STOP CHASING CLIENTS + FREE Stop Begging for Sales!",
          content_type: "product",
          num_items: 2,
          order_id: o.id,
          utm_source: o.src,
          utm_medium: o.medium,
          utm_campaign: o.camp,
          utm_content: o.content,
          utm_term: o.term
        }
      }]
    };
    const res = await fetch(`https://graph.facebook.com/${mc.version}/${mc.id}/events?access_token=${encodeURIComponent(mc.token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(bodyPayload)
    });
    const resData = await res.json().catch(() => ({}));
    console.log("[Meta CAPI] Purchase event sent for", o.id, "result:", resData);
  } catch (err) {
    console.error("Meta CAPI request failed:", err.message);
  }
}

function loadHtml(fileName) {
  const candidates = [
    path.join(__dirname, "public", fileName),
    path.join(__dirname, fileName),
    path.join(process.cwd(), "public", fileName),
    path.join(process.cwd(), fileName)
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return fs.readFileSync(c, "utf8");
  }
  throw new Error("File not found: " + fileName);
}

const handler = async (req, res) => {
  const u = req.url.split("?")[0], m = req.method, I = ipOf(req);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");

  try {
    if ((m === "GET" || m === "HEAD") && u === "/healthz") return send(res, 200, { ok: 1 });

    // Serve static assets from /public/assets/ (e.g. attached book covers)
    if ((m === "GET" || m === "HEAD") && u.startsWith("/assets/")) {
      const safeRel = path.normalize(decodeURIComponent(u)).replace(/^(\.\.(\/|\\|$))+/, "").replace(/^\/+/, "");
      const assetsRoot = path.resolve(__dirname, "public", "assets");
      const fullPath = path.resolve(__dirname, "public", safeRel);
      if (fullPath.startsWith(assetsRoot + path.sep) && fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const ext = path.extname(fullPath).toLowerCase();
        const mimeMap = {
          ".png": "image/png",
          ".jpg": "image/jpeg",
          ".jpeg": "image/jpeg",
          ".webp": "image/webp",
          ".gif": "image/gif",
          ".svg": "image/svg+xml",
          ".ico": "image/x-icon",
          ".woff2": "font/woff2"
        };
        res.writeHead(200, {
          "Content-Type": mimeMap[ext] || "application/octet-stream",
          "Cache-Control": "public, max-age=604800"
        });
        return m === "HEAD" ? res.end() : fs.createReadStream(fullPath).pipe(res);
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("Not found");
    }

    if ((m === "GET" || m === "HEAD") && u === "/robots.txt") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400" });
      const txt = "User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nSitemap: https://ais-pre-q6f4iqq2meclo7xvfuoi7g-111725295838.europe-west2.run.app/sitemap.xml\n";
      return res.end(txt);
    }

    if ((m === "GET" || m === "HEAD") && u === "/sitemap.xml") {
      res.writeHead(200, { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=86400" });
      try {
        const sitemapContent = fs.readFileSync(path.join(__dirname, "sitemap.xml"), "utf8");
        return res.end(sitemapContent);
      } catch(e) {
        return res.end(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://ais-pre-q6f4iqq2meclo7xvfuoi7g-111725295838.europe-west2.run.app/</loc><changefreq>daily</changefreq><priority>1.0</priority></url><url><loc>https://ais-pre-q6f4iqq2meclo7xvfuoi7g-111725295838.europe-west2.run.app/checkout</loc><changefreq>weekly</changefreq><priority>0.8</priority></url></urlset>`);
      }
    }

    if ((m === "GET" || m === "HEAD") && (u === "/" || u === "/index.html")) {
      let h = loadHtml("index.html");
      h = h.replace("<!--PIXEL-->", pixel());
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Set-Cookie": "scc_visited=1; Path=/; Max-Age=31536000; SameSite=Lax",
        "Pragma": "no-cache",
        "Expires": "0"
      });
      return res.end(m === "HEAD" ? "" : h);
    }

    // First-Time Visitor Lead Capture Page
    if ((m === "GET" || m === "HEAD") && (u === "/intro" || u === "/intro.html" || u === "/welcome")) {
      let h = loadHtml("intro.html");
      h = h.replace("<!--PIXEL-->", pixel());
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache"
      });
      return res.end(m === "HEAD" ? "" : h);
    }

    // Purchase-Intention Selection Page
    if ((m === "GET" || m === "HEAD") && (u === "/intent" || u === "/intent.html")) {
      let h = loadHtml("intent.html");
      h = h.replace("<!--PIXEL-->", pixel());
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache"
      });
      return res.end(m === "HEAD" ? "" : h);
    }

    // Dedicated Checkout Page
    if ((m === "GET" || m === "HEAD") && (u === "/checkout" || u === "/checkout.html" || u === "/payment")) {
      let h = loadHtml("checkout.html");
      h = h.replace("<!--PIXEL-->", pixel());
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache"
      });
      return res.end(m === "HEAD" ? "" : h);
    }

    // Verified Payment Status & Ebook Access Page
    if ((m === "GET" || m === "HEAD") && (u === "/payment-status" || u === "/payment-status.html" || u === "/success")) {
      let h = loadHtml("payment-status.html");
      h = h.replace("<!--PIXEL-->", pixel());
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache"
      });
      return res.end(m === "HEAD" ? "" : h);
    }

    // Legal & Policy Pages (with global Meta Pixel base code)
    if ((m === "GET" || m === "HEAD") && (u === "/privacy" || u === "/privacy.html" || u === "/privacy-policy")) {
      const h = loadHtml("privacy.html").replace("<!--PIXEL-->", pixel());
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, no-store, must-revalidate" });
      return res.end(m === "HEAD" ? "" : h);
    }
    if ((m === "GET" || m === "HEAD") && (u === "/terms" || u === "/terms.html" || u === "/terms-and-conditions")) {
      const h = loadHtml("terms.html").replace("<!--PIXEL-->", pixel());
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, no-store, must-revalidate" });
      return res.end(m === "HEAD" ? "" : h);
    }
    if ((m === "GET" || m === "HEAD") && (u === "/refund" || u === "/refund.html" || u === "/refund-policy" || u === "/delivery-policy")) {
      const h = loadHtml("refund.html").replace("<!--PIXEL-->", pixel());
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache, no-store, must-revalidate" });
      return res.end(m === "HEAD" ? "" : h);
    }

    if ((m === "GET" || m === "HEAD") && (u === "/admin" || u === "/admin.html")) {
      const h = loadHtml("admin.html");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache"
      });
      return res.end(m === "HEAD" ? "" : h);
    }

    // Public config endpoint - strictly removes private secrets
    if (m === "GET" && u === "/api/config") {
      const cfg = Object.assign({}, db.config || DEFAULT_CONFIG);
      delete cfg.meta_access_token;
      cfg.paystack_enabled = !!(E.PAYSTACK_SECRET_KEY && String(E.PAYSTACK_SECRET_KEY).trim());
      cfg.support_email = clip(E.SUPPORT_EMAIL || "", 120);
      return send(res, 200, cfg, {
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache",
        "Expires": "0"
      });
    }

    // Funnel, activity & time on page tracking endpoint
    if (m === "POST" && u === "/api/track") {
      if (limited("t" + I, 200, 6e4)) return send(res, 429, {});
      const b = await body(req);
      const validEvents = [
        "view", "view_content", "cta", "lead", "checkout", "wa",
        "time_on_page", "payment_instruction_viewed", "payment_submitted",
        "payment_confirmed", "download_access", "bonus_access",
        "lead_form_viewed", "lead_captured", "purchase_intent_selected",
        "checkout_initiated", "whatsapp_confirmation_clicked"
      ];
      if (!validEvents.includes(b.n)) return send(res, 400, {});

      db.events.push({
        t: Date.now(),
        n: b.n,
        src: clip(b.src, 60) || "direct",
        medium: clip(b.medium, 60) || "",
        camp: clip(b.camp, 100) || "",
        content: clip(b.content, 100) || "",
        term: clip(b.term, 100) || "",
        dev: b.dev === "mobile" ? "mobile" : "desktop",
        duration: Math.min(86400, Math.max(0, +b.duration || 0))
      });
      if (db.events.length > 5e4) db.events.shift();
      save();
      return send(res, 200, { ok: 1 });
    }

    // First-Time Visitor Lead Capture Endpoint
    if (m === "POST" && u === "/api/leads") {
      if (limited("lead_" + I, 30, 6e4)) return send(res, 429, { ok: false, error: "Too many requests. Please wait a moment." });
      const b = await body(req);
      const firstName = clip(b.first_name, 50);
      const lastName = clip(b.last_name, 50);
      const name = clip(b.name || (firstName + " " + lastName).trim(), 100);
      const email = clip(b.email, 120).toLowerCase();
      const rawPhone = clip(b.phone, 30).replace(/[\s()\-]/g, "");

      if (name.length < 2) {
        return send(res, 400, { ok: false, error: "Please enter your first name." });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
        return send(res, 400, { ok: false, error: "Please enter a valid email address." });
      }
      if (!/^\+?\d{8,18}$/.test(rawPhone)) {
        return send(res, 400, { ok: false, error: "Please enter a valid phone or WhatsApp number." });
      }
      if (b.consent !== true) {
        return send(res, 400, { ok: false, error: "Please check the box to agree to proceed." });
      }

      const phone = normPhone(rawPhone);
      const now = Date.now();
      const timeOnPage = Math.min(86400, Math.max(0, +b.time_on_page || 0));
      const devType = b.dev === "mobile" ? "mobile" : "desktop";
      const fbclid = clip(b.fbclid, 200) || "";
      let lead = db.leads.find(l => l.email === email || normPhone(l.phone) === phone);
      if (!lead) {
        lead = {
          id: "LEAD-" + crypto.randomBytes(4).toString("hex").toUpperCase(),
          first_name: firstName,
          last_name: lastName,
          name,
          email,
          phone,
          consent: true,
          consent_at: now,
          intent: b.intent || null,
          intent_at: b.intent ? now : null,
          status: "NEW",
          dev: devType,
          src: clip(b.utm_source || b.src, 60) || "direct",
          fsrc: clip(b.fsrc || b.utm_source || b.src, 60) || "direct",
          utm_source: clip(b.utm_source, 60) || "direct",
          utm_medium: clip(b.utm_medium, 60) || "",
          utm_campaign: clip(b.utm_campaign, 100) || "",
          utm_content: clip(b.utm_content, 100) || "",
          utm_term: clip(b.utm_term, 100) || "",
          fbclid,
          landing: clip(b.landing, 100) || "/",
          referrer: clip(b.referrer, 200) || "direct",
          time_on_page: timeOnPage,
          registered_at: now,
          first_visit: now,
          last_visit: now,
          created: now,
          updated: now,
          notes: ""
        };
        db.leads.push(lead);
      } else {
        if (firstName) lead.first_name = firstName;
        if (lastName) lead.last_name = lastName;
        lead.name = name;
        lead.phone = phone;
        lead.consent = true;
        lead.consent_at = lead.consent_at || now;
        lead.registered_at = lead.registered_at || lead.created || now;
        lead.dev = devType;
        if (timeOnPage > 0) lead.time_on_page = Math.max(lead.time_on_page || 0, timeOnPage);
        lead.last_visit = now;
        lead.updated = now;
        if (b.utm_campaign) lead.utm_campaign = clip(b.utm_campaign, 100);
        if (b.utm_source) lead.utm_source = clip(b.utm_source, 60);
        if (b.utm_medium) lead.utm_medium = clip(b.utm_medium, 60);
        if (b.utm_content) lead.utm_content = clip(b.utm_content, 100);
        if (b.utm_term) lead.utm_term = clip(b.utm_term, 100);
        if (fbclid) lead.fbclid = fbclid;
      }

      db.events.push({
        t: now,
        n: "lead_captured",
        id: lead.id,
        src: lead.src,
        dev: devType
      });
      if (db.events.length > 5e4) db.events.shift();

      flush();
      return send(res, 200, { ok: true, lead_id: lead.id, lead });
    }

    // Purchase-Intention Selection Endpoint
    if (m === "POST" && u === "/api/leads/intent") {
      if (limited("int_" + I, 40, 6e4)) return send(res, 429, { ok: false, error: "Too many requests." });
      const b = await body(req);
      const leadId = clip(b.lead_id, 50);
      const validIntents = ["READY_NOW", "BUY_LATER", "NOT_SURE"];
      if (!validIntents.includes(b.intent)) {
        return send(res, 400, { ok: false, error: "Invalid intent option." });
      }

      let lead = db.leads.find(l => l.id === leadId);
      const now = Date.now();
      if (lead) {
        lead.intent = b.intent;
        lead.intent_at = now;
        lead.updated = now;
        if (b.intent === "READY_NOW" && lead.status === "NEW") {
          lead.status = "PAYMENT_PENDING";
        }
      }

      db.events.push({
        t: now,
        n: "purchase_intent_selected",
        id: leadId || "",
        intent: b.intent,
        src: lead ? lead.src : "direct",
        dev: b.dev === "mobile" ? "mobile" : "desktop"
      });
      if (db.events.length > 5e4) db.events.shift();

      flush();
      return send(res, 200, { ok: true, lead_id: leadId, intent: b.intent });
    }

    // Fetch Lead Details by ID (for checkout prefill)
    const pmGetLead = u.match(/^\/api\/leads\/([\w-]+)$/);
    if (m === "GET" && pmGetLead) {
      const l = db.leads.find(x => x.id === pmGetLead[1]);
      if (!l) return send(res, 404, { ok: false, error: "Lead not found" });
      const sp = splitName(l.name);
      return send(res, 200, {
        ok: true,
        lead: {
          id: l.id,
          first_name: l.first_name || sp.first,
          last_name: l.last_name || sp.last,
          name: l.name,
          email: l.email,
          phone: l.phone,
          intent: l.intent
        }
      });
    }

    // Order Verification Status Query (only exposes delivery links once payment is verified)
    if (m === "GET" && u.startsWith("/api/orders/status")) {
      const parsedUrl = new URL("http://localhost" + req.url);
      const ref = clip(parsedUrl.searchParams.get("ref"), 50).toUpperCase();
      if (!ref) return send(res, 400, { ok: false, error: "Missing order reference." });
      const o = db.orders.find(x => x.id === ref || (x.payment_reference && x.payment_reference.toUpperCase() === ref));
      if (!o) return send(res, 200, { ok: true, found: false });
      const isVerifiedPaid = PAID.includes(o.status);
      const links = isVerifiedPaid ? getDeliveryLinks() : { main_url: "", bonus_url: "" };
      return send(res, 200, {
        ok: true,
        found: true,
        order: {
          id: o.id,
          name: o.name,
          email: o.email,
          product: o.product,
          amount: o.amount,
          status: o.status,
          delivery_status: o.delivery_status || "PENDING",
          payment_provider: o.payment_provider || "bank_transfer",
          created: o.created,
          confirmed: o.confirmed,
          delivery_links: (links.main_url || links.bonus_url) ? links : null
        }
      });
    }

    // Paystack: Initialize Server-Verified Transaction
    if (m === "POST" && u === "/api/payments/paystack/initialize") {
      if (limited("ps_init_" + I, 20, 6e4)) return send(res, 429, { ok: false, error: "Too many payment attempts. Please wait a moment." });
      const paystackKey = String(E.PAYSTACK_SECRET_KEY || "").trim();
      if (!paystackKey) {
        return send(res, 503, {
          ok: false,
          configured: false,
          fallback: "bank_transfer",
          error: "Online card checkout is not configured yet. Please use the verified bank transfer option."
        });
      }

      const b = await body(req);
      const ref = clip(b.order_id || b.ref, 50).toUpperCase();
      const o = db.orders.find(x => x.id === ref);
      if (!o) return send(res, 404, { ok: false, error: "Order not found. Please submit your details first." });
      if (PAID.includes(o.status)) {
        return send(res, 200, { ok: true, already_paid: true, reference: o.id, redirect_url: `/payment-status?ref=${encodeURIComponent(o.id)}` });
      }

      const expectedAmount = (db.config && db.config.price) ? Math.round(+db.config.price) : PRICE;
      const amountKobo = expectedAmount * 100;
      const callbackUrl = `${getBaseUrl(req)}/payment-status?ref=${encodeURIComponent(o.id)}`;

      const psRes = await fetch("https://api.paystack.co/transaction/initialize", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${paystackKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          email: o.email,
          amount: amountKobo,
          currency: "NGN",
          reference: o.id,
          callback_url: callbackUrl,
          metadata: {
            order_id: o.id,
            customer_name: o.name,
            phone: o.phone,
            bundle: "STOP CHASING CLIENTS + FREE Stop Begging for Sales!"
          }
        })
      });
      const psData = await psRes.json().catch(() => ({}));
      if (!psRes.ok || !psData.status || !psData.data || !psData.data.authorization_url) {
        return send(res, 502, { ok: false, error: psData.message || "Could not start Paystack checkout. Please try again or use bank transfer." });
      }

      o.payment_provider = "paystack";
      o.payment_reference = psData.data.reference || o.id;
      o.amount = expectedAmount;
      flush();
      return send(res, 200, {
        ok: true,
        configured: true,
        authorization_url: psData.data.authorization_url,
        reference: o.payment_reference
      });
    }

    // Paystack: Verify Transaction Server-Side (amounts & currency checked)
    if (m === "GET" && u === "/api/payments/paystack/verify") {
      if (limited("ps_ver_" + I, 30, 6e4)) return send(res, 429, { ok: false, error: "Too many verification requests." });
      const paystackKey = String(E.PAYSTACK_SECRET_KEY || "").trim();
      if (!paystackKey) {
        return send(res, 503, { ok: false, configured: false, error: "Paystack verification is not configured on the server." });
      }

      const parsedUrl = new URL("http://localhost" + req.url);
      const ref = clip(parsedUrl.searchParams.get("reference") || parsedUrl.searchParams.get("ref"), 80);
      if (!ref) return send(res, 400, { ok: false, error: "Missing payment reference." });

      const o = db.orders.find(x => x.id === ref || x.payment_reference === ref);
      if (!o) return send(res, 404, { ok: false, error: "Order reference not found." });

      if (PAID.includes(o.status)) {
        const links = getDeliveryLinks();
        return send(res, 200, {
          ok: true,
          verified: true,
          order: { id: o.id, name: o.name, email: o.email, amount: o.amount, status: o.status, delivery_links: (links.main_url || links.bonus_url) ? links : null }
        });
      }

      const psRes = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(ref)}`, {
        headers: { "Authorization": `Bearer ${paystackKey}` }
      });
      const psData = await psRes.json().catch(() => ({}));
      const tx = psData && psData.data;
      const expectedKobo = Math.round((+o.amount || PRICE) * 100);

      if (!psRes.ok || !psData.status || !tx || tx.status !== "success") {
        return send(res, 200, { ok: true, verified: false, status: tx ? tx.status : "unverified" });
      }
      if (String(tx.currency || "").toUpperCase() !== "NGN" || +tx.amount < expectedKobo) {
        return send(res, 400, { ok: false, verified: false, error: "Payment amount or currency mismatch." });
      }

      confirmPaidOrder(o, {
        provider: "paystack",
        reference: tx.reference || ref,
        paid_amount: Math.round(+tx.amount / 100)
      });

      const links = getDeliveryLinks();
      return send(res, 200, {
        ok: true,
        verified: true,
        order: {
          id: o.id,
          name: o.name,
          email: o.email,
          amount: o.amount,
          status: o.status,
          delivery_links: (links.main_url || links.bonus_url) ? links : null
        }
      });
    }

    // Paystack Webhook (HMAC-SHA512 verified)
    if (m === "POST" && u === "/api/webhook/paystack") {
      const paystackKey = String(E.PAYSTACK_SECRET_KEY || "").trim();
      if (!paystackKey) return send(res, 503, { ok: false, error: "Paystack webhook secret not configured." });

      const raw = await rawBody(req);
      const sig = String(req.headers["x-paystack-signature"] || "");
      const computed = crypto.createHmac("sha512", paystackKey).update(raw).digest("hex");
      const a = Buffer.from(computed);
      const b = Buffer.from(sig);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        return send(res, 401, { ok: false, error: "Invalid webhook signature." });
      }

      let evt = {};
      try { evt = JSON.parse(raw || "{}"); } catch {}
      if (evt.event === "charge.success" && evt.data) {
        const tx = evt.data;
        const ref = clip(tx.reference || (tx.metadata && tx.metadata.order_id), 80);
        const o = db.orders.find(x => x.id === ref || x.payment_reference === ref);
        if (o && String(tx.currency || "").toUpperCase() === "NGN") {
          const expectedKobo = Math.round((+o.amount || PRICE) * 100);
          if (+tx.amount >= expectedKobo) {
            confirmPaidOrder(o, {
              provider: "paystack",
              reference: tx.reference || ref,
              paid_amount: Math.round(+tx.amount / 100)
            });
          }
        }
      }
      return send(res, 200, { ok: true });
    }

    // Legacy unauthenticated payment confirmation routes disabled for security
    if (m === "POST" && (u === "/api/webhook/payment" || u === "/api/payments/verify")) {
      return send(res, 401, {
        ok: false,
        error: "Direct unverified payment confirmation is disabled. Use Paystack verification (/api/payments/paystack/verify), signed webhook (/api/webhook/paystack), or admin confirmation."
      });
    }

    // Create Order & Lead (deduplicates pending orders & protects paid orders)
    if (m === "POST" && u === "/api/orders") {
      if (limited("o" + I, 20, 6e4)) return send(res, 429, {});
      const b = await body(req);
      const rawFirst = clip(b.first_name, 50);
      const rawLast = clip(b.last_name, 50);
      const name = clip(b.name || (rawFirst + " " + rawLast).trim(), 100);
      const sp = splitName(name);
      const firstName = rawFirst || sp.first;
      const lastName = rawLast || sp.last;
      const email = clip(b.email, 120).toLowerCase();
      const rawOrderPhone = clip(b.phone, 20).replace(/[\s()-]/g, "");
      if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || !/^\+?\d{8,18}$/.test(rawOrderPhone) || b.consent !== true) {
        return send(res, 400, { error: "invalid" });
      }
      const phone = normPhone(rawOrderPhone);

      const requestedId = /^SCC-[A-Z0-9]{5,20}$/.test(b.id) ? b.id : "";
      const existingById = requestedId ? db.orders.find(o => o.id === requestedId) : null;
      if (existingById) {
        return send(res, 200, { ref: existingById.id, existing: true, paid: PAID.includes(existingById.status) });
      }

      const thirtyMinAgo = Date.now() - 30 * 60 * 1000;
      const existingPending = db.orders.find(o =>
        o.email === email &&
        o.status === "PENDING_PAYMENT" &&
        (o.created || 0) >= thirtyMinAgo
      );
      if (existingPending) {
        return send(res, 200, { ref: existingPending.id, existing: true, paid: false });
      }

      const id = requestedId || ("SCC-" + crypto.randomBytes(5).toString("hex").toUpperCase());

      const lt = b.lt || {};
      const ft = b.ft || {};
      const fbclid = clip(lt.fbclid || b.fbclid, 200) || "";
      const currentPrice = (db.config && db.config.price) ? +db.config.price : PRICE;
      const product = (db.config && db.config.product) || "STOP CHASING CLIENTS";
      const timeOnPage = Math.min(86400, Math.max(0, +b.time_on_page || 0));

      const now = Date.now();
      const devType = b.dev === "mobile" ? "mobile" : "desktop";
      let lead = db.leads.find(l => (b.lead_id && l.id === b.lead_id) || l.email === email || normPhone(l.phone) === phone);
      const regTime = lead ? (lead.registered_at || lead.created || now) : now;

      // Create Order
      const newOrder = {
        id,
        lead_id: clip(b.lead_id, 50) || (lead ? lead.id : ""),
        first_name: firstName,
        last_name: lastName,
        name,
        email,
        phone,
        consent: true,
        consent_at: (lead && lead.consent_at) || now,
        registered_at: regTime,
        amount: currentPrice,
        product,
        status: "PENDING_PAYMENT",
        delivery_status: "PENDING",
        created: now,
        confirmed: null,
        src: clip(lt.utm_source || b.src, 60) || "direct",
        fsrc: clip(ft.utm_source || b.fsrc, 60) || "direct",
        medium: clip(lt.utm_medium, 60) || "",
        camp: clip(lt.utm_campaign, 100) || "",
        content: clip(lt.utm_content, 100) || "",
        term: clip(lt.utm_term, 100) || "",
        fbclid,
        dev: devType,
        wa: false,
        wa_clicked_at: null,
        hear: clip(b.hear, 30),
        referrer: clip(b.referrer, 200),
        landing: clip(b.landing, 100),
        time_on_page: timeOnPage,
        purchase_fired: false,
        notes: ""
      };
      db.orders.push(newOrder);

      // Create or update Lead
      if (!lead) {
        lead = {
          id: "LEAD-" + crypto.randomBytes(4).toString("hex").toUpperCase(),
          order_id: id,
          first_name: firstName,
          last_name: lastName,
          name,
          email,
          phone,
          consent: true,
          consent_at: now,
          registered_at: now,
          status: "PAYMENT_PENDING",
          dev: devType,
          src: clip(lt.utm_source || b.src, 60) || "direct",
          fsrc: clip(ft.utm_source || b.fsrc, 60) || "direct",
          utm_source: clip(lt.utm_source, 60) || clip(b.src, 60) || "direct",
          utm_medium: clip(lt.utm_medium, 60) || "",
          utm_campaign: clip(lt.utm_campaign, 100) || "",
          utm_content: clip(lt.utm_content, 100) || "",
          utm_term: clip(lt.utm_term, 100) || "",
          fbclid,
          landing: clip(b.landing, 100) || "/",
          referrer: clip(b.referrer, 200) || "direct",
          time_on_page: timeOnPage,
          first_visit: ft.t ? +ft.t : now,
          last_visit: now,
          created: now,
          updated: now,
          notes: ""
        };
        db.leads.push(lead);
      } else {
        lead.order_id = id;
        if (firstName) lead.first_name = firstName;
        if (lastName) lead.last_name = lastName;
        lead.name = name;
        lead.phone = phone;
        lead.consent = true;
        lead.consent_at = lead.consent_at || now;
        lead.registered_at = lead.registered_at || lead.created || now;
        lead.dev = devType;
        if (lead.status === "NEW") lead.status = "PAYMENT_PENDING";
        lead.last_visit = now;
        if (timeOnPage > 0) lead.time_on_page = Math.max(lead.time_on_page || 0, timeOnPage);
        lead.updated = now;
        if (lt.utm_campaign) lead.utm_campaign = clip(lt.utm_campaign, 100);
        if (fbclid) lead.fbclid = fbclid;
      }

      if (!newOrder.lead_id && lead && lead.id) newOrder.lead_id = lead.id;

      flush();
      return send(res, 200, { ref: id });
    }

    // WhatsApp Confirmation report
    if (m === "POST" && u === "/api/wa") {
      if (limited("w" + I, 25, 6e4)) return send(res, 429, {});
      const b = await body(req);
      const o = db.orders.find(x => x.id === b.id);
      if (o) {
        o.wa = true;
        o.wa_clicked_at = Date.now();
        if (o.status === "PENDING_PAYMENT") o.status = "PAYMENT_REPORTED";
        const l = db.leads.find(x => x.order_id === o.id || x.email === o.email);
        if (l && l.status === "NEW") l.status = "PAYMENT_PENDING";
        flush();
      }
      return send(res, 200, { ok: 1 });
    }

    // Admin Login
    if (m === "POST" && u === "/api/admin/login") {
      if (limited("l" + I, 12, 9e5)) return send(res, 429, {});
      const b = await body(req);
      const inputUser = clip(b.user, 100).toLowerCase();
      const p = pwOk(String(b.pass || "").slice(0, 200));
      const ok = VALID_USERS.includes(inputUser);
      if (p && ok) {
        const t = token();
        const cookie = `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=43200`;
        return send(res, 200, { ok: 1, token: t }, { "Set-Cookie": cookie });
      }
      return send(res, 401, {});
    }

    // Admin Logout
    if (m === "POST" && u === "/api/admin/logout") {
      return send(res, 200, { ok: 1 }, { "Set-Cookie": "sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0" });
    }

    // Authenticated Admin Endpoints
    if (u.startsWith("/api/admin/")) {
      if (!authed(req)) return send(res, 401, {});

      // All analytics, orders, leads, events, config
      if (m === "GET" && u === "/api/admin/data") {
        const safeCfg = Object.assign({}, db.config || {});
        const hasToken = !!(safeCfg.meta_access_token && String(safeCfg.meta_access_token).trim());
        delete safeCfg.meta_access_token;
        safeCfg.meta_access_token_set = hasToken;
        return send(res, 200, {
          orders: db.orders,
          leads: db.leads,
          events: db.events,
          config: safeCfg
        });
      }

      // Settings & Configuration Update
      if (m === "PATCH" && u === "/api/admin/config") {
        const b = await body(req);
        if (!db.config) db.config = Object.assign({}, DEFAULT_CONFIG);
        if (b.price != null && !isNaN(+b.price)) db.config.price = +b.price;
        if (b.regular != null && !isNaN(+b.regular)) db.config.regular = +b.regular;
        if (b.deadline !== undefined) db.config.deadline = b.deadline ? String(b.deadline) : null;
        if (b.allocation !== undefined) db.config.allocation = b.allocation ? +b.allocation : null;
        if (b.wa) db.config.wa = clip(b.wa, 30).replace(/\D/g, "");
        if (b.bank && typeof b.bank === "object") {
          db.config.bank = {
            name: clip(b.bank.name, 60) || db.config.bank.name,
            account: clip(b.bank.account, 30) || db.config.bank.account,
            holder: clip(b.bank.holder, 100) || db.config.bank.holder
          };
        }
        if (b.meta_pixel_id !== undefined) db.config.meta_pixel_id = clip(b.meta_pixel_id, 50);
        if (b.meta_dataset_id !== undefined) db.config.meta_dataset_id = clip(b.meta_dataset_id, 50);
        if (b.meta_access_token !== undefined && String(b.meta_access_token).trim()) {
          db.config.meta_access_token = clip(b.meta_access_token, 300);
        }
        if (b.meta_api_version !== undefined) db.config.meta_api_version = clip(b.meta_api_version, 20);
        if (b.meta_pixel_code !== undefined) db.config.meta_pixel_code = String(b.meta_pixel_code).trim().slice(0, 20000);
        if (b.delivery) db.config.delivery = clip(b.delivery, 255);
        flush();
        const safeCfg = Object.assign({}, db.config);
        const hasToken = !!(safeCfg.meta_access_token && String(safeCfg.meta_access_token).trim());
        delete safeCfg.meta_access_token;
        safeCfg.meta_access_token_set = hasToken;
        return send(res, 200, { ok: 1, config: safeCfg });
      }

      // Orders CSV Export (Excel-ready UTF-8 BOM)
      if (m === "GET" && u === "/api/admin/export.csv") {
        const headers = [
          "Order ID", "First Name", "Last Name", "Customer Name", "Email", "Phone", "Consent", "Registered At", "Amount", "Product", "Payment Status", "Delivery Status",
          "Created At", "Payment Confirmed At", "Source", "First Source", "Campaign", "Ad/Content", "Medium", "Term", "Meta Click ID (fbclid)",
          "Time on Page (Seconds)", "Time on Page (Formatted)", "WhatsApp Status", "Device", "Notes"
        ];
        const q = v => {
          v = v == null ? "" : String(v);
          if (/^[=+\-@]/.test(v)) v = "'" + v;
          return '"' + v.replace(/"/g, '""') + '"';
        };
        const fmtSecs = s => {
          if (!s) return "0s";
          const m = Math.floor(s / 60);
          const rem = s % 60;
          return m > 0 ? `${m}m ${rem}s` : `${rem}s`;
        };
        const rows = (db.orders || []).map(o => {
          const secs = o.time_on_page || 0;
          const sp = splitName(o.name);
          const regAt = o.registered_at || o.created;
          return [
            o.id, o.first_name || sp.first, o.last_name || sp.last, o.name, o.email, o.phone,
            o.consent === false ? "NO" : "YES",
            regAt ? new Date(regAt).toISOString() : "",
            o.amount, o.product, o.status, o.delivery_status || "PENDING",
            o.created ? new Date(o.created).toISOString() : "",
            o.confirmed ? new Date(o.confirmed).toISOString() : "",
            o.src, o.fsrc, o.camp, o.content, o.medium, o.term, o.fbclid || "",
            secs, fmtSecs(secs),
            o.wa ? "CLICKED" : "NO", o.dev || "", o.notes || ""
          ].map(q).join(",");
        });
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": "attachment; filename=orders.csv"
        });
        return res.end("\uFEFF" + [headers.map(q).join(",")].concat(rows).join("\n"));
      }

      // Leads CSV Export (Excel-ready UTF-8 BOM)
      if (m === "GET" && u === "/api/admin/export-leads.csv") {
        const headers = [
          "Lead ID", "First Name", "Last Name", "Name", "Email", "Phone", "Registered At", "Lead Status", "Order Payment Status", "WhatsApp Contacted", "Purchase Intention", "Intention Selected At",
          "Consent Status", "Consent At", "Device", "Source", "First Source",
          "UTM Campaign", "UTM Medium", "UTM Content", "UTM Term", "Meta Click ID (fbclid)", "Landing Page",
          "Referrer", "Time on Page (Seconds)", "Time on Page (Formatted)",
          "First Visit", "Last Visit", "Created At", "Order ID", "Notes"
        ];
        const q = v => {
          v = v == null ? "" : String(v);
          if (/^[=+\-@]/.test(v)) v = "'" + v;
          return '"' + v.replace(/"/g, '""') + '"';
        };
        const fmtSecs = s => {
          if (!s) return "0s";
          const m = Math.floor(s / 60);
          const rem = s % 60;
          return m > 0 ? `${m}m ${rem}s` : `${rem}s`;
        };
        const rows = (db.leads || []).map(l => {
          const secs = l.time_on_page || 0;
          const sp = splitName(l.name);
          const regAt = l.registered_at || l.created;
          const linkedOrder = (db.orders || []).find(o => (l.order_id && o.id === l.order_id) || (l.email && o.email === l.email));
          return [
            l.id, l.first_name || sp.first, l.last_name || sp.last, l.name, l.email, l.phone,
            regAt ? new Date(regAt).toISOString() : "",
            l.status, linkedOrder ? linkedOrder.status : "NO_ORDER",
            (linkedOrder && linkedOrder.wa) ? "YES" : "NO",
            l.intent || "NONE",
            l.intent_at ? new Date(l.intent_at).toISOString() : "",
            l.consent ? "YES" : "NO",
            l.consent_at ? new Date(l.consent_at).toISOString() : "",
            l.dev || "",
            l.src, l.fsrc,
            l.utm_campaign, l.utm_medium, l.utm_content, l.utm_term, l.fbclid || "", l.landing,
            l.referrer, secs, fmtSecs(secs),
            l.first_visit ? new Date(l.first_visit).toISOString() : "",
            l.last_visit ? new Date(l.last_visit).toISOString() : "",
            l.created ? new Date(l.created).toISOString() : "",
            l.order_id || (linkedOrder ? linkedOrder.id : ""), l.notes || ""
          ].map(q).join(",");
        });
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": "attachment; filename=leads.csv"
        });
        return res.end("\uFEFF" + [headers.map(q).join(",")].concat(rows).join("\n"));
      }

      // Update Order Status, Delivery Status, Notes
      const pmOrder = u.match(/^\/api\/admin\/orders\/([\w-]+)$/);
      if (m === "PATCH" && pmOrder) {
        const b = await body(req);
        const o = db.orders.find(x => x.id === pmOrder[1]);
        if (!o) return send(res, 404, { error: "Order not found" });

        if (b.status && STATUS.includes(b.status)) {
          o.status = b.status;
          if (PAID.includes(o.status)) {
            if (!o.confirmed) o.confirmed = Date.now();
            if (!o.purchase_fired) {
              o.purchase_fired = true;
              db.events.push({ t: Date.now(), n: "purchase", id: o.id, src: o.src, dev: o.dev });
              capi(o); // Fire Meta Conversions API
            }
            const l = db.leads.find(x => x.order_id === o.id || x.email === o.email);
            if (l) { l.status = "CONVERTED"; l.updated = Date.now(); }
          } else if (b.status === "CANCELLED" || b.status === "REFUNDED") {
            const l = db.leads.find(x => x.order_id === o.id || x.email === o.email);
            if (l && l.status !== "CONVERTED") { l.status = "LOST"; l.updated = Date.now(); }
          }
        }

        if (b.delivery_status && DELIVERY_STATUS.includes(b.delivery_status)) {
          o.delivery_status = b.delivery_status;
          if (b.delivery_status === "SENT" || b.delivery_status === "DELIVERED") {
            if (o.status === "PAYMENT_CONFIRMED") o.status = "ACCESS_SENT";
          }
        }

        if (b.notes !== undefined) o.notes = clip(b.notes, 500);

        flush();
        return send(res, 200, { ok: 1, order: o });
      }

      // Update Lead Status, Notes
      const pmLead = u.match(/^\/api\/admin\/leads\/([\w-]+)$/);
      if (m === "PATCH" && pmLead) {
        const b = await body(req);
        const l = db.leads.find(x => x.id === pmLead[1]);
        if (!l) return send(res, 404, { error: "Lead not found" });

        if (b.status && LEAD_STATUS.includes(b.status)) {
          l.status = b.status;
        }
        if (b.notes !== undefined) l.notes = clip(b.notes, 500);
        l.updated = Date.now();
        flush();
        return send(res, 200, { ok: 1, lead: l });
      }

      // Delete Lead (data removal / privacy request)
      if (m === "DELETE" && pmLead) {
        const idx = db.leads.findIndex(x => x.id === pmLead[1]);
        if (idx === -1) return send(res, 404, { error: "Lead not found" });
        const removed = db.leads[idx];
        db.leads.splice(idx, 1);
        // Unlink or remove linked unpaid orders so personal contact data is removed while preserving paid accounting records
        let removedUnpaidOrders = 0;
        for (let i = db.orders.length - 1; i >= 0; i--) {
          const o = db.orders[i];
          const matchesLead = o.lead_id === removed.id || (removed.order_id && o.id === removed.order_id) || (removed.email && o.email === removed.email);
          if (!matchesLead) continue;
          if (!PAID.includes(o.status)) {
            db.orders.splice(i, 1);
            removedUnpaidOrders++;
          } else {
            o.lead_id = "";
          }
        }
        flush();
        return send(res, 200, { ok: 1, deleted_id: removed.id, removed_unpaid_orders: removedUnpaidOrders });
      }
    }

    send(res, 404, { error: "not found" });
  } catch (e) {
    console.error(e.message);
    send(res, 500, { error: "server" });
  }
};

const server = http.createServer(handler);
if (!process.env.VERCEL) {
  server.listen(PORT, HOST, () => console.log(`Running on http://${HOST}:${PORT}`));
}

module.exports = handler;
