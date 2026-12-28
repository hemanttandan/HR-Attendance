const DEVICE_ID_KEY = "hr_device_id";
const ADMIN_PIN_KEY = "hr_admin_pin";

let stream = null;
let camOn = false;
let camBusy = false;
let modelsLoaded = false;
let modelsLoading = null;
let staffDescriptors = [];
let adminPin = "";
let punchBusy = false;
let overlayTimer = null;
let recognizeTimer = null;
let workingStaffTimer = null;
let currentLogsPayload = { month: "", days: [], rows: [], matrix: [] };
let editingStaffId = null;

function getDeviceId() {
  let id = localStorage.getItem(DEVICE_ID_KEY);
  if (!id) {
    id = "DEV-" + Math.random().toString(36).slice(2, 10).toUpperCase();
    localStorage.setItem(DEVICE_ID_KEY, id);
  }
  return id;
}

function deviceHeaders(extra = {}) {
  return { "x-device-id": getDeviceId(), ...extra };
}

function adminHeaders(extra = {}) {
  return { "x-admin-pin": adminPin, ...deviceHeaders(extra) };
}

function escHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function loadModels() {
  if (modelsLoaded || typeof faceapi === "undefined") return;
  if (modelsLoading) return modelsLoading;

  modelsLoading = (async () => {
    const urls = [
      "https://justadudewhohacks.github.io/face-api.js/models",
      "/models"
    ];
    for (const base of urls) {
      try {
        await Promise.all([
          faceapi.nets.tinyFaceDetector.loadFromUri(base),
          faceapi.nets.faceLandmark68Net.loadFromUri(base),
          faceapi.nets.faceRecognitionNet.loadFromUri(base)
        ]);
        modelsLoaded = true;
        return;
      } catch (_) {}
    }
  })().finally(() => {
    modelsLoading = null;
  });

  return modelsLoading;
}

function captureSnapshot(videoEl, size = 240) {
  if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return "";
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  if (!ctx) return "";
  ctx.translate(size, 0);
  ctx.scale(-1, 1);
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  const side = Math.min(vw, vh);
  ctx.drawImage(videoEl, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, size, size);
  return c.toDataURL("image/jpeg", 0.72);
}

async function toggleCam(forceState = null) {
  const video = document.getElementById("cam");
  if (!video || camBusy) return;

  const shouldStop = typeof forceState === "boolean" ? !forceState : camOn;
  camBusy = true;

  try {
    if (shouldStop) {
      if (stream) {
        stream.getTracks().forEach(t => t.stop());
      }
      stream = null;
      video.srcObject = null;
      camOn = false;
      return;
    }

    if (camOn && stream) return;

    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false
    });
    video.srcObject = stream;
    await video.play();
    camOn = true;
    await loadModels();
  } catch (err) {
    camOn = false;
    alert("Camera error: " + (err?.message || err));
  } finally {
    camBusy = false;
  }
}

function showPunchOverlay(person, type, time, shiftDate) {
  const overlay = document.getElementById("punchOverlay");
  const ring = document.getElementById("faceRing");
  if (!overlay) return;
  const avatar = document.getElementById("overlayAvatar");
  const nameEl = document.getElementById("overlayName");
  const subEl = document.getElementById("overlaySub");
  if (avatar) avatar.src = person.photo || "";
  if (nameEl) nameEl.textContent = person.name || "";
  if (subEl) subEl.textContent = `${type} • ${time}${shiftDate ? ` (Shift ${shiftDate})` : ""}`;
  overlay.classList.add("show");
  if (ring) ring.classList.add("matched");
  clearTimeout(overlayTimer);
  overlayTimer = setTimeout(() => {
    overlay.classList.remove("show");
    if (ring) ring.classList.remove("matched");
  }, 2600);
}

async function loadWorkingStaff() {
  const el = document.getElementById("workingList");
  if (!el) return;
  try {
    const res = await fetch("/api/working-staff", { headers: deviceHeaders() });
    if (res.status === 403) {
      showPairBox();
      return;
    }
    if (!res.ok) return;
    const list = await res.json();
    if (!Array.isArray(list) || !list.length) {
      el.innerHTML = `<div class="meta">Koi staff abhi IN nahi hai</div>`;
      return;
    }
    el.innerHTML = list.map(w => `
      <div class="work-item">
        <img class="avatar" src="${escHtml(w.photo || "")}" alt="">
        <div>
          <div><strong>${escHtml(w.name)}</strong></div>
          <div class="meta">${escHtml(w.designation || "Staff")} • IN ${escHtml(w.in_time)}</div>
        </div>
        <span class="badge">IN</span>
      </div>
    `).join("");
  } catch (_) {}
}

function showPairBox() {
  clearTimeout(recognizeTimer);
  clearInterval(workingStaffTimer);
  const pairBox = document.getElementById("pairBox");
  const punchApp = document.getElementById("punchApp");
  if (pairBox) pairBox.style.display = "block";
  if (punchApp) punchApp.style.display = "none";
}

async function pairThisDevice() {
  const codeEl = document.getElementById("pairCodeInput");
  const labelEl = document.getElementById("pairLabelInput");
  const msgEl = document.getElementById("pairMsg");
  const pairingCode = (codeEl?.value || "").trim();
  const label = (labelEl?.value || "Kiosk Device").trim();
  if (!pairingCode) {
    if (msgEl) msgEl.textContent = "Pairing code daalo";
    return;
  }
  try {
    const res = await fetch("/api/device-pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairingCode, deviceId: getDeviceId(), label })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (msgEl) msgEl.textContent = data.error || "Pairing failed";
      return;
    }
    location.reload();
  } catch (_) {
    if (msgEl) msgEl.textContent = "Network error while pairing";
  }
}

function euclidean(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

async function recognizeLoop() {
  clearTimeout(recognizeTimer);
  const video = document.getElementById("cam");

  if (video && camOn && modelsLoaded && staffDescriptors.length && !punchBusy && video.readyState >= 2) {
    try {
      const det = await faceapi
        .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ scoreThreshold: 0.5 }))
        .withFaceLandmarks()
        .withFaceDescriptor();

      if (det && det.descriptor) {
        let best = null;
        let bestDist = 0.52;
        for (const s of staffDescriptors) {
          if (!Array.isArray(s.descriptor) || s.descriptor.length !== det.descriptor.length) continue;
          const dist = euclidean(det.descriptor, s.descriptor);
          if (dist < bestDist) {
            bestDist = dist;
            best = s;
          }
        }
        if (best) {
          punchBusy = true;
          const photo = captureSnapshot(video, 240);
          const res = await fetch("/api/punch", {
            method: "POST",
            headers: deviceHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({ staffId: best.id, name: best.name, photo })
          });
          const data = await res.json().catch(() => ({}));
          if (res.status === 403) {
            showPairBox();
            return;
          }
          if (res.ok && !data.skipped) {
            showPunchOverlay(best, data.type || "IN", data.time || "", data.shiftDate || "");
            await loadWorkingStaff();
          }
          setTimeout(() => { punchBusy = false; }, 3500);
        }
      }
    } catch (_) {}
  }

  recognizeTimer = setTimeout(recognizeLoop, 900);
}

async function initPunchPage() {
  if (!document.getElementById("punchApp")) return;
  try {
    const check = await fetch("/api/device-check", { headers: deviceHeaders() });
    if (check.status === 403) {
      showPairBox();
      return;
    }
    const descRes = await fetch("/api/staff-descriptors", { headers: deviceHeaders() });
    if (descRes.ok) {
      const parsed = await descRes.json();
      staffDescriptors = Array.isArray(parsed) ? parsed : [];
    }
    await loadWorkingStaff();
    clearInterval(workingStaffTimer);
    workingStaffTimer = setInterval(loadWorkingStaff, 15000);
    await toggleCam(true);
    recognizeLoop();
  } catch (_) {}
}

// ---------------- ADMIN PANEL ----------------
function showTab(tab) {
  for (const t of ["add", "dir", "logs", "device"]) {
    const pane = document.getElementById("tab-" + t);
    const nav = document.getElementById("nav-" + t);
    if (pane) pane.style.display = t === tab ? "block" : "none";
    if (nav) nav.classList.toggle("active", t === tab);
  }
  if (tab === "dir") loadStaff();
  if (tab === "logs") {
    loadManualStaffOptions();
    loadLogs();
  }
  if (tab === "device") loadDeviceLock();
}

async function unlock() {
  const pinInput = document.getElementById("pin");
  const candidate = (pinInput?.value || "").trim();
  if (!candidate) return;

  const res = await fetch("/api/admin/verify", {
    method: "POST",
    headers: { "x-admin-pin": candidate }
  });
  if (!res.ok) {
    sessionStorage.removeItem(ADMIN_PIN_KEY);
    alert("Invalid Admin PIN");
    return;
  }

  adminPin = candidate;
  sessionStorage.setItem(ADMIN_PIN_KEY, adminPin);

  const lockBox = document.getElementById("lockBox");
  const appShell = document.getElementById("appShell");
  const logoutBtn = document.getElementById("logoutBtn");
  if (lockBox) lockBox.style.display = "none";
  if (appShell) appShell.style.display = "flex";
  if (logoutBtn) logoutBtn.style.display = "inline-block";

  const now = new Date();
  const istMonth = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit" }).format(now);
  const istDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const mp = document.getElementById("monthPicker");
  const md = document.getElementById("manualDate");
  if (mp && !mp.value) mp.value = istMonth;
  if (md && !md.value) md.value = istDate;

  await loadStaff();
}

function logout() {
  adminPin = "";
  sessionStorage.removeItem(ADMIN_PIN_KEY);
  location.reload();
}

async function enroll() {
  const nameEl = document.getElementById("name");
  const desigEl = document.getElementById("designation");
  const mobileEl = document.getElementById("mobile");
  const statusEl = document.getElementById("enrollStatus");
  const video = document.getElementById("cam");

  const name = (nameEl?.value || "").trim();
  const designation = (desigEl?.value || "").trim();
  const mobile = (mobileEl?.value || "").trim();

  if (!name) return alert("Name daalo");
  if (!camOn) await toggleCam(true);
  if (!modelsLoaded) await loadModels();
  if (!video || typeof faceapi === "undefined") {
    if (statusEl) statusEl.textContent = "Camera ya face model ready nahi hai.";
    return;
  }

  const det = await faceapi
    .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ scoreThreshold: 0.5 }))
    .withFaceLandmarks()
    .withFaceDescriptor();

  if (!det || !det.descriptor) {
    if (statusEl) statusEl.textContent = "Face clear nahi dikh raha, dobara try karo.";
    return;
  }

  const photo = captureSnapshot(video, 240);
  const descriptor = Array.from(det.descriptor);

  const url = editingStaffId ? `/api/staff/${encodeURIComponent(editingStaffId)}` : "/api/staff";
  const method = editingStaffId ? "PUT" : "POST";
  const res = await fetch(url, {
    method,
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ name, designation, mobile, photo, descriptor, active: 1 })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return alert(data.error || "Save failed");

  editingStaffId = null;
  if (nameEl) nameEl.value = "";
  if (desigEl) desigEl.value = "";
  if (mobileEl) mobileEl.value = "";
  if (statusEl) statusEl.textContent = data.duplicate ? "Duplicate skipped (already saved)" : "Saved successfully";
  await loadStaff();
}

async function loadStaff() {
  const body = document.getElementById("staffBody");
  if (!body) return;
  const res = await fetch("/api/staff", { headers: adminHeaders() });
  if (!res.ok) return;
  const list = await res.json();
  if (!Array.isArray(list)) return;

  body.innerHTML = list.map(s => `
    <tr>
      <td data-label="Photo"><img class="thumb" src="${escHtml(s.photo || "")}" alt=""></td>
      <td data-label="Name">${escHtml(s.name)}</td>
      <td data-label="Designation">${escHtml(s.designation || "-")}</td>
      <td data-label="Mobile">${escHtml(s.mobile || "-")}</td>
      <td data-label="Status">${s.active === 0 ? "Inactive" : "Active"}</td>
      <td data-label="Action">
        <button type="button" class="secondary" onclick='editStaff(${JSON.stringify(s.id)}, ${JSON.stringify(s.name)}, ${JSON.stringify(s.designation || "")}, ${JSON.stringify(s.mobile || "")})'>Edit</button>
        <button type="button" class="danger" onclick='deleteStaff(${JSON.stringify(s.id)})'>Delete</button>
      </td>
    </tr>
  `).join("");
}

function editStaff(id, name, designation, mobile) {
  editingStaffId = id;
  const nameEl = document.getElementById("name");
  const desigEl = document.getElementById("designation");
  const mobileEl = document.getElementById("mobile");
  const statusEl = document.getElementById("enrollStatus");
  if (nameEl) nameEl.value = name || "";
  if (desigEl) desigEl.value = designation || "";
  if (mobileEl) mobileEl.value = mobile || "";
  showTab("add");
  if (statusEl) statusEl.textContent = `Editing ${name} — face capture karke Save karo.`;
}

async function deleteStaff(id) {
  if (!confirm("Staff ko directory se delete karna hai?")) return;
  const res = await fetch(`/api/staff/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: adminHeaders()
  });
  if (res.ok) {
    if (editingStaffId === id) editingStaffId = null;
    await loadStaff();
  }
}

async function loadManualStaffOptions() {
  const sel = document.getElementById("manualStaff");
  if (!sel) return;
  const res = await fetch("/api/staff", { headers: adminHeaders() });
  if (!res.ok) return;
  const list = await res.json();
  if (!Array.isArray(list)) return;
  sel.innerHTML = list.map(s => `<option value="${escHtml(s.id)}">${escHtml(s.name)}</option>`).join("");
}

async function manualPunch() {
  const staffId = document.getElementById("manualStaff")?.value;
  const date = document.getElementById("manualDate")?.value;
  const status = document.getElementById("manualStatus")?.value;
  if (!staffId || !date || !status) return;
  const res = await fetch("/api/manual-punch", {
    method: "POST",
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ staffId, date, status })
  });
  if (res.ok) await loadLogs();
}

async function loadLogs() {
  const body = document.getElementById("logsBody");
  if (!body) return;
  const month = document.getElementById("monthPicker")?.value || "";
  const date = document.getElementById("dateFilter")?.value || "";
  const q = new URLSearchParams({ month, date }).toString();
  const res = await fetch(`/api/logs?${q}`, { headers: adminHeaders() });
  if (!res.ok) return;
  const payload = await res.json();
  currentLogsPayload = payload || { month: "", days: [], rows: [], matrix: [] };
  const rows = Array.isArray(currentLogsPayload.rows) ? currentLogsPayload.rows : [];

  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="7">No punch logs found</td></tr>`;
    return;
  }

  body.innerHTML = rows.map(r => `
    <tr>
      <td data-label="IN Photo">${r.in_photo ? `<img class="thumb" src="${escHtml(r.in_photo)}" alt="">` : "-"}</td>
      <td data-label="OUT Photo">${r.out_photo ? `<img class="thumb" src="${escHtml(r.out_photo)}" alt="">` : "-"}</td>
      <td data-label="Staff">${escHtml(r.name)}<br><small style="color:var(--mute)">${escHtml(r.date || "")}</small></td>
      <td data-label="IN">${escHtml(r.in_time || "-")}</td>
      <td data-label="OUT">${escHtml(r.out_time || "-")}</td>
      <td data-label="Status">${escHtml(r.status || "Absent")}</td>
      <td data-label="Action">
        <button type="button" class="danger" onclick='deleteLogRow(${JSON.stringify(r.staffId)}, ${JSON.stringify(r.date)}, ${JSON.stringify(r.id || "")})'>Delete</button>
      </td>
    </tr>
  `).join("");
}

async function deleteLogRow(staffId, date, rowId) {
  if (!confirm(`Is punch log (${date}) ko delete karna hai?`)) return;

  let res = await fetch(
    `/api/logs?staffId=${encodeURIComponent(staffId || "")}&date=${encodeURIComponent(date || "")}`,
    { method: "DELETE", headers: adminHeaders() }
  );

  if (res.status === 404 && rowId) {
    res = await fetch(
      `/api/logs/${encodeURIComponent(rowId)}`,
      { method: "DELETE", headers: adminHeaders() }
    );
  }

  if (res.ok) {
    await loadLogs();
  } else {
    const err = await res.json().catch(() => ({}));
    alert(err.error || `Delete failed (${res.status})`);
  }
}

function csvCell(val) {
  return `"${String(val ?? "").replace(/"/g, '""')}"`;
}

function exportExcel() {
  const matrix = currentLogsPayload.matrix || [];
  const days = currentLogsPayload.days || [];
  const headers = [
    "Name",
    "Designation",
    ...days.map(d => d.day),
    "Present",
    "Half Day",
    "Week Off",
    "Absent",
    "Total Payable Days"
  ];
  const lines = [headers.map(csvCell).join(",")];

  for (const m of matrix) {
    const cells = days.map(d => csvCell(m.cells?.[d.day]?.status || "Absent"));
    lines.push([
      csvCell(m.name || ""),
      csvCell(m.designation || ""),
      ...cells,
      m.present ?? 0,
      m.halfDay ?? 0,
      m.weekOff ?? 0,
      m.absent ?? 0,
      m.totalDays ?? 0
    ].join(","));
  }

  const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  triggerDownload(blob, `attendance_${currentLogsPayload.month || "report"}.csv`);
}

function exportPdf() {
  window.print();
}

async function loadDeviceLock() {
  const wrap = document.getElementById("deviceLockStatus");
  if (!wrap) return;
  const res = await fetch("/api/device-lock", { headers: adminHeaders() });
  if (!res.ok) return;
  const data = await res.json();
  const devs = Array.isArray(data.allowedDevices) ? data.allowedDevices : [];
  const nextLock = !data.deviceLock;

  wrap.innerHTML = `
    <div class="toolbar">
      <span class="code-pill">Code: ${escHtml(data.pairingCode || "")}</span>
      <button type="button" onclick="toggleDeviceLock(${nextLock})">${data.deviceLock ? "Disable Lock" : "Enable Lock"}</button>
      <button type="button" class="secondary" onclick="rotatePairingCode()">Rotate Code</button>
      <button type="button" onclick="pairCurrentAdminDevice()">Pair This Browser</button>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Label</th><th>Device ID</th><th>Paired At</th><th>Last Seen</th><th>Action</th></tr></thead>
        <tbody>
          ${devs.map(d => {
            const obj = typeof d === "string" ? { id: d, label: "Device" } : d;
            return `
              <tr>
                <td data-label="Label">${escHtml(obj.label || "Device")}</td>
                <td data-label="Device ID">${escHtml(obj.id)}</td>
                <td data-label="Paired At">${escHtml(obj.pairedAt ? new Date(obj.pairedAt).toLocaleString("en-IN") : "-")}</td>
                <td data-label="Last Seen">${escHtml(obj.lastSeenAt ? new Date(obj.lastSeenAt).toLocaleString("en-IN") : "-")}</td>
                <td data-label="Action"><button type="button" class="danger" onclick='revokeDevice(${JSON.stringify(obj.id)})'>Revoke</button></td>
              </tr>
            `;
          }).join("")}
        </tbody>
      </table>
    </div>
  `;
}

async function toggleDeviceLock(nextState) {
  await fetch("/api/device-lock", {
    method: "POST",
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ deviceLock: Boolean(nextState) })
  });
  await loadDeviceLock();
}

async function rotatePairingCode() {
  await fetch("/api/device-lock", {
    method: "POST",
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ rotateCode: true })
  });
  await loadDeviceLock();
}

async function pairCurrentAdminDevice() {
  await fetch("/api/device-lock", {
    method: "POST",
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ addDeviceId: getDeviceId(), addLabel: "Admin Browser" })
  });
  await loadDeviceLock();
}

async function revokeDevice(deviceId) {
  await fetch("/api/device-lock", {
    method: "POST",
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ removeDeviceId: deviceId })
  });
  await loadDeviceLock();
}

async function changeAdminPin() {
  const currentPin = document.getElementById("currentAdminPin")?.value || "";
  const newPin = document.getElementById("newAdminPin")?.value || "";
  const msg = document.getElementById("pinChangeMsg");
  const res = await fetch("/api/admin/change-pin", {
    method: "POST",
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ currentPin, newPin })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (msg) { msg.style.color = "#ff4d7d"; msg.textContent = data.error || "PIN update failed"; }
    return;
  }
  adminPin = newPin;
  sessionStorage.setItem(ADMIN_PIN_KEY, adminPin);
  if (msg) { msg.style.color = "#2ee6c5"; msg.textContent = "Admin PIN updated"; }
}

async function downloadBackup() {
  const res = await fetch("/api/backup", { headers: adminHeaders() });
  if (!res.ok) return alert("Backup failed");
  const blob = await res.blob();
  triggerDownload(blob, `attendance_backup_${new Date().toISOString().slice(0, 10)}.json`);
}

function uploadBackup() {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "application/json";
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    const text = await file.text();
    const res = await fetch("/api/restore", {
      method: "POST",
      headers: adminHeaders({ "Content-Type": "application/json" }),
      body: text
    });
    const data = await res.json().catch(() => ({}));
    const msg = document.getElementById("backupMsg");
    if (!res.ok) return alert(data.error || "Restore failed");
    if (msg) msg.textContent = `Restored: ${data.staffCount} staff, ${data.logsCount} logs`;
    await loadStaff();
  };
  input.click();
}

document.addEventListener("DOMContentLoaded", () => {
  initPunchPage();
  if (document.getElementById("appShell")) {
    const saved = sessionStorage.getItem(ADMIN_PIN_KEY);
    if (saved) {
      const pinInput = document.getElementById("pin");
      if (pinInput) pinInput.value = saved;
      unlock();
    }
  }
});