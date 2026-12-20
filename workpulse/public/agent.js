'use strict';
// Employee-side recorder. Uses browser capture APIs, so the browser itself asks
// the employee for permission and shows its own "sharing screen/camera" indicator.

const $ = (id) => document.getElementById(id);
const CHUNK_MS = 10000;
let notice, session, streams = {}, recorders = {}, idleDetector = null;
let idleState = 'unknown', paused = false, startedAt = 0, lastBeat = 0, beatTimer, clockTimer;
const uploadQueue = [];
let uploading = false;

fetch('/api/notice').then((r) => r.json()).then((n) => { notice = n; $('notice').textContent = n.text; });
$('startForm').webcam.addEventListener('change', (e) => { $('camWord').textContent = e.target.checked ? ' and webcam' : ''; });

function api(path, opts = {}) {
  return fetch(path, { ...opts, headers: { 'X-Session-Key': session?.key || '', ...(opts.headers || {}) } });
}

$('startForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  $('setupError').textContent = '';
  const wantCam = f.webcam.checked;
  try {
    // Ask for capture first, so nothing is registered if the employee declines in the browser prompt.
    streams.screen = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 5 }, audio: false });
    if (wantCam) streams.webcam = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 360, frameRate: 10 }, audio: false });
  } catch (err) {
    stopStreams();
    $('setupError').textContent = 'Recording needs your permission in the browser prompt. ' + (err.message || '');
    return;
  }
  const res = await fetch('/api/sessions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: f.name.value, email: f.email.value, webcam: wantCam, consent: f.consent.checked, noticeSha256: notice.sha256 }),
  });
  const body = await res.json();
  if (!res.ok) { stopStreams(); $('setupError').textContent = body.error; return; }
  session = body;
  await startIdleDetection();
  begin();
});

async function startIdleDetection() {
  // Idle Detection API (Chromium): reports system-wide active/idle/locked, after its own permission prompt.
  if (!('IdleDetector' in window)) { $('idleNote').textContent = 'Activity detection is not supported in this browser; only recorded time is measured.'; return; }
  try {
    if ((await IdleDetector.requestPermission()) !== 'granted') throw new Error('denied');
    idleDetector = new IdleDetector();
    idleDetector.addEventListener('change', () => {
      idleState = idleDetector.screenState === 'locked' ? 'locked' : idleDetector.userState;
    });
    await idleDetector.start({ threshold: 60000 });
    idleState = 'active';
    $('idleNote').textContent = 'Activity detection is on (idle after 60 seconds without input).';
  } catch {
    $('idleNote').textContent = 'Activity detection was not allowed; only recorded time is measured.';
  }
}

function begin() {
  $('setup').hidden = true; $('live').hidden = false;
  $('screenPreview').srcObject = streams.screen; $('screenPreview').play();
  if (streams.webcam) { $('camFig').hidden = false; $('camPreview').srcObject = streams.webcam; $('camPreview').play(); }
  const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((t) => MediaRecorder.isTypeSupported(t));
  for (const [track, stream] of Object.entries(streams)) {
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: track === 'screen' ? 600000 : 300000 });
    rec.ondataavailable = (ev) => { if (ev.data.size) enqueue(track, ev.data); };
    rec.start(CHUNK_MS);
    recorders[track] = rec;
    // If the employee ends sharing from the browser's own control, finish the session.
    stream.getVideoTracks()[0].addEventListener('ended', () => finish());
  }
  startedAt = lastBeat = Date.now();
  beatTimer = setInterval(heartbeat, session.heartbeatSeconds * 1000);
  clockTimer = setInterval(updateClock, 1000);
  updateClock();
}

function enqueue(track, blob) { uploadQueue.push({ track, blob }); drain(); }
async function drain() {
  if (uploading) return;
  uploading = true;
  while (uploadQueue.length) {
    const { track, blob } = uploadQueue[0];
    try {
      const r = await api(`/api/sessions/${session.id}/chunk/${track}`, { method: 'POST', body: blob });
      if (!r.ok && r.status !== 409) throw new Error('Upload failed (' + r.status + ')');
      uploadQueue.shift();
      $('liveError').textContent = '';
    } catch (err) {
      $('liveError').textContent = err.message + '; retrying…';
      await new Promise((ok) => setTimeout(ok, 5000));
    }
  }
  uploading = false;
}

function heartbeat() {
  const now = Date.now();
  const seconds = Math.round((now - lastBeat) / 1000);
  lastBeat = now;
  return api(`/api/sessions/${session.id}/events`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
    body: JSON.stringify({ type: 'heartbeat', seconds, recording: paused ? 'paused' : 'recording', idle: idleState }),
  }).catch(() => {});
}
function sendEvent(type) {
  return api(`/api/sessions/${session.id}/events`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true, body: JSON.stringify({ type }),
  }).catch(() => {});
}

$('pauseBtn').addEventListener('click', async () => {
  await heartbeat(); // close out the interval in its current state
  paused = !paused;
  for (const r of Object.values(recorders)) paused ? r.pause() : r.resume();
  sendEvent(paused ? 'pause' : 'resume');
  $('pauseBtn').textContent = paused ? 'Resume' : 'Pause';
  $('dot').className = 'dot ' + (paused ? 'paused' : 'rec');
  $('statusText').textContent = paused ? 'Paused (nothing is being recorded)' : 'Recording';
});
$('stopBtn').addEventListener('click', () => finish());

let finishing = false;
async function finish() {
  if (finishing || !session) return;
  finishing = true;
  clearInterval(beatTimer); clearInterval(clockTimer);
  await heartbeat();
  await Promise.all(Object.values(recorders).map((r) => new Promise((ok) => {
    if (r.state === 'inactive') return ok();
    r.addEventListener('stop', ok, { once: true }); r.stop();
  })));
  stopStreams();
  while (uploadQueue.length || uploading) await new Promise((ok) => setTimeout(ok, 300));
  await sendEvent('stop');
  $('live').hidden = true; $('done').hidden = false;
}

function stopStreams() { for (const s of Object.values(streams)) s.getTracks().forEach((t) => t.stop()); streams = {}; }

function updateClock() {
  const s = Math.floor((Date.now() - startedAt) / 1000);
  $('elapsed').textContent = `${Math.floor(s / 3600)}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m since start`;
}

window.addEventListener('beforeunload', (e) => {
  if (session && !finishing) { heartbeat(); e.preventDefault(); e.returnValue = ''; }
});
