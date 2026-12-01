// 历史数据聚合：把 10s 级 GPU 采样压缩成按分钟对齐的曲线，供图表使用
import { now, num } from '../shared/util.js';

const BUCKET_MS = 5 * 60_000;

/** 按时间范围自动选择聚合粒度（秒） */
export function pickGranularity(rangeMs) {
  if (rangeMs <= 3 * 3600_000) return 60;
  if (rangeMs <= 24 * 3600_000) return 300;
  if (rangeMs <= 7 * 24 * 3600_000) return 900;
  return 3600;
}

export class History {
  constructor(db) {
    this.db = db;
  }

  /** 机群总算力/功耗曲线（按币种分别汇总，跨多个 5 分钟桶时取均值避免放大） */
  fleetSeries({ from, to, granularity, coin = null }) {
    const step = Math.max(60, Number(granularity) || pickGranularity(to - from)) * 1000;
    const rows = this.db.db.prepare(`SELECT coin, ts, hashrate, rigs, power, accepted, rejected FROM buckets
      WHERE ts BETWEEN ? AND ? ${coin ? 'AND coin = ?' : ''} ORDER BY ts ASC`).all(from, to, ...(coin ? [coin] : []));
    // 先按 (step, ts) 聚合各币种，再在 step 内对不同时间桶取平均
    const byStep = new Map();
    for (const r of rows) {
      const key = Math.floor(r.ts / step) * step;
      let s = byStep.get(key);
      if (!s) { s = { ts: key, buckets: new Map(), coinSum: {}, coinCnt: {} }; byStep.set(key, s); }
      let b = s.buckets.get(r.ts);
      if (!b) { b = { hashrate: 0, power: 0, rigs: 0, accepted: 0, rejected: 0 }; s.buckets.set(r.ts, b); }
      b.hashrate += num(r.hashrate) ?? 0;
      b.power += num(r.power) ?? 0;
      b.rigs += num(r.rigs) ?? 0;
      b.accepted += num(r.accepted) ?? 0;
      b.rejected += num(r.rejected) ?? 0;
      s.coinSum[r.coin] = (s.coinSum[r.coin] || 0) + (num(r.hashrate) ?? 0);
      s.coinCnt[r.coin] = (s.coinCnt[r.coin] || 0) + 1;
    }
    return [...byStep.values()].map((s) => {
      const list = [...s.buckets.values()];
      const n = list.length || 1;
      const coins = {};
      for (const c of Object.keys(s.coinSum)) coins[c] = round2(s.coinSum[c] / (s.coinCnt[c] || 1));
      return {
        ts: s.ts,
        hashrate: round2(list.reduce((a, b) => a + b.hashrate, 0) / n),
        power: round2(list.reduce((a, b) => a + b.power, 0) / n),
        rigs: Math.round(list.reduce((a, b) => a + b.rigs, 0) / n),
        accepted: Math.max(...list.map((b) => b.accepted), 0),
        rejected: Math.max(...list.map((b) => b.rejected), 0),
        coins,
      };
    }).sort((a, b) => a.ts - b.ts);
  }

  /** 单机曲线：优先 rig_buckets，跨多个 5 分钟桶时取均值避免放大 */
  rigSeries(rigId, { from, to, granularity }) {
    const step = Math.max(60, Number(granularity) || pickGranularity(to - from)) * 1000;
    const rows = this.db.db.prepare(`SELECT ts, hashrate, power, temp_max, fan_max, accepted, rejected, samples
      FROM rig_buckets WHERE rig_id = ? AND ts BETWEEN ? AND ? ORDER BY ts ASC`).all(rigId, from, to);
    const byStep = new Map();
    for (const r of rows) {
      const key = Math.floor(r.ts / step) * step;
      let agg = byStep.get(key);
      if (!agg) {
        agg = { ts: key, hashrate: 0, power: 0, tempMax: 0, fanMax: 0, accepted: 0, rejected: 0, n: 0 };
        byStep.set(key, agg);
      }
      agg.hashrate += num(r.hashrate) ?? 0;
      agg.power += num(r.power) ?? 0;
      agg.tempMax = Math.max(agg.tempMax, num(r.temp_max) ?? 0);
      agg.fanMax = Math.max(agg.fanMax, num(r.fan_max) ?? 0);
      agg.accepted = Math.max(agg.accepted, num(r.accepted) ?? 0);
      agg.rejected = Math.max(agg.rejected, num(r.rejected) ?? 0);
      agg.n += 1;
    }
    return [...byStep.values()].map((a) => ({
      ...a,
      hashrate: round2(a.hashrate / (a.n || 1)),
      power: round2(a.power / (a.n || 1)),
      tempMax: a.tempMax || null,
      fanMax: a.fanMax || null,
    })).sort((a, b) => a.ts - b.ts);
  }

  /** 逐卡曲线（直接读 10s 采样，按 GPU 分组） */
  gpuSeries(rigId, { from, to, granularity }) {
    const step = Math.max(60, Number(granularity) || pickGranularity(to - from)) * 1000;
    const rows = this.db.gpuSamples(rigId, from, to, 20000);
    const byGpu = new Map();
    for (const r of rows) {
      const key = Math.floor(r.ts / step) * step;
      if (!byGpu.has(r.gpuIndex)) byGpu.set(r.gpuIndex, new Map());
      const steps = byGpu.get(r.gpuIndex);
      let agg = steps.get(key);
      if (!agg) { agg = { ts: key, hashrate: [], temp: [], fan: [], power: [], util: [], name: r.name }; steps.set(key, agg); }
      for (const k of ['hashrate', 'temp', 'fan', 'power', 'util']) {
        const v = num(r[k]);
        if (v !== null) agg[k].push(v);
      }
    }
    const gpus = [];
    for (const [index, steps] of [...byGpu.entries()].sort((a, b) => a[0] - b[0])) {
      const series = [...steps.values()].sort((a, b) => a.ts - b.ts);
      const avg = (arr) => (arr.length ? Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 100) / 100 : null);
      gpus.push({
        index,
        name: series[0]?.name || `GPU ${index}`,
        points: series.map((s) => ({
          ts: s.ts,
          hashrate: avg(s.hashrate),
          temp: avg(s.temp),
          fan: avg(s.fan),
          power: avg(s.power),
          util: avg(s.util),
        })),
      });
    }
    return gpus;
  }

  /** 把最近 5 分钟聚合写入房间桶（每 5 分钟一次），由定时任务调用 */
  rollup() {
    const t = now();
    const windowMs = 5 * 60_000;
    const from = Math.floor((t - windowMs) / windowMs) * windowMs;
    const to = from + windowMs;
    const rigs = this.db.listRigs();
    let n = 0;
    for (const rig of rigs) {
      // 先按采样时刻 ts 对多卡求和得到整机算力/功耗，再对 5 分钟窗口取平均
      const rows = this.db.db.prepare(`SELECT COUNT(*) AS n, AVG(hr) AS hr, AVG(pw) AS pw,
        MAX(tmax) AS tmax, MAX(fmax) AS fmax FROM (
          SELECT ts, SUM(hashrate) AS hr, SUM(power) AS pw, MAX(temp) AS tmax, MAX(fan) AS fmax
          FROM gpu_samples WHERE rig_id = ? AND ts >= ? AND ts < ? GROUP BY ts
        )`).get(rig.id, from, to);
      if (!rows || !rows.n) continue;
      this.db.insertRigBucket(rig.id, from, {
        hashrate: round2(rows.hr),
        power: round2(rows.pw),
        tempMax: round2(rows.tmax),
        fanMax: round2(rows.fmax),
        accepted: rig.accepted || 0,
        rejected: rig.rejected || 0,
        samples: rows.n,
      });
      n++;
    }
    // 币种汇总（含双挖副币种）
    this.rollupCoins(from);
    return n;
  }

  rollupCoins(ts) {
    const rigs = this.db.listRigs();
    const byCoin = new Map();
    const ensure = (coin) => {
      if (!byCoin.has(coin)) byCoin.set(coin, { hashrate: 0, rigs: 0, power: 0, accepted: 0, rejected: 0 });
      return byCoin.get(coin);
    };
    for (const r of rigs) {
      const c = ensure(r.coin);
      if (r.online) {
        c.hashrate += num(r.total_hashrate) ?? 0;
        c.rigs += 1;
        c.power += num(r.power_w) ?? 0;
      }
      c.accepted += num(r.accepted) ?? 0;
      c.rejected += num(r.rejected) ?? 0;
      // 双挖副币种：计入算力与份额，功耗仍归主币种避免重复计算
      if (r.secondary_flight_sheet_id && r.secondary_coin) {
        const sc = ensure(r.secondary_coin);
        if (r.online) sc.hashrate += num(r.secondary_hashrate) ?? 0;
        sc.accepted += num(r.secondary_accepted) ?? 0;
        sc.rejected += num(r.secondary_rejected) ?? 0;
      }
    }
    for (const [coin, v] of byCoin) {
      this.db.insertBucket(coin, ts, {
        hashrate: round2(v.hashrate), rigs: v.rigs, power: round2(v.power),
        accepted: v.accepted, rejected: v.rejected,
      });
    }
  }

  /** 保留策略：GPU 明细 7 天，桶 90 天 */
  purge() {
    const t = now();
    this.db.purgeGpuSamples(t - 7 * 86400_000);
    this.db.db.prepare('DELETE FROM rig_buckets WHERE ts < ?').run(t - 90 * 86400_000);
    this.db.db.prepare('DELETE FROM buckets WHERE ts < ?').run(t - 90 * 86400_000);
    this.db.db.prepare('DELETE FROM events WHERE ts < ?').run(t - 30 * 86400_000);
    this.db.db.prepare("DELETE FROM alerts WHERE state = 'resolved' AND resolved_at < ?").run(t - 30 * 86400_000);
    this.db.q.purgeSessions.run(t);
  }
}

function round2(v) {
  const n = num(v);
  return n === null ? null : Math.round(n * 100) / 100;
}
