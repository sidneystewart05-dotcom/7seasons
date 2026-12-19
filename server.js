require("dotenv").config({ path: require("path").join(__dirname, ".env") });
const express    = require("express");
const Anthropic  = require("@anthropic-ai/sdk");
const bcrypt     = require("bcryptjs");
const jwt        = require("jsonwebtoken");
const cookieParser = require("cookie-parser");
const path       = require("path");
const crypto     = require("crypto");
const db         = require("./db");
const IAP        = require("./iap");

const {
  DOMAINS,
  buildDiscoveryPrompt,
  buildExtractionPrompt,
  buildMarriageModelPrompt,
  buildTrajectoryReportPrompt,
  buildSnapPrompt,
  buildSnapExtractionPrompt,
  buildArgumentSynthesisPrompt,
  DECISION_CATEGORIES,
  buildSmicPrompt,
  buildSmicExtractionPrompt,
  buildDecisionSynthesisPrompt,
  buildSeasonInferencePrompt,
  PREMARITAL_SESSIONS,
  buildPremaritalSessionPrompt,
  buildFinalInterviewBriefingPrompt,
  buildFinalInterviewSessionPrompt,
  ARGUMENT_QUESTIONS,
  buildArgumentQuestionnaireSynthesisPrompt,
  buildTalkItOutPrompt
} = require("./prompts");

const app      = express();
const PORT     = process.env.PORT || 3050;
const JWT_SECRET = process.env.JWT_SECRET || "7seasons-dev-secret-change-before-deploy";
if (process.env.NODE_ENV === "production" && !process.env.JWT_SECRET) {
  console.error("JWT_SECRET must be set in production");
  process.exit(1);
}
const anthropic  = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Express 4 doesn't catch rejected promises from async handlers: an unexpected
// throw (bad ID, DB hiccup) became an unhandled rejection that could take the
// whole server down. Route every handler's rejection to the error handler.
for (const method of ["get", "post", "put", "patch", "delete"]) {
  const original = app[method].bind(app);
  app[method] = (path, ...handlers) => handlers.length
    ? original(path, ...handlers.map(h => h.length >= 4 ? h : (req, res, next) => Promise.resolve(h(req, res, next)).catch(next)))
    : original(path);
}
app.disable("x-powered-by");
app.set("trust proxy", 1);

app.use(express.json({ limit: "200kb" }));
app.use(cookieParser());
// Legal and support pages carry the support address from the environment.
const fs = require("fs");
for (const page of ["privacy", "terms", "support"]) {
  app.get(`/${page}.html`, (req, res) => {
    const html = fs.readFileSync(path.join(__dirname, "public", `${page}.html`), "utf8")
      .replaceAll("{{SUPPORT_EMAIL}}", escapeHtml(process.env.SUPPORT_EMAIL || "support@truestorge.com"));
    res.type("html").send(html);
  });
}
app.use(express.static(path.join(__dirname, "public")));

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Bump when terms.html or privacy.html change materially: everyone is asked
// to agree again on their next visit.
const TERMS_VERSION = "2026-12-02";
const APP_URL = (process.env.APP_URL || "https://7seasons-production-fd66.up.railway.app").replace(/\/$/, "");

function sha256(s)     { return crypto.createHash("sha256").update(s).digest("hex"); }
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

async function sendEmail(to, subject, html) {
  if (!process.env.RESEND_API_KEY) throw new Error("RESEND_API_KEY not set");
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.FROM_EMAIL || "7 Seasons <noreply@mail.kinhq.app>", to, subject, html })
  });
  if (!r.ok) throw new Error(`Resend ${r.status}: ${await r.text()}`);
}

// Small in-memory limiter (one server instance). Keyed by IP, plus the
// signed-in person when there is one.
const rateHits = new Map();
function rateLimit(bucket, max, windowMs) {
  return (req, res, next) => {
    const key = `${bucket}:${req.ip}:${req.user?.individual_id || ""}`;
    const now = Date.now();
    const hits = (rateHits.get(key) || []).filter(t => now - t < windowMs);
    if (hits.length >= max) return res.status(429).json({ error: "Too many tries. Please wait a while and try again." });
    hits.push(now);
    rateHits.set(key, hits);
    next();
  };
}
setInterval(() => {
  const now = Date.now();
  for (const [k, hits] of rateHits) if (!hits.some(t => now - t < 24 * 60 * 60 * 1000)) rateHits.delete(k);
}, 60 * 60 * 1000).unref();

// A couple has full access when comped or while an Apple subscription is
// current. Three days' grace covers a renewal we haven't heard about yet.
const PREMIUM_GRACE_MS = 3 * 24 * 60 * 60 * 1000;
function isPremium(couple) {
  if (!couple) return false;
  if (couple.premium_comp) return true;
  return !!couple.premium_expires_at && new Date(couple.premium_expires_at).getTime() + PREMIUM_GRACE_MS > Date.now();
}

// Free before subscribing: the account itself, and the first discovery
// conversation (domain 0). Everything else needs the couple's subscription.
function freeWithoutSubscription(req) {
  const p = req.baseUrl + req.path;
  if (/^\/api\/(auth|account|iap)\//.test(p)) return true;
  if (/^\/api\/me\/[^/]+$/.test(p) || p === "/api/bio" || p === "/api/time") return true;
  if (/^\/api\/conversation\/[^/]+\/0$/.test(p)) return true;
  if ((p === "/api/chat" || p === "/api/domain/complete") && Number(req.body?.domain_index) === 0) return true;
  return false;
}

function generateId()         { return crypto.randomUUID(); }
function generateInviteCode() { return crypto.randomBytes(3).toString("hex").toUpperCase(); }

// Every "Output ONLY valid JSON" prompt still occasionally gets a hedge
// sentence prepended ("I notice the profile is limited, so..." / "The
// provided conversation..."), especially from thinner test data. Strip
// markdown fences, then isolate the outermost {...} or [...] block instead
// of assuming the whole string is JSON, so one stray sentence doesn't crash
// the whole request.
function extractJSON(text) {
  if (!text) throw new Error("Empty response from model");
  let cleaned = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const start = cleaned.search(/[{\[]/);
  if (start > 0) {
    const closer = cleaned[start] === "{" ? "}" : "]";
    const end = cleaned.lastIndexOf(closer);
    if (end > start) cleaned = cleaned.slice(start, end + 1);
  }
  try { return JSON.parse(cleaned); }
  catch { return JSON.parse(escapeControlCharsInStrings(cleaned)); }
}
// Models sometimes put raw newlines/tabs inside long JSON string values,
// which JSON.parse rejects ("Bad control character in string literal").
function escapeControlCharsInStrings(s) {
  let out = "", inString = false, escaped = false;
  for (const ch of s) {
    if (inString) {
      if (escaped) { escaped = false; out += ch; continue; }
      if (ch === "\\") { escaped = true; out += ch; continue; }
      if (ch === '"') { inString = false; out += ch; continue; }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : "\\u" + code.toString(16).padStart(4, "0");
        continue;
      }
      out += ch;
    } else {
      if (ch === '"') inString = true;
      out += ch;
    }
  }
  return out;
}
// Ask Claude for a JSON object, retrying when the reply is cut off by
// max_tokens or doesn't parse. Long outputs (the marriage model grew once the
// Final Interview transcript joined its prompt) occasionally come back
// malformed, and a single failure used to kill report generation outright.
async function createJSON(params, attempts = 2) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    const response = await anthropic.messages.create(params);
    const text = response.content.filter(b => b.type === "text").map(b => b.text).join("");
    if (response.stop_reason === "max_tokens") {
      lastErr = new Error(`Model output hit max_tokens (${params.max_tokens})`);
    } else {
      try { return extractJSON(text); } catch (err) { lastErr = err; }
    }
    console.error(`createJSON attempt ${i}/${attempts} failed:`, lastErr.message);
  }
  throw lastErr;
}
function messagesToText(msgs) { return msgs.map(m => `${m.role === "user" ? "Person" : "Seven"}: ${m.content}`).join("\n\n"); }

// Mirrors the [B]/SEASONS: parsing done client-side in onboarding.html,
// so "what Seven noticed" can be reconstructed from saved conversation text.
function parseAssistantInsight(text) {
  const bMatch = text.match(/\[B\]([\s\S]*?)(?=\[A\]|\[C\]|$)/);
  if (!bMatch) return null;
  const raw = bMatch[1].trim();
  if (!raw) return null;

  const seasonMatch = raw.match(/SEASONS:\s*(.+)$/m);
  const seasonTags = [];
  if (seasonMatch) {
    const parts = seasonMatch[1].split(/,\s*(?=\d)/);
    for (const part of parts) {
      const numMatch = part.match(/(\d)/);
      if (!numMatch) continue;
      const num = parseInt(numMatch[1]);
      if (num < 1 || num > 7) continue;
      const noteMatch = part.match(/\(([^)]+)\)/);
      const note = noteMatch ? noteMatch[1] : "";
      const impact = note.toLowerCase().includes("strength") ? "strength" : "risk";
      seasonTags.push({ num, note, impact });
    }
  }

  const text_ = raw.replace(/\n?SEASONS:\s*.+$/m, "").trim();
  if (!text_) return null;
  return { text: text_, season_tags: seasonTags };
}

async function getAllInsightsForIndividual(individualId) {
  const convs = await db.getAll(
    "SELECT * FROM conversations WHERE individual_id = $1 ORDER BY domain_index ASC",
    [individualId]
  );
  const sharedRows = await db.getAll(
    "SELECT insight_text, domain_index FROM shared_insights WHERE shared_by = $1",
    [individualId]
  );
  const sharedKeys = new Set(sharedRows.map(s => `${s.domain_index}::${s.insight_text}`));

  const insights = [];
  for (const conv of convs) {
    const messages = JSON.parse(conv.messages || "[]");
    let lastUserMessage = "";
    let seq = 0;
    for (const m of messages) {
      if (m.role === "user") { lastUserMessage = m.content; continue; }
      const parsed = parseAssistantInsight(m.content);
      if (!parsed) continue;
      insights.push({
        id: `${conv.domain_index}-${seq++}`,
        domain_index: conv.domain_index,
        domain_name: DOMAINS[conv.domain_index]?.name || "Unknown Topic",
        text: parsed.text,
        season_tags: parsed.season_tags,
        user_context: lastUserMessage,
        shared: sharedKeys.has(`${conv.domain_index}::${parsed.text}`)
      });
    }
  }
  return insights;
}

// Formats a person's saved MOC Board (their own + the couple's shared board)
// into text Seven can reference by name during the M step of SMIC, instead
// of talking about counselors in the abstract.
async function getMocSummaryForIndividual(coupleId, individualId) {
  const rows = await db.getAll(
    "SELECT owner_key, category, name, notes FROM moc_board_entries WHERE couple_id = $1 AND owner_key IN ($2, 'shared') AND name != ''",
    [coupleId, individualId]
  );
  if (!rows.length) {
    return "This person hasn't filled in their MOC Board yet. Don't assume they have no one — ask who they'd actually turn to in each relevant area (spiritual, financial, relational, professional) as part of this step.";
  }
  const byCategory = {};
  for (const r of rows) {
    (byCategory[r.category] = byCategory[r.category] || []).push(r);
  }
  const lines = Object.entries(byCategory).map(([cat, entries]) => {
    const names = entries.map(e => e.name + (e.notes ? ` (${e.notes})` : "")).join(", ");
    return `- ${cat}: ${names}`;
  });
  return `Here is this person's MOC Board (trusted counselors already on file):\n${lines.join("\n")}`;
}

async function getOrCreateConversation(individualId, domainIndex) {
  let conv = await db.getOne(
    "SELECT * FROM conversations WHERE individual_id = $1 AND domain_index = $2",
    [individualId, domainIndex]
  );
  if (!conv) {
    await db.run(
      "INSERT INTO conversations (individual_id, domain_index, messages) VALUES ($1, $2, $3)",
      [individualId, domainIndex, "[]"]
    );
    conv = await db.getOne(
      "SELECT * FROM conversations WHERE individual_id = $1 AND domain_index = $2",
      [individualId, domainIndex]
    );
  }
  return conv;
}

// ─── Auth Middleware ───────────────────────────────────────────────────────────

function requireAuth(req, res, next) {
  const token = req.cookies?.token;
  if (!token) return res.status(401).json({ error: "Not authenticated" });
  try { req.user = jwt.verify(token, JWT_SECRET); }
  catch { return res.status(401).json({ error: "Session expired — please log in again" }); }
  next();
}

// Every /api route except the few below needs a session, and may only touch
// the signed-in person's own data or their couple's. Before this, most routes
// trusted whatever individual_id/couple_id the page sent, so anyone holding an
// ID (or an invite code + first name) could read a spouse's private answers.
const PUBLIC_API = new Set([
  "/api/auth/register", "/api/auth/login", "/api/auth/logout",
  "/api/auth/forgot", "/api/auth/reset",
  "/api/iap/apple-notifications"
]);
function forbid(res) { return res.status(403).json({ error: "You don't have access to that." }); }

app.use("/api", (req, res, next) => {
  if (PUBLIC_API.has(req.baseUrl + req.path)) return next();
  requireAuth(req, res, async () => {
    try {
      // A deleted account's cookie must stop working immediately.
      const me = await db.getOne("SELECT id, couple_id FROM individuals WHERE id = $1", [req.user.individual_id]);
      if (!me) { res.clearCookie("token"); return res.status(401).json({ error: "Please sign in again." }); }
      req.user.couple_id = me.couple_id;
      const b = req.body || {}, q = req.query || {};
      for (const v of [b.individual_id, q.individual_id, q.viewer_id]) {
        if (v !== undefined && v !== me.id) return forbid(res);
      }
      if (b.couple_id !== undefined && b.couple_id !== me.couple_id) return forbid(res);
      if (b.argument_id !== undefined && !(await ownsRow("arguments", b.argument_id, me.couple_id))) return forbid(res);
      if (b.decision_id !== undefined && !(await ownsRow("decisions", b.decision_id, me.couple_id))) return forbid(res);
      if (!freeWithoutSubscription(req)) {
        const couple = await db.getOne("SELECT premium_comp, premium_expires_at FROM couples WHERE id = $1", [me.couple_id]);
        if (!isPremium(couple)) return res.status(402).json({ paywall: true, error: "Subscribe to keep going with 7 Seasons." });
      }
      if (req.method !== "GET") return aiLimit(req, res, next);
      next();
    } catch (err) { next(err); }
  });
});

// Most POSTs call Claude, so cap how fast one person can spend on them.
const aiLimit = rateLimit("post", 300, 60 * 60 * 1000);

async function ownsRow(table, id, coupleId) {
  const row = await db.getOne(`SELECT couple_id FROM ${table} WHERE id = $1`, [id]);
  return !!row && row.couple_id === coupleId;
}
function guardParam(check) {
  return async (req, res, next, v) => {
    try { (await check(req, v)) ? next() : forbid(res); } catch (e) { next(e); }
  };
}
app.param("individual_id", guardParam((req, v) => v === req.user?.individual_id));
app.param("couple_id",     guardParam((req, v) => v === req.user?.couple_id));
app.param("owner_key",     guardParam((req, v) => v === "shared" || v === req.user?.individual_id));
app.param("argument_id",   guardParam((req, v) => ownsRow("arguments", v, req.user?.couple_id)));
app.param("decision_id",   guardParam((req, v) => ownsRow("decisions", v, req.user?.couple_id)));
// ":id" is a couple ID under /api/couple and a shared-insight ID under /api/insights.
app.param("id", guardParam((req, v) => {
  if (req.path.startsWith("/api/couple/"))   return v === req.user?.couple_id;
  if (req.path.startsWith("/api/insights/")) return ownsRow("shared_insights", v, req.user?.couple_id);
  return false;
}));

function setAuthCookie(res, payload) {
  const token = jwt.sign(payload, JWT_SECRET, { expiresIn: "30d" });
  res.cookie("token", token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 30 * 24 * 60 * 60 * 1000
  });
}

// ─── Auth Routes ──────────────────────────────────────────────────────────────

app.post("/api/auth/register", rateLimit("register", 10, 60 * 60 * 1000), async (req, res) => {
  const { name, email, password, invite_code, accept_terms } = req.body;
  if (!name?.trim())  return res.status(400).json({ error: "Name is required." });
  if (!email?.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return res.status(400).json({ error: "Please enter a valid email." });
  if (!password || password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  if (accept_terms !== true) return res.status(400).json({ error: "Please read and agree to the Terms and Privacy Policy to continue." });

  const normalizedEmail = email.toLowerCase().trim();
  const existing = await db.getOne("SELECT id FROM individuals WHERE email = $1", [normalizedEmail]);
  if (existing) return res.status(400).json({ error: "An account with this email already exists." });

  const password_hash = await bcrypt.hash(password, 10);
  let individual_id, couple_id, invite_code_out;

  try {
    if (invite_code) {
      const couple = await db.getOne("SELECT * FROM couples WHERE invite_code = $1", [invite_code.toUpperCase()]);
      if (!couple) return res.status(404).json({ error: "Invite code not found." });
      const members = await db.getAll("SELECT id FROM individuals WHERE couple_id = $1", [couple.id]);
      if (members.length >= 2) return res.status(400).json({ error: "This couple already has two members." });

      individual_id   = generateId();
      couple_id       = couple.id;
      invite_code_out = couple.invite_code;
      await db.run(
        "INSERT INTO individuals (id, couple_id, role, name, email, password_hash) VALUES ($1,$2,$3,$4,$5,$6)",
        [individual_id, couple_id, "spouse2", name.trim(), normalizedEmail, password_hash]
      );
      await db.run("UPDATE couples SET status = 'both_joined' WHERE id = $1", [couple_id]);
    } else {
      couple_id     = generateId();
      individual_id = generateId();
      let code;
      for (let i = 0; i < 10; i++) {
        const c = generateInviteCode();
        const exists = await db.getOne("SELECT id FROM couples WHERE invite_code = $1", [c]);
        if (!exists) { code = c; break; }
      }
      if (!code) return res.status(500).json({ error: "Could not generate invite code." });

      const track = req.body.couple_track === "premarital" ? "premarital" : "standard";
      await db.run("INSERT INTO couples (id, invite_code, couple_track) VALUES ($1,$2,$3)", [couple_id, code, track]);
      await db.run(
        "INSERT INTO individuals (id, couple_id, role, name, email, password_hash) VALUES ($1,$2,$3,$4,$5,$6)",
        [individual_id, couple_id, "spouse1", name.trim(), normalizedEmail, password_hash]
      );
      invite_code_out = code;
    }
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }

  await db.run("UPDATE individuals SET terms_version = $1, terms_accepted_at = NOW() WHERE id = $2", [TERMS_VERSION, individual_id]);
  const finalCouple = await db.getOne("SELECT * FROM couples WHERE id = $1", [couple_id]);
  setAuthCookie(res, { individual_id, couple_id, name: name.trim() });
  res.json({ individual_id, couple_id, invite_code: invite_code_out, name: name.trim(), couple_track: finalCouple?.couple_track || "standard" });
});

app.post("/api/auth/login", rateLimit("login", 10, 15 * 60 * 1000), async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: "Email and password required." });

  const individual = await db.getOne("SELECT * FROM individuals WHERE email = $1", [email.toLowerCase().trim()]);
  if (!individual || !individual.password_hash) return res.status(401).json({ error: "Invalid email or password." });

  const valid = await bcrypt.compare(password, individual.password_hash);
  if (!valid) return res.status(401).json({ error: "Invalid email or password." });

  setAuthCookie(res, { individual_id: individual.id, couple_id: individual.couple_id, name: individual.name });
  res.json({ individual_id: individual.id, couple_id: individual.couple_id, name: individual.name });
});

app.get("/api/auth/me", async (req, res) => {
  const me = await db.getOne("SELECT id, couple_id, name, email, terms_version FROM individuals WHERE id = $1", [req.user.individual_id]);
  const couple = await db.getOne("SELECT * FROM couples WHERE id = $1", [me.couple_id]);
  res.json({
    individual_id: me.id, couple_id: me.couple_id, name: me.name, email: me.email,
    terms_ok: me.terms_version === TERMS_VERSION,
    premium: isPremium(couple),
    premium_source: couple.premium_comp ? "comp" : (couple.premium_original_txn ? "apple" : null),
    premium_expires_at: couple.premium_expires_at,
    product_id: IAP.PRODUCT_ID
  });
});

// ─── Account: consent, password reset, deletion ──────────────────────────────

app.post("/api/account/accept-terms", async (req, res) => {
  if (req.body.accept_terms !== true) return res.status(400).json({ error: "Please agree to continue." });
  await db.run("UPDATE individuals SET terms_version = $1, terms_accepted_at = NOW() WHERE id = $2", [TERMS_VERSION, req.user.individual_id]);
  res.json({ success: true });
});

// Always answers the same way so the form can't be used to find out who has an account.
app.post("/api/auth/forgot", rateLimit("forgot", 5, 60 * 60 * 1000), async (req, res) => {
  const email = String(req.body.email || "").toLowerCase().trim();
  const person = email && await db.getOne("SELECT id, name FROM individuals WHERE email = $1", [email]);
  if (person) {
    const token = crypto.randomBytes(32).toString("base64url");
    await db.run(
      "INSERT INTO password_resets (token_hash, individual_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '1 hour')",
      [sha256(token), person.id]
    );
    const link = `${APP_URL}/reset.html?token=${token}`;
    try {
      await sendEmail(email, "Reset your 7 Seasons password",
        `<p>Hi ${escapeHtml(person.name)},</p>
         <p>Someone asked to reset the password for your 7 Seasons account. If that was you, tap the link below. It works for one hour.</p>
         <p><a href="${link}">Choose a new password</a></p>
         <p>If you didn't ask for this, you can ignore this email. Your password won't change.</p>`);
    } catch (err) { console.error("Reset email failed:", err.message); }
  }
  res.json({ success: true, message: "If that email has an account, a reset link is on its way." });
});

app.post("/api/auth/reset", rateLimit("reset", 10, 60 * 60 * 1000), async (req, res) => {
  const { token, password } = req.body;
  if (!password || password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters." });
  const row = await db.getOne(
    "SELECT * FROM password_resets WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()",
    [sha256(String(token || ""))]
  );
  if (!row) return res.status(400).json({ error: "This reset link has expired or was already used. Ask for a new one." });
  await db.run("UPDATE individuals SET password_hash = $1 WHERE id = $2", [await bcrypt.hash(password, 10), row.individual_id]);
  await db.run("UPDATE password_resets SET used_at = NOW() WHERE individual_id = $1 AND used_at IS NULL", [row.individual_id]);
  res.json({ success: true });
});

// Deletes this person and everything they wrote. Joint material that mixes
// both spouses' words (report, Final Interview, arguments, decisions,
// premarital sessions) goes too; couple-owned records (timeline, shared MOC
// board) stay with the remaining spouse. If nobody is left, the couple goes.
app.post("/api/account/delete", rateLimit("delete", 5, 60 * 60 * 1000), async (req, res) => {
  const me = await db.getOne("SELECT * FROM individuals WHERE id = $1", [req.user.individual_id]);
  if (!me.password_hash || !(await bcrypt.compare(String(req.body.password || ""), me.password_hash)))
    return res.status(401).json({ error: "That password isn't right." });

  const coupleId = me.couple_id;
  await db.transaction(async (c) => {
    const q = (sql, params) => c.query(sql, params);
    await q("DELETE FROM conversations WHERE individual_id = $1", [me.id]);
    await q("DELETE FROM daily_checkins WHERE individual_id = $1", [me.id]);
    await q("DELETE FROM moc_board_entries WHERE couple_id = $1 AND owner_key = $2", [coupleId, me.id]);
    await q("DELETE FROM shared_insights WHERE shared_by = $1", [me.id]);
    await q("DELETE FROM password_resets WHERE individual_id = $1", [me.id]);

    await q("DELETE FROM argument_synthesis WHERE argument_id IN (SELECT id FROM arguments WHERE couple_id = $1)", [coupleId]);
    await q("DELETE FROM argument_responses WHERE argument_id IN (SELECT id FROM arguments WHERE couple_id = $1)", [coupleId]);
    await q("DELETE FROM arguments WHERE couple_id = $1", [coupleId]);
    await q("DELETE FROM decision_synthesis WHERE decision_id IN (SELECT id FROM decisions WHERE couple_id = $1)", [coupleId]);
    await q("DELETE FROM decision_responses WHERE decision_id IN (SELECT id FROM decisions WHERE couple_id = $1)", [coupleId]);
    await q("DELETE FROM decisions WHERE couple_id = $1", [coupleId]);
    await q("DELETE FROM marriage_models WHERE couple_id = $1", [coupleId]);
    await q("DELETE FROM final_interviews WHERE couple_id = $1", [coupleId]);
    await q("DELETE FROM premarital_sessions WHERE couple_id = $1", [coupleId]);

    await q("DELETE FROM individuals WHERE id = $1", [me.id]);
    const left = await q("SELECT id FROM individuals WHERE couple_id = $1", [coupleId]);
    if (!left.rows.length) {
      await q("DELETE FROM timeline_entries WHERE couple_id = $1", [coupleId]);
      await q("DELETE FROM moc_board_entries WHERE couple_id = $1", [coupleId]);
      await q("DELETE FROM shared_insights WHERE couple_id = $1", [coupleId]);
      await q("DELETE FROM daily_checkins WHERE couple_id = $1", [coupleId]);
      await q("DELETE FROM couples WHERE id = $1", [coupleId]);
    } else {
      await q("UPDATE couples SET status = 'waiting_partner' WHERE id = $1", [coupleId]);
      await q("UPDATE individuals SET role = 'spouse1' WHERE couple_id = $1", [coupleId]);
    }
  });
  res.clearCookie("token");
  res.json({ success: true });
});

// ─── Subscription (Apple In-App Purchase, one per couple) ─────────────────────

// The app sends every StoreKit 2 transaction it sees (after a purchase, a
// restore, or on launch). A verified, unexpired one unlocks the whole couple.
app.post("/api/iap/sync", rateLimit("iap", 30, 60 * 60 * 1000), async (req, res) => {
  const list = Array.isArray(req.body.transactions) ? req.body.transactions.slice(0, 20) : [];
  let applied = 0;
  for (const jws of list) {
    let t;
    try { t = IAP.parseTransaction(jws); } catch (err) { console.warn("IAP sync rejected:", err.message); continue; }
    await applyTransaction(t, req.user.couple_id);
    applied++;
  }
  const couple = await db.getOne("SELECT * FROM couples WHERE id = $1", [req.user.couple_id]);
  res.json({ applied, premium: isPremium(couple), premium_expires_at: couple.premium_expires_at });
});

// App Store Server Notifications V2: renewals, cancellations, refunds.
app.post("/api/iap/apple-notifications", async (req, res) => {
  try {
    const note = IAP.verifyAppleJWS(req.body.signedPayload);
    const info = note.data?.signedTransactionInfo;
    if (info) {
      const t = IAP.parseTransaction(info);
      await applyTransaction(t, null);
      console.log(`Apple notification ${note.notificationType}${note.subtype ? "/" + note.subtype : ""} for ${t.originalTransactionId}`);
    }
    res.sendStatus(200);
  } catch (err) {
    console.error("Apple notification rejected:", err.message);
    res.sendStatus(400);
  }
});

// coupleId is the signed-in couple for an in-app sync, or null for a server
// notification (then the subscription is matched by its original transaction).
// One Apple subscription covers one couple: restoring it on another couple's
// account moves it there.
async function applyTransaction(t, coupleId) {
  const expires = t.revoked ? new Date(0) : t.expiresAt;
  if (!coupleId) {
    await db.run(
      "UPDATE couples SET premium_expires_at = $1, premium_environment = $2 WHERE premium_original_txn = $3",
      [expires, t.environment, t.originalTransactionId]
    );
    return;
  }
  await db.run(
    "UPDATE couples SET premium_original_txn = NULL, premium_expires_at = NULL WHERE premium_original_txn = $1 AND id <> $2",
    [t.originalTransactionId, coupleId]
  );
  // Transactions can arrive out of order (an old renewal after a newer one),
  // so only a refund may shorten an expiry this subscription already has.
  await db.run(
    `UPDATE couples SET premium_original_txn = $1, premium_environment = $2,
       premium_expires_at = CASE
         WHEN NOT $5::boolean AND premium_original_txn = $1 AND premium_expires_at > $3::timestamptz THEN premium_expires_at
         ELSE $3::timestamptz END
     WHERE id = $4`,
    [t.originalTransactionId, t.environment, expires, coupleId, t.revoked]
  );
}
app.post("/api/auth/logout", (req, res) => { res.clearCookie("token"); res.json({ success: true }); });

// ─── Couple / Individual ──────────────────────────────────────────────────────

app.get("/api/me/:individual_id", async (req, res) => {
  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [req.params.individual_id]);
  if (!individual) return res.status(404).json({ error: "Not found" });

  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [individual.couple_id]);
  const partner  = members.find(m => m.id !== individual.id);
  const couple   = await db.getOne("SELECT * FROM couples WHERE id = $1", [individual.couple_id]);
  const finalInterview = await db.getOne("SELECT completed FROM final_interviews WHERE couple_id = $1", [individual.couple_id]);

  res.json({
    id: individual.id, name: individual.name, role: individual.role,
    couple_id: individual.couple_id, invite_code: couple.invite_code,
    current_domain: individual.current_domain,
    onboarding_complete: !!individual.onboarding_complete,
    bio_complete: !!individual.bio_complete,
    bio: JSON.parse(individual.bio || "{}"),
    dimensions: JSON.parse(individual.dimensions || "{}"),
    domain_summaries: JSON.parse(individual.domain_summaries || "{}"),
    domains_total: DOMAINS.length,
    total_time_seconds: individual.total_time_seconds || 0,
    partner: partner ? { id: partner.id, name: partner.name, onboarding_complete: !!partner.onboarding_complete, current_domain: partner.current_domain || 0 } : null,
    both_complete: partner ? (!!individual.onboarding_complete && !!partner.onboarding_complete) : false,
    couple_track: couple.couple_track || "standard",
    final_interview_completed: !!(finalInterview && finalInterview.completed)
  });
});

app.post("/api/bio", async (req, res) => {
  const { individual_id, bio } = req.body;
  if (!individual_id) return res.status(400).json({ error: "individual_id required" });

  const individual = await db.getOne("SELECT id FROM individuals WHERE id = $1", [individual_id]);
  if (!individual) return res.status(404).json({ error: "Individual not found" });

  await db.run(
    "UPDATE individuals SET bio = $1, bio_complete = 1 WHERE id = $2",
    [JSON.stringify(bio || {}), individual_id]
  );
  res.json({ success: true });
});

app.post("/api/time", async (req, res) => {
  const { individual_id, delta_seconds } = req.body;
  const delta = parseInt(delta_seconds, 10);
  if (!individual_id || !Number.isFinite(delta) || delta <= 0)
    return res.status(400).json({ error: "individual_id and a positive delta_seconds required" });

  const row = await db.getOne(
    "UPDATE individuals SET total_time_seconds = total_time_seconds + $1 WHERE id = $2 RETURNING total_time_seconds",
    [delta, individual_id]
  );
  if (!row) return res.status(404).json({ error: "Individual not found" });
  res.json({ total_time_seconds: row.total_time_seconds });
});

// ─── Discovery Conversation ───────────────────────────────────────────────────

app.get("/api/conversation/:individual_id/:domain_index", async (req, res) => {
  const conv = await db.getOne(
    "SELECT * FROM conversations WHERE individual_id = $1 AND domain_index = $2",
    [req.params.individual_id, parseInt(req.params.domain_index)]
  );
  if (!conv) return res.json({ messages: [], completed: false });
  res.json({ messages: JSON.parse(conv.messages || "[]"), completed: !!conv.completed });
});

app.post("/api/chat", async (req, res) => {
  const { individual_id, domain_index, message } = req.body;
  if (!individual_id || domain_index === undefined || !message?.trim())
    return res.status(400).json({ error: "individual_id, domain_index, and message required" });

  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [individual_id]);
  if (!individual) return res.status(404).json({ error: "Individual not found" });

  const conv    = await getOrCreateConversation(individual_id, domain_index);
  const history = JSON.parse(conv.messages || "[]");
  const isStart = message.trim() === "__START__";

  const messagesToSend = isStart
    ? [{ role: "user", content: "Please begin." }]
    : [...history, { role: "user", content: message.trim() }];

  if (!isStart) history.push({ role: "user", content: message.trim() });

  const couple          = await db.getOne("SELECT * FROM couples WHERE id = $1", [individual.couple_id]);
  const discContext     = couple?.couple_track === "premarital" ? "premarital" : "standard";
  const assistantCount  = history.filter(m => m.role === "assistant").length;
  const includeSynthesis = assistantCount > 0 && (assistantCount + 1) % 3 === 0;
  const bio             = JSON.parse(individual.bio || "{}");
  const systemPrompt    = buildDiscoveryPrompt(individual.name, domain_index, discContext, includeSynthesis, bio);

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  let fullResponse = "";
  try {
    const stream = anthropic.messages.stream({
      model: "claude-sonnet-4-6", max_tokens: 1024,
      system: systemPrompt, messages: messagesToSend
    });
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        fullResponse += event.delta.text;
        res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
      }
    }
    history.push({ role: "assistant", content: fullResponse });
    await db.run(
      "UPDATE conversations SET messages = $1, updated_at = NOW() WHERE id = $2",
      [JSON.stringify(history), conv.id]
    );
    res.write("data: [DONE]\n\n");
    res.end();
  } catch (err) {
    console.error("Chat error:", err.message);
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
    res.end();
  }
});

app.post("/api/domain/complete", async (req, res) => {
  const { individual_id, domain_index } = req.body;

  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [individual_id]);
  if (!individual) return res.status(404).json({ error: "Individual not found" });

  const conv = await db.getOne(
    "SELECT * FROM conversations WHERE individual_id = $1 AND domain_index = $2",
    [individual_id, domain_index]
  );
  if (!conv) return res.status(400).json({ error: "No conversation found for this domain" });

  await db.run("UPDATE conversations SET completed = 1, updated_at = NOW() WHERE id = $1", [conv.id]);

  const domain = DOMAINS[domain_index];
  const messages = JSON.parse(conv.messages || "[]");

  let extractedData = { dimensions: {}, domain_summary: "", themes: [] };
  try {
    const extraction = await anthropic.messages.create({
      model: "claude-sonnet-4-6", max_tokens: 1024,
      messages: [{ role: "user", content: buildExtractionPrompt(individual.name, domain, messagesToText(messages)) }]
    });
    extractedData = extractJSON(extraction.content[0].text);
  } catch (err) { console.error("Extraction error:", err.message); }

  const updatedDimensions  = { ...JSON.parse(individual.dimensions || "{}"), ...extractedData.dimensions };
  const existingSummaries  = JSON.parse(individual.domain_summaries || "{}");
  existingSummaries[domain.key] = { summary: extractedData.domain_summary, themes: extractedData.themes };

  const nextDomain   = domain_index + 1;
  const isLastDomain = nextDomain >= DOMAINS.length;

  await db.run(
    "UPDATE individuals SET dimensions = $1, domain_summaries = $2, current_domain = $3, onboarding_complete = $4 WHERE id = $5",
    [JSON.stringify(updatedDimensions), JSON.stringify(existingSummaries),
     isLastDomain ? domain_index : nextDomain, isLastDomain ? 1 : 0, individual_id]
  );

  res.json({ domain_summary: extractedData.domain_summary, themes: extractedData.themes, next_domain: isLastDomain ? null : nextDomain, onboarding_complete: isLastDomain });
});

// ─── Marriage Model & Report ──────────────────────────────────────────────────

app.post("/api/couple/generate-report", async (req, res) => {
  const { couple_id } = req.body;
  // Two long Opus calls per run: once a day is plenty.
  const recent = await db.getOne("SELECT generated_at FROM marriage_models WHERE couple_id = $1 AND generated_at > NOW() - INTERVAL '1 day'", [couple_id]);
  if (recent) return res.status(429).json({ error: "Your report was generated in the last day. You can regenerate it tomorrow." });
  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [couple_id]);
  if (members.length < 2 || !members.every(m => m.onboarding_complete))
    return res.status(400).json({ error: "Both spouses must complete onboarding first" });

  const finalInterviewRow = await db.getOne("SELECT * FROM final_interviews WHERE couple_id = $1", [couple_id]);
  if (!finalInterviewRow || !finalInterviewRow.completed)
    return res.status(400).json({ error: "Complete your Final Interview together before generating your report" });

  const [s1, s2] = members;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  try {
    res.write(`data: ${JSON.stringify({ status: "Building marriage model..." })}\n\n`);
    const s1Profile = { name: s1.name, dimensions: JSON.parse(s1.dimensions || "{}"), domain_summaries: JSON.parse(s1.domain_summaries || "{}") };
    const s2Profile = { name: s2.name, dimensions: JSON.parse(s2.dimensions || "{}"), domain_summaries: JSON.parse(s2.domain_summaries || "{}") };
    const finalInterviewSummary = {
      briefing: JSON.parse(finalInterviewRow.briefing || "{}"),
      transcript_text: messagesToText(JSON.parse(finalInterviewRow.messages || "[]"))
    };

    const marriageModel = await createJSON({
      model: "claude-opus-4-8", max_tokens: 10000,
      messages: [{ role: "user", content: buildMarriageModelPrompt(s1.name, s2.name, s1Profile, s2Profile, finalInterviewSummary) }]
    });

    res.write(`data: ${JSON.stringify({ status: "Generating trajectory report..." })}\n\n`);
    const trajectoryReport = await createJSON({
      model: "claude-opus-4-8", max_tokens: 16000,
      messages: [{ role: "user", content: buildTrajectoryReportPrompt(s1.name, s2.name, marriageModel) }]
    });

    await db.run(
      `INSERT INTO marriage_models (couple_id, model, report, generated_at) VALUES ($1,$2,$3,NOW())
       ON CONFLICT(couple_id) DO UPDATE SET model=EXCLUDED.model, report=EXCLUDED.report, generated_at=EXCLUDED.generated_at`,
      [couple_id, JSON.stringify(marriageModel), JSON.stringify(trajectoryReport)]
    );

    res.write(`data: ${JSON.stringify({ status: "done", couple_id })}\n\n`);
    res.end();
  } catch (err) {
    console.error("Report generation error:", err.message);
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
    res.end();
  }
});

app.get("/api/report/:couple_id", async (req, res) => {
  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [req.params.couple_id]);
  const model   = await db.getOne("SELECT * FROM marriage_models WHERE couple_id = $1", [req.params.couple_id]);
  if (!model || !model.report || model.report === "{}") return res.status(404).json({ error: "Report not yet generated" });

  const report       = JSON.parse(model.report);
  const marriageModel = JSON.parse(model.model);
  res.json({
    couple_id: req.params.couple_id,
    spouses: members.map(m => ({ id: m.id, name: m.name })),
    report_intro: report.report_intro,
    seasons: report.seasons,
    closing: report.closing,
    marriage_strengths: marriageModel.strengths,
    marriage_growth_areas: marriageModel.growth_areas,
    dynamic_summary: marriageModel.dynamic_summary,
    generated_at: model.generated_at
  });
});

app.get("/api/counselor/:couple_id", async (req, res) => {
  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [req.params.couple_id]);
  const model   = await db.getOne("SELECT * FROM marriage_models WHERE couple_id = $1", [req.params.couple_id]);
  if (!model) return res.status(404).json({ error: "Report not found" });

  const report       = JSON.parse(model.report || "{}");
  const marriageModel = JSON.parse(model.model || "{}");
  res.json({
    couple_id: req.params.couple_id,
    spouses: members.map(m => ({ id: m.id, name: m.name, role: m.role, dimensions: JSON.parse(m.dimensions || "{}"), domain_summaries: JSON.parse(m.domain_summaries || "{}"), onboarding_complete: !!m.onboarding_complete })),
    marriage_model: marriageModel, trajectory_seasons: report.seasons,
    counselor_notes: marriageModel.counselor_notes, generated_at: model.generated_at
  });
});

// ─── We Are Arguing ───────────────────────────────────────────────────────────

app.get("/api/argue/status/:individual_id", async (req, res) => {
  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [req.params.individual_id]);
  if (!individual) return res.status(404).json({ error: "Not found" });

  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [individual.couple_id]);
  const partner  = members.find(m => m.id !== individual.id);
  if (!partner) return res.json({ state: "no_partner" });

  const activeArg = await db.getOne(
    "SELECT * FROM arguments WHERE couple_id = $1 AND status IN ('open','synthesis_pending') ORDER BY created_at DESC LIMIT 1",
    [individual.couple_id]
  );
  if (!activeArg) return res.json({ state: "no_argument", partner: { name: partner.name } });

  if (activeArg.status === "complete") {
    const synthesis = await db.getOne("SELECT * FROM argument_synthesis WHERE argument_id = $1", [activeArg.id]);
    return res.json({ state: "synthesis", argument_id: activeArg.id, couple_view: JSON.parse(synthesis.couple_view), partner: { name: partner.name } });
  }

  const myResponse = await db.getOne("SELECT * FROM argument_responses WHERE argument_id = $1 AND individual_id = $2", [activeArg.id, individual.id]);
  if (!myResponse || !myResponse.completed) {
    const messages = myResponse ? JSON.parse(myResponse.messages || "[]") : [];
    return res.json({ state: "my_turn", argument_id: activeArg.id, has_messages: messages.length > 0, partner: { name: partner.name } });
  }
  return res.json({ state: "waiting", argument_id: activeArg.id, partner: { name: partner.name } });
});

app.post("/api/argue/start", async (req, res) => {
  const { individual_id } = req.body;
  if (!individual_id) return res.status(400).json({ error: "individual_id required" });

  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [individual_id]);
  if (!individual) return res.status(404).json({ error: "Not found" });

  const members = await db.getAll("SELECT id FROM individuals WHERE couple_id = $1", [individual.couple_id]);
  if (members.length < 2) return res.status(400).json({ error: "Partner has not joined yet" });

  const arg = await db.transaction(async (client) => {
    let existing = await client.query(
      "SELECT * FROM arguments WHERE couple_id = $1 AND status IN ('open','synthesis_pending') ORDER BY created_at DESC LIMIT 1",
      [individual.couple_id]
    );
    let a = existing.rows[0];
    if (!a) {
      const argId = generateId();
      await client.query("INSERT INTO arguments (id, couple_id) VALUES ($1,$2)", [argId, individual.couple_id]);
      existing = await client.query(
        "SELECT * FROM arguments WHERE couple_id = $1 AND status IN ('open','synthesis_pending') ORDER BY created_at DESC LIMIT 1",
        [individual.couple_id]
      );
      a = existing.rows[0];
    }
    const resp = await client.query("SELECT id FROM argument_responses WHERE argument_id = $1 AND individual_id = $2", [a.id, individual_id]);
    if (!resp.rows[0]) {
      await client.query("INSERT INTO argument_responses (id, argument_id, individual_id) VALUES ($1,$2,$3)", [generateId(), a.id, individual_id]);
    }
    return a;
  });

  res.json({ argument_id: arg.id });
});

app.get("/api/argue/:argument_id/messages/:individual_id", async (req, res) => {
  const resp = await db.getOne("SELECT * FROM argument_responses WHERE argument_id = $1 AND individual_id = $2", [req.params.argument_id, req.params.individual_id]);
  if (!resp) return res.json({ messages: [], completed: false });
  res.json({ messages: JSON.parse(resp.messages || "[]"), completed: !!resp.completed });
});

app.post("/api/argue/message", async (req, res) => {
  const { argument_id, individual_id, message } = req.body;
  if (!argument_id || !individual_id || !message?.trim()) return res.status(400).json({ error: "argument_id, individual_id, message required" });

  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [individual_id]);
  if (!individual) return res.status(404).json({ error: "Individual not found" });

  const argResp = await db.getOne("SELECT * FROM argument_responses WHERE argument_id = $1 AND individual_id = $2", [argument_id, individual_id]);
  if (!argResp) return res.status(404).json({ error: "Response record not found" });
  if (argResp.completed) return res.status(400).json({ error: "Already submitted" });

  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [individual.couple_id]);
  const partner  = members.find(m => m.id !== individual_id);
  const history  = JSON.parse(argResp.messages || "[]");
  const isStart  = message.trim() === "__START__";
  const messagesToSend = isStart ? [{ role: "user", content: "Please begin." }] : [...history, { role: "user", content: message.trim() }];
  if (!isStart) history.push({ role: "user", content: message.trim() });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  let fullResponse = "";
  try {
    const stream = anthropic.messages.stream({
      model: "claude-sonnet-4-6", max_tokens: 1024,
      system: buildSnapPrompt(individual.name, partner?.name || "your partner"),
      messages: messagesToSend
    });
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        fullResponse += event.delta.text;
        res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
      }
    }
    history.push({ role: "assistant", content: fullResponse });
    await db.run("UPDATE argument_responses SET messages = $1 WHERE argument_id = $2 AND individual_id = $3", [JSON.stringify(history), argument_id, individual_id]);
    res.write("data: [DONE]\n\n");
  } catch (err) {
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
  } finally { res.end(); }
});

app.post("/api/argue/submit", async (req, res) => {
  const { argument_id, individual_id } = req.body;

  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [individual_id]);
  if (!individual) return res.status(404).json({ error: "Not found" });

  const argResp = await db.getOne("SELECT * FROM argument_responses WHERE argument_id = $1 AND individual_id = $2", [argument_id, individual_id]);
  if (!argResp) return res.status(404).json({ error: "Response not found" });
  if (argResp.completed) return res.status(400).json({ error: "Already submitted" });

  const messages = JSON.parse(argResp.messages || "[]");
  let extracted = { snap_s: "", snap_n: "", snap_a: "", snap_p: "", ownership_level: "unclear" };
  try {
    const raw = await anthropic.messages.create({
      model: "claude-sonnet-4-6", max_tokens: 1024,
      messages: [{ role: "user", content: buildSnapExtractionPrompt(individual.name, messagesToText(messages)) }]
    });
    extracted = extractJSON(raw.content[0].text);
  } catch (err) { console.error("SNAP extraction error:", err.message); }

  await db.run(
    "UPDATE argument_responses SET snap_s=$1,snap_n=$2,snap_a=$3,snap_p=$4,ownership_level=$5,completed=1,submitted_at=NOW() WHERE argument_id=$6 AND individual_id=$7",
    [extracted.snap_s, extracted.snap_n, extracted.snap_a, extracted.snap_p, extracted.ownership_level, argument_id, individual_id]
  );

  const allResponses = await db.getAll("SELECT * FROM argument_responses WHERE argument_id = $1", [argument_id]);
  const bothComplete  = allResponses.length === 2 && allResponses.every(r => r.completed);
  if (!bothComplete) return res.json({ state: "waiting" });

  await db.run("UPDATE arguments SET status = 'synthesis_pending' WHERE id = $1", [argument_id]);
  try {
    const [r1, r2] = allResponses;
    const p1 = await db.getOne("SELECT * FROM individuals WHERE id = $1", [r1.individual_id]);
    const p2 = await db.getOne("SELECT * FROM individuals WHERE id = $1", [r2.individual_id]);

    const synthRaw = await anthropic.messages.create({
      model: "claude-sonnet-4-6", max_tokens: 3000,
      messages: [{ role: "user", content: buildArgumentSynthesisPrompt(
        p1.name, { snap_s: r1.snap_s, snap_n: r1.snap_n, snap_a: r1.snap_a, snap_p: r1.snap_p, ownership_level: r1.ownership_level },
        p2.name, { snap_s: r2.snap_s, snap_n: r2.snap_n, snap_a: r2.snap_a, snap_p: r2.snap_p, ownership_level: r2.ownership_level }
      )}]
    });
    const synthesis = extractJSON(synthRaw.content[0].text);
    await db.run("INSERT INTO argument_synthesis (argument_id, couple_view, counselor_view) VALUES ($1,$2,$3)", [argument_id, JSON.stringify(synthesis.couple_view), JSON.stringify(synthesis.counselor_view)]);
    await db.run("UPDATE arguments SET status = 'complete' WHERE id = $1", [argument_id]);
    return res.json({ state: "synthesis", couple_view: synthesis.couple_view });
  } catch (err) {
    await db.run("UPDATE arguments SET status = 'open' WHERE id = $1", [argument_id]);
    return res.status(500).json({ error: "Synthesis failed: " + err.message });
  }
});

app.get("/api/argue/:argument_id/counselor", async (req, res) => {
  const synthesis = await db.getOne("SELECT * FROM argument_synthesis WHERE argument_id = $1", [req.params.argument_id]);
  if (!synthesis) return res.status(404).json({ error: "No synthesis found" });

  const allResponses = await db.getAll("SELECT * FROM argument_responses WHERE argument_id = $1", [req.params.argument_id]);
  const enriched = await Promise.all(allResponses.map(async r => {
    const person = await db.getOne("SELECT name FROM individuals WHERE id = $1", [r.individual_id]);
    return { name: person.name, snap_s: r.snap_s, snap_n: r.snap_n, snap_a: r.snap_a, snap_p: r.snap_p, ownership_level: r.ownership_level };
  }));

  res.json({ argument_id: req.params.argument_id, counselor_view: JSON.parse(synthesis.counselor_view), responses: enriched, generated_at: synthesis.generated_at });
});

// ─── Daily Check-in ───────────────────────────────────────────────────────────
// One check-in per person per day: how connected they feel (1-5) plus an
// optional note. A spouse's check-in for a day stays hidden until you've done
// your own for that day, so neither anchors the other.

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ymd = d => d.toISOString().slice(0, 10);
function addDays(day, n) { const d = new Date(day + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return ymd(d); }

app.get("/api/checkins", requireAuth, async (req, res) => {
  const day = DAY_RE.test(req.query.day || "") ? req.query.day : ymd(new Date());
  const { individual_id, couple_id } = req.user;
  const members = await db.getAll("SELECT id, name FROM individuals WHERE couple_id = $1", [couple_id]);
  const partner = members.find(m => m.id !== individual_id) || null;

  const from = addDays(day, -60);
  const rows = await db.getAll(
    "SELECT individual_id, to_char(day, 'YYYY-MM-DD') AS day, rating, note FROM daily_checkins WHERE couple_id = $1 AND day BETWEEN $2 AND $3",
    [couple_id, from, day]
  );
  const mine = new Map(rows.filter(r => r.individual_id === individual_id).map(r => [r.day, r]));
  const theirs = new Map(rows.filter(r => partner && r.individual_id === partner.id).map(r => [r.day, r]));

  const me = mine.get(day) || null;
  const partnerToday = partner ? theirs.get(day) : null;

  // Streak: consecutive days you checked in, ending today (or yesterday, so it
  // doesn't read as broken before you've checked in today).
  let streak = 0;
  for (let d = me ? day : addDays(day, -1); mine.has(d); d = addDays(d, -1)) streak++;

  const week = [];
  for (let i = 6; i >= 0; i--) {
    const d = addDays(day, -i);
    const p = theirs.get(d);
    week.push({ day: d, me: mine.get(d)?.rating || null, partner: p && (d !== day || me) ? p.rating : null });
  }

  res.json({
    day, streak, week,
    me: me ? { rating: me.rating, note: me.note } : null,
    partner: partner ? {
      name: partner.name,
      checked_in: !!partnerToday,
      ...(partnerToday && me ? { rating: partnerToday.rating, note: partnerToday.note } : {})
    } : null
  });
});

app.post("/api/checkins", requireAuth, async (req, res) => {
  const { day, rating, note } = req.body;
  const r = parseInt(rating, 10);
  if (!DAY_RE.test(day || "")) return res.status(400).json({ error: "day must be YYYY-MM-DD" });
  if (!(r >= 1 && r <= 5)) return res.status(400).json({ error: "rating must be 1-5" });
  await db.run(
    `INSERT INTO daily_checkins (id, couple_id, individual_id, day, rating, note) VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (individual_id, day) DO UPDATE SET rating = EXCLUDED.rating, note = EXCLUDED.note, updated_at = NOW()`,
    [generateId(), req.user.couple_id, req.user.individual_id, day, r, String(note || "").trim().slice(0, 500)]
  );
  res.json({ success: true });
});

// ─── Work it out (argument questionnaire + Talk it out with Seven) ────────────
// Reuses arguments / argument_responses / argument_synthesis. The couple's
// current argument is the newest one not yet resolved. Each spouse answers
// ARGUMENT_QUESTIONS privately; when both have, Seven writes a joint summary.
// "Talk it out" is one shared thread on the argument (arguments.talk_messages)
// that both spouses post into, each message attributed to a speaker.

const currentArgument = coupleId => db.getOne(
  "SELECT * FROM arguments WHERE couple_id = $1 AND resolved_at IS NULL ORDER BY created_at DESC LIMIT 1", [coupleId]);

async function ensureArgument(coupleId) {
  const existing = await currentArgument(coupleId);
  if (existing) return existing;
  const id = generateId();
  await db.run("INSERT INTO arguments (id, couple_id) VALUES ($1,$2)", [id, coupleId]);
  return db.getOne("SELECT * FROM arguments WHERE id = $1", [id]);
}

async function summarizeArgument(arg) {
  const responses = await db.getAll("SELECT * FROM argument_responses WHERE argument_id = $1 AND completed = 1", [arg.id]);
  if (responses.length < 2) return null;
  const done = await db.getOne("SELECT couple_view FROM argument_synthesis WHERE argument_id = $1", [arg.id]);
  if (done) return JSON.parse(done.couple_view);

  const [r1, r2] = responses;
  const p1 = await db.getOne("SELECT name FROM individuals WHERE id = $1", [r1.individual_id]);
  const p2 = await db.getOne("SELECT name FROM individuals WHERE id = $1", [r2.individual_id]);
  await db.run("UPDATE arguments SET status = 'synthesis_pending' WHERE id = $1", [arg.id]);
  try {
    const synthesis = await createJSON({
      model: "claude-sonnet-4-6", max_tokens: 3000,
      messages: [{ role: "user", content: buildArgumentQuestionnaireSynthesisPrompt(
        p1.name, JSON.parse(r1.answers || "{}"), p2.name, JSON.parse(r2.answers || "{}")) }]
    });
    await db.run(
      `INSERT INTO argument_synthesis (argument_id, couple_view, counselor_view) VALUES ($1,$2,$3)
       ON CONFLICT (argument_id) DO UPDATE SET couple_view = EXCLUDED.couple_view, counselor_view = EXCLUDED.counselor_view, generated_at = NOW()`,
      [arg.id, JSON.stringify(synthesis.couple_view), JSON.stringify(synthesis.counselor_view || {})]
    );
    await db.run("UPDATE arguments SET status = 'complete' WHERE id = $1", [arg.id]);
    return synthesis.couple_view;
  } catch (err) {
    console.error("Work it out summary error:", err.message);
    await db.run("UPDATE arguments SET status = 'open' WHERE id = $1", [arg.id]);
    throw err;
  }
}

app.get("/api/workitout", requireAuth, async (req, res) => {
  const { individual_id, couple_id } = req.user;
  const members = await db.getAll("SELECT id, name FROM individuals WHERE couple_id = $1", [couple_id]);
  const partner = members.find(m => m.id !== individual_id) || null;
  const partnerName = partner?.name || "your spouse";
  const questions = ARGUMENT_QUESTIONS.map(q => ({
    ...q, label: q.label.replace("{partner}", partnerName),
    ...(q.options ? { options: q.options.map(o => o.replace("{partner}", partnerName)) } : {})
  }));

  const arg = await currentArgument(couple_id);
  let argument = null;
  if (arg) {
    const responses = await db.getAll("SELECT individual_id, answers, completed FROM argument_responses WHERE argument_id = $1", [arg.id]);
    const mine = responses.find(r => r.individual_id === individual_id);
    const theirs = responses.find(r => partner && r.individual_id === partner.id);
    const synth = await db.getOne("SELECT couple_view FROM argument_synthesis WHERE argument_id = $1", [arg.id]);
    argument = {
      id: arg.id, status: arg.status, created_at: arg.created_at,
      my_answers: mine ? JSON.parse(mine.answers || "{}") : {},
      my_completed: !!mine?.completed,
      partner_completed: !!theirs?.completed,
      couple_view: synth ? JSON.parse(synth.couple_view) : null,
      talk_count: JSON.parse(arg.talk_messages || "[]").length
    };
  }

  const history = await db.getAll(
    `SELECT a.id, a.created_at, a.resolved_at, s.couple_view FROM arguments a
     LEFT JOIN argument_synthesis s ON s.argument_id = a.id
     WHERE a.couple_id = $1 AND a.resolved_at IS NOT NULL ORDER BY a.created_at DESC LIMIT 10`, [couple_id]);

  res.json({
    me: { name: req.user.name }, partner: partner ? { name: partner.name } : null, questions, argument,
    history: history.map(h => { const v = JSON.parse(h.couple_view || "null"); return { id: h.id, created_at: h.created_at, resolved_at: h.resolved_at, next_step: v?.next_step || null }; })
  });
});

app.post("/api/workitout/answers", requireAuth, async (req, res) => {
  const { individual_id, couple_id } = req.user;
  const members = await db.getAll("SELECT id FROM individuals WHERE couple_id = $1", [couple_id]);
  if (members.length < 2) return res.status(400).json({ error: "Your spouse hasn't joined yet." });

  const input = req.body.answers || {};
  const answers = {};
  for (const q of ARGUMENT_QUESTIONS) {
    let v = input[q.key];
    if (q.type === "scale") v = parseInt(v, 10);
    else v = String(v ?? "").trim().slice(0, 2000);
    if (q.type === "scale" ? !(v >= 1 && v <= 5) : !v) {
      if (q.optional) continue;
      return res.status(400).json({ error: `Please answer: ${q.label.replace("{partner}", "your spouse")}` });
    }
    answers[q.key] = v;
  }

  const arg = await ensureArgument(couple_id);
  const existing = await db.getOne("SELECT completed FROM argument_responses WHERE argument_id = $1 AND individual_id = $2", [arg.id, individual_id]);
  if (existing?.completed) return res.status(400).json({ error: "You've already answered for this argument." });
  await db.run(
    `INSERT INTO argument_responses (id, argument_id, individual_id, answers, completed, submitted_at) VALUES ($1,$2,$3,$4,1,NOW())
     ON CONFLICT (argument_id, individual_id) DO UPDATE SET answers = EXCLUDED.answers, completed = 1, submitted_at = NOW()`,
    [generateId(), arg.id, individual_id, JSON.stringify(answers)]
  );

  try {
    const couple_view = await summarizeArgument(arg);
    res.json({ state: couple_view ? "summary" : "waiting", couple_view });
  } catch (err) {
    res.status(500).json({ error: "Your answers were saved, but the summary failed. Try again in a moment." });
  }
});

app.post("/api/workitout/summarize", requireAuth, async (req, res) => {
  const arg = await currentArgument(req.user.couple_id);
  if (!arg) return res.status(404).json({ error: "No open argument." });
  try { res.json({ couple_view: await summarizeArgument(arg) }); }
  catch (err) { res.status(500).json({ error: "The summary failed. Try again in a moment." }); }
});

app.post("/api/workitout/resolve", requireAuth, async (req, res) => {
  await db.run("UPDATE arguments SET resolved_at = NOW() WHERE couple_id = $1 AND resolved_at IS NULL", [req.user.couple_id]);
  res.json({ success: true });
});

app.get("/api/workitout/talk", requireAuth, async (req, res) => {
  const arg = await currentArgument(req.user.couple_id);
  const members = await db.getAll("SELECT name FROM individuals WHERE couple_id = $1", [req.user.couple_id]);
  res.json({ argument_id: arg?.id || null, names: members.map(m => m.name), messages: arg ? JSON.parse(arg.talk_messages || "[]") : [] });
});

// Anthropic needs alternating roles starting with "user": merge back-to-back
// spouse messages into one user turn.
function talkToApiMessages(thread) {
  const out = [];
  for (const m of thread) {
    const content = m.role === "user" ? `${m.speaker}: ${m.content}` : m.content;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.content += "\n\n" + content;
    else out.push({ role: m.role, content });
  }
  if (!out.length || out[0].role !== "user") out.unshift({ role: "user", content: "Please begin." });
  return out;
}

app.post("/api/workitout/talk", requireAuth, async (req, res) => {
  const { couple_id } = req.user;
  const message = String(req.body.message || "").trim();
  if (!message) return res.status(400).json({ error: "message required" });
  const members = await db.getAll("SELECT id, name FROM individuals WHERE couple_id = $1", [couple_id]);
  if (members.length < 2) return res.status(400).json({ error: "Your spouse hasn't joined yet." });
  const isStart = message === "__START__";
  const speaker = req.body.speaker || req.user.name;
  if (!isStart && !members.some(m => m.name === speaker)) return res.status(400).json({ error: "Unknown speaker." });

  const arg = await ensureArgument(couple_id);
  // Append the spouse's message under a row lock so two phones posting at once
  // don't overwrite each other.
  const thread = await db.transaction(async client => {
    const row = (await client.query("SELECT talk_messages FROM arguments WHERE id = $1 FOR UPDATE", [arg.id])).rows[0];
    const t = JSON.parse(row.talk_messages || "[]");
    if (isStart && t.length) return null;
    if (!isStart) t.push({ role: "user", speaker, content: message.slice(0, 4000), at: new Date().toISOString() });
    await client.query("UPDATE arguments SET talk_messages = $1 WHERE id = $2", [JSON.stringify(t), arg.id]);
    return t;
  });
  if (!thread) return res.status(409).json({ error: "Already started." });

  const [m1, m2] = members;
  // Questionnaire answers are private until both spouses have answered and the
  // summary exists; before that, Seven must not see (and so can't repeat) them.
  const synth = await db.getOne("SELECT couple_view FROM argument_synthesis WHERE argument_id = $1", [arg.id]);
  const responses = synth ? await db.getAll(
    "SELECT r.answers, i.name FROM argument_responses r JOIN individuals i ON i.id = r.individual_id WHERE r.argument_id = $1 AND r.completed = 1", [arg.id]) : [];
  const system = buildTalkItOutPrompt(m1.name, m2.name, {
    started: !isStart,
    answers: responses.map(r => ({ name: r.name, answers: JSON.parse(r.answers || "{}") })),
    summary: synth ? JSON.parse(synth.couple_view).synthesis : null
  });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  let full = "";
  try {
    const stream = anthropic.messages.stream({ model: "claude-sonnet-4-6", max_tokens: 1200, system, messages: talkToApiMessages(thread) });
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        full += event.delta.text;
        res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
      }
    }
    await db.transaction(async client => {
      const row = (await client.query("SELECT talk_messages FROM arguments WHERE id = $1 FOR UPDATE", [arg.id])).rows[0];
      const t = JSON.parse(row.talk_messages || "[]");
      t.push({ role: "assistant", content: full, at: new Date().toISOString() });
      await client.query("UPDATE arguments SET talk_messages = $1 WHERE id = $2", [JSON.stringify(t), arg.id]);
    });
    res.write("data: [DONE]\n\n");
  } catch (err) {
    console.error("Talk it out error:", err.message);
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
  } finally { res.end(); }
});

// ─── Big Decision Advisor: SMIC ────────────────────────────────────────────────
// Mirrors the We're Arguing flow exactly (separate processing → synthesis),
// with two additions: a title/category up front, and a browsable history
// since a couple can face many big decisions over the years, not just one.

app.get("/api/decisions/:couple_id", async (req, res) => {
  const rows = await db.getAll(
    "SELECT id, title, category, status, created_at FROM decisions WHERE couple_id = $1 ORDER BY created_at DESC",
    [req.params.couple_id]
  );
  res.json({ categories: DECISION_CATEGORIES, decisions: rows });
});

app.get("/api/decide/status/:individual_id", async (req, res) => {
  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [req.params.individual_id]);
  if (!individual) return res.status(404).json({ error: "Not found" });

  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [individual.couple_id]);
  const partner  = members.find(m => m.id !== individual.id);
  if (!partner) return res.json({ state: "no_partner" });

  const activeDecision = await db.getOne(
    "SELECT * FROM decisions WHERE couple_id = $1 AND status IN ('open','synthesis_pending') ORDER BY created_at DESC LIMIT 1",
    [individual.couple_id]
  );
  if (!activeDecision) return res.json({ state: "no_decision", partner: { name: partner.name } });

  if (activeDecision.status === "complete") {
    const synthesis = await db.getOne("SELECT * FROM decision_synthesis WHERE decision_id = $1", [activeDecision.id]);
    return res.json({ state: "synthesis", decision_id: activeDecision.id, title: activeDecision.title, decision_view: JSON.parse(synthesis.couple_view), partner: { name: partner.name } });
  }

  const myResponse = await db.getOne("SELECT * FROM decision_responses WHERE decision_id = $1 AND individual_id = $2", [activeDecision.id, individual.id]);
  if (!myResponse || !myResponse.completed) {
    const messages = myResponse ? JSON.parse(myResponse.messages || "[]") : [];
    return res.json({ state: "my_turn", decision_id: activeDecision.id, title: activeDecision.title, has_messages: messages.length > 0, partner: { name: partner.name } });
  }
  return res.json({ state: "waiting", decision_id: activeDecision.id, title: activeDecision.title, partner: { name: partner.name } });
});

app.post("/api/decide/start", async (req, res) => {
  const { individual_id, title, category } = req.body;
  if (!individual_id || !title?.trim()) return res.status(400).json({ error: "individual_id and title required" });

  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [individual_id]);
  if (!individual) return res.status(404).json({ error: "Not found" });

  const members = await db.getAll("SELECT id FROM individuals WHERE couple_id = $1", [individual.couple_id]);
  if (members.length < 2) return res.status(400).json({ error: "Partner has not joined yet" });

  const existing = await db.getOne(
    "SELECT * FROM decisions WHERE couple_id = $1 AND status IN ('open','synthesis_pending') ORDER BY created_at DESC LIMIT 1",
    [individual.couple_id]
  );
  if (existing) return res.status(400).json({ error: "A decision is already in progress. Finish or wait for it to complete before starting a new one." });

  const decision = await db.transaction(async (client) => {
    const decId = generateId();
    await client.query(
      "INSERT INTO decisions (id, couple_id, title, category) VALUES ($1,$2,$3,$4)",
      [decId, individual.couple_id, title.trim(), category || null]
    );
    await client.query("INSERT INTO decision_responses (id, decision_id, individual_id) VALUES ($1,$2,$3)", [generateId(), decId, individual_id]);
    const created = await client.query("SELECT * FROM decisions WHERE id = $1", [decId]);
    return created.rows[0];
  });

  res.json({ decision_id: decision.id, title: decision.title });
});

app.get("/api/decide/:decision_id/messages/:individual_id", async (req, res) => {
  const resp = await db.getOne("SELECT * FROM decision_responses WHERE decision_id = $1 AND individual_id = $2", [req.params.decision_id, req.params.individual_id]);
  if (!resp) return res.json({ messages: [], completed: false });
  res.json({ messages: JSON.parse(resp.messages || "[]"), completed: !!resp.completed });
});

app.post("/api/decide/message", async (req, res) => {
  const { decision_id, individual_id, message } = req.body;
  if (!decision_id || !individual_id || !message?.trim()) return res.status(400).json({ error: "decision_id, individual_id, message required" });

  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [individual_id]);
  if (!individual) return res.status(404).json({ error: "Individual not found" });

  const decision = await db.getOne("SELECT * FROM decisions WHERE id = $1", [decision_id]);
  if (!decision) return res.status(404).json({ error: "Decision not found" });

  const decResp = await db.getOne("SELECT * FROM decision_responses WHERE decision_id = $1 AND individual_id = $2", [decision_id, individual_id]);
  if (!decResp) return res.status(404).json({ error: "Response record not found" });
  if (decResp.completed) return res.status(400).json({ error: "Already submitted" });

  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [individual.couple_id]);
  const partner  = members.find(m => m.id !== individual_id);
  const history  = JSON.parse(decResp.messages || "[]");
  const isStart  = message.trim() === "__START__";
  const messagesToSend = isStart ? [{ role: "user", content: "Please begin." }] : [...history, { role: "user", content: message.trim() }];
  if (!isStart) history.push({ role: "user", content: message.trim() });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  let fullResponse = "";
  try {
    const mocSummary = await getMocSummaryForIndividual(individual.couple_id, individual_id);
    const stream = anthropic.messages.stream({
      model: "claude-sonnet-4-6", max_tokens: 1024,
      system: buildSmicPrompt(individual.name, partner?.name || "your partner", decision.title, mocSummary),
      messages: messagesToSend
    });
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        fullResponse += event.delta.text;
        res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
      }
    }
    history.push({ role: "assistant", content: fullResponse });
    await db.run("UPDATE decision_responses SET messages = $1 WHERE decision_id = $2 AND individual_id = $3", [JSON.stringify(history), decision_id, individual_id]);
    res.write("data: [DONE]\n\n");
  } catch (err) {
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
  } finally { res.end(); }
});

app.post("/api/decide/submit", async (req, res) => {
  const { decision_id, individual_id } = req.body;

  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [individual_id]);
  if (!individual) return res.status(404).json({ error: "Not found" });

  const decision = await db.getOne("SELECT * FROM decisions WHERE id = $1", [decision_id]);
  if (!decision) return res.status(404).json({ error: "Decision not found" });

  const decResp = await db.getOne("SELECT * FROM decision_responses WHERE decision_id = $1 AND individual_id = $2", [decision_id, individual_id]);
  if (!decResp) return res.status(404).json({ error: "Response not found" });
  if (decResp.completed) return res.status(400).json({ error: "Already submitted" });

  const messages = JSON.parse(decResp.messages || "[]");
  let extracted = { smic_s: "", smic_m: "", smic_i: "", smic_c: "", leaning: "" };
  try {
    const raw = await anthropic.messages.create({
      model: "claude-sonnet-4-6", max_tokens: 1024,
      messages: [{ role: "user", content: buildSmicExtractionPrompt(individual.name, messagesToText(messages)) }]
    });
    extracted = extractJSON(raw.content[0].text);
  } catch (err) { console.error("SMIC extraction error:", err.message); }

  await db.run(
    "UPDATE decision_responses SET smic_s=$1,smic_m=$2,smic_i=$3,smic_c=$4,leaning=$5,completed=1,submitted_at=NOW() WHERE decision_id=$6 AND individual_id=$7",
    [extracted.smic_s, extracted.smic_m, extracted.smic_i, extracted.smic_c, extracted.leaning, decision_id, individual_id]
  );

  const allResponses = await db.getAll("SELECT * FROM decision_responses WHERE decision_id = $1", [decision_id]);
  const bothComplete  = allResponses.length === 2 && allResponses.every(r => r.completed);
  if (!bothComplete) return res.json({ state: "waiting" });

  await db.run("UPDATE decisions SET status = 'synthesis_pending' WHERE id = $1", [decision_id]);
  try {
    const [r1, r2] = allResponses;
    const p1 = await db.getOne("SELECT * FROM individuals WHERE id = $1", [r1.individual_id]);
    const p2 = await db.getOne("SELECT * FROM individuals WHERE id = $1", [r2.individual_id]);

    const synthRaw = await anthropic.messages.create({
      model: "claude-sonnet-4-6", max_tokens: 3000,
      messages: [{ role: "user", content: buildDecisionSynthesisPrompt(
        decision.title,
        p1.name, { smic_s: r1.smic_s, smic_m: r1.smic_m, smic_i: r1.smic_i, smic_c: r1.smic_c, leaning: r1.leaning },
        p2.name, { smic_s: r2.smic_s, smic_m: r2.smic_m, smic_i: r2.smic_i, smic_c: r2.smic_c, leaning: r2.leaning }
      )}]
    });
    const synthesis = extractJSON(synthRaw.content[0].text);
    await db.run("INSERT INTO decision_synthesis (decision_id, couple_view) VALUES ($1,$2)", [decision_id, JSON.stringify(synthesis.decision_view)]);
    await db.run("UPDATE decisions SET status = 'complete' WHERE id = $1", [decision_id]);
    return res.json({ state: "synthesis", decision_view: synthesis.decision_view });
  } catch (err) {
    await db.run("UPDATE decisions SET status = 'open' WHERE id = $1", [decision_id]);
    return res.status(500).json({ error: "Synthesis failed: " + err.message });
  }
});

// View any specific decision by id (for browsing history), regardless of
// whether it's still the couple's "active" one.
app.get("/api/decide/:decision_id", async (req, res) => {
  const decision = await db.getOne("SELECT * FROM decisions WHERE id = $1", [req.params.decision_id]);
  if (!decision) return res.status(404).json({ error: "Not found" });

  const allResponses = await db.getAll("SELECT * FROM decision_responses WHERE decision_id = $1", [req.params.decision_id]);
  const enriched = await Promise.all(allResponses.map(async r => {
    const person = await db.getOne("SELECT name FROM individuals WHERE id = $1", [r.individual_id]);
    return { name: person?.name, smic_s: r.smic_s, smic_m: r.smic_m, smic_i: r.smic_i, smic_c: r.smic_c, leaning: r.leaning, completed: !!r.completed };
  }));

  let decision_view = null;
  if (decision.status === "complete") {
    const synthesis = await db.getOne("SELECT * FROM decision_synthesis WHERE decision_id = $1", [req.params.decision_id]);
    if (synthesis) decision_view = JSON.parse(synthesis.couple_view);
  }

  res.json({ id: decision.id, title: decision.title, category: decision.category, status: decision.status, created_at: decision.created_at, responses: enriched, decision_view });
});

// ─── Season ───────────────────────────────────────────────────────────────────

app.get("/api/couple/:id/season", async (req, res) => {
  const row = await db.getOne("SELECT season_track, season_current, season_next, season_progress, season_updated FROM couples WHERE id = $1", [req.params.id]);
  if (!row) return res.status(404).json({ error: "Not found" });
  res.json({ season_track: row.season_track || "standard", season_current: row.season_current || null, season_next: row.season_next || null, season_progress: row.season_progress || 0.0, season_updated: row.season_updated || null });
});

app.post("/api/couple/:id/season", async (req, res) => {
  const { season_track, season_current, season_next, season_progress } = req.body;
  await db.run(
    "UPDATE couples SET season_track=$1, season_current=$2, season_next=$3, season_progress=$4, season_updated=NOW() WHERE id=$5",
    [season_track || "standard", season_current || null, season_next || null, season_progress || 0.0, req.params.id]
  );
  res.json({ success: true });
});

app.post("/api/couple/:id/season/infer", async (req, res) => {
  const couple  = await db.getOne("SELECT * FROM couples WHERE id = $1", [req.params.id]);
  if (!couple) return res.status(404).json({ error: "Not found" });

  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [req.params.id]);
  const [p1, p2] = members;
  const profile  = (ind) => ind ? { dimensions: JSON.parse(ind.dimensions || "{}"), summaries: JSON.parse(ind.domain_summaries || "{}") } : {};

  try {
    const raw = await anthropic.messages.create({
      model: "claude-sonnet-4-6", max_tokens: 512,
      messages: [{ role: "user", content: buildSeasonInferencePrompt(p1?.name || "Partner 1", p2?.name || "Partner 2", profile(p1), profile(p2), couple.season_track || "standard") }]
    });
    res.json(extractJSON(raw.content[0].text));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Insight ──────────────────────────────────────────────────────────────────

app.post("/api/insight/deepen", async (req, res) => {
  const { individual_id, insight, user_response, domain_index } = req.body;
  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [individual_id]);
  if (!individual) return res.status(404).json({ error: "Individual not found" });

  const domain = DOMAINS[domain_index] || { name: "this topic" };
  const prompt = `You are a perceptive relationship psychologist analyzing a moment from a discovery conversation with ${individual.name}.

Domain: ${domain.name}
What ${individual.name} said: "${user_response}"
Seven's observation: "${insight}"

Provide a warm, specific, forward-looking analysis (3–4 paragraphs):
1. What behavioral patterns this suggests about ${individual.name}
2. How this might show up as a strength and a challenge across the seasons of marriage
3. One thing to lean into, one thing to stay aware of`;

  try {
    const response = await anthropic.messages.create({ model: "claude-sonnet-4-6", max_tokens: 1024, messages: [{ role: "user", content: prompt }] });
    res.json({ analysis: response.content[0].text });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ─── Timeline ──────────────────────────────────────────────────────────────────

app.get("/api/couple/:id/timeline", async (req, res) => {
  const entries = await db.getAll("SELECT * FROM timeline_entries WHERE couple_id = $1 ORDER BY entry_date DESC", [req.params.id]);
  res.json(entries);
});

app.post("/api/couple/:id/timeline", async (req, res) => {
  const { entry_type, title, description, entry_date } = req.body;
  if (!title || !entry_date || !entry_type) return res.status(400).json({ error: "entry_type, title, and entry_date required." });
  const result = await db.run(
    "INSERT INTO timeline_entries (couple_id, entry_type, title, description, entry_date) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    [req.params.id, entry_type, title.trim(), description?.trim() || "", entry_date]
  );
  res.json({ id: result.rows[0].id, success: true });
});

app.delete("/api/couple/:id/timeline/:entry_id", async (req, res) => {
  await db.run("DELETE FROM timeline_entries WHERE id = $1 AND couple_id = $2", [req.params.entry_id, req.params.id]);
  res.json({ success: true });
});

// ─── MOC Board (Big Decision Advisor, step 1) ─────────────────────────────────
// 4 fixed categories x 3 counselor slots each, per the Multitude of Counselors
// framework. owner_key is an individual_id for a person's own board, or the
// literal string "shared" for the couple's joint board.

const MOC_CATEGORIES = ["spiritual", "financial", "relational", "professional"];

app.get("/api/moc-board/:couple_id/:owner_key", async (req, res) => {
  const rows = await db.getAll(
    "SELECT category, slot, name, contact, notes FROM moc_board_entries WHERE couple_id = $1 AND owner_key = $2",
    [req.params.couple_id, req.params.owner_key]
  );
  res.json({ categories: MOC_CATEGORIES, entries: rows });
});

app.post("/api/moc-board/:couple_id/:owner_key", async (req, res) => {
  const { entries } = req.body;
  if (!Array.isArray(entries)) return res.status(400).json({ error: "entries array required" });

  for (const e of entries) {
    if (!MOC_CATEGORIES.includes(e.category)) continue;
    const slot = parseInt(e.slot);
    if (!(slot >= 1 && slot <= 3)) continue;
    await db.run(
      `INSERT INTO moc_board_entries (id, couple_id, owner_key, category, slot, name, contact, notes, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW())
       ON CONFLICT (couple_id, owner_key, category, slot)
       DO UPDATE SET name = excluded.name, contact = excluded.contact, notes = excluded.notes, updated_at = NOW()`,
      [generateId(), req.params.couple_id, req.params.owner_key, e.category, slot,
       (e.name || "").trim(), (e.contact || "").trim(), (e.notes || "").trim()]
    );
  }
  res.json({ success: true });
});

// ─── Premarital Sessions ──────────────────────────────────────────────────────

app.get("/api/premarital/:couple_id/ready", async (req, res) => {
  const couple  = await db.getOne("SELECT * FROM couples WHERE id = $1", [req.params.couple_id]);
  if (!couple) return res.status(404).json({ error: "Not found" });

  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [req.params.couple_id]);
  const me      = members.find(m => m.id === req.query.individual_id) || members[0];
  const partner = members.find(m => m.id !== me?.id);

  res.json({
    my_discovery_complete:      !!me?.onboarding_complete,
    partner_joined:             !!partner,
    partner_name:               partner?.name || null,
    partner_discovery_complete: !!partner?.onboarding_complete,
    sessions_unlocked:          !!(me?.onboarding_complete && partner?.onboarding_complete),
    invite_code:                couple.invite_code
  });
});

app.get("/api/premarital/:couple_id/progress", async (req, res) => {
  const rows = await db.getAll("SELECT session_num, completed FROM premarital_sessions WHERE couple_id = $1", [req.params.couple_id]);
  const completed = {};
  rows.forEach(r => { completed[r.session_num] = !!r.completed; });
  const sessions = PREMARITAL_SESSIONS.map(s => ({ num: s.num, title: s.title, completed: !!completed[s.num] }));
  res.json({ sessions, completed_count: rows.filter(r => r.completed).length });
});

app.get("/api/premarital/:couple_id/session/:num", async (req, res) => {
  const row = await db.getOne("SELECT * FROM premarital_sessions WHERE couple_id = $1 AND session_num = $2", [req.params.couple_id, parseInt(req.params.num)]);
  if (!row) return res.json({ messages: [], completed: false });
  res.json({ messages: JSON.parse(row.messages || "[]"), completed: !!row.completed });
});

app.post("/api/premarital/message", async (req, res) => {
  const { couple_id, session_num, message } = req.body;
  if (!couple_id || !session_num || !message?.trim()) return res.status(400).json({ error: "couple_id, session_num, message required." });

  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [couple_id]);
  const [p1, p2] = members;
  const row     = await db.getOne("SELECT * FROM premarital_sessions WHERE couple_id = $1 AND session_num = $2", [couple_id, parseInt(session_num)]);
  const history  = row ? JSON.parse(row.messages || "[]") : [];
  const isStart  = message.trim() === "__START__";
  const messagesToSend = isStart ? [{ role: "user", content: "Please begin." }] : [...history, { role: "user", content: message.trim() }];
  if (!isStart) history.push({ role: "user", content: message.trim() });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  let fullResponse = "";
  try {
    const stream = anthropic.messages.stream({
      model: "claude-sonnet-4-6", max_tokens: 1200,
      system: buildPremaritalSessionPrompt(p1?.name || "Partner 1", p2?.name || "Partner 2", parseInt(session_num)),
      messages: messagesToSend
    });
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        fullResponse += event.delta.text;
        res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
      }
    }
    history.push({ role: "assistant", content: fullResponse });
    await db.run(
      `INSERT INTO premarital_sessions (couple_id, session_num, messages) VALUES ($1,$2,$3)
       ON CONFLICT(couple_id, session_num) DO UPDATE SET messages = EXCLUDED.messages`,
      [couple_id, parseInt(session_num), JSON.stringify(history)]
    );
    res.write("data: [DONE]\n\n");
  } catch (err) {
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
  } finally { res.end(); }
});

app.post("/api/premarital/complete", async (req, res) => {
  const { couple_id, session_num } = req.body;
  await db.run("UPDATE premarital_sessions SET completed = 1, completed_at = NOW() WHERE couple_id = $1 AND session_num = $2", [couple_id, parseInt(session_num)]);
  res.json({ success: true });
});

// ─── Final Interview (joint session, gates Marriage Report generation) ───────

app.get("/api/final-interview/:couple_id", async (req, res) => {
  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [req.params.couple_id]);
  if (members.length === 0) return res.status(404).json({ error: "Couple not found" });

  const bothComplete = members.length === 2 && members.every(m => m.onboarding_complete);
  const row = await db.getOne("SELECT * FROM final_interviews WHERE couple_id = $1", [req.params.couple_id]);

  res.json({
    both_complete: bothComplete,
    names: members.map(m => m.name),
    briefing_ready: !!(row && row.briefing && row.briefing !== "{}"),
    briefing: row ? JSON.parse(row.briefing || "{}") : {},
    messages: row ? JSON.parse(row.messages || "[]") : [],
    completed: !!(row && row.completed)
  });
});

app.post("/api/final-interview/generate-briefing", async (req, res) => {
  const { couple_id } = req.body;
  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [couple_id]);
  if (members.length < 2 || !members.every(m => m.onboarding_complete))
    return res.status(400).json({ error: "Both spouses must complete onboarding first" });

  const [s1, s2] = members;
  try {
    const s1Profile = { name: s1.name, dimensions: JSON.parse(s1.dimensions || "{}"), domain_summaries: JSON.parse(s1.domain_summaries || "{}") };
    const s2Profile = { name: s2.name, dimensions: JSON.parse(s2.dimensions || "{}"), domain_summaries: JSON.parse(s2.domain_summaries || "{}") };

    const raw = await anthropic.messages.create({
      model: "claude-opus-4-8", max_tokens: 2048,
      messages: [{ role: "user", content: buildFinalInterviewBriefingPrompt(s1.name, s2.name, s1Profile, s2Profile) }]
    });
    const briefing = extractJSON(raw.content[0].text);

    await db.run(
      `INSERT INTO final_interviews (couple_id, briefing, generated_at) VALUES ($1,$2,NOW())
       ON CONFLICT(couple_id) DO UPDATE SET briefing=EXCLUDED.briefing, generated_at=EXCLUDED.generated_at`,
      [couple_id, JSON.stringify(briefing)]
    );
    res.json({ briefing });
  } catch (err) {
    console.error("Final interview briefing error:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/final-interview/message", async (req, res) => {
  const { couple_id, message, speaker } = req.body;
  if (!couple_id || !message?.trim()) return res.status(400).json({ error: "couple_id and message required." });

  const members = await db.getAll("SELECT * FROM individuals WHERE couple_id = $1", [couple_id]);
  const [p1, p2] = members;
  const row = await db.getOne("SELECT * FROM final_interviews WHERE couple_id = $1", [couple_id]);
  if (!row || !row.briefing || row.briefing === "{}")
    return res.status(400).json({ error: "Briefing has not been generated yet." });

  const isStart = message.trim() === "__START__";
  // This is a shared, one-device joint session -- every real turn must be
  // attributed to one of the two spouses so Seven can track who said what
  // instead of guessing from content.
  if (!isStart) {
    const validNames = members.map(m => m.name);
    if (!speaker || !validNames.includes(speaker))
      return res.status(400).json({ error: "A speaker (one of the two spouses) is required for each message." });
  }

  const briefing = JSON.parse(row.briefing);
  const history  = JSON.parse(row.messages || "[]");
  const userContent = isStart ? "Please begin." : `${speaker}: ${message.trim()}`;
  const messagesToSend = isStart ? [{ role: "user", content: userContent }] : [...history, { role: "user", content: userContent }];
  if (!isStart) history.push({ role: "user", content: userContent });

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  let fullResponse = "";
  try {
    const stream = anthropic.messages.stream({
      model: "claude-sonnet-4-6", max_tokens: 1200,
      system: buildFinalInterviewSessionPrompt(p1?.name || "Partner 1", p2?.name || "Partner 2", briefing),
      messages: messagesToSend
    });
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        fullResponse += event.delta.text;
        res.write(`data: ${JSON.stringify({ text: event.delta.text })}\n\n`);
      }
    }
    history.push({ role: "assistant", content: fullResponse });
    await db.run("UPDATE final_interviews SET messages = $1 WHERE couple_id = $2", [JSON.stringify(history), couple_id]);
    res.write("data: [DONE]\n\n");
  } catch (err) {
    res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
  } finally { res.end(); }
});

app.post("/api/final-interview/complete", async (req, res) => {
  const { couple_id } = req.body;
  await db.run("UPDATE final_interviews SET completed = 1, completed_at = NOW() WHERE couple_id = $1", [couple_id]);
  res.json({ success: true });
});

// ─── My Insights (full history, shared or not) ────────────────────────────────

app.get("/api/insights/mine/:individual_id", async (req, res) => {
  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [req.params.individual_id]);
  if (!individual) return res.status(404).json({ error: "Individual not found" });

  const insights = await getAllInsightsForIndividual(req.params.individual_id);
  res.json({ insights, domains_total: DOMAINS.length });
});

// ─── Shared Insights ──────────────────────────────────────────────────────────

app.post("/api/insights/share", async (req, res) => {
  const { individual_id, insight_text, domain_index, season_tags } = req.body;
  if (!individual_id || !insight_text?.trim()) return res.status(400).json({ error: "individual_id and insight_text required" });

  const individual = await db.getOne("SELECT * FROM individuals WHERE id = $1", [individual_id]);
  if (!individual) return res.status(404).json({ error: "Individual not found" });

  const trimmedText = insight_text.trim();

  // Idempotent: a double-click or retry on the same insight should return
  // the existing share, not create a second identical card on the dashboard.
  const existing = await db.getOne(
    `SELECT id FROM shared_insights
     WHERE couple_id = $1 AND shared_by = $2
       AND domain_index IS NOT DISTINCT FROM $3 AND insight_text = $4`,
    [individual.couple_id, individual_id, domain_index ?? null, trimmedText]
  );
  if (existing) return res.json({ id: existing.id, success: true, already_shared: true });

  const id = generateId();
  await db.run(
    "INSERT INTO shared_insights (id, couple_id, shared_by, domain_index, insight_text, season_tags) VALUES ($1,$2,$3,$4,$5,$6)",
    [id, individual.couple_id, individual_id, domain_index ?? null, trimmedText, JSON.stringify(season_tags || [])]
  );
  res.json({ id, success: true });
});

app.get("/api/insights/:couple_id", async (req, res) => {
  const viewer_id = req.query.viewer_id;
  const rows = await db.getAll(
    `SELECT si.*, i.name as shared_by_name FROM shared_insights si
     JOIN individuals i ON si.shared_by = i.id
     WHERE si.couple_id = $1 ORDER BY si.shared_at DESC`,
    [req.params.couple_id]
  );
  res.json(rows.map(r => ({
    id: r.id, shared_by: r.shared_by, shared_by_name: r.shared_by_name,
    domain_index: r.domain_index, domain_name: r.domain_index != null ? (DOMAINS[r.domain_index]?.name || null) : null,
    insight_text: r.insight_text, season_tags: JSON.parse(r.season_tags || "[]"),
    discussion_status: r.discussion_status, coffee_date: r.coffee_date,
    shared_at: r.shared_at, read_at: r.read_at, is_mine: r.shared_by === viewer_id
  })));
});

app.post("/api/insights/:id/read",    async (req, res) => { await db.run("UPDATE shared_insights SET discussion_status='read', read_at=NOW() WHERE id=$1 AND discussion_status='shared'", [req.params.id]); res.json({ success: true }); });
app.post("/api/insights/:id/discuss", async (req, res) => { await db.run("UPDATE shared_insights SET discussion_status='discussion_requested' WHERE id=$1", [req.params.id]); res.json({ success: true }); });
app.post("/api/insights/:id/coffee",  async (req, res) => {
  const { coffee_date } = req.body;
  if (!coffee_date?.trim()) return res.status(400).json({ error: "coffee_date required" });
  await db.run("UPDATE shared_insights SET discussion_status='scheduled', coffee_date=$1 WHERE id=$2", [coffee_date.trim(), req.params.id]);
  res.json({ success: true });
});

// ─── Errors ───────────────────────────────────────────────────────────────────

app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));
app.use((err, req, res, next) => {
  console.error(`${req.method} ${req.originalUrl} failed:`, err);
  if (res.headersSent) {
    try { res.write(`data: ${JSON.stringify({ error: "Something went wrong." })}\n\n`); } catch {}
    return res.end();
  }
  res.status(500).json({ error: "Something went wrong. Please try again." });
});
process.on("unhandledRejection", err => console.error("Unhandled rejection:", err));

// ─── Start ────────────────────────────────────────────────────────────────────

db.initSchema()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`7 Seasons running at http://localhost:${PORT}`);
      if (!process.env.ANTHROPIC_API_KEY) console.warn("WARNING: ANTHROPIC_API_KEY not set");
    });
  })
  .catch(err => {
    console.error("Failed to initialize database:", err);
    process.exit(1);
  });
