const MODEL_URL = "https://justadudewhohacks.github.io/face-api.js/models";
let pin = "";
let modelsReady = false;
let camStream = null;
let lastReportData = null;
let overlayTimer = null;

function getDeviceId() {
  let id = localStorage.getItem("hr_device_id");
  if (!id) {
    id = "DEV-" + Math.random().toString(36).slice(2, 10).toUpperCase();
    localStorage.setItem("hr_device_id", id);
  }
  return id;
}

function dist(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return Infinity;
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
  c.width = 160; c.height = 120;
  const ctx = c.getContext("2d");
  ctx.translate(c.width, 0); ctx.scale(-1, 1);
  ctx.drawImage(video, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.55);
}

async function getDescriptor() {
  const video = document.getElementById("cam");
  if (!video || !video.videoWidth) return null;
  const det = await faceapi.detectSingleFace(video, new faceapi.TinyFaceDetectorOptions())
    .withFaceLandmarks()
    .withFaceDescriptor();
  return det ? Array.from(det.descriptor) : null;
}

function istNowInputValues() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const get = t => parts.find(p => p.type === t).value;
  return { month: `${get("year")}-${get("month")}`, date: `${get("year")}-${get("month")}-${get("day")}` };
}

function showPunchOverlay(photoSrc, personName, text) {
  const overlay = document.getElementById("punchOverlay");
  const img = document.getElementById("overlayAvatar");
  const nameEl = document.getElementById("overlayName");
  const subEl = document.getElementById("overlaySub");
  if (!overlay) return;

  if (img) img.src = photoSrc || "";
  if (nameEl) nameEl.textContent = personName || "";
  if (subEl) subEl.textContent = text || "";

  overlay.classList.add("show");
  clearTimeout(overlayTimer);
  overlayTimer = setTimeout(() => {
    overlay.classList.remove("show");
  }, 3500);
}

window.zoomPhoto = function (src) {
  if (!src) return;
  let modal = document.getElementById("photoZoomModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "photoZoomModal";
    modal.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.85);display:flex;align-items:center;justify-content:center;z-index:9999;cursor:pointer;";
    modal.innerHTML = `<img id="zoomImg" style="max-width:90vw;max-height:90vh;border-radius:12px;border:3px solid #fff;">`;
    modal.onclick = () => (modal.style.display = "none");
    document.body.appendChild(modal);
  }
  document.getElementById("zoomImg").src = src;
  modal.style.display = "flex";
};

// ---------------- ADMIN ----------------
window.unlock = async function () {
  pin = document.getElementById("pin").value.trim();
  const res = await fetch("/api/admin/verify", { method: "POST", headers: { "x-admin-pin": pin } });
  if (!res.ok) return alert("Wrong PIN");

  document.getElementById("lockBox").style.display = "none";
  document.getElementById("appShell").style.display = "flex";
  document.getElementById("logoutBtn").style.display = "inline-block";

  const { month, date } = istNowInputValues();
  if (document.getElementById("monthPicker")) document.getElementById("monthPicker").value = month;
  if (document.getElementById("manualDate")) document.getElementById("manualDate").value = date;

  await Promise.allSettled([
    (async () => { await initModels(); await startCam(); })(),
    loadStaff(),
    loadLogs(),
    loadDeviceLock()
  ]);
};

window.logout = function () { pin = ""; stopCam(); location.href = "/"; };

window.showTab = async function (tab) {
  for (const t of ["add", "dir", "logs", "device"]) {
    const el = document.getElementById(`tab-${t}`);
    const nav = document.getElementById(`nav-${t}`);
    if (el) el.style.display = t === tab ? "block" : "none";
    if (nav) nav.classList.toggle("active", t === tab);
  }
  if (tab === "add") await startCam();
  else stopCam();
  if (tab === "dir") await loadStaff();
  if (tab === "logs") { await loadStaff(); await loadLogs(); }
  if (tab === "device") await loadDeviceLock();
};

window.toggleCam = async function () {
  if (camStream) stopCam();
  else await startCam();
};

window.enroll = async function () {
  const name = document.getElementById("name").value.trim();
  const designation = document.getElementById("designation").value.trim();
  const mobile = document.getElementById("mobile").value.trim();
  if (!camStream) await startCam();
  const descriptor = await getDescriptor();
  if (!name || !descriptor) return alert("Name aur face dono chahiye");
  const photo = capturePhoto();

  const res = await fetch("/api/staff", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-admin-pin": pin },
    body: JSON.stringify({ name, designation, mobile, photo, descriptor })
  });
  if (!res.ok) return alert("Error saving staff");
  document.getElementById("name").value = "";
  document.getElementById("designation").value = "";
  document.getElementById("mobile").value = "";
  document.getElementById("enrollStatus").textContent = `Saved: ${name}`;
  await loadStaff();
};

async function loadStaff() {
  try {
    const res = await fetch("/api/staff", { headers: { "x-admin-pin": pin } });
    if (!res.ok) return;
    const list = await res.json();
    const sel = document.getElementById("manualStaff");
    if (sel) sel.innerHTML = list.map(s => `<option value="${s.id}">${s.name}</option>`).join("");

    const tbody = document.getElementById("staffBody");
    if (!tbody) return;
    tbody.innerHTML = list.map(s => `
      <tr>
        <td>${s.photo ? `<img class="thumb" style="cursor:zoom-in" onclick="zoomPhoto('${s.photo}')" src="${s.photo}">` : "-"}</td>
        <td>${s.name}</td>
        <td>${s.designation || "-"}</td>
        <td>${s.mobile || "-"}</td>
        <td><button class="secondary" onclick="toggleActive('${s.id}', ${s.active ? 0 : 1})">${s.active ? "Active" : "Inactive"}</button></td>
        <td>
          <button onclick="editStaff('${s.id}', '${encodeURIComponent(s.name)}', '${encodeURIComponent(s.designation || "")}', '${encodeURIComponent(s.mobile || "")}')">Edit</button>
          <button class="danger" onclick="deleteStaff('${s.id}')">Delete</button>
        </td>
      </tr>
    `).join("");
  } catch (err) {
    console.error("loadStaff failed:", err);
  }
}

window.toggleActive = async function (id, active) {
  await fetch(`/api/staff/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "x-admin-pin": pin },
    body: JSON.stringify({ active })
  });
  await loadStaff();
};

window.editStaff = async function (id, encName, encDesig, encMobile) {
  const name = prompt("Name:", decodeURIComponent(encName));
  if (name === null) return;
  const designation = prompt("Designation:", decodeURIComponent(encDesig));
  if (designation === null) return;
  const mobile = prompt("Mobile No.:", decodeURIComponent(encMobile));
  if (mobile === null) return;

  let photo = "";
  if (confirm("Photo bhi update karna hai?")) {
    photo = await new Promise(resolve => {
      const inp = document.createElement("input");
      inp.type = "file"; inp.accept = "image/*";
      inp.onchange = () => {
        const f = inp.files[0];
        if (!f) return resolve("");
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.readAsDataURL(f);
      };
      inp.click();
    });
  }

  await fetch(`/api/staff/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json", "x-admin-pin": pin },
    body: JSON.stringify({ name, designation, mobile, ...(photo ? { photo } : {}) })
  });
  await loadStaff();
};

window.deleteStaff = async function (id) {
  if (!confirm("Delete staff?")) return;
  await fetch(`/api/staff/${id}`, { method: "DELETE", headers: { "x-admin-pin": pin } });
  await loadStaff();
};

window.manualPunch = async function () {
  const staffId = document.getElementById("manualStaff").value;
  const date = document.getElementById("manualDate").value;
  const status = document.getElementById("manualStatus").value;
  const res = await fetch("/api/manual-punch", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-admin-pin": pin },
    body: JSON.stringify({ staffId, date, status })
  });
  if (!res.ok) return alert("Manual entry failed");
  await loadLogs();
};

async function loadLogs() {
  const tbody = document.getElementById("logsBody");
  try {
    const month = document.getElementById("monthPicker")?.value || "";
    const date = document.getElementById("dateFilter")?.value || "";
    const res = await fetch(`/api/logs?month=${encodeURIComponent(month)}&date=${encodeURIComponent(date)}`, {
      headers: { "x-admin-pin": pin }
    });
    if (!res.ok) return;
    const data = await res.json();
    lastReportData = data;
    const rows = Array.isArray(data?.rows) ? data.rows : [];
    if (!tbody) return;
    tbody.innerHTML = rows.map(r => `
      <tr>
        <td>${r.in_photo ? `<img class="thumb" style="cursor:zoom-in" onclick="zoomPhoto('${r.in_photo}')" src="${r.in_photo}">` : "-"}</td>
        <td>${r.out_photo ? `<img class="thumb" style="cursor:zoom-in" onclick="zoomPhoto('${r.out_photo}')" src="${r.out_photo}">` : "-"}</td>
        <td>${r.name} <span style="color:#64748b;font-size:11px">(${r.designation || "-"} | ${r.date})</span></td>
        <td>${r.in_time || "-"}</td>
        <td>${r.out_time || "-"}</td>
        <td><strong>${r.status}</strong></td>
      </tr>
    `).join("");
  } catch (err) {
    console.error("loadLogs failed:", err);
  }
}

function buildReportHtml(data) {
  const rawDays = Array.isArray(data?.days) ? data.days : [];
  const days = rawDays.map(d => typeof d === "string" ? { day: d, weekday: "" } : d);
  const matrix = Array.isArray(data?.matrix) ? data.matrix : [];

  const dayHeaders = days
    .map(d => `<th><div>${d.day}</div><div style="font-size:9px;font-weight:400">${d.weekday || ""}</div></th>`)
    .join("");

  const bodyRows = matrix.map(m => {
    const dayCells = days.map(d => {
      const c = (m.cells && m.cells[d.day]) || { in_time: "-", out_time: "-", status: "Absent" };
      const remark =
        c.status === "Week Off" ? "WO" :
        c.status === "Half Day" ? "HD" :
        c.status === "Present" ? "P" : "A";
      return `<td style="text-align:center;line-height:1.25"><div>${remark}</div><div style="font-size:9px">${c.in_time}/${c.out_time}</div></td>`;
    }).join("");

    const payable = m.totalDays ?? ((m.present ?? 0) + (m.weekOff ?? 0) + (m.halfDay ?? 0) * 0.5);
    return `<tr><td>${m.name}</td><td>${m.designation || "-"}</td>${dayCells}<td>${m.present ?? 0}</td><td>${m.halfDay ?? 0}</td><td>${m.absent ?? 0}</td><td>${m.weekOff ?? 0}</td><td>${payable}</td></tr>`;
  }).join("");

  return `<html><head><meta charset="utf-8"><style>table{border-collapse:collapse;font-family:Arial,sans-serif;font-size:11px}th,td{border:1px solid #333;padding:4px;white-space:nowrap}th{background:#eef2ff}</style></head><body><h3>HR Attendance — ${data?.month || ""}</h3><table><thead><tr><th>Name</th><th>Designation</th>${dayHeaders}<th>Present</th><th>Half Day</th><th>Absent</th><th>Week Off</th><th>Total Payable Day</th></tr></thead><tbody>${bodyRows}</tbody></table></body></html>`;
}

window.exportExcel = function () {
  if (!lastReportData) return;
  const blob = new Blob([buildReportHtml(lastReportData)], { type: "application/vnd.ms-excel;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `attendance-${lastReportData.month || "report"}.xls`;
  a.click();
};

window.exportPdf = function () {
  if (!lastReportData) return;
  const w = window.open("", "_blank");
  w.document.write(buildReportHtml(lastReportData));
  w.document.close(); w.focus(); w.print();
};

// ---------------- BACKUP & RESTORE ----------------
window.downloadBackup = async function () {
  const res = await fetch("/api/backup", { headers: { "x-admin-pin": pin } });
  if (!res.ok) return alert("Backup failed");
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `attendance_backup_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
};

window.uploadBackup = function () {
  const inp = document.createElement("input");
  inp.type = "file"; inp.accept = ".json";
  inp.onchange = async () => {
    const f = inp.files[0];
    if (!f) return;
    try {
      const text = await f.text();
      const json = JSON.parse(text);
      const res = await fetch("/api/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-admin-pin": pin },
        body: JSON.stringify(json)
      });
      const out = await res.json();
      const msg = document.getElementById("backupMsg");
      if (!res.ok) {
        if (msg) { msg.style.color = "#dc2626"; msg.textContent = out.error || "Restore failed"; }
        return;
      }
      if (msg) { msg.style.color = "#16a34a"; msg.textContent = `Restored! Staff: ${out.staffCount}, Logs: ${out.logsCount}`; }
      await loadStaff(); await loadLogs(); await loadDeviceLock();
    } catch (_) {
      alert("Invalid JSON file");
    }
  };
  inp.click();
};

// ---------------- DEVICE LOCK & ADMIN PIN ----------------
async function loadDeviceLock() {
  const el = document.getElementById("deviceLockStatus");
  if (!el) return;
  const res = await fetch("/api/device-lock", { headers: { "x-admin-pin": pin } });
  if (!res.ok) return;
  const data = await res.json();
  const listHtml = (data.allowedDevices || []).map(d => {
    const id = typeof d === "string" ? d : d.id;
    const label = typeof d === "string" ? "Device" : (d.label || "Device");
    return `<div style="margin:6px 0"><strong>${label}</strong> (${id}) <button class="danger" style="padding:3px 8px;font-size:11px" onclick="removeDevice('${id}')">Remove</button></div>`;
  }).join("") || "<div>None</div>";

  el.innerHTML = `
    <p>Current Device ID: <span class="code-pill">${getDeviceId()}</span></p>
    <p>Lock Status: <strong>${data.deviceLock ? "ON" : "OFF"}</strong></p>
    <p>Pairing Code: <span class="code-pill">${data.pairingCode || "-"}</span>
      <button class="secondary" style="padding:4px 10px;font-size:12px" onclick="rotatePairingCode()">New Code</button>
    </p>
    <div class="toolbar">
      <button onclick="setDeviceLock(${!data.deviceLock})">${data.deviceLock ? "Disable Lock" : "Enable Lock"}</button>
      <button onclick="authorizeThisDevice()">Authorize This Device</button>
    </div>
    <div style="margin-top:12px"><strong>Allowed Devices:</strong>${listHtml}</div>
  `;
}

window.setDeviceLock = async function (enable) {
  await fetch("/api/device-lock", { method: "POST", headers: { "Content-Type": "application/json", "x-admin-pin": pin }, body: JSON.stringify({ deviceLock: enable }) });
  await loadDeviceLock();
};
window.authorizeThisDevice = async function () {
  await fetch("/api/device-lock", { method: "POST", headers: { "Content-Type": "application/json", "x-admin-pin": pin }, body: JSON.stringify({ addDeviceId: getDeviceId(), addLabel: "Admin Browser" }) });
  await loadDeviceLock();
};
window.removeDevice = async function (id) {
  await fetch("/api/device-lock", { method: "POST", headers: { "Content-Type": "application/json", "x-admin-pin": pin }, body: JSON.stringify({ removeDeviceId: id }) });
  await loadDeviceLock();
};
window.rotatePairingCode = async function () {
  await fetch("/api/device-lock", { method: "POST", headers: { "Content-Type": "application/json", "x-admin-pin": pin }, body: JSON.stringify({ rotateCode: true }) });
  await loadDeviceLock();
};

window.changeAdminPin = async function () {
  const currentPin = document.getElementById("currentAdminPin")?.value.trim() || "";
  const newPin = document.getElementById("newAdminPin")?.value.trim() || "";
  const msg = document.getElementById("pinChangeMsg");

  const res = await fetch("/api/admin/change-pin", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-admin-pin": pin },
    body: JSON.stringify({ currentPin, newPin })
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (msg) { msg.style.color = "#dc2626"; msg.textContent = out.error || "PIN update nahi hua"; }
    return;
  }
  pin = newPin;
  document.getElementById("currentAdminPin").value = "";
  document.getElementById("newAdminPin").value = "";
  if (msg) { msg.style.color = "#16a34a"; msg.textContent = "Admin PIN update ho gaya!"; }
};

// ---------------- PUNCH SCREEN ----------------
window.pairThisDevice = async function () {
  const pairingCode = document.getElementById("pairCodeInput")?.value.trim() || "";
  const label = document.getElementById("pairLabelInput")?.value.trim() || "Kiosk Device";
  const msg = document.getElementById("pairMsg");

  const res = await fetch("/api/device-pair", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ pairingCode, deviceId: getDeviceId(), label })
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (msg) msg.textContent = out.error || "Pairing failed";
    return;
  }
  location.reload();
};

async function loadWorkingStaff() {
  const el = document.getElementById("workingList");
  if (!el) return;
  const res = await fetch("/api/working-staff", { headers: { "x-device-id": getDeviceId() } });
  if (!res.ok) return;
  const list = await res.json();
  el.innerHTML = list.length
    ? list.map(w => `<div class="work-item"><img class="avatar" src="${w.photo || ""}"><div style="flex:1"><div><strong>${w.name}</strong></div><div class="meta">${w.designation ? w.designation + " | " : ""}IN: ${w.in_time}</div></div><span class="badge">Working</span></div>`).join("")
    : `<div class="meta">Abhi koi working nahi hai</div>`;
}

(async function () {
  if (document.getElementById("pin")) return;

  const pairBox = document.getElementById("pairBox");
  const punchApp = document.getElementById("punchApp");
  const ring = document.getElementById("faceRing");

  const checkRes = await fetch("/api/device-check", { headers: { "x-device-id": getDeviceId() } });
  if (checkRes.status === 403) {
    if (punchApp) punchApp.style.display = "none";
    if (pairBox) pairBox.style.display = "block";
    return;
  }

  await initModels();
  await startCam();
  await loadWorkingStaff();
  setInterval(loadWorkingStaff, 10000);

  const staffRes = await fetch("/api/staff-descriptors", { headers: { "x-device-id": getDeviceId() } });
  const staff = staffRes.ok ? await staffRes.json() : [];

  setInterval(async () => {
    if (!camStream) return;
    const desc = await getDescriptor();
    if (!desc) {
      if (ring) ring.classList.remove("matched");
      return;
    }
    let best = null;
    for (const s of staff) {
      if (!Array.isArray(s.descriptor)) continue;
      const d = dist(desc, s.descriptor);
      if (!best || d < best.d) best = { s, d };
    }
    if (best && best.d < 0.55) {
      if (ring) ring.classList.add("matched");
      const photo = capturePhoto();
      const r = await fetch("/api/punch", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-device-id": getDeviceId() },
        body: JSON.stringify({ staffId: best.s.id, name: best.s.name, photo })
      });
      if (!r.ok) return;
      const out = await r.json();
      const finalPhoto = photo || best.s.photo || "";
      const label = `${out.status} (${out.type}) | ${out.time || ""}`;

      if (!out.skipped) {
        showPunchOverlay(finalPhoto, best.s.name, `✓ ${label}`);
      }
      await loadWorkingStaff();
    } else if (ring) {
      ring.classList.remove("matched");
    }
  }, 2000);
})();