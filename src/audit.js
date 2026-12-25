'use strict';
const crypto = require('node:crypto');
const store = require('./db');
const { now } = require('./util');

function recordAudit({ userId = null, repoId = null, action, details = {}, ip = '' } = {}) {
  try {
    if (!action) return false;
    const payload = typeof details === 'string' ? details : JSON.stringify(details ?? {});
    store.run(
      'INSERT INTO audit_logs(id,user_id,repo_id,action,details,ip,created_at) VALUES(?,?,?,?,?,?,?)',
      crypto.randomUUID(), userId || null, repoId || null, String(action), payload || '{}', String(ip || '').slice(0, 128), now()
    );
    return true;
  } catch (e) {
    console.error('[audit] 写入审计日志失败:', e && e.message ? e.message : e);
    return false;
  }
}

function listAudit(repoId, limit = 100) {
  const n = Math.min(Math.max(Number(limit) || 100, 1), 1000);
  if (repoId) return store.all('SELECT * FROM audit_logs WHERE repo_id=? ORDER BY created_at DESC, id DESC LIMIT ?', repoId, n);
  return store.all('SELECT * FROM audit_logs ORDER BY created_at DESC, id DESC LIMIT ?', n);
}

module.exports = { recordAudit, listAudit };
