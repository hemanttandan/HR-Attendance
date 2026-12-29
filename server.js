const express = require("express");
const path = require("path");
const crypto = require("crypto");
const { MongoClient } = require("mongodb");

const app = express();
const PORT = process.env.PORT || 3000;
const DEFAULT_ADMIN_PIN = process.env.ADMIN_PIN || "1234";
const MONGO_URI = process.env.MONGO_URI || "";
const MONGO_DB_NAME = process.env.MONGO_DB_NAME || "hr_attendance";

app.use(express.json({ limit: "100mb" }));
app.use(express.static(path.join(__dirname, "public")));

let mongoClient = null;
const savedFiles = new Map(); // Drive me jo pehle se save hai
const GRACE_MIN = 10; // late aur ghanton me itni chhoot

// duty 7AM-11PM: aaj ka IN, ya raat 3 baje se pehle kal ka IN, abhi khula maana jayega
function nightOpen(inLog, atMs) { // shaam 5 baje ke baad ka IN, 16 ghante tak khula
  return inLog.time >= "17:00" && atMs - new Date(inLog.ts).getTime() < 16 * 3600000;
}
function sameShift(l) {
  const now = istParts();
  if (l.date === now.dateStr) return true;
  if (l.date !== istParts(new Date(Date.now() - 86400000)).dateStr) return false;
  return now.timeStr < "03:00" || nightOpen(l, Date.now());
}

// pehle galat ban chuke night duty ke punch theek karo (subah ka "IN" asal me OUT tha)
function repairNightShift(db) {
  const open = new Map();
  let changed = false;
  for (const l of [...db.logs].sort((a, b) => String(a.ts).localeCompare(String(b.ts)))) {
    const id = String(l.staffId);
    const prev = open.get(id);
    if (l.type === "IN" && prev && prev.date !== l.date && nightOpen(prev, new Date(l.ts).getTime())) {
      l.type = "OUT";
      l.date = prev.date;
      changed = true;
    }
    if (l.type === "IN") open.set(id, l);
    else open.delete(id);
  }
  return changed;
}

// har IN-OUT jodi ke minute jodo (break nahi ginta)
function sessions(punches) {
  let open = null, mins = 0;
  const times = [];
  for (const p of [...punches].sort((a, b) => String(a.ts).localeCompare(String(b.ts)))) {
    if (p.type !== "OUT") { if (!open) open = p; }
    else if (open) {
      mins += Math.round((new Date(p.ts) - new Date(open.ts)) / 60000);
      times.push(`${open.time}-${p.time}`);
      open = null;
    }
  }
  if (open) times.push(`${open.time}-`);
  return { mins, times, inside: Boolean(open) };
}
let dbCache = null;
let writeQueue = Promise.resolve();

function makePairingCode() {
  return String(crypto.randomInt(100000, 1000000));
}

function defaultState() {
  return {
    staff: [],
    logs: [],
    manual: [],
    settings: {
      deviceLock: false,
      allowedDevices: [],
      adminPin: String(DEFAULT_ADMIN_PIN),
      pairingCode: makePairingCode()
    }
  };
}

function normalizeState(parsed) {
  const base = defaultState();
  if (!parsed || typeof parsed !== "object") return base;
  const s = parsed.settings && typeof parsed.settings === "object" ? parsed.settings : {};
  return {
    staff: Array.isArray(parsed.staff) ? parsed.staff : [],
    logs: Array.isArray(parsed.logs) ? parsed.logs : [],
    manual: Array.isArray(parsed.manual) ? parsed.manual : [],
    settings: {
      deviceLock: Boolean(s.deviceLock),
      allowedDevices: Array.isArray(s.allowedDevices) ? s.allowedDevices : [],
      holidays: Array.isArray(s.holidays) ? s.holidays : [],
      adminPin: s.adminPin ? String(s.adminPin) : String(DEFAULT_ADMIN_PIN),
      pairingCode: /^\d{6}$/.test(String(s.pairingCode)) ? String(s.pairingCode) : base.settings.pairingCode
    }
  };
}

function cloneState(db) {
  return JSON.parse(JSON.stringify(normalizeState(db)));
}

// ---------------- DATA GOOGLE DRIVE ME ----------------
async function driveCall(payload) {
  const res = await fetch(process.env.DRIVE_SYNC_URL, {
    method: "POST",
    body: JSON.stringify({ key: process.env.DRIVE_SYNC_KEY.trim(), ...payload }),
    signal: AbortSignal.timeout(120000)
  });
  return (await res.text()).trim();
}

// Drive me files: hr-core.json (staff, settings) aur har mahine ki hr-logs-YYYY-MM.json
function storeFiles(state) {
  const files = { "hr-core.json": JSON.stringify({ ...state, logs: [] }) };
  const months = {};
  for (const l of state.logs) (months[String(l.date).slice(0, 7)] ||= []).push(l);
  for (const [m, list] of Object.entries(months)) files[`hr-logs-${m}.json`] = JSON.stringify(list);
  for (const name of savedFiles.keys()) files[name] ||= "[]";
  return files;
}

async function readOldMongo() {
  mongoClient = new MongoClient(MONGO_URI);
  await mongoClient.connect();
  const database = mongoClient.db(MONGO_DB_NAME);
  const doc = await database.collection("app_state").findOne({ _id: "main" });
  if (!doc?.data) throw new Error("MongoDB me purana data nahi mila, MONGO_DB_NAME check karo");
  const state = doc.data;
  const logs = await database.collection("logs").find({}, { projection: { _id: 0 } }).toArray();
  if (logs.length) state.logs = logs;
  await mongoClient.close();
  return state;
}

// load fail ho to server band: khali data se Drive ka data kabhi overwrite nahi hoga
async function initStore() {
  if (!process.env.DRIVE_SYNC_URL || !process.env.DRIVE_SYNC_KEY) {
    throw new Error("DRIVE_SYNC_URL aur DRIVE_SYNC_KEY set karo");
  }
  const text = await driveCall({ action: "load" });
  let reply;
  try { reply = JSON.parse(text); } catch (_) {
    const why = text === "DENIED" ? "KEY galat hai: DRIVE_SYNC_KEY aur script ka SECRET_KEY ek jaisa karo, phir New version deploy karo"
      : /accounts\.google\.com|Sign in/i.test(text) ? "Script public nahi hai: deployment me Who has access = Anyone rakho"
      : "Script ka jawab: " + text.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>|<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
    throw new Error("Drive se data nahi mila. " + why);
  }
  const files = reply.files;
  if (files["hr-core.json"]) {
    const state = JSON.parse(files["hr-core.json"]);
    state.logs = Object.keys(files).filter(n => n.startsWith("hr-logs-")).flatMap(n => JSON.parse(files[n]));
    dbCache = normalizeState(state);
    Object.entries(files).forEach(([n, v]) => savedFiles.set(n, v));
  } else if (MONGO_URI) {
    dbCache = normalizeState(await readOldMongo());
    console.log("MongoDB ka purana data Drive me ja raha hai");
  } else if (process.env.START_EMPTY === "yes") {
    dbCache = defaultState();
  } else {
    throw new Error("Drive me data nahi hai. Purana data lane ke liye MONGO_URI do, ya naya shuru karne ke liye START_EMPTY=yes");
  }
  dbCache.logs.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  await flushStore();
  console.log("Data Google Drive se chal raha hai");
}

async function saveChanged() {
  if (!dbCache) return; // data load hi nahi hua to kuch save mat karo
  const files = storeFiles(dbCache);
  const changed = Object.fromEntries(Object.entries(files).filter(([n, v]) => savedFiles.get(n) !== v));
  if (!Object.keys(changed).length) return;
  if (await driveCall({ action: "save", files: changed }) !== "OK") throw new Error("Drive ne save nahi kiya");
  Object.entries(changed).forEach(([n, v]) => savedFiles.set(n, v));
}

// ek time par ek hi save; fail ho to 5 second baad dobara
function flushStore() {
  writeQueue = writeQueue.then(async () => {
    for (;;) {
      try { return await saveChanged(); } catch (e) {
        console.error("Drive save failed:", e.message);
        await new Promise(r => setTimeout(r, 5000));
      }
    }
  });
  return writeQueue;
}

process.on("SIGTERM", () => flushStore().then(() => process.exit(0)));

function readDb() {
  if (!dbCache) throw new Error("Database not initialized");
  return cloneState(dbCache);
}

function writeDb(db) {
  dbCache = cloneState(normalizeState(db));
  flushStore();
  scheduleSheetSync();
}

function getCurrentAdminPin() {
  return String(readDb().settings.adminPin || DEFAULT_ADMIN_PIN);
}

function isDeviceAllowed(allowedDevices, deviceId) {
  if (!Array.isArray(allowedDevices)) return false;
  return allowedDevices.some(d => (typeof d === "string" ? d === deviceId : d && d.id === deviceId));
}

function requireAdmin(req, res, next) {
  const pin = String(req.headers["x-admin-pin"] || "");
  if (pin !== getCurrentAdminPin()) return res.status(401).json({ error: "Unauthorized" });
  next();
}

const DEVICE_DAYS = 15; // itne din band/hata browser apne aap list se hatega

// din me kuch hi baar save: ghante me ek baar "last seen"
function touchDevice(db, id) {
  const d = db.settings.allowedDevices.find(x => x && x.id === id);
  if (!d || Date.now() - new Date(d.lastSeenAt || 0).getTime() < 3600000) return;
  d.lastSeenAt = new Date().toISOString();
  writeDb(db);
}

function removeGoneDevices() {
  if (!dbCache) return;
  const db = readDb();
  const all = db.settings.allowedDevices;
  // purane devices jinka "last seen" nahi hai, unki ginti aaj se shuru
  const fresh = all.filter(d => d && typeof d === "object" && !d.lastSeenAt);
  fresh.forEach(d => { d.lastSeenAt = new Date().toISOString(); });
  const keep = all.filter(d => !d?.lastSeenAt || Date.now() - new Date(d.lastSeenAt).getTime() < DEVICE_DAYS * 86400000);
  if (keep.length === all.length && !fresh.length) return;
  db.settings.allowedDevices = keep;
  writeDb(db);
}
setInterval(removeGoneDevices, 3600000);

function checkDevice(req, res, next) {
  const db = readDb();
  if (!db.settings.deviceLock) return next();
  const deviceId = String(req.headers["x-device-id"] || req.query.deviceId || req.body?.deviceId || "").trim();
  if (!deviceId || !isDeviceAllowed(db.settings.allowedDevices, deviceId)) {
    return res.status(403).json({ error: "Device not authorized", needsPairing: true });
  }
  touchDevice(db, deviceId);
  next();
}

function istParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  }).formatToParts(date);
  const get = t => parts.find(p => p.type === t)?.value || "00";
  return {
    month: `${get("year")}-${get("month")}`,
    dateStr: `${get("year")}-${get("month")}-${get("day")}`,
    timeStr: `${get("hour")}:${get("minute")}`
  };
}

function getWeekdayShortIst(dateStr) {
  const [y, m, d] = String(dateStr).split("-").map(Number);
  if (!y || !m || !d) return "";
  const utcDate = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  return new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", weekday: "short" }).format(utcDate);
}

function toMinutes(hhmm) {
  if (!hhmm || !hhmm.includes(":")) return null;
  const [h, m] = hhmm.split(":").map(Number);
  if (Number.isNaN(h) || Number.isNaN(m)) return null;
  return h * 60 + m;
}

function calcStatus(inTime, outTime) {
  const t1 = toMinutes(inTime);
  const t2 = toMinutes(outTime);
  if (t1 === null || t2 === null || t2 === t1) return "Absent";
  const hours = ((t2 - t1 + 1440) % 1440) / 60; // raat ki shift bhi
  if (hours >= 8) return "Present";
  if (hours >= 4) return "Half Day";
  return "Absent";
}

function buildLogsPayload(db, month, filterDate = "") {
  const targetMonth = month || istParts().month;
  const [y, m] = targetMonth.split("-").map(Number);
  const daysInMonth = y && m ? new Date(y, m, 0).getDate() : 31;
  const days = Array.from({ length: daysInMonth }, (_, i) => {
    const dayNum = String(i + 1).padStart(2, "0");
    const fullDate = `${targetMonth}-${dayNum}`;
    return { day: dayNum, date: fullDate, weekday: getWeekdayShortIst(fullDate) };
  });

  const staffMap = new Map(db.staff.map(s => [String(s.id), s]));
  const monthLogs = db.logs.filter(l => String(l.date || "").startsWith(targetMonth));
  const grouped = new Map();

  for (const l of monthLogs) {
    const key = `${l.staffId}__${l.date}`;
    const sObj = staffMap.get(String(l.staffId));
    if (!grouped.has(key)) {
      grouped.set(key, {
        staffId: l.staffId,
        name: sObj?.name || l.name,
        designation: sObj?.designation || "-",
        date: l.date,
        in_time: "", out_time: "", in_photo: "", out_photo: "",
        status: "Absent"
      });
    }
    const row = grouped.get(key);
    (row.punches ||= []).push(l);
    if (l.type === "OUT") {
      if (!row.out_time || l.ts > row.out_ts) {
        row.out_time = l.time;
        row.out_ts = l.ts;
        row.out_photo = l.photo || row.out_photo;
      }
    } else if (!row.in_time || l.ts < row.in_ts) {
      row.in_time = l.time;
      row.in_ts = l.ts;
      row.in_photo = l.photo || row.in_photo;
    }
  }

  for (const row of grouped.values()) {
    const x = sessions(row.punches);
    delete row.punches;
    const start = toMinutes(staffMap.get(String(row.staffId))?.dutyStart);
    Object.assign(row, {
      times: x.times, inside: x.inside,
      hours: +(x.mins / 60).toFixed(1),
      late: start !== null && toMinutes(row.in_time) !== null && toMinutes(row.in_time) > start + GRACE_MIN,
      status: x.mins >= 480 - GRACE_MIN ? "Present" : x.mins >= 240 - GRACE_MIN ? "Half Day" : "Absent"
    });
  }

  const monthManual = db.manual.filter(x => String(x.date || "").startsWith(targetMonth));
  for (const mn of monthManual) {
    const key = `${mn.staffId}__${mn.date}`;
    const sObj = staffMap.get(String(mn.staffId));
    if (!grouped.has(key)) {
      grouped.set(key, {
        staffId: mn.staffId,
        name: sObj?.name || mn.name,
        designation: sObj?.designation || "-",
        date: mn.date,
        in_time: "-", out_time: "-", in_photo: "", out_photo: "",
        status: mn.status
      });
    } else {
      grouped.get(key).status = mn.status;
      if (sObj?.designation) grouped.get(key).designation = sObj.designation;
    }
  }

  let rows = Array.from(grouped.values()).sort((a, b) =>
    `${b.date} ${b.in_time}`.localeCompare(`${a.date} ${a.in_time}`)
  );
  if (filterDate) rows = rows.filter(r => r.date === filterDate);

  const matrix = db.staff.map(s => {
    const cells = {};
    let present = 0, halfDay = 0, absent = 0, weekOff = 0, late = 0;

    for (const dObj of days) {
      const d = dObj.day;
      const r = grouped.get(`${s.id}__${dObj.date}`);
      const off = dObj.date <= istParts().dateStr && (s.weekOff === dObj.weekday || db.settings.holidays.includes(dObj.date));
      if (!r && off) {
        cells[d] = { in_time: "-", out_time: "-", status: "Week Off" };
        weekOff += 1;
      } else if (!r) {
        cells[d] = { in_time: "-", out_time: "-", status: "Absent" };
        absent += 1;
      } else {
        const st = r.status || "Absent";
        cells[d] = { in_time: r.in_time || "-", out_time: r.out_time || "-", status: st, times: r.times || [], late: r.late, inside: r.inside };
        if (r.late) late += 1;
        if (st === "Present") present += 1;
        else if (st === "Half Day") halfDay += 1;
        else if (st === "Week Off") weekOff += 1;
        else absent += 1;
      }
    }

    const totalPayableDays = present + weekOff + (halfDay * 0.5);
    return {
      staffId: s.id,
      name: s.name,
      designation: s.designation || "-",
      cells,
      present, halfDay, absent, weekOff,
      totalDays: totalPayableDays,
      late,
      active: s.active,
      basic: Number(s.basic ?? s.salary) || 0,
      allowance: Number(s.allowance) || 0,
      uan: s.uan || "", ip: s.ip || "", pf: Boolean(s.pf), esic: Boolean(s.esic)
    };
  });

  return { month: targetMonth, days, rows, matrix };
}

app.post("/api/admin/verify", requireAdmin, (req, res) => res.json({ ok: true }));

app.post("/api/admin/change-pin", requireAdmin, (req, res) => {
  const { currentPin, newPin } = req.body || {};
  if (String(currentPin || "") !== getCurrentAdminPin()) return res.status(400).json({ error: "Current PIN galat hai" });
  const cleanNew = String(newPin || "").trim();
  if (cleanNew.length < 4) return res.status(400).json({ error: "New PIN kam se kam 4 characters ka hona chahiye" });
  const db = readDb();
  db.settings.adminPin = cleanNew;
  writeDb(db);
  res.json({ ok: true });
});

app.get("/api/backup", requireAdmin, (req, res) => {
  const db = readDb();
  res.setHeader("Content-Disposition", 'attachment; filename="attendance_backup.json"');
  res.setHeader("Content-Type", "application/json");
  res.send(JSON.stringify(db, null, 2));
});

// ---------------- GOOGLE SHEET LIVE SYNC ----------------
let syncTimer = null;
let syncChain = Promise.resolve();
const sentSheets = new Map(); // sirf badle hue tab bhejne ke liye

function monthSheets(db, month) {
  const { days, matrix, rows } = buildLogsPayload(db, month);
  const [y, m] = month.split("-").map(Number);
  const label = `${new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long" })}-${y}`;
  const staff = matrix.filter(s => s.active !== 0 || s.present || s.halfDay);
  const code = { "Present": "P", "Half Day": "HD", "Absent": "A", "Week Off": "WO" };

  const attendance = [
    ["Name", "Designation", ...days.map(d => `${Number(d.day)} ${d.weekday}`), "Present", "Half Day", "Absent", "Week Off", "Total Payable Day", "ID"],
    ...staff.map(s => [s.name, s.designation || "-", ...days.map(d => {
      const c = s.cells[d.day] || {};
      return `${code[c.status] || "A"}\n${c.times?.length ? c.times.join("\n") : `${c.in_time || "-"}/${c.out_time || "-"}`}`;
    }), s.present, s.halfDay, s.absent, s.weekOff, s.totalDays, s.staffId])
  ];

  const salary = [["Sr", "Employee Name", "UAN", "IP Number", "Days", "Basic+DA", "Allowance", "Total Earned", "PF E'e @12%", "ESIC E'e @0.75%", "Net Payable", "Remarks"]];
  const sum = [0, 0, 0, 0, 0, 0];
  staff.forEach((s, i) => {
    const f = days.length ? Math.min(1, s.totalDays / days.length) : 0;
    const split = s.pf || s.esic;
    const basic = Math.round((split ? s.basic : s.basic + s.allowance) * f);
    const allow = split ? Math.round(s.allowance * f) : 0;
    const pf = s.pf ? Math.round(basic * 0.12) : 0;
    const esic = s.esic ? Math.ceil(basic * 0.0075 - 1e-9) : 0;
    const money = [basic, allow, basic + allow, pf, esic, basic + allow - pf - esic];
    money.forEach((v, k) => { sum[k] += v; });
    salary.push([i + 1, s.name, s.uan, s.ip, s.totalDays, ...money, ""]);
  });
  salary.push(["", "Subtotal A", "", "", "", ...sum, ""]);

  const punches = [
    ["Date", "Name", "IN Time", "OUT Time", "Hours", "Status"],
    ...rows.map(r => [r.date, r.name, r.in_time || "-", r.out_time || "-", r.hours || 0, r.status || "Absent"])
  ];

  return [
    { name: `Attendance ${label}`, values: attendance },
    { name: `Salary ${label}`, values: salary },
    { name: `Punch Log ${label}`, values: punches }
  ];
}

async function syncSheet() {
  const url = process.env.DRIVE_SYNC_URL;
  const key = process.env.DRIVE_SYNC_KEY;
  if (!url || !key) throw new Error("DRIVE_SYNC_URL / DRIVE_SYNC_KEY set nahi hai");
  const db = readDb();
  // jis bhi mahine ka data hai, sab
  const months = [...new Set([istParts().month, ...[...db.logs, ...db.manual].map(x => String(x.date || "").slice(0, 7))])]
    .filter(x => /^\d{4}-\d{2}$/.test(x)).sort().reverse();
  const staff = [["ID", ...Object.keys(STAFF_COLS)], ...db.staff.map(s => [s.id, ...Object.values(STAFF_COLS).map(f =>
    f === "active" ? (s.active === 0 ? "Inactive" : "Active")
      : f === "pf" || f === "esic" ? (s[f] ? "Yes" : "No")
      : f === "basic" || f === "allowance" ? Number(s[f]) || 0
      : s[f] || "")])];
  const settings = [["ID", "Setting", "Value"], ["pin", "Admin PIN", String(db.settings.adminPin)]];
  const changed = [{ name: "Settings", values: settings }, { name: "Staff", values: staff }, ...months.flatMap(x => monthSheets(db, x))]
    .filter(t => sentSheets.get(t.name) !== JSON.stringify(t.values));
  if (!changed.length) return;
  const res = await fetch(url, { method: "POST", body: JSON.stringify({ key, sheets: changed }) });
  if ((await res.text()).trim() !== "OK") throw new Error("Sheet update nahi hui, script aur key check karo");
  changed.forEach(t => sentSheets.set(t.name, JSON.stringify(t.values)));
}

function runSync() {
  const job = syncChain.then(syncSheet);
  syncChain = job.catch(e => console.error("Sheet sync failed:", e.message));
  return job;
}

// data badalte hi turant sheet update
function scheduleSheetSync() {
  if (!process.env.DRIVE_SYNC_URL) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => runSync().catch(() => {}), 500);
}

app.post("/api/sheet-sync", requireAdmin, async (req, res) => {
  sentSheets.clear(); // button dabane par poora data dobara
  try {
    await runSync();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Google Sheet me kiya badlav app me laao
const STAFF_COLS = { "Name": "name", "Designation": "designation", "Mobile": "mobile", "Status": "active", "Duty Start": "dutyStart", "Weekly Off": "weekOff", "Basic+DA": "basic", "Allowance": "allowance", "UAN": "uan", "IP Number": "ip", "PF": "pf", "ESIC": "esic" };
const STATUS_WORD = { P: "Present", HD: "Half Day", A: "Absent", WO: "Week Off" };

app.post("/api/sheet-edit", (req, res) => {
  const { key, sheet, changes } = req.body || {};
  if (!process.env.DRIVE_SYNC_KEY || key !== process.env.DRIVE_SYNC_KEY) return res.status(403).json({ error: "Denied" });
  const db = readDb();
  const att = String(sheet).match(/^Attendance (\w+)-(\d{4})$/);
  for (const c of Array.isArray(changes) ? changes : []) {
    if (sheet === "Settings") {
      const pin = String(c.value ?? "").trim();
      if (c.id === "pin" && c.column === "Value" && /^\d{4,8}$/.test(pin)) db.settings.adminPin = pin;
      continue;
    }
    const staff = db.staff.find(s => String(s.id) === String(c.id));
    if (!staff) continue;
    const value = String(c.value ?? "").trim();
    if (sheet === "Staff") {
      const field = STAFF_COLS[c.column];
      if (!field || (field === "name" && !value)) continue;
      if (field === "active") {
        if (/^(active|inactive)$/i.test(value)) staff.active = /^active$/i.test(value) ? 1 : 0;
      } else if (field === "pf" || field === "esic") {
        staff[field] = /^(yes|on|true|1)$/i.test(value);
      } else if (field === "basic" || field === "allowance") {
        const n = Number(value.replace(/,/g, ""));
        if (Number.isFinite(n) && n >= 0) staff[field] = n;
      } else staff[field] = value;
    } else if (att) {
      const month = new Date(`${att[1]} 1, ${att[2]} 12:00:00 GMT`).getUTCMonth() + 1;
      const day = parseInt(c.column, 10);
      const status = STATUS_WORD[value.split(/\s/)[0].toUpperCase()];
      if (!month || !day || !status) continue;
      const date = `${att[2]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      db.manual = db.manual.filter(x => !(String(x.staffId) === String(staff.id) && x.date === date));
      db.manual.push({ staffId: staff.id, name: staff.name, date, status, updatedAt: new Date().toISOString() });
    }
  }
  sentSheets.delete(String(sheet)); // galat entry ho to sheet wapas sahi ho jaye
  writeDb(db);
  res.json({ ok: true });
});

app.post("/api/restore", requireAdmin, (req, res) => {
  const incoming = req.body;
  if (!incoming || !Array.isArray(incoming.staff) || !Array.isArray(incoming.logs)) {
    return res.status(400).json({ error: "Invalid backup file" });
  }
  const current = readDb();
  const safeDb = {
    staff: incoming.staff,
    logs: incoming.logs,
    manual: Array.isArray(incoming.manual) ? incoming.manual : [],
    settings: incoming.settings && typeof incoming.settings === "object"
      ? { ...current.settings, ...incoming.settings }
      : current.settings
  };
  writeDb(safeDb);
  res.json({ ok: true, staffCount: safeDb.staff.length, logsCount: safeDb.logs.length });
});

app.get("/api/device-check", checkDevice, (req, res) => res.json({ ok: true }));

app.post("/api/device-pair", (req, res) => {
  const { pairingCode, deviceId, label } = req.body || {};
  const db = readDb();
  if (String(pairingCode || "").trim() !== String(db.settings.pairingCode)) return res.status(401).json({ error: "Invalid pairing code" });
  const cleanId = String(deviceId || "").trim();
  if (!cleanId) return res.status(400).json({ error: "deviceId required" });
  // baaki allowed devices waise hi rehte hain
  if (!isDeviceAllowed(db.settings.allowedDevices, cleanId)) {
    db.settings.allowedDevices.push({ id: cleanId, label: String(label || "Kiosk Device").trim(), pairedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString() });
  }
  db.settings.pairingCode = makePairingCode();
  writeDb(db);
  res.json({ ok: true, deviceId: cleanId });
});

// pairing code har 10 minute me apne aap badalta hai
setInterval(() => {
  if (!dbCache) return;
  const db = readDb();
  db.settings.pairingCode = makePairingCode();
  writeDb(db);
}, 600000);

// punch aur staff photos Drive ke "Punch Photos" folder me
let photoBusy = false;
const photoMark = x => `${x.photo.length}:${x.photo.slice(-24)}`;
async function uploadPhotos() {
  if (photoBusy || !dbCache) return;
  photoBusy = true;
  try {
    const pick = list => list.filter(x => /^data:image/.test(x.photo || "") && x.driveSaved !== photoMark(x));
    const batch = [...pick(dbCache.logs).map(x => ({ kind: "logs", x })), ...pick(dbCache.staff).map(x => ({ kind: "staff", x }))].slice(0, 10);
    if (!batch.length) return;
    const clean = t => String(t).replace(/[\\/:*?"<>|]+/g, "-");
    const photos = batch.map(({ kind, x }) => ({
      name: clean(kind === "logs" ? `${x.date}_${x.time}_${x.name}_${x.type}_${String(x.id).slice(-6)}` : `Staff_${x.name}_${x.id}_${istParts().dateStr}_${Date.now()}`) + ".jpg",
      data: x.photo.split(",")[1]
    }));
    if (await driveCall({ action: "photo", photos }) !== "OK") throw new Error("script ka New version deploy karo");
    for (const { kind, x } of batch) {
      const now = dbCache[kind].find(y => String(y.id) === String(x.id));
      if (now && now.photo === x.photo) now.driveSaved = photoMark(x);
    }
    flushStore();
  } catch (e) {
    console.error("Photo save failed:", e.message);
  } finally {
    photoBusy = false;
  }
}
setInterval(uploadPhotos, 15000);

app.get("/api/device-lock", requireAdmin, (req, res) => {
  const db = readDb();
  res.json({ deviceLock: db.settings.deviceLock, allowedDevices: db.settings.allowedDevices, pairingCode: db.settings.pairingCode });
});

app.post("/api/device-lock", requireAdmin, (req, res) => {
  const db = readDb();
  const { deviceLock, addDeviceId, addLabel, removeDeviceId, rotateCode } = req.body || {};
  if (typeof deviceLock === "boolean") db.settings.deviceLock = deviceLock;
  if (addDeviceId && !isDeviceAllowed(db.settings.allowedDevices, String(addDeviceId))) {
    db.settings.allowedDevices.push({ id: String(addDeviceId), label: String(addLabel || "Admin Device").trim(), pairedAt: new Date().toISOString() });
  }
  if (removeDeviceId) {
    db.settings.allowedDevices = db.settings.allowedDevices.filter(d => (typeof d === "string" ? d : d.id) !== String(removeDeviceId));
  }
  if (rotateCode) db.settings.pairingCode = makePairingCode();
  writeDb(db);
  res.json({ ok: true, deviceLock: db.settings.deviceLock, allowedDevices: db.settings.allowedDevices, pairingCode: db.settings.pairingCode });
});

app.get("/api/staff", requireAdmin, (req, res) => res.json(readDb().staff));

app.post("/api/staff", requireAdmin, (req, res) => {
  const db = readDb();
  const { name, designation, mobile, photo, descriptor, weekOff, dutyStart } = req.body || {};
  if (!name || !Array.isArray(descriptor)) return res.status(400).json({ error: "Name and descriptor required" });
  const now = new Date().toISOString();
  const record = {
    id: `STF-${Date.now()}`,
    name: String(name).trim(),
    designation: String(designation || "").trim(),
    mobile: String(mobile || "").trim(),
    weekOff: String(weekOff || ""),
    dutyStart: String(dutyStart || ""),
    photo: photo || "",
    descriptor,
    ...payFields(req.body),
    active: 1,
    createdAt: now,
    updatedAt: now
  };
  db.staff.push(record);
  writeDb(db);
  res.json({ ok: true, staff: record });
});

function payFields(body = {}) {
  const out = {};
  for (const k of ["basic", "allowance"]) if (body[k] !== undefined) out[k] = Math.max(0, Number(body[k]) || 0);
  for (const k of ["uan", "ip"]) if (body[k] !== undefined) out[k] = String(body[k]).trim();
  for (const k of ["pf", "esic"]) if (body[k] !== undefined) out[k] = Boolean(body[k]);
  return out;
}

app.put("/api/staff/:id", requireAdmin, (req, res) => {
  const db = readDb();
  const idx = db.staff.findIndex(s => String(s.id) === String(req.params.id));
  if (idx === -1) return res.status(404).json({ error: "Not found" });
  const prev = db.staff[idx];
  db.staff[idx] = {
    ...prev,
    name: req.body?.name !== undefined ? String(req.body.name).trim() : prev.name,
    designation: req.body?.designation !== undefined ? String(req.body.designation).trim() : (prev.designation || ""),
    mobile: req.body?.mobile !== undefined ? String(req.body.mobile).trim() : prev.mobile,
    weekOff: req.body?.weekOff !== undefined ? String(req.body.weekOff) : (prev.weekOff || ""),
    dutyStart: req.body?.dutyStart !== undefined ? String(req.body.dutyStart) : (prev.dutyStart || ""),
    salary: req.body?.salary !== undefined ? Math.max(0, Number(req.body.salary) || 0) : (prev.salary || 0),
    ...payFields(req.body),
    photo: req.body?.photo ? req.body.photo : prev.photo,
    active: req.body?.active !== undefined ? (req.body.active ? 1 : 0) : prev.active,
    updatedAt: new Date().toISOString()
  };
  writeDb(db);
  res.json({ ok: true, staff: db.staff[idx] });
});

app.delete("/api/staff/:id", requireAdmin, (req, res) => {
  const db = readDb();
  db.staff = db.staff.filter(s => String(s.id) !== String(req.params.id));
  writeDb(db);
  res.json({ ok: true });
});

app.get("/api/staff-descriptors", checkDevice, (req, res) => {
  const db = readDb();
  res.json(
    db.staff
      .filter(s => s.active !== 0 && Array.isArray(s.descriptor))
      .map(s => ({ id: s.id, name: s.name, designation: s.designation || "", photo: s.photo || "", descriptor: s.descriptor }))
  );
});

app.get("/api/working-staff", checkDevice, (req, res) => {
  const db = readDb();
  const today = istParts().dateStr;
  const byStaff = new Map();
  for (const l of db.logs) {
    const prev = byStaff.get(l.staffId);
    if (!prev || l.ts > prev.ts) byStaff.set(l.staffId, l);
  }
  const working = [];
  for (const [staffId, lastLog] of byStaff.entries()) {
    if (lastLog.type === "IN" && sameShift(lastLog)) {
      const s = db.staff.find(x => String(x.id) === String(staffId));
      working.push({ staffId, name: s?.name || lastLog.name, designation: s?.designation || "", photo: lastLog.photo || s?.photo || "", in_time: lastLog.time });
    }
  }
  res.json(working);
});

app.post("/api/punch", checkDevice, (req, res) => {
  const db = readDb();
  const { staffId, name, photo } = req.body || {};
  if (!staffId) return res.status(400).json({ error: "staffId required" });

  const now = new Date();
  const ist = istParts(now);
  const lastForToday = db.logs.find(l => String(l.staffId) === String(staffId));

  if (lastForToday && now.getTime() - new Date(lastForToday.ts).getTime() < 30000) {
    return res.json({ ok: true, skipped: true, type: lastForToday.type, time: lastForToday.time, status: "Already punched" });
  }

  if (db.staff.some(s => String(s.id) === String(req.body?.staffId) && s.active === 0)) {
    return res.status(403).json({ error: "Staff inactive hai" });
  }
  const isOut = lastForToday?.type === "IN" && sameShift(lastForToday);
  const type = isOut ? "OUT" : "IN";
  const shiftDate = isOut ? lastForToday.date : ist.dateStr;
  const entry = {
    id: `LOG-${Date.now()}`,
    staffId: String(staffId),
    name: String(name || ""),
    type,
    source: "face",
    photo: photo || "",
    time: ist.timeStr,
    date: shiftDate,
    ts: now.toISOString()
  };
  db.logs.unshift(entry);
  writeDb(db);
  res.json({ ok: true, type, time: ist.timeStr, status: "Marked Attendance", shiftDate: shiftDate !== ist.dateStr ? shiftDate : "", log: entry });
});

app.post("/api/manual-punch", requireAdmin, (req, res) => {
  const db = readDb();
  const { staffId, date, status } = req.body || {};
  const staff = db.staff.find(s => String(s.id) === String(staffId));
  if (!staff) return res.status(404).json({ error: "Staff not found" });

  const targetDate = String(date || istParts().dateStr).slice(0, 10);
  const allowed = ["Present", "Half Day", "Absent", "Week Off"];
  const finalStatus = allowed.includes(status) ? status : "Present";

  const idx = db.manual.findIndex(x => String(x.staffId) === String(staff.id) && x.date === targetDate);
  const rec = { staffId: staff.id, name: staff.name, date: targetDate, status: finalStatus, updatedAt: new Date().toISOString() };
  if (idx >= 0) db.manual[idx] = rec;
  else db.manual.push(rec);

  writeDb(db);
  res.json({ ok: true, record: rec });
});

app.get("/api/logs", requireAdmin, (req, res) => {
  const db = readDb();
  res.json(buildLogsPayload(db, String(req.query.month || ""), String(req.query.date || "")));
});

app.post("/api/logs/edit", requireAdmin, (req, res) => {
  const { staffId, date, inTime, outTime } = req.body || {};
  const ok = t => /^([01]\d|2[0-3]):[0-5]\d$/.test(t || "");
  const db = readDb();
  const staff = db.staff.find(s => String(s.id) === String(staffId));
  if (!staff || !/^\d{4}-\d{2}-\d{2}$/.test(date || "") || !ok(inTime) || (outTime && !ok(outTime))) {
    return res.status(400).json({ error: "Time HH:MM me likho, jaise 09:30" });
  }
  const mine = db.logs.filter(l => String(l.staffId) === String(staffId) && l.date === date)
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const set = (type, time, nextDay) => {
    let log = type === "IN" ? mine.find(l => l.type === "IN") : mine.filter(l => l.type === "OUT").pop();
    if (!log) {
      log = { id: `LOG-${Date.now()}-${type}`, staffId: staff.id, name: staff.name, type, date, photo: "" };
      db.logs.unshift(log);
    }
    log.time = time;
    log.ts = new Date(new Date(`${date}T${time}:00+05:30`).getTime() + (nextDay ? 86400000 : 0)).toISOString();
  };
  set("IN", inTime, false);
  if (outTime) set("OUT", outTime, outTime < inTime); // OUT chhota ho to agle din ka
  db.logs.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  writeDb(db);
  res.json({ ok: true });
});

app.post("/api/logs/delete", requireAdmin, async (req, res) => {
  await writeQueue.catch(() => {});
  const db = readDb();
  const { staffId, date, id } = req.body || {};
  const beforeLogs = db.logs.length;
  const beforeManual = db.manual.length;

  if (staffId && date) {
    db.logs = db.logs.filter(l => !(String(l.staffId) === String(staffId) && String(l.date) === String(date)));
    db.manual = db.manual.filter(m => !(String(m.staffId) === String(staffId) && String(m.date) === String(date)));
  } else if (id) {
    const rawId = String(id);
    if (rawId.startsWith("MAN__")) {
      const [, mStaffId, mDate] = rawId.split("__");
      db.manual = db.manual.filter(m => !(String(m.staffId) === String(mStaffId) && m.date === mDate));
    } else {
      db.logs = db.logs.filter(l => String(l.id) !== rawId);
    }
  } else {
    return res.status(400).json({ error: "staffId + date or id required" });
  }

  await writeDb(db);
  res.json({ ok: true, deletedLogs: beforeLogs - db.logs.length, deletedManual: beforeManual - db.manual.length });
});

app.get("/api/holidays", requireAdmin, (req, res) => res.json(readDb().settings.holidays));
app.post("/api/holidays", requireAdmin, (req, res) => {
  const db = readDb();
  db.settings.holidays = String(req.body?.dates || "").split(/[,\s]+/).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d));
  writeDb(db);
  res.json(db.settings.holidays);
});

app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public", "admin.html")));

initStore()
  .then(() => app.listen(PORT, () => {
    const db = readDb();
    if (repairNightShift(db)) writeDb(db);
    console.log(`Server running on port ${PORT}`);
    scheduleSheetSync();
    setInterval(scheduleSheetSync, 60000); // fail hua ho to 1 minute me dobara
  }))
  .catch(err => {
    console.error("Data load failed:", err);
    process.exit(1);
  });