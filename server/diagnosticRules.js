import { num, round } from '../shared/util.js';

function avg(arr) {
  return arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
}

export function detectSignals({ rig, sample, cfg, t, win, sustained }) {
  const signals = [];
  const recent5m = win.filter((x) => x.t >= t - 5 * 60_000);
  const baselineWin = win.filter((x) => x.t < t - 5 * 60_000 && x.t >= t - 60 * 60_000);
  const win10m = win.filter((x) => x.t >= t - 10 * 60_000);
  const win15m = win.filter((x) => x.t >= t - 15 * 60_000);

  // 1. 主机离线 / 频繁掉线
  const offlineDurMs = !rig.online && rig.last_seen ? t - rig.last_seen : 0;
  if (!rig.online && offlineDurMs >= cfg.offlineGraceSec * 1000) {
    signals.push({
      type: 'offline_sustained',
      scope: 'host',
      severity: 'critical',
      message: `矿机持续离线 ${Math.round(offlineDurMs / 1000)} 秒`,
      value: Math.round(offlineDurMs / 1000),
      ts: t,
    });
  }
  let flaps = 0;
  for (let i = 1; i < win15m.length; i++) {
    if (win15m[i - 1].online && !win15m[i].online) flaps++;
  }
  if (flaps >= 3) {
    signals.push({
      type: 'offline_flapping',
      scope: 'host',
      severity: 'warning',
      message: `15 分钟内频繁掉线 ${flaps} 次`,
      value: flaps,
      ts: t,
    });
  }

  if (rig.online) {
    // 2. 主矿工异常（停机或算力骤降）
    const primaryDown = !!rig.flight_sheet_id && (sample.primaryState === 'stopped' || sample.primaryState === 'error');
    if (sustained(rig.id, 'primary_down', primaryDown, cfg.minerDownSec * 1000, t)) {
      signals.push({
        type: 'primary_miner_down',
        scope: 'primary',
        severity: 'critical',
        message: `主矿工 (${rig.miner_name || rig.coin}) 状态为 ${sample.primaryState}`,
        value: sample.primaryHash,
        ts: t,
      });
    }
    const pBase = avg(baselineWin.map((x) => x.primaryHash).filter((v) => v > 0));
    const pRec = avg(recent5m.map((x) => x.primaryHash));
    const pDropPct = pBase && pBase > 0 && pRec !== null ? Math.max(0, (1 - pRec / pBase) * 100) : 0;
    if (sustained(rig.id, 'primary_drop', pBase > 0 && pDropPct >= cfg.hashDropPct, cfg.hashDropSec * 1000, t)) {
      signals.push({
        type: 'primary_hashrate_drop',
        scope: 'primary',
        severity: pRec === 0 ? 'critical' : 'warning',
        message: `主矿工算力下降 ${round(pDropPct, 1)}%（近 5m 均值 ${round(pRec, 1)} vs 基线 ${round(pBase, 1)}）`,
        value: round(pDropPct, 1),
        ts: t,
      });
    }

    // 3. 副矿工异常（双挖场景，如 XMR 稳定但 GPU PRL 消失）
    if (rig.secondary_flight_sheet_id) {
      const secDown = sample.secondaryState === 'stopped' || sample.secondaryState === 'error';
      if (sustained(rig.id, 'secondary_down', secDown, cfg.minerDownSec * 1000, t)) {
        signals.push({
          type: 'secondary_miner_down',
          scope: 'secondary',
          severity: 'critical',
          message: `副矿工 (${rig.secondary_miner_name || rig.secondary_coin}) 状态为 ${sample.secondaryState}`,
          value: sample.secondaryHash,
          ts: t,
        });
      }
      const sBase = avg(baselineWin.filter((x) => x.secondaryConfigured).map((x) => x.secondaryHash).filter((v) => v > 0));
      const sRec = avg(recent5m.filter((x) => x.secondaryConfigured).map((x) => x.secondaryHash));
      const sDropPct = sBase && sBase > 0 && sRec !== null ? Math.max(0, (1 - sRec / sBase) * 100) : 0;
      const sZero = sBase > 0 && sRec === 0;
      if (sustained(rig.id, 'secondary_drop', sBase > 0 && (sZero || sDropPct >= cfg.hashDropPct), cfg.hashDropSec * 1000, t)) {
        signals.push({
          type: 'secondary_hashrate_drop',
          scope: 'secondary',
          severity: sZero ? 'critical' : 'warning',
          message: `副矿工 (${rig.secondary_coin}) 算力下降 ${round(sDropPct, 1)}%（近 5m 均值 ${round(sRec, 1)} vs 基线 ${round(sBase, 1)}）`,
          value: round(sDropPct, 1),
          ts: t,
        });
      }
    }

    // 4. 滑动窗口增量拒绝率突增（不被历史大基数稀释）
    if (win10m.length >= 2) {
      const first = win10m[0];
      const last = win10m[win10m.length - 1];
      const dA = Math.max(0, last.primaryAccepted - first.primaryAccepted);
      const dR = Math.max(0, last.primaryRejected - first.primaryRejected);
      if (dA + dR >= cfg.minWindowShares) {
        const pct = (dR / (dA + dR)) * 100;
        if (pct >= cfg.rejectPct) {
          signals.push({
            type: 'window_rejected_spike',
            scope: 'primary',
            severity: pct >= 20 ? 'critical' : 'warning',
            message: `主矿工近 10 分钟拒绝率突增至 ${round(pct, 1)}%（+${dR}/+${dA + dR}）`,
            value: round(pct, 1),
            ts: t,
          });
        }
      }
      if (rig.secondary_flight_sheet_id) {
        const sdA = Math.max(0, last.secondaryAccepted - first.secondaryAccepted);
        const sdR = Math.max(0, last.secondaryRejected - first.secondaryRejected);
        if (sdA + sdR >= cfg.minWindowShares) {
          const spct = (sdR / (sdA + sdR)) * 100;
          if (spct >= cfg.rejectPct) {
            signals.push({
              type: 'secondary_rejected_spike',
              scope: 'secondary',
              severity: spct >= 20 ? 'critical' : 'warning',
              message: `副矿工近 10 分钟拒绝率突增至 ${round(spct, 1)}%（+${sdR}/+${sdA + sdR}）`,
              value: round(spct, 1),
              ts: t,
            });
          }
        }
      }
    }

    // 5. 过热（单机独立温度上限优先 > 诊断默认阈值；GPU 核心 / GPU 热点 / CPU 核心 / VRM 供电 分开判定）
    const rigLimit = num(rig.max_temp_c);
    const gpuLimit = rigLimit ?? cfg.gpuTempC;
    const cpuLimit = rigLimit ?? cfg.cpuTempC;
    const hotGpu = sample.gpuTemp !== null && sample.gpuTemp >= gpuLimit;
    const hotGpuHotspot = sample.gpuHotspotMax !== null && sample.gpuHotspotMax >= cfg.gpuHotspotTempC;
    const hotCpu = sample.cpuTemp !== null && sample.cpuTemp >= cpuLimit;
    const hotVrm = sample.vrmTemp !== null && sample.vrmTemp >= cfg.vrmTempC;
    const wdHot = sample.watchdogState === 'hot' || sample.watchdogState === 'cooling';
    if (sustained(rig.id, 'thermal_high', hotGpu || hotGpuHotspot || hotCpu || hotVrm || wdHot, cfg.tempSec * 1000, t)) {
      const parts = [];
      if (hotGpu) parts.push(`GPU ${sample.gpuTemp}°C (上限 ${gpuLimit}°C)`);
      if (hotGpuHotspot) parts.push(`GPU 热点 ${sample.gpuHotspotMax}°C`);
      if (hotCpu) parts.push(`CPU ${sample.cpuTemp}°C (上限 ${cpuLimit}°C)`);
      if (hotVrm) parts.push(`VRM ${sample.vrmTemp}°C`);
      if (wdHot) parts.push(`看门狗 ${sample.watchdogState}`);
      signals.push({
        type: 'thermal_high',
        scope: 'host',
        severity: 'critical',
        message: `温度过高：${parts.join(' / ')}`,
        value: Math.max(sample.gpuTemp ?? 0, sample.gpuHotspotMax ?? 0, sample.cpuTemp ?? 0, sample.vrmTemp ?? 0),
        ts: t,
      });
    }

    // 6. 看门狗反复重启 / blocked
    const minRestarts = win15m.length ? Math.min(...win15m.map((x) => x.watchdogRestarts)) : sample.watchdogRestarts;
    const deltaRestarts = Math.max(0, sample.watchdogRestarts - minRestarts);
    if (sample.watchdogState === 'blocked' || deltaRestarts >= cfg.watchdogRestarts15m) {
      signals.push({
        type: 'watchdog_loop',
        scope: 'primary',
        severity: 'critical',
        message: sample.watchdogState === 'blocked'
          ? `看门狗触发重启上限并锁定 (累计重启 ${sample.watchdogRestarts} 次)`
          : `15 分钟内看门狗反复重启 ${deltaRestarts} 次`,
        value: deltaRestarts || sample.watchdogRestarts,
        ts: t,
      });
    }

    // 7. 矿池链路持续高丢包（TCP 建连或 ICMP 丢包）
    const pLoss = Math.max(sample.primaryTcpLoss ?? 0, sample.primaryPingLoss ?? 0);
    if (sustained(rig.id, 'primary_pool_loss', (sample.primaryTcpLoss !== null && sample.primaryTcpLoss >= cfg.poolLossPct) || (sample.primaryPingLoss !== null && sample.primaryPingLoss >= 20), 180_000, t)) {
      signals.push({
        type: 'pool_packet_loss',
        scope: 'primary',
        severity: pLoss >= 50 ? 'critical' : 'warning',
        message: `主矿池网络丢包率过高：TCP ${sample.primaryTcpLoss ?? '—'}% / Ping ${sample.primaryPingLoss ?? '—'}%`,
        value: pLoss,
        ts: t,
      });
    }
    if (rig.secondary_flight_sheet_id) {
      const sLoss = Math.max(sample.secondaryTcpLoss ?? 0, sample.secondaryPingLoss ?? 0);
      if (sustained(rig.id, 'secondary_pool_loss', (sample.secondaryTcpLoss !== null && sample.secondaryTcpLoss >= cfg.poolLossPct) || (sample.secondaryPingLoss !== null && sample.secondaryPingLoss >= 20), 180_000, t)) {
        signals.push({
          type: 'pool_packet_loss',
          scope: 'secondary',
          severity: sLoss >= 50 ? 'critical' : 'warning',
          message: `副矿池网络丢包率过高：TCP ${sample.secondaryTcpLoss ?? '—'}% / Ping ${sample.secondaryPingLoss ?? '—'}%`,
          value: sLoss,
          ts: t,
        });
      }
    }
  }
  return signals;
}
