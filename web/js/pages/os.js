// MinerOS 系统镜像页面
import { h, clear, fmtAgo, fmtNum, coinTag, statusBadge } from '../dom.js';
import { api } from '../api.js';
import { store } from '../store.js';
import { toast } from '../realtime.js';
import { pageHeader, openModal } from '../components.js';

export function OsPage(root) {
  const el = h('div');
  root.appendChild(el);
  let data = null;

  async function load() {
    data = await api.os();
    render();
  }

  function render() {
    if (!data) {
      clear(el);
      el.appendChild(h('div', { class: 'skeleton', style: { height: '200px' } }));
      return;
    }
    clear(el);
    el.appendChild(pageHeader('MinerOS 系统镜像', '可装到 U 盘、像 Hive OS 一样即插即跑的矿机 Linux', [
      h('button', { class: 'btn btn-sm', onclick: load }, '↻ 刷新'),
      h('a', { class: 'btn btn-sm btn-primary', href: '#/updates' }, '⬆ 在线升级'),
    ]));
    el.appendChild(imageCard());
    el.appendChild(windowsAgentCard());
    el.appendChild(buildCard());
    el.appendChild(upgradeCard());
    el.appendChild(provisionCard());
    el.appendChild(howToCard());
    if (!data.available) el.appendChild(buildGuideCard());
  }

  function imageCard() {
    const d = data;
    return h('div', { class: 'card mb-20' },
      h('div', { class: 'flex-between', style: { flexWrap: 'wrap', gap: '12px' } },
        h('div', { style: { display: 'flex', gap: '14px', alignItems: 'center' } },
          h('div', { style: { fontSize: '34px' } }, '💿'),
          h('div', {},
            h('div', { style: { fontSize: '17px', fontWeight: '700' } }, `MinerOS ${d.version}`, h('span', { class: 'badge badge-accent', style: { marginLeft: '8px' } }, 'Debian 12')),
            h('div', { class: 'dim', style: { fontSize: '12.5px' } }, d.base || 'Debian 12 bookworm amd64'),
            h('div', { class: 'dim', style: { fontSize: '12px', marginTop: '2px' } },
              d.available
                ? `镜像 ${d.file} · ${fmtNum(d.size / 1024 / 1024, 0)} MB · 构建于 ${fmtAgo(d.builtAt)}`
                : '尚未构建镜像（可先下载离线采集端与 rig.conf）'),
          ),
        ),
        h('div', { class: 'btn-row' },
          d.available
            ? h('a', { class: 'btn btn-primary', href: '/api/os/download', download: '' }, '⬇ 下载 ISO')
            : null,
          h('a', { class: 'btn', href: '/api/os/agent.tar.gz', download: '' }, '⬇ 离线采集端包'),
          h('a', { class: 'btn', href: '/api/os/enrollment-conf', download: 'rig.conf' }, '下载新矿机 rig.conf'),
          d.available ? h('a', { class: 'btn', href: '/api/os/sha256', target: '_blank' }, 'SHA256') : null,
        ),
      ),
      h('div', { class: 'mt-14 flex', style: { gap: '18px', flexWrap: 'wrap', fontSize: '12.5px', color: 'var(--text-2)' } },
        chip('BIOS + UEFI 双启动'),
        chip('U 盘即插即跑'),
        chip('NVIDIA 驱动内置'),
        chip('数据分区持久化'),
        chip('首启自动注册'),
        chip('每 6 小时自动更新采集端'),
      ),
      d.available && d.sha256 ? h('div', { class: 'logview mt-14', style: { maxHeight: '60px' } }, `sha256: ${d.sha256}`) : null,
    );
  }

  function chip(text) {
    return h('span', { class: 'badge badge-muted', style: { fontSize: '11.5px' } }, text);
  }

  /** Windows 采集端一键安装脚本（位于 MinerOS 镜像下载卡片正下方） */
  function windowsAgentCard() {
    const d = data;
    const rigs = d.rigs || [];
    const base = d.defaultServerUrl || location.origin;
    let selectedId = '';
    const scriptUrl = () => (selectedId ? `/api/rigs/${selectedId}/install` : '/api/agent/install.ps1');
    const batUrl = () => (selectedId ? `/api/rigs/${selectedId}/install.bat` : '/api/agent/install.bat');

    const dlBatLink = h('a', { class: 'btn btn-primary', href: batUrl(), download: '' }, '⬇ 下载 install.bat（推荐双击）');
    const dlLink = h('a', { class: 'btn', href: scriptUrl(), download: '' }, '⬇ 下载 .ps1');
    const sel = h('select', {
      class: 'select',
      style: { width: 'auto', minWidth: '210px' },
      onchange: (e) => {
        selectedId = e.target.value;
        dlBatLink.href = batUrl();
        dlLink.href = scriptUrl();
      },
    },
      h('option', { value: '' }, '通用脚本（自动注册新矿机）'),
      ...rigs.map((r) => h('option', { value: r.id }, `专用脚本 · ${r.name}`)),
    );

    async function openScript() {
      try {
        const res = await fetch(scriptUrl(), { credentials: 'same-origin' });
        if (!res.ok) throw new Error(`获取脚本失败 (${res.status})`);
        const text = await res.text();
        const rig = rigs.find((r) => r.id === selectedId);
        const modal = openModal({
          title: rig ? `Windows 安装脚本 · ${rig.name}` : 'Windows 通用安装脚本（自动注册）',
          wide: true,
          body: h('div', {},
            h('p', { class: 'muted', style: { marginTop: 0, fontSize: '13px' } },
              '推荐下载 ', h('code', {}, 'install.bat'), ' 直接双击运行（免执行策略限制、自动提权、报错不闪退）；若使用 ', h('code', {}, '.ps1'), ' 可直接右键「使用 PowerShell 运行」或在管理员 PowerShell 中粘贴：'),
            h('div', { class: 'logview', style: { maxHeight: '320px' } }, text),
          ),
          footer: h('div', { class: 'btn-row' },
            h('button', { class: 'btn', onclick: () => { navigator.clipboard?.writeText(text); toast('已复制安装脚本', 'ok'); } }, '复制脚本'),
            h('a', { class: 'btn btn-primary', href: batUrl(), download: '' }, '⬇ 下载 .bat（推荐）'),
            h('a', { class: 'btn', href: scriptUrl(), download: '' }, '⬇ 下载 .ps1'),
            h('button', { class: 'btn', onclick: () => modal.close() }, '关闭'),
          ),
        });
      } catch (e) { toast(e.message, 'err'); }
    }

    return h('div', { class: 'card mb-20' },
      h('div', { class: 'flex-between', style: { flexWrap: 'wrap', gap: '12px' } },
        h('div', { style: { display: 'flex', gap: '14px', alignItems: 'center' } },
          h('div', { style: { fontSize: '32px' } }, '🪟'),
          h('div', {},
            h('div', { style: { fontSize: '17px', fontWeight: '700' } },
              'Windows 采集端安装脚本',
              h('span', { class: 'badge badge-accent', style: { marginLeft: '8px' } }, 'Windows 10 / 11'),
            ),
            h('div', { class: 'dim', style: { fontSize: '12.5px' } },
              `采集端 v${d.agentVersion || '-'} · 国内镜像加速安装 Node.js、下载采集端、注册 SYSTEM 开机自启计划任务`),
            h('div', { class: 'dim', style: { fontSize: '12px', marginTop: '2px' } },
              `服务器地址：${base}（推荐下载 .bat 双击运行，免 PowerShell 策略拦截且防闪退）`),
          ),
        ),
        h('div', { class: 'btn-row', style: { flexWrap: 'wrap' } },
          sel,
          dlBatLink,
          dlLink,
          h('button', { class: 'btn', onclick: openScript }, '查看 / 复制'),
          h('a', { class: 'btn', href: '/api/agent/bundle', download: '' }, '⬇ 采集端 ZIP'),
        ),
      ),
      h('div', { class: 'mt-14 flex', style: { gap: '18px', flexWrap: 'wrap', fontSize: '12.5px', color: 'var(--text-2)' } },
        chip('自动安装 Node.js 22'),
        chip('支持零矿机自动注册'),
        chip('无 BOM UTF-8 配置'),
        chip('SYSTEM 开机自启'),
        chip('支持在线热升级'),
      ),
    );
  }

  /** 服务器自动构建：进度、手动触发、日志 */
  let buildTimer = null;
  let buildData = null;

  function buildCard() {
    const card = h('div', { class: 'card mb-20', id: 'buildCard' });
    paintBuild(card);
    if (!buildData) {
      api.osBuild().then((d) => { buildData = d; paintBuild(card); scheduleBuildPoll(card); }).catch(() => {});
    } else {
      scheduleBuildPoll(card);
    }
    return card;
  }

  function scheduleBuildPoll(card) {
    if (buildTimer) clearInterval(buildTimer);
    const busy = buildData && ['preparing', 'building', 'publishing'].includes(buildData.build?.state);
    buildTimer = setInterval(async () => {
      if (!document.body.contains(card)) { clearInterval(buildTimer); return; }
      try {
        buildData = await api.osBuild();
        paintBuild(card);
        if (buildData.build?.state === 'done' && busy) { await load(); }
      } catch { /* ignore */ }
    }, busy ? 5000 : 30000);
  }

  function paintBuild(card) {
    clear(card);
    const b = buildData?.build || { state: 'idle', percent: 0, message: '尚未构建', supported: false };
    const img = buildData?.image || data;
    const busy = ['preparing', 'building', 'publishing'].includes(b.state);
    const failed = b.state === 'error';
    const supported = b.supported !== false;

    const stateBadge = busy
      ? h('span', { class: 'badge badge-info' }, `构建中 ${b.percent || 0}%`)
      : failed
        ? h('span', { class: 'badge badge-danger' }, '构建失败')
        : b.state === 'done'
          ? h('span', { class: 'badge badge-ok' }, '已就绪')
          : h('span', { class: 'badge badge-muted' }, '空闲');

    card.append(
      h('div', { class: 'card-title' },
        h('span', {}, '镜像构建（手动）'),
        h('div', { class: 'spacer' }),
        stateBadge,
        h('span', { class: 'dim', style: { fontSize: '11.5px', marginLeft: '10px' } }, 'yl2025.cn 服务器'),
      ),
      h('div', { class: 'muted', style: { fontSize: '12.5px', marginBottom: '10px' } },
        supported
          ? '已关闭定时自动构建以节省服务器算力；需要更新 ISO 时点下方「立即构建」手动触发，构建产物会直接出现在上面的下载按钮里。'
          : '当前服务器未启用镜像构建（缺少 /var/lib/mineros-build）。在服务器上执行 deploy/install.sh --with-iso-build 即可开启。'),
    );

    if (busy || failed) {
      card.appendChild(h('div', { class: 'bar', style: { marginBottom: '6px' } },
        h('i', { style: { width: `${b.percent || 0}%`, background: failed ? 'var(--danger)' : undefined } })));
      card.appendChild(h('div', { class: 'dim', style: { fontSize: '12px', marginBottom: '10px' } },
        `${b.message || ''}${b.elapsedSec ? ` · 已用 ${Math.floor(b.elapsedSec / 60)} 分 ${b.elapsedSec % 60} 秒` : ''}`));
    }

    const stats = h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '12px', marginBottom: '12px' } },
      miniStat('当前镜像', img?.available ? `${fmtNum(img.size / 1024 / 1024, 0)} MB` : '无', img?.builtAt ? `构建于 ${fmtAgo(img.builtAt)}` : '—'),
      miniStat('采集端版本', `v${img?.agentVersion || data?.agentVersion || '-'}`, '随镜像内置'),
      miniStat('构建方式', supported ? '手动触发' : '未启用', supported ? '按需点击「立即构建」' : '需启用'),
    );
    card.appendChild(stats);

    const btn = h('button', {
      class: 'btn btn-primary btn-sm',
      onclick: async (e) => {
        const t = e.target;
        t.disabled = true;
        t.textContent = '已触发…';
        try {
          const r = await api.osStartBuild();
          toast(r.message || '构建已启动', 'ok');
          buildData = await api.osBuild();
          paintBuild(card);
          scheduleBuildPoll(card);
        } catch (err) {
          toast(err.message || '触发失败', 'err');
          t.disabled = false;
          t.textContent = '立即构建';
        }
      },
    }, '立即构建');
    if (busy) { btn.disabled = true; btn.textContent = '构建中…'; }

    card.appendChild(h('div', { class: 'btn-row' },
      btn,
      h('a', { class: 'btn btn-sm', href: '#/updates' }, '升级包管理'),
      b.logTail ? h('button', {
        class: 'btn btn-sm',
        onclick: (e) => {
          const box = card.querySelector('.build-log');
          box.style.display = box.style.display === 'none' ? '' : 'none';
          e.target.textContent = box.style.display === 'none' ? '查看日志' : '收起日志';
        },
      }, '查看日志') : null,
    ));

    if (b.logTail) {
      card.appendChild(h('div', { class: 'logview build-log', style: { display: 'none', maxHeight: '260px', marginTop: '10px' } },
        b.logTail.split('\n').slice(-40).join('\n')));
    }
  }

  /** 在线升级：组件级热更新（不用重装 U 盘）+ 整镜像重刷入口 */
  function upgradeCard() {
    const rigs = (data.rigs || []).filter((r) => (r.os || r.os_info || '').includes('MinerOS') || r.osImageVersion);
    const online = rigs.filter((r) => r.online);
    const outdated = rigs.filter((r) => r.agentVersion && data.agentVersion && cmpVersion(r.agentVersion, data.agentVersion) < 0);
    return h('div', { class: 'card mb-20' },
      h('div', { class: 'card-title' }, h('span', {}, '在线升级'), h('div', { class: 'spacer' }),
        h('span', { class: 'badge badge-accent' }, '免重装')),
      h('div', { class: 'muted', style: { fontSize: '13px', lineHeight: '1.8', marginBottom: '12px' } },
        '矿机跑起来以后再换系统，不用拔 U 盘重刷：',
        h('b', {}, '采集端、挖矿程序、驱动/系统组件'),
        '都可以在「在线升级中心」选版本一键下发，矿机自己下载、校验 SHA256、原子替换、重启矿工，旧版本保留可回滚。',
      ),
      h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '12px', marginBottom: '14px' } },
        miniStat('MinerOS 矿机', `${rigs.length} 台`, `${online.length} 台在线`),
        miniStat('采集端版本', `v${data.agentVersion || '-'}`, `${outdated.length} 台待升级`),
        miniStat('镜像版本', `v${data.version || '-'}`, data.available ? '服务器已就绪' : '未构建'),
      ),
      h('div', { class: 'btn-row' },
        h('a', { class: 'btn btn-primary btn-sm', href: '#/updates' }, '打开在线升级中心'),
        outdated.length ? h('button', {
          class: 'btn btn-sm',
          onclick: async () => {
            try {
              const r = await api.pushUpdate({ kind: 'agent', rigIds: outdated.map((x) => x.id) });
              toast(`已下发采集端升级：${r.queued} 台`, 'ok');
            } catch (e) { toast(e.message, 'err'); }
          },
        }, `升级 ${outdated.length} 台采集端`) : null,
        data.available ? h('button', {
          class: 'btn btn-sm',
          onclick: () => showReflash(),
        }, '整镜像重刷说明') : null,
      ),
    );
  }

  function miniStat(label, value, sub) {
    return h('div', { style: { padding: '12px 14px', borderRadius: '10px', background: 'var(--bg-2)', border: '1px solid var(--border)' } },
      h('div', { class: 'dim', style: { fontSize: '11.5px' } }, label),
      h('div', { style: { fontSize: '19px', fontWeight: '700', margin: '2px 0' } }, value),
      h('div', { class: 'dim', style: { fontSize: '11.5px' } }, sub));
  }

  function showReflash() {
    openModal({
      title: '整镜像重刷（大版本升级用）',
      wide: true,
      body: h('div', {},
        h('p', { class: 'muted', style: { marginTop: 0, fontSize: '13px' } },
          '小的版本更新直接走「在线升级中心」即可。只有内核、内核驱动这类底层变化，才需要换整镜像：'),
        h('div', { class: 'logview' },
          '# 1. 控制台下载新 ISO\n' +
          '#    「系统镜像」页 → 下载 ISO\n\n' +
          '# 2. Windows 上重刷 U 盘（先备份 MINERDATA 分区，包括 mineros-data.ext4）\n' +
          '.\\os\\tools\\flash-usb.ps1 -Iso .\\os\\dist\\mineros-1.0.0-amd64.iso -KeepConfig\n\n' +
          '# 3. 矿机关机 → 插 U 盘 → 开机\n' +
          '#    启动前将备份的持久化文件恢复到新盘的 MINERDATA 分区\n\n' +
          '# 4. 老 U 盘可以留着做应急备用盘'),
        h('div', { class: 'hint mt-14' }, 'KeepConfig 仅保存 rig.conf。设备身份与已安装版本需要另行备份持久化文件。'),
      ),
      footer: h('div', { class: 'btn-row' }, h('button', { class: 'btn', onclick: () => document.querySelector('.modal-backdrop')?.remove() }, '知道了')),
    });
  }

  function cmpVersion(a, b) {
    const pa = String(a || '0').split(/[.\-+]/).map((x) => Number(x) || 0);
    const pb = String(b || '0').split(/[.\-+]/).map((x) => Number(x) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d;
    }
    return 0;
  }

  function provisionCard() {
    const rigs = data.rigs || [];
    const base = data.defaultServerUrl || location.origin;
    const card = h('div', { class: 'card pad-0 mb-20' });
    card.appendChild(h('div', { class: 'card-title', style: { padding: '16px 18px 12px' } },
      h('span', {}, '为矿机生成 U 盘配置（rig.conf）'),
      h('div', { class: 'spacer' }),
      h('span', { class: 'dim', style: { fontSize: '12px' } }, `服务器地址：${base}`),
    ));
    if (!rigs.length) {
      card.appendChild(h('div', { class: 'empty', style: { padding: '26px' } }, h('p', {}, '还没有矿机，先在「矿机」里添加。')));
      return card;
    }
    card.appendChild(h('table', { class: 'table' },
      h('thead', {}, h('tr', {}, h('th', {}, '矿机'), h('th', {}, '币种'), h('th', {}, '系统'), h('th', {}, '采集端'), h('th', {}, '状态'), h('th', {}, ''))),
      h('tbody', {}, ...rigs.map((r) => h('tr', {},
        h('td', { style: { fontWeight: '600' } }, h('a', { href: `#/rig/${r.id}` }, r.name)),
        h('td', {}, coinTag(r.coin)),
        h('td', { class: 'dim' }, r.os || '—'),
        h('td', { class: 'dim mono' }, r.agentVersion ? `v${r.agentVersion}` : '—'),
        h('td', {}, r.online ? h('span', { class: 'badge badge-ok' }, '在线') : h('span', { class: 'badge badge-muted' }, '离线')),
        h('td', {}, h('div', { class: 'btn-row' },
          h('a', { class: 'btn btn-sm', href: `/api/os/rig-conf/${r.id}`, download: '' }, '下载 rig.conf'),
          h('button', { class: 'btn btn-sm', onclick: () => showRigConf(r) }, '查看'),
        )),
      ))),
    ));
    return card;
  }

  async function showRigConf(rig) {
    try {
      const text = await (await fetch(`/api/os/rig-conf/${rig.id}`)).text();
      const modal = openModal({
        title: `rig.conf · ${rig.name}`,
        body: h('div', {},
          h('p', { class: 'muted', style: { marginTop: 0 } }, '把这个文件放到 U 盘根目录（或 FAT32 数据分区），MinerOS 首次启动会自动读取。'),
          h('div', { class: 'logview' }, text),
        ),
        footer: h('div', { class: 'btn-row' },
          h('button', { class: 'btn', onclick: () => { navigator.clipboard?.writeText(text); toast('已复制', 'ok'); } }, '复制'),
          h('button', { class: 'btn btn-primary', onclick: () => modal.close() }, '关闭'),
        ),
      });
    } catch (e) { toast(e.message, 'err'); }
  }

  function howToCard() {
    return h('div', { class: 'card mb-20' },
      h('div', { class: 'card-title mb-14' }, '三步装到 U 盘'),
      h('ol', { style: { margin: 0, paddingLeft: '20px', fontSize: '13px', color: 'var(--text-2)', lineHeight: '2' } },
        h('li', {}, '下载 ISO（或在本机 Linux/WSL2 用 ', h('code', {}, 'os/build/build.sh'), ' 自行构建）'),
        h('li', {}, 'Windows 管理员 PowerShell 运行 ', h('code', {}, 'os\\tools\\flash-usb.ps1 -Iso <ISO路径>'),
          '，选择 U 盘后自动烧录（会清空 U 盘）'),
        h('li', {}, '运行 provision-usb.ps1 -DriveNumber <盘号> -RigConf <配置文件>，创建可写分区后从这只 U 盘启动'),
      ),
      h('div', { class: 'mt-14 dim', style: { fontSize: '12.5px' } },
        '新矿机 rig.conf 含 15 分钟一次性凭据。使用旧版镜像时，请先创建矿机，再下载该矿机的专属 rig.conf。'),
    );
  }

  function buildGuideCard() {
    return h('div', { class: 'card', style: { borderColor: 'rgba(255,176,32,.3)' } },
      h('div', { class: 'card-title mb-14' }, '⚠ 还没有构建 ISO'),
      h('p', { class: 'muted', style: { marginTop: 0, fontSize: '13px' } },
        '镜像必须在 Linux 环境构建（Debian/Ubuntu/WSL2/Docker）。Windows 上一键：'),
      h('div', { class: 'logview' },
        'os\\tools\\build.ps1\n\n# 首次准备（管理员 PowerShell）\nwsl --install -d Ubuntu\n# Ubuntu 里执行一次：\nsudo apt update && sudo apt install -y live-build debootstrap xorriso mtools dosfstools squashfs-tools \\\n  syslinux syslinux-common isolinux grub-pc-bin grub-efi-amd64-bin rsync curl wget gnupg xz-utils zstd parted\n\n# 构建（约 20-40 分钟）\nos\\tools\\build.ps1'),
      h('div', { class: 'dim mt-14', style: { fontSize: '12px' } },
        '构建完成后刷新本页即可看到 ISO 下载与 SHA256。详细信息见 docs/MinerOS镜像说明.md'),
    );
  }

  load().catch((e) => {
    clear(el);
    el.appendChild(h('div', { class: 'empty' }, h('p', {}, `加载失败：${e.message}`)));
  });
  return () => { if (buildTimer) clearInterval(buildTimer); };
}
