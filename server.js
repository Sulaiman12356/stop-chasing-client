"use strict";
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto"), zlib = require("zlib");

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
const PRICE = 2000;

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

let db = { orders: [], leads: [], events: [], reviews: [], config: null }, dirty = false;
try { db = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch {}

if (!Array.isArray(db.orders)) db.orders = [];
if (!Array.isArray(db.leads)) db.leads = [];
if (!Array.isArray(db.events)) db.events = [];
if (!Array.isArray(db.reviews)) db.reviews = [];
const REVIEW_STATUS = ["PENDING", "APPROVED", "REJECTED"];

const DEFAULT_PIXEL_ID = "1065342863141025";
const DEFAULT_OPENAI_ADS_PIXEL_ID = "KxP2BffsvPCet3NFxyYVoj";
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
  meta_pixel_code: E.META_PIXEL_CODE || "",
  meta_test_event_code: E.META_TEST_EVENT_CODE || "",
  openai_ads_pixel_id: E.OPENAI_ADS_PIXEL_ID || DEFAULT_OPENAI_ADS_PIXEL_ID,
  openai_ads_api_key: E.OPENAI_ADS_API_KEY || "",
  openai_ads_debug: String(E.OPENAI_ADS_DEBUG || "").toLowerCase() === "true",
  bonus2_permission_confirmed: String(E.BONUS2_PERMISSION_CONFIRMED || "").toLowerCase() === "true",
  bonus2_permission_ref: "",
  bonus2_permission_confirmed_at: null,
  ebook_bonus2_url: E.EBOOK_BONUS2_URL || ""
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

const sendHtml = (req, res, html, headers = {}) => {
  const baseHeaders = { "Content-Type": "text/html; charset=utf-8", ...headers };
  const ae = String(req.headers["accept-encoding"] || "");
  if (ae.includes("gzip") && html.length > 1024) {
    zlib.gzip(Buffer.from(html, "utf8"), { level: 6 }, (err, gz) => {
      if (err) {
        res.writeHead(200, baseHeaders);
        return res.end(req.method === "HEAD" ? "" : html);
      }
      res.writeHead(200, { ...baseHeaders, "Content-Encoding": "gzip", "Vary": "Accept-Encoding" });
      return res.end(req.method === "HEAD" ? "" : gz);
    });
    return;
  }
  res.writeHead(200, baseHeaders);
  return res.end(req.method === "HEAD" ? "" : html);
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

const BONUS2_ASSET = "assets/aistudio/mock_up_cd56ee41.png";

// Original book by Onifade Sulaiman (Mr. Clarity) — no third-party permission gate required
const isBonus2Authorized = () => true;

// Strictly blocks demo social-proof data in production (Vercel / NODE_ENV=production / live domain)
const isSocialDemoPreview = (req) => {
  if (E.VERCEL || E.VERCEL_ENV === "production" || E.NODE_ENV === "production") return false;
  if (String(E.SOCIAL_PROOF_DEMO || "").toLowerCase() === "false") return false;
  const host = String((req && req.headers && req.headers.host) || "").toLowerCase();
  if (host.includes("stop-chasing-client-guide.vercel.app")) return false;
  return E.NODE_ENV !== "production";
};

// 15 fictional demonstration payment notifications (DEVELOPMENT PREVIEW ONLY — never served in production)
const DEMO_PURCHASES = [
  { id: "demo-p-01", demo: true, name: "Daniel", title: "Payment Successful!", text: "Daniel just purchased STOP CHASING CLIENTS.", time: "Sample · Moments ago" },
  { id: "demo-p-02", demo: true, name: "Michael", title: "New Order Received!", text: "Michael purchased the business ebook package for ₦2,000.", time: "Sample · 1 min ago" },
  { id: "demo-p-03", demo: true, name: "Sarah", title: "Purchase Confirmed!", text: "Sarah just got her copy of STOP CHASING CLIENTS.", time: "Sample · 2 min ago" },
  { id: "demo-p-04", demo: true, name: "David", title: "Payment Received!", text: "David has secured his ebook package.", time: "Sample · 3 min ago" },
  { id: "demo-p-05", demo: true, name: "Grace", title: "New Customer!", text: "Grace purchased STOP CHASING CLIENTS.", time: "Sample · 4 min ago" },
  { id: "demo-p-06", demo: true, name: "Samuel", title: "Order Completed!", text: "Samuel has purchased the digital ebook package.", time: "Sample · 5 min ago" },
  { id: "demo-p-07", demo: true, name: "Esther", title: "Order Confirmed!", text: "Esther grabbed the 3-ebook bundle for a ₦2,000 one-time payment.", time: "Sample · 6 min ago" },
  { id: "demo-p-08", demo: true, name: "Caleb", title: "Payment Verified!", text: "Caleb just unlocked STOP CHASING CLIENTS plus free bonuses.", time: "Sample · 8 min ago" },
  { id: "demo-p-09", demo: true, name: "Naomi", title: "New Reader Joined!", text: "Naomi picked up her copy of the business guide package.", time: "Sample · 10 min ago" },
  { id: "demo-p-10", demo: true, name: "Joshua", title: "Purchase Completed!", text: "Joshua ordered STOP CHASING CLIENTS for ₦2,000.", time: "Sample · 12 min ago" },
  { id: "demo-p-11", demo: true, name: "Hannah", title: "Payment Approved!", text: "Hannah now has access to all three business ebooks.", time: "Sample · 15 min ago" },
  { id: "demo-p-12", demo: true, name: "Victor", title: "Bundle Secured!", text: "Victor just checked out the STOP CHASING CLIENTS package.", time: "Sample · 18 min ago" },
  { id: "demo-p-13", demo: true, name: "Abigail", title: "New Ebook Order!", text: "Abigail paid ₦2,000 once for the full digital ebook pack.", time: "Sample · 21 min ago" },
  { id: "demo-p-14", demo: true, name: "Emmanuel", title: "Order Successful!", text: "Emmanuel just claimed his copy of STOP CHASING CLIENTS.", time: "Sample · 25 min ago" },
  { id: "demo-p-15", demo: true, name: "Ruth", title: "Copy Reserved!", text: "Ruth completed her one-time purchase of the ebook bundle.", time: "Sample · 30 min ago" }
];

// 20 fictional demonstration testimonials covering all 10 themes (DEVELOPMENT PREVIEW ONLY — never served in production)
const DEMO_REVIEWS = [
  { id: "demo-r-01", demo: true, name: "Tobi A.", theme: "Buyer Hesitation", text: "I never realized how often small doubts make people pause before saying yes. This made me rethink how I answer common buyer questions." },
  { id: "demo-r-02", demo: true, name: "Kemi O.", theme: "Communicating Value", text: "Clear and straightforward. I stopped listing features and started explaining the actual outcome clients care about." },
  { id: "demo-r-03", demo: true, name: "Chinedu M.", theme: "Sales Confidence", text: "Talking about my prices used to feel awkward. The practical framing here gave me a calmer, more confident way to hold sales conversations." },
  { id: "demo-r-04", demo: true, name: "Amaka N.", theme: "Customer Psychology", text: "Really enjoyed the breakdown of why buyers delay decisions. It reads like practical advice rather than vague textbook theory." },
  { id: "demo-r-05", demo: true, name: "Ibrahim K.", theme: "Marketing Approaches", text: "Short enough to finish in one sitting, yet it gave me several marketing angles I hadn't thought to test with my audience." },
  { id: "demo-r-06", demo: true, name: "Blessing E.", theme: "Customer Attraction", text: "Helpful reminder that constantly sending cold messages isn't the only option. Focusing on attracting the right people feels far more sustainable." },
  { id: "demo-r-07", demo: true, name: "Femi D.", theme: "Business Positioning", text: "The positioning section clicked immediately. When your offer is clearly framed, people understand why they should talk to you first." },
  { id: "demo-r-08", demo: true, name: "Zainab S.", theme: "Approaching Clients", text: "Loved the respectful way it talks about reaching out to potential clients without sounding desperate or pushy." },
  { id: "demo-r-09", demo: true, name: "Peter G.", theme: "Building Trust", text: "Trust really is the foundation. The chapters on consistency and clear communication stood out the most for me." },
  { id: "demo-r-10", demo: true, name: "Ngozi I.", theme: "Business Growth Ideas", text: "Sparked a handful of fresh ideas for packaging my services better. Well worth reading with a notebook nearby." },
  { id: "demo-r-11", demo: true, name: "Seun B.", theme: "Buyer Hesitation", text: "It helped me spot the exact gaps in my sales message that might be making serious prospects hesitate." },
  { id: "demo-r-12", demo: true, name: "Miriam T.", theme: "Communicating Value", text: "Straight to the point. Communicating value clearly turns out to be simpler than over-explaining everything." },
  { id: "demo-r-13", demo: true, name: "Sola R.", theme: "Sales Confidence", text: "As someone who dislikes hard selling, this gave me a grounded approach that actually feels natural." },
  { id: "demo-r-14", demo: true, name: "Lekan W.", theme: "Customer Psychology", text: "Easy language, sharp observations about how customers think, and zero unnecessary fluff." },
  { id: "demo-r-15", demo: true, name: "Chidinma P.", theme: "Marketing Approaches", text: "I appreciated the focus on message clarity before chasing more traffic. Solid marketing fundamentals." },
  { id: "demo-r-16", demo: true, name: "Yusuf H.", theme: "Customer Attraction", text: "Practical perspective on how to present your work so the right clients naturally pay attention." },
  { id: "demo-r-17", demo: true, name: "Joy C.", theme: "Business Positioning", text: "Made me look closely at my bio and offer description. Small positioning tweaks make a noticeable difference in clarity." },
  { id: "demo-r-18", demo: true, name: "Bola F.", theme: "Approaching Clients", text: "Good reminder to lead with listening and relevance when starting a conversation with a prospect." },
  { id: "demo-r-19", demo: true, name: "Andrew J.", theme: "Building Trust", text: "Honesty, proof, and clear expectations build far more credibility than hype. Great emphasis throughout the guide." },
  { id: "demo-r-20", demo: true, name: "Damilola V.", theme: "Business Growth Ideas", text: "A very approachable read packed with ideas you can revisit whenever you want to sharpen your business strategy." }
];

const renderTopOfferBar = () => {
  return `<div class="offer-top-bar" id="top-offer-bar" role="region" aria-label="Package offer announcement">
  <div class="wrap offer-top-inner">
    <div class="offer-top-copy">
      <div class="offer-top-kicker">One-time purchase · No subscription · Instant digital delivery</div>
      <div class="offer-top-headline">ONE-TIME PAYMENT. 3 EBOOKS. 2 FREE BONUSES!</div>
      <p class="offer-top-sub">Get <strong>STOP CHASING CLIENTS</strong> and receive two practical bonus ebooks at no additional cost — just <strong class="P nums">₦2,000</strong> once.</p>
    </div>
    <a href="#buy" class="offer-top-cta" data-cta="top_announcement">GET YOUR 3-EBOOK PACKAGE NOW &rarr;</a>
  </div>
</div>`;
};

const renderBonus2UpperCard = () => {
  return `<section class="b2-upper-band" id="bonus2-upper" aria-label="Free Bonus #2: How to Become a Daily Income Earner in 2027">
  <div class="b2-upper-head">
    <div class="b2-upper-badges">
      <span class="b2-tag-free">FREE BONUS #2</span>
      <span class="b2-tag-sub">INCLUDED FREE WITH YOUR ORDER</span>
    </div>
    <h2>HOW TO BECOME A DAILY INCOME EARNER IN 2027</h2>
    <p class="b2-upper-subtitle"><em>The Practical Guide to Making Money Every Single Day.</em> <span>· By <strong>ONIFADE SULAIMAN (MR. CLARITY)</strong></span></p>
  </div>
  <a href="#buy" class="b2-upper-stage" data-cta="bonus2_upper_cover" aria-label="Get your 3-ebook package including How to Become a Daily Income Earner in 2027">
    <img
      src="/assets/aistudio/mock_up_cd56ee41.png"
      width="1254"
      height="1254"
      alt="FREE BONUS #2: HOW TO BECOME A DAILY INCOME EARNER IN 2027 by Onifade Sulaiman (Mr. Clarity)"
      class="b2-upper-img"
      loading="eager"
      decoding="async"
    >
  </a>
  <div class="b2-upper-bar">
    <p class="b2-upper-msg">Discover practical ways to identify income opportunities, turn your skills into money, attract customers, build multiple income streams and manage your earnings more wisely.</p>
    <div class="b2-upper-pkg">
      <span><strong>MAIN:</strong> STOP CHASING CLIENTS</span>
      <span><strong>BONUS #1:</strong> STOP BEGGING FOR SALES!</span>
      <span><strong>BONUS #2:</strong> DAILY INCOME EARNER IN 2027</span>
    </div>
    <div class="b2-upper-foot">
      <a href="#buy" class="btn b2-upper-cta" data-cta="bonus2_upper_cta">GET ALL 3 EBOOKS FOR <span class="P nums">₦2,000</span> &rarr;</a>
      <a href="#bonus-daily-income" class="b2-upper-link">See what's inside Bonus #2 &darr;</a>
    </div>
  </div>
</section>`;
};

const renderBonus2Section = () => {
  return `
  <!-- FREE BONUS #2: ORIGINAL EBOOK BY ONIFADE SULAIMAN (MR. CLARITY) -->
  <section class="bonus2-sec" id="bonus-daily-income">
    <div class="wrap">
      <div class="sec-head">
        <p class="kicker bonus2-kicker">FREE BONUS #2 · Included at no additional cost</p>
        <h2>HOW TO BECOME A DAILY INCOME EARNER IN 2027</h2>
        <p class="b2-head-sub"><em>The Practical Guide to Making Money Every Single Day.</em></p>
      </div>

      <article class="bonus2-card">
        <div class="bonus2-cover">
          <img src="/assets/aistudio/mock_up_cd56ee41.png" width="1254" height="1254" alt="HOW TO BECOME A DAILY INCOME EARNER IN 2027 by Onifade Sulaiman (Mr. Clarity) — Free Bonus #2 Ebook" loading="eager" decoding="async">
        </div>
        <div class="bonus2-body">
          <div class="bonus2-eyebrow">FREE BONUS #2 · Included With Your Order</div>
          <h3>HOW TO BECOME A DAILY INCOME EARNER IN 2027</h3>
          <p class="b2-subtitle"><em>The Practical Guide to Making Money Every Single Day.</em></p>
          <p class="bonus2-author">Author: <strong>ONIFADE SULAIMAN (MR. CLARITY)</strong></p>
          <p class="bonus2-intro">Discover practical ways to identify income opportunities, turn your skills into money, attract customers, build multiple income streams and manage your earnings more wisely. Included free alongside <strong>STOP CHASING CLIENTS</strong> and <strong>FREE BONUS #1: STOP BEGGING FOR SALES!</strong></p>

          <div class="bonus2-bundle-note">
            <strong>ONE-TIME PAYMENT. 3 EBOOKS. 2 FREE BONUSES!</strong>
            <span>Get all three digital ebooks for just <span class="P nums">₦2,000</span> — no additional charge:</span>
            <ol class="bonus2-ol">
              <li>MAIN EBOOK: STOP CHASING CLIENTS</li>
              <li>FREE BONUS #1: STOP BEGGING FOR SALES!</li>
              <li>FREE BONUS #2: HOW TO BECOME A DAILY INCOME EARNER IN 2027</li>
            </ol>
          </div>

          <div class="bonus2-cta-row">
            <a href="#buy" class="btn" data-cta="bonus2_cta">GET YOUR 3-EBOOK PACKAGE NOW &rarr;</a>
            <span class="bonus2-cta-sub">One-time payment of <strong class="P nums">₦2,000</strong>. Both bonuses are included free.</span>
          </div>
        </div>
      </article>

      <div class="b2-learn-wrap">
        <div class="b2-subhead">
          <p class="kicker bonus2-kicker">Bonus #2 Curriculum</p>
          <h3>WHAT YOU WILL LEARN FROM THIS BONUS</h3>
        </div>
        <div class="b2-learn-grid">
          <div class="b2-learn-item">
            <span class="b2-num">1</span>
            <div>
              <h4>Discover Profitable Opportunities</h4>
              <p>Learn how to identify everyday problems and turn useful solutions into potential income opportunities.</p>
            </div>
          </div>
          <div class="b2-learn-item">
            <span class="b2-num">2</span>
            <div>
              <h4>Start With Little or No Capital</h4>
              <p>Explore realistic ways to start small using available resources, skills and opportunities around you.</p>
            </div>
          </div>
          <div class="b2-learn-item">
            <span class="b2-num">3</span>
            <div>
              <h4>Turn Your Smartphone and Skills Into Money</h4>
              <p>Discover how skills such as graphic design, video editing, copywriting, content creation and digital marketing can become income opportunities.</p>
            </div>
          </div>
          <div class="b2-learn-item">
            <span class="b2-num">4</span>
            <div>
              <h4>Find Customers and Make Consistent Sales</h4>
              <p>Understand how to identify potential customers, present useful offers and develop better selling habits.</p>
            </div>
          </div>
          <div class="b2-learn-item">
            <span class="b2-num">5</span>
            <div>
              <h4>Build Multiple Income Streams</h4>
              <p>Learn how to develop additional income opportunities and build repeatable systems around your existing skills and customers.</p>
            </div>
          </div>
          <div class="b2-learn-item">
            <span class="b2-num">6</span>
            <div>
              <h4>Manage Your Money Better</h4>
              <p>Understand budgeting, cash flow, record keeping, business expenses and the difference between sales, cash surplus and actual profit.</p>
            </div>
          </div>
          <div class="b2-learn-item">
            <span class="b2-num">7</span>
            <div>
              <h4>Avoid Scams and Financial Mistakes</h4>
              <p>Learn to recognise common financial traps, unrealistic money-making promises and risky decisions.</p>
            </div>
          </div>
          <div class="b2-learn-item">
            <span class="b2-num">8</span>
            <div>
              <h4>Follow a 30-Day Income Action Plan</h4>
              <p>Get practical daily activities, worksheets and income trackers to help you identify opportunities, test ideas, prepare offers, find customers and review your progress.</p>
            </div>
          </div>
        </div>
      </div>

      <div class="b2-action-box">
        <div class="b2-action-copy">
          <h3>MORE THAN JUST ANOTHER EBOOK. IT'S A PRACTICAL ACTION GUIDE.</h3>
          <p>This book goes beyond motivation. It gives you practical explanations, examples, reflection exercises and a structured 30-day action plan to help you move from thinking about making money to testing realistic income opportunities.</p>
          <p class="bonus2-disclaimer" style="margin:12px 0 0">Please note: This book is an educational resource designed to help you explore practical skills and income ideas. It does not guarantee income, profits or specific financial results.</p>
        </div>
        <div class="b2-res-card">
          <h4>Included Resources Inside Bonus #2</h4>
          <ul class="clean-list yes b2-res-list">
            <li>10 practical learning chapters.</li>
            <li>A 30-day daily income action plan.</li>
            <li>Skills and opportunity discovery worksheet.</li>
            <li>Income target and tracking tools.</li>
            <li>Practical examples and exercises.</li>
          </ul>
        </div>
      </div>
    </div>
  </section>`;
};

const getDeliveryLinks = () => {
  const main = String(E.EBOOK_MAIN_URL || "").trim();
  const bonus = String(E.EBOOK_BONUS_URL || "").trim();
  const bonus2Raw = String(E.EBOOK_BONUS2_URL || (db.config && db.config.ebook_bonus2_url) || "").trim();
  const valid = u => /^https?:\/\//i.test(u);
  return {
    main_url: valid(main) ? main : "",
    bonus_url: valid(bonus) ? bonus : "",
    bonus2_url: valid(bonus2Raw) ? bonus2Raw : "",
    bonus2_authorized: true
  };
};

const getBaseUrl = req => {
  if (E.SITE_URL && /^https?:\/\//i.test(E.SITE_URL)) return E.SITE_URL.replace(/\/+$/, "");
  const proto = String(req.headers["x-forwarded-proto"] || "http").split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${PORT}`).split(",")[0].trim();
  return `${proto}://${host}`;
};

const confirmPaidOrder = async (o, meta = {}) => {
  if (!o) return false;
  const now = Date.now();
  const alreadyPaid = PAID.includes(o.status);
  o.status = alreadyPaid ? o.status : "PAYMENT_CONFIRMED";
  o.payment_provider = meta.provider || o.payment_provider || "bank_transfer";
  o.confirmed = o.confirmed || now;
  o.purchase_event_id = o.purchase_event_id || ("SCC-PURCHASE-" + o.id);
  if (meta.paid_amount != null) o.paid_amount = meta.paid_amount;

  if (!o.purchase_fired) {
    o.purchase_fired = true;
    o.capi_status = "PENDING";
    db.events.push({ t: now, n: "purchase", id: o.id, src: o.src, dev: o.dev });
    if (db.events.length > 5e4) db.events.shift();
    flush();
    await capi(o);
  } else {
    flush();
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
    pixel_code: String(cfg.meta_pixel_code || E.META_PIXEL_CODE || "").trim(),
    test_event_code: String(E.META_TEST_EVENT_CODE || cfg.meta_test_event_code || "").trim()
  };
};

const openaiAdsConfig = () => {
  const cfg = db.config || {};
  const rawPid = String(E.OPENAI_ADS_PIXEL_ID || cfg.openai_ads_pixel_id || DEFAULT_OPENAI_ADS_PIXEL_ID).trim();
  const cleanPid = rawPid.replace(/[^A-Za-z0-9_-]/g, "");
  const key = String(E.OPENAI_ADS_API_KEY || cfg.openai_ads_api_key || "").trim();
  const debug = E.OPENAI_ADS_DEBUG !== undefined
    ? String(E.OPENAI_ADS_DEBUG).toLowerCase() === "true"
    : !!cfg.openai_ads_debug;
  return { id: cleanPid, key, debug };
};

const openaiPixel = () => {
  const oc = openaiAdsConfig();
  if (!oc.id) return "";
  const dbg = oc.debug ? "true" : "false";
  return `<script>!function(w,d,s,u){if(w.oaiq)return;var q=function(){q.q.push(arguments)};q.q=[];w.oaiq=q;var j=d.createElement(s);j.async=1;j.src=u;var f=d.getElementsByTagName(s)[0];f.parentNode.insertBefore(j,f);}(window,document,"script","https://bzrcdn.openai.com/sdk/oaiq.min.js");window.__sccOaiInited=window.__sccOaiInited||{};if(!window.__sccOaiInited["${oc.id}"]){window.__sccOaiInited["${oc.id}"]=true;oaiq("init",{pixelId:"${oc.id}",debug:${dbg}});}</script>`;
};

const pixel = () => {
  const mc = metaConfig();
  let metaHtml = "";
  // Support custom raw Meta Pixel Code pasted in admin
  if (mc.pixel_code) {
    if (mc.pixel_code.includes("<script")) {
      metaHtml = mc.pixel_code;
    } else if (mc.pixel_code.includes("fbq") || mc.pixel_code.includes("fbevents")) {
      metaHtml = `<script>${mc.pixel_code}</script>`;
    }
  }
  if (!metaHtml && mc.id) {
    const cleanId = String(mc.id).replace(/\D/g, "");
    if (cleanId) {
      metaHtml = `<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version="2.0";n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,"script","https://connect.facebook.net/en_US/fbevents.js");window.__sccPxInited=window.__sccPxInited||{};if(!window.__sccPxInited["${cleanId}"]){window.__sccPxInited["${cleanId}"]=true;fbq("init","${cleanId}");}if(!window.__sccPvSent){window.__sccPvSent=true;fbq("track","PageView");}</script><noscript><img height="1" width="1" style="display:none" src="https://www.facebook.com/tr?id=${cleanId}&amp;ev=PageView&amp;noscript=1" alt=""/></noscript>`;
    }
  }
  return metaHtml + openaiPixel();
};

const sanitizeAdminConfig = (rawCfg) => {
  const safeCfg = Object.assign({}, rawCfg || {});
  const hasMetaToken = !!(String(E.META_ACCESS_TOKEN || "").trim() || (safeCfg.meta_access_token && String(safeCfg.meta_access_token).trim()));
  delete safeCfg.meta_access_token;
  safeCfg.meta_access_token_set = hasMetaToken;

  const hasOaiEnv = !!String(E.OPENAI_ADS_API_KEY || "").trim();
  const hasOaiStored = !!(safeCfg.openai_ads_api_key && String(safeCfg.openai_ads_api_key).trim());
  delete safeCfg.openai_ads_api_key;
  safeCfg.openai_ads_api_key_set = hasOaiEnv || hasOaiStored;
  safeCfg.openai_ads_api_key_env = hasOaiEnv;
  if (!safeCfg.openai_ads_pixel_id) safeCfg.openai_ads_pixel_id = E.OPENAI_ADS_PIXEL_ID || DEFAULT_OPENAI_ADS_PIXEL_ID;
  safeCfg.openai_ads_debug = E.OPENAI_ADS_DEBUG !== undefined
    ? String(E.OPENAI_ADS_DEBUG).toLowerCase() === "true"
    : !!safeCfg.openai_ads_debug;
  safeCfg.bonus2_permission_env = E.BONUS2_PERMISSION_CONFIRMED !== undefined && String(E.BONUS2_PERMISSION_CONFIRMED).trim() !== "";
  safeCfg.bonus2_permission_confirmed = isBonus2Authorized();
  safeCfg.bonus2_url_env = !!String(E.EBOOK_BONUS2_URL || "").trim();
  return safeCfg;
};

async function sendOpenAiEvent(eventType, options = {}) {
  const oc = openaiAdsConfig();
  const eventId = clip(options.id || ("SCC-OAI-" + crypto.randomBytes(6).toString("hex").toUpperCase()), 100);
  if (!oc.id || !oc.key) {
    return {
      ok: false,
      status: "PENDING_API_KEY",
      event_id: eventId,
      error: "OPENAI_ADS_API_KEY not configured on server. Add it in Vercel environment variables or Admin Settings."
    };
  }
  try {
    const baseSite = String(E.SITE_URL || "https://stop-chasing-client-guide.vercel.app").replace(/\/+$/, "");
    let sourceUrl = baseSite + "/";
    if (options.landing && /^\/[A-Za-z0-9/_-]*$/.test(String(options.landing))) {
      sourceUrl = baseSite + String(options.landing);
    }
    const payload = {
      validate_only: false,
      events: [{
        id: eventId,
        type: clip(eventType, 60),
        timestamp_ms: options.timestamp_ms || Date.now(),
        source_url: sourceUrl,
        action_source: "web",
        data: options.data && typeof options.data === "object" ? options.data : { type: "customer_action" }
      }]
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    let res;
    try {
      res = await fetch(`https://bzr.openai.com/v1/events?pid=${encodeURIComponent(oc.id)}`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${oc.key}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
    const resData = await res.json().catch(() => ({}));
    if (res.ok) {
      console.log("[OpenAI Ads CAPI] Event sent:", eventType, "id:", eventId);
      return { ok: true, status: "SENT", event_id: eventId, sent_at: Date.now() };
    }
    const errMsg = (resData && (resData.error?.message || resData.message)) || `OpenAI Ads API HTTP ${res.status}`;
    console.error("[OpenAI Ads CAPI] Failed:", eventType, errMsg);
    return { ok: false, status: "FAILED", event_id: eventId, error: clip(errMsg, 300) };
  } catch (err) {
    console.error("[OpenAI Ads CAPI] Request error:", err.message);
    return { ok: false, status: "FAILED", event_id: eventId, error: clip(err.message || "Network error", 300) };
  }
}

async function capi(o, options = {}) {
  const mc = metaConfig();
  if (!o || !PAID.includes(o.status)) {
    return { ok: false, status: "NOT_PAID", error: "Order must be verified as PAID before sending Purchase." };
  }
  // Safe deduplication: never re-send a Purchase event that Meta already accepted unless explicitly forced
  if (o.capi_status === "SENT" && !options.force) {
    return { ok: true, status: "SENT", already_sent: true, event_id: o.purchase_event_id };
  }
  const eventId = o.purchase_event_id || ("SCC-PURCHASE-" + o.id);
  o.purchase_event_id = eventId;
  o.capi_attempts = (+o.capi_attempts || 0) + 1;

  if (!mc.id || !mc.token || !mc.version) {
    o.capi_status = "PENDING_TOKEN";
    o.capi_error = "META_ACCESS_TOKEN not configured on server. Add it in Vercel environment variables or Admin Settings.";
    flush();
    return { ok: false, status: "PENDING_TOKEN", error: o.capi_error, event_id: eventId };
  }
  try {
    const ph = normPhone(o.phone);
    const emHash = o.email ? sha(String(o.email).trim().toLowerCase()) : "";
    const phHash = ph ? sha(ph) : "";
    const sp = splitName(o.name);
    const fn = clip(o.first_name || sp.first, 50).toLowerCase();
    const ln = clip(o.last_name || sp.last, 50).toLowerCase();
    const userData = {
      client_user_agent: o.dev === "mobile" ? "Mobile Safari" : "Desktop Browser"
    };
    if (emHash) userData.em = [emHash];
    if (phHash) userData.ph = [phHash];
    if (fn) userData.fn = [sha(fn)];
    if (ln) userData.ln = [sha(ln)];
    if (o.fbclid) userData.fbc = `fb.1.${o.created || Date.now()}.${o.fbclid}`;

    const bodyPayload = {
      data: [{
        event_name: "Purchase",
        event_time: o.confirmed ? Math.floor(o.confirmed / 1e3) : Math.floor(Date.now() / 1e3),
        event_id: eventId,
        action_source: "website",
        event_source_url: E.SITE_URL || "https://stop-chasing-client-guide.vercel.app/payment-status",
        user_data: userData,
        custom_data: {
          value: +o.amount || PRICE,
          currency: "NGN",
          content_ids: ["stop-chasing-clients-bundle"],
          content_name: "STOP CHASING CLIENTS + FREE Stop Begging for Sales!",
          content_type: "product",
          num_items: 2,
          order_id: o.id
        }
      }]
    };
    if (mc.test_event_code) bodyPayload.test_event_code = mc.test_event_code;

    const res = await fetch(`https://graph.facebook.com/${encodeURIComponent(mc.version)}/${encodeURIComponent(mc.id)}/events`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${mc.token}`
      },
      body: JSON.stringify(bodyPayload)
    });
    const resData = await res.json().catch(() => ({}));
    if (res.ok && resData && (+resData.events_received >= 1 || !resData.error)) {
      o.capi_status = "SENT";
      o.capi_sent_at = Date.now();
      o.capi_error = "";
      o.capi_fbtrace_id = resData.fbtrace_id || "";
      flush();
      console.log("[Meta CAPI] Purchase event sent for", o.id, "event_id:", eventId);
      return { ok: true, status: "SENT", event_id: eventId, events_received: resData.events_received || 1 };
    }
    const errMsg = (resData && resData.error && resData.error.message) ? resData.error.message : `Meta API HTTP ${res.status}`;
    o.capi_status = "FAILED";
    o.capi_error = clip(errMsg, 300);
    o.capi_fbtrace_id = (resData && resData.error && resData.error.fbtrace_id) || "";
    flush();
    console.error("[Meta CAPI] Purchase failed for", o.id, errMsg);
    return { ok: false, status: "FAILED", error: o.capi_error, event_id: eventId };
  } catch (err) {
    o.capi_status = "FAILED";
    o.capi_error = clip(err.message || "Network error", 300);
    flush();
    console.error("Meta CAPI request failed:", err.message);
    return { ok: false, status: "FAILED", error: o.capi_error, event_id: eventId };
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
        const isOptimized = safeRel.startsWith("assets/optimized/");
        res.writeHead(200, {
          "Content-Type": mimeMap[ext] || "application/octet-stream",
          "Cache-Control": isOptimized ? "public, max-age=31536000, immutable" : "public, max-age=604800"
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
      const demoOn = isSocialDemoPreview(req);
      const h = loadHtml("index.html")
        .replace("<!--PIXEL-->", pixel())
        .replace("<!--TOP_OFFER_BAR-->", renderTopOfferBar(true, false))
        .replace("<!--BONUS2_UPPER-->", renderBonus2UpperCard(false))
        .replace("<!--BONUS2_HTML-->", renderBonus2Section(false))
        .replace("<!--BONUS2_FLAG-->", `<script>window.__SCC_BONUS2_ACTIVE__=true;window.__SCC_BONUS2_PREVIEW__=false;window.__SCC_DEMO_PREVIEW__=${demoOn ? "true" : "false"};</script>`);
      return sendHtml(req, res, h, {
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Set-Cookie": "scc_visited=1; Path=/; Max-Age=31536000; SameSite=Lax",
        "Pragma": "no-cache",
        "Expires": "0"
      });
    }

    // First-Time Visitor Lead Capture Page
    if ((m === "GET" || m === "HEAD") && (u === "/intro" || u === "/intro.html" || u === "/welcome")) {
      const h = loadHtml("intro.html").replace("<!--PIXEL-->", pixel());
      return sendHtml(req, res, h, { "Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache" });
    }

    // Purchase-Intention Selection Page
    if ((m === "GET" || m === "HEAD") && (u === "/intent" || u === "/intent.html")) {
      const h = loadHtml("intent.html").replace("<!--PIXEL-->", pixel());
      return sendHtml(req, res, h, { "Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache" });
    }

    // Dedicated Checkout Page
    if ((m === "GET" || m === "HEAD") && (u === "/checkout" || u === "/checkout.html" || u === "/payment")) {
      const h = loadHtml("checkout.html").replace("<!--PIXEL-->", pixel());
      return sendHtml(req, res, h, { "Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache" });
    }

    // Verified Payment Status & Ebook Access Page
    if ((m === "GET" || m === "HEAD") && (u === "/payment-status" || u === "/payment-status.html" || u === "/success")) {
      const h = loadHtml("payment-status.html").replace("<!--PIXEL-->", pixel());
      return sendHtml(req, res, h, { "Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache" });
    }

    // Legal & Policy Pages (with global Meta Pixel base code)
    if ((m === "GET" || m === "HEAD") && (u === "/privacy" || u === "/privacy.html" || u === "/privacy-policy")) {
      const h = loadHtml("privacy.html").replace("<!--PIXEL-->", pixel());
      return sendHtml(req, res, h, { "Cache-Control": "no-cache, no-store, must-revalidate" });
    }
    if ((m === "GET" || m === "HEAD") && (u === "/terms" || u === "/terms.html" || u === "/terms-and-conditions")) {
      const h = loadHtml("terms.html").replace("<!--PIXEL-->", pixel());
      return sendHtml(req, res, h, { "Cache-Control": "no-cache, no-store, must-revalidate" });
    }
    if ((m === "GET" || m === "HEAD") && (u === "/refund" || u === "/refund.html" || u === "/refund-policy" || u === "/delivery-policy")) {
      const h = loadHtml("refund.html").replace("<!--PIXEL-->", pixel());
      return sendHtml(req, res, h, { "Cache-Control": "no-cache, no-store, must-revalidate" });
    }

    if ((m === "GET" || m === "HEAD") && (u === "/admin" || u === "/admin.html")) {
      const h = loadHtml("admin.html");
      return sendHtml(req, res, h, { "Cache-Control": "no-cache, no-store, must-revalidate", "Pragma": "no-cache" });
    }

    // Public config endpoint - strictly removes private secrets; manual bank transfer only
    if (m === "GET" && u === "/api/config") {
      const cfg = Object.assign({}, db.config || DEFAULT_CONFIG);
      delete cfg.meta_access_token;
      delete cfg.meta_test_event_code;
      delete cfg.openai_ads_api_key;
      delete cfg.ebook_bonus2_url;
      delete cfg.bonus2_permission_ref;
      delete cfg.bonus2_permission_confirmed_at;
      cfg.bonus2_permission_confirmed = isBonus2Authorized();
      cfg.payment_method = "bank_transfer_whatsapp";
      cfg.support_email = clip(E.SUPPORT_EMAIL || "", 120);
      return send(res, 200, cfg, {
        "Cache-Control": "no-cache, no-store, must-revalidate",
        "Pragma": "no-cache",
        "Expires": "0"
      });
    }

    // Funnel, activity & time on page tracking endpoint
    if (m === "POST" && u === "/api/track") {
      if (limited("t" + I, 300, 6e4)) return send(res, 429, {});
      const b = await body(req);
      const validEvents = [
        "view", "view_content", "cta", "lead", "checkout", "wa",
        "time_on_page", "payment_instruction_viewed", "payment_submitted",
        "payment_confirmed", "download_access", "bonus_access",
        "lead_form_viewed", "lead_captured", "purchase_intent_selected",
        "checkout_initiated", "whatsapp_confirmation_clicked",
        "section_view", "scroll_depth", "form_start", "copy_account",
        "faq_open", "policy_click", "open_checkout", "check_status",
        "status_lookup", "checkout_page_view", "status_page_view"
      ];
      if (!validEvents.includes(b.n)) return send(res, 400, {});

      db.events.push({
        t: Date.now(),
        n: b.n,
        section: clip(b.section, 60) || "",
        label: clip(b.label, 120) || "",
        depth: Math.min(100, Math.max(0, +b.depth || 0)),
        src: clip(b.src, 60) || "direct",
        medium: clip(b.medium, 60) || "",
        camp: clip(b.camp, 100) || "",
        content: clip(b.content, 100) || "",
        term: clip(b.term, 100) || "",
        fbclid: clip(b.fbclid, 200) || "",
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

      if (lead.oai_capi_status !== "SENT") {
        const oaiEventId = lead.oai_capi_event_id || ("SCC-OAI-LEAD-" + lead.id);
        lead.oai_capi_event_id = oaiEventId;
        const oaiRes = await sendOpenAiEvent("lead_created", {
          id: oaiEventId,
          timestamp_ms: now,
          landing: lead.landing || "/",
          data: { type: "customer_action" }
        });
        lead.oai_capi_status = oaiRes.status;
        if (oaiRes.sent_at) lead.oai_capi_sent_at = oaiRes.sent_at;
        lead.oai_capi_error = oaiRes.error || "";
      }

      flush();
      const publicLead = Object.assign({}, lead);
      delete publicLead.oai_capi_error;
      return send(res, 200, { ok: true, lead_id: lead.id, lead: publicLead });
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
      const links = isVerifiedPaid ? getDeliveryLinks() : { main_url: "", bonus_url: "", bonus2_url: "", bonus2_authorized: false };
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
          delivery_links: (links.main_url || links.bonus_url || links.bonus2_url) ? links : null
        }
      });
    }

    // Development-Preview-Only Fictional Social Proof Feed (STRICTLY 404 in production)
    if (m === "GET" && u === "/api/demo-social-proof") {
      if (!isSocialDemoPreview(req)) {
        return send(res, 404, { ok: false, enabled: false, purchases: [], reviews: [] }, {
          "Cache-Control": "no-cache, no-store, must-revalidate"
        });
      }
      return send(res, 200, {
        ok: true,
        enabled: true,
        demo: true,
        purchases: DEMO_PURCHASES,
        reviews: DEMO_REVIEWS
      }, {
        "Cache-Control": "no-cache, no-store, must-revalidate"
      });
    }

    // Verified Recent Purchases Feed (ONLY real confirmed paid orders; strictly respects first-name display consent; zero PII exposed)
    if (m === "GET" && u === "/api/recent-purchases") {
      const verified = (db.orders || [])
        .filter(o => PAID.includes(o.status))
        .sort((a, b) => (b.confirmed || b.created || 0) - (a.confirmed || a.created || 0))
        .slice(0, 25)
        .map(o => {
          const allowName = o.social_proof_name_consent === true;
          const sp = splitName(o.first_name || o.name || "");
          const rawFirst = clip(o.first_name || sp.first, 32).split(/\s+/)[0] || "";
          const safeFirst = rawFirst.replace(/[^A-Za-zÀ-ÖØ-öø-ÿ'-]/g, "");
          return {
            id_hash: sha("scc-notif-" + o.id).slice(0, 16),
            consent_name: allowName && !!safeFirst,
            first_name: (allowName && safeFirst) ? safeFirst : null,
            amount: +o.amount || PRICE,
            confirmed_at: o.confirmed || o.created || null,
            product: "STOP CHASING CLIENTS"
          };
        });
      return send(res, 200, { ok: true, purchases: verified }, {
        "Cache-Control": "no-cache, no-store, must-revalidate"
      });
    }

    // Public Approved Customer Reviews (up to 20 real approved submissions; zero fake reviews)
    if (m === "GET" && u === "/api/reviews") {
      const approved = (db.reviews || [])
        .filter(r => r.status === "APPROVED")
        .sort((a, b) => (b.approved_at || b.created || 0) - (a.approved_at || a.created || 0))
        .slice(0, 20)
        .map(r => ({
          id: r.id,
          display_name: r.display_name || "Reader",
          text: r.text || "",
          rating: (typeof r.rating === "number" && r.rating >= 1 && r.rating <= 5) ? Math.round(r.rating) : null,
          verified_buyer: r.verified_buyer === true,
          created: r.created || null
        }));
      return send(res, 200, { ok: true, reviews: approved }, {
        "Cache-Control": "no-cache, no-store, must-revalidate"
      });
    }

    // Public Customer Review Submission (verified_buyer checked server-side; moderated before publishing)
    if (m === "POST" && u === "/api/reviews") {
      if (limited("rev_" + I, 10, 6e5)) return send(res, 429, { ok: false, error: "Too many submissions. Please try again later." });
      const b = await body(req);
      const text = clip(b.text, 600);
      if (text.length < 15) {
        return send(res, 400, { ok: false, error: "Please write at least 15 characters describing your experience." });
      }
      const isAnon = b.anonymous === true;
      const rawName = clip(b.display_name, 40).split(/\s+/)[0] || "";
      const displayName = isAnon ? "Verified Reader" : (rawName || "Reader");
      let rating = null;
      if (b.rating !== undefined && b.rating !== null && b.rating !== "") {
        const rn = Number(b.rating);
        if (!Number.isInteger(rn) || rn < 1 || rn > 5) {
          return send(res, 400, { ok: false, error: "Rating must be between 1 and 5." });
        }
        rating = rn;
      }
      const orderRef = clip(b.order_id, 50).toUpperCase();
      const matchedOrder = orderRef ? (db.orders || []).find(o => o.id === orderRef && PAID.includes(o.status)) : null;
      const rev = {
        id: "REV-" + crypto.randomBytes(4).toString("hex").toUpperCase(),
        display_name: (isAnon && !matchedOrder) ? "Reader" : displayName,
        anonymous: isAnon,
        text,
        rating,
        order_id: matchedOrder ? matchedOrder.id : (orderRef || ""),
        verified_buyer: !!matchedOrder,
        status: "PENDING",
        created: Date.now(),
        approved_at: null
      };
      db.reviews.push(rev);
      flush();
      return send(res, 200, {
        ok: true,
        review_id: rev.id,
        verified_buyer: rev.verified_buyer,
        message: "Thank you for sharing your feedback! Your review has been received and will appear after moderation."
      });
    }

    // Unauthenticated payment confirmation & legacy payment gateway routes disabled (Manual bank transfer + admin verification only)
    if (m === "POST" && (u === "/api/webhook/payment" || u === "/api/payments/verify")) {
      return send(res, 401, {
        ok: false,
        error: "Direct unverified payment confirmation is disabled. Orders are confirmed by the administrator after verifying the bank transfer."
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
        social_proof_name_consent: b.social_proof_name_consent === true,
        registered_at: regTime,
        amount: currentPrice,
        product,
        status: "PENDING_PAYMENT",
        delivery_status: "PENDING",
        created: now,
        confirmed: null,
        src: clip(lt.utm_source || b.src, 60) || "direct",
        fsrc: clip(ft.utm_source || b.fsrc, 60) || "direct",
        medium: clip(lt.utm_medium || b.medium, 60) || "",
        camp: clip(lt.utm_campaign || b.camp, 100) || "",
        content: clip(lt.utm_content || b.content, 100) || "",
        term: clip(lt.utm_term || b.term, 100) || "",
        fbclid,
        dev: devType,
        wa: false,
        wa_clicked_at: null,
        hear: clip(b.hear, 30),
        referrer: clip(b.referrer, 200),
        landing: clip(b.landing, 100),
        time_on_page: timeOnPage,
        payment_provider: "bank_transfer",
        purchase_fired: false,
        purchase_event_id: "",
        capi_status: "NOT_TRIGGERED",
        capi_attempts: 0,
        capi_sent_at: null,
        capi_error: "",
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
        return send(res, 200, {
          orders: db.orders,
          leads: db.leads,
          events: db.events,
          reviews: db.reviews,
          config: sanitizeAdminConfig(db.config)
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
        if (b.openai_ads_pixel_id !== undefined) db.config.openai_ads_pixel_id = clip(b.openai_ads_pixel_id, 60).replace(/[^A-Za-z0-9_-]/g, "");
        if (b.openai_ads_debug !== undefined) db.config.openai_ads_debug = !!b.openai_ads_debug;
        if (b.openai_ads_api_key !== undefined && String(b.openai_ads_api_key).trim()) {
          db.config.openai_ads_api_key = clip(b.openai_ads_api_key, 300);
        }
        if (b.bonus2_permission_confirmed !== undefined) {
          const prev = !!db.config.bonus2_permission_confirmed;
          db.config.bonus2_permission_confirmed = b.bonus2_permission_confirmed === true;
          if (db.config.bonus2_permission_confirmed && !prev) db.config.bonus2_permission_confirmed_at = Date.now();
          if (!db.config.bonus2_permission_confirmed) db.config.bonus2_permission_confirmed_at = null;
        }
        if (b.bonus2_permission_ref !== undefined) {
          db.config.bonus2_permission_ref = clip(b.bonus2_permission_ref, 200);
        }
        if (b.ebook_bonus2_url !== undefined) {
          const rawU = String(b.ebook_bonus2_url || "").trim();
          if (!rawU) db.config.ebook_bonus2_url = "";
          else if (/^https?:\/\//i.test(rawU)) db.config.ebook_bonus2_url = rawU.slice(0, 500);
          else return send(res, 400, { ok: false, error: "Bonus 2 PDF URL must start with https:// or http://" });
        }
        if (b.delivery) db.config.delivery = clip(b.delivery, 255);
        flush();
        return send(res, 200, { ok: 1, config: sanitizeAdminConfig(db.config) });
      }

      // Orders CSV Export (Excel-ready UTF-8 BOM)
      if (m === "GET" && u === "/api/admin/export.csv") {
        const headers = [
          "Order ID", "First Name", "Last Name", "Customer Name", "Email", "Phone", "Consent", "Registered At", "Amount", "Product", "Payment Method", "Payment Status", "Delivery Status",
          "Created At", "Payment Confirmed At", "Purchase Event ID", "CAPI Status", "CAPI Sent At", "Source", "First Source", "Campaign", "Ad/Content", "Medium", "Term", "Meta Click ID (fbclid)",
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
            o.amount, o.product, o.payment_provider || "bank_transfer", o.status, o.delivery_status || "PENDING",
            o.created ? new Date(o.created).toISOString() : "",
            o.confirmed ? new Date(o.confirmed).toISOString() : "",
            o.purchase_event_id || "", o.capi_status || "NOT_TRIGGERED",
            o.capi_sent_at ? new Date(o.capi_sent_at).toISOString() : "",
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

      // Website Activity & Section Tracking CSV Export (Excel-ready UTF-8 BOM)
      if (m === "GET" && u === "/api/admin/export-activity.csv") {
        const headers = [
          "Timestamp", "Event", "Section", "Label", "Scroll Depth (%)",
          "Source", "Medium", "Campaign", "Content", "Term", "Meta Click ID (fbclid)",
          "Device", "Time on Page (Seconds)"
        ];
        const q = v => {
          v = v == null ? "" : String(v);
          if (/^[=+\-@]/.test(v)) v = "'" + v;
          return '"' + v.replace(/"/g, '""') + '"';
        };
        const rows = (db.events || []).slice().reverse().map(e => [
          e.t ? new Date(e.t).toISOString() : "",
          e.n || "", e.section || "", e.label || "", e.depth || "",
          e.src || "direct", e.medium || "", e.camp || "", e.content || "", e.term || "", e.fbclid || "",
          e.dev || "", e.duration || 0
        ].map(q).join(","));
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": "attachment; filename=website-activity.csv"
        });
        return res.end("\uFEFF" + [headers.map(q).join(",")].concat(rows).join("\n"));
      }

      // Safely retry Meta CAPI Purchase event without duplicating order or event_id
      const pmRetryCapi = u.match(/^\/api\/admin\/orders\/([\w-]+)\/retry-capi$/);
      if (m === "POST" && pmRetryCapi) {
        const o = db.orders.find(x => x.id === pmRetryCapi[1]);
        if (!o) return send(res, 404, { ok: false, error: "Order not found" });
        if (!PAID.includes(o.status)) {
          return send(res, 400, { ok: false, error: "Order must be verified as PAID before sending a Purchase event." });
        }
        const result = await capi(o, { force: false });
        return send(res, result.ok ? 200 : 502, { ok: result.ok, capi: result, order: o });
      }

      // Update Order Status, Delivery Status, Notes
      const pmOrder = u.match(/^\/api\/admin\/orders\/([\w-]+)$/);
      if (m === "PATCH" && pmOrder) {
        const b = await body(req);
        const o = db.orders.find(x => x.id === pmOrder[1]);
        if (!o) return send(res, 404, { error: "Order not found" });

        let capiResult = null;
        if (b.status && STATUS.includes(b.status)) {
          if (PAID.includes(b.status)) {
            o.status = b.status;
            if (!o.confirmed) o.confirmed = Date.now();
            o.payment_provider = o.payment_provider || "bank_transfer";
            o.purchase_event_id = o.purchase_event_id || ("SCC-PURCHASE-" + o.id);
            if (!o.purchase_fired) {
              o.purchase_fired = true;
              o.capi_status = "PENDING";
              db.events.push({ t: Date.now(), n: "purchase", id: o.id, src: o.src, dev: o.dev });
              flush();
              capiResult = await capi(o); // Fire Meta Conversions API with deduplicated event_id
            }
            const l = db.leads.find(x => x.order_id === o.id || x.email === o.email);
            if (l) { l.status = "CONVERTED"; l.updated = Date.now(); }
          } else {
            o.status = b.status;
            if (b.status === "CANCELLED" || b.status === "REFUNDED") {
              const l = db.leads.find(x => x.order_id === o.id || x.email === o.email);
              if (l && l.status !== "CONVERTED") { l.status = "LOST"; l.updated = Date.now(); }
            }
          }
        }

        if (b.delivery_status && DELIVERY_STATUS.includes(b.delivery_status)) {
          o.delivery_status = b.delivery_status;
          if (b.delivery_status === "SENT" || b.delivery_status === "DELIVERED") {
            if (o.status === "PAYMENT_CONFIRMED") o.status = "ACCESS_SENT";
          }
        }

        if (b.notes !== undefined) o.notes = clip(b.notes, 500);
        if (typeof b.social_proof_name_consent === "boolean") {
          o.social_proof_name_consent = b.social_proof_name_consent;
        }

        flush();
        return send(res, 200, { ok: 1, order: o, capi: capiResult });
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

      // Moderate Customer Reviews (Approve / Reject / Delete)
      const pmRev = u.match(/^\/api\/admin\/reviews\/([\w-]+)$/);
      if (m === "PATCH" && pmRev) {
        const b = await body(req);
        const r = (db.reviews || []).find(x => x.id === pmRev[1]);
        if (!r) return send(res, 404, { ok: false, error: "Review not found" });
        if (b.status && REVIEW_STATUS.includes(b.status)) {
          r.status = b.status;
          r.approved_at = b.status === "APPROVED" ? Date.now() : null;
        }
        if (b.display_name !== undefined && String(b.display_name).trim()) {
          r.display_name = clip(b.display_name, 40);
        }
        flush();
        return send(res, 200, { ok: 1, review: r });
      }
      if (m === "DELETE" && pmRev) {
        const idx = (db.reviews || []).findIndex(x => x.id === pmRev[1]);
        if (idx === -1) return send(res, 404, { ok: false, error: "Review not found" });
        db.reviews.splice(idx, 1);
        flush();
        return send(res, 200, { ok: 1 });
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
