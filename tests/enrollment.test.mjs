import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { openDb } from '../server/db.js';
import { Auth } from '../server/auth.js';
import { EventBus } from '../server/events.js';
import { Collector } from '../server/collector.js';
import { createApi } from '../server/api.js';

test('enrollment tokens expire, can be revoked and are consumed exactly once', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-enroll-'));
  const db = openDb(tmp);
  const auth = new Auth(db);
  const bus = new EventBus();
  const collector = new Collector(db, bus);
  const api = createApi({ db, auth, bus, collector, appRoot: tmp, dataDir: tmp });
  const server = http.createServer((req, res) => api.dispatch(req, res, new URL(req.url, 'http://localhost')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    bus.close();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  db.ensureAdmin('admin', 'local-test-only');
  const admin = auth.login('admin', 'local-test-only', 'local').token;
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (method, url, body, token) => fetch(base + url, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  });
  const register = (fingerprint, enrollmentToken, token) => request(
    'POST', '/api/agent/register', { fingerprint, enrollmentToken, hostname: 'rig' }, token);
  assert.equal((await request('POST', '/api/rig-enrollments')).status, 401);
  assert.equal((await register('unauthorized')).status, 403);
  const expired = db.issueRigEnrollment(Date.now() - 16 * 60_000);
  assert.equal((await register('expired', expired.token)).status, 403);
  const grant = await (await request('POST', '/api/rig-enrollments', {}, admin)).json();
  const responses = await Promise.all([register('first', grant.token), register('second', grant.token)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 403]);
  const registered = await responses.find(r => r.ok).json();
  const rig = db.rigById(registered.rigId);
  assert.equal((await register(rig.fingerprint, null, registered.token)).status, 200);
  assert.equal((await register(rig.fingerprint, grant.token)).status, 409);
  const revoked = db.issueRigEnrollment();
  assert.equal((await request('DELETE', '/api/rig-enrollments/' + revoked.id, undefined, admin)).status, 200);
  assert.equal((await register('revoked', revoked.token)).status, 403);
  const installer = await request('GET', '/api/agent/install.ps1', undefined, admin);
  assert.equal(installer.headers.get('cache-control'), 'no-store');
  assert.match(await installer.text(), /enrollmentToken = 'enroll_[A-Za-z0-9_-]{43}'/);
});
