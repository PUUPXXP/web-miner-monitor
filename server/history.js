// 历史数据聚合：把 10s 级 GPU 采样压缩成按分钟对齐的曲线，供图表使用
import { now, num } from '../shared/util.js';

import { discreteVendor } from './discreteGpu.js';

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
    return this.db.db.prepare(`SELECT CAST(ts / ? AS INTEGER) * ? AS ts,
      ROUND(AVG(hashrate),2) AS hashrate, ROUND(AVG(power),2) AS power,
      MAX(temp_max) AS tempMax, MAX(fan_max) AS fanMax, MAX(accepted) AS accepted,
      MAX(rejected) AS rejected, COUNT(*) AS n FROM rig_buckets WHERE rig_id=? AND ts BETWEEN ? AND ?
      GROUP BY CAST(ts / ? AS INTEGER) ORDER BY ts`).all(step, step, rigId, from, to, step);
  }

  /** 逐卡曲线（直接读 10s 采样，按 GPU 分组） */
  gpuSeries(rigId, { from, to, granularity }) {
    const step = Math.max(60, Number(granularity) || pickGranularity(to - from)) * 1000;
    const rows = this.db.db.prepare(`SELECT gpu_index, CAST(ts / ? AS INTEGER) * ? AS bucket,
      MIN(name) AS name, AVG(hashrate) AS hashrate, AVG(temp) AS temp, AVG(fan) AS fan,
      AVG(power) AS power, AVG(util) AS util FROM gpu_samples
      WHERE rig_id = ? AND ts BETWEEN ? AND ? GROUP BY gpu_index, bucket ORDER BY gpu_index, bucket`)
      .all(step, step, rigId, from, to);
    const gpus = [];
    for (const row of rows) {
      if (!discreteVendor(row.name)) continue;
      let gpu = gpus.at(-1);
      if (gpu?.index !== row.gpu_index) {
        gpu = { index: row.gpu_index, name: row.name || `GPU ${row.gpu_index}`, points: [] };
        gpus.push(gpu);
      }
      gpu.points.push({ ts: row.bucket, hashrate: round2(row.hashrate), temp: round2(row.temp),
        fan: round2(row.fan), power: round2(row.power), util: round2(row.util) });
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
      let rows = this.db.db.prepare(`SELECT COUNT(*) AS n, AVG(hashrate) AS hr, AVG(power) AS pw,
        MAX(temp) AS tmax, MAX(fan) AS fmax FROM rig_samples WHERE rig_id=? AND ts>=? AND ts<?`).get(rig.id,from,to);
      if (!rows.n) rows = this.db.db.prepare(`SELECT COUNT(*) AS n, AVG(hr) AS hr, AVG(pw) AS pw,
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
    this.rollupCoins(to);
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
    this.db.db.prepare('DELETE FROM rig_samples WHERE ts < ?').run(t - 7 * 86400_000);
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
