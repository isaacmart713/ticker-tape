'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wp-'));
process.env.ADMIN_TOKEN = 'secret';
const { server, NOTICE } = require('../server');
let base;
before(() => new Promise((ok) => server.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; ok(); })));
after(() => { server.close(); fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); });

const post = (p, body, headers = {}) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: typeof body === 'string' || body instanceof Buffer ? body : JSON.stringify(body) });
const admin = (p, o = {}) => fetch(base + p, { ...o, headers: { Authorization: 'Bearer secret' } });

test('refuses to start without consent to the current notice', async () => {
  assert.equal((await post('/api/sessions', { name: 'A', email: 'a@x.co', consent: false, noticeSha256: NOTICE.sha256 })).status, 400);
  assert.equal((await post('/api/sessions', { name: 'A', email: 'a@x.co', consent: true, noticeSha256: 'old' })).status, 400);
});

test('full session: chunks, heartbeats, KPIs, playback, delete', async () => {
  const r = await post('/api/sessions', { name: 'Ana', email: 'ana@x.co', consent: true, webcam: false, noticeSha256: NOTICE.sha256 });
  assert.equal(r.status, 201);
  const { id, key } = await r.json();
  const H = { 'X-Session-Key': key };

  assert.equal((await post(`/api/sessions/${id}/chunk/screen`, Buffer.from('abc'), { 'X-Session-Key': 'wrong' })).status, 403);
  assert.equal((await post(`/api/sessions/${id}/chunk/webcam`, Buffer.from('x'), H)).status, 400, 'webcam not consented');
  assert.equal((await post(`/api/sessions/${id}/chunk/screen`, Buffer.from('abc'), H)).status, 204);
  assert.equal((await post(`/api/sessions/${id}/chunk/screen`, Buffer.from('def'), H)).status, 204);

  for (const [recording, idle] of [['recording', 'active'], ['recording', 'active'], ['recording', 'idle'], ['paused', 'active']]) {
    assert.equal((await post(`/api/sessions/${id}/events`, { type: 'heartbeat', seconds: 30, recording, idle }, H)).status, 204);
  }
  await post(`/api/sessions/${id}/events`, { type: 'pause' }, H);
  await post(`/api/sessions/${id}/events`, { type: 'stop' }, H);
  assert.equal((await post(`/api/sessions/${id}/chunk/screen`, Buffer.from('z'), H)).status, 409);

  assert.equal((await fetch(base + '/api/admin/sessions')).status, 401);
  const list = await (await admin('/api/admin/sessions')).json();
  const s = list.sessions.find((x) => x.id === id);
  assert.equal(s.keyHash, undefined);
  assert.deepEqual([s.kpis.recordedSec, s.kpis.activeSec, s.kpis.idleSec, s.kpis.pausedSec, s.kpis.activeRate, s.kpis.pauses], [90, 60, 30, 30, 66.7, 1]);
  assert.ok(s.endedAt);

  const v = await fetch(`${base}/api/admin/sessions/${id}/screen.webm?token=secret`, { headers: { Range: 'bytes=1-3' } });
  assert.equal(v.status, 206);
  assert.equal(await v.text(), 'bcd');

  assert.equal((await admin(`/api/admin/sessions/${id}`, { method: 'DELETE' })).status, 204);
  assert.equal((await admin(`/api/admin/sessions/${id}`)).status, 404);
});

test('static files cannot escape public dir', async () => {
  assert.equal((await fetch(base + '/..%2fserver.js')).status, 404);
  assert.equal((await fetch(base + '/')).status, 200);
});
