'use strict';
const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('wp-token') || '';
let all = [];
let current = null;

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const dur = (sec) => { const m = Math.round(sec / 60); return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`; };
const pct = (v) => (v == null ? '–' : v.toFixed(1) + '%');
const api = (p, o = {}) => fetch(p, { ...o, headers: { Authorization: 'Bearer ' + token } });

$('loginForm').addEventListener('submit', (e) => { e.preventDefault(); token = e.target.token.value; load(); });
['from', 'to'].forEach((id) => $(id).addEventListener('change', render));

async function load() {
  const r = await api('/api/admin/sessions');
  if (r.status === 401) { $('loginError').textContent = token ? 'Wrong token.' : ''; $('login').hidden = false; $('app').hidden = true; return; }
  sessionStorage.setItem('wp-token', token);
  const data = await r.json();
  all = data.sessions;
  $('retention').textContent = `Recordings are kept ${data.retentionDays} days.`;
  $('login').hidden = true; $('app').hidden = false;
  render();
}

function inRange(s) {
  const d = s.startedAt.slice(0, 10);
  return (!$('from').value || d >= $('from').value) && (!$('to').value || d <= $('to').value);
}

function render() {
  const list = all.filter(inRange);
  const people = new Map();
  for (const s of list) {
    const p = people.get(s.email) || { name: s.name, email: s.email, n: 0, recordedSec: 0, activeSec: 0, idleSec: 0, lockedSec: 0, pausedSec: 0 };
    p.n++;
    for (const k of ['recordedSec', 'activeSec', 'idleSec', 'lockedSec', 'pausedSec']) p[k] += s.kpis[k];
    people.set(s.email, p);
  }
  $('people').tBodies[0].innerHTML = [...people.values()].map((p) => {
    const measured = p.activeSec + p.idleSec + p.lockedSec;
    return `<tr><td>${esc(p.name)}<br><span class="muted">${esc(p.email)}</span></td><td>${p.n}</td><td>${dur(p.recordedSec)}</td>
      <td>${dur(p.activeSec)}</td><td>${dur(p.idleSec)}</td><td>${dur(p.lockedSec)}</td><td>${dur(p.pausedSec)}</td>
      <td>${pct(measured ? (p.activeSec / measured) * 100 : null)}</td></tr>`;
  }).join('') || '<tr><td colspan="8" class="muted">No sessions in this range.</td></tr>';

  $('sessions').tBodies[0].innerHTML = list.map((s) => `<tr>
    <td>${esc(s.name)}</td><td>${new Date(s.startedAt).toLocaleString()}</td>
    <td>${s.endedAt ? 'Finished' : 'Open'}</td><td>${dur(s.kpis.recordedSec)}</td><td>${pct(s.kpis.activeRate)}</td>
    <td>${s.tracks.webcam ? 'Yes' : 'No'}</td><td><button data-id="${s.id}">View</button></td></tr>`).join('')
    || '<tr><td colspan="7" class="muted">No sessions in this range.</td></tr>';
  $('sessions').querySelectorAll('button[data-id]').forEach((b) => b.addEventListener('click', () => open(b.dataset.id)));
}

async function open(id) {
  const s = await (await api('/api/admin/sessions/' + id)).json();
  current = s;
  $('detail').hidden = false;
  $('dTitle').textContent = `${s.name}, ${new Date(s.startedAt).toLocaleString()}`;
  const q = '?token=' + encodeURIComponent(token);
  $('dScreen').src = s.files.screen ? `/api/admin/sessions/${id}/screen.webm${q}` : '';
  $('dCamFig').hidden = !s.files.webcam;
  $('dCam').src = s.files.webcam ? `/api/admin/sessions/${id}/webcam.webm${q}` : '';

  const beats = s.events.filter((e) => e.type === 'heartbeat');
  $('timeline').innerHTML = beats.map((e) => {
    const cls = e.recording === 'paused' ? 'paused' : e.idle;
    return `<span class="${cls}" style="flex:${e.seconds}" title="${new Date(e.at).toLocaleTimeString()}: ${cls}"></span>`;
  }).join('') || '<span class="muted">No activity recorded.</span>';

  const c = s.consent;
  $('consent').innerHTML = [
    ['Accepted', new Date(c.acceptedAt).toLocaleString()], ['Notice version', c.noticeVersion],
    ['Notice SHA-256', `<code>${esc(c.noticeSha256)}</code>`], ['Webcam consented', c.webcamConsented ? 'Yes' : 'No'],
    ['Browser', esc(c.userAgent)],
  ].map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
  $('detail').scrollIntoView({ behavior: 'smooth' });
}

$('dClose').addEventListener('click', () => { $('detail').hidden = true; $('dScreen').src = ''; $('dCam').src = ''; });
$('dDelete').addEventListener('click', async () => {
  if (!current || !confirm(`Delete ${current.name}'s session and its recordings? This cannot be undone.`)) return;
  await api('/api/admin/sessions/' + current.id, { method: 'DELETE' });
  $('dClose').click();
  load();
});

load();
