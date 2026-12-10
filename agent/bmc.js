import fs from 'node:fs';
import path from 'node:path';
import { num } from '../shared/util.js';
import { runCmd } from './proc.js';

const MAX_SENSORS = 512;
const MAX_EVENTS = 64;
const interval = 60_000;
let cached = null;
let nextRead = 0;
let inFlight = false;

export function ipmiExecutables(workDir, platform = process.platform) {
  if (platform === 'linux') return ['ipmitool'];
  if (platform !== 'win32') return [];
  return [
    ...(workDir ? [path.join(workDir, 'tools', 'ipmitool', 'ipmitool.exe')] : []),
    'C:\\Program Files\\ipmitool\\ipmitool.exe',
  ].filter(bin => fs.existsSync(bin)).concat('ipmitool.exe');
}

export function parseBmcSensors(stdout) {
  const sensors = [];
  for (const line of stdout.split(/\r?\n/)) {
    const [name, value, unit, status, ...limits] = line.split('|').map(s => s.trim());
    if (!name || !status) continue;
    const [lowerNonRecoverable, lowerCritical, lowerNonCritical,
      upperNonCritical, upperCritical, upperNonRecoverable] = limits.map(num);
    const numericValue = /^discrete$/i.test(unit) ? null : num(value);
    sensors.push({ name, value: numericValue, unit, status,
      raw: numericValue === null ? value : null,
      lowerNonRecoverable, lowerCritical, lowerNonCritical,
      upperNonCritical, upperCritical, upperNonRecoverable });
    if (sensors.length >= MAX_SENSORS) break;
  }
  return sensors;
}

export function parseBmcEvents(stdout) {
  const events = [];
  for (const line of stdout.split(/\r?\n/)) {
    const [id, ...fields] = line.split('|').map(s => s.trim());
    if (!/^[0-9a-f]{1,12}$/i.test(id) || fields.length < 2) continue;
    const date = /^(?:\d{1,4}[/-]\d{1,2}[/-]\d{2,4}|Pre-Init Time-stamp)$/i.test(fields[0]) ? fields.shift() : '';
    const time = date && /^\d{1,2}:\d{2}/.test(fields[0]) ? fields.shift() : '';
    const sensor = fields.shift() || '';
    events.push({ id, date, time, sensor, message: fields.join(' | ') });
  }
  return events.slice(-MAX_EVENTS);
}

// 刷新在后台进行，慢速 BMC 和老旧固件不会延迟心跳。
export function readBmcTelemetry({ workDir, enabled }) {
  if (!enabled) return null;
  const t = Date.now();
  if (!inFlight && t >= nextRead) {
    inFlight = true;
    read(workDir).then(sample => { cached = sample; }).catch(() => {
      cached = { status: 'unavailable', sampledAt: Date.now(), sensors: [], events: [] };
    }).finally(() => {
      nextRead = Date.now() + interval;
      inFlight = false;
    });
  }
  return cached;
}

async function read(workDir) {
  const options = { timeout: 15_000, maxBuffer: 512 * 1024 };
  for (const bin of ipmiExecutables(workDir)) {
    const sensors = await runCmd(bin, ['sensor', 'list'], options);
    if (!sensors.ok && sensors.code === null) continue;
    let events = await runCmd(bin, ['sel', 'elist', 'last', String(MAX_EVENTS)], options);
    if (!events.ok && events.code !== null) {
      events = await runCmd(bin, ['sel', 'list', 'last', String(MAX_EVENTS)], options);
    }
    if (!sensors.ok && !events.ok) continue;
    return {
      status: sensors.ok && events.ok ? 'ok' : 'partial',
      sampledAt: Date.now(),
      sensors: sensors.ok ? parseBmcSensors(sensors.stdout) : [],
      events: events.ok ? parseBmcEvents(events.stdout) : [],
    };
  }
  return { status: 'unavailable', sampledAt: Date.now(), sensors: [], events: [] };
}
