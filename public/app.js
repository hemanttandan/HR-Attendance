const MODEL_URL = "https://justadudewhohacks.github.io/face-api.js/models";
let pin = "";
let modelsReady = false;
let camStream = null;
let lastReportData = null;

function dist(a, b) {
  return Math.hypot(...a.map((v, i) => v - b[i]));
}

async function initModels() {
  if (modelsReady) return;
  await Promise.all([
    faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
    faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
    faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL)
  ]);
  modelsReady = true;
}

async function startCam() {
  const video = document.getElementById("cam");
  if (!video || camStream) return;
  camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: false });
  video.srcObject = camStream;
  await video.play();
}

function stopCam() {
  const video = document.getElementById("cam");
  if (camStream) {
    camStream.getTracks().forEach(t => t.stop());
    camStream = null;
  }
  if (video) video.srcObject = null;
}

function capturePhoto() {
  const video = document.getElementById("cam");
  if (!video || !video.videoWidth) return "";
  const c = document.createElement("canvas");
  c.width = 160;
  c.height = 120;
  const ctx = c.getContext("2d");
  ctx.translate(c.width, 0);
  ctx.scale(-1, 1);
  ctx.drawImage(video, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.55);
}

async function getDescriptor() {
  const video = document.getElementById("cam");
  const det = await faceapi.detectSingleFace(video, new faceapi.TinyFaceDetectorOptions())
    .withFaceLandmarks()
    .withFaceDescriptor();
  return det ? Array.from(det.descriptor) : null;
}

function istNowInputValues() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false
  }).formatToParts(new Date());
  const get = t => parts.find(p => p.type === t).value;
  const month = `${get("year")}-${get("month")}`;
  const dt = `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
  return { month, dt };
}

// ---------------- ADMIN ----------------
window.unlock = async function () {
  pin = document.getElementById("pin").value.trim();
  const res = await fetch("/api/admin/verify", {
  method: "POST",
  headers: { "x-admin-pin": pin }
});
  if (!res.ok) return alert("Wrong PIN");

  document.getElementById("lockBox").style.display = "none";
  document.getElementById("appShell").style.display = "flex";
  document.getElementById("logoutBtn").style.display = "inline-block";

  const { month, dt } = istNowInputValues();
  document.getElementById("monthPicker").value = month;
  document.getElementById("manualTime").value = dt;

  await initModels();
  await startCam();
  await loadStaff();
  await loadLogs();
};

window.logout = function () {
  pin = "";
  stopCam();
  location.href = "/";
};

window.showTab = async function (tab) {
  for (const t of ["add", "dir", "logs"]) {
    document.getElementById(`tab-${t}`).style.display = t === tab ? "block" : "none";
    document.getElementById(`nav-${t}`).classList.toggle("active", t === tab);
  }
  if (tab === "add") await startCam();
  else stopCam();
  if (tab === "dir") await loadStaff();
  if (tab === "logs") {
    await loadStaff();
    await loadLogs();
  }
};

window.toggleCam = async function () {
  if (camStream) stopCam();
  else await startCam();
};

window.enroll = async function () {
  const name = document.getElementById("name").value.trim();
  const mobile = document.getElementById("mobile").value.trim();
  if (!camStream) await startCam();
  const descriptor = await getDescriptor();
  if (!name || !descriptor) return alert("Name aur face dono chahiye");
  const photo = capturePhoto();

  const res = await fetch("/api/staff", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-admin-pin": pin },
    body: JSON.stringify({ name, mobile, photo, descriptor })
  });
  if (!res.ok) return alert("Error saving staff");
  document.getElementById("name").value = "";
  document.getElementById("mobile").value = "";
  document.getElementById("enrollStatus").textContent = `Saved: ${name}`;
  await loadStaff();
};

async function loadStaff() {
  const res = await fetch("/api/staff", { headers: { "x-admin-pin": pin } });
  const list = await res.json();

  const sel = document.getElementById("manualStaff");
  if (sel) {
    sel.innerHTML = list.map(s => `<option value="${s.id}">${s.name}</option>`).join("");
  }

  const tbody = document.getElementById("staffBody");
  if (!tbody) return;
  tbody.innerHTML = list.map(s => `
    <tr>
      <td>${s.photo ? `<img class="thumb" src="${s.photo}">` : "-"}</td>
      <td>${s.name}</td>
      <td>${s.mobile || "-"}</td>
      <td>
        <button class="secondary" onclick="toggleActive(${s.id}, ${s.active ? 0 : 1})">
          ${s.active ? "Active" : "Inactive"}
        </button>
      </td>
      <td>
        <button onclick="editStaff(${s.id}, '${encodeURIComponent(s.name)}', '${encodeURIComponent(s.mobile || "")}')">Edit</button>
        <button class="danger" onclick="deleteStaff(${s.id})">Delete</button>
      </td>
    </tr>
  `).join("");
}

window.toggleActive = async function (id, active) {
  await fetch(`/api/staff/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "x-admin-pin": pin },
    body: JSON.stringify({ active })
  });
  await loadStaff();
};

window.editStaff = async function (id, encName, encMobile) {
  const name = prompt("Name:", decodeURIComponent(encName));
  if (name === null) return;
  const mobile = prompt("Mobile No.:", decodeURIComponent(encMobile));
  if (mobile === null) return;
  await fetch(`/api/staff/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "x-admin-pin": pin },
    body: JSON.stringify({ name, mobile })
  });
  await loadStaff();
};

window.deleteStaff = async function (id) {
  if (!confirm("Delete staff?")) return;
  await fetch(`/api/staff/${id}`, {
    method: "DELETE",
    headers: { "x-admin-pin": pin }
  });
  await loadStaff();
};

window.manualPunch = async function () {
  const staffId = document.getElementById("manualStaff").value;
  const type = document.getElementById("manualType").value;
  const datetimeLocal = document.getElementById("manualTime").value;
  const res = await fetch("/api/manual-punch", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-admin-pin": pin },
    body: JSON.stringify({ staffId, type, datetimeLocal })
  });
  if (!res.ok) return alert("Manual punch failed");
  await loadLogs();
};

async function loadLogs() {
  const month = document.getElementById("monthPicker").value;
  const res = await fetch(`/api/logs?month=${encodeURIComponent(month)}`, { headers: { "x-admin-pin": pin } });
  const data = await res.json();
  lastReportData = data;

  const tbody = document.getElementById("logsBody");
  tbody.innerHTML = data.rows.map(r => `
    <tr>
      <td>${r.in_photo ? `<img class="thumb" src="${r.in_photo}">` : "-"}</td>
      <td>${r.out_photo ? `<img class="thumb" src="${r.out_photo}">` : "-"}</td>
      <td>${r.name} <span style="color:#64748b;font-size:11px">(${r.date})</span></td>
      <td>${r.in_time || "-"}</td>
      <td>${r.out_time || "-"}</td>
      <td><strong>${r.status}</strong></td>
    </tr>
  `).join("");
}

function buildReportHtml(data) {
  const dayHeaders = data.days.map(d => `<th>${d}</th>`).join("");
  const bodyRows = data.matrix.map(m => {
    const dayCells = data.days.map(d => {
      const c = m.cells[d];
      return `<td style="text-align:center;line-height:1.25"><div>${c.in_time}</div><div style="border-top:1px dashed #cbd5e1">${c.out_time}</div></td>`;
    }).join("");
    return `
      <tr>
        <td>${m.name}</td>
        ${dayCells}
        <td>${m.present}</td>
        <td>${m.halfDay}</td>
        <td>${m.absent}</td>
        <td>${m.totalDays}</td>
      </tr>`;
  }).join("");

  return `
    <html><head><meta charset="utf-8"><style>
      table{border-collapse:collapse;font-family:Arial,sans-serif;font-size:11px}
      th,td{border:1px solid #333;padding:4px;white-space:nowrap}
      th{background:#eef2ff}
    </style></head><body>
      <h3>HR Attendance — ${data.month}</h3>
      <table>
        <thead>
          <tr><th>Name</th>${dayHeaders}<th>Present</th><th>Half Day</th><th>Absent</th><th>Total Day</th></tr>
        </thead>
        <tbody>${bodyRows}</tbody>
      </table>
    </body></html>`;
}

window.exportExcel = function () {
  if (!lastReportData) return;
  const html = buildReportHtml(lastReportData);
  const blob = new Blob([html], { type: "application/vnd.ms-excel;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `attendance-${lastReportData.month}.xls`;
  a.click();
};

window.exportPdf = function () {
  if (!lastReportData) return;
  const w = window.open("", "_blank");
  w.document.write(buildReportHtml(lastReportData));
  w.document.close();
  w.focus();
  w.print();
};

// ---------------- PUNCH SCREEN ----------------
async function loadWorkingStaff() {
  const el = document.getElementById("workingList");
  if (!el) return;
  const res = await fetch("/api/working-staff");
  const list = await res.json();
  if (!list.length) {
    el.innerHTML = `<div class="meta">Abhi koi working nahi hai</div>`;
    return;
  }
  el.innerHTML = list.map(w => `
    <div class="work-item">
      <img class="avatar" src="${w.photo || ""}">
      <div>
        <div><strong>${w.name}</strong></div>
        <div class="meta">IN: ${w.in_time}</div>
      </div>
      <span class="badge">Working</span>
    </div>
  `).join("");
}

(async function () {
  if (document.getElementById("pin")) return;

  const status = document.getElementById("status");
  await initModels();
  await startCam();
  await loadWorkingStaff();
  setInterval(loadWorkingStaff, 10000);

  const staffRes = await fetch("/api/staff-descriptors");
  const staff = await staffRes.json();
  status.textContent = "Ready — camera ke samne aao";

  setInterval(async () => {
    const desc = await getDescriptor();
    if (!desc || !staff.length) return;
    let best = null;
    for (const s of staff) {
      const d = dist(desc, s.descriptor);
      if (!best || d < best.d) best = { s, d };
    }
    if (best && best.d < 0.55) {
      const photo = capturePhoto();
      const r = await fetch("/api/punch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ staffId: best.s.id, name: best.s.name, photo })
      });
      const out = await r.json();
      status.textContent = `${best.s.name}: ${out.type} (${out.status})`;
      await loadWorkingStaff();
    }
  }, 2000);
})();