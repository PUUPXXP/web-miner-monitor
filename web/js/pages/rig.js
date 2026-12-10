// 矿机详情页
import {
  h, clear, fmtHash, fmtPower, fmtTemp, tempClass, fmtAgo, fmtNum, fmtDuration, fmtTime,
  statusBadge, coinTag,
} from '../dom.js';
import { sshDialog } from '../ssh.js';
import { api } from '../api.js';
import { store } from '../store.js';
import { realtime, toast } from '../realtime.js';
import { LineChart } from '../chart.js';
import { openModal, confirmDialog, formDialog } from '../components.js';

export function RigPage(root, { params }) {
  const rigId = params[0];
  let detail = null;
  let hours = 6;
  let gpuCharts = [];
  let tab = 'monitor';
  let pollTimer = null;
  const headerEl = h('div');
  const bodyEl = h('div');
  const el = h('div', {}, headerEl, bodyEl);
  root.appendChild(el);
  const unsub = [];

  async function load({ preserveBody = false } = {}) {
    try {
      detail = await api.rig(id());
      render(!preserveBody);
    } catch (e) {
      toast(e.message, 'err');
    }
  }
  const id = () => rigId;

  function renderHeader(rig) {
    clear(headerEl);
    headerEl.appendChild(header(rig));
  }

  function renderBody(rig) {
    gpuCharts.forEach((c) => c.destroy());
    gpuCharts = [];
    clear(bodyEl);
    if (tab === 'monitor') bodyEl.appendChild(monitorTab(rig));
    else if (tab === 'history') bodyEl.appendChild(historyTab(rig));
    else if (tab === 'settings') bodyEl.appendChild(settingsTab(rig));
    else if (tab === 'events') bodyEl.appendChild(eventsTab(rig));
    else if (tab === 'install') bodyEl.appendChild(installTab(rig));
  }

  function render(forceBody = true) {
    if (!detail) {
      clear(headerEl);
      clear(bodyEl);
      bodyEl.appendChild(h('div', { class: 'skeleton', style: { height: '200px' } }));
      return;
    }
    const rig = store.get().rigMap.get(rigId) || detail.rig;
    renderHeader(rig);
    if (forceBody) renderBody(rig);
  }

  function header(rig) {
    const back = h('a', { href: '#/rigs', class: 'btn btn-sm', style: { alignSelf: 'flex-start' } }, '← 返回');
    const actions = h('div', { class: 'btn-row' },
      h('button', { class: 'btn btn-sm', onclick: () => sshDialog([rig]) }, 'SSH'),
      h('button', { class: 'btn btn-sm', onclick: () => cmd('start') }, '▶ 启动'),
      h('button', { class: 'btn btn-sm', onclick: () => cmd('stop') }, '■ 停止'),
      h('button', { class: 'btn btn-sm', onclick: () => cmd('restart') }, '↻ 重启矿工'),
      h('button', { class: 'btn btn-sm', onclick: () => cmd('reboot') }, '⏻ 重启矿机'),
      h('button', { class: 'btn btn-sm', onclick: () => cmd('sync_config') }, '⟳ 同步配置'),
      h('button', { class: 'btn btn-primary btn-sm', onclick: () => editRig(rig) }, '编辑'),
    );
    const tabs = [['monitor', '监控'], ['history', '历史曲线'], ['settings', '设置'], ['events', '事件'], ['install', '安装']];
    return h('div', { class: 'card mb-20', style: { padding: '18px 20px' } },
      h('div', { class: 'flex', style: { gap: '14px', alignItems: 'flex-start', flexWrap: 'wrap' } },
        h('div', { style: { flex: '1', minWidth: '260px' } },
          h('div', { class: 'flex', style: { gap: '10px' } },
            h('span', { class: `dot ${rig.online ? 'online pulse' : 'offline'}`, style: { marginTop: '6px' } }),
            h('h2', { style: { margin: 0, fontSize: '22px' } }, rig.name),
            statusBadge(rig),
            coinTag(rig.coin),
            rig.secondary_flight_sheet_id && rig.secondary_coin ? h('span', { class: 'badge badge-muted', title: '双挖副币种' }, `+ ${rig.secondary_coin}`) : null,
          ),
          h('div', { class: 'flex', style: { gap: '14px', marginTop: '6px', flexWrap: 'wrap', fontSize: '12.5px', color: 'var(--text-3)' } },
            h('span', {}, `分组：${rig.group_name || '—'}`),
            h('span', {}, `IP：${rig.agent_ip || '—'}`),
            h('span', {}, `采集端：v${rig.agent_version || '—'}`),
            h('span', {}, `最后心跳：${fmtAgo(rig.last_seen)}`),
            h('span', {}, `运行：${fmtDuration(rig.uptime_sec || 0)}`),
          ),
          h('div', { class: 'flex', style: { gap: '18px', marginTop: '12px', flexWrap: 'wrap' } },
            miniStat('算力', fmtHash(rig.total_hashrate || 0)),
            rig.secondary_flight_sheet_id && rig.secondary_coin ? miniStat(`副算力 · ${rig.secondary_coin}`, fmtHash(rig.secondary_hashrate || 0)) : null,
            powerStat(rig),
            miniStat('最高温度', fmtTemp(rig.temp_max), tempClass(rig.temp_max)),
            miniStat('GPU', String(rig.gpu_count || 0)),
            miniStat('接受 / 拒绝', `${fmtNum(rig.accepted, 0)} / ${fmtNum(rig.rejected, 0)}`),
            miniStat('看门狗重启', String(rig.watchdog_restarts || 0)),
          ),
        ),
        actions,
      ),
      h('div', { class: 'tabs', style: { marginTop: '16px', marginBottom: 0 } },
        ...tabs.map(([k, label]) => h('div', { class: `tab ${tab === k ? 'active' : ''}`, onclick: () => { tab = k; render(); } }, label)),
      ),
    );
  }

  function miniStat(label, value, cls = '', title = '') {
    return h('div', { class: 'flex-col', style: { gap: '0' }, title: title || undefined },
      h('span', { style: { fontSize: '11px', color: 'var(--text-3)' } }, label),
      h('span', { class: `mono ${cls}`, style: { fontSize: '15px', fontWeight: '600' } }, value),
    );
  }

  function powerStat(rig) {
    const pb = (rig.live || detail?.rig?.live)?.powerBreakdown;
    let label = '功耗';
    let tip = '';
    if (pb?.source === 'ipmi') {
      label = '功耗 · BMC';
      tip = `BMC 实测整机功耗 ${pb.ipmi}W`;
    } else if (pb) {
      if (pb.total != null) label = '功耗 · 估算';
      const parts = [];
      if (pb.gpu != null) parts.push(`GPU ${Math.round(pb.gpu)}W`);
      if (pb.cpu != null) parts.push(`CPU ${Math.round(pb.cpu)}W`);
      if (pb.base) parts.push(`平台 ${Math.round(pb.base)}W`);
      tip = parts.length ? `整机估算：${parts.join(' + ')}` : '';
    }
    return miniStat(label, fmtPower(rig.power_w), '', tip);
  }

  // ───────── 监控 ─────────
  function monitorTab(rig) {
    const live = rig.live || detail?.rig?.live || {};
    const gpus = live.gpus || [];
    const miner = live.miner || {};
    const sys = live.system || {};
    const wrap = h('div', { class: 'detail-grid' });
    const left = h('div', {});
    const right = h('div', { class: 'flex-col', style: { gap: '16px' } });

    // GPU 与 CPU 卡片并排放在同一网格中，保持完全一致的视觉风格
    const hwCards = [...gpus.map(gpuCard), cpuCard(rig, sys, miner, live.secondaryMiner)];
    left.appendChild(h('div', { class: 'rig-grid', style: { gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))' } },
      ...hwCards));

    // 右侧：矿工信息
    right.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-title' }, '矿工'),
      h('div', { class: 'kv mt-8' },
        h('span', { class: 'k' }, '状态'), h('span', { class: 'v' }, statusBadge(rig)),
        h('span', { class: 'k' }, '矿工'), h('span', { class: 'v' }, rig.miner_name || miner.name || '—'),
        h('span', { class: 'k' }, '算法'), h('span', { class: 'v' }, miner.algo || '—'),
        h('span', { class: 'k' }, '矿池'), h('span', { class: 'v ellipsis', title: rig.pool_url || '' }, rig.pool_url || miner.pool || '—'),
        h('span', { class: 'k' }, '算力'), h('span', { class: 'v' }, fmtHash(rig.total_hashrate || 0)),
        h('span', { class: 'k' }, '矿工运行'), h('span', { class: 'v' }, miner.uptimeSec ? fmtDuration(miner.uptimeSec) : '—'),
        h('span', { class: 'k' }, 'PID'), h('span', { class: 'v' }, miner.pid || '—'),
        h('span', { class: 'k' }, '最近错误'), h('span', { class: 'v', style: { color: miner.lastError ? 'var(--danger)' : 'var(--text-3)' } }, miner.lastError || '无'),
      ),
      h('div', { class: 'btn-row mt-14' },
        h('button', { class: 'btn btn-sm', onclick: () => cmd('restart') }, '重启矿工'),
        h('button', { class: 'btn btn-sm', onclick: () => cmd('apply_oc') }, '应用超频'),
        h('button', { class: 'btn btn-danger btn-sm', onclick: () => cmd('stop') }, '停止'),
      ),
    ));

    // 副矿工（双挖）：配置了副飞行表才显示
    if (rig.secondary_flight_sheet_id && rig.secondary_coin) {
      const sec = live.secondaryMiner || {};
      const secState = rig.secondary_miner_state || sec.state || '—';
      right.appendChild(h('div', { class: 'card' },
        h('div', { class: 'card-title' }, h('span', {}, '副矿工（双挖）'), h('span', { class: 'badge badge-muted', style: { marginLeft: '8px' } }, `+ ${rig.secondary_coin}`)),
        h('div', { class: 'kv mt-8' },
          h('span', { class: 'k' }, '状态'), h('span', { class: 'v' }, secState),
          h('span', { class: 'k' }, '币种'), h('span', { class: 'v' }, sec.coin || rig.secondary_coin),
          h('span', { class: 'k' }, '矿工'), h('span', { class: 'v' }, rig.secondary_miner_name || sec.name || '—'),
          h('span', { class: 'k' }, '算法'), h('span', { class: 'v' }, sec.algo || '—'),
          h('span', { class: 'k' }, '矿池'), h('span', { class: 'v ellipsis', title: rig.secondary_pool_url || sec.pool || '' }, rig.secondary_pool_url || sec.pool || '—'),
          h('span', { class: 'k' }, '算力'), h('span', { class: 'v' }, fmtHash(rig.secondary_hashrate || sec.hashrate || 0)),
          h('span', { class: 'k' }, '份额'), h('span', { class: 'v' }, `${fmtNum(sec.accepted, 0)} / ${fmtNum(sec.rejected, 0)}`),
          h('span', { class: 'k' }, 'PID'), h('span', { class: 'v' }, sec.pid || '—'),
          h('span', { class: 'k' }, '最近错误'), h('span', { class: 'v', style: { color: sec.lastError ? 'var(--danger)' : 'var(--text-3)' } }, sec.lastError || '无'),
        ),
        h('div', { class: 'btn-row mt-14' },
          h('button', { class: 'btn btn-sm', onclick: () => cmd('restart', { slot: 'secondary' }) }, '↻ 重启副矿工'),
          h('button', { class: 'btn btn-danger btn-sm', onclick: () => cmd('stop', { slot: 'secondary' }) }, '■ 停止副矿工'),
        ),
      ));
    }

    // 系统信息
    right.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-title' }, '系统'),
      h('div', { class: 'kv mt-8' },
        h('span', { class: 'k' }, '操作系统'), h('span', { class: 'v ellipsis' }, sys.os || rig.os_info || '—'),
        h('span', { class: 'k' }, 'CPU'), h('span', { class: 'v ellipsis', title: sys.cpu || '' }, sys.cpu || rig.cpu_name || '—'),
        h('span', { class: 'k' }, 'CPU 占用'), h('span', { class: 'v' }, sys.cpuLoad != null ? `${sys.cpuLoad}%` : '—'),
        sys.vrmTemp != null ? h('span', { class: 'k' }, 'VRM 供电温度') : null,
        sys.vrmTemp != null ? h('span', { class: `v ${hotspotClass(sys.vrmTemp)}` }, `${Math.round(sys.vrmTemp)}°C${sys.vrmLabel ? ` (${sys.vrmLabel})` : ''}`) : null,
        h('span', { class: 'k' }, '内存'), h('span', { class: 'v' }, sys.memUsedMb ? `${(sys.memUsedMb / 1024).toFixed(1)} / ${(sys.memTotalMb / 1024).toFixed(1)} GB` : '—'),
        h('span', { class: 'k' }, '磁盘'), h('span', { class: 'v' }, sys.diskFreeGb != null ? `剩余 ${sys.diskFreeGb} / ${sys.diskTotalGb} GB` : '—'),
        h('span', { class: 'k' }, '开机时长'), h('span', { class: 'v' }, sys.uptimeSec ? fmtDuration(sys.uptimeSec) : '—'),
      ),
    ));

    // 看门狗
    const wd = live.watchdog || {};
    right.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-title' }, '看门狗'),
      h('div', { class: 'kv mt-8' },
        h('span', { class: 'k' }, '状态'), h('span', { class: 'v' }, wdState(wd.state)),
        h('span', { class: 'k' }, '累计重启'), h('span', { class: 'v' }, String(wd.restarts || 0)),
        h('span', { class: 'k' }, '最近重启'), h('span', { class: 'v' }, wd.lastRestartAt ? fmtAgo(wd.lastRestartAt) : '—'),
        h('span', { class: 'k' }, '原因'), h('span', { class: 'v' }, wd.reason || '—'),
      ),
    ));

    wrap.append(left, right);
    if (live.bmc) wrap.appendChild(bmcCard(live.bmc));
    // 日志：主/副矿工各一块，便于双挖排障（配置了副飞行表时始终展示副矿工日志窗口）
    if (live.logs?.length) {
      wrap.appendChild(logCard('主矿工日志（最近 40 行）', live.logs));
    }
    if (rig.secondary_flight_sheet_id && rig.secondary_coin) {
      wrap.appendChild(logCard(
        `副矿工日志 · ${rig.secondary_coin}（最近 40 行）`,
        live.secondaryLogs?.length ? live.secondaryLogs : ['（暂无副矿工日志输出，请等待矿工启动或点击上方「重启副矿工」）'],
      ));
    }
    return wrap;
  }

  function bmcCard(bmc) {
    const status = { ok: '采集正常', partial: '部分数据不可用', unavailable: 'BMC 数据不可用' };
    const sensors = bmc.sensors || [];
    const rows = sensors.map(s => h('tr', {},
      h('td', {}, s.name),
      h('td', { class: 'mono' }, s.value == null ? (s.raw || '—') : `${s.value} ${s.unit}`),
      h('td', {}, s.status || '—'),
      h('td', { class: 'mono' }, [s.lowerNonCritical, s.lowerCritical, s.lowerNonRecoverable].map(v => v ?? '—').join(' / ')),
      h('td', { class: 'mono' }, [s.upperNonCritical, s.upperCritical, s.upperNonRecoverable].map(v => v ?? '—').join(' / ')),
    ));
    return h('section', { class: 'card', style: { gridColumn: '1 / -1' } },
      h('div', { class: 'card-title' }, 'BMC 传感器'),
      h('p', { class: 'dim' }, `${status[bmc.status]} · ${bmc.sampledAt ? fmtTime(bmc.sampledAt) : '—'}`),
      rows.length ? h('div', { style: { overflow: 'auto', maxHeight: '420px' } },
        h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, ...['传感器', '读数', '状态', '下限（警告 / 严重 / 不可恢复）', '上限（警告 / 严重 / 不可恢复）'].map(label => h('th', {}, label)))),
          h('tbody', {}, ...rows),
        )) : null,
    );
  }

  function logCard(title, lines) {
    return h('div', { class: 'card', style: { gridColumn: '1 / -1' } },
      h('div', { class: 'card-title' }, title),
      h('div', { class: 'logview mt-8' }, ...lines.map((l) => h('div', { class: logClass(l) }, l))),
    );
  }

  function cpuCard(rig, sys, miner, secMiner) {
    const model = sys.cpu || rig.cpu_name || '未知 CPU';
    const vendor = /amd|ryzen|epyc|threadripper/i.test(model) ? 'AMD' : /intel|xeon|core/i.test(model) ? 'Intel' : 'CPU';
    const threads = sys.cpuCores != null ? Number(sys.cpuCores) : null;
    const phys = sys.cpuPhysicalCores != null ? Number(sys.cpuPhysicalCores) : null;
    const coreLabel = phys && threads ? `${phys} 核 / ${threads} 线程` : (threads ? `${threads} 线程` : '—');
    const cpuLoad = sys.cpuLoad != null ? Number(sys.cpuLoad) : null;
    const cpuTemp = sys.cpuTemp != null ? Number(sys.cpuTemp) : null;
    const cpuPower = sys.cpuPower != null ? Number(sys.cpuPower) : null;
    const memTotalMb = sys.memTotalMb != null ? Number(sys.memTotalMb) : null;
    const memUsedMb = sys.memUsedMb != null ? Number(sys.memUsedMb) : null;
    const memPct = sys.memPercent != null
      ? Number(sys.memPercent)
      : (memTotalMb && memUsedMb != null ? Math.round((memUsedMb / memTotalMb) * 1000) / 10 : null);
    const cpuMiner = [miner, secMiner].find((m) => m && (m.deviceType === 'cpu' || String(m.minerId || '').toLowerCase() === 'xmrig' || /^rx\/|randomx/i.test(String(m.algo || ''))));
    const hashParts = cpuMiner?.hashrate != null ? fmtHash(cpuMiner.hashrate).split(' ') : null;
    return h('div', { class: 'card' },
      h('div', { class: 'flex-between' },
        h('div', { style: { fontWeight: '650' } }, 'CPU 0'),
        h('span', { class: 'badge badge-muted' }, sys.isServer ? `${vendor} · 服务器` : vendor),
      ),
      h('div', { class: 'dim ellipsis', style: { fontSize: '12px', marginTop: '2px' }, title: model }, model),
      h('div', { class: 'flex', style: { alignItems: 'baseline', gap: '6px', margin: '10px 0 4px' } },
        h('span', { class: 'mono', style: { fontSize: '21px', fontWeight: '700' } },
          hashParts ? hashParts[0] : (cpuLoad != null ? `${cpuLoad.toFixed(1)}` : '—')),
        h('span', { class: 'dim', style: { fontSize: '11px' } },
          hashParts ? (hashParts[1] || 'H/s') : '% 占用'),
      ),
      h('div', { class: 'flex', style: { gap: '14px', flexWrap: 'wrap', marginTop: '8px', fontSize: '12.5px' } },
        h('span', { class: tempClass(cpuTemp) }, `🌡 ${cpuTemp != null ? Math.round(cpuTemp) + '°C' : '—'}`),
        sys.vrmTemp != null ? h('span', { class: hotspotClass(sys.vrmTemp), title: sys.vrmLabel || 'CPU VRM 供电温度' }, `🔥 VRM ${Math.round(sys.vrmTemp)}°C`) : null,
        h('span', {}, `⚡ ${cpuPower != null ? Math.round(cpuPower) + 'W' : '—'}`),
        h('span', {}, `📈 ${cpuLoad != null ? Math.round(cpuLoad) + '%' : '—'}`),
        h('span', {}, `🧠 ${memPct != null ? Math.round(memPct) + '%' : '—'}`),
      ),
      memTotalMb ? h('div', { class: 'mt-8' },
        h('div', { class: 'flex-between', style: { fontSize: '11px', color: 'var(--text-3)' } },
          h('span', {}, '内存'),
          h('span', { class: 'mono' }, `${((memUsedMb || 0) / 1024).toFixed(1)} / ${(memTotalMb / 1024).toFixed(1)} GB (${memPct != null ? memPct.toFixed(0) : '—'}%)`),
        ),
        h('div', { class: 'bar mt-8' }, h('i', { style: { width: `${Math.min(100, Math.max(0, memPct || 0))}%` } })),
      ) : null,
      h('div', { class: 'flex', style: { gap: '12px', marginTop: '10px', fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--mono)' } },
        h('span', {}, coreLabel),
        cpuLoad != null ? h('span', {}, `占用 ${cpuLoad.toFixed(1)}%`) : null,
      ),
    );
  }

  function gpuCard(g) {
    const hash = g.hashrate == null ? ['—', ''] : fmtHash(g.hashrate).split(' ');
    return h('div', { class: 'card' },
      h('div', { class: 'flex-between' },
        h('div', { style: { fontWeight: '650' } }, `GPU ${g.index}`),
        h('span', { class: 'badge badge-muted' }, g.vendor === 'amd' ? 'AMD' : 'NVIDIA'),
      ),
      h('div', { class: 'dim ellipsis', style: { fontSize: '12px', marginTop: '2px' }, title: g.name }, g.name),
      h('div', { class: 'flex', style: { alignItems: 'baseline', gap: '6px', margin: '10px 0 4px' } },
        h('span', { class: 'mono', style: { fontSize: '21px', fontWeight: '700' } }, hash[0]),
        h('span', { class: 'dim', style: { fontSize: '11px' } }, hash[1]),
      ),
      h('div', { class: 'flex', style: { gap: '14px', flexWrap: 'wrap', marginTop: '8px', fontSize: '12.5px' } },
        h('span', { class: tempClass(g.temp) }, `🌡 ${g.temp != null ? Math.round(g.temp) + '°C' : '—'}`),
        g.hotspotTemp != null ? h('span', { class: hotspotClass(g.hotspotTemp), title: 'GPU Hotspot 热点温度' }, `🔥 热点 ${Math.round(g.hotspotTemp)}°C`) : null,
        g.memTemp != null ? h('span', { class: hotspotClass(g.memTemp), title: 'GPU 显存结温' }, `显存 ${Math.round(g.memTemp)}°C`) : null,
        h('span', {}, `⚡ ${g.power != null ? Math.round(g.power) + 'W' : '—'}`),
        h('span', {}, `🌀 ${g.fanRpm != null ? g.fanRpm + ' RPM' : g.fan != null ? Math.round(g.fan) + '%' : '—'}`),
        h('span', {}, `📈 ${g.util != null ? Math.round(g.util) + '%' : '—'}`),
      ),
      g.memTotal ? h('div', { class: 'mt-8' },
        h('div', { class: 'flex-between', style: { fontSize: '11px', color: 'var(--text-3)' } },
          h('span', {}, '显存'), h('span', { class: 'mono' }, `${((g.memUsed || 0) / 1024).toFixed(1)} / ${(g.memTotal / 1024).toFixed(1)} GB`)),
        h('div', { class: 'bar mt-8' }, h('i', { style: { width: `${Math.min(100, ((g.memUsed || 0) / g.memTotal) * 100)}%` } })),
      ) : null,
      h('div', { class: 'flex', style: { gap: '12px', marginTop: '10px', fontSize: '11px', color: 'var(--text-3)', fontFamily: 'var(--mono)' } },
        h('span', {}, `核 ${g.clockCore || '—'} MHz`),
        h('span', {}, `显 ${g.clockMem || '—'} MHz`),
        g.pstate != null ? h('span', {}, `P${g.pstate}`) : null,
      ),
    );
  }

  // ───────── 历史 ─────────
  function historyTab(rig) {
    const wrap = h('div', {});
    const head = h('div', { class: 'card-title mb-14' },
      h('span', {}, '历史曲线'),
      h('div', { class: 'spacer' }),
      ...[['6 小时', 6], ['24 小时', 24], ['7 天', 168]].map(([label, hrs]) =>
        h('button', { class: `btn btn-sm ${hours === hrs ? 'btn-primary' : ''}`, onclick: () => { hours = hrs; render(); } }, label)),
    );
    wrap.appendChild(head);
    const container = h('div', { class: 'flex-col', style: { gap: '16px' } });
    wrap.appendChild(container);
    setTimeout(async () => {
      gpuCharts.forEach((c) => c.destroy());
      gpuCharts = [];
      clear(container);
      try {
        const data = await api.rigHistory(rigId, hours);
        const total = data.serie || [];
        const c1 = h('div', { class: 'card' });
        c1.appendChild(h('div', { class: 'card-title' }, '整机算力 / 功耗'));
        const box = h('div');
        c1.appendChild(box);
        container.appendChild(c1);
        gpuCharts.push(new LineChart(box, {
          height: 220,
          series: [
            { key: 'hashrate', label: '算力', color: '#7c5cff', unit: ' H/s' },
            { key: 'power', label: '功耗', color: '#ffb020', unit: ' W', yAxis: 1 },
          ],
          yAxes: 2,
          points: total, maxGapMs: data.stepMs,
        }));
        const markers = [...(data.timeline || [])];
        const gapMs = data.stepMs;
        for (let i = 1; i < total.length; i++) {
          if (total[i].ts - total[i-1].ts > gapMs) markers.push({ts: total[i-1].ts + gapMs, message: '采样中断，至 ' + fmtTime(total[i].ts, false)});
        }
        if (markers.length) container.appendChild(h('div', {class:'card'}, h('div',{class:'card-title'},'同期操作与异常（最近 500 条）'),
          ...markers.sort((a,b) => b.ts-a.ts).map(m => h('div',{}, fmtTime(m.ts,false) + '　' + m.message))));
        for (const gpu of data.gpus || []) {
          const card = h('div', { class: 'card' });
          card.appendChild(h('div', { class: 'card-title' }, `GPU ${gpu.index} · ${gpu.name}`));
          const holder = h('div', { class: 'mt-8' });
          card.appendChild(holder);
          container.appendChild(card);
          gpuCharts.push(new LineChart(holder, {
            height: 190,
            series: [
              { key: 'hashrate', label: '算力', color: '#2ee6c8', unit: ' H/s' },
              { key: 'temp', label: '温度', color: '#ff7a18', unit: ' °C', yAxis: 1 },
              { key: 'fan', label: '风扇', color: '#38bdf8', unit: ' %' , yAxis: 1 },
            ],
            yAxes: 2,
            points: gpu.points,
          }));
        }
        if (!total.length && !(data.gpus || []).length) {
          container.appendChild(h('div', { class: 'card' }, h('div', { class: 'empty', style: { padding: '30px' } }, h('p', {}, '暂无历史数据（运行一段时间后自动生成）'))));
        }
      } catch (e) {
        container.appendChild(h('div', { class: 'card' }, h('div', { class: 'empty' }, h('p', {}, `加载失败：${e.message}`))));
      }
    }, 0);
    return wrap;
  }

  // ───────── 设置 ─────────
  function settingsTab(rig) {
    const wrap = h('div', { class: 'detail-grid' });
    const form = h('div', { class: 'card' });
    form.appendChild(h('div', { class: 'card-title' }, '矿机设置'));
    const name = input('名称', rig.name);
    const group = input('分组', rig.group_name || '默认分组');
    const basePowerInput = h('input', { class: 'input', type: 'number', min: '0', max: '2000', placeholder: '留空沿用全局默认（通常 50W）', value: rig.base_power_w != null ? String(rig.base_power_w) : '' });
    const maxTempInput = h('input', { class: 'input', type: 'number', min: '40', max: '110', step: '0.5', placeholder: '留空沿用飞行表或默认（GPU 92°C / CPU 90°C）', value: rig.max_temp_c != null ? String(rig.max_temp_c) : '' });
    const note = textarea('备注', rig.note || '');
    const enabled = checkbox('启用自动挖矿', rig.enabled);
    const maintenance = checkbox('维护模式（停止矿工并暂停告警）', rig.maintenance);
    const sheetSel = h('select', { class: 'select' }, h('option', { value: '' }, '不分配飞行表'));
    const secSheetSel = h('select', { class: 'select' }, h('option', { value: '' }, '不启用双挖（单挖）'));
    form.append(
      field('矿机名称', name), field('分组', group),
      field('平台基础功耗偏移 (W)', basePowerInput, '无 IPMI 读数时按「GPU + CPU + 本偏移量」估算整机功耗；留空沿用系统全局设置'),
      field('温度上限保护 (°C)', maxTempInput, '单机独立看门狗温度上限（40~110°C），覆盖飞行表与默认设置；留空则沿用飞行表或默认（GPU 92°C / CPU 90°C）'),
      field('备注', note),
      field('飞行表', sheetSel, '分配后采集端会自动应用对应矿工与矿池配置'),
      field('副飞行表（双挖，可选）', secSheetSel, '配置后采集端同时运行第二个矿工，例如 GPU 挖 PRL + CPU 挖 XMR'),
      h('div', { class: 'flex', style: { gap: '18px', margin: '6px 0 16px' } }, labelWrap(enabled[0], enabled[1]), labelWrap(maintenance[0], maintenance[1])),
      h('div', { class: 'btn-row' },
        h('button', {
          class: 'btn btn-primary',
          onclick: async () => {
            try {
              const bpRaw = basePowerInput.value.trim();
              const mtRaw = maxTempInput.value.trim();
              await api.updateRig(rig.id, {
                name: name[1].value.trim(), group: group[1].value.trim(), note: note[1].value,
                basePowerW: bpRaw === '' ? null : Number(bpRaw),
                maxTempC: mtRaw === '' ? null : Number(mtRaw),
                enabled: enabled[0].checked, maintenance: maintenance[0].checked,
                flightSheetId: sheetSel.value || null,
                secondaryFlightSheetId: secSheetSel.value || null,
              });
              toast('已保存', 'ok');
              await load();
            } catch (e) { toast(e.message, 'err'); }
          },
        }, '保存设置'),
        h('button', { class: 'btn btn-danger', onclick: () => deleteRig(rig) }, '删除矿机'),
      ),
    );
    setTimeout(async () => {
      try {
        const { flightSheets } = await api.flightSheets();
        for (const s of flightSheets) {
          sheetSel.appendChild(h('option', { value: s.id, selected: s.id === rig.flight_sheet_id }, `${s.name} (${s.coin})`));
          secSheetSel.appendChild(h('option', { value: s.id, selected: s.id === rig.secondary_flight_sheet_id }, `${s.name} (${s.coin})`));
        }
      } catch { /* ignore */ }
    }, 0);
    for (const r of detail.revisions || []) form.appendChild(h('div',{class:'kv'},
      h('span',{},(r.slot === 'primary' ? '主' : '副') + ' · ' + r.name + ' · ' + r.revision.slice(0,10) + ' · 已确认 ' + fmtTime(r.confirmed_at,false)),
      detail.desired?.[r.slot] === r.revision && detail.deliveries.some(d=>d.slot===r.slot && d.revision===r.revision && d.sent_at<=r.confirmed_at) ? h('span',{},'当前配置') : h('button',{class:'btn btn-sm',onclick:async()=>{
        if (!await confirmDialog({title:'回退飞行表',message:'仅对此矿机恢复所选快照？',okText:'回退'})) return;
        try { await api.post('/api/rigs/'+rig.id+'/rollback-sheet',{revision:r.revision,slot:r.slot}); await load(); } catch(e){toast(e.message,'err');}
      }},'恢复快照')));
    for (const [slot,rev] of Object.entries(detail.desired || {})) if (rev && !detail.revisions.some(r=>r.slot===slot && r.revision===rev && detail.deliveries.some(d=>d.slot===slot && d.revision===rev && d.sent_at<=r.confirmed_at)))
      form.appendChild(h('p',{},(slot==='primary'?'主':'副')+'飞行表 '+rev.slice(0,10)+(detail.deliveries.some(d=>d.slot===slot && d.revision===rev)?' · 已下发，等待确认':' · 已保存，等待下发')));
    wrap.appendChild(form);

    const side = h('div', { class: 'flex-col', style: { gap: '16px' } });
    side.appendChild(h('div', { class: 'card' },
      h('div', { class: 'card-title' }, '连接信息'),
      h('div', { class: 'kv mt-8' },
        h('span', { class: 'k' }, '矿机 ID'), h('span', { class: 'v' }, rig.id),
        h('span', { class: 'k' }, '接入密钥'), h('span', { class: 'v' }, rig.hasToken ? '已生成（重置后需重新安装）' : '—'),
        h('span', { class: 'k' }, '采集端版本'), h('span', { class: 'v' }, rig.agent_version || '—'),
        h('span', { class: 'k' }, '指纹'), h('span', { class: 'v ellipsis' }, rig.fingerprint || '未绑定'),
      ),
      h('div', { class: 'btn-row mt-14' },
        h('button', {
          class: 'btn btn-sm',
          onclick: async () => {
            const ok = await confirmDialog({ title: '重置密钥', message: '重置后旧采集端将无法上报，需要用新密钥重新部署。确定继续？', okText: '重置' });
            if (!ok) return;
            try {
              const r = await api.rotateToken(rig.id);
              toast(`新密钥：${r.token}`, 'ok', 12000);
              await load();
            } catch (e) { toast(e.message, 'err'); }
          },
        }, '重置密钥'),
        h('button', { class: 'btn btn-sm', onclick: () => { tab = 'install'; render(); } }, '安装采集端'),
      ),
    ));
    wrap.appendChild(side);
    return wrap;
  }

  // ───────── 事件 ─────────
  function eventsTab(rig) {
    const wrap = h('div', { class: 'card' });
    wrap.appendChild(h('div', { class: 'card-title mb-14' },
      h('span', {}, '事件与命令记录'),
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn btn-sm', onclick: () => load() }, '↻ 刷新'),
    ));
    const timeline = h('div', { class: 'timeline' });
    const items = [
      ...(detail?.events || []).map((e) => ({ ts: e.ts, level: e.level, text: e.message })),
      ...(detail?.commands || []).map((c) => ({ ts: c.created_at, level: c.status === 'ok' ? 'info' : c.status === 'error' ? 'error' : 'warn', text: `命令 ${c.type}：${c.status}${c.result ? ' · ' + c.result : ''}` })),
    ].sort((a, b) => b.ts - a.ts).slice(0, 80);
    if (!items.length) wrap.appendChild(h('div', { class: 'empty' }, h('p', {}, '暂无记录')));
    for (const it of items) {
      timeline.appendChild(h('div', { class: `timeline-item ${it.level}` },
        h('span', { class: 'time' }, fmtTime(it.ts, false)),
        h('span', { class: 'rail' }),
        h('span', {}, it.text),
      ));
    }
    wrap.appendChild(timeline);
    return wrap;
  }

  // ───────── 安装 ─────────
  function installTab(rig) {
    const wrap = h('div', { class: 'card' });
    wrap.appendChild(h('div', { class: 'card-title' }, '安装 / 重新部署采集端'));
    wrap.appendChild(h('p', { class: 'muted', style: { fontSize: '13px' } },
      '推荐直接下载 .bat 双击运行（自动提权、走国内镜像、报错停窗不闪退）；也可下载 .ps1 右键运行或在管理员 PowerShell 中粘贴执行。'));
    const pre = h('div', { class: 'logview', style: { maxHeight: '340px' } }, '加载中…');
    wrap.appendChild(pre);
    wrap.appendChild(h('div', { class: 'btn-row mt-14' },
      h('a', { class: 'btn btn-primary', href: `/api/rigs/${rig.id}/install.bat`, download: '' }, '⬇ 下载 .bat（推荐双击）'),
      h('a', { class: 'btn', href: `/api/rigs/${rig.id}/install`, download: '' }, '⬇ 下载 .ps1'),
      h('button', { class: 'btn', onclick: () => { navigator.clipboard?.writeText(pre.textContent); toast('已复制', 'ok'); } }, '复制命令'),
      h('button', { class: 'btn', onclick: () => cmd('update_agent') }, '远程更新采集端'),
    ));
    setTimeout(async () => {
      try {
        const r = await fetch(`/api/rigs/${rig.id}/install`);
        pre.textContent = await r.text();
      } catch { pre.textContent = '生成失败'; }
    }, 0);
    return wrap;
  }

  async function cmd(type, payload) {
    const needConfirm = ['reboot', 'shutdown'].includes(type);
    if (needConfirm) {
      const ok = await confirmDialog({ title: '确认', message: `确定要${type === 'reboot' ? '重启矿机' : '关闭矿机'}吗？`, okText: '执行', danger: true });
      if (!ok) return;
    }
    try {
      const r = await api.command(rigId, type, payload);
      toast(`命令已发送${r.status === 'queued' ? '（离线，排队中）' : ''}`, 'ok');
      setTimeout(() => load({ preserveBody: tab === 'settings' || tab === 'install' || tab === 'history' }), 2500);
    } catch (e) { toast(e.message, 'err'); }
  }

  async function editRig(rig) {
    tab = 'settings';
    render(true);
  }

  async function deleteRig(rig) {
    const ok = await confirmDialog({ title: '删除矿机', message: `确定删除「${rig.name}」？历史数据将一并清除。`, okText: '删除' });
    if (!ok) return;
    try {
      await api.deleteRig(rig.id);
      store.removeRig(rig.id);
      toast('已删除', 'ok');
      location.hash = '#/rigs';
    } catch (e) { toast(e.message, 'err'); }
  }

  unsub.push(realtime.on('rig', (r) => {
    if (r.id !== rigId) return;
    if (detail?.rig) detail.rig = { ...detail.rig, ...r };
    // 仅在「监控」页实时重绘主体；停留在设置/历史/事件/安装页时只更新顶部状态栏，绝不打断输入或浏览
    render(tab === 'monitor');
  }));
  unsub.push(realtime.on('command', (c) => {
    if (c.rigId !== rigId) return;
    toast(`命令${c.status === 'ok' ? '成功' : '失败'}${c.output ? '：' + c.output : ''}`, c.status === 'ok' ? 'ok' : 'err');
    load({ preserveBody: tab === 'settings' || tab === 'install' || tab === 'history' });
  }));

  load();
  pollTimer = setInterval(() => { if (!store.get().realtime) load({ preserveBody: tab !== 'monitor' }); }, 15_000);
  return () => { unsub.forEach((f) => f()); clearInterval(pollTimer); gpuCharts.forEach((c) => c.destroy()); };
}

// 小工具
function input(label, value) {
  const el = h('input', { class: 'input', value: value || '' });
  return [label, el];
}
function textarea(label, value) {
  const el = h('textarea', { class: 'textarea', rows: 3 });
  el.value = value || '';
  return [label, el];
}
function checkbox(label, checked) {
  return [h('input', { type: 'checkbox', checked: !!checked, style: { width: '18px', height: '18px', accentColor: 'var(--accent)' } }), label];
}
function field(label, pair, hint) {
  const inp = Array.isArray(pair) ? pair[1] : pair;
  return h('div', { class: 'field' }, h('label', {}, label), inp, hint ? h('div', { class: 'hint' }, hint) : null);
}
function labelWrap(inputEl, label) {
  return h('label', { class: 'flex', style: { gap: '8px', cursor: 'pointer', fontSize: '13px' } }, inputEl, label);
}
function wdState(s) {
  return { idle: '待机', ok: '正常监控', hot: '过热保护', cooling: '过热冷却中', restarting: '正在重启', blocked: '已暂停（重启过频）', disabled: '已禁用' }[s] || s || '—';
}
function hotspotClass(v) {
  if (v == null || v === '') return 'dim';
  const n = Number(v);
  if (!Number.isFinite(n)) return 'dim';
  if (n >= 100) return 't-crit';
  if (n >= 92) return 't-hot';
  if (n >= 82) return 't-warm';
  return 't-ok';
}
function logClass(line) {
  if (/\[error\]|error|fail|denied/i.test(line)) return 'error';
  if (/\[warn\]|warn/i.test(line)) return 'warn';
  return '';
}
