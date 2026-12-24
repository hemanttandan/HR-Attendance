const express = require("express");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || "1234";

const db = new DatabaseSync(process.env.DB_PATH || "attendance.db");
db.exec(`
  CREATE TABLE IF NOT EXISTS staff (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    descriptor TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    staff_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    time TEXT NOT NULL
  );
`);

app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

function checkAdmin(req, res, next) {
  if (req.headers["x-admin-pin"] !== ADMIN_PIN) {
    return res.status(401).json({ error: "Invalid PIN" });
  }
  next();
}

app.get("/api/staff-descriptors", (req, res) => {
  const rows = db.prepare("SELECT id, name, descriptor FROM staff").all();
  res.json(rows.map((r) => ({ id: r.id, name: r.name, descriptor: JSON.parse(r.descriptor) })));
});

app.post("/api/staff", checkAdmin, (req, res) => {
  const { name, descriptor } = req.body;
  if (!name || !Array.isArray(descriptor)) return res.status(400).json({ error: "Bad data" });
  const info = db.prepare("INSERT INTO staff (name, descriptor) VALUES (?, ?)").run(name.trim(), JSON.stringify(descriptor));
  res.json({ id: Number(info.lastInsertRowid), name: name.trim() });
});

app.post("/api/punch", (req, res) => {
  const { staffId, name } = req.body;
  if (!staffId || !name) return res.status(400).json({ error: "Missing staff" });

  const now = new Date();
  const last = db.prepare("SELECT type, time FROM logs WHERE staff_id=? ORDER BY id DESC LIMIT 1").get(staffId);
  if (last && (now - new Date(last.time)) / 1000 < 120) {
    return res.json({ status: "cooldown", type: last.type, time: last.time });
  }

  const type = last && last.type === "IN" ? "OUT" : "IN";
  const time = now.toISOString();
  db.prepare("INSERT INTO logs (staff_id, name, type, time) VALUES (?, ?, ?, ?)").run(staffId, name, type, time);
  res.json({ status: "marked", type, time });
});

app.get("/api/logs", checkAdmin, (req, res) => {
  const rows = db.prepare("SELECT id, name, type, time FROM logs ORDER BY id DESC LIMIT 500").all();
  res.json(rows);
});

app.get("/api/export.csv", checkAdmin, (req, res) => {
  const rows = db.prepare("SELECT name, type, time FROM logs ORDER BY id ASC").all();
  const csv = ["Name,Type,Time", ...rows.map((r) => `"${r.name}",${r.type},"${r.time}"`)].join("\n");
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", 'attachment; filename="attendance.csv"');
  res.send(csv);
});

app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public/admin.html")));
app.listen(PORT, () => console.log(`Running on ${PORT}`));
