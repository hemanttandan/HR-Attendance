const express = require("express");
const fs = require("fs");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || "1234";
const DB_PATH = process.env.DB_PATH || path.join(__dirname, "data", "attendance_db.json");

app.use(express.json({ limit: "15mb" }));
app.use(express.static(path.join(__dirname, "public")));

function ensureDb() {
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  if (!fs.existsSync(DB_PATH)) {
    const initial = { staff: [], logs: [] };
    fs.writeFileSync(DB_PATH, JSON.stringify(initial, null, 2), "utf8");
  }
}

function readDb() {
  ensureDb();
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_PATH, "utf8") || "{}");
    return {
      staff: Array.isArray(parsed.staff) ? parsed.staff : [],
      logs: Array.isArray(parsed.logs) ? parsed.logs : []
    };
  } catch (_) {
    return { staff: [], logs: [] };
  }
}

function writeDb(db) {
  ensureDb();
  const tmp = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2), "utf8");
  fs.renameSync(tmp, DB_PATH);
}

function requireAdmin(req, res, next) {
  const pin = String(req.headers["x-admin-pin"] || "");
  if (pin !== String(ADMIN_PIN)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function istParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(date);
  const get = t => parts.find(p => p.type === t)?.value || "00";
  const dateStr = `${get("year")}-${get("month")}-${get("day")}`;
  const timeStr = `${get("hour")}:${get("minute")}`;
  return {
    month: `${get("year")}-${get("month")}`,
    day: Number(get("day")),
    dateStr,
    timeStr
  };
}

function buildLogsPayload(db, month) {
  const targetMonth = month || istParts().month;
  const [y, m] = targetMonth.split("-").map(Number);
  const daysInMonth = y && m ? new Date(y, m, 0).getDate() : 31;
  const days = Array.from({ length: daysInMonth }, (_, i) => String(i + 1).padStart(2, "0"));

  const monthLogs = db.logs.filter(l => String(l.date || "").startsWith(targetMonth));
  const grouped = new Map();

  for (const l of monthLogs) {
    const key = `${l.staffId}__${l.date}`;
    if (!grouped.has(key)) {
      grouped.set(key, {
        staffId: l.staffId,
        name: l.name,
        date: l.date,
        in_time: "",
        out_time: "",
        in_photo: "",
        out_photo: "",
        status: "Present"
      });
    }
    const row = grouped.get(key);
    if (l.type === "OUT") {
      if (!row.out_time || l.time > row.out_time) {
        row.out_time = l.time;
        row.out_photo = l.photo || row.out_photo;
      }
    } else if (!row.in_time || l.time < row.in_time) {
      row.in_time = l.time;
      row.in_photo = l.photo || row.in_photo;
    }
  }

  const rows = Array.from(grouped.values()).sort((a, b) =>
    `${b.date} ${b.in_time}`.localeCompare(`${a.date} ${a.in_time}`)
  );

  const matrix = db.staff.map(s => {
    const cells = {};
    let present = 0;
    let halfDay = 0;
    let absent = 0;

    for (const d of days) {
      const fullDate = `${targetMonth}-${d}`;
      const r = grouped.get(`${s.id}__${fullDate}`);
      if (!r || !r.in_time) {
        cells[d] = { in_time: "-", out_time: "-" };
        absent += 1;
      } else {
        cells[d] = { in_time: r.in_time, out_time: r.out_time || "-" };
        present += 1;
      }
    }

    return {
      staffId: s.id,
      name: s.name,
      cells,
      present,
      halfDay,
      absent,
      totalDays: present + halfDay * 0.5
    };
  });

  return { month: targetMonth, days, rows, matrix };
}

app.post("/api/admin/verify", requireAdmin, (req, res) => {
  res.json({ ok: true });
});

app.get("/api/staff", requireAdmin, (req, res) => {
  const db = readDb();
  res.json(db.staff);
});

app.post("/api/staff", requireAdmin, (req, res) => {
  const db = readDb();
  const { name, mobile, photo, descriptor } = req.body || {};
  if (!name || !Array.isArray(descriptor)) {
    return res.status(400).json({ error: "Name and descriptor required" });
  }
  const now = new Date().toISOString();
  const record = {
    id: `STF-${Date.now()}`,
    name: String(name).trim(),
    mobile: String(mobile || "").trim(),
    photo: photo || "",
    descriptor,
    active: 1,
    createdAt: now,
    updatedAt: now
  };
  db.staff.push(record);
  writeDb(db);
  res.json({ ok: true, staff: record });
});

app.put("/api/staff/:id", requireAdmin, (req, res) => {
  const db = readDb();
  const idx = db.staff.findIndex(s => String(s.id) === String(req.params.id));
  if (idx === -1) return res.status(404).json({ error: "Not found" });

  const prev = db.staff[idx];
  db.staff[idx] = {
    ...prev,
    name: req.body?.name !== undefined ? String(req.body.name).trim() : prev.name,
    mobile: req.body?.mobile !== undefined ? String(req.body.mobile).trim() : prev.mobile,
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

app.get("/api/staff-descriptors", (req, res) => {
  const db = readDb();
  const list = db.staff
    .filter(s => s.active !== 0 && Array.isArray(s.descriptor))
    .map(s => ({ id: s.id, name: s.name, descriptor: s.descriptor }));
  res.json(list);
});

app.get("/api/working-staff", (req, res) => {
  const db = readDb();
  const today = istParts().dateStr;
  const byStaff = new Map();

  for (const l of db.logs) {
    if (l.date !== today) continue;
    const prev = byStaff.get(l.staffId);
    if (!prev || l.ts > prev.ts) byStaff.set(l.staffId, l);
  }

  const working = [];
  for (const [staffId, lastLog] of byStaff.entries()) {
    if (lastLog.type === "IN") {
      const s = db.staff.find(x => String(x.id) === String(staffId));
      working.push({
        staffId,
        name: s?.name || lastLog.name,
        photo: s?.photo || lastLog.photo || "",
        in_time: lastLog.time
      });
    }
  }
  res.json(working);
});

app.post("/api/punch", (req, res) => {
  const db = readDb();
  const { staffId, name, photo } = req.body || {};
  if (!staffId) return res.status(400).json({ error: "staffId required" });

  const now = new Date();
  const ist = istParts(now);
  const lastForToday = db.logs.find(l => String(l.staffId) === String(staffId) && l.date === ist.dateStr);
  const type = lastForToday && lastForToday.type === "IN" ? "OUT" : "IN";

  const entry = {
    id: `LOG-${Date.now()}`,
    staffId: String(staffId),
    name: String(name || ""),
    type,
    source: "face",
    photo: photo || "",
    time: ist.timeStr,
    date: ist.dateStr,
    ts: now.toISOString()
  };
  db.logs.unshift(entry);
  writeDb(db);
  res.json({ ok: true, type, status: "Recorded", log: entry });
});

app.post("/api/manual-punch", requireAdmin, (req, res) => {
  const db = readDb();
  const { staffId, type, datetimeLocal } = req.body || {};
  const staff = db.staff.find(s => String(s.id) === String(staffId));
  if (!staff) return res.status(404).json({ error: "Staff not found" });

  const [dateStr, rawTime] = String(datetimeLocal || "").split("T");
  const timeStr = (rawTime || "09:00").slice(0, 5);
  const entry = {
    id: `LOG-${Date.now()}`,
    staffId: staff.id,
    name: staff.name,
    type: type === "OUT" ? "OUT" : "IN",
    source: "manual",
    photo: "",
    time: timeStr,
    date: dateStr || istParts().dateStr,
    ts: new Date().toISOString()
  };
  db.logs.unshift(entry);
  writeDb(db);
  res.json({ ok: true, log: entry });
});

app.get("/api/logs", requireAdmin, (req, res) => {
  const db = readDb();
  res.json(buildLogsPayload(db, String(req.query.month || "")));
});

app.get("/admin", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

app.listen(PORT, () => {
  ensureDb();
  console.log(`Server running on port ${PORT}, DB: ${DB_PATH}`);
});