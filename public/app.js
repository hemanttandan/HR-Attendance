const MODEL_URL = "https://justadudewhohacks.github.io/face-api.js/models";
let pin = "";
let modelsReady = false;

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
  if (!video) return;
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: false });
  video.srcObject = stream;
  await video.play();
}

async function getDescriptor() {
  const video = document.getElementById("cam");
  const det = await faceapi.detectSingleFace(video, new faceapi.TinyFaceDetectorOptions()).withFaceLandmarks().withFaceDescriptor();
  return det ? Array.from(det.descriptor) : null;
}

window.unlock = async function () {
  pin = document.getElementById("pin").value;
  const res = await fetch("/api/logs", { headers: { "x-admin-pin": pin } });
  if (!res.ok) return alert("Wrong PIN");
  document.getElementById("panel").style.display = "block";
  await initModels();
  await startCam();
  loadLogs();
};

window.enroll = async function () {
  const name = document.getElementById("name").value.trim();
  const descriptor = await getDescriptor();
  if (!name || !descriptor) return alert("Name aur face dono chahiye");
  const res = await fetch("/api/staff", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-admin-pin": pin },
    body: JSON.stringify({ name, descriptor })
  });
  alert(res.ok ? "Saved" : "Error");
};

window.loadLogs = async function () {
  const res = await fetch("/api/logs", { headers: { "x-admin-pin": pin } });
  const rows = await res.json();
  document.getElementById("logs").textContent = JSON.stringify(rows, null, 2);
};

window.exportCsv = async function () {
  const res = await fetch("/api/export.csv", { headers: { "x-admin-pin": pin } });
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "attendance.csv";
  a.click();
};

(async function () {
  if (!document.getElementById("pin")) {
    const status = document.getElementById("status");
    await initModels();
    await startCam();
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
        const r = await fetch("/api/punch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ staffId: best.s.id, name: best.s.name })
        });
        const out = await r.json();
        status.textContent = `${best.s.name}: ${out.type} (${out.status})`;
      }
    }, 2000);
  }
})();
