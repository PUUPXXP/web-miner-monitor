// 外部行情/网络数据：CoinLore/CoinGecko 价格、门罗与 Pearl 网络算力。带 5 分钟缓存，失败不影响系统
import { num, now } from '../shared/util.js';

const PRICE_TTL = 5 * 60_000;

export class NetworkStats {
  constructor(log) {
    this.log = log;
    this.cache = { t: 0, price: {}, net: {} };
    this.fetching = null;
  }

  /** 统一 JSON GET：失败抛错，交由调用方处理 */
  async fetchJson(url) {
    const r = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'web-miner-monitor/1.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }

  /** CoinLore 聚合行情兜底（国内机房可访问；id=28 为 Monero，id=90 为 Bitcoin） */
  async coinloreTicker(id) {
    try {
      const r = await fetch(`https://api.coinlore.net/api/ticker/?id=${id}`, {
        headers: { accept: 'application/json', 'user-agent': 'web-miner-monitor/1.0' },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) return null;
      const j = await r.json();
      const t = Array.isArray(j) ? j[0] : null;
      if (!t || !num(t.price_usd)) return null;
      return { usd: num(t.price_usd), change24h: num(t.percent_change_24h), source: 'coinlore' };
    } catch {
      return null;
    }
  }

  async refresh(force = false) {
    if (!force && now() - this.cache.t < PRICE_TTL) return this.cache;
    if (this.fetching) return this.fetching;
    this.fetching = (async () => {
      const out = { t: now(), price: {}, net: {} };

      // XMR 价格：CoinLore 优先，CoinGecko 兜底；两者都失败才告警，避免每 5 分钟刷屏
      let xmr = await this.coinloreTicker('28');
      if (!xmr) {
        try {
          const r = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=monero&vs_currencies=usd,cny&include_24hr_change=true', {
            headers: { accept: 'application/json', 'user-agent': 'web-miner-monitor/1.0' },
            signal: AbortSignal.timeout(8000),
          });
          if (r.ok) {
            const j = await r.json();
            if (num(j?.monero?.usd)) {
              xmr = {
                usd: num(j.monero.usd), cny: num(j.monero.cny),
                change24h: num(j.monero.usd_24h_change),
              };
            }
          }
        } catch { /* 忽略 */ }
      }
      if (xmr) out.price.XMR = xmr;
      else this.log?.warn?.('XMR 价格获取失败: CoinLore 与 CoinGecko 均不可用');

      // 门罗网络算力/难度/高度
      try {
        const j = await this.fetchJson('https://moneroblocks.info/api/get_stats');
        out.net.XMR = {
          hashrate: num(j.hashrate),
          difficulty: num(j.difficulty),
          height: num(j.height),
          lastReward: num(j.last_reward) ? num(j.last_reward) / 1e12 : null,
        };
      } catch { /* 忽略 */ }

      // PRL 行情/全网算力：WhatToMine + Kryptex 双源并行（不再依赖已失效的 Gate.io 与 MiningPoolStats）
      const [wtmR, poolR, ratesR] = await Promise.allSettled([
        this.fetchJson('https://whattomine.com/coins/469.json'),
        this.fetchJson('https://pool.kryptex.com/prl/api/v1/pool/stats'),
        this.fetchJson('https://pool.kryptex.com/api/v1/rates'),
      ]);
      const wtm = wtmR.status === 'fulfilled' ? wtmR.value : null;
      const pool = poolR.status === 'fulfilled' ? poolR.value : null;
      const rates = ratesR.status === 'fulfilled' ? ratesR.value : null;

      // 全网算力优先 WhatToMine nethash，Kryptex net_hashrate 互备；出块参数同源
      const hashrate = num(wtm?.nethash) || num(pool?.net_hashrate);
      const difficulty = num(wtm?.difficulty) ?? num(pool?.difficulty?.default);
      const height = num(wtm?.last_block) ?? num(pool?.height);
      const blockTime = num(wtm?.block_time) ?? num(pool?.block_time);
      const blockReward = num(wtm?.block_reward) ?? num(pool?.block_reward);
      if (hashrate || difficulty || height) {
        out.net.PRL = { hashrate, difficulty, height, blockTime, blockReward };
      }

      // BTC USD：Kryptex rates 优先，CoinLore id=90 兜底（用于 WhatToMine BTC 计价换算）
      let btcUsd = num(rates?.crypto?.BTC);
      if (!btcUsd) btcUsd = (await this.coinloreTicker('90'))?.usd ?? null;

      // PRL USD：Kryptex rates 真实价格优先，否则 WhatToMine exchange_rate（BTC 计价则换算为 USD）
      let prlUsd = num(rates?.crypto?.PRL);
      if (!prlUsd) {
        let er = num(wtm?.exchange_rate);
        if (er && String(wtm?.exchange_rate_curr || '').toUpperCase() === 'BTC') {
          er = btcUsd ? er * btcUsd : null;
        }
        prlUsd = er;
      }
      if (prlUsd) out.price.PRL = { usd: prlUsd, change24h: null };

      this.cache = { ...this.cache, ...out, price: { ...this.cache.price, ...out.price }, net: { ...this.cache.net, ...out.net } };
      return this.cache;
    })().finally(() => { this.fetching = null; });
    return this.fetching;
  }

  snapshot() {
    return this.cache;
  }
}
