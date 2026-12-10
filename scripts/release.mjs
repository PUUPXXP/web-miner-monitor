import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const [operation, destination, revision = 'HEAD'] = process.argv.slice(2);
const digest = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function verify(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'release.json'), 'utf8'));
  if (!/^[a-f0-9]{40}$/.test(manifest.commit) || !Array.isArray(manifest.files) || !manifest.files.length) {
    throw new Error('无效的发布清单');
  }
  const seen = new Set();
  for (const { file, sha256, executable } of manifest.files) {
    if (!file || file.split('/').some(part => !part || part === '.' || part === '..') || seen.has(file))
      throw new Error('无效或重复的发布路径');
    seen.add(file);
    const target = path.join(root, file);
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || !!(stat.mode & 0o100) !== executable || digest(target) !== sha256) {
      throw new Error('发布文件校验失败: ' + file);
    }
  }
  return manifest;
}

if (operation === 'verify' && destination) {
  const manifest = verify(destination);
  console.log(JSON.stringify({ commit: manifest.commit, files: manifest.files.length }));
} else if (operation === 'build' && destination) {
  const commit = execFileSync('git', ['rev-parse', '--verify', revision + '^{commit}'], { encoding: 'utf8' }).trim();
  const archive = path.resolve(destination);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-release-'));
  try {
    const content = execFileSync('git', ['archive', commit], { maxBuffer: 128 * 1024 * 1024 });
    execFileSync('tar', ['-xf', '-', '-C', root], { input: content });
    const tracked = execFileSync('git', ['ls-tree', '-rz', '--name-only', commit], { encoding: 'utf8' }).split('\0').filter(Boolean);
    const files = tracked.map(file => {
      const source = path.join(root, file);
      const stat = fs.lstatSync(source);
      if (!stat.isFile()) throw new Error('发布仅包含常规文件: ' + file);
      return { file, sha256: digest(source), executable: !!(stat.mode & 0o100) };
    });
    fs.writeFileSync(path.join(root, 'release.json'), JSON.stringify({ commit, files }, null, 2) + '\n');
    verify(root);
    execFileSync('tar', ['-czf', archive, '-C', root, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    console.log(JSON.stringify({ commit, sha256: digest(archive), files: files.length }));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
} else {
  throw new Error('用法: release.mjs build <archive> [commit] | verify <directory>');
}
