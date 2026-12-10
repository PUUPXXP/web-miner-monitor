import { h } from './dom.js';
import { store } from './store.js';
import { api } from './api.js';
import { openModal } from './components.js';

export function SshPage(root) {
  const panel = sshPanel(store.get().rigs);
  root.append(h('section', { class: 'card' }, panel.body));
  const unsubscribe = store.subscribe(state => panel.updateTargets(state.rigs));
  return () => { unsubscribe(); panel.close(); };
}

export function sshDialog(rigs) {
  const panel = sshPanel(rigs, rigs.length === 1);
  openModal({ title: rigs.length === 1 ? 'SSH · ' + rigs[0].name : '批量 SSH',
    wide: true, body: panel.body, onClose: panel.close });
}

function sshPanel(rigs, single = false) {
  let choices = [];
  const statusById = new Map();
  const targets = h('div', { style: { maxHeight: '180px', overflow: 'auto' } });

  function updateTargets(next) {
    if (next.length === choices.length && choices.every(({ rig }, i) =>
      rig.id === next[i].id && rig.name === next[i].name) && targets.hasChildNodes()) return;
    const selected = new Set(choices.filter(c => c.input.checked).map(c => c.rig.id));
    choices = next.map(rig => ({
      rig, input: h('input', { type: 'checkbox', checked: single || selected.has(rig.id) }),
      status: h('span', { class: 'dim' }, statusById.get(rig.id) || ''),
    }));
    targets.replaceChildren();
    if (!choices.length) {
      targets.textContent = '暂无矿机';
      return;
    }
    if (single) { targets.append(choices[0].status); return; }
    const all = h('input', { type: 'checkbox', onchange: () => {
      for (const { input } of choices) input.checked = all.checked;
    } });
    all.checked = choices.every(c => c.input.checked);
    all.indeterminate = !all.checked && choices.some(c => c.input.checked);
    targets.append(h('label', {}, all, ' 全选'));
    for (const { rig, input, status } of choices) {
      input.onchange = () => {
        all.checked = choices.every(c => c.input.checked);
        all.indeterminate = !all.checked && choices.some(c => c.input.checked);
      };
      targets.append(h('div', {}, h('label', {}, input, ' ' + rig.name, status)));
    }
  }
  const command = h('textarea', { class: 'input mono', rows: 3, placeholder: '输入远端命令，例如 hostname' });
  const output = h('pre', { class: 'logview', style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } });
  const button = h('button', { class: 'btn btn-primary', onclick: run }, '执行');
  let closed = false;
  async function refreshStatus() {
    try {
      const report = await api.get('/api/ssh/status');
      for (const { id, tunnelConnected } of report.rigs) {
        statusById.set(id, tunnelConnected ? ' · 反向通道已连接' : ' · 反向通道未连接');
      }
      for (const { rig, status } of choices) status.textContent = statusById.get(rig.id) || '';
    } catch {
      for (const { status } of choices) status.textContent = ' · 无法读取通道状态';
    }
  }
  updateTargets(rigs);
  refreshStatus();
  const body = h('div', { class: 'flex-col', style: { gap: '12px' } },
    targets, h('div', {}, h('button', { class: 'btn btn-sm', onclick: refreshStatus }, '刷新通道状态')),
    h('label', {}, 'SSH 命令', command), h('div', {}, button), output);
  return { body, updateTargets, close: () => { closed = true; } };

  async function run() {
    const selected = choices.filter(c => c.input.checked).map(c => c.rig);
    const value = command.value;
    if (!selected.length || !value.trim()) {
      output.textContent = '请选择矿机并输入命令';
      return;
    }
    button.disabled = true;
    output.textContent = '正在执行，共 ' + selected.length + ' 台\n';
    try {
      for (let i = 0; i < selected.length && !closed; i += 8) {
        const group = selected.slice(i, i + 8);
        const ids = group.map(r => r.id);
        const { results } = group.length === 1
          ? await api.post('/api/rigs/' + encodeURIComponent(ids[0]) + '/ssh', { command: value })
          : await api.post('/api/fleet/ssh', { ids, command: value });
        for (const r of results) {
          const name = group.find(rig => rig.id === r.id)?.name || r.id;
          output.append('\n' + name + ' · ' + r.status + (r.exitCode == null ? '' : ' · 退出码 ' + r.exitCode) + '\n',
            r.stdout, r.stderr ? '\n标准错误：\n' + r.stderr : '', '\n');
        }
      }
    } catch (error) {
      output.append('\n请求中断：' + error.message);
    } finally {
      button.disabled = false;
    }
  }
}
