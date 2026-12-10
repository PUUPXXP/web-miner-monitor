// AI 只读诊断控制台：主/备诊断节点管理、异常事件队列、只读诊断报告与人工准确率验收
import { h, clear, fmtAgo, fmtTime } from '../dom.js';
import { api } from '../api.js';
import { store } from '../store.js';
import { realtime, toast } from '../realtime.js';
import { confirmDialog, formDialog, pageHeader, openModal } from '../components.js';

const SCOPE_LABEL = {
  primary: ['主矿工', 'badge-info'],
  secondary: ['副矿工', 'badge-accent'],
  both: ['主+副', 'badge-warn'],
  host: ['整机', 'badge-muted'],
  network: ['全网网络', 'badge-info'],
  unknown: ['未知', 'badge-muted'],
};

const STATUS_BADGE = {
  queued: ['待分析', 'badge-warn'],
  claimed: ['分析中', 'badge-info'],
  analyzed: ['已完成', 'badge-ok'],
  failed: ['失败', 'badge-danger'],
  skipped: ['已恢复，跳过诊断', 'badge-muted'],
  summary: ['规则巡检摘要', 'badge-ok'],
};

const CATEGORY_LABEL = {
  pool_error: '矿池错误',
  driver_gpu: '驱动/显卡',
  thermal: '过热/散热',
  config: '配置异常',
  watchdog_loop: '反复重启',
  network: '网络波动',
  miner_crash: '矿工崩溃',
  unknown: '待定',
};

const ACTION_LABEL = {
  observe: '继续观察（只读）',
  restart_primary: '建议重启主矿工',
  restart_secondary: '建议重启副矿工',
  check_pool: '检查矿池配置/连通性',
  check_cooling: '检查散热/风扇',
  check_config: '核查飞行表参数',
  check_network: '排查网络连接',
  manual_inspect: '人工现场核查',
};

const VERDICT_LABEL = {
  accurate: ['准确', 'badge-ok'],
  partial: ['部分准确', 'badge-warn'],
  wrong: ['误判', 'badge-danger'],
};

export function DiagnosticsPage(root) {
  const el = h('div');
  root.appendChild(el);
  let data = null;
  let filterStatus = '';
  let filterRig = '';
  let pilotRigId = '';
  let pilotScope = 'auto';
  let pendingRefresh = false;

  async function load() {
    try {
      data = await api.diagOverview({
        limit: 80,
        status: filterStatus || undefined,
        rigId: filterRig || undefined,
      });
      render();
    } catch (e) {
      clear(el);
      el.appendChild(h('div', { class: 'empty' }, h('p', {}, `加载诊断面板失败：${e.message}`)));
    }
  }

  function render() {
    if (!data) return;
    clear(el);
    const { workers = [], incidents = [], summary = {}, networkAudit = null } = data;
    const s = store.get();

    const auditSub = networkAudit
      ? ` · 自动全网网络巡检：每 ${networkAudit.intervalMin} 分钟（上次 ${networkAudit.lastRunAt ? fmtAgo(networkAudit.lastRunAt) : '待运行'}）`
      : '';
    const netBtn = h('button', {
      class: 'btn',
      onclick: async () => {
        netBtn.disabled = true;
        try {
          await api.diagNetworkAudit();
          toast('已发起全网网络与矿池丢包诊断', 'ok');
          await load();
        } catch (e) {
          toast(`触发失败：${e.message}`, 'err');
        } finally {
          netBtn.disabled = false;
        }
      },
    }, '🌐 立即全网网络诊断');

    el.appendChild(pageHeader(
      'AI 只读诊断',
      `YL2025 负责采集、告警合并与排队 · 诊断节点仅领取脱敏快照并回传只读报告${auditSub}`,
      [
        netBtn,
        h('button', { class: 'btn btn-primary', onclick: () => openWorkerModal(null) }, '＋ 添加诊断节点'),
        h('button', { class: 'btn', onclick: load }, '↻ 刷新'),
      ],
    ));

    // 1. KPI 指标卡
    const byStatus = summary.byStatus || {};
    const verdicts = summary.verdicts || {};
    const avgSec = summary.avgDurationMs ? `${Math.round(summary.avgDurationMs / 1000)}s` : '—';
    const p95Sec = summary.p95DurationMs ? `${Math.round(summary.p95DurationMs / 1000)}s` : '—';
    el.appendChild(h('div', { class: 'grid-4 mb-20' },
      kpiCard('排队 / 分析中', `${(byStatus.queued || 0) + (byStatus.claimed || 0)}`, `排队 ${byStatus.queued || 0} · 分析中 ${byStatus.claimed || 0}`),
      kpiCard('已完成报告', `${summary.totalReports || 0}`, `事件总数 ${summary.totalIncidents || 0} · 失败 ${byStatus.failed || 0}`),
      kpiCard('人工准确率', summary.accuracyPct !== null && summary.accuracyPct !== undefined ? `${summary.accuracyPct}%` : '—',
        `已标注 ${verdicts.judged || 0} 条（准确 ${verdicts.accurate || 0} / 部分 ${verdicts.partial || 0} / 误判 ${verdicts.wrong || 0}）`),
      kpiCard('诊断耗时（均值 / P95）', avgSec, `P95: ${p95Sec} · 仅只读模式`),
    ));

    // 2. 主 / 备诊断节点
    const workerCard = h('div', { class: 'card mb-20' });
    workerCard.appendChild(h('div', { class: 'card-title', style: { marginBottom: '12px' } },
      '诊断节点（主/备豆包 CLI）',
      h('span', { class: 'spacer' }),
      h('span', { class: 'dim', style: { fontSize: '12px', fontWeight: 'normal' } }, '优先级数值越小越优先；主节点在线时备节点自动退让 45s'),
    ));
    if (!workers.length) {
      workerCard.appendChild(h('div', { class: 'empty', style: { padding: '24px' } }, h('p', {}, '尚未配置诊断节点，点击右上角「添加诊断节点」。')));
    } else {
      workerCard.appendChild(h('div', { class: 'grid-2' }, ...workers.map((w) => renderWorkerCard(w))));
    }
    el.appendChild(workerCard);

    // 3. 手动试点工具条 + 筛选器
    if (!pilotRigId && s.rigs?.length) pilotRigId = s.rigs[0].id;
    const rigSelect = h('select', {
      class: 'select',
      style: { width: 'auto', minWidth: '180px' },
      onchange: (e) => { pilotRigId = e.target.value; },
    },
      ...(s.rigs || []).map((r) => h('option', { value: r.id, selected: r.id === pilotRigId }, `${r.name} (${r.online ? '在线' : '离线'})`)),
    );
    const scopeSelect = h('select', {
      class: 'select',
      style: { width: 'auto' },
      onchange: (e) => { pilotScope = e.target.value; },
    },
      ...[['auto', '自动识别范围'], ['primary', '主矿工'], ['secondary', '副矿工'], ['host', '整机状态']].map(([v, l]) =>
        h('option', { value: v, selected: v === pilotScope }, l)),
    );
    const triggerBtn = h('button', {
      class: 'btn btn-primary',
      disabled: !(s.rigs || []).length,
      onclick: async () => {
        if (!rigSelect.value) return;
        triggerBtn.disabled = true;
        try {
          await api.diagTrigger({ rigId: rigSelect.value, scope: scopeSelect.value });
          toast('已抓取脱敏快照并加入诊断队列', 'ok');
          await load();
        } catch (e) {
          toast(`触发失败：${e.message}`, 'err');
        } finally {
          triggerBtn.disabled = false;
        }
      },
    }, '✦ 立即诊断试点');

    const statusFilter = h('select', {
      class: 'select',
      style: { width: 'auto' },
      onchange: (e) => { filterStatus = e.target.value; load(); },
    },
      ...[['', '全部状态'], ['queued', '待分析'], ['claimed', '分析中'], ['analyzed', '已完成'], ['failed', '失败'], ['skipped', '已恢复，跳过诊断'], ['summary', '规则巡检摘要']].map(([v, l]) =>
        h('option', { value: v, selected: v === filterStatus }, l)),
    );
    const rigFilter = h('select', {
      class: 'select',
      style: { width: 'auto' },
      onchange: (e) => { filterRig = e.target.value; load(); },
    },
      h('option', { value: '' }, '全部矿机'),
      ...(s.rigs || []).map((r) => h('option', { value: r.id, selected: r.id === filterRig }, r.name)),
    );

    el.appendChild(h('div', {
      class: 'card mb-20',
      style: { display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center', padding: '12px 14px' },
    },
      h('span', { style: { fontWeight: '600', fontSize: '13px' } }, '手动试点：'),
      rigSelect,
      scopeSelect,
      triggerBtn,
      h('div', { style: { flex: '1' } }),
      statusFilter,
      rigFilter,
    ));

    // 4. 故障事件与只读诊断报告表
    const listCard = h('div', { class: 'card pad-0', style: { overflow: 'auto' } });
    listCard.appendChild(h('div', { class: 'card-title', style: { padding: '14px 16px 0' } }, '故障事件与只读诊断报告'));
    if (!incidents.length) {
      listCard.appendChild(h('div', { class: 'empty', style: { padding: '32px' } }, h('p', {}, '暂无诊断事件。遇到掉算力、拒绝率突增、过热或反复重启时会自动入队，或使用上方「立即诊断试点」。')));
    } else {
      listCard.appendChild(h('table', { class: 'table' },
        h('thead', {}, h('tr', {},
          h('th', {}, '时间'),
          h('th', {}, '矿机'),
          h('th', {}, '槽位'),
          h('th', {}, '事件摘要'),
          h('th', {}, '状态'),
          h('th', {}, '诊断结论 / 建议'),
          h('th', {}, '人工标注'),
          h('th', {}, ''),
        )),
        h('tbody', {}, ...incidents.map((inc) => renderIncidentRow(inc))),
      ));
    }
    el.appendChild(listCard);
  }

  function renderWorkerCard(w) {
    const roleBadge = w.role === 'primary'
      ? h('span', { class: 'badge badge-accent' }, `主节点 · P${w.priority}`)
      : h('span', { class: 'badge badge-muted' }, `备节点 · P${w.priority}`);
    const stateBadge = !w.enabled
      ? h('span', { class: 'badge badge-muted' }, '已停用')
      : !w.online
        ? h('span', { class: 'badge badge-danger' }, '离线')
        : w.status === 'busy'
          ? h('span', { class: 'badge badge-info' }, '分析中')
          : h('span', { class: 'badge badge-ok' }, '在线待命');

    return h('div', {
      style: {
        border: '1px solid var(--border)',
        borderRadius: '10px',
        padding: '12px 14px',
        background: 'var(--panel-2)',
      },
    },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' } },
        h('strong', {}, w.name),
        roleBadge,
        stateBadge,
        h('div', { style: { flex: '1' } }),
        h('span', { class: 'mono dim', style: { fontSize: '11.5px' } }, w.id),
      ),
      h('div', { class: 'dim', style: { fontSize: '12px', lineHeight: '1.6', marginBottom: '10px' } },
        `主机: ${w.host_info || '未连接'} · CLI: ${w.cli_version || '—'} · 最近心跳: ${fmtAgo(w.last_seen)}`,
        h('br'),
        `完成 ${w.completed_count || 0} 次 · 失败 ${w.failed_count || 0} 次${w.last_error ? ` · 最近错误: ${w.last_error}` : ''}`,
      ),
      h('div', { class: 'btn-row' },
        h('button', {
          class: 'btn btn-sm',
          onclick: async () => {
            await api.diagUpdateWorker(w.id, { enabled: !w.enabled });
            toast(w.enabled ? '已停用节点' : '已启用节点', 'ok');
            await load();
          },
        }, w.enabled ? '停用' : '启用'),
        h('button', {
          class: 'btn btn-sm',
          onclick: () => openWorkerModal(w),
        }, '编辑'),
        h('button', {
          class: 'btn btn-sm btn-primary',
          onclick: async () => {
            const ok = await confirmDialog({
              title: '重置密钥并生成一键安装命令',
              message: `将轮换节点「${w.name}」的 Token，旧密钥立即失效。是否继续？`,
              okText: '轮换并生成命令',
              danger: false,
            });
            if (!ok) return;
            try {
              const res = await api.diagRotateWorkerToken(w.id);
              showInstallModal(res);
              await load();
            } catch (error) {
              toast(`无法显示节点接入命令：${error.message}`, 'err');
            }
          },
        }, '轮换密钥/安装命令'),
        h('button', {
          class: 'btn btn-sm btn-danger',
          onclick: async () => {
            const ok = await confirmDialog({
              title: '删除诊断节点',
              message: `确认删除节点「${w.name}」？`,
              okText: '删除',
            });
            if (!ok) return;
            await api.diagDeleteWorker(w.id);
            toast('节点已删除', 'ok');
            await load();
          },
        }, '删除'),
      ),
    );
  }

  function renderIncidentRow(inc) {
    const rpt = inc.latestReport;
    const slotKey = rpt?.affectedSlot || inc.scope || 'unknown';
    const [slotTxt, slotCls] = SCOPE_LABEL[slotKey] || SCOPE_LABEL.unknown;
    const [stTxt, stCls] = STATUS_BADGE[inc.status] || ['未知', 'badge-muted'];
    const verdictInfo = rpt?.verdict ? VERDICT_LABEL[rpt.verdict] : null;

    return h('tr', {},
      h('td', { class: 'mono dim', style: { fontSize: '11.5px', whiteSpace: 'nowrap' } }, fmtTime(inc.createdAt)),
      h('td', { style: { fontWeight: '600' } }, inc.rigName),
      h('td', {}, h('span', { class: `badge ${slotCls}` }, slotTxt)),
      h('td', { style: { maxWidth: '240px' } },
        h('div', {}, inc.title),
        inc.resolvedAt ? h('span', { class: 'dim', style: { fontSize: '11px' } }, `已恢复 (${fmtAgo(inc.resolvedAt)})`) : null,
      ),
      h('td', {},
        h('span', { class: `badge ${stCls}` }, stTxt),
        inc.claimedBy ? h('div', { class: 'dim', style: { fontSize: '11px', marginTop: '3px' } }, inc.claimedBy) : null,
      ),
      h('td', { style: { maxWidth: '340px' } }, rpt
        ? h('div', {},
            h('div', { style: { fontWeight: '550' } }, `[${CATEGORY_LABEL[rpt.category] || rpt.category}] ${rpt.summary}`),
            h('div', { class: 'dim', style: { fontSize: '11.5px', marginTop: '2px' } },
              `${ACTION_LABEL[rpt.suggestedAction] || rpt.suggestedAction} · 置信度 ${rpt.confidence} · ${rpt.workerName || rpt.workerId}${rpt.durationMs ? ` (${Math.round(rpt.durationMs / 1000)}s)` : ''}`),
          )
        : h('span', { class: 'dim' }, inc.lastError || '等待诊断节点领取...')),
      h('td', {}, verdictInfo
        ? h('span', { class: `badge ${verdictInfo[1]}` }, verdictInfo[0])
        : (rpt ? h('span', { class: 'dim', style: { fontSize: '11.5px' } }, '待标注') : '—')),
      h('td', {}, h('div', { class: 'btn-row' },
        h('button', { class: 'btn btn-sm', onclick: () => openIncidentModal(inc.id) }, '详情'),
        h('button', {
          class: 'btn btn-sm',
          onclick: async () => {
            await api.diagReplay(inc.id);
            toast('已加入重新诊断队列', 'ok');
            await load();
          },
        }, '重放'),
      )),
    );
  }

  async function openIncidentModal(incidentId) {
    try {
      const detail = await api.diagIncident(incidentId);
      const { incident, reports = [] } = detail;
      const latest = reports[0] || null;
      const body = h('div', {});

      if (latest) {
        const [slotTxt, slotCls] = SCOPE_LABEL[latest.affectedSlot] || SCOPE_LABEL.unknown;
        body.appendChild(h('div', {
          class: 'card mb-20',
          style: { background: 'var(--panel-2)', padding: '14px' },
        },
          h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap', marginBottom: '8px' } },
            h('span', { class: `badge ${slotCls}` }, `受影响：${slotTxt}`),
            h('span', { class: 'badge badge-info' }, CATEGORY_LABEL[latest.category] || latest.category),
            h('span', { class: 'badge badge-muted' }, `置信度: ${latest.confidence}`),
            h('span', { class: 'dim', style: { fontSize: '12px' } },
              `节点: ${latest.workerName || latest.workerId} · 模型: ${latest.model || '默认'} · 耗时: ${latest.durationMs ? `${Math.round(latest.durationMs / 1000)}s` : '—'}`),
          ),
          h('div', { style: { fontWeight: '650', fontSize: '15px', marginBottom: '6px' } }, latest.summary),
          h('div', { style: { fontSize: '13px', lineHeight: '1.6', marginBottom: '10px' } }, latest.rootCause),
          h('div', { style: { fontSize: '12.5px', marginBottom: '8px' } },
            h('strong', {}, '证据依据：'),
            latest.evidence?.length
              ? h('ul', { style: { margin: '4px 0 0 18px', padding: 0 } }, ...latest.evidence.map((ev) => h('li', {}, ev)))
              : h('span', { class: 'dim' }, ' 无'),
          ),
          latest.missingData?.length ? h('div', { style: { fontSize: '12.5px', marginBottom: '8px', color: 'var(--warn)' } },
            h('strong', {}, '缺失读数（证据不足项）：'),
            h('ul', { style: { margin: '4px 0 0 18px', padding: 0 } }, ...latest.missingData.map((m) => h('li', {}, m))),
          ) : null,
          h('div', { style: { fontSize: '12.5px', padding: '8px 10px', borderRadius: '8px', background: 'rgba(124, 92, 255, .12)' } },
            h('strong', {}, `只读建议：${ACTION_LABEL[latest.suggestedAction] || latest.suggestedAction}`),
            h('div', { class: 'dim', style: { marginTop: '2px' } }, latest.actionReason),
          ),
          // 人工标注区
          renderVerdictBar(latest, async () => {
            close();
            await openIncidentModal(incidentId);
            await load();
          }),
        ));
      } else {
        body.appendChild(h('div', { class: 'card mb-20', style: { padding: '14px' } },
          h('div', {}, `当前状态：${STATUS_BADGE[incident.status]?.[0] || incident.status}`),
          incident.lastError ? h('div', { style: { color: 'var(--danger)', marginTop: '6px' } }, `错误：${incident.lastError}`) : null,
        ));
      }

      body.appendChild(h('div', { style: { fontWeight: '600', marginBottom: '6px' } }, '冻结脱敏快照 (JSON)'));
      body.appendChild(h('pre', {
        class: 'logview',
        style: { maxHeight: '300px', overflow: 'auto', fontSize: '11.5px', whiteSpace: 'pre-wrap' },
      }, JSON.stringify(incident.snapshot, null, 2)));

      const { close } = openModal({
        title: `诊断详情 · ${incident.rigName}`,
        wide: true,
        body,
        footer: h('div', { class: 'btn-row' },
          h('button', {
            class: 'btn',
            onclick: async () => {
              await api.diagReplay(incident.id);
              toast('已重新入队回放', 'ok');
              close();
              await load();
            },
          }, '用原快照重放诊断'),
          h('button', { class: 'btn btn-primary', onclick: () => close() }, '关闭'),
        ),
      });
    } catch (e) {
      toast(`读取详情失败：${e.message}`, 'err');
    }
  }

  function renderVerdictBar(report, onDone) {
    const noteInput = h('input', {
      class: 'input',
      style: { flex: '1', minWidth: '180px' },
      placeholder: '备注（可选，例如：副矿工掉线判定准确，但缺矿池具体报错）',
      value: report.verdictNote || '',
    });
    const submitVerdict = async (verdict) => {
      await api.diagVerdict(report.id, { verdict, note: noteInput.value });
      toast('已保存人工标注', 'ok');
      await onDone();
    };
    return h('div', { style: { marginTop: '12px', paddingTop: '10px', borderTop: '1px solid var(--border)', display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
      h('span', { style: { fontSize: '12px', fontWeight: '600' } }, '人工验收：'),
      h('button', { class: `btn btn-sm ${report.verdict === 'accurate' ? 'btn-ok' : ''}`, onclick: () => submitVerdict('accurate') }, '✓ 准确'),
      h('button', { class: `btn btn-sm ${report.verdict === 'partial' ? 'btn-warn' : ''}`, onclick: () => submitVerdict('partial') }, '△ 部分准确'),
      h('button', { class: `btn btn-sm ${report.verdict === 'wrong' ? 'btn-danger' : ''}`, onclick: () => submitVerdict('wrong') }, '✕ 误判'),
      noteInput,
    );
  }

  async function openWorkerModal(worker) {
    await formDialog({
      title: worker ? `编辑节点 · ${worker.name}` : '添加 AI 诊断节点',
      okText: worker ? '保存' : '创建并生成安装命令',
      fields: [
        ...(worker ? [] : [{ name: 'id', label: '节点 ID（英文标识）', placeholder: 'sr201-02', hint: '留空将根据名称自动生成' }]),
        { name: 'name', label: '显示名称', value: worker?.name || '', placeholder: 'SR201-02 (主)', required: true },
        {
          name: 'role',
          label: '角色（主/备）',
          type: 'select',
          value: worker?.role || 'primary',
          options: [
            { value: 'primary', label: '主节点 (primary)' },
            { value: 'backup', label: '备节点 (backup)' },
          ],
        },
        { name: 'priority', label: '优先级（越小越优先）', type: 'number', value: worker?.priority ?? 10, hint: '建议主节点填 10，备节点填 20' },
      ],
      onSubmit: async (vals) => {
        if (worker) {
          await api.diagUpdateWorker(worker.id, { name: vals.name, role: vals.role, priority: Number(vals.priority) });
          toast('节点已更新', 'ok');
          await load();
        } else {
          const res = await api.diagCreateWorker({
            id: vals.id || undefined,
            name: vals.name,
            role: vals.role,
            priority: Number(vals.priority),
          });
          showInstallModal(res);
          await load();
        }
      },
    });
  }

  function showInstallModal(res) {
    const token = res?.token || '';
    const winCmd = res?.install?.winCmd || '';
    const linuxCmd = res?.install?.linuxCmd || '';
    const body = h('div', {},
      h('p', { style: { marginTop: 0 } }, '诊断节点密钥仅在这里显示一次。可保存密钥，或直接在目标矿机执行对应的安装命令。'),
      token ? h('label', { class: 'field' }, '诊断节点密钥',
        h('input', { class: 'input mono', readonly: true, value: token, onfocus: e => e.target.select() })) : null,
      h('div', { style: { fontWeight: '600', marginBottom: '4px' } }, 'Windows 一键安装命令'),
      h('textarea', { class: 'textarea', rows: 4, readonly: true }, winCmd),
      h('div', { class: 'btn-row', style: { margin: '8px 0 14px' } },
        h('button', {
          class: 'btn btn-sm btn-primary',
          onclick: async () => {
            await navigator.clipboard?.writeText(winCmd);
            toast('已复制 Windows 安装命令', 'ok');
          },
        }, '复制 Windows 命令'),
      ),
      h('div', { style: { fontWeight: '600', marginBottom: '4px' } }, 'Linux / macOS 命令'),
      h('textarea', { class: 'textarea', rows: 3, readonly: true }, linuxCmd),
    );
    const { close } = openModal({
      title: `节点接入命令 · ${res.worker?.name || ''}`,
      wide: true,
      body,
      footer: h('button', { class: 'btn btn-primary', onclick: () => close() }, '我已保存，关闭'),
    });
  }

  const isBusyEditing = () => {
    const ae = document.activeElement;
    return !!(ae && el.contains(ae) && /^(INPUT|SELECT|TEXTAREA)$/.test(ae.tagName));
  };
  el.addEventListener('focusout', () => {
    if (pendingRefresh) setTimeout(() => { if (pendingRefresh && !isBusyEditing()) { pendingRefresh = false; load(); } }, 80);
  });
  const unsub = realtime.on('diag.updated', () => {
    if (isBusyEditing()) { pendingRefresh = true; return; }
    load();
  });
  load();
  return () => unsub();
}

function kpiCard(label, value, sub) {
  return h('div', { class: 'card' },
    h('div', { class: 'dim', style: { fontSize: '12px', marginBottom: '6px' } }, label),
    h('div', { style: { fontSize: '26px', fontWeight: '700', lineHeight: '1.1', marginBottom: '6px' } }, value),
    h('div', { class: 'dim', style: { fontSize: '11.5px' } }, sub),
  );
}
