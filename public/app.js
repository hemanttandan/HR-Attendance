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
  playTune(type);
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
  for (const t of ["add", "dir", "logs", "report", "device"]) {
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
  if (tab === "report") {
    const m = document.getElementById("reportMonth");
    m.value = document.getElementById("monthPicker").value || new Date().toISOString().slice(0, 7);
    reportMonth(m.value);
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
  location.href = "/"; // face punch screen par wapas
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
    body: JSON.stringify({ name, designation, mobile, photo, descriptor, active: 1, ...payForm(), weekOff: document.getElementById("weekOff").value, dutyStart: document.getElementById("dutyStart").value })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) return alert(data.error || "Save failed");

  editingStaffId = null;
  fillPay({});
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
      <td><button style="background:${s.active === 0 ? "#b3261e" : "#0f7a52"};color:#fff" onclick='toggleStaff(${JSON.stringify(s.id)}, ${s.active === 0})'>${s.active === 0 ? "Inactive" : "Active"}</button></td>
      <td>
        <button class="secondary" onclick='editStaff(${JSON.stringify(s.id)}, ${JSON.stringify(s.name)}, ${JSON.stringify(s.designation || "")}, ${JSON.stringify(s.mobile || "")})'>Edit</button>
        <button class="danger" onclick='deleteStaff(${JSON.stringify(s.id)})'>Delete</button>
      </td>
    </tr>
  `).join("");
}

function editStaff(id, name, designation, mobile) {
  editingStaffId = id;
  fillPay(staffList.find(s => s.id === id) || {});
  document.getElementById("dutyStart").value = staffList.find(s => s.id === id)?.dutyStart || "";
  document.getElementById("weekOff").value = staffList.find(s => s.id === id)?.weekOff || "";
  document.getElementById("name").value = name;
  document.getElementById("designation").value = designation;
  document.getElementById("mobile").value = mobile;
  showTab("add");
  document.getElementById("enrollStatus").textContent = `Editing ${name} — face capture karke Save karo.`;
}

async function toggleStaff(id, active) {
  if (!confirm(active ? "Staff ko Active karna hai?" : "Staff ko Inactive karna hai?")) return;
  const res = await fetch(`/api/staff/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ active })
  });
  if (!res.ok) return alert("Status save nahi hua");
  await loadStaff();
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
  if (payload.matrix) payload.matrix = payload.matrix.filter(m => m.active !== 0 || m.present || m.halfDay);
  currentLogsPayload = payload;
  if (document.getElementById("salaryBox")?.innerHTML) showSalary();
  if (document.getElementById("attBox")?.innerHTML) showAttendance();
  const rows = Array.isArray(payload.rows) ? payload.rows : [];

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
      <td>${escHtml(r.status || "Absent")}${r.hours ? ` • ${r.hours}h` : ""}</td>
      <td>
        <button class="secondary" onclick='editTime(${JSON.stringify(r.staffId)}, ${JSON.stringify(r.date)}, ${JSON.stringify(r.in_time || "")}, ${JSON.stringify(r.out_time || "")})'>Edit Time</button>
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
    head: ["Name", "Designation", ...days.map(d => `${Number(d.day)}\n${d.weekday}`), "Present", "Half Day", "Absent", "Week Off", "Total Payable Day"],
    rows: matrix.map(s => [
      s.name || "",
      s.designation || "-",
      ...days.map(d => {
        const c = s.cells?.[d.day] || {};
        return `${STATUS_CODE[c.status] || "A"}\n${c.times?.length ? c.times.join("\n") : `${c.in_time || "-"}/${c.out_time || "-"}`}`;
      }),
      s.present ?? 0, s.halfDay ?? 0, s.absent ?? 0, s.weekOff ?? 0, s.totalDays ?? 0
    ]),
    dayCount: days.length
  };
}


const SAL_HEAD = ["Sr", "Employee Name", "UAN", "IP Number", "Days", "Basic+DA", "Allowance", "Total Earned", "PF E'e\n@12%", "ESIC E'e\n@0.75%", "Net Payable", "Remarks"];

function salaryRows() {
  const base = (currentLogsPayload.days || []).length; // mahine ke din
  return (currentLogsPayload.matrix || []).map(m => {
    const f = base ? Math.min(1, m.totalDays / base) : 0;
    const split = m.pf || m.esic; // PF/ESIC band ho to poora paisa Basic me
    const basicE = Math.round((split ? m.basic : m.basic + m.allowance) * f);
    const allowE = split ? Math.round(m.allowance * f) : 0;
    const pfAmt = m.pf ? Math.round(basicE * 0.12) : 0;
    const esicAmt = m.esic ? Math.ceil(basicE * 0.0075 - 1e-9) : 0;
    return { ...m, basicE, allowE, total: basicE + allowE, pfAmt, esicAmt, net: basicE + allowE - pfAmt - esicAmt };
  });
}

function salaryTable() {
  const rows = salaryRows();
  const [y, m] = currentLogsPayload.month.split("-").map(Number);
  const title = `HR Salary Sheet — Month of ${new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long" })}-${y}`;
  const body = rows.map((r, i) => [i + 1, r.name, r.uan, r.ip, r.totalDays, r.basicE, r.allowE, r.total, r.pfAmt, r.esicAmt, r.net, ""]);
  const sum = k => rows.reduce((t, r) => t + r[k], 0);
  const total = ["Subtotal A", "", "", "", "", sum("basicE"), sum("allowE"), sum("total"), sum("pfAmt"), sum("esicAmt"), sum("net"), ""];
  return { title, body, total };
}

function showSalary() {
  const t = salaryTable();
  const money = v => Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2 });
  const cell = (v, tag = "td", span = 1, align = "left") => `<${tag} colspan="${span}" style="display:table-cell;white-space:pre-line;text-align:${align}">${escHtml(v)}</${tag}>`;
  const row = cells => `<tr style="display:table-row">${cells}</tr>`;
  const val = (v, i) => cell(i >= 5 && i <= 10 ? money(v) : v, "td", 1, i >= 4 && i <= 10 ? "right" : "left");
  document.getElementById("salaryBox").innerHTML = `<h3 style="text-align:center">${escHtml(t.title)}</h3>
    <div class="table-wrap"><table style="display:table">
    <thead style="display:table-header-group">${row(SAL_HEAD.map(h => cell(h, "th")).join(""))}</thead>
    <tbody style="display:table-row-group">
    ${t.body.map(r => row(r.map(val).join(""))).join("")}
    ${row(cell("Subtotal A", "th", 5, "right") + t.total.slice(5).map((v, i) => val(v, i + 5)).join(""))}
    </tbody></table></div>
    <div class="toolbar"><button onclick="exportSalary()">Salary Excel</button><button class="secondary" onclick="exportSalaryPdf()">Salary PDF</button></div>`;
}

async function exportSalary() {
  try { await loadExcelLib(); } catch (e) { return alert(e.message); }
  const t = salaryTable();
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Salary", { pageSetup: { paperSize: 9, orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 } });
  [[t.title], SAL_HEAD, [], ...t.body, t.total].forEach(r => ws.addRow(r));
  const last = ws.rowCount;
  ws.mergeCells("A1:L1");
  ws.mergeCells("A3:L3");
  ws.mergeCells(`A${last}:E${last}`);
  const thin = { style: "thin" };
  const fill = argb => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
  for (let n = 1; n <= last; n++) {
    for (let c = 1; c <= 12; c++) {
      const cell = ws.getCell(n, c);
      cell.border = { top: thin, left: thin, bottom: thin, right: thin };
      cell.font = { size: n === 1 ? 14 : 10, bold: n <= 2 || n === last };
      cell.alignment = { vertical: "middle", wrapText: true, horizontal: n <= 2 || c === 1 ? "center" : (n === last && c <= 5) || c >= 5 && c <= 11 ? "right" : "left" };
      if (n === 2) cell.fill = fill("FFADB9CA");
      if (n === 3 || n === last) cell.fill = fill("FFB4C0AC");
      if (n > 3 && c >= 6 && c <= 11) cell.numFmt = "[>=100000]##\\,##\\,##0.00;##,##0.00";
    }
  }
  ws.getRow(1).height = 24;
  ws.getRow(2).height = 34;
  [5, 24, 16, 13, 7, 13, 12, 14, 11, 11, 13, 16].forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([await wb.xlsx.writeBuffer()]));
  a.download = `${fileName("Salary")}.xlsx`;
  a.click();
}

function exportSalaryPdf() {
  const t = salaryTable();
  let area = document.getElementById("printArea");
  if (!area) {
    area = document.createElement("div");
    area.id = "printArea";
    document.body.appendChild(area);
  }
  const money = v => Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2 });
  const td = (v, i) => `<td class="${i >= 4 && i <= 10 ? "r" : "l"}">${escHtml(i >= 5 && i <= 10 ? money(v) : v)}</td>`;
  area.innerHTML = `<table class="sal"><thead><tr><th class="title" colspan="12">${escHtml(t.title)}</th></tr>
    <tr>${SAL_HEAD.map(h => `<th class="h">${escHtml(h).replace("\n", "<br>")}</th>`).join("")}</tr></thead>
    <tbody><tr><td class="band" colspan="12">&nbsp;</td></tr>${t.body.map(r => `<tr>${r.map(td).join("")}</tr>`).join("")}
    <tr class="sub"><td class="r" colspan="5">Subtotal A</td>${t.total.slice(5).map((v, i) => td(v, i + 5)).join("")}</tr></tbody></table>`;
  printAs("Salary");
}

// punch tune: IN upar chadhti, OUT neeche utarti
let audioCtx = null;
document.addEventListener("pointerdown", () => { audioCtx ||= new AudioContext(); audioCtx.resume(); });
function playTune(type) {
  audioCtx ||= new AudioContext();
  audioCtx.resume();
  const notes = type === "OUT" ? [1047, 784, 523] : [523, 784, 1047, 1319];
  notes.forEach((freq, i) => {
    const t = audioCtx.currentTime + i * 0.11;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = "triangle";
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.4, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(t);
    osc.stop(t + 0.5);
  });
}

const PAY_TEXT = ["uan", "ip", "basic", "allowance"];
function payForm() {
  return {
    ...Object.fromEntries(PAY_TEXT.map(k => [k, document.getElementById(k).value])),
    pf: document.getElementById("pf").checked,
    esic: document.getElementById("esic").checked
  };
}
function fillPay(s) {
  PAY_TEXT.forEach(k => { document.getElementById(k).value = s[k] || (k === "basic" && s.salary) || ""; });
  document.getElementById("pf").checked = Boolean(s.pf);
  document.getElementById("esic").checked = Boolean(s.esic);
}

async function saveDetails() {
  if (!editingStaffId) return alert("Pehle Staff Directory me Edit dabao");
  const val = id => document.getElementById(id).value;
  const res = await fetch(`/api/staff/${encodeURIComponent(editingStaffId)}`, {
    method: "PUT",
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ name: val("name"), designation: val("designation"), mobile: val("mobile"), weekOff: val("weekOff"), dutyStart: val("dutyStart"), ...payForm() })
  });
  if (!res.ok) return alert("Save failed");
  editingStaffId = null;
  ["name", "designation", "mobile"].forEach(id => { document.getElementById(id).value = ""; });
  fillPay({});
  document.getElementById("enrollStatus").textContent = "Details saved";
}

async function reportMonth(value) {
  document.getElementById("monthPicker").value = value;
  document.getElementById("dateFilter").value = "";
  await loadLogs();
}

function showAttendance() {
  const r = reportData();
  const tr = (cells, tag) => `<tr style="display:table-row">${cells.map(v => `<${tag} style="display:table-cell;white-space:pre-line">${escHtml(v)}</${tag}>`).join("")}</tr>`;
  document.getElementById("attBox").innerHTML = `<h3 style="text-align:center">${escHtml(r.title)}</h3>
    <div class="table-wrap"><table style="display:table">
    <thead style="display:table-header-group">${tr(r.head, "th")}</thead>
    <tbody style="display:table-row-group">${r.rows.map(row => tr(row, "td")).join("")}</tbody></table></div>
    <div class="toolbar"><button onclick="exportExcel()">Attendance Excel</button><button class="secondary" onclick="exportPdf()">Attendance PDF</button></div>`;
}

function fileName(kind) {
  const [y, m] = currentLogsPayload.month.split("-").map(Number);
  return `${kind} month of ${new Date(y, m - 1, 1).toLocaleString("en-US", { month: "long" })}-${y}`;
}

// PDF save karte waqt browser page title ko hi file name banata hai
function printAs(kind) {
  const old = document.title;
  document.title = fileName(kind);
  window.addEventListener("afterprint", () => { document.title = old; }, { once: true });
  window.print();
}

// Sheet ya kisi aur phone se hua badlav admin me apne aap dikhe
setInterval(async () => {
  if (!adminPin || document.hidden || !document.getElementById("appShell")) return;
  if (["INPUT", "SELECT"].includes(document.activeElement?.tagName)) return; // likhte waqt refresh nahi
  const shown = id => document.getElementById(id)?.style.display === "block";
  const wraps = () => [...document.querySelectorAll(".table-wrap")];
  const scroll = wraps().map(w => w.scrollLeft);
  if (shown("tab-logs") || shown("tab-report")) await loadLogs();
  else if (shown("tab-dir")) await loadStaff();
  else if (shown("tab-device")) await loadDeviceLock(); // naya pairing code dikhe
  wraps().forEach((w, i) => { w.scrollLeft = scroll[i] || 0; });
}, 10000);

async function editTime(staffId, date, inOld, outOld) {
  const clean = t => (t === "-" ? "" : t);
  const inTime = prompt(`${date} - IN time (24 ghante, jaise 09:30)`, clean(inOld));
  if (inTime === null) return;
  const outTime = prompt("OUT time (jaise 18:00). OUT nahi hua to khali chhodo", clean(outOld));
  if (outTime === null) return;
  const res = await fetch("/api/logs/edit", {
    method: "POST",
    headers: adminHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ staffId, date, inTime: inTime.trim().padStart(5, "0"), outTime: outTime.trim() && outTime.trim().padStart(5, "0") })
  });
  if (!res.ok) return alert((await res.json().catch(() => ({}))).error || "Time save nahi hua");
  await loadLogs();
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
  a.download = `${fileName("Attendance")}.xlsx`;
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
  printAs("Attendance");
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

async function sheetSync() {
  const msg = document.getElementById("backupMsg");
  msg.textContent = "Google Sheet update ho rahi hai...";
  const res = await fetch("/api/sheet-sync", { method: "POST", headers: adminHeaders() });
  const data = await res.json().catch(() => ({}));
  msg.textContent = res.ok ? "Google Sheet update ho gayi" : (data.error || "Sync fail");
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