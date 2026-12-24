const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PIN = process.env.ADMIN_PIN || "1234";
const GAS_URL = process.env.GAS_URL;
const GAS_SECRET = process.env.GAS_SECRET;
const TZ = "Asia/Kolkata";

app.use(express.json({ limit: "8mb" }));
app.use(express.static(path.join(__dirname, "public")));

function checkAdmin(req, res, next) {
  if (req.headers["x-admin-pin"] !== ADMIN_PIN) {
    return res.status(401).json({ error: "Invalid PIN" });
  }
  next();
}

async function callGas(action, payload = {}) {
  if (!GAS_URL || !GAS_SECRET) throw new Error("GAS_URL or GAS_SECRET missing");
  const res = await fetch(GAS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ secret: GAS_SECRET, action, ...payload })
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { throw new Error("Invalid GAS response"); }
  if (json.error) throw new Error(json.error);
  return json;
}

function istDateKey(iso) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date(iso));
  const y = parts.find(p => p.type === "year").value;
  const m = parts.find(p => p.type === "month").value;
  const d = parts.find(p => p.type === "day").value;
  return `${y}-${m}-${d}`;
}

function istTimeHM(iso) {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: true
  }).format(new Date(iso));
}

app.get("/api/staff-descriptors", async (req, res) => {
  try {
    res.json(await callGas("get_descriptors"));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/working-staff", async (req, res) => {
  try {
    const list = await callGas("working_staff");
    res.json(list.map(w => ({ ...w, in_time: istTimeHM(w.in_time_iso) })));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/punch", async (req, res) => {
  try {
    const { staffId, name, photo } = req.body;
    if (!staffId || !name) return res.status(400).json({ error: "Missing staff" });
    res.json(await callGas("punch", { staffId, name, photo: photo || "" }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/admin/verify", checkAdmin, (req, res) => res.json({ ok: true }));

app.get("/api/staff", checkAdmin, async (req, res) => {
  try {
    res.json(await callGas("list_staff"));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/staff", checkAdmin, async (req, res) => {
  try {
    const { name, mobile, photo, descriptor } = req.body;
    if (!name || !Array.isArray(descriptor)) return res.status(400).json({ error: "Bad data" });
    res.json(await callGas("add_staff", { name, mobile, photo, descriptor }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put("/api/staff/:id", checkAdmin, async (req, res) => {
  try {
    res.json(await callGas("update_staff", { id: Number(req.params.id), ...req.body }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete("/api/staff/:id", checkAdmin, async (req, res) => {
  try {
    res.json(await callGas("delete_staff", { id: Number(req.params.id) }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/manual-punch", checkAdmin, async (req, res) => {
  try {
    res.json(await callGas("manual_punch", req.body));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/logs", checkAdmin, async (req, res) => {
  try {
    const month = req.query.month || istDateKey(new Date().toISOString()).slice(0, 7);
    const { staff, logs } = await callGas("raw_data");

    const staffList = staff.slice().sort((a, b) => a.name.localeCompare(b.name));
    const rawLogs = logs.slice().sort((a, b) => a.time.localeCompare(b.time) || a.id - b.id);

    const byStaffDate = new Map();
    for (const l of rawLogs) {
      const dKey = istDateKey(l.time);
      if (!dKey.startsWith(month)) continue;
      const key = `${l.staff_id}__${dKey}`;
      if (!byStaffDate.has(key)) {
        byStaffDate.set(key, {
          staff_id: l.staff_id, name: l.name, date: dKey,
          in_time: null, out_time: null, in_iso: null, out_iso: null,
          in_photo: "", out_photo: "", manual: 0
        });
      }
      const row = byStaffDate.get(key);
      if (l.type === "IN" && !row.in_iso) {
        row.in_iso = l.time; row.in_time = istTimeHM(l.time); row.in_photo = l.photo || "";
      } else if (l.type === "OUT") {
        row.out_iso = l.time; row.out_time = istTimeHM(l.time); row.out_photo = l.photo || "";
      }
      if (l.manual) row.manual = 1;
    }

    const rows = Array.from(byStaffDate.values()).map(r => {
      let hours = 0, status = "Absent";
      if (r.in_iso && r.out_iso) {
        hours = Math.max(0, (new Date(r.out_iso) - new Date(r.in_iso)) / 3600000);
        if (hours >= 8) status = "Present";
        else if (hours >= 4) status = "Half Day";
      } else if (r.in_iso) {
        status = "Half Day";
      }
      return { ...r, hours: Number(hours.toFixed(2)), status };
    });

    const [y, m] = month.split("-").map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    const days = Array.from({ length: daysInMonth }, (_, i) => String(i + 1).padStart(2, "0"));

    const matrix = staffList.map(s => {
      let present = 0, halfDay = 0, absent = 0;
      const cells = {};
      for (const d of days) {
        const rec = byStaffDate.get(`${s.id}__${month}-${d}`);
        if (!rec || !rec.in_iso) {
          cells[d] = { in_time: "-", out_time: "-", status: "A" };
          absent++;
        } else {
          const hrs = rec.out_iso ? (new Date(rec.out_iso) - new Date(rec.in_iso)) / 3600000 : 0;
          let st = "A";
          if (rec.out_iso && hrs >= 8) { st = "P"; present++; }
          else if (hrs >= 4 || !rec.out_iso) { st = "HD"; halfDay++; }
          else { absent++; }
          cells[d] = { in_time: rec.in_time || "-", out_time: rec.out_time || "-", status: st };
        }
      }
      return {
        id: s.id, name: s.name, mobile: s.mobile || "",
        cells, present, halfDay, absent, totalDays: daysInMonth
      };
    });

    res.json({ month, days, rows: rows.reverse(), matrix });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/admin", (req, res) => res.sendFile(path.join(__dirname, "public/admin.html")));
app.listen(PORT, () => console.log(`Running on ${PORT}`));