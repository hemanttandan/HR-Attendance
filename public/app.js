const DEVICE_ID_KEY = "hr_device_id";
const ADMIN_PIN_KEY = "hr_admin_pin";

let stream = null;
let camOn = false;
let modelsLoaded = false;
let staffDescriptors = [];
let adminPin = "";
let punchBusy = false;
let overlayTimer = null;
let currentLogsPayload = { month: "", days: [], rows: [], matrix: [] };
let editingStaffId = null;
let staffList = [];

async function holidays(save) {
  const box = document.getElementById("holidayList");
  const res = await fetch("/api/holidays", save
    ? { method: "POST", headers: adminHeaders({ "Content-Type": "application/json" }), body: JSON.stringify({ dates: box.value }) }
    : { headers: adminHeaders() });
  if (!res.ok) return;
  box.value = (await res.json()).join(", ");
  if (save) alert("Holidays saved");
}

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

async function loadModels() {
  if (modelsLoaded || typeof faceapi === "undefined") return;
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
}

function captureSnapshot(videoEl, size = 240) {
  if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return "";
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  ctx.translate(size, 0);
  ctx.scale(-1, 1);
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  const side = Math.min(vw, vh);
  ctx.drawImage(videoEl, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, size, size);
  return c.toDataURL("image/jpeg", 0.72);
}

async function toggleCam() {
  const video = document.getElementById("cam");
  if (!video) return;
  if (camOn) {
    if (stream) stream.getTracks().forEach(t => t.stop());
    stream = null;
    video.srcObject = null;
    camOn = false;
    video.closest(".cam-wrap")?.classList.remove("on");
    return;
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false
    });
    video.srcObject = stream;
    await video.play();
    camOn = true;
    video.closest(".cam-wrap")?.classList.add("on");
    await loadModels();
  } catch (err) {
    alert("Camera error: " + (err?.message || err));
  }
}

function showPunchOverlay(person, type, time, shiftDate) {
  const overlay = document.getElementById("punchOverlay");
  const ring = document.getElementById("faceRing");
  if (!overlay) return;
  document.getElementById("overlayAvatar").src = person.photo || "";
  document.getElementById("overlayName").textContent = person.name || "";
  document.getElementById("overlaySub").textContent = `${type} • ${time}${shiftDate ? ` (Shift ${shiftDate})` : ""}`;
  overlay.classList.add("show");
  if (window.speechSynthesis) speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(`${person.name}, ${type} ho gaya`), { lang: "hi-IN" }));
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
}

function euclidean(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

const MATCH_LIMIT = 0.45;   // kam = zyada strict
const MATCH_GAP = 0.06;     // dusre sabse milte staff se itna fark zaroori
const NEED_FRAMES = 3;      // lagataar itne frame me same banda
let lastMatchId = null;
let matchCount = 0;

function faceOptions() {
  return new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.6 });
}

// sirf ek chehra, paas me aur beech me ho tabhi proper maana jayega
function isProperFace(faces, video) {
  if (faces.length !== 1) return false;
  const b = faces[0].detection.box;
  const side = Math.min(video.videoWidth, video.videoHeight);
  return b.width >= side * 0.28 &&
    Math.abs(b.x + b.width / 2 - video.videoWidth / 2) < side * 0.22 &&
    Math.abs(b.y + b.height / 2 - video.videoHeight / 2) < side * 0.25;
}

function findMatch(descriptor) {
  const ranked = staffDescriptors
    .map(s => ({ s, dist: euclidean(descriptor, s.descriptor) }))
    .sort((a, b) => a.dist - b.dist);
  const best = ranked[0];
  if (!best || best.dist >= MATCH_LIMIT) return null;
  const other = ranked.find(x => x.s.name !== best.s.name);
  if (other && other.dist - best.dist < MATCH_GAP) return null;
  return best.s;
}

async function recognizeLoop() {
  const video = document.getElementById("cam");
  const ring = document.getElementById("faceRing");
  let proper = false;
  if (video && camOn && modelsLoaded && !punchBusy && video.readyState >= 2) {
    try {
      const faces = await faceapi.detectAllFaces(video, faceOptions()).withFaceLandmarks().withFaceDescriptors();
      proper = camOn && isProperFace(faces, video);
      const best = proper ? findMatch(faces[0].descriptor) : null;
      matchCount = best ? (best.id === lastMatchId ? matchCount + 1 : 1) : 0;
      lastMatchId = best ? best.id : null;
      if (best && matchCount >= NEED_FRAMES) {
        matchCount = 0;
        punchBusy = true;
        try {
          const photo = captureSnapshot(video, 240);
          const res = await fetch("/api/punch", {
            method: "POST",
            headers: deviceHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({ staffId: best.id, name: best.name, photo })
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && !data.skipped) {
            showPunchOverlay(best, data.type || "IN", data.time || "", data.shiftDate || "");
            await loadWorkingStaff();
          }
        } finally {
          setTimeout(() => { punchBusy = false; }, 3500);
        }
      }
    } catch (_) {}
  }
  if (ring) ring.classList.toggle("detected", proper);
  setTimeout(recognizeLoop, proper ? 250 : 600);
}

async function initPunchPage() {
  if (!document.getElementById("punchApp")) return;
  const check = await fetch("/api/device-check", { headers: deviceHeaders() });
  if (check.status === 403) {
    showPairBox();
    return;
  }
  const descRes = await fetch("/api/staff-descriptors", { headers: deviceHeaders() });
  if (descRes.ok) staffDescriptors = await descRes.json();
  await loadWorkingStaff();
  setInterval(loadWorkingStaff, 15000);
  await toggleCam();
  recognizeLoop();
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
  if (tab === "device") { loadDeviceLock(); holidays(); }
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
    alert("Invalid Admin PIN");
    return;
  }
  adminPin = candidate;
  sessionStorage.setItem(ADMIN_PIN_KEY, adminPin);
  document.getElementById("lockBox").style.display = "none";
  document.getElementById("appShell").style.display = "flex";
  document.getElementById("logoutBtn").style.display = "inline-block";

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
  const name = document.getElementById("name").value.trim();
  const designation = document.getElementById("designation").value.trim();
  const mobile = document.getElementById("mobile").value.trim();
  const statusEl = document.getElementById("enrollStatus");
  const video = document.getElementById("cam");

  if (!name) return alert("Name daalo");
  if (!camOn) await toggleCam();
  if (!modelsLoaded) await loadModels();

  const det = await faceapi
    .detectSingleFace(video, faceOptions())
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
    body: JSON.stringify({ name, designation, mobile, photo, descriptor, active: 1, weekOff: document.getElementById("weekOff").value, dutyStart: document.getElementById("dutyStart").value })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return alert(data.error || "Save failed");

  editingStaffId = null;
  document.getElementById("name").value = "";
  document.getElementById("designation").value = "";
  document.getElementById("mobile").value = "";
  if (statusEl) statusEl.textContent = data.duplicate ? "Duplicate skipped (already saved)" : "Saved successfully";
  await loadStaff();
}

async function loadStaff() {
  const body = document.getElementById("staffBody");
  if (!body) return;
  const res = await fetch("/api/staff", { headers: adminHeaders() });
  if (!res.ok) return;
  const list = await res.json();
  staffList = list;
  body.innerHTML = list.map(s => `
    <tr>
      <td><img class="thumb" src="${escHtml(s.photo || "")}" alt=""></td>
      <td>${escHtml(s.name)}</td>
      <td>${escHtml(s.designation || "-")}</td>
      <td>${escHtml(s.mobile || "-")}</td>
      <td>${s.active === 0 ? "Inactive" : "Active"}</td>
      <td>
        <button class="secondary" onclick='editStaff(${JSON.stringify(s.id)}, ${JSON.stringify(s.name)}, ${JSON.stringify(s.designation || "")}, ${JSON.stringify(s.mobile || "")})'>Edit</button>
        <button class="danger" onclick='deleteStaff(${JSON.stringify(s.id)})'>Delete</button>
      </td>
    </tr>
  `).join("");
}

function editStaff(id, name, designation, mobile) {
  editingStaffId = id;
  document.getElementById("dutyStart").value = staffList.find(s => s.id === id)?.dutyStart || "";
  document.getElementById("weekOff").value = staffList.find(s => s.id === id)?.weekOff || "";
  document.getElementById("name").value = name;
  document.getElementById("designation").value = designation;
  document.getElementById("mobile").value = mobile;
  showTab("add");
  document.getElementById("enrollStatus").textContent = `Editing ${name} — face capture karke Save karo.`;
}

async function deleteStaff(id) {
  if (!confirm("Staff ko directory se delete karna hai?")) return;
  const res = await fetch(`/api/staff/${encodeURIComponent(id)}`, {
    method: "DELETE",
    headers: adminHeaders()
  });
  if (res.ok) await loadStaff();
}

async function loadManualStaffOptions() {
  const sel = document.getElementById("manualStaff");
  if (!sel) return;
  const res = await fetch("/api/staff", { headers: adminHeaders() });
  if (!res.ok) return;
  const list = await res.json();
  sel.innerHTML = list.map(s => `<option value="${escHtml(s.id)}">${escHtml(s.name)}</option>`).join("");
}

async function manualPunch() {
  const staffId = document.getElementById("manualStaff").value;
  const date = document.getElementById("manualDate").value;
  const status = document.getElementById("manualStatus").value;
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
  currentLogsPayload = payload;
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  showToday(payload);

  if (!rows.length) {
    body.innerHTML = `<tr><td colspan="7">No punch logs found</td></tr>`;
    return;
  }

  body.innerHTML = rows.map(r => `
    <tr>
      <td>${r.in_photo ? `<img class="thumb" src="${escHtml(r.in_photo)}" alt="">` : "-"}</td>
      <td>${r.out_photo ? `<img class="thumb" src="${escHtml(r.out_photo)}" alt="">` : "-"}</td>
      <td>${escHtml(r.name)}<br><small style="color:var(--mute)">${escHtml(r.date || "")}</small></td>
      <td>${escHtml(r.in_time || "-")}</td>
      <td>${escHtml(r.out_time || "-")}</td>
      <td>${escHtml(r.status || "Absent")}${r.hours ? ` • ${r.hours}h` : ""}${r.late ? " • Late" : ""}</td>
      <td>
        <button class="danger" onclick='deleteLogRow(${JSON.stringify(r.staffId)}, ${JSON.stringify(r.date)}, ${JSON.stringify(r.id || "")})'>Delete</button>
      </td>
    </tr>
  `).join("");
}

async function deleteLogRow(staffId, date, rowId) {
  if (!confirm(`Is punch log (${date}) ko delete karna hai?`)) return;

  const res = await fetch("/api/logs/delete", {
    method: "POST",
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ staffId, date, id: rowId })
  });

  if (res.ok) {
    await loadLogs();
  } else {
    const err = await res.json().catch(() => ({}));
    alert(err.error || `Delete failed (${res.status})`);
  }
}

// ---------------- EXPORT (Excel / PDF same format) ----------------
const STATUS_CODE = { "Present": "P", "Half Day": "HD", "Absent": "A", "Week Off": "WO" };

function reportData() {
  const days = currentLogsPayload.days || [];
  const matrix = currentLogsPayload.matrix || [];
  const [y, m] = String(currentLogsPayload.month || "").split("-").map(Number);
  const monthName = new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long" });
  return {
    title: `HR Attendance — Month of ${monthName}-${y}`,
    head: ["Name", "Designation", ...days.map(d => `${Number(d.day)}\n${d.weekday}`), "Present", "Half Day", "Absent", "Week Off", "Total Payable Day", "Late"],
    rows: matrix.map(s => [
      s.name || "",
      s.designation || "-",
      ...days.map(d => {
        const c = s.cells?.[d.day] || {};
        return `${STATUS_CODE[c.status] || "A"}${c.late ? " (L)" : ""}\n${c.times?.length ? c.times.join("\n") : `${c.in_time || "-"}/${c.out_time || "-"}`}`;
      }),
      s.present ?? 0, s.halfDay ?? 0, s.absent ?? 0, s.weekOff ?? 0, s.totalDays ?? 0, s.late ?? 0
    ]),
    dayCount: days.length
  };
}

function showToday(payload) {
  const box = document.getElementById("todayBox");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata" }).format(new Date());
  if (!box || !today.startsWith(payload.month)) { if (box) box.textContent = ""; return; }
  const cells = (payload.matrix || []).map(m => m.cells?.[today.slice(8)] || {});
  const came = cells.filter(c => c.in_time && c.in_time !== "-").length;
  const off = cells.filter(c => c.status === "Week Off").length;
  box.textContent = `Aaj: Aaye ${came} • Abhi andar ${cells.filter(c => c.inside).length} • Late ${cells.filter(c => c.late).length} • Week Off ${off} • Nahi aaye ${Math.max(0, cells.length - came - off)}`;
}

function loadExcelLib() {
  if (window.ExcelJS) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://cdnjs.cloudflare.com/ajax/libs/exceljs/4.4.0/exceljs.min.js";
    s.onload = resolve;
    s.onerror = () => { s.remove(); reject(new Error("Excel library load nahi hui, internet check karo")); };
    document.head.appendChild(s);
  });
}

async function exportExcel() {
  if (!currentLogsPayload.matrix?.length) return alert("Export ke liye data nahi hai");
  try { await loadExcelLib(); } catch (e) { return alert(e.message); }
  const r = reportData();
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Attendance", { pageSetup: { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
  ws.addRow([r.title]);
  ws.mergeCells(1, 1, 1, r.head.length);
  ws.addRow(r.head);
  r.rows.forEach(row => ws.addRow(row));
  const thin = { style: "thin" };
  ws.eachRow((row, n) => {
    row.height = n === 1 ? 22 : 45;
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      const isDay = col > 2 && col <= r.dayCount + 2;
      cell.border = { top: thin, left: thin, bottom: thin, right: thin };
      cell.font = { size: n === 1 ? 14 : 9, bold: n <= 2 };
      cell.alignment = { wrapText: true, horizontal: n <= 2 || isDay ? "center" : col <= 2 ? "left" : "right", vertical: n <= 2 || isDay ? "middle" : "bottom" };
    });
  });
  ws.getCell(1, 1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFA6A6A6" } };
  r.head.forEach((h, i) => {
    ws.getColumn(i + 1).width = i === 0 ? 20 : i === 1 ? 15 : i < r.dayCount + 2 ? 11 : i === r.dayCount + 6 ? 18 : 9;
  });
  const buf = await wb.xlsx.writeBuffer();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  a.download = `attendance_${currentLogsPayload.month || "report"}.xlsx`;
  a.click();
}

function exportPdf() {
  if (!currentLogsPayload.matrix?.length) return alert("Export ke liye data nahi hai");
  const r = reportData();
  let area = document.getElementById("printArea");
  if (!area) {
    area = document.createElement("div");
    area.id = "printArea";
    document.body.appendChild(area);
  }
  const cell = (v, tag, cls = "") => `<${tag} class="${cls}">${escHtml(v).replace(/\n/g, "<br>")}</${tag}>`;
  area.innerHTML = `<table><thead>
    <tr><th class="title" colspan="${r.head.length}">${escHtml(r.title)}</th></tr>
    <tr>${r.head.map(h => cell(h, "th")).join("")}</tr></thead>
    <tbody>${r.rows.map(row => `<tr>${row.map((v, i) => cell(v, "td", i > 1 && i < r.dayCount + 2 ? "day" : "")).join("")}</tr>`).join("")}</tbody></table>`;
  window.print();
}

async function loadDeviceLock() {
  const wrap = document.getElementById("deviceLockStatus");
  if (!wrap) return;
  const res = await fetch("/api/device-lock", { headers: adminHeaders() });
  if (!res.ok) return;
  const data = await res.json();
  const devs = Array.isArray(data.allowedDevices) ? data.allowedDevices : [];
  wrap.innerHTML = `
    <div class="toolbar">
      <span class="code-pill">Code: ${escHtml(data.pairingCode || "")}</span>
      <button onclick="toggleDeviceLock(${!data.deviceLock})">${data.deviceLock ? "Disable Lock" : "Enable Lock"}</button>
      <button class="secondary" onclick="rotatePairingCode()">Rotate Code</button>
      <button onclick="pairCurrentAdminDevice()">Pair This Browser</button>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Label</th><th>Device ID</th><th>Paired At</th><th>Last Seen</th><th>Action</th></tr></thead>
        <tbody>
          ${devs.map(d => {
            const obj = typeof d === "string" ? { id: d, label: "Device" } : d;
            return `
              <tr>
                <td>${escHtml(obj.label || "Device")}</td>
                <td>${escHtml(obj.id)}</td>
                <td>${escHtml(obj.pairedAt ? new Date(obj.pairedAt).toLocaleString("en-IN") : "-")}</td>
                <td>${escHtml(obj.lastSeenAt ? new Date(obj.lastSeenAt).toLocaleString("en-IN") : "-")}</td>
                <td><button class="danger" onclick='revokeDevice(${JSON.stringify(obj.id)})'>Revoke</button></td>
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
    body: JSON.stringify({ deviceLock: nextState })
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
  const currentPin = document.getElementById("currentAdminPin").value;
  const newPin = document.getElementById("newAdminPin").value;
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
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `attendance_backup_${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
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