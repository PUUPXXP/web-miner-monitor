// SQLite 持久层（node:sqlite，Node >= 22.5，零第三方依赖）
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { HttpError } from './http.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { hashPassword, randomId, now, sha256 } from '../shared/util.js';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'admin',
  totp_secret   TEXT,
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  user_agent TEXT
);

CREATE TABLE IF NOT EXISTS rig_enrollments (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rig_enrollments_expiry ON rig_enrollments(expires_at);

CREATE TABLE IF NOT EXISTS rigs (
  id             TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  token          TEXT NOT NULL UNIQUE,
  group_name     TEXT NOT NULL DEFAULT '默认分组',
  coin           TEXT NOT NULL DEFAULT 'XMR',
  flight_sheet_id TEXT,
  enabled        INTEGER NOT NULL DEFAULT 1,
  maintenance    INTEGER NOT NULL DEFAULT 0,
  note           TEXT NOT NULL DEFAULT '',
  -- 运行状态（由采集端心跳更新）
  online         INTEGER NOT NULL DEFAULT 0,
  last_seen      INTEGER,
  first_seen     INTEGER,
  agent_version  TEXT,
  os_info        TEXT,
  cpu_name       TEXT,
  gpu_summary    TEXT,
  gpu_count      INTEGER NOT NULL DEFAULT 0,
  total_hashrate REAL,
  power_w        REAL,
  temp_max       REAL,
  fan_max        REAL,
  miner_name     TEXT,
  miner_state    TEXT,
  pool_url       TEXT,
  uptime_sec     INTEGER,
  agent_ip       TEXT,
  -- 汇总
  accepted       INTEGER NOT NULL DEFAULT 0,
  rejected       INTEGER NOT NULL DEFAULT 0,
  watchdog_restarts INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rigs_group ON rigs(group_name);

CREATE TABLE IF NOT EXISTS batch_requests (
  id TEXT PRIMARY KEY, operation TEXT NOT NULL, input TEXT NOT NULL, result TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS job_artifacts (job_id TEXT PRIMARY KEY, sha256 TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rollout_members (
  batch TEXT, wave INTEGER, rig_id TEXT, job_id TEXT PRIMARY KEY, command_id TEXT, expected_running INTEGER,
  observe_ms INTEGER, released_at INTEGER, healthy_since INTEGER, state TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rollout_active ON rollout_members(state,batch);
CREATE TABLE IF NOT EXISTS rig_samples (
  rig_id TEXT, ts INTEGER, hashrate REAL, power REAL, temp REAL, fan REAL, PRIMARY KEY(rig_id,ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sheet_history (
  revision TEXT PRIMARY KEY, sheet_id TEXT, snapshot TEXT NOT NULL, created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sheet_history ON sheet_history(sheet_id,created_at);
CREATE TABLE IF NOT EXISTS sheet_deliveries (
  rig_id TEXT, slot TEXT, revision TEXT, sent_at INTEGER, PRIMARY KEY(rig_id,slot)
);
CREATE TABLE IF NOT EXISTS sheet_receipts (
  rig_id TEXT, slot TEXT, revision TEXT, confirmed_at INTEGER, PRIMARY KEY(rig_id,slot,revision)
);
CREATE TABLE IF NOT EXISTS gpu_samples (
  rig_id    TEXT NOT NULL,
  ts        INTEGER NOT NULL,
  gpu_index INTEGER NOT NULL,
  name      TEXT,
  hashrate  REAL,
  temp      REAL,
  fan       REAL,
  power     REAL,
  util      REAL,
  mem_used  REAL,
  mem_total REAL,
  clock_core REAL,
  clock_mem REAL,
  PRIMARY KEY (rig_id, ts, gpu_index)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_gpu_samples_ts ON gpu_samples(ts);

CREATE TABLE IF NOT EXISTS rig_buckets (
  rig_id     TEXT NOT NULL,
  ts         INTEGER NOT NULL,
  hashrate   REAL,
  power      REAL,
  temp_max   REAL,
  fan_max    REAL,
  accepted   INTEGER,
  rejected   INTEGER,
  samples    INTEGER,
  PRIMARY KEY (rig_id, ts)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS buckets (
  coin     TEXT NOT NULL,
  ts       INTEGER NOT NULL,
  hashrate REAL,
  rigs     INTEGER,
  power    REAL,
  accepted INTEGER,
  rejected INTEGER,
  PRIMARY KEY (coin, ts)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS flight_sheets (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  coin       TEXT NOT NULL DEFAULT 'XMR',
  config     TEXT NOT NULL,           -- JSON: 钱包/矿池/矿工/超频/看门狗
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS wallets (
  id         TEXT PRIMARY KEY,
  coin       TEXT NOT NULL,
  name       TEXT NOT NULL,
  address    TEXT NOT NULL,
  note       TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_rules (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  metric      TEXT NOT NULL,          -- offline / temp / hashrate_drop / miner_down / power / rejected
  target      TEXT NOT NULL DEFAULT 'fleet', -- fleet | rig:<id> | group:<name> | coin:<coin>
  comparator  TEXT NOT NULL DEFAULT '>',
  threshold   REAL NOT NULL,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  enabled     INTEGER NOT NULL DEFAULT 1,
  channels    TEXT NOT NULL DEFAULT '["inapp"]',
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alerts (
  id          TEXT PRIMARY KEY,
  rule_id     TEXT,
  rig_id      TEXT,
  rig_name    TEXT,
  metric      TEXT NOT NULL,
  severity    TEXT NOT NULL DEFAULT 'warning',
  message     TEXT NOT NULL,
  value       REAL,
  state       TEXT NOT NULL DEFAULT 'firing', -- firing | resolved
  created_at  INTEGER NOT NULL,
  resolved_at INTEGER,
  acked_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_alerts_created ON alerts(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_state ON alerts(state);

CREATE TABLE IF NOT EXISTS events (
  id        TEXT PRIMARY KEY,
  ts        INTEGER NOT NULL,
  level     TEXT NOT NULL DEFAULT 'info', -- info | warn | error
  category  TEXT NOT NULL DEFAULT 'system',
  rig_id    TEXT,
  rig_name  TEXT,
  message   TEXT NOT NULL,
  data      TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts DESC);

CREATE TABLE IF NOT EXISTS commands (
  id         TEXT PRIMARY KEY,
  rig_id     TEXT NOT NULL,
  type       TEXT NOT NULL,
  payload    TEXT,
  status     TEXT NOT NULL DEFAULT 'pending', -- pending | sent | ok | error | timeout
  result     TEXT,
  claimed_at INTEGER,
  created_at INTEGER NOT NULL,
  done_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_commands_rig ON commands(rig_id, created_at DESC);

CREATE TABLE IF NOT EXISTS agent_releases (
  version    TEXT PRIMARY KEY,
  notes      TEXT,
  url        TEXT,
  sha256     TEXT,
  created_at INTEGER NOT NULL
);

-- 升级任务：镜像/采集端/矿工/系统组件的在线升级
CREATE TABLE IF NOT EXISTS update_jobs (
  id          TEXT PRIMARY KEY,
  rig_id      TEXT,
  kind        TEXT NOT NULL,            -- agent | miner | system
  target_id   TEXT,                     -- 矿工 id / 组件 id
  from_version TEXT,
  to_version   TEXT,
  status      TEXT NOT NULL DEFAULT 'pending', -- pending | running | ok | error | timeout
  progress    INTEGER NOT NULL DEFAULT 0,
  message     TEXT,
  created_at  INTEGER NOT NULL,
  done_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_update_jobs_rig ON update_jobs(rig_id, created_at DESC);

-- AI 只读诊断：诊断节点（主/副）、故障事件队列与诊断报告
CREATE TABLE IF NOT EXISTS diag_workers (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  role            TEXT NOT NULL DEFAULT 'backup', -- primary | backup
  priority        INTEGER NOT NULL DEFAULT 20,
  token_hash      TEXT NOT NULL UNIQUE,
  enabled         INTEGER NOT NULL DEFAULT 1,
  status          TEXT NOT NULL DEFAULT 'offline', -- offline | online | busy | disabled
  cli_version     TEXT,
  model           TEXT,
  host_info       TEXT,
  last_seen       INTEGER,
  last_claim_at   INTEGER,
  last_error      TEXT,
  completed_count INTEGER NOT NULL DEFAULT 0,
  failed_count    INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS diag_incidents (
  id              TEXT PRIMARY KEY,
  rig_id          TEXT NOT NULL,
  rig_name        TEXT NOT NULL,
  scope           TEXT NOT NULL, -- primary | secondary | host
  dedup_key       TEXT NOT NULL,
  trigger_source  TEXT NOT NULL, -- probe | alert | manual | replay
  severity        TEXT NOT NULL DEFAULT 'warning', -- warning | critical
  title           TEXT NOT NULL,
  signals_json    TEXT NOT NULL,
  snapshot_json   TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued', -- queued | claimed | analyzed | failed
  claimed_by      TEXT,
  claimed_at      INTEGER,
  lease_until     INTEGER,
  lease_id        TEXT,
  attempts        INTEGER NOT NULL DEFAULT 0,
  last_error      TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  resolved_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_diag_incidents_queue ON diag_incidents(status, created_at);
CREATE INDEX IF NOT EXISTS idx_diag_incidents_dedup ON diag_incidents(dedup_key, resolved_at, updated_at);

CREATE TABLE IF NOT EXISTS diag_reports (
  id               TEXT PRIMARY KEY,
  incident_id      TEXT NOT NULL,
  worker_id        TEXT NOT NULL,
  worker_name      TEXT,
  model            TEXT,
  duration_ms      INTEGER,
  affected_slot    TEXT NOT NULL,
  category         TEXT NOT NULL,
  confidence       TEXT NOT NULL,
  summary          TEXT NOT NULL,
  root_cause       TEXT NOT NULL,
  evidence_json    TEXT NOT NULL,
  missing_data_json TEXT NOT NULL,
  suggested_action TEXT NOT NULL,
  action_reason    TEXT NOT NULL,
  raw_output       TEXT,
  verdict          TEXT, -- accurate | partial | wrong
  verdict_note     TEXT,
  verdict_at       INTEGER,
  created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_diag_reports_incident ON diag_reports(incident_id, created_at DESC);
`;

export class DB {
  constructor(dataDir) {
    this.dataDir = dataDir;
    fs.mkdirSync(dataDir, { recursive: true });
    this.file = path.join(dataDir, 'monitor.sqlite');
    this.db = new DatabaseSync(this.file);
    // 多进程（采集端心跳 + 定时任务 + 前端）并发写时等待而不是直接报错
    try { this.db.exec('PRAGMA busy_timeout = 5000;'); } catch { /* ignore */ }
    this.db.exec(SCHEMA);
    if (!this.db.prepare('PRAGMA table_info(diag_incidents)').all().some(c => c.name === 'lease_id')) {
      this.db.exec('ALTER TABLE diag_incidents ADD COLUMN lease_id TEXT');
    }
    this._migrate();
    this._prep();
  }

  _migrate() {
    // 兼容旧库的小步迁移：缺列就补
    const cols = this.db.prepare('PRAGMA table_info(rigs)').all().map((c) => c.name);
    const wanted = [
      ['miner_name', 'TEXT'], ['miner_state', 'TEXT'], ['pool_url', 'TEXT'],
      ['agent_ip', 'TEXT'], ['watchdog_restarts', 'INTEGER NOT NULL DEFAULT 0'],
      ['gpu_summary', 'TEXT'], ['temp_max', 'REAL'], ['fan_max', 'REAL'],
      ['wallet_hint', 'TEXT'], ['fingerprint', 'TEXT'],
      ['miner_versions', 'TEXT'], ['update_state', 'TEXT'], ['os_image_version', 'TEXT'], ['platform', 'TEXT'], ['system_versions','TEXT'],
      // 双挖（主/副两个矿工）
      ['secondary_flight_sheet_id', 'TEXT'], ['secondary_coin', 'TEXT'],
      ['secondary_hashrate', 'REAL'], ['secondary_miner_name', 'TEXT'],
      ['secondary_miner_state', 'TEXT'], ['secondary_pool_url', 'TEXT'],
      ['secondary_accepted', 'INTEGER NOT NULL DEFAULT 0'], ['secondary_rejected', 'INTEGER NOT NULL DEFAULT 0'],
      // 整机功耗估算：单机平台基础功耗偏移量（W），NULL 表示沿用全局默认
      ['base_power_w', 'REAL'],
      // 单机看门狗温度上限覆盖（°C），NULL 表示沿用飞行表或默认
      ['max_temp_c', 'REAL'],
    ];
    const cmdCols = this.db.prepare('PRAGMA table_info(commands)').all().map((c) => c.name);
    if (!cmdCols.includes('claimed_at')) this.db.exec('ALTER TABLE commands ADD COLUMN claimed_at INTEGER');
    for (const [name, type] of wanted) {
      if (!cols.includes(name)) this.db.exec(`ALTER TABLE rigs ADD COLUMN ${name} ${type}`);
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_rigs_fingerprint ON rigs(fingerprint) WHERE fingerprint IS NOT NULL');
  }

  _prep() {
    const p = (sql) => this.db.prepare(sql);
    this.q = {
      getSetting: p('SELECT value FROM settings WHERE key = ?'),
      setSetting: p('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
      allSettings: p('SELECT key, value FROM settings'),

      userByName: p('SELECT * FROM users WHERE username = ?'),
      userById: p('SELECT * FROM users WHERE id = ?'),
      countUsers: p('SELECT COUNT(*) AS n FROM users'),
      insertUser: p('INSERT INTO users(id, username, password_hash, role, created_at) VALUES(?,?,?,?,?)'),
      updateUserPassword: p('UPDATE users SET password_hash = ? WHERE id = ?'),
      touchLogin: p('UPDATE users SET last_login_at = ? WHERE id = ?'),
      listUsers: p('SELECT id, username, role, created_at, last_login_at FROM users ORDER BY created_at'),

      insertSession: p('INSERT INTO sessions(token, user_id, created_at, expires_at, user_agent) VALUES(?,?,?,?,?)'),
      sessionByToken: p('SELECT s.*, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?'),
      deleteSession: p('DELETE FROM sessions WHERE token = ?'),
      deleteUserSessions: p('DELETE FROM sessions WHERE user_id = ?'),
      purgeSessions: p('DELETE FROM sessions WHERE expires_at < ?'),

      allRigs: p('SELECT * FROM rigs ORDER BY name COLLATE NOCASE'),
      rigById: p('SELECT * FROM rigs WHERE id = ?'),
      rigByToken: p('SELECT * FROM rigs WHERE token = ?'),
      insertRig: p(`INSERT INTO rigs(id, name, token, group_name, coin, flight_sheet_id, enabled, maintenance,
        note, first_seen, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`),
      updateRigName: p('UPDATE rigs SET name = ?, updated_at = ? WHERE id = ?'),
      deleteRig: p('DELETE FROM rigs WHERE id = ?'),
      rotateToken: p('UPDATE rigs SET token = ? WHERE id = ?'),
      allGroups: p('SELECT DISTINCT group_name AS g FROM rigs ORDER BY g'),
      rigByFingerprint: p('SELECT * FROM rigs WHERE fingerprint = ?'),
    };
  }

  tx(fn) {
    const nested = this.transactionDepth || 0;
    const savepoint = 'nested_' + nested;
    this.db.exec(nested ? 'SAVEPOINT ' + savepoint : 'BEGIN IMMEDIATE');
    this.transactionDepth = nested + 1;
    try {
      const result = fn();
      this.db.exec(nested ? 'RELEASE ' + savepoint : 'COMMIT');
      return result;
    } catch (err) {
      if (nested) {
        this.db.exec('ROLLBACK TO ' + savepoint);
        this.db.exec('RELEASE ' + savepoint);
      } else this.db.exec('ROLLBACK');
      throw err;
    } finally { this.transactionDepth = nested; }
  }

  // Called within the same synchronous transaction as its commands.
  batch(key, operation, input, create) {
    if (!key) return create();
    if (typeof key !== 'string' || key.length > 128) throw new HttpError(400,'批次标识无效');
    const saved = this.db.prepare('SELECT * FROM batch_requests WHERE id=?').get(key);
    const signature = JSON.stringify(input);
    if (saved) {
      if (operation !== saved.operation || signature !== saved.input) throw new HttpError(409,'批次标识已被其他请求使用');
      return JSON.parse(saved.result);
    }
    const result = create();
    this.db.prepare('INSERT INTO batch_requests VALUES(?,?,?,?)').run(key, operation, signature, JSON.stringify(result));
    return result;
  }

  // ── settings ──
  setting(key, fallback = null) {
    const row = this.q.getSetting.get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return row.value; }
  }
  setSetting(key, value) {
    this.q.setSetting.run(key, JSON.stringify(value));
  }
  allSettings() {
    const out = {};
    for (const r of this.q.allSettings.all()) {
      try { out[r.key] = JSON.parse(r.value); } catch { out[r.key] = r.value; }
    }
    return out;
  }

  // ── users / sessions ──
  ensureAdmin(username, password) {
    const n = this.q.countUsers.get().n;
    if (n > 0) return { created: false };
    const id = randomId(12);
    this.q.insertUser.run(id, username, hashPassword(password), 'admin', now());
    return { created: true, id };
  }
  verifyUser(username, password) {
    const user = this.q.userByName.get(username);
    if (!user) return null;
    return user;
  }
  createSession(userId, ttlMs, userAgent = '') {
    const token = randomId(32);
    this.q.insertSession.run(token, userId, now(), now() + ttlMs, String(userAgent).slice(0, 200));
    return token;
  }
  sessionUser(token) {
    if (!token) return null;
    const s = this.q.sessionByToken.get(token);
    if (!s) return null;
    if (s.expires_at < now()) { this.q.deleteSession.run(token); return null; }
    return s;
  }
  deleteSession(token) { this.q.deleteSession.run(token); }
  deleteUserSessions(userId) { this.q.deleteUserSessions.run(userId); }

  issueRigEnrollment(t = now()) {
    const token = 'enroll_' + randomId(32);
    const id = randomId(12);
    const expiresAt = t + 15 * 60_000;
    this.tx(() => {
      this.db.prepare('DELETE FROM rig_enrollments WHERE expires_at <= ?').run(t);
      this.db.prepare('INSERT INTO rig_enrollments VALUES (?, ?, ?)').run(id, sha256(token), expiresAt);
    });
    return { id, token, expiresAt };
  }

  revokeRigEnrollment(id) {
    return this.db.prepare('DELETE FROM rig_enrollments WHERE id = ?').run(id).changes > 0;
  }

  consumeRigEnrollment(token, t = now()) {
    return this.db.prepare('DELETE FROM rig_enrollments WHERE token_hash = ? AND expires_at > ?')
      .run(sha256(token), t).changes > 0;
  }

  // ── rigs ──
  createRig({ id = null, token = null, name, group = '默认分组', coin = 'XMR', flightSheetId = null, note = '', enabled = 1, maintenance = 0, fingerprint = null }) {
    const rigId = id || randomId(9);
    const rigToken = token || ('rig_' + randomId(24));
    const t = now();
    this.q.insertRig.run(rigId, name, rigToken, group, coin, flightSheetId || null, enabled ? 1 : 0, maintenance ? 1 : 0, note, t, t, t);
    if (fingerprint) this.bindFingerprint(rigId, fingerprint);
    return this.rigById(rigId);
  }
  rigById(id) { return this.q.rigById.get(id); }
  rigByToken(token) { return this.q.rigByToken.get(token); }
  rigByFingerprint(fp) { return fp ? this.q.rigByFingerprint.get(fp) : null; }
  bindFingerprint(rigId, fp) {
    this.db.prepare('UPDATE rigs SET fingerprint = ? WHERE id = ?').run(String(fp).slice(0, 64), rigId);
  }
  listRigs() { return this.q.allRigs.all(); }
  updateRig(id, patch) {
    const allowed = [
      'name', 'group_name', 'coin', 'flight_sheet_id', 'enabled', 'maintenance', 'note', 'token',
      'online', 'last_seen', 'agent_version', 'platform', 'system_versions', 'os_info', 'cpu_name', 'gpu_summary', 'gpu_count',
      'total_hashrate', 'power_w', 'temp_max', 'fan_max', 'miner_name', 'miner_state', 'pool_url',
      'uptime_sec', 'agent_ip', 'accepted', 'rejected', 'watchdog_restarts', 'wallet_hint', 'fingerprint',
      'miner_versions', 'update_state', 'os_image_version',
      'secondary_flight_sheet_id', 'secondary_coin', 'secondary_hashrate', 'secondary_miner_name',
      'secondary_miner_state', 'secondary_pool_url', 'secondary_accepted', 'secondary_rejected',
      'base_power_w', 'max_temp_c',
    ];
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(patch)) {
      if (!allowed.includes(k)) continue;
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    if (!sets.length) return;
    sets.push('updated_at = ?');
    vals.push(now(), id);
    this.db.prepare(`UPDATE rigs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  deleteRig(id) {
    const t = now();
    this.tx(() => {
      this.db.prepare('DELETE FROM gpu_samples WHERE rig_id = ?').run(id);
      this.db.prepare('DELETE FROM rig_samples WHERE rig_id = ?').run(id);
      this.db.prepare('DELETE FROM rig_buckets WHERE rig_id = ?').run(id);
      this.db.prepare('DELETE FROM commands WHERE rig_id = ?').run(id);
      this.db.prepare('DELETE FROM sheet_deliveries WHERE rig_id = ?').run(id);
      this.db.prepare('DELETE FROM sheet_receipts WHERE rig_id = ?').run(id);
      this.db.prepare('DELETE FROM rollout_members WHERE rig_id = ?').run(id);
      this.db.prepare("UPDATE alerts SET state = 'resolved', resolved_at = ? WHERE rig_id = ? AND state = 'firing'").run(t, id);
      this.db.prepare("UPDATE diag_incidents SET status = 'failed', claimed_by = NULL, lease_until = NULL, last_error = '矿机已删除', resolved_at = COALESCE(resolved_at, ?), updated_at = ? WHERE rig_id = ? AND status IN ('queued', 'claimed')").run(t, t, id);
      this.db.prepare('DELETE FROM rigs WHERE id = ?').run(id);
    });
  }
  groups() { return this.q.allGroups.all().map((r) => r.g); }

  // ── events ──
  addEvent({ level = 'info', category = 'system', rigId = null, rigName = null, message, data = null }) {
    const id = randomId(8);
    this.db.prepare('INSERT INTO events(id, ts, level, category, rig_id, rig_name, message, data) VALUES(?,?,?,?,?,?,?,?)')
      .run(id, now(), level, category, rigId, rigName, String(message).slice(0, 2000), data ? JSON.stringify(data) : null);
    return id;
  }
  addBmcEvents(rig, events) {
    const insert = this.db.prepare(`INSERT OR IGNORE INTO events
      (id, ts, level, category, rig_id, rig_name, message, data) VALUES (?, ?, 'info', 'bmc', ?, ?, ?, ?)`);
    const ts = now();
    this.tx(() => {
      for (const event of events) {
        const data = JSON.stringify(event);
        const id = 'bmc_' + sha256(JSON.stringify([rig.id, event])).slice(0, 32);
        insert.run(id, ts, rig.id, rig.name, [[event.date, event.time].filter(Boolean).join(' '), event.sensor, event.message].filter(Boolean).join(' · '), data);
      }
    });
  }

  listEvents({ limit = 100, before = null, rigId = null, level = null, category = null } = {}) {
    const where = [];
    const args = [];
    if (before) { where.push('ts < ?'); args.push(before); }
    if (rigId) { where.push('rig_id = ?'); args.push(rigId); }
    if (level) { where.push('level = ?'); args.push(level); }
    if (category) { where.push('category = ?'); args.push(category); }
    const sql = `SELECT * FROM events ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC, rowid DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, Math.min(Number(limit) || 100, 1000));
  }

  // ── 采样 / 历史 ──
  insertGpuSamples(rigId, ts, gpus) {
    const stmt = this.db.prepare(`INSERT OR REPLACE INTO gpu_samples
      (rig_id, ts, gpu_index, name, hashrate, temp, fan, power, util, mem_used, mem_total, clock_core, clock_mem)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    this.tx(() => {
      for (const g of gpus) {
        stmt.run(rigId, ts, g.index ?? 0, g.name ?? null, g.hashrate ?? null, g.temp ?? null, g.fan ?? null,
          g.power ?? null, g.util ?? null, g.memUsed ?? null, g.memTotal ?? null, g.clockCore ?? null, g.clockMem ?? null);
      }
    });
  }
  gpuSamples(rigId, from, to, limit = 5000) {
    return this.db.prepare(`SELECT ts, gpu_index AS gpuIndex, name, hashrate, temp, fan, power, util
      FROM gpu_samples WHERE rig_id = ? AND ts BETWEEN ? AND ? ORDER BY ts ASC LIMIT ?`)
      .all(rigId, from, to, limit);
  }
  insertRigBucket(rigId, ts, { hashrate, power, tempMax, fanMax, accepted, rejected, samples }) {
    this.db.prepare(`INSERT OR REPLACE INTO rig_buckets(rig_id, ts, hashrate, power, temp_max, fan_max, accepted, rejected, samples)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(rigId, ts, hashrate, power, tempMax, fanMax, accepted, rejected, samples);
  }
  insertBucket(coin, ts, { hashrate, rigs, power, accepted, rejected }) {
    this.db.prepare(`INSERT OR REPLACE INTO buckets(coin, ts, hashrate, rigs, power, accepted, rejected)
      VALUES(?,?,?,?,?,?,?)`).run(coin, ts, hashrate, rigs, power, accepted, rejected);
  }
  maxGpuTs(rigId) {
    const r = this.db.prepare('SELECT MAX(ts) AS ts FROM gpu_samples WHERE rig_id = ?').get(rigId);
    return r?.ts ?? 0;
  }
  oldestGpuSampleTs() {
    return this.db.prepare('SELECT MIN(ts) AS ts FROM gpu_samples').get()?.ts ?? null;
  }
  purgeGpuSamples(olderThan, maxRows = 400_000) {
    this.db.prepare('DELETE FROM gpu_samples WHERE ts < ?').run(olderThan);
    const n = this.db.prepare('SELECT COUNT(*) AS n FROM gpu_samples').get()?.n ?? 0;
    if (n > maxRows) {
      // gpu_samples 为 WITHOUT ROWID 表，不能查询 rowid，按时间索引定位截断边界清理
      const cutoff = this.db.prepare('SELECT ts FROM gpu_samples ORDER BY ts DESC LIMIT 1 OFFSET ?').get(maxRows)?.ts;
      if (cutoff !== undefined && cutoff !== null) {
        this.db.prepare('DELETE FROM gpu_samples WHERE ts <= ?').run(cutoff);
      }
    }
  }

  // ── 通用 CRUD（flight sheets / wallets / alert rules）─────
  sheetRevision(sheet) {
    if (!sheet) return null;
    const snapshot = JSON.stringify({name:sheet.name,coin:sheet.coin,config:JSON.parse(sheet.config)});
    const revision = createHash('sha256').update(sheet.id).update(snapshot).digest('hex');
    this.db.prepare('INSERT OR IGNORE INTO sheet_history VALUES(?,?,?,?)').run(revision,sheet.id,snapshot,now());
    return revision;
  }
  listFlightSheets() {
    return this.db.prepare('SELECT * FROM flight_sheets ORDER BY is_default DESC, name COLLATE NOCASE').all();
  }
  getFlightSheet(id) { return this.db.prepare('SELECT * FROM flight_sheets WHERE id = ?').get(id); }
  saveFlightSheet({ id, name, coin, config, isDefault = 0 }) {
    const t = now();
    if (!id) id = randomId(8);
    const exists = this.getFlightSheet(id);
    if (exists) {
      this.sheetRevision(exists);
      this.db.prepare('UPDATE flight_sheets SET name = ?, coin = ?, config = ?, is_default = ?, updated_at = ? WHERE id = ?')
        .run(name, coin, JSON.stringify(config), isDefault ? 1 : 0, t, id);
    } else {
      this.db.prepare('INSERT INTO flight_sheets(id, name, coin, config, is_default, created_at, updated_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, name, coin, JSON.stringify(config), isDefault ? 1 : 0, t, t);
    }
    if (isDefault) this.db.prepare('UPDATE flight_sheets SET is_default = 0 WHERE id <> ?').run(id);
    const saved = this.getFlightSheet(id);
    this.sheetRevision(saved);
    return saved;
  }
  deleteFlightSheet(id) { this.db.prepare('DELETE FROM flight_sheets WHERE id = ?').run(id); }

  listWallets() { return this.db.prepare('SELECT * FROM wallets ORDER BY coin, name').all(); }
  saveWallet({ id, coin, name, address, note = '' }) {
    if (!id) id = randomId(8);
    const exists = this.db.prepare('SELECT id FROM wallets WHERE id = ?').get(id);
    if (exists) {
      this.db.prepare('UPDATE wallets SET coin = ?, name = ?, address = ?, note = ? WHERE id = ?').run(coin, name, address, note, id);
    } else {
      this.db.prepare('INSERT INTO wallets(id, coin, name, address, note, created_at) VALUES(?,?,?,?,?,?)')
        .run(id, coin, name, address, note, now());
    }
    return this.db.prepare('SELECT * FROM wallets WHERE id = ?').get(id);
  }
  deleteWallet(id) { this.db.prepare('DELETE FROM wallets WHERE id = ?').run(id); }

  listAlertRules() { return this.db.prepare('SELECT * FROM alert_rules ORDER BY created_at').all(); }
  saveAlertRule({ id, name, metric, target, comparator, threshold, durationSec = 0, enabled = 1, channels = ['inapp'] }) {
    if (!id) id = randomId(8);
    const exists = this.db.prepare('SELECT id FROM alert_rules WHERE id = ?').get(id);
    const ch = JSON.stringify(channels);
    if (exists) {
      this.db.prepare(`UPDATE alert_rules SET name=?, metric=?, target=?, comparator=?, threshold=?, duration_sec=?, enabled=?, channels=? WHERE id=?`)
        .run(name, metric, target, comparator, threshold, durationSec, enabled ? 1 : 0, ch, id);
    } else {
      this.db.prepare(`INSERT INTO alert_rules(id, name, metric, target, comparator, threshold, duration_sec, enabled, channels, created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(id, name, metric, target, comparator, threshold, durationSec, enabled ? 1 : 0, ch, now());
    }
    return this.db.prepare('SELECT * FROM alert_rules WHERE id = ?').get(id);
  }
  deleteAlertRule(id) { this.db.prepare('DELETE FROM alert_rules WHERE id = ?').run(id); }

  listAlerts({ limit = 100, state = null } = {}) {
    const where = state ? 'WHERE state = ?' : '';
    const args = state ? [state] : [];
    return this.db.prepare(`SELECT * FROM alerts ${where} ORDER BY created_at DESC LIMIT ?`).all(...args, Math.min(limit, 500));
  }
  addAlert({ ruleId, rigId, rigName, metric, severity = 'warning', message, value }) {
    const id = randomId(8);
    this.db.prepare(`INSERT INTO alerts(id, rule_id, rig_id, rig_name, metric, severity, message, value, state, created_at)
      VALUES(?,?,?,?,?,?,?,?, 'firing', ?)`).run(id, ruleId ?? null, rigId ?? null, rigName ?? null, metric, severity, message, value ?? null, now());
    return id;
  }
  resolveAlert(id) {
    this.db.prepare("UPDATE alerts SET state = 'resolved', resolved_at = ? WHERE id = ? AND state = 'firing'").run(now(), id);
  }
  ackAlert(id) { this.db.prepare('UPDATE alerts SET acked_at = ? WHERE id = ?').run(now(), id); }
  firingAlertsFor(ruleId, key) {
    return this.db.prepare("SELECT * FROM alerts WHERE rule_id = ? AND COALESCE(rig_id, '') = ? AND state = 'firing'").all(ruleId, key);
  }
  openAlertCount() { return this.db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE state = 'firing'").get()?.n ?? 0; }

  // ── commands ──
  addCommand(rigId, type, payload = null) {
    const id = randomId(8);
    this.db.prepare('INSERT INTO commands(id, rig_id, type, payload, status, created_at) VALUES(?,?,?,?,?,?)')
      .run(id, rigId, type, payload ? JSON.stringify(payload) : null, 'pending', now());
    return id;
  }
  finishCommand(id, status, result, rigId = null) {
    const res = rigId
      ? this.db.prepare('UPDATE commands SET status = ?, result = ?, done_at = ? WHERE id = ? AND rig_id = ?')
        .run(status, String(result ?? '').slice(0, 4000), now(), id, rigId)
      : this.db.prepare('UPDATE commands SET status = ?, result = ?, done_at = ? WHERE id = ?')
        .run(status, String(result ?? '').slice(0, 4000), now(), id);
    return res?.changes ?? 0;
  }
  pendingCommandsFor(rigId) {
    return this.db.prepare("SELECT * FROM commands WHERE rig_id = ? AND status IN ('pending','sent') ORDER BY created_at").all(rigId);
  }
  /**
   * 领取待执行命令（采集端心跳时调用）。
   * 设计：命令只要没执行完就一直保留并重复投递（矿机离线数天后上线也能收到）。
   * - pending：新命令
   * - sent 且 claimed_at 超过 90 秒：上次投递丢失（采集端重启/网络中断），重新投递
   */
  claimCommands(rigId) {
    const t = now();
    const rows = this.db.prepare(`SELECT * FROM commands
      WHERE rig_id = ? AND (status = 'pending' OR (status = 'sent' AND COALESCE(claimed_at, 0) < ?))
      ORDER BY created_at LIMIT 10`).all(rigId, t - 90_000);
    const stmt = this.db.prepare("UPDATE commands SET status = 'sent', claimed_at = ? WHERE id = ? AND status IN ('pending','sent')");
    for (const r of rows) stmt.run(t, r.id);
    return rows.map((r) => ({ ...r, status: 'sent', claimed_at: t }));
  }
  /** 清理长期无回执的命令（30 天前） */
  expireStaleCommands(olderThanMs = 30 * 86400_000) {
    this.db.prepare("UPDATE commands SET status = 'timeout', done_at = ? WHERE status IN ('pending','sent') AND created_at < ?")
      .run(now(), now() - olderThanMs);
  }
  recentCommands(limit = 50) {
    return this.db.prepare('SELECT * FROM commands ORDER BY created_at DESC LIMIT ?').all(limit);
  }

  // ── 升级任务 ──
  addUpdateJob({ rigId = null, kind, targetId = null, fromVersion = null, toVersion = null }) {
    const id = randomId(8);
    this.db.prepare(`INSERT INTO update_jobs(id, rig_id, kind, target_id, from_version, to_version, status, progress, message, created_at)
      VALUES(?,?,?,?,?,?, 'pending', 0, '', ?)`).run(id, rigId, kind, targetId, fromVersion, toVersion, now());
    return id;
  }
  updateJob(id, patch, rigId = null) {
    const allowed = ['status', 'progress', 'message', 'done_at'];
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(patch)) {
      if (!allowed.includes(k)) continue;
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    if (!sets.length) return 0;
    vals.push(id);
    const sql = rigId
      ? `UPDATE update_jobs SET ${sets.join(', ')} WHERE id = ? AND rig_id = ?`
      : `UPDATE update_jobs SET ${sets.join(', ')} WHERE id = ?`;
    if (rigId) vals.push(rigId);
    return this.db.prepare(sql).run(...vals)?.changes ?? 0;
  }
  recentUpdateJobs(limit = 100) {
    return this.db.prepare(`SELECT j.*, r.name AS rig_name, m.batch, m.wave, m.state AS rollout_state, a.sha256 FROM update_jobs j
      LEFT JOIN rollout_members m ON m.job_id=j.id LEFT JOIN job_artifacts a ON a.job_id=j.id
      LEFT JOIN rigs r ON r.id = j.rig_id ORDER BY j.created_at DESC LIMIT ?`).all(limit);
  }

  // ── AI 只读诊断：Workers ──
  listDiagWorkers() {
    return this.db.prepare(`SELECT id, name, role, priority, enabled, status, cli_version, model, host_info,
      last_seen, last_claim_at, last_error, completed_count, failed_count, created_at, updated_at
      FROM diag_workers ORDER BY priority ASC, created_at ASC`).all();
  }
  getDiagWorker(id) {
    return this.db.prepare(`SELECT id, name, role, priority, enabled, status, cli_version, model, host_info,
      last_seen, last_claim_at, last_error, completed_count, failed_count, created_at, updated_at
      FROM diag_workers WHERE id = ?`).get(id) || null;
  }
  findDiagWorkerByTokenHash(tokenHash) {
    if (!tokenHash) return null;
    return this.db.prepare('SELECT * FROM diag_workers WHERE token_hash = ?').get(tokenHash) || null;
  }
  upsertDiagWorker({ id, name, role = 'backup', priority = 20, tokenHash, enabled = 1 }) {
    const t = now();
    const exists = this.db.prepare('SELECT id FROM diag_workers WHERE id = ?').get(id);
    if (exists) {
      const sets = ['name = ?', 'role = ?', 'priority = ?', 'enabled = ?', 'updated_at = ?'];
      const vals = [name, role, priority, enabled ? 1 : 0, t];
      if (tokenHash) { sets.push('token_hash = ?'); vals.push(tokenHash); }
      if (!enabled) { sets.push("status = 'disabled'"); }
      vals.push(id);
      this.db.prepare(`UPDATE diag_workers SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    } else {
      this.db.prepare(`INSERT INTO diag_workers(id, name, role, priority, token_hash, enabled, status, created_at, updated_at)
        VALUES(?,?,?,?,?,?,?, ?, ?)`).run(
        id, name, role, priority, tokenHash, enabled ? 1 : 0, enabled ? 'offline' : 'disabled', t, t,
      );
    }
    return this.getDiagWorker(id);
  }
  deleteDiagWorker(id) {
    return this.db.prepare('DELETE FROM diag_workers WHERE id = ?').run(id)?.changes ?? 0;
  }
  touchDiagWorkerHeartbeat(id, { status = 'online', cliVersion = null, model = null, hostInfo = null, lastError = undefined } = {}) {
    const t = now();
    const sets = ['status = ?', 'last_seen = ?', 'updated_at = ?'];
    const vals = [status, t, t];
    if (cliVersion !== null && cliVersion !== undefined) { sets.push('cli_version = ?'); vals.push(String(cliVersion).slice(0, 80)); }
    if (model !== null && model !== undefined) { sets.push('model = ?'); vals.push(String(model).slice(0, 120)); }
    if (hostInfo !== null && hostInfo !== undefined) { sets.push('host_info = ?'); vals.push(String(hostInfo).slice(0, 200)); }
    if (lastError !== undefined) { sets.push('last_error = ?'); vals.push(lastError ? String(lastError).slice(0, 400) : null); }
    vals.push(id);
    this.db.prepare(`UPDATE diag_workers SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  bumpDiagWorkerStats(id, ok, err = null) {
    const t = now();
    if (ok) {
      this.db.prepare("UPDATE diag_workers SET completed_count = completed_count + 1, status = 'online', last_error = NULL, last_seen = ?, updated_at = ? WHERE id = ?")
        .run(t, t, id);
    } else {
      this.db.prepare("UPDATE diag_workers SET failed_count = failed_count + 1, status = 'online', last_error = ?, last_seen = ?, updated_at = ? WHERE id = ?")
        .run(err ? String(err).slice(0, 400) : '执行失败', t, t, id);
    }
  }

  // ── AI 只读诊断：Incidents ──
  listDiagIncidents({ limit = 50, status = null, rigId = null } = {}) {
    const cond = [];
    const args = [];
    if (status) { cond.push('status = ?'); args.push(status); }
    if (rigId) { cond.push('rig_id = ?'); args.push(rigId); }
    const where = cond.length ? `WHERE ${cond.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM diag_incidents ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...args, Math.min(Number(limit) || 50, 200));
  }
  getDiagIncident(id) {
    return this.db.prepare('SELECT * FROM diag_incidents WHERE id = ?').get(id) || null;
  }
  findActiveDiagIncident(dedupKey, windowMs = 30 * 60_000) {
    const cutoff = now() - windowMs;
    return this.db.prepare(`SELECT * FROM diag_incidents
      WHERE dedup_key = ? AND (resolved_at IS NULL OR updated_at > ?)
      ORDER BY created_at DESC LIMIT 1`).get(dedupKey, cutoff) || null;
  }
  insertDiagIncident({ id, rigId, rigName, scope, dedupKey, triggerSource, severity, title, signalsJson, snapshotJson, status = 'queued' }) {
    const t = now();
    const finalId = id || randomId(10);
    this.db.prepare(`INSERT INTO diag_incidents(
      id, rig_id, rig_name, scope, dedup_key, trigger_source, severity, title,
      signals_json, snapshot_json, status, created_at, updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      finalId, rigId, rigName, scope, dedupKey, triggerSource, severity, title,
      signalsJson, snapshotJson, status, t, t,
    );
    return this.getDiagIncident(finalId);
  }
  updateDiagIncident(id, patch = {}) {
    const allowed = ['severity', 'title', 'trigger_source', 'signals_json', 'snapshot_json', 'status', 'claimed_by', 'claimed_at', 'lease_until', 'attempts', 'last_error', 'resolved_at', 'updated_at'];
    const sets = [];
    const vals = [];
    const data = { ...patch };
    if (data.updated_at === undefined) data.updated_at = now();
    for (const [k, v] of Object.entries(data)) {
      if (!allowed.includes(k)) continue;
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    if (!sets.length) return 0;
    vals.push(id);
    return this.db.prepare(`UPDATE diag_incidents SET ${sets.join(', ')} WHERE id = ?`).run(...vals)?.changes ?? 0;
  }
  skipRecoveredDiagIncidents(t = now()) {
    return this.db.prepare(`UPDATE diag_incidents
      SET status = 'skipped', updated_at = ?, last_error = NULL
      WHERE status = 'queued' AND resolved_at IS NOT NULL
        AND trigger_source IN ('probe', 'alert', 'schedule')`).run(t).changes;
  }

  nextDiagIncident(maxAttempts = 3) {
    return this.db.prepare(`SELECT * FROM diag_incidents
      WHERE status = 'queued' AND attempts < ?
        AND (resolved_at IS NULL OR trigger_source IN ('manual', 'replay'))
      ORDER BY CASE WHEN severity = 'critical' THEN 0 ELSE 1 END, created_at ASC, id ASC LIMIT 1`).get(maxAttempts);
  }

  reclaimExpiredDiagLeases(nowMs = now(), maxAttempts = 3) {
    const expired = this.db.prepare("SELECT id, attempts FROM diag_incidents WHERE status = 'claimed' AND lease_until IS NOT NULL AND lease_until < ?").all(nowMs);
    if (!expired.length) return 0;
    const updQueue = this.db.prepare("UPDATE diag_incidents SET status = 'queued', claimed_by = NULL, claimed_at = NULL, lease_until = NULL, last_error = ?, updated_at = ? WHERE id = ?");
    const updFail = this.db.prepare("UPDATE diag_incidents SET status = 'failed', claimed_by = NULL, lease_until = NULL, last_error = ?, updated_at = ? WHERE id = ?");
    let count = 0;
    this.tx(() => {
      for (const row of expired) {
        if ((row.attempts || 0) >= maxAttempts) {
          updFail.run('诊断租约多次超时，已标记失败', nowMs, row.id);
        } else {
          updQueue.run('诊断节点租约超时，已释放重新排队', nowMs, row.id);
        }
        count++;
      }
    });
    return count;
  }
  claimNextDiagIncident({ workerId, leaseMs = 180_000, maxAttempts = 3, at = now() } = {}) {
    const t = at;
    return this.tx(() => {
      const next = this.nextDiagIncident(maxAttempts);
      if (!next) return null;
      const res = this.db.prepare(`UPDATE diag_incidents
        SET status = 'claimed', claimed_by = ?, claimed_at = ?, lease_until = ?, lease_id = ?, attempts = attempts + 1, updated_at = ?
        WHERE id = ? AND status = 'queued'`).run(workerId, t, t + leaseMs, randomId(24), t, next.id);
      if ((res?.changes ?? 0) === 0) return null;
      this.db.prepare("UPDATE diag_workers SET status = 'busy', last_claim_at = ?, last_seen = ?, updated_at = ? WHERE id = ?")
        .run(t, t, t, workerId);
      return this.getDiagIncident(next.id);
    });
  }
  requeueDiagIncident(id, extraPatch = {}) {
    return this.updateDiagIncident(id, {
      status: 'queued',
      claimed_by: null,
      claimed_at: null,
      lease_until: null,
      ...extraPatch,
    });
  }

  // ── AI 只读诊断：Reports ──
  insertDiagReport({
    id, incidentId, workerId, workerName = null, model = null, durationMs = null,
    affectedSlot, category, confidence, summary, rootCause, evidenceJson, missingDataJson,
    suggestedAction, actionReason, rawOutput = null,
  }) {
    const finalId = id || randomId(10);
    this.db.prepare(`INSERT INTO diag_reports(
      id, incident_id, worker_id, worker_name, model, duration_ms,
      affected_slot, category, confidence, summary, root_cause,
      evidence_json, missing_data_json, suggested_action, action_reason, raw_output, created_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      finalId, incidentId, workerId, workerName, model, durationMs,
      affectedSlot, category, confidence, summary, rootCause,
      evidenceJson, missingDataJson, suggestedAction, actionReason, rawOutput, now(),
    );
    return this.getDiagReport(finalId);
  }
  listDiagReportsForIncident(incidentId) {
    return this.db.prepare('SELECT * FROM diag_reports WHERE incident_id = ? ORDER BY created_at DESC').all(incidentId);
  }
  latestDiagReports(incidentIds) {
    if (!incidentIds.length) return new Map();
    const params = incidentIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`SELECT r.* FROM (
      SELECT DISTINCT incident_id FROM diag_reports WHERE incident_id IN (${params})
    ) AS picked JOIN diag_reports r ON r.rowid = (
      SELECT rowid FROM diag_reports WHERE incident_id = picked.incident_id
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    )`).all(...incidentIds);
    return new Map(rows.map(row => [row.incident_id, row]));
  }

  getDiagReport(id) {
    return this.db.prepare('SELECT * FROM diag_reports WHERE id = ?').get(id) || null;
  }
  setDiagReportVerdict(id, verdict, note = '') {
    return this.db.prepare('UPDATE diag_reports SET verdict = ?, verdict_note = ?, verdict_at = ? WHERE id = ?')
      .run(verdict, note ? String(note).slice(0, 500) : null, now(), id)?.changes ?? 0;
  }
  purgeDiagHistory(cutoff) {
    this.tx(() => {
      const oldIncidents = `SELECT id FROM diag_incidents
        WHERE updated_at < ? AND status IN ('summary', 'skipped', 'failed', 'analyzed')
          AND (resolved_at IS NOT NULL OR status = 'summary')`;
      this.db.prepare(`DELETE FROM diag_reports WHERE incident_id IN (${oldIncidents})`).run(cutoff);
      this.db.prepare(`DELETE FROM diag_incidents WHERE id IN (${oldIncidents})`).run(cutoff);
    });
  }

  diagMetricsSummary(sinceMs = 0) {
    const rows = this.db.prepare(`SELECT status, count(*) AS n FROM diag_incidents WHERE created_at >= ? GROUP BY status`).all(sinceMs);
    const byStatus = { queued: 0, claimed: 0, analyzed: 0, failed: 0 };
    let totalIncidents = 0;
    for (const r of rows) {
      byStatus[r.status] = r.n;
      totalIncidents += r.n;
    }
    const reports = this.db.prepare('SELECT verdict, duration_ms FROM diag_reports WHERE created_at >= ? ORDER BY created_at DESC').all(sinceMs);
    let accurate = 0; let partial = 0; let wrong = 0; let unjudged = 0;
    const durations = [];
    for (const r of reports) {
      if (r.verdict === 'accurate') accurate++;
      else if (r.verdict === 'partial') partial++;
      else if (r.verdict === 'wrong') wrong++;
      else unjudged++;
      if (Number.isFinite(r.duration_ms) && r.duration_ms > 0) durations.push(r.duration_ms);
    }
    durations.sort((a, b) => a - b);
    const avgDurationMs = durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null;
    const p95DurationMs = durations.length ? durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))] : null;
    const judged = accurate + partial + wrong;
    return {
      totalIncidents,
      byStatus,
      totalReports: reports.length,
      verdicts: { accurate, partial, wrong, unjudged, judged },
      accuracyPct: judged ? Math.round(((accurate + partial * 0.5) / judged) * 100) : null,
      wrongPct: judged ? Math.round((wrong / judged) * 100) : null,
      avgDurationMs,
      p95DurationMs,
    };
  }

  close() {
    try { this.db.close(); } catch { /* ignore */ }
  }
}

export function openDb(dataDir) {
  return new DB(dataDir);
}
