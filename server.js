require("dotenv").config();

const multer = require("multer");
const express = require("express");
const session = require("express-session");
const path = require("path");
const fs = require("fs");
const https = require("https");
const crypto = require("crypto");
const bcrypt = require("bcrypt");
const nodemailer = require("nodemailer");

const { db, initDB } = require("./db");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === "production";
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : __dirname;
const SESSION_SECRET = process.env.SESSION_SECRET;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = Number(process.env.SMTP_PORT || 587);
const SMTP_SECURE = process.env.SMTP_SECURE === "true";
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const SMTP_FROM = process.env.SMTP_FROM || SMTP_USER;
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_SMS_FROM = process.env.TWILIO_SMS_FROM;
const TWILIO_WHATSAPP_FROM = process.env.TWILIO_WHATSAPP_FROM;
const GOOGLE_MAPS_API_KEY = process.env.GOOGLE_MAPS_API_KEY || "";
const RECAPTCHA_SITE_KEY = process.env.RECAPTCHA_SITE_KEY || "";
const RECAPTCHA_SECRET_KEY = process.env.RECAPTCHA_SECRET_KEY || "";

if (!SESSION_SECRET) {
  throw new Error("SESSION_SECRET is not set. Configure it in .env.");
}

if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
  throw new Error("ADMIN_EMAIL and ADMIN_PASSWORD must be set in .env.");
}

const customerNotificationStreams = new Map();
const tailorNotificationStreams = new Map();

class LowDbSessionStore extends session.Store {
  get(sid, callback) {
    (async () => {
      await db.read();
      db.data.sessions ||= {};
      const record = db.data.sessions[sid];
      if (!record) return callback(null, null);

      if (record.expiresAt && record.expiresAt <= Date.now()) {
        delete db.data.sessions[sid];
        await db.write();
        return callback(null, null);
      }

      callback(null, record.session || null);
    })().catch((err) => callback(err));
  }

  set(sid, sessionData, callback) {
    (async () => {
      await db.read();
      db.data.sessions ||= {};
      const expiresAt = sessionData?.cookie?.expires
        ? new Date(sessionData.cookie.expires).getTime()
        : null;
      db.data.sessions[sid] = {
        session: sessionData,
        expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
      };
      await db.write();
      callback?.(null);
    })().catch((err) => callback?.(err));
  }

  destroy(sid, callback) {
    (async () => {
      await db.read();
      db.data.sessions ||= {};
      delete db.data.sessions[sid];
      await db.write();
      callback?.(null);
    })().catch((err) => callback?.(err));
  }

  touch(sid, sessionData, callback) {
    // Avoid write amplification on every request; session content is persisted on set/destroy.
    callback?.(null);
  }
}

const sessionStore = new LowDbSessionStore();

function nextId() {
  return Date.now() + Math.floor(Math.random() * 10000);
}

function getTailorIdFromSession(sessionTailor, tailors) {
  if (!sessionTailor) return null;
  if (sessionTailor.id) {
    const byId = (tailors || []).find(
      (t) => String(t.id) === String(sessionTailor.id)
    );
    if (byId) return byId.id;
  }
  if (!sessionTailor.email) return null;
  const tailor = (tailors || []).find((t) => t.email === sessionTailor.email);
  return tailor?.id || null;
}

function parseMaybeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function getChatPreviewText(message) {
  if (!message) return "";
  if (message.messageType === "completion_date" && message.completionDate) {
    return `Completion date: ${message.completionDate}`;
  }
  return message.text || (message.imageUrl ? "Photo" : "");
}

function getCustomerIdFromSession(sessionUser, users) {
  if (!sessionUser) return null;
  if (sessionUser.id != null) {
    const byId = (users || []).find((u) => String(u.id) === String(sessionUser.id));
    if (byId) return byId.id;
  }
  if (!sessionUser.email) return null;
  const byEmail = (users || []).find((u) => u.email === sessionUser.email);
  return byEmail?.id ?? null;
}

function getCustomerTailorLinksForCustomer(customerId, measurements, orders, chats) {
  const set = new Set();
  (measurements || []).forEach((m) => {
    if (String(m.customerId) === String(customerId) && m.tailorId != null) {
      set.add(String(m.tailorId));
    }
  });
  (orders || []).forEach((o) => {
    if (String(o.customerId) === String(customerId) && o.tailorId != null) {
      set.add(String(o.tailorId));
    }
  });
  (chats || []).forEach((msg) => {
    if (String(msg.customerId) === String(customerId) && msg.tailorId != null) {
      set.add(String(msg.tailorId));
    }
  });
  return set;
}

function getCustomerTailorLinksForTailor(tailorId, measurements, orders, chats) {
  const set = new Set();
  (measurements || []).forEach((m) => {
    if (String(m.tailorId) === String(tailorId) && m.customerId != null) {
      set.add(String(m.customerId));
    }
  });
  (orders || []).forEach((o) => {
    if (String(o.tailorId) === String(tailorId) && o.customerId != null) {
      set.add(String(o.customerId));
    }
  });
  (chats || []).forEach((msg) => {
    if (String(msg.tailorId) === String(tailorId) && msg.customerId != null) {
      set.add(String(msg.customerId));
    }
  });
  return set;
}

function getLinkedCustomerIdsForTailor(tailorId, measurements, orders, chats, trusts) {
  const set = getCustomerTailorLinksForTailor(tailorId, measurements, orders, chats);
  (trusts || []).forEach((t) => {
    if (String(t.tailorId) === String(tailorId) && t.customerId != null) {
      set.add(String(t.customerId));
    }
  });
  return set;
}

function sendSSE(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function broadcastCustomerNotification(customerId, payload) {
  const streams = customerNotificationStreams.get(customerId);
  if (!streams || streams.size === 0) return;
  streams.forEach((res) => sendSSE(res, payload));
}

function broadcastTailorNotification(tailorId, payload) {
  const streams = tailorNotificationStreams.get(tailorId);
  if (!streams || streams.size === 0) return;
  streams.forEach((res) => sendSSE(res, payload));
}

async function sendEmailAlert(to, subject, text) {
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS || !SMTP_FROM || !to) return;

  const transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_SECURE,
    auth: {
      user: SMTP_USER,
      pass: SMTP_PASS,
    },
  });

  await transporter.sendMail({
    from: SMTP_FROM,
    to,
    subject,
    text,
  });
}

function sendTwilioMessage({ from, to, body }) {
  return new Promise((resolve, reject) => {
    if (!TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !from || !to || !body) {
      return resolve();
    }

    const postData = new URLSearchParams({
      From: from,
      To: to,
      Body: body,
    }).toString();

    const req = https.request(
      {
        hostname: "api.twilio.com",
        path: `/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json`,
        method: "POST",
        auth: `${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(postData),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
            return;
          }
          reject(
            new Error(
              `Twilio send failed (${res.statusCode}): ${Buffer.concat(chunks).toString()}`
            )
          );
        });
      }
    );

    req.on("error", reject);
    req.write(postData);
    req.end();
  });
}

function isValidPassword(password) {
  return typeof password === "string" && password.length >= 8;
}

function generateResetToken() {
  return crypto.randomBytes(32).toString("hex");
}

function hashResetToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function buildAbsoluteUrl(req, relativePath) {
  return `${req.protocol}://${req.get("host")}${relativePath}`;
}

function setResetToken(record, token) {
  record.resetTokenHash = hashResetToken(token);
  record.resetToken = null;
  record.resetExpires = Date.now() + 10 * 60 * 1000;
}

function clearResetToken(record) {
  record.resetTokenHash = null;
  record.resetToken = null;
  record.resetExpires = null;
}

function findRecordByResetToken(records, token) {
  const tokenHash = hashResetToken(token);
  return (records || []).find((record) => {
    const expires = Number(record?.resetExpires);
    if (!Number.isFinite(expires) || expires <= Date.now()) return false;
    if (record?.resetTokenHash && record.resetTokenHash === tokenHash) return true;
    // Legacy fallback for plaintext reset tokens saved before hashing was introduced.
    return record?.resetToken && record.resetToken === token;
  });
}

async function sendPasswordResetEmail({ req, to, roleLabel, resetLink }) {
  const canSendEmail = Boolean(SMTP_HOST && SMTP_USER && SMTP_PASS && SMTP_FROM && to);
  if (!canSendEmail) return false;
  try {
    await sendEmailAlert(
      to,
      `SewMeUp ${roleLabel} password reset`,
      `Use this link to reset your password (valid for 10 minutes): ${buildAbsoluteUrl(req, resetLink)}`
    );
    return true;
  } catch (err) {
    console.error(`${roleLabel} reset email failed:`, err?.message || err);
    return false;
  }
}

function verifyRecaptchaToken(token, remoteIp = "") {
  return new Promise((resolve, reject) => {
    if (!RECAPTCHA_SECRET_KEY) {
      return resolve({ ok: false, reason: "captcha_not_configured" });
    }
    if (!token) {
      return resolve({ ok: false, reason: "captcha_missing" });
    }

    const postData = new URLSearchParams({
      secret: RECAPTCHA_SECRET_KEY,
      response: token,
      remoteip: remoteIp || "",
    }).toString();

    const req = https.request(
      {
        hostname: "www.google.com",
        path: "/recaptcha/api/siteverify",
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(postData),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (d) => chunks.push(d));
        res.on("end", () => {
          try {
            const raw = Buffer.concat(chunks).toString("utf8");
            const parsed = JSON.parse(raw);
            resolve({
              ok: Boolean(parsed?.success),
              reason: Array.isArray(parsed?.["error-codes"])
                ? parsed["error-codes"].join(",")
                : "",
            });
          } catch (err) {
            reject(err);
          }
        });
      }
    );

    req.on("error", reject);
    req.write(postData);
    req.end();
  });
}

async function sendCustomerDecisionAlerts(customer, status, tailorName, reason = "") {
  const decisionWord = status === "accepted" ? "accepted" : "rejected";
  const reasonText = reason ? ` Reason: ${reason}` : "";
  const text = `${tailorName} has ${decisionWord} your measurement submission.${reasonText}`;
  const subject = `SewMeUp update: measurement ${decisionWord}`;
  const phone = customer?.phone ? String(customer.phone) : "";
  const smsTo = phone && phone.startsWith("+") ? phone : phone ? `+${phone}` : "";
  const whatsappTo = smsTo ? `whatsapp:${smsTo}` : "";

  const tasks = [
    sendEmailAlert(customer?.email, subject, text),
    sendTwilioMessage({ from: TWILIO_SMS_FROM, to: smsTo, body: text }),
    sendTwilioMessage({ from: TWILIO_WHATSAPP_FROM, to: whatsappTo, body: text }),
  ];

  const results = await Promise.allSettled(tasks);
  results.forEach((r) => {
    if (r.status === "rejected") {
      console.error("Alert channel failed:", r.reason?.message || r.reason);
    }
  });
}


/* ======================================================
   ✅ INIT DATABASE
====================================================== */
initDB();

(async () => {
  await db.read();
  db.data.users ||= [];
  db.data.tailors ||= [];
  db.data.admins ||= [];
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.notifications ||= [];
  db.data.chats ||= [];
  db.data.trusts ||= [];
  db.data.sessions ||= {};

  const normalizeMaybeNumber = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : value;
  };

  // Normalize legacy ID fields to avoid number/string mismatch bugs.
  db.data.users = db.data.users.map((u) => ({
    ...u,
    id: normalizeMaybeNumber(u.id),
    profileImageUrl: u.profileImageUrl || "",
    resetToken: u.resetToken ?? null,
    resetTokenHash: u.resetTokenHash ?? null,
    resetExpires: u.resetExpires ?? null,
  }));
  db.data.measurements = db.data.measurements.map((m) => ({
    ...m,
    id: normalizeMaybeNumber(m.id),
    customerId: normalizeMaybeNumber(m.customerId),
    tailorId: normalizeMaybeNumber(m.tailorId),
  }));
  db.data.orders = db.data.orders.map((o) => ({
    ...o,
    id: normalizeMaybeNumber(o.id),
    measurementId: normalizeMaybeNumber(o.measurementId),
    customerId: normalizeMaybeNumber(o.customerId),
    tailorId: normalizeMaybeNumber(o.tailorId),
  }));
  db.data.notifications = db.data.notifications.map((n) => ({
    ...n,
    id: normalizeMaybeNumber(n.id),
    customerId: n.customerId == null ? n.customerId : normalizeMaybeNumber(n.customerId),
    tailorId: n.tailorId == null ? n.tailorId : normalizeMaybeNumber(n.tailorId),
    measurementId: n.measurementId == null ? n.measurementId : normalizeMaybeNumber(n.measurementId),
  }));
  db.data.chats = db.data.chats.map((m) => ({
    ...m,
    id: normalizeMaybeNumber(m.id),
    customerId: normalizeMaybeNumber(m.customerId),
    tailorId: normalizeMaybeNumber(m.tailorId),
    senderId: normalizeMaybeNumber(m.senderId),
  }));

  // Backfill account snapshot on legacy measurements for reliable tailor-side account display.
  db.data.measurements = db.data.measurements.map((m) => {
    const user = db.data.users.find((u) => String(u.id) === String(m.customerId));
    if (m.accountSnapshot?.email || m.accountSnapshot?.phone || m.accountSnapshot?.name) {
      return m;
    }
    return {
      ...m,
      accountSnapshot: {
        id: user?.id || m.customerId || null,
        name: user?.name || "",
        email: user?.email || "",
        phone: user?.phone || "",
      },
    };
  });

  // Normalize legacy tailor records so old accounts populate profile popup fields.
  db.data.tailors = db.data.tailors.map((tailor) => {
    const matchingUser = db.data.users.find((u) => u.email === tailor.email);
    return {
      ...tailor,
      fullname: tailor.fullname || tailor.name || matchingUser?.name || "",
      email: tailor.email || matchingUser?.email || "",
      businessName: tailor.businessName || "",
      phone: tailor.phone || matchingUser?.phone || "",
      businessLocation: tailor.businessLocation || "",
      businessDigitalAddress: tailor.businessDigitalAddress || "",
      businessMapUrl: tailor.businessMapUrl || "",
      profileImageUrl: tailor.profileImageUrl || "",
      resetToken: tailor.resetToken ?? null,
      resetTokenHash: tailor.resetTokenHash ?? null,
      resetExpires: tailor.resetExpires ?? null,
    };
  });

  // Bootstrap/sync persistent admin account from .env.
  const adminRecord = db.data.admins.find((a) => a.email === ADMIN_EMAIL);
  if (!adminRecord) {
    const hashedAdminPassword = await bcrypt.hash(ADMIN_PASSWORD, 10);
    db.data.admins.push({
      id: Date.now(),
      email: ADMIN_EMAIL,
      password: hashedAdminPassword,
      resetToken: null,
      resetTokenHash: null,
      resetExpires: null,
    });
  } else {
    const passwordMatches = await bcrypt.compare(ADMIN_PASSWORD, adminRecord.password);
    if (!passwordMatches) {
      adminRecord.password = await bcrypt.hash(ADMIN_PASSWORD, 10);
      clearResetToken(adminRecord);
    }
    adminRecord.resetTokenHash = adminRecord.resetTokenHash ?? null;
    adminRecord.resetToken = adminRecord.resetToken ?? null;
    adminRecord.resetExpires = adminRecord.resetExpires ?? null;
  }

  await db.write();
})();

/* ======================================================
   ✅ MIDDLEWARE
====================================================== */
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
if (IS_PROD) {
  app.set("trust proxy", 1);
}

app.use(
  session({
    store: sessionStore,
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: IS_PROD,
    },
  })
);

// Guard protected pages before static middleware serves html files directly.
app.use((req, res, next) => {
  const userOnlyPages = new Set([
    "/dashboard.html",
    "/measurements.html",
    "/orders.html",
    "/submitted-status.html",
    "/customer-chat.html",
  ]);
  const tailorOnlyPages = new Set([
    "/tailor-dashboard.html",
    "/tailor-measurements.html",
    "/tailor-measurement-view.html",
    "/tailor-approvals.html",
    "/tailor-chat.html",
  ]);
  const adminOnlyPages = new Set([
    "/admin-dashboard.html",
  ]);

  if (userOnlyPages.has(req.path) && !req.session.user) {
    return res.redirect("/login.html");
  }

  if (tailorOnlyPages.has(req.path) && !req.session.tailor) {
    return res.redirect("/tailor-login.html");
  }

  if (adminOnlyPages.has(req.path) && !req.session.admin) {
    return res.redirect("/admin-login.html");
  }

  next();
});

app.use(express.static(path.join(__dirname, "public")));

/* ======================================================
   ✅ IMAGE UPLOAD SETUP
====================================================== */

const uploadDir = path.join(DATA_DIR, "uploads");
fs.mkdirSync(uploadDir, { recursive: true });
app.use("/uploads", express.static(uploadDir));

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const originalName = path.basename(String(file.originalname || "file"));
    const safeOriginalName = originalName.replace(/[^a-zA-Z0-9._-]/g, "_");
    const uniqueName =
      Date.now() + "-" + Math.round(Math.random() * 1e9) + "-" + safeOriginalName;
    cb(null, uniqueName);
  },
});

const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024 } });

/* ======================================================
   ✅ AUTH MIDDLEWARE
====================================================== */
function requireLogin(req, res, next) {
  if (!req.session.user) {
    if (req.path.startsWith("/api/")) {
      return res.status(401).json({ success: false, message: "Login required" });
    }
    return res.redirect("/login.html");
  }
  next();
}

function requireTailorLogin(req, res, next) {
  if (!req.session.tailor) {
    if (req.path.startsWith("/api/")) {
      return res.status(401).json({ success: false, message: "Tailor login required" });
    }
    return res.redirect("/tailor-login.html");
  }
  next();
}

function requireAdminLogin(req, res, next) {
  if (!req.session.admin) {
    if (req.path.startsWith("/api/")) {
      return res.status(401).json({ success: false, message: "Admin login required" });
    }
    return res.redirect("/admin-login.html");
  }
  next();
}

/* ======================================================
   ✅ HOME ROUTE
====================================================== */
app.get("/", (req, res) => {
  if (req.session.admin) return res.redirect("/admin-dashboard.html");
  if (req.session.tailor) return res.redirect("/tailor-dashboard.html");
  if (req.session.user) return res.redirect("/dashboard.html");

  res.redirect("/login.html");
});

/* ======================================================
   ✅ CUSTOMER AUTH
====================================================== */

/* ---------- CUSTOMER SIGNUP ---------- */
app.post("/signup", async (req, res) => {
  const { name, phone, email, password } = req.body;

  if (!name || !phone || !email || !password)
    return res.json({ success: false, message: "All fields are required!" });

  await db.read();
  db.data.users ||= [];

  if (db.data.users.find(u => u.email === email))
    return res.json({ success: false, message: "User already exists!" });

  const hashed = await bcrypt.hash(password, 10);

  const user = {
    id: Date.now(),
    name,
    phone,
    email,
    password: hashed,
    resetToken: null,
    resetTokenHash: null,
    resetExpires: null,
  };
  db.data.users.push(user);
  await db.write();

  req.session.user = { id: user.id, name: user.name, phone: user.phone, email: user.email };
  req.session.save((err) => {
    if (err) {
      console.error("Failed to save customer signup session:", err);
      return res.status(500).json({ success: false, message: "Session save failed" });
    }
    return res.json({ success: true, redirect: "/dashboard.html" });
  });
});

/* ---------- CUSTOMER LOGIN ---------- */
app.post("/login", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password)
    return res.send("❌ Email and password required!");

  await db.read();
  db.data.users ||= [];

  const user = db.data.users.find((u) => u.email === email);
  if (!user) return res.send("❌ User not found!");

  const match = await bcrypt.compare(password, user.password);
  if (!match) return res.send("❌ Wrong password!");

  req.session.user = { id: user.id, name: user.name, phone: user.phone, email: user.email };
  req.session.save((err) => {
    if (err) {
      console.error("Failed to save customer login session:", err);
      return res.status(500).send("Session save failed. Please try again.");
    }
    return res.redirect("/dashboard.html");
  });
});

/* ---------- CUSTOMER LOGOUT ---------- */
app.get("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/login.html"));
});

/* ======================================================
   ✅ CUSTOMER PASSWORD RESET
====================================================== */

app.post("/forgot", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!email) {
    return res.status(400).json({ success: false, message: "Email is required" });
  }

  await db.read();
  db.data.users ||= [];

  const user = db.data.users.find((u) => String(u.email || "").toLowerCase() === email);
  const genericMessage = "If the email exists, you can continue to reset.";
  if (!user) {
    return res.json({ success: true, message: genericMessage });
  }

  return res.json({
    success: true,
    message: "Email verified. Open the reset page.",
    resetLink: `/reset.html?email=${encodeURIComponent(email)}`,
  });
});

app.post("/reset", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const newPassword = String(req.body?.newPassword || "");
  if (!email || !newPassword) {
    return res.status(400).json({
      success: false,
      message: "Email and new password are required",
    });
  }
  if (!isValidPassword(newPassword)) {
    return res.status(400).json({
      success: false,
      message: "Password must be at least 8 characters long",
    });
  }

  await db.read();
  db.data.users ||= [];

  const user = db.data.users.find((u) => String(u.email || "").toLowerCase() === email);
  if (!user) {
    return res.status(400).json({
      success: false,
      message: "Account not found",
    });
  }

  user.password = await bcrypt.hash(newPassword, 10);
  clearResetToken(user);
  await db.write();

  res.json({
    success: true,
    message: "Password reset successful",
    redirect: "/login.html",
  });
});
app.post("/tailor-signup", async (req, res) => {
  const { fullname, businessName, email, phone, password } = req.body; // Added phone
  if (!fullname || !businessName || !email || !password)
    return res.send("❌ Full Name, Business Name, Email and Password are required!");

  await db.read();
  db.data.tailors ||= [];

  if (db.data.tailors.find((t) => t.email === email))
    return res.send("❌ Tailor already exists!");

  const hashed = await bcrypt.hash(password, 10);

  const tailor = {
    id: Date.now(),
    fullname,
    email,
    businessName,
    phone: phone || "", // Save phone number (can be empty)
    password: hashed,
    resetToken: null,
    resetTokenHash: null,
    resetExpires: null,
  };

  db.data.tailors.push(tailor);
  await db.write();

  req.session.tailor = {
    id: tailor.id,
    fullname: tailor.fullname,
    businessName: tailor.businessName || "",
    email: tailor.email,
    phone: tailor.phone,
  };

  res.redirect("/tailor-dashboard.html");
});

app.post("/tailor-login", async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password)
    return res.send("❌ Email and password required!");

  await db.read();
  db.data.tailors ||= [];

  const tailor = db.data.tailors.find((t) => t.email === email);
  if (!tailor) return res.send("❌ Tailor not found!");

  const match = await bcrypt.compare(password, tailor.password);
  if (!match) return res.send("❌ Wrong password!");

  req.session.tailor = {
    id: tailor.id,
    fullname: tailor.fullname,
    email: tailor.email,
  };

  res.redirect("/tailor-dashboard.html");
});

app.post("/tailor-forgot", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!email) {
    return res.status(400).json({ success: false, message: "Email is required" });
  }

  await db.read();
  db.data.tailors ||= [];

  const tailor = db.data.tailors.find((t) => String(t.email || "").toLowerCase() === email);
  const genericMessage = "If the email exists, you can continue to reset.";
  if (!tailor) {
    return res.json({ success: true, message: genericMessage });
  }

  return res.json({
    success: true,
    message: "Email verified. Open the reset page.",
    resetLink: `/tailor-reset.html?email=${encodeURIComponent(email)}`,
  });
});

app.post("/tailor-reset", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const newPassword = String(req.body?.newPassword || "");
  if (!email || !newPassword) {
    return res.status(400).json({
      success: false,
      message: "Email and new password are required",
    });
  }
  if (!isValidPassword(newPassword)) {
    return res.status(400).json({
      success: false,
      message: "Password must be at least 8 characters long",
    });
  }

  await db.read();
  db.data.tailors ||= [];

  const tailor = db.data.tailors.find((t) => String(t.email || "").toLowerCase() === email);
  if (!tailor) {
    return res.status(400).json({
      success: false,
      message: "Account not found",
    });
  }

  tailor.password = await bcrypt.hash(newPassword, 10);
  clearResetToken(tailor);
  await db.write();

  res.json({
    success: true,
    message: "Password reset successful",
    redirect: "/tailor-login.html",
  });
});

app.get("/api/captcha-config", (req, res) => {
  res.json({
    success: true,
    recaptchaSiteKey: RECAPTCHA_SITE_KEY,
  });
});
app.get("/tailor-logout", (req, res) => {
  req.session.destroy(() => res.redirect("/tailor-login.html"));
});

/* ======================================================
   ✅ TAILOR PROFILE API
====================================================== */

app.get("/api/tailor-data", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.tailors ||= [];

  // Find the logged-in tailor by session ID, with email fallback for legacy sessions.
  let tailor = db.data.tailors.find(t => t.id === req.session.tailor.id);
  if (!tailor && req.session.tailor?.email) {
    tailor = db.data.tailors.find(t => t.email === req.session.tailor.email);
  }
  if (!tailor) return res.status(404).json({ success: false, message: "Tailor not found" });

  // Send the data
  res.json({
    fullname: tailor.fullname || tailor.name || "",
    businessName: tailor.businessName || "",
    phone: tailor.phone || "",
    email: tailor.email || "",
    businessLocation: tailor.businessLocation || "",
    businessDigitalAddress: tailor.businessDigitalAddress || "",
    businessMapUrl: tailor.businessMapUrl || "",
    profileImageUrl: tailor.profileImageUrl || ""
  });
});

app.get("/api/maps-config", requireTailorLogin, (req, res) => {
  res.json({
    googleMapsApiKey: GOOGLE_MAPS_API_KEY,
  });
});

app.post("/api/tailor-update-profile", requireTailorLogin, async (req, res) => {
  const {
    fullname,
    businessName,
    phone,
    email,
    businessLocation,
    businessDigitalAddress,
    businessMapUrl,
    profileImageUrl
  } = req.body;
  if (!fullname || !email) return res.json({ success: false, message: "Name and Email are required" });


  await db.read();
  db.data.tailors ||= [];

  const tailor = db.data.tailors.find(t => t.id === req.session.tailor.id);
  if (!tailor) return res.json({ success: false, message: "Tailor not found" });

  // Update data
  tailor.fullname = fullname;
  tailor.businessName = businessName;
  tailor.phone = phone || "";
  tailor.email = email;
  tailor.businessLocation = businessLocation || "";
  tailor.businessDigitalAddress = businessDigitalAddress || "";
  tailor.businessMapUrl = businessMapUrl || "";
  if (typeof profileImageUrl === "string" && profileImageUrl.trim()) {
    tailor.profileImageUrl = profileImageUrl.trim();
  }

  await db.write();

  // Update session
  req.session.tailor.fullname = fullname;
  req.session.tailor.businessName = businessName;
  req.session.tailor.phone = phone || "";
  req.session.tailor.email = email;

  res.json({ success: true });
});

/* ======================================================
   ✅ FIXED HARDCODED ADMIN LOGIN
====================================================== */

app.post("/admin-login", async (req, res) => {
  const { email, password } = req.body;

  await db.read();
  db.data.admins ||= [];

  const admin = db.data.admins.find((a) => a.email === email);
  let valid = false;

  if (admin) {
    valid = await bcrypt.compare(password, admin.password);
  } else if (email === ADMIN_EMAIL && password === ADMIN_PASSWORD) {
    // Backward-compatible fallback for older setups.
    valid = true;
  }

  if (!valid) {
    return res.status(401).json({
      success: false,
      message: "Wrong Admin Credentials",
    });
  }

  req.session.admin = {
    email,
  };

  res.json({
    success: true,
    redirect: "/admin-dashboard.html",
  });
});

app.post("/admin-forgot", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!email) {
    return res.status(400).json({ success: false, message: "Email is required" });
  }

  await db.read();
  db.data.admins ||= [];

  const admin = db.data.admins.find((a) => String(a.email || "").toLowerCase() === email);
  const genericMessage = "If the email exists, you can continue to reset.";
  if (!admin) {
    return res.json({
      success: true,
      message: genericMessage,
    });
  }

  res.json({
    success: true,
    message: "Email verified. Open the reset page.",
    resetLink: `/admin-reset.html?email=${encodeURIComponent(email)}`,
  });
});

app.post("/admin-reset", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const newPassword = String(req.body?.newPassword || "");
  if (!email || !newPassword) {
    return res.status(400).json({
      success: false,
      message: "Email and new password are required",
    });
  }
  if (!isValidPassword(newPassword)) {
    return res.status(400).json({
      success: false,
      message: "Password must be at least 8 characters long",
    });
  }

  await db.read();
  db.data.admins ||= [];

  const admin = db.data.admins.find((a) => String(a.email || "").toLowerCase() === email);
  if (!admin) {
    return res.status(400).json({ success: false, message: "Account not found" });
  }

  admin.password = await bcrypt.hash(newPassword, 10);
  clearResetToken(admin);
  await db.write();

  res.json({ success: true, message: "Password reset successful" });
});
app.get("/admin-logout", (req, res) => {
  req.session.destroy(() => res.redirect("/admin-login.html"));
});

/* ======================================================
   ✅ PROTECTED PAGES
====================================================== */

app.get("/dashboard.html", requireLogin, (req, res) =>
  res.sendFile(path.join(__dirname, "public", "dashboard.html"))
);

app.get("/tailor-dashboard.html", requireTailorLogin, (req, res) =>
  res.sendFile(path.join(__dirname, "public", "tailor-dashboard.html"))
);

app.get("/tailor-approvals.html", requireTailorLogin, (req, res) =>
  res.sendFile(path.join(__dirname, "public", "tailor-approvals.html"))
);

app.get("/admin-dashboard.html", requireAdminLogin, (req, res) =>
  res.sendFile(path.join(__dirname, "public", "admin-dashboard.html"))
);

/* ======================================================
   ✅ START SERVER
====================================================== */

app.listen(PORT, "0.0.0.0", () => {
  console.log(`🚀 SewMeUp running at http://localhost:${PORT}`);
});

// Get current customer profile
app.get("/api/customer-profile", requireLogin, async (req, res) => {
  await db.read();
  const user = db.data.users.find(u => String(u.id) === String(req.session.user.id));
  res.json({ 
    name: user?.name || "",
    phone: user?.phone || "",
    email: user?.email || "",
    profileImageUrl: user?.profileImageUrl || ""
  });
});

// Update customer profile
app.post("/api/update-customer-profile", requireLogin, async (req, res) => {
  const { name, phone, email, profileImageUrl } = req.body;
  await db.read();
  const user = db.data.users.find(u => String(u.id) === String(req.session.user.id));
  if (!user) return res.json({ success: false, message: "User not found" });

  user.name = name;
  user.phone = phone;
  user.email = email;
  if (typeof profileImageUrl === "string") {
    user.profileImageUrl = profileImageUrl;
  }
  await db.write();

  res.json({ success: true });
});

app.delete("/api/customer-account", requireLogin, async (req, res) => {
  await db.read();
  db.data.users ||= [];
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.notifications ||= [];
  db.data.chats ||= [];
  db.data.trusts ||= [];

  const customerId = getCustomerIdFromSession(req.session.user, db.data.users);
  if (!customerId) {
    return res.status(401).json({ success: false, message: "Customer session invalid" });
  }

  const beforeUsers = db.data.users.length;
  db.data.users = db.data.users.filter((u) => String(u.id) !== String(customerId));
  if (db.data.users.length === beforeUsers) {
    return res.status(404).json({ success: false, message: "Account not found" });
  }

  db.data.measurements = db.data.measurements.filter(
    (m) => String(m.customerId) !== String(customerId)
  );
  db.data.orders = db.data.orders.filter((o) => String(o.customerId) !== String(customerId));
  db.data.notifications = db.data.notifications.filter(
    (n) => String(n.customerId) !== String(customerId)
  );
  db.data.chats = db.data.chats.filter((m) => String(m.customerId) !== String(customerId));
  db.data.trusts = db.data.trusts.filter((t) => String(t.customerId) !== String(customerId));
  customerNotificationStreams.delete(customerId);

  await db.write();

  req.session.destroy(() => {
    res.json({
      success: true,
      message: "Account deleted permanently. You can sign up again with the same email.",
      redirect: "/signup.html",
    });
  });
});

app.post("/api/customer-profile-image", requireLogin, upload.single("image"), async (req, res) => {
  const file = req.file;
  if (!file) {
    return res.status(400).json({ success: false, message: "Image file is required" });
  }
  if (!String(file.mimetype || "").startsWith("image/")) {
    return res.status(400).json({ success: false, message: "Only image files are allowed" });
  }

  await db.read();
  const user = db.data.users.find(u => String(u.id) === String(req.session.user.id));
  if (!user) return res.status(404).json({ success: false, message: "User not found" });

  const imageUrl = `/uploads/${file.filename}`;
  user.profileImageUrl = imageUrl;
  await db.write();

  res.json({ success: true, url: imageUrl });
});

app.post("/api/tailor-profile-image", requireTailorLogin, upload.single("image"), async (req, res) => {
  const file = req.file;
  if (!file) {
    return res.status(400).json({ success: false, message: "Image file is required" });
  }
  if (!String(file.mimetype || "").startsWith("image/")) {
    return res.status(400).json({ success: false, message: "Only image files are allowed" });
  }

  await db.read();
  let tailor = db.data.tailors.find(t => String(t.id) === String(req.session.tailor.id));
  if (!tailor && req.session.tailor?.email) {
    tailor = db.data.tailors.find(t => t.email === req.session.tailor.email);
  }
  if (!tailor) return res.status(404).json({ success: false, message: "Tailor not found" });

  const imageUrl = `/uploads/${file.filename}`;
  tailor.profileImageUrl = imageUrl;
  await db.write();

  res.json({ success: true, url: imageUrl });
});

app.post("/api/update-tailor", async (req, res) => {
  if (!req.session.tailor) return res.status(401).json({ success: false });

  const {
    fullname,
    email,
    phone,
    businessName,
    businessLocation,
    businessDigitalAddress,
    businessMapUrl,
    profileImageUrl
  } = req.body;
  await db.read();

  const tailor = db.data.tailors.find(t => t.id === req.session.tailor.id);
  if (!tailor) return res.status(404).json({ success: false });

  tailor.fullname = fullname;
  tailor.businessName = businessName || tailor.businessName;
  tailor.email = email;
  tailor.phone = phone;
  tailor.businessLocation = businessLocation || "";
  tailor.businessDigitalAddress = businessDigitalAddress || "";
  tailor.businessMapUrl = businessMapUrl || "";
  if (typeof profileImageUrl === "string" && profileImageUrl.trim()) {
    tailor.profileImageUrl = profileImageUrl.trim();
  }

  await db.write();

  // Update session
  req.session.tailor.fullname = fullname;
  req.session.tailor.email = email;
  req.session.tailor.phone = phone;

  res.json({ success: true });
});

app.delete("/api/tailor-account", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.tailors ||= [];
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.notifications ||= [];
  db.data.chats ||= [];
  db.data.trusts ||= [];

  const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  const beforeTailors = db.data.tailors.length;
  db.data.tailors = db.data.tailors.filter((t) => String(t.id) !== String(tailorId));
  if (db.data.tailors.length === beforeTailors) {
    return res.status(404).json({ success: false, message: "Account not found" });
  }

  db.data.measurements = db.data.measurements.filter((m) => String(m.tailorId) !== String(tailorId));
  db.data.orders = db.data.orders.filter((o) => String(o.tailorId) !== String(tailorId));
  db.data.notifications = db.data.notifications.filter((n) => String(n.tailorId) !== String(tailorId));
  db.data.chats = db.data.chats.filter((m) => String(m.tailorId) !== String(tailorId));
  db.data.trusts = db.data.trusts.filter((t) => String(t.tailorId) !== String(tailorId));
  tailorNotificationStreams.delete(tailorId);

  await db.write();

  req.session.destroy(() => {
    res.json({
      success: true,
      message: "Account deleted permanently. You can sign up again with the same email.",
      redirect: "/tailor-signup.html",
    });
  });
});

app.post("/api/trust", async (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ message: "Login required" });
  }

  const { tailorId } = req.body;

  await db.read();

  db.data.trusts ||= [];

  const customerId = req.session.user.id;

  // ✅ Check if already trusted
  const alreadyTrusted = db.data.trusts.find(
    (t) => t.customerId === customerId && t.tailorId == tailorId
  );

  if (alreadyTrusted) {
    return res.json({
      success: false,
      message: "You already trusted this tailor",
    });
  }

  // ✅ Save Trust
  db.data.trusts.push({
    id: Date.now(),
    customerId,
    tailorId,
  });

  await db.write();

  res.json({
    success: true,
    message: "Trust added successfully",
  });
});

app.get("/api/tailors", async (req, res) => {
  await db.read();

  const tailors = db.data.tailors.map((t) => {
    const trustCount = db.data.trusts.filter(
      (tr) => tr.tailorId == t.id
    ).length;

    return {
      id: t.id,
      fullname: t.fullname,
      email: t.email,
      businessName: t.businessName || "",
      phone: t.phone || "",
      businessLocation: t.businessLocation || "",
      businessDigitalAddress: t.businessDigitalAddress || "",
      businessMapUrl: t.businessMapUrl || "",
      profileImageUrl: t.profileImageUrl || "",
      trust: trustCount,
    };
  });

  res.json(tailors);
});

app.get("/api/tailors/:id", async (req, res) => {
  await db.read();
  db.data.tailors ||= [];

  const tailor = db.data.tailors.find((t) => String(t.id) === String(req.params.id));
  if (!tailor) {
    return res.status(404).json({ success: false, message: "Tailor not found" });
  }

  const trustCount = db.data.trusts.filter((tr) => tr.tailorId == tailor.id).length;

  res.json({
    id: tailor.id,
    fullname: tailor.fullname || tailor.name || "",
    businessName: tailor.businessName || "",
    email: tailor.email || "",
    phone: tailor.phone || "",
    businessLocation: tailor.businessLocation || "",
    businessDigitalAddress: tailor.businessDigitalAddress || "",
    businessMapUrl: tailor.businessMapUrl || "",
    profileImageUrl: tailor.profileImageUrl || "",
    trust: trustCount
  });
});

// Customer notifications (e.g., accepted measurements)
app.get("/api/customer-notifications", requireLogin, async (req, res) => {
  await db.read();
  db.data.notifications ||= [];

  const notifications = db.data.notifications
    .filter((n) => n.customerId === req.session.user.id)
    .sort((a, b) => b.id - a.id);

  const unreadCount = notifications.filter((n) => !n.read).length;
  res.json({ notifications, unreadCount });
});

app.post("/api/customer-notifications/:id/read", requireLogin, async (req, res) => {
  await db.read();
  db.data.notifications ||= [];

  const notification = db.data.notifications.find(
    (n) => n.id === Number(req.params.id) && n.customerId === req.session.user.id
  );

  if (!notification) {
    return res.status(404).json({ success: false, message: "Notification not found" });
  }

  notification.read = true;
  await db.write();

  const unreadCount = db.data.notifications.filter(
    (n) => n.customerId === req.session.user.id && !n.read
  ).length;
  broadcastCustomerNotification(req.session.user.id, {
    type: "notification.read",
    notificationId: notification.id,
    unreadCount,
  });

  res.json({ success: true, unreadCount });
});

app.post("/api/customer-notifications/read-all", requireLogin, async (req, res) => {
  await db.read();
  db.data.notifications ||= [];

  db.data.notifications.forEach((n) => {
    if (n.customerId === req.session.user.id) n.read = true;
  });
  await db.write();

  broadcastCustomerNotification(req.session.user.id, {
    type: "notification.read_all",
    unreadCount: 0,
  });

  res.json({ success: true, unreadCount: 0 });
});

app.get("/api/customer-notifications/stream", requireLogin, async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const customerId = req.session.user.id;
  if (!customerNotificationStreams.has(customerId)) {
    customerNotificationStreams.set(customerId, new Set());
  }
  customerNotificationStreams.get(customerId).add(res);

  await db.read();
  db.data.notifications ||= [];
  const unreadCount = db.data.notifications.filter(
    (n) => n.customerId === customerId && !n.read
  ).length;
  sendSSE(res, { type: "notification.init", unreadCount });

  const heartbeat = setInterval(() => {
    sendSSE(res, { type: "heartbeat", at: new Date().toISOString() });
  }, 20000);

  req.on("close", () => {
    clearInterval(heartbeat);
    const streams = customerNotificationStreams.get(customerId);
    if (!streams) return;
    streams.delete(res);
    if (streams.size === 0) {
      customerNotificationStreams.delete(customerId);
    }
  });
});

// Tailor notifications with unread count
app.get("/api/tailor-notifications", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.notifications ||= [];
  db.data.tailors ||= [];

  const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  const notifications = db.data.notifications
    .filter((n) => n.tailorId === tailorId)
    .sort((a, b) => b.id - a.id);
  const unreadCount = notifications.filter((n) => !n.read).length;

  res.json({ notifications, unreadCount });
});

app.post("/api/tailor-notifications/:id/read", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.notifications ||= [];
  db.data.tailors ||= [];

  const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  const notification = db.data.notifications.find(
    (n) => n.id === Number(req.params.id) && n.tailorId === tailorId
  );
  if (!notification) {
    return res.status(404).json({ success: false, message: "Notification not found" });
  }

  notification.read = true;
  await db.write();

  const unreadCount = db.data.notifications.filter((n) => n.tailorId === tailorId && !n.read).length;
  broadcastTailorNotification(tailorId, {
    type: "tailor.notification.read",
    notificationId: notification.id,
    unreadCount,
  });

  res.json({ success: true, unreadCount });
});

app.post("/api/tailor-notifications/read-all", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.notifications ||= [];
  db.data.tailors ||= [];

  const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  db.data.notifications.forEach((n) => {
    if (n.tailorId === tailorId) n.read = true;
  });
  await db.write();

  broadcastTailorNotification(tailorId, {
    type: "tailor.notification.read_all",
    unreadCount: 0,
  });

  res.json({ success: true, unreadCount: 0 });
});

app.get("/api/tailor-notifications/stream", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.notifications ||= [];
  db.data.tailors ||= [];

  const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  if (!tailorNotificationStreams.has(tailorId)) {
    tailorNotificationStreams.set(tailorId, new Set());
  }
  tailorNotificationStreams.get(tailorId).add(res);

  const unreadCount = db.data.notifications.filter((n) => n.tailorId === tailorId && !n.read).length;
  sendSSE(res, { type: "tailor.notification.init", unreadCount });

  const heartbeat = setInterval(() => {
    sendSSE(res, { type: "heartbeat", at: new Date().toISOString() });
  }, 20000);

  req.on("close", () => {
    clearInterval(heartbeat);
    const streams = tailorNotificationStreams.get(tailorId);
    if (!streams) return;
    streams.delete(res);
    if (streams.size === 0) {
      tailorNotificationStreams.delete(tailorId);
    }
  });
});

// Accepted measurements snapshot for customer future reference
app.get("/api/customer-accepted-measurements", requireLogin, async (req, res) => {
  await db.read();
  db.data.orders ||= [];
  db.data.tailors ||= [];

  const accepted = db.data.orders
    .filter((o) => o.customerId === req.session.user.id && o.status === "accepted")
    .sort((a, b) => b.id - a.id)
    .map((o) => {
      const tailor = db.data.tailors.find((t) => t.id == o.tailorId);
      return {
        id: o.id,
        tailorName: tailor?.fullname || "Tailor",
        status: o.status,
        acceptedAt: o.acceptedAt || o.createdAt || null,
        measurement: o.measurementSnapshot || null,
      };
    });

  res.json(accepted);
});

// Customer submission status timeline (pending/accepted/rejected)
app.get("/api/customer-submission-statuses", requireLogin, async (req, res) => {
  try {
    await db.read();
    db.data.measurements ||= [];
    db.data.orders ||= [];
    db.data.tailors ||= [];

    const measurements = Array.isArray(db.data.measurements) ? db.data.measurements.filter(Boolean) : [];
    const orders = Array.isArray(db.data.orders) ? db.data.orders.filter(Boolean) : [];
    const tailors = Array.isArray(db.data.tailors) ? db.data.tailors.filter(Boolean) : [];

    const customerId = req.session.user.id;

    const submissions = measurements
      .filter((m) => {
        const ownerId = m.customerId ?? m.userId;
        return String(ownerId) === String(customerId);
      })
      .sort((a, b) => Number(b.id || 0) - Number(a.id || 0))
      .map((m) => {
        const order = orders.find((o) => String(o.measurementId) === String(m.id));
        const tailor = tailors.find((t) => String(t.id) === String(m.tailorId));
        const snapshot = order?.measurementSnapshot || {};
        const detailData = (snapshot && typeof snapshot.data === "object" && snapshot.data) ||
          (m && typeof m.data === "object" && m.data) || {};

        const status = order?.status || "pending";
        const updatedAt = order?.acceptedAt || order?.rejectedAt || order?.createdAt || m.submittedAt || null;

        return {
          measurementId: m.id,
          tailorId: m.tailorId || null,
          tailorName: tailor?.fullname || "Tailor",
          customerName: snapshot.fullName || m.fullName || m.name || "",
          phone: snapshot.phone || m.phone || "",
          gender: snapshot.gender || m.gender || "Unspecified",
          submittedAt: snapshot.submittedAt || m.submittedAt || m.createdAt || null,
          status,
          updatedAt,
          rejectedReason: order?.rejectedReason || "",
          details: detailData,
        };
      });

    res.json(submissions);
  } catch (error) {
    console.error("Failed to load customer submission statuses:", error);
    res.status(500).json({ success: false, message: "Failed to load statuses" });
  }
});

// Customer submits measurements
app.post("/measurements", requireLogin, upload.any(), async (req, res) => {
  const { fullName, phone, gender, tailorId } = req.body;
  const customerId = Number(req.session.user.id);

  if (!fullName || !phone || !tailorId) {
    return res.status(400).send("Missing required fields");
  }

  await db.read();
  db.data.measurements ||= [];
  db.data.notifications ||= [];
  db.data.users ||= [];

  const excluded = new Set(["fullName", "phone", "gender", "tailorId"]);
  const data = {};

  Object.entries(req.body).forEach(([key, value]) => {
    if (!excluded.has(key) && value !== "" && value != null) {
      data[key] = value;
    }
  });

  const uploadedFiles = Array.isArray(req.files) ? req.files : [];
  const styleFieldNames = new Set(["styleImages", "styleFiles", "styleImagesInput"]);
  const materialFieldNames = new Set(["materialImages", "materialFiles", "materialImagesInput"]);

  const styleImages = uploadedFiles
    .filter((f) => styleFieldNames.has(f.fieldname))
    .map((f) => `/uploads/${f.filename}`);
  const materialImages = uploadedFiles
    .filter((f) => materialFieldNames.has(f.fieldname))
    .map((f) => `/uploads/${f.filename}`);
  const uploadedImages = uploadedFiles
    .filter((f) => !styleFieldNames.has(f.fieldname) && !materialFieldNames.has(f.fieldname))
    .map((f) => `/uploads/${f.filename}`);

  if (styleImages.length) data.styleImages = styleImages;
  if (materialImages.length) data.materialImages = materialImages;
  if (uploadedImages.length) data.uploadedImages = uploadedImages;

  const accountUser = db.data.users.find(
    (u) => String(u.id) === String(req.session.user.id)
  );

  const measurement = {
    id: Date.now(),
    customerId: Number.isFinite(customerId) ? customerId : req.session.user.id,
    tailorId: Number(tailorId),
    fullName,
    phone,
    gender: gender || "Unspecified",
    data,
    read: false,
    submittedAt: new Date().toLocaleString(),
    accountSnapshot: {
      id: accountUser?.id || req.session.user.id || null,
      name: accountUser?.name || req.session.user?.name || "",
      email: accountUser?.email || req.session.user?.email || "",
      phone: accountUser?.phone || req.session.user?.phone || "",
    },
  };

  db.data.measurements.push(measurement);
  const tailorNotification = {
    id: nextId(),
    tailorId: Number(tailorId),
    type: "new_measurement",
    message: `New measurement submitted by ${fullName}.`,
    measurementId: measurement.id,
    createdAt: new Date().toISOString(),
    read: false,
  };
  db.data.notifications.push(tailorNotification);
  await db.write();

  const unreadCount = db.data.notifications.filter(
    (n) => n.tailorId === Number(tailorId) && !n.read
  ).length;
  broadcastTailorNotification(Number(tailorId), {
    type: "tailor.notification.created",
    notification: tailorNotification,
    unreadCount,
  });

  res.redirect("/measurements.html?submitted=1");
});

// Tailor inbox list
app.get("/api/tailor-measurements", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.measurements ||= [];
  db.data.tailors ||= [];

  let tailorId = req.session.tailor?.id;
  if (!tailorId && req.session.tailor?.email) {
    const tailor = db.data.tailors.find((t) => t.email === req.session.tailor.email);
    tailorId = tailor?.id;
  }
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  const tailorMeasurements = db.data.measurements
    .filter((m) => m.tailorId == tailorId)
    .sort((a, b) => b.id - a.id)
    .map((m) => ({
      id: m.id,
      fullName: m.fullName,
      phone: m.phone,
      submittedAt: m.submittedAt,
      read: Boolean(m.read),
    }));

  res.json(tailorMeasurements);
});

// Tailor opens one measurement
app.get("/api/tailor-measurements/:id", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.measurements ||= [];
  db.data.tailors ||= [];
  db.data.users ||= [];

  let tailorId = req.session.tailor?.id;
  if (!tailorId && req.session.tailor?.email) {
    const tailor = db.data.tailors.find((t) => t.email === req.session.tailor.email);
    tailorId = tailor?.id;
  }
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  const id = Number(req.params.id);
  const measurement = db.data.measurements.find(
    (m) => m.id === id && m.tailorId == tailorId
  );

  if (!measurement) {
    return res.status(404).json({ message: "Measurement not found" });
  }

  measurement.read = true;
  await db.write();

  // Prefer stored account snapshot from submit time for stable identification.
  const snapshot = measurement.accountSnapshot || {};

  // Match the same customer record used by /api/customer-profile.
  // Handle legacy data where IDs may be stored with different types.
  const customerById = db.data.users.find(
    (u) => String(u.id) === String(measurement.customerId)
  );
  const customerByPhone = db.data.users.find(
    (u) => String(u.phone || "") === String(measurement.phone || "")
  );
  const customerByName = db.data.users.find(
    (u) =>
      String(u.name || "").trim().toLowerCase() ===
      String(measurement.fullName || "").trim().toLowerCase()
  );
  const customer = customerById || customerByPhone || customerByName || null;

  res.json({
    ...measurement,
    accountDetails: {
      id: snapshot.id || customer?.id || measurement.customerId || null,
      name: snapshot.name || customer?.name || "",
      email: snapshot.email || customer?.email || "",
      phone: snapshot.phone || customer?.phone || "",
    },
    clientDetails: {
      name: measurement.fullName || "",
      phone: measurement.phone || "",
      gender: measurement.gender || "Unspecified",
      submittedAt: measurement.submittedAt || "",
    },
  });
});

// Tailor deletes one measurement
app.delete("/api/tailor-measurements/:id", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.measurements ||= [];
  db.data.tailors ||= [];

  let tailorId = req.session.tailor?.id;
  if (!tailorId && req.session.tailor?.email) {
    const tailor = db.data.tailors.find((t) => t.email === req.session.tailor.email);
    tailorId = tailor?.id;
  }
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  const id = Number(req.params.id);
  const index = db.data.measurements.findIndex(
    (m) => m.id === id && m.tailorId == tailorId
  );

  if (index === -1) {
    return res.status(404).json({ message: "Measurement not found" });
  }

  db.data.measurements.splice(index, 1);
  await db.write();

  res.json({ success: true });
});

// Tailor approval dashboard data
app.get("/api/tailor-approval-dashboard", requireTailorLogin, async (req, res) => {
  try {
    await db.read();
    db.data.measurements ||= [];
    db.data.orders ||= [];
    db.data.tailors ||= [];

    const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
    if (!tailorId) {
      return res.status(401).json({ success: false, message: "Tailor session invalid" });
    }

    const orders = Array.isArray(db.data.orders) ? db.data.orders.filter(Boolean) : [];
    const measurements = Array.isArray(db.data.measurements) ? db.data.measurements.filter(Boolean) : [];

    const tailorOrders = orders
      .filter((o) => String(o.tailorId) === String(tailorId))
      .sort((a, b) => Number(b.id || 0) - Number(a.id || 0));

    const decidedMeasurementIds = new Set(
      tailorOrders.map((o) => String(o.measurementId))
    );

    const pending = measurements
      .filter(
        (m) =>
          String(m.tailorId) === String(tailorId) &&
          !decidedMeasurementIds.has(String(m.id))
      )
      .sort((a, b) => Number(b.id || 0) - Number(a.id || 0));

    const accepted = tailorOrders.filter((o) => o.status === "accepted");
    const rejected = tailorOrders.filter((o) => o.status === "rejected");

    res.json({
      summary: {
        pending: pending.length,
        accepted: accepted.length,
        rejected: rejected.length,
      },
      pending,
      accepted,
      rejected,
    });
  } catch (error) {
    console.error("Failed to build tailor approval dashboard:", error);
    res.status(500).json({
      success: false,
      message: "Failed to build tailor approval dashboard",
    });
  }
});

// Tailor accepts measurement as order
app.post("/api/tailor-orders/:id", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.notifications ||= [];
  db.data.users ||= [];
  db.data.tailors ||= [];

  const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  const id = Number(req.params.id);
  const measurement = db.data.measurements.find(
    (m) => m.id === id && m.tailorId == tailorId
  );

  if (!measurement) {
    return res.status(404).json({ message: "Measurement not found" });
  }

  const existing = db.data.orders.find((o) => o.measurementId === id);
  if (existing) {
    return res.json({
      success: true,
      message: `Measurement already ${existing.status}`,
      status: existing.status,
    });
  }

  const timestamp = new Date().toISOString();
  const tailor = db.data.tailors.find((t) => t.id == measurement.tailorId);
  const tailorName = tailor?.fullname || "Your tailor";
  const orderId = nextId();
  const notificationId = nextId();

  db.data.orders.push({
    id: orderId,
    measurementId: id,
    tailorId: measurement.tailorId,
    customerId: measurement.customerId,
    status: "accepted",
    createdAt: timestamp,
    acceptedAt: timestamp,
    measurementSnapshot: {
      fullName: measurement.fullName,
      phone: measurement.phone,
      gender: measurement.gender,
      submittedAt: measurement.submittedAt,
      data: measurement.data,
    },
  });

  const notification = {
    id: notificationId,
    customerId: measurement.customerId,
    type: "measurement_accepted",
    message: `${tailorName} accepted your measurement submission.`,
    measurementId: measurement.id,
    orderStatus: "accepted",
    createdAt: timestamp,
    read: false,
  };
  db.data.notifications.push(notification);
  const tailorNotification = {
    id: nextId(),
    tailorId: measurement.tailorId,
    type: "measurement_accepted_by_tailor",
    message: `You accepted ${measurement.fullName}'s measurement.`,
    measurementId: measurement.id,
    orderStatus: "accepted",
    createdAt: timestamp,
    read: false,
  };
  db.data.notifications.push(tailorNotification);

  await db.write();
  const unreadCount = db.data.notifications.filter(
    (n) => n.customerId === measurement.customerId && !n.read
  ).length;
  const tailorUnreadCount = db.data.notifications.filter(
    (n) => n.tailorId === measurement.tailorId && !n.read
  ).length;
  broadcastCustomerNotification(measurement.customerId, {
    type: "notification.created",
    notification,
    unreadCount,
  });
  broadcastTailorNotification(measurement.tailorId, {
    type: "tailor.notification.created",
    notification: tailorNotification,
    unreadCount: tailorUnreadCount,
  });

  const customer = db.data.users.find((u) => u.id === measurement.customerId);
  await sendCustomerDecisionAlerts(customer, "accepted", tailorName);

  res.json({
    success: true,
    message: "Order accepted and customer notified",
  });
});

// Tailor rejects measurement with reason
app.post("/api/tailor-orders/:id/reject", requireTailorLogin, async (req, res) => {
  const reason = (req.body.reason || "").trim();
  if (!reason) {
    return res.status(400).json({ success: false, message: "Rejection reason is required" });
  }

  await db.read();
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.notifications ||= [];
  db.data.users ||= [];
  db.data.tailors ||= [];

  const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  const id = Number(req.params.id);
  const measurement = db.data.measurements.find(
    (m) => m.id === id && m.tailorId == tailorId
  );
  if (!measurement) {
    return res.status(404).json({ success: false, message: "Measurement not found" });
  }

  const existing = db.data.orders.find((o) => o.measurementId === id);
  if (existing) {
    return res.json({
      success: true,
      message: `Measurement already ${existing.status}`,
      status: existing.status,
    });
  }

  const timestamp = new Date().toISOString();
  const tailor = db.data.tailors.find((t) => t.id == measurement.tailorId);
  const tailorName = tailor?.fullname || "Your tailor";
  const orderId = nextId();
  const notificationId = nextId();

  db.data.orders.push({
    id: orderId,
    measurementId: id,
    tailorId: measurement.tailorId,
    customerId: measurement.customerId,
    status: "rejected",
    createdAt: timestamp,
    rejectedAt: timestamp,
    rejectedReason: reason,
    measurementSnapshot: {
      fullName: measurement.fullName,
      phone: measurement.phone,
      gender: measurement.gender,
      submittedAt: measurement.submittedAt,
      data: measurement.data,
    },
  });

  const notification = {
    id: notificationId,
    customerId: measurement.customerId,
    type: "measurement_rejected",
    message: `${tailorName} rejected your measurement submission. Reason: ${reason}`,
    measurementId: measurement.id,
    orderStatus: "rejected",
    reason,
    createdAt: timestamp,
    read: false,
  };
  db.data.notifications.push(notification);
  const tailorNotification = {
    id: nextId(),
    tailorId: measurement.tailorId,
    type: "measurement_rejected_by_tailor",
    message: `You rejected ${measurement.fullName}'s measurement. Reason: ${reason}`,
    measurementId: measurement.id,
    orderStatus: "rejected",
    reason,
    createdAt: timestamp,
    read: false,
  };
  db.data.notifications.push(tailorNotification);

  await db.write();
  const unreadCount = db.data.notifications.filter(
    (n) => n.customerId === measurement.customerId && !n.read
  ).length;
  const tailorUnreadCount = db.data.notifications.filter(
    (n) => n.tailorId === measurement.tailorId && !n.read
  ).length;
  broadcastCustomerNotification(measurement.customerId, {
    type: "notification.created",
    notification,
    unreadCount,
  });
  broadcastTailorNotification(measurement.tailorId, {
    type: "tailor.notification.created",
    notification: tailorNotification,
    unreadCount: tailorUnreadCount,
  });

  const customer = db.data.users.find((u) => u.id === measurement.customerId);
  await sendCustomerDecisionAlerts(customer, "rejected", tailorName, reason);

  res.json({
    success: true,
    message: "Order rejected and customer notified",
  });
});

/* ======================================================
   CHAT APIs (CUSTOMER + TAILOR)
====================================================== */

app.get("/api/chat/customer/conversations", requireLogin, async (req, res) => {
  await db.read();
  db.data.users ||= [];
  db.data.tailors ||= [];
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.chats ||= [];
  db.data.trusts ||= [];

  const customerId = getCustomerIdFromSession(req.session.user, db.data.users);
  if (!customerId) {
    return res.status(401).json({ success: false, message: "Customer session invalid" });
  }

  const linkedTailorIds = getCustomerTailorLinksForCustomer(
    customerId,
    db.data.measurements,
    db.data.orders,
    db.data.chats
  );
  db.data.trusts.forEach((t) => {
    if (String(t.customerId) === String(customerId) && t.tailorId != null) {
      linkedTailorIds.add(String(t.tailorId));
    }
  });

  const conversations = Array.from(linkedTailorIds)
    .map((tailorIdStr) => {
      const tailor = db.data.tailors.find((t) => String(t.id) === String(tailorIdStr));

      const messages = db.data.chats
        .filter(
          (m) =>
            String(m.customerId) === String(customerId) &&
            String(m.tailorId) === String(tailorIdStr)
        )
        .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());

      const lastMessage = messages[messages.length - 1] || null;
      const unreadCount = messages.filter(
        (m) => m.senderRole === "tailor" && !m.readByCustomer
      ).length;
      const resolvedTailorName =
        tailor?.fullname ||
        tailor?.name ||
        tailor?.businessName ||
        lastMessage?.tailorNameSnapshot ||
        "Tailor";
      const resolvedTailorImage =
        tailor?.profileImageUrl ||
        db.data.tailors.find((t) => {
          if (!lastMessage) return false;
          const snapshotName = String(lastMessage.tailorNameSnapshot || "").trim().toLowerCase();
          const snapshotBusiness = String(lastMessage.tailorBusinessNameSnapshot || "").trim().toLowerCase();
          const targetName = String(t.fullname || t.name || "").trim().toLowerCase();
          const targetBusiness = String(t.businessName || "").trim().toLowerCase();
          return (
            (snapshotName && targetName && snapshotName === targetName) ||
            (snapshotBusiness && targetBusiness && snapshotBusiness === targetBusiness)
          );
        })?.profileImageUrl ||
        "";

      return {
        tailorId: tailor?.id ?? parseMaybeNumber(tailorIdStr) ?? tailorIdStr,
        tailorName: resolvedTailorName,
        tailorBusinessName: tailor?.businessName || lastMessage?.tailorBusinessNameSnapshot || "",
        tailorProfileImageUrl: resolvedTailorImage,
        lastMessageText: getChatPreviewText(lastMessage),
        lastMessageAt: lastMessage?.createdAt || null,
        unreadCount,
      };
    })
    .filter(Boolean)
    .sort(
      (a, b) =>
        new Date(b.lastMessageAt || 0).getTime() - new Date(a.lastMessageAt || 0).getTime()
    );

  res.json({ success: true, conversations });
});

app.get("/api/chat/customer/messages/:tailorId", requireLogin, async (req, res) => {
  await db.read();
  db.data.users ||= [];
  db.data.tailors ||= [];
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.chats ||= [];
  db.data.trusts ||= [];

  const customerId = getCustomerIdFromSession(req.session.user, db.data.users);
  if (!customerId) {
    return res.status(401).json({ success: false, message: "Customer session invalid" });
  }

  const tailor = db.data.tailors.find((t) => String(t.id) === String(req.params.tailorId));
  if (!tailor) {
    return res.status(404).json({ success: false, message: "Tailor not found" });
  }

  const linkedTailorIds = getCustomerTailorLinksForCustomer(
    customerId,
    db.data.measurements,
    db.data.orders,
    db.data.chats
  );
  db.data.trusts.forEach((t) => {
    if (String(t.customerId) === String(customerId) && t.tailorId != null) {
      linkedTailorIds.add(String(t.tailorId));
    }
  });
  if (!linkedTailorIds.has(String(tailor.id))) {
    return res.status(403).json({ success: false, message: "No chat access for this tailor yet" });
  }

  const messages = db.data.chats
    .filter(
      (m) =>
        String(m.customerId) === String(customerId) &&
        String(m.tailorId) === String(tailor.id)
    )
    .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());

  let changed = false;
  messages.forEach((m) => {
    if (m.senderRole === "tailor" && !m.readByCustomer) {
      m.readByCustomer = true;
      changed = true;
    }
  });
  if (changed) {
    await db.write();
  }

  res.json({
    success: true,
    counterpart: {
      id: tailor.id,
      name: tailor.fullname || tailor.name || tailor.businessName || "Tailor",
      businessName: tailor.businessName || "",
      profileImageUrl: tailor.profileImageUrl || "",
    },
    messages,
  });
});

app.post("/api/chat/customer/messages/:tailorId", requireLogin, async (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) {
    return res.status(400).json({ success: false, message: "Message text is required" });
  }

  await db.read();
  db.data.users ||= [];
  db.data.tailors ||= [];
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.chats ||= [];
  db.data.trusts ||= [];
  db.data.notifications ||= [];

  const customerId = getCustomerIdFromSession(req.session.user, db.data.users);
  if (!customerId) {
    return res.status(401).json({ success: false, message: "Customer session invalid" });
  }

  const tailor = db.data.tailors.find((t) => String(t.id) === String(req.params.tailorId));
  if (!tailor) {
    return res.status(404).json({ success: false, message: "Tailor not found" });
  }

  const linkedTailorIds = getCustomerTailorLinksForCustomer(
    customerId,
    db.data.measurements,
    db.data.orders,
    db.data.chats
  );
  db.data.trusts.forEach((t) => {
    if (String(t.customerId) === String(customerId) && t.tailorId != null) {
      linkedTailorIds.add(String(t.tailorId));
    }
  });
  if (!linkedTailorIds.has(String(tailor.id))) {
    return res.status(403).json({ success: false, message: "No chat access for this tailor yet" });
  }

  const message = {
    id: nextId(),
    customerId,
    tailorId: tailor.id,
    customerNameSnapshot: req.session.user?.name || db.data.users.find((u) => String(u.id) === String(customerId))?.name || "Customer",
    customerPhoneSnapshot: req.session.user?.phone || db.data.users.find((u) => String(u.id) === String(customerId))?.phone || "",
    tailorNameSnapshot: tailor.fullname || tailor.name || tailor.businessName || "Tailor",
    tailorBusinessNameSnapshot: tailor.businessName || "",
    senderRole: "customer",
    senderId: customerId,
    text: text.slice(0, 2000),
    createdAt: new Date().toISOString(),
    readByCustomer: true,
    readByTailor: false,
  };

  const senderName =
    req.session.user?.name ||
    db.data.users.find((u) => String(u.id) === String(customerId))?.name ||
    "Customer";
  const preview = message.text.length > 60 ? `${message.text.slice(0, 60)}...` : message.text;
  const tailorNotification = {
    id: nextId(),
    tailorId: tailor.id,
    customerId,
    type: "new_chat_message",
    message: `${senderName}: ${preview}`,
    chatCustomerId: customerId,
    chatTailorId: tailor.id,
    messageKind: "text",
    createdAt: message.createdAt,
    read: false,
  };

  db.data.chats.push(message);
  db.data.notifications.push(tailorNotification);
  await db.write();
  const tailorUnreadCount = db.data.notifications.filter(
    (n) => String(n.tailorId) === String(tailor.id) && !n.read
  ).length;
  broadcastTailorNotification(tailor.id, {
    type: "tailor.notification.created",
    notification: tailorNotification,
    unreadCount: tailorUnreadCount,
  });

  res.json({ success: true, message });
});

app.post("/api/chat/customer/messages/:tailorId/image", requireLogin, upload.single("image"), async (req, res) => {
  await db.read();
  db.data.users ||= [];
  db.data.tailors ||= [];
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.chats ||= [];
  db.data.trusts ||= [];
  db.data.notifications ||= [];

  const customerId = getCustomerIdFromSession(req.session.user, db.data.users);
  if (!customerId) {
    return res.status(401).json({ success: false, message: "Customer session invalid" });
  }

  const tailor = db.data.tailors.find((t) => String(t.id) === String(req.params.tailorId));
  if (!tailor) {
    return res.status(404).json({ success: false, message: "Tailor not found" });
  }

  const linkedTailorIds = getCustomerTailorLinksForCustomer(
    customerId,
    db.data.measurements,
    db.data.orders,
    db.data.chats
  );
  db.data.trusts.forEach((t) => {
    if (String(t.customerId) === String(customerId) && t.tailorId != null) {
      linkedTailorIds.add(String(t.tailorId));
    }
  });
  if (!linkedTailorIds.has(String(tailor.id))) {
    return res.status(403).json({ success: false, message: "No chat access for this tailor yet" });
  }

  const file = req.file;
  if (!file) {
    return res.status(400).json({ success: false, message: "Image file is required" });
  }
  if (!String(file.mimetype || "").startsWith("image/")) {
    return res.status(400).json({ success: false, message: "Only image files are allowed" });
  }

  const message = {
    id: nextId(),
    customerId,
    tailorId: tailor.id,
    customerNameSnapshot: req.session.user?.name || db.data.users.find((u) => String(u.id) === String(customerId))?.name || "Customer",
    customerPhoneSnapshot: req.session.user?.phone || db.data.users.find((u) => String(u.id) === String(customerId))?.phone || "",
    tailorNameSnapshot: tailor.fullname || tailor.name || tailor.businessName || "Tailor",
    tailorBusinessNameSnapshot: tailor.businessName || "",
    senderRole: "customer",
    senderId: customerId,
    text: "",
    imageUrl: `/uploads/${file.filename}`,
    createdAt: new Date().toISOString(),
    readByCustomer: true,
    readByTailor: false,
  };

  const senderName =
    req.session.user?.name ||
    db.data.users.find((u) => String(u.id) === String(customerId))?.name ||
    "Customer";
  const tailorNotification = {
    id: nextId(),
    tailorId: tailor.id,
    customerId,
    type: "new_chat_message",
    message: `${senderName} sent you an image.`,
    chatCustomerId: customerId,
    chatTailorId: tailor.id,
    messageKind: "image",
    createdAt: message.createdAt,
    read: false,
  };

  db.data.chats.push(message);
  db.data.notifications.push(tailorNotification);
  await db.write();
  const tailorUnreadCount = db.data.notifications.filter(
    (n) => String(n.tailorId) === String(tailor.id) && !n.read
  ).length;
  broadcastTailorNotification(tailor.id, {
    type: "tailor.notification.created",
    notification: tailorNotification,
    unreadCount: tailorUnreadCount,
  });

  res.json({ success: true, message });
});

app.get("/api/chat/tailor/conversations", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.users ||= [];
  db.data.tailors ||= [];
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.chats ||= [];
  db.data.trusts ||= [];

  const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  const linkedCustomerIds = getLinkedCustomerIdsForTailor(
    tailorId,
    db.data.measurements,
    db.data.orders,
    db.data.chats,
    db.data.trusts
  );

  const conversations = Array.from(linkedCustomerIds)
    .map((customerIdStr) => {
      const customer = db.data.users.find((u) => String(u.id) === String(customerIdStr));

      const messages = db.data.chats
        .filter(
          (m) =>
            String(m.customerId) === String(customerIdStr) &&
            String(m.tailorId) === String(tailorId)
        )
        .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());

      const lastMessage = messages[messages.length - 1] || null;
      const unreadCount = messages.filter(
        (m) => m.senderRole === "customer" && !m.readByTailor
      ).length;
      const resolvedCustomerName =
        customer?.name ||
        lastMessage?.customerNameSnapshot ||
        "Customer";
      const resolvedCustomerPhone =
        customer?.phone ||
        lastMessage?.customerPhoneSnapshot ||
        "";
      const resolvedCustomerImage =
        customer?.profileImageUrl ||
        db.data.users.find((u) => {
          if (!lastMessage) return false;
          const snapshotName = String(lastMessage.customerNameSnapshot || "").trim().toLowerCase();
          const snapshotPhone = String(lastMessage.customerPhoneSnapshot || "").trim();
          const targetName = String(u.name || "").trim().toLowerCase();
          const targetPhone = String(u.phone || "").trim();
          return (
            (snapshotName && targetName && snapshotName === targetName) ||
            (snapshotPhone && targetPhone && snapshotPhone === targetPhone)
          );
        })?.profileImageUrl ||
        "";

      return {
        customerId: customer?.id ?? parseMaybeNumber(customerIdStr) ?? customerIdStr,
        customerName: resolvedCustomerName,
        customerPhone: resolvedCustomerPhone,
        customerProfileImageUrl: resolvedCustomerImage,
        lastMessageText: getChatPreviewText(lastMessage),
        lastMessageAt: lastMessage?.createdAt || null,
        unreadCount,
      };
    })
    .filter(Boolean)
    .sort(
      (a, b) =>
        new Date(b.lastMessageAt || 0).getTime() - new Date(a.lastMessageAt || 0).getTime()
    );

  res.json({ success: true, conversations });
});

app.get("/api/chat/tailor/available-customers", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.users ||= [];
  db.data.tailors ||= [];
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.chats ||= [];
  db.data.trusts ||= [];

  const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }

  const linkedCustomerIds = getLinkedCustomerIdsForTailor(
    tailorId,
    db.data.measurements,
    db.data.orders,
    db.data.chats,
    db.data.trusts
  );

  const customers = Array.from(linkedCustomerIds)
    .map((customerIdStr) => db.data.users.find((u) => String(u.id) === String(customerIdStr)))
    .filter(Boolean)
    .map((u) => ({
      id: u.id,
      name: u.name || "Customer",
      email: u.email || "",
      phone: u.phone || "",
      profileImageUrl: u.profileImageUrl || "",
    }));

  res.json({ success: true, customers });
});

app.get("/api/chat/tailor/messages/:customerId", requireTailorLogin, async (req, res) => {
  await db.read();
  db.data.users ||= [];
  db.data.tailors ||= [];
  db.data.measurements ||= [];
  db.data.orders ||= [];
  db.data.chats ||= [];
  db.data.trusts ||= [];

  const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
  if (!tailorId) {
    return res.status(401).json({ success: false, message: "Tailor session invalid" });
  }
  const tailorRecord = db.data.tailors.find((t) => String(t.id) === String(tailorId));

  const customer = db.data.users.find((u) => String(u.id) === String(req.params.customerId));
  if (!customer) {
    return res.status(404).json({ success: false, message: "Customer not found" });
  }

  const linkedCustomerIds = getLinkedCustomerIdsForTailor(
    tailorId,
    db.data.measurements,
    db.data.orders,
    db.data.chats,
    db.data.trusts
  );
  if (!linkedCustomerIds.has(String(customer.id))) {
    return res.status(403).json({ success: false, message: "No chat access for this customer yet" });
  }

  const messages = db.data.chats
    .filter(
      (m) =>
        String(m.customerId) === String(customer.id) &&
        String(m.tailorId) === String(tailorId)
    )
    .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());

  let changed = false;
  messages.forEach((m) => {
    if (m.senderRole === "customer" && !m.readByTailor) {
      m.readByTailor = true;
      changed = true;
    }
  });
  if (changed) {
    await db.write();
  }

  res.json({
    success: true,
    counterpart: {
      id: customer.id,
      name: customer.name || "Customer",
      phone: customer.phone || "",
      email: customer.email || "",
      profileImageUrl: customer.profileImageUrl || "",
    },
    messages,
  });
});

app.post("/api/chat/tailor/messages/:customerId", requireTailorLogin, async (req, res) => {
  try {
    const text = String(req.body?.text || "").trim();
    const messageType = String(req.body?.messageType || "").trim();
    const completionDate = String(req.body?.completionDate || "").trim();
    const isCompletionDateMessage =
      messageType === "completion_date" || Boolean(completionDate);

    if (!text && !isCompletionDateMessage) {
      return res.status(400).json({ success: false, message: "Message text is required" });
    }

    if (isCompletionDateMessage) {
      const datePattern = /^\d{4}-\d{2}-\d{2}$/;
      const validDate =
        datePattern.test(completionDate) &&
        Number.isFinite(new Date(`${completionDate}T00:00:00Z`).getTime());
      if (!validDate) {
        return res.status(400).json({ success: false, message: "A valid completion date is required" });
      }
    }

    await db.read();
    db.data.users = Array.isArray(db.data.users) ? db.data.users : [];
    db.data.tailors = Array.isArray(db.data.tailors) ? db.data.tailors : [];
    db.data.measurements = Array.isArray(db.data.measurements) ? db.data.measurements : [];
    db.data.orders = Array.isArray(db.data.orders) ? db.data.orders : [];
    db.data.chats = Array.isArray(db.data.chats) ? db.data.chats : [];
    db.data.trusts = Array.isArray(db.data.trusts) ? db.data.trusts : [];
    db.data.notifications = Array.isArray(db.data.notifications) ? db.data.notifications : [];

    const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
    if (!tailorId) {
      return res.status(401).json({ success: false, message: "Tailor session invalid" });
    }
    const tailorRecord = db.data.tailors.find((t) => String(t.id) === String(tailorId));

    const customer = db.data.users.find((u) => String(u.id) === String(req.params.customerId));
    if (!customer) {
      return res.status(404).json({ success: false, message: "Customer not found" });
    }
    const linkedCustomerIds = getLinkedCustomerIdsForTailor(
      tailorId,
      db.data.measurements,
      db.data.orders,
      db.data.chats,
      db.data.trusts
    );
    if (!linkedCustomerIds.has(String(customer.id))) {
      return res.status(403).json({ success: false, message: "No chat access for this customer yet" });
    }

    const tailorDisplayName =
      req.session.tailor?.fullname ||
      tailorRecord?.fullname ||
      tailorRecord?.name ||
      tailorRecord?.businessName ||
      "Your tailor";

    const message = {
      id: nextId(),
      customerId: customer.id,
      tailorId,
      customerNameSnapshot: customer.name || "Customer",
      customerPhoneSnapshot: customer.phone || "",
      tailorNameSnapshot: req.session.tailor?.fullname || tailorRecord?.fullname || tailorRecord?.name || tailorRecord?.businessName || "Tailor",
      tailorBusinessNameSnapshot: req.session.tailor?.businessName || tailorRecord?.businessName || "",
      senderRole: "tailor",
      senderId: tailorId,
      messageType: isCompletionDateMessage ? "completion_date" : "text",
      completionDate: isCompletionDateMessage ? completionDate : null,
      text: isCompletionDateMessage ? `Completion date: ${completionDate}` : text.slice(0, 2000),
      createdAt: new Date().toISOString(),
      readByCustomer: false,
      readByTailor: true,
    };

    let customerNotification = null;
    if (isCompletionDateMessage) {
      customerNotification = {
        id: nextId(),
        customerId: customer.id,
        tailorId,
        type: "completion_date_set",
        message: `${tailorDisplayName} set completion date to ${completionDate}.`,
        completionDate,
        chatCustomerId: customer.id,
        chatTailorId: tailorId,
        createdAt: message.createdAt,
        read: false,
      };
      db.data.notifications.push(customerNotification);
    } else {
      const preview = message.text.length > 60 ? `${message.text.slice(0, 60)}...` : message.text;
      customerNotification = {
        id: nextId(),
        customerId: customer.id,
        tailorId,
        type: "new_chat_message",
        message: `${tailorDisplayName}: ${preview}`,
        chatCustomerId: customer.id,
        chatTailorId: tailorId,
        messageKind: "text",
        createdAt: message.createdAt,
        read: false,
      };
      db.data.notifications.push(customerNotification);
    }

    db.data.chats.push(message);
    await db.write();

    if (customerNotification) {
      const unreadCount = db.data.notifications.filter(
        (n) => String(n.customerId) === String(customer.id) && !n.read
      ).length;
      broadcastCustomerNotification(customer.id, {
        type: "notification.created",
        notification: customerNotification,
        unreadCount,
      });
    }

    res.json({ success: true, message });
  } catch (error) {
    console.error("Failed to send tailor text message:", error);
    res.status(500).json({
      success: false,
      message: error?.message || "Failed to send message",
    });
  }
});

app.post("/api/chat/tailor/messages/:customerId/image", requireTailorLogin, upload.single("image"), async (req, res) => {
  try {
    await db.read();
    db.data.users = Array.isArray(db.data.users) ? db.data.users : [];
    db.data.tailors = Array.isArray(db.data.tailors) ? db.data.tailors : [];
    db.data.measurements = Array.isArray(db.data.measurements) ? db.data.measurements : [];
    db.data.orders = Array.isArray(db.data.orders) ? db.data.orders : [];
    db.data.chats = Array.isArray(db.data.chats) ? db.data.chats : [];
    db.data.trusts = Array.isArray(db.data.trusts) ? db.data.trusts : [];
    db.data.notifications = Array.isArray(db.data.notifications) ? db.data.notifications : [];

    const tailorId = getTailorIdFromSession(req.session.tailor, db.data.tailors);
    if (!tailorId) {
      return res.status(401).json({ success: false, message: "Tailor session invalid" });
    }
    const tailorRecord = db.data.tailors.find((t) => String(t.id) === String(tailorId));

    const customer = db.data.users.find((u) => String(u.id) === String(req.params.customerId));
    if (!customer) {
      return res.status(404).json({ success: false, message: "Customer not found" });
    }
    const linkedCustomerIds = getLinkedCustomerIdsForTailor(
      tailorId,
      db.data.measurements,
      db.data.orders,
      db.data.chats,
      db.data.trusts
    );
    if (!linkedCustomerIds.has(String(customer.id))) {
      return res.status(403).json({ success: false, message: "No chat access for this customer yet" });
    }

    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, message: "Image file is required" });
    }
    if (!String(file.mimetype || "").startsWith("image/")) {
      return res.status(400).json({ success: false, message: "Only image files are allowed" });
    }

    const message = {
      id: nextId(),
      customerId: customer.id,
      tailorId,
      customerNameSnapshot: customer.name || "Customer",
      customerPhoneSnapshot: customer.phone || "",
      tailorNameSnapshot: req.session.tailor?.fullname || tailorRecord?.fullname || tailorRecord?.name || tailorRecord?.businessName || "Tailor",
      tailorBusinessNameSnapshot: req.session.tailor?.businessName || tailorRecord?.businessName || "",
      senderRole: "tailor",
      senderId: tailorId,
      text: "",
      imageUrl: `/uploads/${file.filename}`,
      createdAt: new Date().toISOString(),
      readByCustomer: false,
      readByTailor: true,
    };

    const tailorDisplayName =
      req.session.tailor?.fullname ||
      tailorRecord?.fullname ||
      tailorRecord?.name ||
      tailorRecord?.businessName ||
      "Your tailor";
    const customerNotification = {
      id: nextId(),
      customerId: customer.id,
      tailorId,
      type: "new_chat_message",
      message: `${tailorDisplayName} sent you an image.`,
      chatCustomerId: customer.id,
      chatTailorId: tailorId,
      messageKind: "image",
      createdAt: message.createdAt,
      read: false,
    };

    db.data.chats.push(message);
    db.data.notifications.push(customerNotification);
    await db.write();
    const unreadCount = db.data.notifications.filter(
      (n) => String(n.customerId) === String(customer.id) && !n.read
    ).length;
    broadcastCustomerNotification(customer.id, {
      type: "notification.created",
      notification: customerNotification,
      unreadCount,
    });

    res.json({ success: true, message });
  } catch (error) {
    console.error("Failed to send tailor image message:", error);
    res.status(500).json({
      success: false,
      message: error?.message || "Failed to send image",
    });
  }
});
