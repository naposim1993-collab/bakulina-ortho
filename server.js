require("dotenv").config();
const express = require("express");
const Database = require("better-sqlite3");
const TelegramBot = require("node-telegram-bot-api");
const cron = require("node-cron");
const QRCode = require("qrcode");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");

// Never let a single failed Telegram call or bad request bring the whole app down
process.on("unhandledRejection", (err) => {
  console.error("Unhandled rejection:", err && err.message ? err.message : err);
});
process.on("uncaughtException", (err) => {
  console.error("Uncaught exception:", err && err.stack ? err.stack : err);
});

// ──────────────────────────────────────────────
// CONFIG
// ──────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const APP_PIN = (process.env.APP_PIN || "").trim();
const TZ = "Europe/Kyiv";
const EXTRA_BACKUP_CHATS = (process.env.BACKUP_CHAT_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const SESSION_DAYS = 3650; // "forever"; changing APP_PIN logs out every device
const LOCAL_BACKUPS_KEEP = 14;

const STATUSES = ["pending", "confirmed", "done", "cancelled", "no_show"];
const OPEN_STATUSES = ["pending", "confirmed"];
const MISSED_STATUSES = ["cancelled", "no_show"];

// ──────────────────────────────────────────────
// DATABASE
// ──────────────────────────────────────────────
const DATA_DIR = path.join(__dirname, "data");
const BACKUP_DIR = path.join(DATA_DIR, "backups");
fs.mkdirSync(BACKUP_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, "app.db"));
db.pragma("journal_mode = WAL");

db.exec(`
  CREATE TABLE IF NOT EXISTS patients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT,
    telegram_chat_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS appointments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    patient_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    time_from TEXT NOT NULL,
    time_to TEXT NOT NULL,
    visit_type TEXT,
    price TEXT,
    comment TEXT,
    status TEXT DEFAULT 'pending',
    reminder_sent INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (patient_id) REFERENCES patients(id)
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
`);

// Additive migrations — never drop existing data
function addColumn(table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  if (!cols.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
addColumn("patients", "notes", "TEXT");
addColumn("sessions", "pin_fp", "TEXT");
addColumn("sessions", "doctor_id", "INTEGER");
addColumn("patients", "link_code", "TEXT");
addColumn("appointments", "doctor_id", "INTEGER");

const getSetting = (key) => {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? row.value : null;
};
const setSetting = (key, value) =>
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, String(value));

// ──────────────────────────────────────────────
// DOCTORS
// role "admin" sees and manages everyone; role "doctor" sees only their own records.
// The owner (is_owner = 1) signs in with APP_PIN, everyone else with a personal PIN.
// ──────────────────────────────────────────────
const newCode = () => crypto.randomBytes(9).toString("base64url").replace(/[-_]/g, "x");

const hadDoctors = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'doctors'").get();
if (!hadDoctors) {
  // Full copy of the database as it was before the upgrade
  const copy = path.join(BACKUP_DIR, `before-doctors-${Date.now()}.db`);
  db.prepare("VACUUM INTO ?").run(copy);
  db.transaction(() => {
    db.exec(`CREATE TABLE doctors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'doctor',
      is_owner INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      pin_hash TEXT,
      pin_fp TEXT,
      telegram_chat_id TEXT,
      link_code TEXT
    )`);
    db.prepare(
      "INSERT INTO doctors (name, role, is_owner, telegram_chat_id, link_code) VALUES ('Вероніка', 'admin', 1, ?, ?)"
    ).run(getSetting("doctor_chat_id") || process.env.DOCTOR_TELEGRAM_ID || null, newCode());
    // Numeric patient links sent before the upgrade keep working, but only for these patients
    const max = db.prepare("SELECT MAX(id) AS m FROM patients").get().m || 0;
    setSetting("legacy_patient_max_id", max);
  })();
}
// Patients added by hand: visible to that doctor even before the first appointment
db.exec(`CREATE TABLE IF NOT EXISTS patient_doctors (
  patient_id INTEGER NOT NULL,
  doctor_id INTEGER NOT NULL,
  PRIMARY KEY (patient_id, doctor_id)
)`);

// Treatment plans (free-form fields) and payments towards them
addColumn("patients", "alert", "TEXT");
addColumn("patients", "source", "TEXT");
addColumn("appointments", "plan_id", "INTEGER");
db.exec(`
  CREATE TABLE IF NOT EXISTS plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    patient_id INTEGER NOT NULL,
    doctor_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    cost REAL NOT NULL DEFAULT 0,
    fields TEXT NOT NULL DEFAULT '[]',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    plan_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    amount REAL NOT NULL,
    comment TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

const getOwner = () => db.prepare("SELECT * FROM doctors WHERE is_owner = 1").get();
const getDoctor = (id) => db.prepare("SELECT * FROM doctors WHERE id = ?").get(Number(id));
db.prepare("UPDATE appointments SET doctor_id = ? WHERE doctor_id IS NULL").run(getOwner().id);
for (const r of db.prepare("SELECT id FROM patients WHERE link_code IS NULL").all()) {
  db.prepare("UPDATE patients SET link_code = ? WHERE id = ?").run(newCode(), r.id);
}

const adminChats = () =>
  db
    .prepare("SELECT telegram_chat_id AS c FROM doctors WHERE role = 'admin' AND active = 1 AND telegram_chat_id IS NOT NULL")
    .all()
    .map((r) => String(r.c));

function publicDoctor(d) {
  return {
    id: d.id,
    name: d.name,
    role: d.role,
    is_owner: !!d.is_owner,
    active: !!d.active,
    has_pin: !!d.is_owner || !!d.pin_hash,
    has_telegram: !!d.telegram_chat_id,
  };
}

function hashPin(pin, salt = crypto.randomBytes(16).toString("hex")) {
  return `${salt}:${crypto.scryptSync(String(pin), salt, 32).toString("hex")}`;
}
function pinMatches(pin, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(":");
  return crypto.timingSafeEqual(crypto.scryptSync(String(pin), salt, 32), Buffer.from(hash, "hex"));
}
// Generates a unique 6-digit PIN. Any device signed in with the previous PIN is signed out.
function issuePin(doctorId) {
  const others = db.prepare("SELECT pin_hash FROM doctors WHERE pin_hash IS NOT NULL").all();
  let pin;
  do {
    pin = String(crypto.randomInt(100000, 1000000));
  } while (pin === APP_PIN || others.some((o) => pinMatches(pin, o.pin_hash)));
  db.prepare("UPDATE doctors SET pin_hash = ?, pin_fp = ? WHERE id = ?").run(hashPin(pin), newCode(), doctorId);
  return pin;
}

// ──────────────────────────────────────────────
// HELPERS
// ──────────────────────────────────────────────
function kyivDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}
const fmtDateUA = (ymd) => {
  const [y, m, d] = String(ymd).split("-");
  return `${d}.${m}.${y}`;
};
const priceNum = (p) => {
  const n = parseFloat(String(p ?? "").replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
};
const digits = (s) => String(s || "").replace(/\D/g, "");
const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
const clean = (v) => {
  const s = String(v ?? "").trim();
  return s || null;
};
const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s));
const isHm = (s) => /^\d{2}:\d{2}$/.test(String(s));
const httpError = (status, message) => Object.assign(new Error(message), { status });

const APPT_SELECT = `
  SELECT a.id, a.patient_id, a.date, a.time_from, a.time_to, a.visit_type, a.price, a.comment,
         a.status, a.reminder_sent, a.created_at, a.doctor_id, d.name AS doctor_name,
         a.plan_id, pl.title AS plan_title, p.alert AS patient_alert,
         p.name AS patient_name, p.phone AS patient_phone,
         (p.telegram_chat_id IS NOT NULL) AS has_telegram
  FROM appointments a
  JOIN patients p ON p.id = a.patient_id
  LEFT JOIN doctors d ON d.id = a.doctor_id
  LEFT JOIN plans pl ON pl.id = a.plan_id`;
const getAppt = (id) => db.prepare(`${APPT_SELECT} WHERE a.id = ?`).get(id);
const getPatientRow = (id) => db.prepare("SELECT * FROM patients WHERE id = ?").get(id);

function publicPatient(p) {
  return {
    id: p.id,
    name: p.name,
    phone: p.phone,
    notes: p.notes,
    alert: p.alert,
    source: p.source,
    created_at: p.created_at,
    has_telegram: !!p.telegram_chat_id,
  };
}

// ── Access rules: every /api handler goes through these ──
const isAdmin = (req) => req.doctor.role === "admin";
// Doctor whose records are visible: null = everyone (admins only)
function scopeOf(req) {
  if (!isAdmin(req)) return req.doctor.id;
  return Number(req.query.doctor) || null;
}
function requireAdmin(req, res, next) {
  if (isAdmin(req)) return next();
  res.status(403).json({ error: "Немає доступу" });
}
function apptFor(req, id) {
  const a = getAppt(Number(id));
  if (!a || (!isAdmin(req) && a.doctor_id !== req.doctor.id)) throw httpError(404, "Запис не знайдено");
  return a;
}
const treats = (doctorId, patientId) =>
  !!db.prepare("SELECT 1 FROM appointments WHERE doctor_id = ? AND patient_id = ? LIMIT 1").get(doctorId, patientId) ||
  !!db.prepare("SELECT 1 FROM patient_doctors WHERE doctor_id = ? AND patient_id = ?").get(doctorId, patientId);
const linkPatient = (patientId, doctorId) =>
  db.prepare("INSERT OR IGNORE INTO patient_doctors (patient_id, doctor_id) VALUES (?, ?)").run(patientId, doctorId);
function patientFor(req, id) {
  const p = getPatientRow(Number(id));
  if (!p || (!isAdmin(req) && !treats(req.doctor.id, p.id))) throw httpError(404, "Пацієнта не знайдено");
  return p;
}
function pickDoctor(req, fallbackId) {
  if (!isAdmin(req)) return req.doctor.id;
  const id = Number(req.body.doctor_id) || fallbackId;
  const d = getDoctor(id);
  if (!d || (!d.active && id !== fallbackId)) throw httpError(400, "Лікаря не знайдено");
  return id;
}

// ── Plans and money ──
// Paid towards a plan = separate payments + prices of "done" visits assigned to it.
const PLAN_STATUSES = ["active", "done", "cancelled"];
const PLAN_TEMPLATES = [
  ["Ортодонтія", ["Система", "Етап", "*Дата встановлення", "*Планова дата зняття"]],
  ["Імплантація", ["Зуби", "Система імпланта", "Етап", "*Дата встановлення", "*Планова дата коронки"]],
  ["Протезування", ["Зуби", "Конструкція", "Матеріал", "Етап", "*Планова дата здачі"]],
  ["Терапія", ["Зуби", "Діагноз", "Етап", "*Планове завершення"]],
  ["Інше", ["Етап"]],
].map(([title, f]) => ({
  title,
  fields: f.map((l) => ({ label: l.replace("*", ""), type: l.startsWith("*") ? "date" : "text" })),
}));

function loadPlans({ doctorId = null, patientId = null } = {}) {
  const plans = db
    .prepare(
      `SELECT pl.*, d.name AS doctor_name FROM plans pl LEFT JOIN doctors d ON d.id = pl.doctor_id
       WHERE (? IS NULL OR pl.doctor_id = ?) AND (? IS NULL OR pl.patient_id = ?)
       ORDER BY pl.status = 'active' DESC, pl.id DESC`
    )
    .all(doctorId, doctorId, patientId, patientId);
  const byId = new Map(plans.map((p) => [p.id, { ...p, fields: JSON.parse(p.fields), entries: [], paid: 0 }]));
  const add = (planId, entry) => {
    const p = byId.get(planId);
    if (!p || !entry.amount) return;
    p.entries.push(entry);
    p.paid += entry.amount;
  };
  for (const x of db.prepare("SELECT * FROM payments").all()) {
    add(x.plan_id, { payment_id: x.id, date: x.date, amount: x.amount, comment: x.comment });
  }
  for (const a of db.prepare("SELECT plan_id, date, price, visit_type FROM appointments WHERE plan_id IS NOT NULL AND status = 'done'").all()) {
    add(a.plan_id, { payment_id: null, date: a.date, amount: priceNum(a.price), comment: a.visit_type });
  }
  return [...byId.values()].map((p) => ({
    ...p,
    entries: p.entries.sort((a, b) => b.date.localeCompare(a.date)),
    debt: p.status === "cancelled" ? 0 : Math.max(0, p.cost - p.paid),
  }));
}
function loadPayments(doctorId = null) {
  return db
    .prepare(
      `SELECT x.*, pl.doctor_id, pl.patient_id, pl.title AS plan_title FROM payments x JOIN plans pl ON pl.id = x.plan_id
       WHERE ? IS NULL OR pl.doctor_id = ? ORDER BY x.date, x.id`
    )
    .all(doctorId, doctorId);
}
function planFor(req, id) {
  const p = db.prepare("SELECT * FROM plans WHERE id = ?").get(Number(id));
  if (!p || (!isAdmin(req) && p.doctor_id !== req.doctor.id)) throw httpError(404, "План не знайдено");
  return p;
}
// A visit can only count towards a plan of the same patient and the same doctor
function validPlan(planId, patientId, doctorId) {
  const p = planId ? db.prepare("SELECT * FROM plans WHERE id = ?").get(Number(planId)) : null;
  return p && p.patient_id === Number(patientId) && p.doctor_id === Number(doctorId) ? p.id : null;
}
function planInput(b) {
  const title = String(b.title || "").trim().slice(0, 100);
  if (!title) throw httpError(400, "Вкажіть назву плану");
  const cost = priceNum(b.cost);
  if (cost < 0) throw httpError(400, "Невірна вартість");
  const fields = (Array.isArray(b.fields) ? b.fields : [])
    .slice(0, 40)
    .map((f) => ({
      label: String((f && f.label) || "").trim().slice(0, 100),
      type: f && f.type === "date" ? "date" : "text",
      value: String((f && f.value) || "").trim().slice(0, 1000),
    }))
    .filter((f) => f.label);
  return { title, cost, fields: JSON.stringify(fields), status: PLAN_STATUSES.includes(b.status) ? b.status : "active" };
}

// Aggregate stats per patient. With a doctorId: only that doctor's patients and visits.
function patientSummaries(doctorId = null) {
  const today = kyivDate();
  const patients = db.prepare("SELECT * FROM patients").all();
  const appts = db
    .prepare("SELECT patient_id, date, status, price FROM appointments WHERE ? IS NULL OR doctor_id = ?")
    .all(doctorId, doctorId);
  const map = new Map();
  for (const p of patients) {
    map.set(p.id, {
      ...publicPatient(p),
      visits_done: 0,
      total_spent: 0,
      missed: 0,
      total_appts: 0,
      last_visit: null,
      next_visit: null,
      first_date: null,
      debt: 0,
    });
  }
  for (const pl of loadPlans({ doctorId })) {
    const s = map.get(pl.patient_id);
    if (s) s.debt += pl.debt;
  }
  for (const x of loadPayments(doctorId)) {
    const s = map.get(x.patient_id);
    if (s) s.total_spent += x.amount;
  }
  for (const a of appts) {
    const s = map.get(a.patient_id);
    if (!s) continue;
    s.total_appts++;
    if (!s.first_date || a.date < s.first_date) s.first_date = a.date;
    if (a.status === "done") {
      s.visits_done++;
      s.total_spent += priceNum(a.price);
      if (!s.last_visit || a.date > s.last_visit) s.last_visit = a.date;
    } else if (MISSED_STATUSES.includes(a.status)) {
      s.missed++;
    } else if (a.date >= today && (!s.next_visit || a.date < s.next_visit)) {
      s.next_visit = a.date;
    }
  }
  const all = [...map.values()];
  if (!doctorId) return all;
  const added = new Set(
    db.prepare("SELECT patient_id FROM patient_doctors WHERE doctor_id = ?").all(doctorId).map((r) => r.patient_id)
  );
  return all.filter((p) => p.total_appts > 0 || added.has(p.id));
}

function filterPatients(list, q) {
  const nq = norm(q);
  const dq = digits(q);
  if (!nq) return list;
  return list.filter(
    (p) => norm(p.name).includes(nq) || (dq.length >= 3 && digits(p.phone).includes(dq))
  );
}

// Find or create the patient for an appointment
function resolvePatient(req) {
  const body = req.body;
  const phone = String(body.patient_phone || "").trim();
  if (body.patient_id) {
    const p = patientFor(req, body.patient_id);
    if (phone && phone !== (p.phone || "")) {
      db.prepare("UPDATE patients SET phone = ? WHERE id = ?").run(phone, p.id);
    }
    return p.id;
  }
  const name = String(body.patient_name || "").trim();
  if (!name) throw httpError(400, "Вкажіть ПІБ пацієнта");
  return findOrCreatePatient(req, name, phone).id;
}

// Same name (and phone) → the existing card, otherwise a new one
function findOrCreatePatient(req, name, phone) {
  const ph = digits(phone);
  const match = db
    .prepare("SELECT id, name, phone FROM patients")
    .all()
    .find(
      (p) =>
        norm(p.name) === norm(name) &&
        // A colleague's patient is matched only by full name AND phone
        (isAdmin(req) || treats(req.doctor.id, p.id)
          ? !ph || !p.phone || digits(p.phone).slice(-9) === ph.slice(-9)
          : ph.length >= 9 && digits(p.phone).slice(-9) === ph.slice(-9))
    );
  if (match) {
    if (phone && !match.phone) db.prepare("UPDATE patients SET phone = ? WHERE id = ?").run(phone, match.id);
    return { id: match.id, existed: true };
  }
  const id = db
    .prepare("INSERT INTO patients (name, phone, link_code) VALUES (?, ?, ?)")
    .run(name, phone || null, newCode()).lastInsertRowid;
  return { id: Number(id), existed: false };
}

function apptFields(b, fallbackStatus = "pending") {
  if (!isYmd(b.date)) throw httpError(400, "Невірна дата");
  if (!isHm(b.time_from) || !isHm(b.time_to)) throw httpError(400, "Невірний час");
  return {
    date: b.date,
    time_from: b.time_from,
    time_to: b.time_to,
    visit_type: clean(b.visit_type),
    price: clean(b.price),
    comment: clean(b.comment),
    status: STATUSES.includes(b.status) ? b.status : fallbackStatus,
  };
}

// ──────────────────────────────────────────────
// BACKUPS
// ──────────────────────────────────────────────
function buildBackup() {
  return {
    app: "bakulina-ortho",
    version: 4,
    created_at: new Date().toISOString(),
    // PINs and personal link codes are deliberately not included
    doctors: db.prepare("SELECT id, name, role, is_owner, active, telegram_chat_id FROM doctors ORDER BY id").all(),
    patients: db.prepare("SELECT * FROM patients ORDER BY id").all(),
    patient_doctors: db.prepare("SELECT * FROM patient_doctors ORDER BY patient_id, doctor_id").all(),
    plans: db.prepare("SELECT * FROM plans ORDER BY id").all(),
    payments: db.prepare("SELECT * FROM payments ORDER BY id").all(),
    appointments: db.prepare("SELECT * FROM appointments ORDER BY id").all(),
  };
}

function saveLocalBackup(tag = "auto") {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    fs.writeFileSync(path.join(BACKUP_DIR, `backup-${stamp}-${tag}.json`), JSON.stringify(buildBackup()));
    const files = fs.readdirSync(BACKUP_DIR).filter((f) => f.endsWith(".json")).sort();
    for (const f of files.slice(0, Math.max(0, files.length - LOCAL_BACKUPS_KEEP))) {
      fs.unlinkSync(path.join(BACKUP_DIR, f));
    }
  } catch (err) {
    console.error("Local backup failed:", err.message);
  }
}

// Fingerprint of the data itself — used to skip intraday copies when nothing changed
function dataHash(data) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify([data.doctors, data.patients, data.patient_doctors, data.plans, data.payments, data.appointments]))
    .digest("hex");
}

async function sendBackup(reason = "щоденна", { onlyIfChanged = false } = {}) {
  if (!bot) return { ok: false, error: "Telegram-бот не налаштований" };
  const targets = [...new Set([...adminChats(), ...EXTRA_BACKUP_CHATS])];
  if (!targets.length) return { ok: false, error: "Жоден адміністратор ще не підключений до бота" };

  const data = buildBackup();
  const hash = dataHash(data);
  if (onlyIfChanged && hash === getSetting("last_backup_hash")) {
    return { ok: true, sent: 0, skipped: "no changes" };
  }
  const buffer = Buffer.from(JSON.stringify(data, null, 1));
  const filename = `bakulina-backup-${kyivDate()}.json`;
  const caption =
    `🗄 Резервна копія (${reason}) — ${fmtDateUA(kyivDate())}\n` +
    `Пацієнтів: ${data.patients.length}, записів: ${data.appointments.length}\n\n` +
    `Збережіть цей файл. Якщо дані зникнуть — завантажте його в додатку: ⚙️ → Відновити з файлу.`;

  let sent = 0;
  for (const chatId of targets) {
    try {
      await bot.sendDocument(chatId, buffer, { caption }, { filename, contentType: "application/json" });
      sent++;
    } catch (err) {
      console.error(`Backup to ${chatId} failed:`, err.message);
    }
  }
  if (sent) setSetting("last_backup_hash", hash);
  return sent ? { ok: true, sent } : { ok: false, error: "Не вдалося надіслати копію" };
}

function restoreFrom(data) {
  if (!data || !Array.isArray(data.patients) || !Array.isArray(data.appointments)) {
    throw httpError(400, "Файл не схожий на резервну копію");
  }
  const patientIds = new Set(data.patients.map((p) => p.id));
  for (const a of data.appointments) {
    if (!patientIds.has(a.patient_id) || !isYmd(a.date) || !a.time_from || !a.time_to) {
      throw httpError(400, "Файл пошкоджений: некоректний запис");
    }
  }

  const doctors = Array.isArray(data.doctors) && data.doctors.length ? data.doctors : null;
  if (doctors && doctors.filter((d) => d.is_owner).length !== 1) {
    throw httpError(400, "Файл пошкоджений: список лікарів");
  }

  const plans = Array.isArray(data.plans) ? data.plans : [];
  const planIds = new Set(plans.map((p) => p.id));
  const payments = Array.isArray(data.payments) ? data.payments : [];
  if (plans.some((p) => !patientIds.has(p.patient_id)) || payments.some((x) => !planIds.has(x.plan_id) || !isYmd(x.date))) {
    throw httpError(400, "Файл пошкоджений: плани лікування");
  }

  saveLocalBackup("before-restore");

  db.transaction(() => {
    db.prepare("DELETE FROM appointments").run();
    db.prepare("DELETE FROM patients").run();
    db.prepare("DELETE FROM patient_doctors").run();
    db.prepare("DELETE FROM payments").run();
    db.prepare("DELETE FROM plans").run();
    if (doctors) {
      const current = new Map(db.prepare("SELECT * FROM doctors").all().map((d) => [d.id, d]));
      db.prepare("DELETE FROM doctors").run();
      for (const d of doctors) {
        // Same person still in the database → keep their PIN, otherwise an admin issues a new one
        const cur = current.get(d.id);
        const same = cur && norm(cur.name) === norm(d.name) ? cur : {};
        db.prepare(
          `INSERT INTO doctors (id, name, role, is_owner, active, pin_hash, pin_fp, telegram_chat_id, link_code)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          d.id,
          d.name || "Лікар",
          d.is_owner || d.role === "admin" ? "admin" : "doctor",
          d.is_owner ? 1 : 0,
          d.is_owner || d.active ? 1 : 0,
          same.pin_hash ?? null,
          same.pin_fp ?? null,
          d.telegram_chat_id ?? null,
          same.link_code ?? newCode()
        );
      }
    }
    const doctorIds = new Set(db.prepare("SELECT id FROM doctors").all().map((d) => d.id));
    const ownerId = getOwner().id;
    const insP = db.prepare(
      `INSERT INTO patients (id, name, phone, telegram_chat_id, notes, alert, source, link_code, created_at)
       VALUES (@id, @name, @phone, @telegram_chat_id, @notes, @alert, @source, @link_code, @created_at)`
    );
    for (const p of data.patients) {
      insP.run({
        id: p.id,
        name: p.name || "Без імені",
        phone: p.phone ?? null,
        telegram_chat_id: p.telegram_chat_id ?? null,
        notes: p.notes ?? null,
        alert: p.alert ?? null,
        source: p.source ?? null,
        link_code: p.link_code ?? newCode(),
        created_at: p.created_at ?? null,
      });
    }
    for (const l of Array.isArray(data.patient_doctors) ? data.patient_doctors : []) {
      if (patientIds.has(l.patient_id) && doctorIds.has(l.doctor_id)) linkPatient(l.patient_id, l.doctor_id);
    }
    for (const p of plans) {
      const f = planInput({ ...p, fields: typeof p.fields === "string" ? JSON.parse(p.fields) : p.fields });
      db.prepare(
        "INSERT INTO plans (id, patient_id, doctor_id, title, status, cost, fields, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).run(p.id, p.patient_id, doctorIds.has(p.doctor_id) ? p.doctor_id : ownerId, f.title, f.status, f.cost, f.fields, p.created_at ?? null);
    }
    for (const x of payments) {
      db.prepare("INSERT INTO payments (id, plan_id, date, amount, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
        x.id, x.plan_id, x.date, priceNum(x.amount), x.comment ?? null, x.created_at ?? null
      );
    }
    const insA = db.prepare(
      `INSERT INTO appointments (id, patient_id, date, time_from, time_to, visit_type, price, comment, status, reminder_sent, doctor_id, plan_id, created_at)
       VALUES (@id, @patient_id, @date, @time_from, @time_to, @visit_type, @price, @comment, @status, @reminder_sent, @doctor_id, @plan_id, @created_at)`
    );
    for (const a of data.appointments) {
      insA.run({
        id: a.id,
        patient_id: a.patient_id,
        date: a.date,
        time_from: a.time_from,
        time_to: a.time_to,
        visit_type: a.visit_type ?? null,
        price: a.price ?? null,
        comment: a.comment ?? null,
        status: STATUSES.includes(a.status) ? a.status : "pending",
        reminder_sent: a.reminder_sent ? 1 : 0,
        doctor_id: doctorIds.has(a.doctor_id) ? a.doctor_id : ownerId,
        plan_id: planIds.has(a.plan_id) ? a.plan_id : null,
        created_at: a.created_at ?? null,
      });
    }
  })();

  return { patients: data.patients.length, appointments: data.appointments.length };
}

// ──────────────────────────────────────────────
// TELEGRAM BOT
// ──────────────────────────────────────────────
let bot = null;

// The doctor(s) concerned plus all admins; each Telegram chat gets the message once
function notifyDoctors(doctorIds, text) {
  if (!bot) return;
  const chats = new Set(adminChats());
  for (const id of doctorIds) {
    const d = getDoctor(id);
    if (d && d.active && d.telegram_chat_id) chats.add(String(d.telegram_chat_id));
  }
  for (const chat of chats) {
    bot.sendMessage(chat, text).catch((err) => console.error(`Notification to ${chat} failed:`, err.message));
  }
}

if (BOT_TOKEN) {
  bot = new TelegramBot(BOT_TOKEN, { polling: true });
  console.log("Telegram bot started");

  bot.on("polling_error", (err) => console.error("Telegram polling error:", err.code, err.message));

  bot.onText(/\/start(.*)/, (msg, match) => {
    const chatId = String(msg.chat.id);
    const param = (match[1] || "").trim();

    // Personal doctor link: ?start=d_<code>
    if (param.startsWith("d_")) {
      const d = db.prepare("SELECT * FROM doctors WHERE link_code = ? AND active = 1").get(param.slice(2));
      if (!d) {
        bot.sendMessage(chatId, "Це посилання вже не діє. Попросіть нове в адміністратора.");
        return;
      }
      db.prepare("UPDATE doctors SET telegram_chat_id = ? WHERE id = ?").run(chatId, d.id);
      bot.sendMessage(
        chatId,
        `✅ ${d.name}, вас підключено як лікаря.\n\n` +
          (d.role === "admin"
            ? "Ви отримуватимете сповіщення про підтвердження/скасування записів усіх лікарів і резервні копії бази.\n\nКоманда /backup — надіслати копію зараз."
            : "Ви отримуватимете сповіщення, коли ваші пацієнти підтверджують або скасовують запис.")
      );
      return;
    }
    if (param === "doctor") {
      bot.sendMessage(chatId, "Відкрийте додаток → ⚙️ → «Підключити мій Telegram» — там ваше особисте посилання.");
      return;
    }

    // Patient link: ?start=p_<code>, or a number in links sent before the upgrade
    let patient = null;
    if (param.startsWith("p_")) {
      patient = db.prepare("SELECT * FROM patients WHERE link_code = ?").get(param.slice(2));
    } else if (/^\d+$/.test(param) && Number(param) <= Number(getSetting("legacy_patient_max_id") || 0)) {
      const p = getPatientRow(Number(param));
      if (p && (!p.telegram_chat_id || String(p.telegram_chat_id) === chatId)) patient = p;
    }
    if (patient) {
      db.prepare("UPDATE patients SET telegram_chat_id = ? WHERE id = ?").run(chatId, patient.id);
      bot.sendMessage(
        chatId,
        `Вітаємо, ${patient.name}! 👋\n\nВас підключено до системи нагадувань. Ви отримуватимете повідомлення за добу до запису.`
      );
      const doctorIds = db
        .prepare(
          "SELECT doctor_id AS id FROM appointments WHERE patient_id = ? UNION SELECT doctor_id FROM patient_doctors WHERE patient_id = ?"
        )
        .all(patient.id, patient.id);
      notifyDoctors(doctorIds.map((r) => r.id), `📲 ${patient.name} підключив(ла) Telegram-нагадування`);
      return;
    }

    bot.sendMessage(
      chatId,
      "Вітаємо! 👋\n\nЦей бот надсилає нагадування про ваші записи до лікаря-ортодонта.\n\nЩоб отримувати нагадування, відкрийте персональне посилання, яке надішле лікар."
    );
  });

  bot.onText(/\/backup/, async (msg) => {
    if (!adminChats().includes(String(msg.chat.id))) return;
    const result = await sendBackup("на запит");
    if (!result.ok) bot.sendMessage(msg.chat.id, `Не вдалося: ${result.error}`);
  });

  bot.on("callback_query", (query) => {
    const chatId = String(query.message.chat.id);
    const [action, idStr] = String(query.data || "").split("_");
    const appt = getAppt(parseInt(idStr, 10));
    const owner = appt && getPatientRow(appt.patient_id);

    if (!appt || !owner || String(owner.telegram_chat_id) !== chatId) {
      bot.answerCallbackQuery(query.id, { text: "Запис не знайдено" });
      return;
    }
    if (!OPEN_STATUSES.includes(appt.status)) {
      bot.answerCallbackQuery(query.id, { text: "Цей запис вже оброблено" });
      return;
    }

    const when = `${fmtDateUA(appt.date)} о ${appt.time_from}`;
    const who = `${appt.patient_name}`;
    const to = `Лікар: ${appt.doctor_name}`;

    if (action === "confirm") {
      db.prepare("UPDATE appointments SET status = 'confirmed' WHERE id = ?").run(appt.id);
      bot.answerCallbackQuery(query.id, { text: "✅ Підтверджено!" });
      bot.editMessageText(`✅ Ви підтвердили запис на ${when}.\n\nДякуємо! Чекаємо на вас.`, {
        chat_id: chatId,
        message_id: query.message.message_id,
      });
      notifyDoctors([appt.doctor_id], `✅ ${who} підтвердив(ла) запис на ${when}\n${to}`);
    } else if (action === "cancel") {
      db.prepare("UPDATE appointments SET status = 'cancelled' WHERE id = ?").run(appt.id);
      bot.answerCallbackQuery(query.id, { text: "❌ Скасовано" });
      bot.editMessageText(
        `❌ Ви скасували запис на ${when}.\n\nЯкщо хочете перезаписатися — зверніться до лікаря.`,
        { chat_id: chatId, message_id: query.message.message_id }
      );
      notifyDoctors([appt.doctor_id], `❌ ${who} скасував(ла) запис на ${when}\n${to}`);
    }
  });
} else {
  console.log("No TELEGRAM_BOT_TOKEN set — bot disabled");
}

// ──────────────────────────────────────────────
// CRON
// ──────────────────────────────────────────────
// Reminders: every day at 10:00 Kyiv time for tomorrow's appointments
cron.schedule("0 10 * * *", () => sendReminders(), { timezone: TZ });

// Intraday backups: 09, 12, 15, 18, 21 Kyiv time — only if data changed since the last copy
cron.schedule(
  "0 9-21/3 * * *",
  async () => {
    const result = await sendBackup("проміжна", { onlyIfChanged: true });
    if (result.sent) saveLocalBackup("intraday");
    console.log("Intraday backup:", JSON.stringify(result));
  },
  { timezone: TZ }
);

// Full backup: every day at 23:00 Kyiv time, always sent
cron.schedule(
  "0 23 * * *",
  async () => {
    saveLocalBackup("daily");
    const result = await sendBackup("щоденна");
    console.log("Daily backup:", JSON.stringify(result));
  },
  { timezone: TZ }
);

function sendReminders() {
  if (!bot) return;
  const tomorrow = kyivDate(1);
  const appts = db
    .prepare(
      `SELECT a.*, p.name AS patient_name, p.telegram_chat_id, d.name AS doctor_name
       FROM appointments a JOIN patients p ON a.patient_id = p.id
       LEFT JOIN doctors d ON d.id = a.doctor_id
       WHERE a.date = ? AND a.reminder_sent = 0 AND a.status IN ('pending', 'confirmed')`
    )
    .all(tomorrow);

  for (const appt of appts) {
    if (!appt.telegram_chat_id) continue;
    const visitInfo = appt.visit_type ? ` на ${appt.visit_type}` : "";
    bot
      .sendMessage(
        appt.telegram_chat_id,
        `Вітаємо, ${appt.patient_name}! 👋\n\nНагадуємо, що завтра о ${appt.time_from} у вас запис${visitInfo}.\nЛікар: ${appt.doctor_name}\n\nПідтвердіть, будь ласка:`,
        {
          reply_markup: {
            inline_keyboard: [
              [
                { text: "✅ Так, буду", callback_data: `confirm_${appt.id}` },
                { text: "❌ Скасувати", callback_data: `cancel_${appt.id}` },
              ],
            ],
          },
        }
      )
      .then(() => db.prepare("UPDATE appointments SET reminder_sent = 1 WHERE id = ?").run(appt.id))
      .catch((err) => console.error(`Reminder to ${appt.patient_name} failed:`, err.message));
  }
  console.log(`Reminders check done. ${appts.length} appointments for ${tomorrow}`);
}

// ──────────────────────────────────────────────
// EXPRESS
// ──────────────────────────────────────────────
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "20mb" }));
app.use(express.static(path.join(__dirname, "public")));

// --- Auth (PIN) ---
function getCookie(req, name) {
  for (const part of (req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();
// Fingerprint of the current PIN: sessions made with an old PIN stop working
const PIN_FP = APP_PIN ? sha("pin:" + APP_PIN).toString("hex").slice(0, 32) : "";
const SESSION_MAX_AGE = SESSION_DAYS * 86400;

// Who is making this request? Returns the doctor row or null.
function currentDoctor(req) {
  if (!APP_PIN) return getOwner();
  const token = getCookie(req, "sid");
  if (!token) return null;
  const row = db.prepare("SELECT expires_at, pin_fp, doctor_id FROM sessions WHERE token = ?").get(token);
  if (!row || row.expires_at <= Date.now()) return null;
  const d = row.doctor_id ? getDoctor(row.doctor_id) : getOwner(); // old sessions belong to the owner
  if (!d || !d.active) return null;
  return row.pin_fp && row.pin_fp === (d.is_owner ? PIN_FP : d.pin_fp) ? d : null;
}
function setSessionCookie(req, res, token) {
  res.setHeader(
    "Set-Cookie",
    `sid=${token}; HttpOnly; Path=/; Max-Age=${SESSION_MAX_AGE}; SameSite=Lax${req.secure ? "; Secure" : ""}`
  );
}
const loginFails = new Map();

app.get("/api/auth", (req, res) => {
  const me = currentDoctor(req);
  const authed = !!me;
  // Renew on every app open so browsers never expire the login
  if (authed && APP_PIN) {
    const token = getCookie(req, "sid");
    db.prepare("UPDATE sessions SET expires_at = ? WHERE token = ?").run(Date.now() + SESSION_MAX_AGE * 1000, token);
    setSessionCookie(req, res, token);
  }
  res.json({ pinRequired: !!APP_PIN, authed, me: me ? publicDoctor(me) : null });
});

app.post("/api/login", (req, res) => {
  if (!APP_PIN) return res.json({ ok: true });
  const ip = req.ip || "unknown";
  const rec = loginFails.get(ip) || { count: 0, until: 0 };
  if (rec.until > Date.now()) {
    return res.status(429).json({ error: "Забагато спроб. Спробуйте за 5 хвилин." });
  }
  const pin = String((req.body && req.body.pin) || "").trim();
  const doctor = crypto.timingSafeEqual(sha(pin), sha(APP_PIN))
    ? getOwner()
    : db.prepare("SELECT * FROM doctors WHERE active = 1 AND is_owner = 0").all().find((d) => pinMatches(pin, d.pin_hash));
  if (!doctor) {
    rec.count++;
    if (rec.count >= 5) {
      rec.count = 0;
      rec.until = Date.now() + 5 * 60 * 1000;
    }
    loginFails.set(ip, rec);
    return res.status(401).json({ error: "Невірний PIN" });
  }
  loginFails.delete(ip);
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(Date.now());
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare("INSERT INTO sessions (token, expires_at, pin_fp, doctor_id) VALUES (?, ?, ?, ?)").run(
    token,
    Date.now() + SESSION_MAX_AGE * 1000,
    doctor.is_owner ? PIN_FP : doctor.pin_fp,
    doctor.id
  );
  setSessionCookie(req, res, token);
  res.json({ ok: true });
});

app.post("/api/logout", (req, res) => {
  const token = getCookie(req, "sid");
  if (token) db.prepare("DELETE FROM sessions WHERE token = ?").run(token);
  res.setHeader("Set-Cookie", "sid=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax");
  res.json({ ok: true });
});

app.use("/api", (req, res, next) => {
  req.doctor = currentDoctor(req);
  if (req.doctor) return next();
  res.status(401).json({ error: "unauthorized" });
});

// --- Doctors ---
app.get("/api/doctors", (req, res) => {
  const list = isAdmin(req)
    ? db.prepare("SELECT * FROM doctors ORDER BY active DESC, is_owner DESC, id").all()
    : [req.doctor];
  res.json(list.map(publicDoctor));
});

app.post("/api/doctors", requireAdmin, (req, res) => {
  const name = String(req.body.name || "").trim();
  if (!name) throw httpError(400, "Вкажіть ім'я лікаря");
  const role = req.body.role === "admin" ? "admin" : "doctor";
  const id = db.prepare("INSERT INTO doctors (name, role, link_code) VALUES (?, ?, ?)").run(name, role, newCode()).lastInsertRowid;
  const pin = issuePin(id);
  res.json({ doctor: publicDoctor(getDoctor(id)), pin });
});

app.put("/api/doctors/:id", requireAdmin, (req, res) => {
  const d = getDoctor(req.params.id);
  if (!d) throw httpError(404, "Лікаря не знайдено");
  const b = req.body || {};
  const name = b.name !== undefined ? String(b.name).trim() : d.name;
  if (!name) throw httpError(400, "Вкажіть ім'я лікаря");
  let role = b.role === "admin" || b.role === "doctor" ? b.role : d.role;
  let active = b.active !== undefined ? (b.active ? 1 : 0) : d.active;
  if (d.is_owner) {
    role = "admin";
    active = 1;
  } else if (d.id === req.doctor.id && (role !== "admin" || !active)) {
    throw httpError(400, "Не можна забрати доступ у самого себе");
  }
  db.prepare("UPDATE doctors SET name = ?, role = ?, active = ? WHERE id = ?").run(name, role, active, d.id);
  res.json(publicDoctor(getDoctor(d.id)));
});

app.post("/api/doctors/:id/pin", requireAdmin, (req, res) => {
  const d = getDoctor(req.params.id);
  if (!d) throw httpError(404, "Лікаря не знайдено");
  if (d.is_owner) throw httpError(400, "Цей PIN змінюється в Railway (APP_PIN)");
  res.json({ pin: issuePin(d.id) });
});

// --- Patients ---
app.get("/api/patients", (req, res) => {
  const sort = String(req.query.sort || "name");
  const list = filterPatients(patientSummaries(scopeOf(req)), req.query.q);
  const byName = (a, b) => a.name.localeCompare(b.name, "uk");
  if (sort === "last") list.sort((a, b) => (b.last_visit || "").localeCompare(a.last_visit || "") || byName(a, b));
  else if (sort === "debt") list.sort((a, b) => b.debt - a.debt || byName(a, b));
  else if (sort === "spent") list.sort((a, b) => b.total_spent - a.total_spent || byName(a, b));
  else list.sort(byName);
  res.json(list);
});

app.get("/api/patients/search", (req, res) => {
  const q = String(req.query.q || "");
  if (norm(q).length < 2) return res.json([]);
  const exclude = Number(req.query.exclude) || 0;
  const list = filterPatients(patientSummaries(scopeOf(req)), q)
    .filter((p) => p.id !== exclude)
    .sort((a, b) => a.name.localeCompare(b.name, "uk"))
    .slice(0, 10);
  res.json(list);
});

app.get("/api/patients/:id", (req, res) => {
  const id = Number(req.params.id);
  const summary = patientSummaries(scopeOf(req)).find((p) => p.id === id);
  if (!summary) throw httpError(404, "Пацієнта не знайдено");

  const appointments = db
    .prepare(`${APPT_SELECT} WHERE a.patient_id = ? AND (? IS NULL OR a.doctor_id = ?) ORDER BY a.date DESC, a.time_from DESC`)
    .all(id, scopeOf(req), scopeOf(req));

  const procMap = new Map();
  for (const a of appointments) {
    if (a.status !== "done") continue;
    const key = norm(a.visit_type) || "—";
    const item = procMap.get(key) || { name: a.visit_type || "Без типу", count: 0, sum: 0, last_date: null };
    item.count++;
    item.sum += priceNum(a.price);
    if (!item.last_date || a.date > item.last_date) item.last_date = a.date;
    procMap.set(key, item);
  }
  const procedures = [...procMap.values()].sort((a, b) => b.count - a.count || b.sum - a.sum);

  res.json({ patient: summary, procedures, appointments, plans: loadPlans({ doctorId: scopeOf(req), patientId: id }) });
});

// Add a patient without an appointment
app.post("/api/patients", (req, res) => {
  const name = String(req.body.name || "").trim();
  if (!name) throw httpError(400, "Вкажіть ПІБ пацієнта");
  const notes = clean(req.body.notes);
  const doctorId = pickDoctor(req, req.doctor.id);
  const result = db.transaction(() => {
    const r = findOrCreatePatient(req, name, String(req.body.phone || "").trim());
    linkPatient(r.id, doctorId);
    if (notes) {
      const cur = getPatientRow(r.id).notes;
      if (!cur) db.prepare("UPDATE patients SET notes = ? WHERE id = ?").run(notes, r.id);
      else if (!cur.includes(notes)) db.prepare("UPDATE patients SET notes = ? WHERE id = ?").run(`${cur}\n\n${notes}`, r.id);
    }
    const cur = getPatientRow(r.id);
    const alert = clean(req.body.alert);
    // Never silently drop a warning that is already on the card
    const newAlert = !alert ? cur.alert : !cur.alert || alert.includes(cur.alert) ? alert : `${cur.alert}; ${alert}`;
    db.prepare("UPDATE patients SET alert = ?, source = ? WHERE id = ?").run(newAlert, cur.source || clean(req.body.source), r.id);
    return r;
  })();
  res.json(result);
});

app.put("/api/patients/:id", (req, res) => {
  const p = patientFor(req, req.params.id);
  const b = req.body || {};
  const name = b.name !== undefined ? String(b.name).trim() : p.name;
  if (!name) throw httpError(400, "ПІБ не може бути порожнім");
  const phone = b.phone !== undefined ? clean(b.phone) : p.phone;
  const notes = b.notes !== undefined ? clean(b.notes) : p.notes;
  const alert = b.alert !== undefined ? clean(b.alert) : p.alert;
  const source = b.source !== undefined ? clean(b.source) : p.source;
  db.prepare("UPDATE patients SET name = ?, phone = ?, notes = ?, alert = ?, source = ? WHERE id = ?").run(
    name, phone, notes, alert, source, p.id
  );
  res.json(publicPatient(getPatientRow(p.id)));
});

app.delete("/api/patients/:id", requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!getPatientRow(id)) throw httpError(404, "Пацієнта не знайдено");
  saveLocalBackup("before-delete-patient");
  db.transaction(() => {
    db.prepare("DELETE FROM appointments WHERE patient_id = ?").run(id);
    db.prepare("DELETE FROM patient_doctors WHERE patient_id = ?").run(id);
    db.prepare("DELETE FROM payments WHERE plan_id IN (SELECT id FROM plans WHERE patient_id = ?)").run(id);
    db.prepare("DELETE FROM plans WHERE patient_id = ?").run(id);
    db.prepare("DELETE FROM patients WHERE id = ?").run(id);
  })();
  res.json({ ok: true });
});

// Merge: everything from other_id moves into :id, other_id is deleted
app.post("/api/patients/:id/merge", requireAdmin, (req, res) => {
  const keep = getPatientRow(Number(req.params.id));
  const other = getPatientRow(Number(req.body && req.body.other_id));
  if (!keep || !other) throw httpError(404, "Пацієнта не знайдено");
  if (keep.id === other.id) throw httpError(400, "Це та сама картка");

  saveLocalBackup("before-merge");
  const moved = db.transaction(() => {
    const n = db.prepare("UPDATE appointments SET patient_id = ? WHERE patient_id = ?").run(keep.id, other.id).changes;
    db.prepare("INSERT OR IGNORE INTO patient_doctors SELECT ?, doctor_id FROM patient_doctors WHERE patient_id = ?").run(keep.id, other.id);
    db.prepare("DELETE FROM patient_doctors WHERE patient_id = ?").run(other.id);
    db.prepare("UPDATE plans SET patient_id = ? WHERE patient_id = ?").run(keep.id, other.id);
    db.prepare("UPDATE patients SET alert = ?, source = ? WHERE id = ?").run(
      [...new Set([keep.alert, other.alert].filter(Boolean))].join("; ") || null,
      keep.source || other.source,
      keep.id
    );
    const notes = [keep.notes, other.notes].filter(Boolean).join("\n\n");
    db.prepare("UPDATE patients SET phone = ?, telegram_chat_id = ?, notes = ? WHERE id = ?").run(
      keep.phone || other.phone,
      keep.telegram_chat_id || other.telegram_chat_id,
      notes || null,
      keep.id
    );
    db.prepare("DELETE FROM patients WHERE id = ?").run(other.id);
    return n;
  })();
  res.json({ ok: true, moved });
});

// --- Treatment plans ---
// Ready-made field sets plus the ones this doctor has already used
app.get("/api/plans/templates", (req, res) => {
  const seen = new Map(PLAN_TEMPLATES.map((t) => [norm(t.title), t]));
  const own = db
    .prepare("SELECT title, fields FROM plans WHERE ? IS NULL OR doctor_id = ? ORDER BY id")
    .all(scopeOf(req), scopeOf(req));
  for (const p of own) {
    const fields = JSON.parse(p.fields).map(({ label, type }) => ({ label, type }));
    if (fields.length) seen.set(norm(p.title), { title: p.title, fields });
  }
  res.json([...seen.values()]);
});

app.post("/api/patients/:id/plans", (req, res) => {
  const patient = patientFor(req, req.params.id);
  const doctorId = pickDoctor(req, req.doctor.id);
  const f = planInput(req.body);
  const id = db.transaction(() => {
    linkPatient(patient.id, doctorId);
    return db
      .prepare("INSERT INTO plans (patient_id, doctor_id, title, status, cost, fields) VALUES (?, ?, ?, ?, ?, ?)")
      .run(patient.id, doctorId, f.title, f.status, f.cost, f.fields).lastInsertRowid;
  })();
  res.json({ id: Number(id) });
});

app.put("/api/plans/:id", (req, res) => {
  const p = planFor(req, req.params.id);
  const f = planInput(req.body);
  db.prepare("UPDATE plans SET title = ?, status = ?, cost = ?, fields = ? WHERE id = ?").run(f.title, f.status, f.cost, f.fields, p.id);
  res.json({ id: p.id });
});

app.delete("/api/plans/:id", (req, res) => {
  const p = planFor(req, req.params.id);
  saveLocalBackup("before-delete-plan");
  db.transaction(() => {
    db.prepare("DELETE FROM payments WHERE plan_id = ?").run(p.id);
    db.prepare("UPDATE appointments SET plan_id = NULL WHERE plan_id = ?").run(p.id);
    db.prepare("DELETE FROM plans WHERE id = ?").run(p.id);
  })();
  res.json({ ok: true });
});

app.post("/api/plans/:id/payments", (req, res) => {
  const p = planFor(req, req.params.id);
  const amount = priceNum(req.body.amount);
  if (amount <= 0) throw httpError(400, "Вкажіть суму");
  if (!isYmd(req.body.date)) throw httpError(400, "Невірна дата");
  db.prepare("INSERT INTO payments (plan_id, date, amount, comment) VALUES (?, ?, ?, ?)").run(p.id, req.body.date, amount, clean(req.body.comment));
  res.json({ ok: true });
});

app.delete("/api/payments/:id", (req, res) => {
  const x = db.prepare("SELECT * FROM payments WHERE id = ?").get(Number(req.params.id));
  if (!x) throw httpError(404, "Оплату не знайдено");
  planFor(req, x.plan_id);
  db.prepare("DELETE FROM payments WHERE id = ?").run(x.id);
  res.json({ ok: true });
});

// --- Appointments ---
app.get("/api/appointments", (req, res) => {
  if (!isYmd(req.query.date)) throw httpError(400, "date required");
  const scope = scopeOf(req);
  res.json(
    db
      .prepare(`${APPT_SELECT} WHERE a.date = ? AND (? IS NULL OR a.doctor_id = ?) ORDER BY a.time_from, a.id`)
      .all(req.query.date, scope, scope)
  );
});

app.get("/api/appointments/month", (req, res) => {
  const { year, month } = req.query;
  if (!year || !month) throw httpError(400, "year and month required");
  const prefix = `${year}-${String(month).padStart(2, "0")}`;
  res.json(
    db
      .prepare(
        `SELECT date, COUNT(*) AS count FROM appointments
         WHERE date LIKE ? AND status != 'cancelled' AND (? IS NULL OR doctor_id = ?) GROUP BY date`
      )
      .all(`${prefix}%`, scopeOf(req), scopeOf(req))
  );
});

app.post("/api/appointments", (req, res) => {
  const f = apptFields(req.body);
  const doctorId = pickDoctor(req, req.doctor.id);
  const id = db.transaction(() => {
    const patientId = resolvePatient(req);
    return db
      .prepare(
        `INSERT INTO appointments (patient_id, date, time_from, time_to, visit_type, price, comment, status, doctor_id, plan_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(patientId, f.date, f.time_from, f.time_to, f.visit_type, f.price, f.comment, f.status, doctorId,
        validPlan(req.body.plan_id, patientId, doctorId)).lastInsertRowid;
  })();
  res.json(getAppt(id));
});

app.put("/api/appointments/:id", (req, res) => {
  const existing = apptFor(req, req.params.id);
  const doctorId = pickDoctor(req, existing.doctor_id);
  const f = apptFields(req.body, existing.status);
  db.transaction(() => {
    const patientId = resolvePatient(req);
    const moved = f.date !== existing.date || f.time_from !== existing.time_from;
    db.prepare(
      `UPDATE appointments
       SET patient_id = ?, date = ?, time_from = ?, time_to = ?, visit_type = ?, price = ?, comment = ?, status = ?,
           reminder_sent = ?, doctor_id = ?, plan_id = ?
       WHERE id = ?`
    ).run(
      patientId,
      f.date,
      f.time_from,
      f.time_to,
      f.visit_type,
      f.price,
      f.comment,
      f.status,
      moved ? 0 : existing.reminder_sent,
      doctorId,
      validPlan(req.body.plan_id !== undefined ? req.body.plan_id : existing.plan_id, patientId, doctorId),
      existing.id
    );
  })();
  res.json(getAppt(existing.id));
});

app.patch("/api/appointments/:id/status", (req, res) => {
  const status = req.body && req.body.status;
  if (!STATUSES.includes(status)) throw httpError(400, "Невірний статус");
  const a = apptFor(req, req.params.id);
  db.prepare("UPDATE appointments SET status = ? WHERE id = ?").run(status, a.id);
  res.json(getAppt(a.id));
});

app.delete("/api/appointments/:id", (req, res) => {
  db.prepare("DELETE FROM appointments WHERE id = ?").run(apptFor(req, req.params.id).id);
  res.json({ ok: true });
});

// --- Statistics ---
app.get("/api/stats", (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? req.query.month : kyivDate().slice(0, 7);
  const today = kyivDate();
  const scope = scopeOf(req);

  const appts = db
    .prepare(`${APPT_SELECT} WHERE substr(a.date, 1, 7) = ? AND (? IS NULL OR a.doctor_id = ?) ORDER BY a.date, a.time_from`)
    .all(month, scope, scope);

  const allPayments = loadPayments(scope);
  const payments = allPayments.filter((x) => x.date.startsWith(month));
  const sumPay = (list) => list.reduce((sum, x) => sum + x.amount, 0);

  // Per-doctor breakdown: only for admins looking at the whole clinic
  let byDoctor = null;
  if (scope === null) {
    byDoctor = db
      .prepare("SELECT id, name, active FROM doctors ORDER BY is_owner DESC, id")
      .all()
      .map((d) => {
        const mine = appts.filter((a) => a.doctor_id === d.id);
        const was = mine.filter((a) => a.status === "done");
        return {
          id: d.id,
          name: d.name,
          active: !!d.active,
          total: mine.length,
          visits_done: was.length,
          revenue: was.reduce((sum, a) => sum + priceNum(a.price), 0) + sumPay(payments.filter((x) => x.doctor_id === d.id)),
          missed: mine.filter((a) => MISSED_STATUSES.includes(a.status)).length,
        };
      })
      .filter((d) => d.active || d.total || d.revenue)
      .sort((a, b) => b.revenue - a.revenue || b.visits_done - a.visits_done);
  }

  const done = appts.filter((a) => a.status === "done");
  const cancelled = appts.filter((a) => a.status === "cancelled").length;
  const noShow = appts.filter((a) => a.status === "no_show").length;
  const visitRevenue = done.reduce((s, a) => s + priceNum(a.price), 0);
  const revenue = visitRevenue + sumPay(payments);
  const expected = appts
    .filter((a) => a.date >= today && OPEN_STATUSES.includes(a.status))
    .reduce((s, a) => s + priceNum(a.price), 0);
  const unmarked = appts
    .filter((a) => a.date < today && OPEN_STATUSES.includes(a.status))
    .map((a) => ({
      id: a.id,
      date: a.date,
      time_from: a.time_from,
      patient_name: a.patient_name,
      doctor_name: a.doctor_name,
      visit_type: a.visit_type,
      price: a.price,
    }));

  const firstDates = db.prepare("SELECT patient_id, MIN(date) AS first FROM appointments WHERE ? IS NULL OR doctor_id = ? GROUP BY patient_id").all(scope, scope);
  const newPatients = firstDates.filter((r) => r.first && r.first.startsWith(month)).length;

  // Where patients come from: new patients and this month's money per source
  const srcOf = new Map(db.prepare("SELECT id, source FROM patients").all().map((p) => [p.id, p.source]));
  const srcMap = new Map();
  const src = (patientId) => {
    const name = srcOf.get(patientId) || "Не вказано";
    if (!srcMap.has(norm(name))) srcMap.set(norm(name), { name, new_patients: 0, revenue: 0 });
    return srcMap.get(norm(name));
  };
  for (const r of firstDates) if (r.first && r.first.startsWith(month)) src(r.patient_id).new_patients++;
  for (const a of done) if (priceNum(a.price)) src(a.patient_id).revenue += priceNum(a.price);
  for (const x of payments) src(x.patient_id).revenue += x.amount;

  const procMap = new Map();
  for (const a of done) {
    const key = norm(a.visit_type) || "—";
    const item = procMap.get(key) || { name: a.visit_type || "Без типу", count: 0, sum: 0 };
    item.count++;
    item.sum += priceNum(a.price);
    procMap.set(key, item);
  }

  // Last 6 months trend
  const [y, m] = month.split("-").map(Number);
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(y, m - 1 - i, 1));
    months.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  const trendRows = db
    .prepare(
      `SELECT substr(date, 1, 7) AS ym, price FROM appointments
       WHERE status = 'done' AND substr(date, 1, 7) BETWEEN ? AND ?
         AND (? IS NULL OR doctor_id = ?)`
    )
    .all(months[0], months[5], scope, scope);
  const trend = months.map((ym) => {
    const rows = trendRows.filter((r) => r.ym === ym);
    const paid = sumPay(allPayments.filter((x) => x.date.startsWith(ym)));
    return { month: ym, revenue: rows.reduce((s, r) => s + priceNum(r.price), 0) + paid, visits: rows.length };
  });

  res.json({
    month,
    revenue,
    visits_done: done.length,
    avg_check: done.length ? Math.round(visitRevenue / done.length) : 0,
    total: appts.length,
    cancelled,
    no_show: noShow,
    cancel_rate: appts.length ? Math.round(((cancelled + noShow) / appts.length) * 100) : 0,
    expected,
    new_patients: newPatients,
    by_doctor: byDoctor,
    plan_payments: sumPay(payments),
    debt: loadPlans({ doctorId: scope }).reduce((sum, p) => sum + p.debt, 0),
    sources: [...srcMap.values()].sort((a, b) => b.new_patients - a.new_patients || b.revenue - a.revenue),
    unmarked,
    procedures: [...procMap.values()].sort((a, b) => b.sum - a.sum || b.count - a.count),
    trend,
  });
});

// --- Export (CSV for Excel / Google Sheets) ---
const STATUS_UA = {
  pending: "Очікує",
  confirmed: "Підтверджено",
  done: "Був",
  cancelled: "Скасовано",
  no_show: "Не прийшов",
};
function toCsv(rows) {
  const esc = (v) => {
    const s = v == null ? "" : String(v);
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "\uFEFF" + rows.map((r) => r.map(esc).join(";")).join("\r\n");
}
function sendCsv(res, filename, rows) {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  res.send(toCsv(rows));
}

app.get("/api/export/patients.csv", (req, res) => {
  const list = patientSummaries(scopeOf(req)).sort((a, b) => a.name.localeCompare(b.name, "uk"));
  const rows = [["ПІБ", "Телефон", "Telegram", "Візитів (був)", "Сума, грн", "Скасувань/неявок", "Борг, грн", "Останній візит", "Наступний запис", "Звідки", "Увага", "Нотатки"]];
  for (const p of list) {
    rows.push([
      p.name,
      p.phone,
      p.has_telegram ? "так" : "ні",
      p.visits_done,
      p.total_spent,
      p.missed,
      p.debt,
      p.last_visit ? fmtDateUA(p.last_visit) : "",
      p.next_visit ? fmtDateUA(p.next_visit) : "",
      p.source,
      p.alert,
      p.notes,
    ]);
  }
  sendCsv(res, `patients-${kyivDate()}.csv`, rows);
});

app.get("/api/export/appointments.csv", (req, res) => {
  const list = db
    .prepare(`${APPT_SELECT} WHERE ? IS NULL OR a.doctor_id = ? ORDER BY a.date, a.time_from`)
    .all(scopeOf(req), scopeOf(req));
  const rows = [["Дата", "Початок", "Кінець", "Лікар", "Пацієнт", "Телефон", "Тип візиту", "Ціна, грн", "Статус", "Коментар"]];
  for (const a of list) {
    rows.push([
      fmtDateUA(a.date),
      a.time_from,
      a.time_to,
      a.doctor_name,
      a.patient_name,
      a.patient_phone,
      a.visit_type,
      a.price ? priceNum(a.price) : "",
      STATUS_UA[a.status] || a.status,
      a.comment,
    ]);
  }
  sendCsv(res, `appointments-${kyivDate()}.csv`, rows);
});

app.get("/api/export/plans.csv", (req, res) => {
  const names = new Map(db.prepare("SELECT id, name, phone FROM patients").all().map((p) => [p.id, p]));
  const st = { active: "Триває", done: "Завершено", cancelled: "Скасовано" };
  const rows = [["Пацієнт", "Телефон", "Лікар", "План", "Статус", "Вартість, грн", "Внесено, грн", "Борг, грн", "Деталі"]];
  for (const p of loadPlans({ doctorId: scopeOf(req) })) {
    const who = names.get(p.patient_id) || {};
    const details = p.fields.filter((f) => f.value).map((f) => `${f.label}: ${f.type === "date" ? fmtDateUA(f.value) : f.value}`);
    rows.push([who.name, who.phone, p.doctor_name, p.title, st[p.status], p.cost, p.paid, p.debt, details.join("; ")]);
  }
  sendCsv(res, `plans-${kyivDate()}.csv`, rows);
});

// --- Backup / restore ---
app.get("/api/backup", requireAdmin, (req, res) => {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="bakulina-backup-${kyivDate()}.json"`);
  res.send(JSON.stringify(buildBackup(), null, 1));
});

app.post("/api/backup/telegram", requireAdmin, async (req, res, next) => {
  try {
    const result = await sendBackup("вручну");
    if (!result.ok) return res.status(400).json({ error: result.error });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post("/api/restore", requireAdmin, (req, res) => {
  res.json({ ok: true, ...restoreFrom(req.body) });
});

app.get("/api/settings", (req, res) => {
  res.json({
    pinRequired: !!APP_PIN,
    botEnabled: !!bot,
    me: publicDoctor(req.doctor),
    backupConnected: adminChats().length > 0,
  });
});

// --- Telegram links ---
let botUsername = null;
async function getBotUsername() {
  if (!bot) throw httpError(400, "Бот не налаштований");
  if (!botUsername) botUsername = (await bot.getMe()).username;
  return botUsername;
}

app.get("/api/telegram/qr", async (req, res, next) => {
  try {
    const link = `https://t.me/${await getBotUsername()}`;
    res.json({ qr: await QRCode.toDataURL(link, { width: 400, margin: 2 }), link });
  } catch (err) {
    next(err);
  }
});

app.get("/api/telegram/link/:patientId", async (req, res, next) => {
  try {
    const p = patientFor(req, req.params.patientId);
    const link = `https://t.me/${await getBotUsername()}?start=p_${p.link_code}`;
    res.json({ qr: await QRCode.toDataURL(link, { width: 300, margin: 2 }), link });
  } catch (err) {
    next(err);
  }
});

// Personal link that connects a doctor's own Telegram (admins can get it for anyone)
app.get("/api/telegram/doctor-link/:id", async (req, res, next) => {
  try {
    const d = getDoctor(req.params.id);
    if (!d || (!isAdmin(req) && d.id !== req.doctor.id)) throw httpError(404, "Лікаря не знайдено");
    const link = `https://t.me/${await getBotUsername()}?start=d_${d.link_code}`;
    res.json({ qr: await QRCode.toDataURL(link, { width: 300, margin: 2 }), link });
  } catch (err) {
    next(err);
  }
});

app.post("/api/telegram/send-reminders", requireAdmin, (req, res) => {
  sendReminders();
  res.json({ ok: true });
});

app.use("/api", (req, res) => res.status(404).json({ error: "Not found" }));

app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// Errors → JSON
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? "Помилка сервера" : err.message });
});

// ──────────────────────────────────────────────
// START
// ──────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
  console.log(APP_PIN ? "PIN protection: ON" : "PIN protection: OFF (set APP_PIN to enable)");
});
