// 在线升级中心：升级包目录扫描、manifest、下载与任务进度
//
// 目录结构（updates/，可由控制台上传或直接拷入）：
//   updates/
//   ├── agent/<version>/          agent.tar.gz + manifest.json（采集端，按平台分）
//   ├── miner/<minerId>/<version>/  <miner>-<version>-<platform>.tar.gz + manifest.json
//   └── system/<component>/<version>/ files.tar.gz + install.sh + manifest.json
//
// manifest.json 字段（均可选，缺省用目录推断）：
//   { "version": "1.0.0", "platform": "win32|linux|any", "notes": "...",
//     "sha256": "...", "archive": "xxx.tar.gz", "minAgent": "1.1.0" }
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { now } from '../shared/util.js';
import { MINERS, expandGithubMirrors, unwrapGithubUrl } from '../shared/miners.js';

const PLATFORMS = ['win32', 'linux', 'any'];
const KINDS = ['agent', 'miner', 'system'];

export function rigPlatform(rig) {
  if (['linux', 'win32'].includes(rig?.platform)) return rig.platform;
  const description = [rig?.os_info, rig?.os_image_version].join(' ');
  if (/linux|mineros/i.test(description)) return 'linux';
  if (/windows|win32/i.test(description)) return 'win32';
  return 'any';
}

export function downloadPath(it) {
  return `/api/updates/download/${it.kind}/${encodeURIComponent(it.id)}/${encodeURIComponent(it.version)}?platform=${it.platform}`;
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

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (c) => h.update(c));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

export class UpdateCenter {
  constructor({ projectRoot, dataDir, log }) {
    this.root = path.join(projectRoot, 'updates');
    this.dataDir = dataDir;
    this.log = log;
    this.cache = null;
    this.cacheAt = 0;
    this.inflight = new Map();
    fs.mkdirSync(path.join(this.root, 'agent'), { recursive: true });
    fs.mkdirSync(path.join(this.root, 'miner'), { recursive: true });
    fs.mkdirSync(path.join(this.root, 'system'), { recursive: true });
  }

  /** 扫描磁盘上的所有升级包 */
  scan({ refresh = false } = {}) {
    if (!refresh && this.cache && now() - this.cacheAt < 15_000) return this.cache;
    const items = [];
    for (const kind of KINDS) {
      const kindDir = path.join(this.root, kind);
      if (!fs.existsSync(kindDir)) continue;
      for (const id of fs.readdirSync(kindDir)) {
        if (id.startsWith('.') || id === 'README.md') continue;
        const idDir = path.join(kindDir, id);
        if (!fs.statSync(idDir).isDirectory()) continue;
        for (const version of fs.readdirSync(idDir)) {
          if (version.startsWith('.')) continue;
          const vDir = path.join(idDir, version);
          if (!fs.statSync(vDir).isDirectory()) continue;
          let meta = {};
          const metaFile = path.join(vDir, 'manifest.json');
          if (fs.existsSync(metaFile)) {
            try { meta = JSON.parse(fs.readFileSync(metaFile, 'utf8')); } catch { meta = {}; }
          }
          const archiveName = meta.archive || fs.readdirSync(vDir).find((f) => /\.(tar\.gz|tgz|zip)$/i.test(f));
          if (!archiveName) continue;
          const archive = path.join(vDir, archiveName);
          if (!fs.existsSync(archive)) continue;
          const st = fs.statSync(archive);
          items.push({
            kind,
            id,
            version: meta.version || version,
            platform: PLATFORMS.includes(meta.platform) ? meta.platform : 'any',
            archive: path.relative(this.root, archive).replace(/\\/g, '/'),
            size: st.size,
            mtime: st.mtimeMs,
            sha256: meta.sha256 || null,
            notes: meta.notes || '',
            minAgent: meta.minAgent || null,
            entry: meta.entry || null,
            install: meta.install || null,
            files: Array.isArray(meta.files) ? meta.files : null,
            dir: vDir,
          });
        }
      }
    }
    this.cache = items;
    this.cacheAt = now();
    return items;
  }

  /** 每个 kind/id/platform 的最新版本 */
  latest({ platform = null } = {}) {
    const items = this.scan();
    const best = new Map();
    for (const it of items) {
      if (platform && it.platform !== 'any' && it.platform !== platform) continue;
      const key = `${it.kind}|${it.id}|${platform || it.platform}`;
      const cur = best.get(key);
      const order = cur ? cmpVersion(it.version, cur.version) : 1;
      if (order > 0 || (order === 0 && it.platform === platform)) best.set(key, it);
    }
    return [...best.values()];
  }

  /** 采集端可用的升级清单 */
  feedFor({ platform, installed = {} }) {
    const latest = this.latest({ platform });
    const out = [];
    for (const it of latest) {
      const current = installed[it.kind === 'miner' ? `miner:${it.id}` : `${it.kind}`] || null;
      if (current && cmpVersion(it.version, current) <= 0) continue;
      out.push(this.publicItem(it, current));
    }
    return out;
  }

  publicItem(it, current = null) {
    return {
      kind: it.kind,
      id: it.id,
      version: it.version,
      platform: it.platform,
      size: it.size,
      notes: it.notes,
      minAgent: it.minAgent,
      entry: it.entry,
      current,
      download: downloadPath(it),
    };
  }

  find(kind, id, version, platform = null) {
    const items = this.scan().filter((it) => it.kind === kind && it.id === id && it.version === version);
    if (platform) return items.find((it) => it.platform === platform) || items.find((it) => it.platform === 'any');
    return items.length === 1 ? items[0] : items.find((it) => it.platform === 'any');
  }

  selectRelease({ kind, id, version, platform, artifactPlatform }) {
    const candidates = this.scan().filter((it) => it.kind === kind && (!id || it.id === id)
      && (!artifactPlatform || it.platform === artifactPlatform)
      && (!version || it.version === version) && (it.platform === platform || it.platform === 'any'));
    return candidates.sort((a, b) => cmpVersion(b.version, a.version)
      || Number(b.platform === platform) - Number(a.platform === platform))[0];
  }

  /** 计算（并写回）sha256 */
  async ensureSha(it) {
    if (it.sha256) return it.sha256;
    const file = path.join(this.root, it.archive);
    const sha = await sha256File(file);
    try {
      const metaFile = path.join(it.dir, 'manifest.json');
      const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
      meta.sha256 = sha;
      meta.version = meta.version || it.version;
      meta.archive = meta.archive || path.basename(file);
      fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2));
    } catch { /* ignore */ }
    it.sha256 = sha;
    return sha;
  }

  /** 保存上传的升级包 */
  async saveUpload({ kind, id, version, platform = 'any', notes = '', file, originalName, minAgent = null }) {
    if (!KINDS.includes(kind)) throw new Error('未知升级类型');
    if (!/^[a-zA-Z0-9._-]{1,60}$/.test(id)) throw new Error('非法 id');
    if (!/^[a-zA-Z0-9._+-]{1,40}$/.test(version)) throw new Error('非法版本号');
    if (!PLATFORMS.includes(platform)) throw new Error('非法平台');
    if (id.startsWith('.') || version.startsWith('.')) throw new Error('非法包路径');
    const existing = this.scan().find((it) => it.kind === kind && it.id === id && it.version === version && it.platform === platform);
    const dir = existing?.dir || path.join(this.root, kind, id, version + '@' + platform);
    fs.mkdirSync(dir, { recursive: true });
    const archiveName = path.basename(originalName || file).replace(/[^\w.-]/g, '_');
    const target = path.join(dir, archiveName);
    fs.copyFileSync(file, target);
    const sha = await sha256File(target);
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      version, platform, notes, minAgent, sha256: sha, archive: archiveName,
      uploadedAt: new Date().toISOString(),
    }, null, 2));
    this.scan({ refresh: true });
    return { kind, id, version, platform, sha256: sha, size: fs.statSync(target).size };
  }

  /** 读取文件流（支持 Range） */
  streamArtifact(it) {
    const file = path.join(this.root, it.archive);
    return { file, size: fs.statSync(file).size };
  }

  /** 服务端中转缓存：优先命中 updates/miner/<id>/ 本地缓存，未命中则从 GitHub（含国内加速镜像回退）拉取并缓存 */
  async ensureMinerPackage(minerId, platform = 'win32') {
    const id = String(minerId || '');
    const plat = PLATFORMS.includes(platform) ? platform : 'win32';
    const def = MINERS[id];
    if (!def || id === 'custom') throw new Error(`不支持自动缓存矿工: ${id}`);

    // 1) 优先命中服务器本地缓存（含人工上传的包）
    const hit = this.latest({ platform: plat }).find((it) => it.kind === 'miner' && it.id === id);
    if (hit) {
      await this.ensureSha(hit);
      return { cached: true, item: hit };
    }

    // 2) 并发去重
    const key = `${id}|${plat}`;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const task = (async () => {
      const rel = await this._resolveGithubRelease(def, plat);
      const tmpFile = path.join(os.tmpdir(), `mm-miner-${id}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
      try {
        const rawPathname = new URL(unwrapGithubUrl(rel.url)).pathname;
        const originalName = path.basename(rawPathname) || `${id}-${rel.version}.zip`;
        const expectedSha = rel.sha256 || (rel.checksumUrl ? await this._fetchOfficialSha256(rel.checksumUrl, originalName) : null);
        const { usedMirror } = await this._downloadViaMirrors(rel.url, tmpFile, { expectedSha });
        if (usedMirror && !expectedSha) {
          if (process.env.MM_STRICT_MINER_SHA256 === 'true') {
            throw new Error(`严格校验模式已开启，拒绝缓存无官方 SHA-256 校验的镜像包（${id} v${rel.version}）`);
          }
          this.log?.warn?.(`安全提示：矿工 ${id} v${rel.version} 经第三方镜像下载且上游未提供 SHA256SUMS，建议人工上传校验包或设置 MM_STRICT_MINER_SHA256=true`);
        }
        await this.saveUpload({
          kind: 'miner',
          id,
          version: rel.version,
          platform: plat,
          notes: `server-cached (${rel.source}${usedMirror ? ', mirror' : ', direct'}${expectedSha ? ', sha256-verified' : ''})`,
          file: tmpFile,
          originalName,
        });
        const saved = this.find('miner', id, rel.version, plat);
        if (!saved) throw new Error('缓存入库后未找到包记录');
        await this.ensureSha(saved);
        this.log?.info?.(`服务端已缓存矿工 ${id} v${rel.version} (${plat})${expectedSha ? ' [SHA-256 已验]' : ''}`);
        return { cached: false, item: saved };
      } finally {
        try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
      }
    })();
    this.inflight.set(key, task);
    try { return await task; } finally { this.inflight.delete(key); }
  }

  async _resolveGithubRelease(def, platform) {
    const gh = def.github;
    const isWin = platform === 'win32';
    const pattern = isWin ? gh?.winAsset : gh?.linuxAsset;
    const presetUrl = isWin ? def.download : (def.downloadLinux || null);
    if (gh?.repo && pattern && process.env.MM_DISABLE_GITHUB_API !== 'true') {
      try {
        const res = await fetch(`https://api.github.com/repos/${gh.repo}/releases/latest`, {
          headers: { accept: 'application/vnd.github+json', 'user-agent': 'web-miner-monitor-server' },
          signal: AbortSignal.timeout(4_500),
        });
        if (res.ok) {
          const j = await res.json();
          const version = String(j.tag_name || '').replace(/^v/i, '').trim() || def.version || '1.0.0';
          const assets = Array.isArray(j.assets) ? j.assets : [];
          const asset = assets.find((a) =>
            a?.browser_download_url &&
            pattern.test(String(a.name || '')) &&
            !/\.(sha256|sha512|sig|asc|txt)$/i.test(String(a.name || ''))
          );
          if (asset) {
            const checksumAsset = assets.find((a) =>
              a?.browser_download_url &&
              (String(a.name || '').toLowerCase() === `${String(asset.name).toLowerCase()}.sha256` ||
               /^(sha256sums|checksums?)(\.txt)?$/i.test(String(a.name || '')))
            );
            const apiDigest = typeof asset.digest === 'string' && asset.digest.startsWith('sha256:')
              ? asset.digest.slice(7).toLowerCase()
              : null;
            return {
              version,
              url: asset.browser_download_url,
              source: 'github-latest',
              sha256: apiDigest,
              checksumUrl: checksumAsset?.browser_download_url || null,
            };
          }
        }
      } catch (e) {
        this.log?.warn?.(`查询 GitHub Releases ${gh.repo} 超时/不可达，切换国内预设镜像源: ${e.message}`);
      }
    }
    if (presetUrl) {
      return { version: def.version || '1.0.0', url: presetUrl, source: 'domestic-mirror', sha256: null, checksumUrl: null };
    }
    throw new Error(`未找到矿工 ${def.id} 适用于 ${platform} 的发布包`);
  }

  /** 直接从 GitHub 拉取官方 SHA256SUMS / .sha256 并提取目标文件的 64 位哈希（不经第三方镜像） */
  async _fetchOfficialSha256(checksumUrl, fileName) {
    try {
      const res = await fetch(checksumUrl, {
        headers: { 'user-agent': 'web-miner-monitor-server' },
        redirect: 'follow',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      const text = await res.text();
      const target = String(fileName || '').toLowerCase();
      for (const line of text.split(/\r?\n/)) {
        const m = line.trim().match(/^([0-9a-f]{64})\s+\*?(.+)$/i);
        if (m && path.basename(m[2].trim()).toLowerCase() === target) return m[1].toLowerCase();
      }
      const solo = text.trim().match(/^([0-9a-f]{64})$/i);
      return solo ? solo[1].toLowerCase() : null;
    } catch {
      return null;
    }
  }

  async _downloadViaMirrors(rawUrl, dest, { expectedSha = null } = {}) {
    const rawDirect = unwrapGithubUrl(rawUrl);
    const expanded = expandGithubMirrors(rawUrl, process.env.MM_GITHUB_PROXY);
    // 无官方哈希可验且未指定自定义代理时，优先直连 GitHub 降低镜像投毒面
    const candidates = !expectedSha && !process.env.MM_GITHUB_PROXY
      ? [rawDirect, ...expanded.filter((u) => u !== rawDirect)]
      : expanded;
    const errors = [];
    for (const url of candidates) {
      const label = url === rawDirect ? 'direct' : new URL(url).origin;
      try {
        const res = await fetch(url, {
          headers: { 'user-agent': 'web-miner-monitor-server' },
          redirect: 'follow',
          signal: AbortSignal.timeout(90_000),
        });
        if (!res.ok) { errors.push(`${label}: HTTP ${res.status}`); continue; }
        const ctype = String(res.headers.get('content-type') || '').toLowerCase();
        if (ctype.includes('text/html')) { errors.push(`${label}: HTML 响应`); continue; }
        const out = fs.createWriteStream(dest);
        const reader = res.body.getReader();
        let total = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            out.write(Buffer.from(value));
            total += value.length;
          }
        } finally {
          await new Promise((r) => out.end(r));
        }
        // 校验文件体积与压缩包魔数（ZIP=PK / GZIP=1f 8b / XZ=fd 37）
        if (total < 32 * 1024) { errors.push(`${label}: 文件过小(${total}B)`); continue; }
        const fd = fs.openSync(dest, 'r');
        const head = Buffer.alloc(4);
        fs.readSync(fd, head, 0, 4, 0);
        fs.closeSync(fd);
        const okMagic = (head[0] === 0x50 && head[1] === 0x4b) || (head[0] === 0x1f && head[1] === 0x8b) || (head[0] === 0xfd && head[1] === 0x37);
        if (!okMagic) { errors.push(`${label}: 非有效压缩包`); continue; }
        if (expectedSha) {
          const actual = await sha256File(dest);
          if (actual.toLowerCase() !== expectedSha.toLowerCase()) {
            errors.push(`${label}: SHA-256 校验不匹配（疑似镜像被篡改）`);
            continue;
          }
        }
        return { usedMirror: url !== rawDirect, size: total };
      } catch (e) {
        errors.push(`${label}: ${e.cause?.code || e.message}`);
      }
    }
    throw new Error(`服务端拉取矿工失败（${errors.slice(0, 4).join('; ')}）`);
  }

  /** 服务端中转缓存轻量 LibreHardwareMonitor 包（供 Windows 采集端读 EPYC/Ryzen/Intel CPU 温度） */
  async ensureLhmPackage() {
    const id = 'lhm';
    const plat = 'win32';
    const hit = this.latest({ platform: plat }).find((it) => it.kind === 'system' && it.id === id);
    if (hit) {
      await this.ensureSha(hit);
      return { cached: true, item: hit };
    }
    const key = `system|${id}|${plat}`;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const task = (async () => {
      const def = {
        id: 'lhm',
        version: '0.9.4',
        github: { repo: 'LibreHardwareMonitor/LibreHardwareMonitor', winAsset: /LibreHardwareMonitor-net472\.zip$/i },
        download: 'https://github.com/LibreHardwareMonitor/LibreHardwareMonitor/releases/download/v0.9.4/LibreHardwareMonitor-net472.zip',
      };
      const rel = await this._resolveGithubRelease(def, plat);
      const tmpFile = path.join(os.tmpdir(), `mm-lhm-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
      try {
        const rawPathname = new URL(unwrapGithubUrl(rel.url)).pathname;
        const originalName = path.basename(rawPathname) || `LibreHardwareMonitor-${rel.version}.zip`;
        const expectedSha = rel.sha256 || (rel.checksumUrl ? await this._fetchOfficialSha256(rel.checksumUrl, originalName) : null);
        const { usedMirror } = await this._downloadViaMirrors(rel.url, tmpFile, { expectedSha });
        await this.saveUpload({
          kind: 'system',
          id,
          version: rel.version,
          platform: plat,
          notes: `lhm-sensor-relay (${rel.source}${usedMirror ? ', mirror' : ', direct'})`,
          file: tmpFile,
          originalName,
        });
        const saved = this.find('system', id, rel.version, plat);
        if (!saved) throw new Error('缓存 LHM 包后未找到记录');
        await this.ensureSha(saved);
        this.log?.info?.(`服务端已缓存 LibreHardwareMonitor v${rel.version}`);
        return { cached: false, item: saved };
      } finally {
        try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
      }
    })();
    this.inflight.set(key, task);
    try { return await task; } finally { this.inflight.delete(key); }
  }

  /** 概览：各类升级包与已安装版本矩阵 */
  status({ rigs = [], agentVersion = null }) {
    const latest = this.latest();
    const byKind = { agent: [], miner: [], system: [] };
    for (const it of latest) byKind[it.kind].push(this.publicItem(it));
    return {
      agentVersion,
      packages: byKind,
      counts: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, v.length])),
      rigs: rigs.map((r) => ({
        id: r.id,
        name: r.name,
        online: !!r.online,
        platform: rigPlatform(r),
        os: r.os_image_version || r.os_info || null,
        agent: r.agent_version || null,
        miners: parseJson(r.miner_versions, {}),
        pending: parseJson(r.update_state, {}),
      })),
    };
  }
}

function parseJson(s, fallback) {
  if (!s) return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
}
function platformOrAny(p) { return p || 'any'; }

export { cmpVersion };
