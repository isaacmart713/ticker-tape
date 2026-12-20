'use strict';
// WorkPulse: consent-based screen + webcam recording with work-time KPIs.
// Zero dependencies. Run: ADMIN_TOKEN=... node server.js

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8080);
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS || 30);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const HEARTBEAT_SECONDS = 30;
const MAX_CHUNK_BYTES = 50 * 1024 * 1024;
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');

// The notice employees agree to. Its version and hash are stored with each
// consent record, so you can prove which wording someone accepted.
const NOTICE = {
  version: '2026-12-01',
  text: [
    'While you have recording switched on, this tool records your screen and, if you choose, your webcam.',
    'It also notes whether your computer is active or idle (no keyboard or mouse input for 60 seconds).',
    'Recordings and activity data are used only to measure work-time KPIs and are viewable by authorised managers.',
    `Recordings are deleted automatically after ${RETENTION_DAYS} days.`,
    'You can pause or stop recording at any time; paused time is logged as paused, not recorded.',
    'Your browser shows when your screen and camera are being captured. Nothing is recorded when this page is closed.',
  ].join('\n'),
};
NOTICE.sha256 = crypto.createHash('sha256').update(NOTICE.text).digest('hex');

fs.mkdirSync(SESSIONS_DIR, { recursive: true });

// ---------- helpers ----------
const ID_RE = /^[a-f0-9]{32}$/;
const TRACKS = new Set(['screen', 'webcam']);

function send(res, status, body, headers = {}) {
  const isBuf = Buffer.isBuffer(body);
  const payload = isBuf || typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': isBuf ? 'application/octet-stream' : typeof body === 'string' ? 'text/plain' : 'application/json',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req, 64 * 1024);
  try { return JSON.parse(buf.toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function isAdmin(req, url) {
  if (!ADMIN_TOKEN) return false;
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token') || '';
  return safeEqual(token, ADMIN_TOKEN);
}

const sessionDir = (id) => path.join(SESSIONS_DIR, id);
const metaPath = (id) => path.join(sessionDir(id), 'meta.json');
const eventsPath = (id) => path.join(sessionDir(id), 'events.jsonl');

function loadMeta(id) {
  if (!ID_RE.test(id)) return null;
  try { return JSON.parse(fs.readFileSync(metaPath(id), 'utf8')); } catch { return null; }
}
function saveMeta(meta) {
  fs.writeFileSync(metaPath(meta.id), JSON.stringify(meta, null, 2));
}
function loadEvents(id) {
  try {
    return fs.readFileSync(eventsPath(id), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

function cleanStr(v, max = 120) {
  return String(v ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, max);
}

// Each employee session gets a secret upload key; only that browser can add to it.
function checkSessionKey(req, meta) {
  if (!meta) return false;
  const hash = crypto.createHash('sha256').update(String(req.headers['x-session-key'] || '')).digest('hex');
  return safeEqual(hash, meta.keyHash);
}

// ---------- KPIs ----------
// Heartbeats arrive every HEARTBEAT_SECONDS with the state over that interval.
function computeKpis(meta, events) {
  const k = { recordedSec: 0, activeSec: 0, idleSec: 0, lockedSec: 0, pausedSec: 0, unknownSec: 0 };
  for (const e of events) {
    if (e.type !== 'heartbeat') continue;
    const s = Math.max(0, Math.min(Number(e.seconds) || 0, HEARTBEAT_SECONDS * 2));
    if (e.recording === 'paused') { k.pausedSec += s; continue; }
    k.recordedSec += s;
    if (e.idle === 'active') k.activeSec += s;
    else if (e.idle === 'idle') k.idleSec += s;
    else if (e.idle === 'locked') k.lockedSec += s;
    else k.unknownSec += s;
  }
  const measured = k.activeSec + k.idleSec + k.lockedSec;
  k.activeRate = measured ? Math.round((k.activeSec / measured) * 1000) / 10 : null;
  k.pauses = events.filter((e) => e.type === 'pause').length;
  return k;
}

function summary(meta) {
  const events = loadEvents(meta.id);
  const files = {};
  for (const t of TRACKS) {
    try { files[t] = fs.statSync(path.join(sessionDir(meta.id), `${t}.webm`)).size; } catch {}
  }
  const { keyHash, ...pub } = meta;
  return { ...pub, kpis: computeKpis(meta, events), files };
}

function listSessions() {
  return fs.readdirSync(SESSIONS_DIR).filter((d) => ID_RE.test(d)).map(loadMeta).filter(Boolean)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

// ---------- retention ----------
function purgeOld() {
  const cutoff = Date.now() - RETENTION_DAYS * 86400e3;
  for (const m of listSessions()) {
    const last = Date.parse(m.endedAt || m.lastSeenAt || m.startedAt);
    if (last < cutoff) fs.rmSync(sessionDir(m.id), { recursive: true, force: true });
  }
}

// ---------- routes ----------
async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const m = (re) => p.match(re);
  let r;

  if (req.method === 'GET' && p === '/api/notice') return send(res, 200, NOTICE);

  // Employee: start a session. Requires explicit consent.
  if (req.method === 'POST' && p === '/api/sessions') {
    const b = await readJson(req);
    const name = cleanStr(b.name), email = cleanStr(b.email, 200).toLowerCase();
    if (!name || !email) return send(res, 400, { error: 'Name and email are required.' });
    if (b.consent !== true || b.noticeSha256 !== NOTICE.sha256) {
      return send(res, 400, { error: 'You must read and accept the current notice before recording.' });
    }
    const id = crypto.randomBytes(16).toString('hex');
    const key = crypto.randomBytes(24).toString('hex');
    const now = new Date().toISOString();
    fs.mkdirSync(sessionDir(id), { recursive: true });
    const meta = {
      id, name, email, startedAt: now, lastSeenAt: now, endedAt: null,
      tracks: { screen: true, webcam: b.webcam === true },
      consent: {
        acceptedAt: now, noticeVersion: NOTICE.version, noticeSha256: NOTICE.sha256,
        webcamConsented: b.webcam === true, userAgent: cleanStr(req.headers['user-agent'], 300),
      },
      keyHash: crypto.createHash('sha256').update(key).digest('hex'),
    };
    saveMeta(meta);
    return send(res, 201, { id, key, heartbeatSeconds: HEARTBEAT_SECONDS });
  }

  // Employee: upload a recording chunk.
  if (req.method === 'POST' && (r = m(/^\/api\/sessions\/([a-f0-9]{32})\/chunk\/(screen|webcam)$/))) {
    const meta = loadMeta(r[1]);
    if (!checkSessionKey(req, meta)) return send(res, 403, { error: 'Forbidden' });
    if (meta.endedAt) return send(res, 409, { error: 'Session has ended' });
    if (!meta.tracks[r[2]]) return send(res, 400, { error: 'Track not consented' });
    const buf = await readBody(req, MAX_CHUNK_BYTES);
    fs.appendFileSync(path.join(sessionDir(meta.id), `${r[2]}.webm`), buf);
    meta.lastSeenAt = new Date().toISOString();
    saveMeta(meta);
    return send(res, 204, '');
  }

  // Employee: activity events (heartbeat / pause / resume / stop).
  if (req.method === 'POST' && (r = m(/^\/api\/sessions\/([a-f0-9]{32})\/events$/))) {
    const meta = loadMeta(r[1]);
    if (!checkSessionKey(req, meta)) return send(res, 403, { error: 'Forbidden' });
    if (meta.endedAt) return send(res, 409, { error: 'Session has ended' });
    const b = await readJson(req);
    const type = ['heartbeat', 'pause', 'resume', 'stop'].includes(b.type) ? b.type : null;
    if (!type) return send(res, 400, { error: 'Unknown event type' });
    const ev = { type, at: new Date().toISOString() };
    if (type === 'heartbeat') {
      ev.seconds = Math.max(0, Math.min(Number(b.seconds) || 0, HEARTBEAT_SECONDS * 2));
      ev.recording = b.recording === 'paused' ? 'paused' : 'recording';
      ev.idle = ['active', 'idle', 'locked'].includes(b.idle) ? b.idle : 'unknown';
    }
    fs.appendFileSync(eventsPath(meta.id), JSON.stringify(ev) + '\n');
    meta.lastSeenAt = ev.at;
    if (type === 'stop') meta.endedAt = ev.at;
    saveMeta(meta);
    return send(res, 204, '');
  }

  // ----- Admin -----
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req, url)) return send(res, 401, { error: 'Admin token required' });

    if (req.method === 'GET' && p === '/api/admin/sessions') {
      return send(res, 200, { retentionDays: RETENTION_DAYS, sessions: listSessions().map(summary) });
    }
    if (req.method === 'GET' && (r = m(/^\/api\/admin\/sessions\/([a-f0-9]{32})$/))) {
      const meta = loadMeta(r[1]);
      if (!meta) return send(res, 404, { error: 'Not found' });
      return send(res, 200, { ...summary(meta), events: loadEvents(meta.id) });
    }
    if (req.method === 'GET' && (r = m(/^\/api\/admin\/sessions\/([a-f0-9]{32})\/(screen|webcam)\.webm$/))) {
      const file = path.join(sessionDir(r[1]), `${r[2]}.webm`);
      if (!loadMeta(r[1]) || !fs.existsSync(file)) return send(res, 404, { error: 'Not found' });
      return streamFile(req, res, file, 'video/webm');
    }
    if (req.method === 'DELETE' && (r = m(/^\/api\/admin\/sessions\/([a-f0-9]{32})$/))) {
      if (!loadMeta(r[1])) return send(res, 404, { error: 'Not found' });
      fs.rmSync(sessionDir(r[1]), { recursive: true, force: true });
      return send(res, 204, '');
    }
    return send(res, 404, { error: 'Not found' });
  }

  // ----- Static -----
  if (req.method === 'GET') {
    const rel = p === '/' ? 'agent.html' : p === '/dashboard' ? 'dashboard.html' : p.slice(1);
    const file = path.join(PUBLIC_DIR, path.normalize(rel));
    if (file.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      const type = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' }[path.extname(file)] || 'application/octet-stream';
      return send(res, 200, fs.readFileSync(file), { 'Content-Type': type });
    }
  }
  return send(res, 404, { error: 'Not found' });
}

// Supports Range requests so the dashboard video player can seek.
function streamFile(req, res, file, type) {
  const size = fs.statSync(file).size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range) {
    let start = range[1] ? Number(range[1]) : size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : size - 1;
    start = Math.max(0, start); end = Math.min(end, size - 1);
    if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { 'Content-Type': type, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Length': size });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'Server error' });
    if (!err.status) console.error(err);
  });
});

if (require.main === module) {
  if (!ADMIN_TOKEN) console.warn('WARNING: ADMIN_TOKEN is not set, so the manager dashboard is disabled.');
  purgeOld();
  setInterval(purgeOld, 3600e3).unref();
  server.listen(PORT, () => {
    console.log(`WorkPulse on http://localhost:${PORT}  (employee page: /   manager dashboard: /dashboard)`);
    console.log(`Data: ${DATA_DIR}   Retention: ${RETENTION_DAYS} days`);
  });
}

module.exports = { server, computeKpis, NOTICE, purgeOld };
