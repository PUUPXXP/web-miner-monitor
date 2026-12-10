import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [media, etc] = process.argv.slice(2);
const file = path.join(etc, 'agent.json');
const cfg = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const conf = path.join(media, 'rig.conf');
const fields = {};
if (fs.existsSync(conf)) {
  for (const line of fs.readFileSync(conf, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (match) fields[match[1]] = match[2].replace(/^(["'])(.*)\1$/, '$2');
  }
}
if (fields.SERVER_URL && cfg.serverUrl && fields.SERVER_URL !== cfg.serverUrl && !fields.RIG_PASSWD) {
  throw new Error('切换服务器请提供新服务器签发的 RIG_PASSWD，避免发送旧凭据');
}
for (const [key, field] of Object.entries({ serverUrl: 'SERVER_URL', name: 'RIG_NAME', token: 'RIG_PASSWD', rigId: 'RIG_ID', enrollmentToken: 'ENROLLMENT_TOKEN' })) {
  if (fields[field]) cfg[key] = fields[field];
}
if (!cfg.serverUrl || !['http:', 'https:'].includes(new URL(cfg.serverUrl).protocol)) throw new Error('rig.conf 缺少有效 SERVER_URL');
for (const [key, field, fallback] of [['allowRun','ALLOW_RUN',false], ['allowReboot','ALLOW_REBOOT',true]]) {
  if (fields[field] && !/^(true|false)$/i.test(fields[field])) throw new Error(field + ' 只接受 true/false');
  cfg[key] = fields[field] ? fields[field].toLowerCase() === 'true' : cfg[key] ?? fallback;
}
Object.assign(cfg, { workDir: '/var/lib/mineros', minerPath: '/opt/mineros/miners', osImage: 'MinerOS' });
cfg.allowUpdate ??= true;
cfg.fingerprint ||= 'mm-linux-' + crypto.randomBytes(16).toString('hex');
fs.writeFileSync(file + '.tmp', JSON.stringify(cfg, null, 2), { mode: 0o600 });
fs.renameSync(file + '.tmp', file);
const credential = path.join(media, 'console-password.txt');
if (!fs.existsSync(credential)) fs.writeFileSync(credential, crypto.randomBytes(20).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' });
if (path.resolve(media) !== path.resolve(etc)) fs.copyFileSync(credential, path.join(etc, 'console-password.txt'));
