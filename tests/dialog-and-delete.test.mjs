import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../server/db.js';
import { EventBus } from '../server/events.js';
import { Collector } from '../server/collector.js';

function setupDomMock() {
  class MockNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.childNodes = [];
    }
    get firstChild() { return this.childNodes[0] || null; }
    get childElementCount() { return this.childNodes.filter((n) => n instanceof MockElement).length; }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n === null || n === undefined) continue;
        this.appendChild(typeof n === 'string' ? new MockText(n) : n);
      }
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
  }

  class MockText extends MockNode {
    constructor(text) {
      super(3);
      this.textContent = text;
    }
  }

  class MockElement extends MockNode {
    constructor(tagName) {
      super(1);
      this.tagName = String(tagName).toUpperCase();
      this.className = '';
      this.style = {};
      this.dataset = {};
      this.attributes = {};
      this.listeners = new Map();
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this._text = '';
      this._html = '';
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
      if (k === 'value') this.value = String(v);
      if (k === 'checked') this.checked = true;
      if (k === 'type') this.type = String(v);
    }
    addEventListener(type, fn) {
      const key = String(type).toLowerCase();
      if (!this.listeners.has(key)) this.listeners.set(key, []);
      this.listeners.get(key).push(fn);
    }
    dispatchEvent(event) {
      const e = event || {};
      if (!e.target) e.target = this;
      if (!e.preventDefault) e.preventDefault = () => {};
      for (const fn of this.listeners.get(String(e.type).toLowerCase()) || []) {
        fn(e);
      }
    }
    click() {
      this.dispatchEvent({ type: 'click', target: this });
    }
    focus() {}
    set textContent(v) {
      this._text = String(v ?? '');
      this.childNodes = [];
    }
    get textContent() {
      if (this.childNodes.length) return this.childNodes.map((c) => c.textContent || '').join('');
      return this._text;
    }
    set innerHTML(v) {
      this._html = String(v ?? '');
      this.childNodes = [];
    }
    get innerHTML() { return this._html; }
    querySelector(sel) {
      const match = (el) => {
        if (sel === 'button[type=submit]') return el.tagName === 'BUTTON' && el.type === 'submit';
        if (sel.startsWith('.')) return el.className.split(/\s+/).includes(sel.slice(1));
        return el.tagName.toLowerCase() === sel.toLowerCase();
      };
      const stack = [...this.childNodes];
      while (stack.length) {
        const cur = stack.shift();
        if (cur instanceof MockElement) {
          if (match(cur)) return cur;
          stack.unshift(...cur.childNodes);
        }
      }
      return null;
    }
    querySelectorAll(sel) {
      const res = [];
      const stack = [...this.childNodes];
      while (stack.length) {
        const cur = stack.shift();
        if (cur instanceof MockElement) {
          if (cur.tagName.toLowerCase() === sel.toLowerCase()) res.push(cur);
          stack.unshift(...cur.childNodes);
        }
      }
      return res;
    }
  }

  const modalRoot = new MockElement('div');
  const toastRoot = new MockElement('div');
  const body = new MockElement('body');

  globalThis.Node = MockNode;
  globalThis.HTMLElement = MockElement;
  globalThis.window = { dispatchEvent() {} };
  globalThis.CustomEvent = class CustomEvent { constructor(type) { this.type = type; } };
  globalThis.document = {
    body,
    createElement: (tag) => new MockElement(tag),
    createTextNode: (t) => new MockText(t),
    getElementById: (id) => (id === 'modal-root' ? modalRoot : id === 'toast-root' ? toastRoot : null),
  };

  return { modalRoot, body };
}

test('confirmDialog resolves true on confirm, false on cancel/close/backdrop, and unlocks body scroll', async () => {
  const { modalRoot, body } = setupDomMock();
  const { confirmDialog, openModal } = await import('../web/js/components.js');

  // 1. 点击确认按钮
  const pOk = confirmDialog({ title: '删除矿机', message: '确定删除？', okText: '删除' });
  assert.equal(body.style.overflow, 'hidden');
  const buttons1 = modalRoot.querySelectorAll('button');
  const confirmBtn = buttons1.find((b) => b.textContent === '删除');
  assert.ok(confirmBtn, '应渲染确认按钮');
  confirmBtn.click();
  assert.equal(await pOk, true);
  assert.equal(body.style.overflow, '');
  assert.equal(modalRoot.childElementCount, 0);

  // 2. 点击取消按钮
  const pCancel = confirmDialog({ title: '删除矿机', message: '确定删除？', okText: '删除' });
  const cancelBtn = modalRoot.querySelectorAll('button').find((b) => b.textContent === '取消');
  cancelBtn.click();
  assert.equal(await pCancel, false);
  assert.equal(body.style.overflow, '');

  // 3. 点击右上角关闭 ✕
  const pClose = confirmDialog({ title: '删除矿机', message: '确定删除？', okText: '删除' });
  const closeBtn = modalRoot.querySelectorAll('button').find((b) => b.textContent === '✕');
  closeBtn.click();
  assert.equal(await pClose, false);
  assert.equal(body.style.overflow, '');

  // 4. 点击遮罩背景 mousedown
  const pBackdrop = confirmDialog({ title: '删除矿机', message: '确定删除？', okText: '删除' });
  const backdrop = modalRoot.firstChild;
  backdrop.dispatchEvent({ type: 'mousedown', target: backdrop });
  assert.equal(await pBackdrop, false);
  assert.equal(body.style.overflow, '');

  // 5. 连续替换打开两个 openModal 后关闭第二个，body overflow 应恢复 ''
  openModal({ title: '弹窗 A', body: 'A' });
  assert.equal(body.style.overflow, 'hidden');
  const m2 = openModal({ title: '弹窗 B', body: 'B' });
  assert.equal(body.style.overflow, 'hidden');
  m2.close();
  assert.equal(body.style.overflow, '');
});

test('formDialog resolves filled values on submit and null on cancel', async () => {
  const { modalRoot, body } = setupDomMock();
  const { formDialog } = await import('../web/js/components.js');

  const pSubmit = formDialog({
    title: '批量修改分组',
    fields: [{ name: 'group', label: '目标分组', value: '默认分组' }],
    okText: '应用',
    onSubmit: async () => {},
  });
  const input = modalRoot.querySelector('input');
  input.value = '机房B';
  const okBtn = modalRoot.querySelectorAll('button').find((b) => b.textContent === '应用');
  okBtn.click();
  const values = await pSubmit;
  assert.deepEqual(values, { group: '机房B' });
  assert.equal(body.style.overflow, '');

  const pCancel = formDialog({
    title: '批量修改分组',
    fields: [{ name: 'group', label: '目标分组', value: '默认分组' }],
    okText: '应用',
    onSubmit: async () => {},
  });
  const cancelBtn = modalRoot.querySelectorAll('button').find((b) => b.textContent === '取消');
  cancelBtn.click();
  assert.equal(await pCancel, null);
  assert.equal(body.style.overflow, '');
});

test('db.deleteRig and collector.forgetRig purge related tables, close active alerts/incidents and clear memory caches', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wmm-del-test-'));
  const db = openDb(tmp);
  const bus = new EventBus();
  const collector = new Collector(db, bus);
  try {
    const rig = db.createRig({ name: 'YL888-TEST', group: '待分组', coin: 'XMR' });
    const ts = Date.now();

    db.insertGpuSamples(rig.id, ts, [{ index: 0, name: 'RTX 4080', hashrate: 100, temp: 65, fan: 50, power: 200, util: 99 }]);
    db.db.prepare('INSERT INTO rig_samples(rig_id, ts, hashrate, power, temp, fan) VALUES(?,?,?,?,?,?)').run(rig.id, ts, 1000, 300, 65, 50);
    db.insertRigBucket(rig.id, ts, { hashrate: 1000, power: 300, tempMax: 65, fanMax: 50, accepted: 1, rejected: 0, samples: 1 });
    db.addCommand(rig.id, 'restart', null);
    db.db.prepare('INSERT INTO sheet_deliveries(rig_id, slot, revision, sent_at) VALUES(?,?,?,?)').run(rig.id, 'primary', 'rev1', ts);
    db.db.prepare('INSERT INTO sheet_receipts(rig_id, slot, revision, confirmed_at) VALUES(?,?,?,?)').run(rig.id, 'primary', 'rev1', ts);
    db.db.prepare('INSERT INTO rollout_members(batch, wave, rig_id, job_id, command_id, expected_running, observe_ms, state) VALUES(?,?,?,?,?,?,?,?)')
      .run('b1', 1, rig.id, 'job1', 'cmd1', 1, 1000, 'observing');
    const alertId = db.addAlert({ ruleId: 'rule1', rigId: rig.id, rigName: rig.name, metric: 'offline', severity: 'critical', message: '离线', value: 1 });
    const inc = db.insertDiagIncident({
      rigId: rig.id,
      rigName: rig.name,
      scope: 'primary',
      dedupKey: `probe:${rig.id}:primary`,
      triggerSource: 'probe',
      severity: 'warning',
      title: '掉算力',
      signalsJson: '[]',
      snapshotJson: '{}',
    });

    let sentMsg = null;
    let closedCode = null;
    collector.agents.set(rig.id, {
      conn: {
        send: (m) => { sentMsg = m; return true; },
        close: (code) => { closedCode = code; },
      },
      lastSeen: ts,
      name: rig.name,
    });
    collector.live.set(rig.id, { ts, gpus: [] });
    collector.remoteIps.set(rig.id, '1.2.3.4');
    collector.lastSampleAt.set(rig.id, ts);
    collector.lastPersistAt.set(rig.id, ts);

    collector.forgetRig(rig.id);
    db.deleteRig(rig.id);

    assert.deepEqual(sentMsg, { type: 'bye' });
    assert.equal(closedCode, 4002);
    assert.equal(collector.agents.has(rig.id), false);
    assert.equal(collector.live.has(rig.id), false);
    assert.equal(collector.remoteIps.has(rig.id), false);
    assert.equal(collector.lastSampleAt.has(rig.id), false);
    assert.equal(collector.lastPersistAt.has(rig.id), false);

    assert.equal(db.rigById(rig.id), undefined);
    for (const table of ['gpu_samples', 'rig_samples', 'rig_buckets', 'commands', 'sheet_deliveries', 'sheet_receipts', 'rollout_members']) {
      const cnt = db.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE rig_id = ?`).get(rig.id).c;
      assert.equal(cnt, 0, `${table} 应已清空`);
    }

    const alert = db.db.prepare('SELECT state, resolved_at FROM alerts WHERE id = ?').get(alertId);
    assert.equal(alert.state, 'resolved');
    assert.ok(alert.resolved_at > 0);

    const updatedInc = db.getDiagIncident(inc.id);
    assert.equal(updatedInc.status, 'failed');
    assert.equal(updatedInc.last_error, '矿机已删除');
    assert.ok(updatedInc.resolved_at > 0);
  } finally {
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
