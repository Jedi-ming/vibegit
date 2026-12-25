'use strict';
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');

async function createBackup(destDir) {
  const target = path.resolve(destDir);
  if (target.startsWith(config.DATA_DIR + path.sep) || target === path.resolve(config.DATA_DIR)) throw new Error('备份目录不能位于数据目录内部');
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  fs.mkdirSync(target, { recursive: false, mode: 0o700 });
  const dbTarget = path.join(target, 'vibegit.db');
  const sqlPath = dbTarget.replace(/'/g, "''");
  store().db.exec(`VACUUM INTO '${sqlPath}'`);
  try { fs.chmodSync(dbTarget, 0o600); } catch {}
  const copies = [];
  for (const sub of ['repos', 'lfs', 'release-assets']) {
    const src = path.join(config.DATA_DIR, sub);
    if (fs.existsSync(src)) {
      const dst = path.join(target, sub === 'repos' ? 'repos' : sub === 'lfs' ? 'lfs' : 'release-assets');
      fs.cpSync(src, dst, { recursive: true });
      copies.push(sub);
    }
  }
  const manifest = { created_at: new Date().toISOString(), database: 'vibegit.db', directories: copies, note: '数据库经 VACUUM INTO 一致性快照生成；调用方应在维护窗口或停写状态下运行。' };
  fs.writeFileSync(path.join(target, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return { path: target, ...manifest };
}

function store() { return require('./db'); }

module.exports = { createBackup };
