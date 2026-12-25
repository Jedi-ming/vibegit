'use strict';
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(process.env.VIBEGIT_DATA_DIR || path.join(ROOT, 'data'));
const REPOS_DIR = path.join(DATA_DIR, 'repos');
const RUNS_DIR = path.join(DATA_DIR, 'runs');
const LFS_DIR = path.join(DATA_DIR, 'lfs');
const ARTIFACTS_DIR = path.join(DATA_DIR, 'artifacts');
for (const dir of [DATA_DIR, REPOS_DIR, RUNS_DIR, LFS_DIR, ARTIFACTS_DIR]) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); try { fs.chmodSync(dir, 0o700); } catch {} }

function loadOrCreateSecret() {
  const file = path.join(DATA_DIR, 'secret.key');
  if (process.env.VIBEGIT_SECRET) {
    if (process.env.VIBEGIT_SECRET.length < 24) throw new Error('VIBEGIT_SECRET 长度至少 24 位');
    if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8').trim() !== process.env.VIBEGIT_SECRET) {
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, process.env.VIBEGIT_SECRET, { mode: 0o600 });
      fs.renameSync(tmp, file);
    }
    try { fs.chmodSync(file, 0o600); } catch {}
    return process.env.VIBEGIT_SECRET;
  }
  if (fs.existsSync(file)) {
    try { fs.chmodSync(file, 0o600); } catch {}
    return fs.readFileSync(file, 'utf8').trim();
  }
  const value = require('node:crypto').randomBytes(48).toString('base64url');
  fs.writeFileSync(file, value, { mode: 0o600 });
  return value;
}

module.exports = {
  ROOT,
  DATA_DIR,
  REPOS_DIR,
  RUNS_DIR,
  LFS_DIR,
  ARTIFACTS_DIR,
  DB_PATH: process.env.VIBEGIT_DB_PATH || path.join(DATA_DIR, 'vibegit.db'),
  HOST: process.env.VIBEGIT_HOST || '127.0.0.1',
  PORT: Number(process.env.VIBEGIT_PORT || 3000),
  BASE_URL: process.env.VIBEGIT_BASE_URL || `http://127.0.0.1:${process.env.VIBEGIT_PORT || 3000}`,
  SECRET: loadOrCreateSecret(),
  SECRET_FILE: path.join(DATA_DIR, 'secret.key'),
  BACKUP_DIR: path.resolve(process.env.VIBEGIT_BACKUP_DIR || path.join(path.dirname(DATA_DIR), 'vibegit-backups')),
  TOKEN_TTL_DAYS: Number(process.env.VIBEGIT_TOKEN_TTL_DAYS || 90),
  WORKFLOW_TIMEOUT_MS: Number(process.env.VIBEGIT_WORKFLOW_TIMEOUT_MS || 600000)
};
