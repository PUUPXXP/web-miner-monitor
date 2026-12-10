import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../server/db.js';
import { DiagnosticsService } from '../server/diagnostics.js';

function setup(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'miner-diagnostic-policy-'));
  const db = openDb(tmp);
  const collector = { live: new Map(), remoteIps: new Map() };
  let clock = Date.now();
  t.after(() => { db.close(); fs.rmSync(tmp, { recursive: true, force: true }); });
  const diag = new DiagnosticsService({ db, collector, nowFn: () => clock });
  return { db, collector, diag, move: minutes => (clock += minutes * 60_000), now: () => clock };
}

test('flapping incidents stay open past three healthy minutes and stop consuming AI after recovery', t => {
  const { db, diag, now, move } = setup(t);
  const rig = db.createRig({ name: 'flapping' });
  const key = rig.id + ':host';
  const signal = { type: 'offline_flapping', scope: 'host', severity: 'warning', message: 'test' };
  const original = diag._ingestSignals(rig, 'host', [signal], 'probe', now());
  diag._maybeResolve(key, true, now());
  diag._maybeResolve(key, true, move(4));
  assert.equal(db.getDiagIncident(original.id).resolved_at, null);
  assert.equal(diag._ingestSignals(rig, 'host', [signal], 'probe', move(1)).id, original.id);
  diag.healthySince.delete(key);
  diag._maybeResolve(key, true, now());
  diag._maybeResolve(key, false, move(19));
  diag._maybeResolve(key, true, move(1));
  diag._maybeResolve(key, true, move(19));
  assert.equal(db.getDiagIncident(original.id).status, 'queued');
  diag._maybeResolve(key, true, move(1));
  assert.equal(db.getDiagIncident(original.id).status, 'skipped');
  assert.equal(db.nextDiagIncident(), undefined);
  diag.replayIncident(original.id);
  assert.equal(db.nextDiagIncident().id, original.id);
});

test('queue drops already recovered automatic work and prioritizes active critical work', t => {
  const { db, diag, now } = setup(t);
  const add = (scope, severity, source) => db.insertDiagIncident({
    rigId: scope, rigName: scope, scope: 'host', dedupKey: scope, triggerSource: source,
    severity, title: scope, signalsJson: '[]', snapshotJson: '{}',
  });
  const stale = add('stale', 'critical', 'probe');
  db.updateDiagIncident(stale.id, { resolved_at: now() });
  const warning = add('warning', 'warning', 'manual');
  const critical = add('critical', 'critical', 'alert');
  const worker = db.upsertDiagWorker({ id: 'worker', name: 'worker', tokenHash: 'test' });
  assert.equal(diag.claimForWorker(worker).task.incidentId, critical.id);
  assert.equal(db.getDiagIncident(stale.id).status, 'skipped');
  assert.equal(db.nextDiagIncident().id, warning.id);
});

test('scheduled network runs record summaries, queue correlated loss once, and skip recovered runs', t => {
  const { db, collector, diag, move, now } = setup(t);
  const rigs = ['one', 'two'].map(name => db.createRig({ name }));
  for (const rig of rigs) {
    db.updateRig(rig.id, { online: 1 });
    collector.remoteIps.set(rig.id, '192.0.2.1');
  }
  const loss = value => {
    for (const { id } of rigs) collector.live.set(id, { networkHealth: { probedAt: now(), primary: { tcpLossPct: value } } });
  };
  loss(0);
  assert.equal(diag.runNetworkAudit().status, 'summary');
  assert.equal(db.nextDiagIncident(), undefined);
  move(60);
  loss(15);
  const abnormal = diag.runNetworkAudit();
  assert.equal(abnormal.status, 'queued');
  move(60);
  loss(15);
  assert.equal(diag.runNetworkAudit().id, abnormal.id);
  move(60);
  loss(0);
  assert.equal(diag.runNetworkAudit().status, 'summary');
  assert.equal(db.getDiagIncident(abnormal.id).status, 'skipped');
  assert.equal(diag.runNetworkAudit({ manual: true }).status, 'queued');
});

test('report writes are atomic and stale leases cannot submit after the same node reclaims work', t => {
  const { db, diag, move } = setup(t);
  const rig = db.createRig({ name: 'lease' });
  const worker = db.upsertDiagWorker({ id: 'worker', name: 'worker', tokenHash: 'test' });
  const incidentId = diag.triggerManual(rig.id, 'host').id;
  const first = diag.claimForWorker(worker).task;
  move(4);
  assert.equal(diag.renewLease(worker, incidentId, first.leaseId), false);
  const second = diag.claimForWorker(worker).task;
  assert.notEqual(second.leaseId, first.leaseId);
  const report = { summary: 'test result' };
  assert.throws(() => diag.submitReport(worker, { incidentId, leaseId: first.leaseId, report }), /租约/);
  const updateStats = db.bumpDiagWorkerStats;
  db.bumpDiagWorkerStats = () => { throw new Error('simulated write failure'); };
  assert.throws(() => diag.submitReport(worker, { incidentId, leaseId: second.leaseId, report }), /simulated write failure/);
  assert.equal(db.getDiagIncident(incidentId).status, 'claimed');
  assert.equal(db.listDiagReportsForIncident(incidentId).length, 0);
  db.bumpDiagWorkerStats = updateStats;
  const saved = diag.submitReport(worker, { incidentId, leaseId: second.leaseId, report });
  assert.equal(saved.status, 'analyzed');
  assert.throws(() => diag.submitReport(worker, { incidentId, leaseId: second.leaseId, report }), /租约/);
  assert.equal(db.latestDiagReports([incidentId]).get(incidentId).id, saved.report.id);
});
