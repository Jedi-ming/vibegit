'use strict';
const net = require('node:net');
const store = require('./db');
const auth = require('./auth');
const { HttpError, now, id, hmac, jsonParse } = require('./util');

const MAX_ATTEMPTS = 5;
const BACKOFF_MS = [1000, 5000, 15000, 60000];
const LEASE_MS = 30000;
const IDLE_POLL_MS = 30000;

let workerTimer = null;
let wakeTimer = null;
let draining = false;
let explicitlyStopped = false;

function ipv4Parts(host) {
  if (net.isIP(host) !== 4) return null;
  return host.split('.').map(Number);
}

function isMetadataOrLinkLocal(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'metadata.google.internal' || h === 'metadata' || h === 'instance-data') return true;
  if (h === '169.254.169.254' || h === '2852039166' || h === '0xa9fea9fe' || h === '0xa9.0xfe.0xa9.0xfe' || h === 'a9fea9fe') return true;
  if (h.startsWith('fe80:') || h.startsWith('::ffff:169.254.') || h.startsWith('::ffff:a9fe:')) return true;
  const v4 = ipv4Parts(h);
  if (v4 && v4[0] === 169 && v4[1] === 254) return true;
  return false;
}

function isLoopback(host) {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1') return true;
  const v4 = ipv4Parts(h);
  return !!(v4 && v4[0] === 127);
}

function validateWebhookUrl(url) {
  if (typeof url !== 'string' || !url || url.length > 2048) throw new HttpError(400, 'Webhook URL 无效或超过 2048 字符');
  let u;
  try { u = new URL(url); } catch { throw new HttpError(400, 'Webhook URL 格式无效'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, 'Webhook URL 仅支持 http/https');
  if (u.username || u.password) throw new HttpError(400, 'Webhook URL 不能包含用户名或密码');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isMetadataOrLinkLocal(host)) throw new HttpError(400, '禁止指向链路本地或云元数据地址');
  if (isLoopback(host) && process.env.VIBEGIT_ALLOW_LOCAL_WEBHOOKS === '0') throw new HttpError(400, '已禁止指向本机环回地址的 Webhook');
  return u.toString();
}

async function deliverWebhook(hook, event, payload) {
  validateWebhookUrl(hook.url);
  const deliveryId = id('dlv_');
  const body = JSON.stringify({ event, ...(payload || {}), delivery_id: deliveryId });
  const t = now();
  store.run(
    "INSERT INTO webhook_outbox(id,webhook_id,event,delivery_id,payload,status,attempts,next_attempt_at,locked_until,last_status,last_error,created_at,updated_at) VALUES(?,?,?,?,?,'queued',0,?,NULL,NULL,'',?,?)",
    id('obx_'), hook.id, String(event), deliveryId, body, t, t, t
  );
  if (!explicitlyStopped) startOutboxWorker();
  return { deliveryId, queued: true };
}

async function sendOutboxRow(row, hook) {
  const body = row.payload;
  const attempt = row.attempts;
  const headers = {
    'Content-Type': hook && hook.content_type === 'form' ? 'application/x-www-form-urlencoded' : 'application/json',
    'User-Agent': 'VibeGit-Hook/1.0',
    'X-VibeGit-Event': row.event,
    'X-VibeGit-Delivery': row.delivery_id
  };
  if (hook && hook.secret) headers['X-VibeGit-Signature-256'] = `sha256=${hmac(hook.secret, body)}`;

  let statusCode = 0;
  let summary = '';
  let ok = false;
  try {
    validateWebhookUrl(hook.url);
    const r = await fetch(hook.url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(10000) });
    const reader = r.body && r.body.getReader ? r.body.getReader() : null;
    const chunks = [];
    let total = 0;
    if (reader) {
      try {
        while (total < 4000) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.length) {
            const slice = value.length > 4000 - total ? value.subarray(0, 4000 - total) : value;
            chunks.push(Buffer.from(slice));
            total += slice.length;
          }
        }
      } finally {
        try { await reader.cancel(); } catch {}
      }
    } else {
      const text = await r.text();
      chunks.push(Buffer.from(text.slice(0, 4000)));
    }
    const text = Buffer.concat(chunks).toString('utf8').slice(0, 4000);
    statusCode = r.status;
    ok = r.status >= 200 && r.status < 300;
    summary = (text ? `${r.status} ${text}` : `${r.status} OK`).slice(0, 4000);
  } catch (e) {
    statusCode = 0;
    ok = false;
    summary = String((e && e.message) || e || '请求失败').slice(0, 4000);
  }

  const t = now();
  store.run('INSERT OR REPLACE INTO deliveries(id,webhook_id,event,status_code,response,created_at) VALUES(?,?,?,?,?,?)', `${row.delivery_id}:${attempt}`, row.webhook_id, row.event, statusCode, summary, t);
  if (ok) {
    store.run("UPDATE webhook_outbox SET status='done', locked_until=NULL, last_status=?, last_error='', updated_at=? WHERE id=?", statusCode, t, row.id);
    return 'done';
  }
  const errMsg = summary.slice(0, 1000);
  if (attempt < MAX_ATTEMPTS) {
    const delay = BACKOFF_MS[Math.min(attempt - 1, BACKOFF_MS.length - 1)];
    const nextAt = new Date(Date.now() + delay).toISOString();
    store.run("UPDATE webhook_outbox SET status='queued', next_attempt_at=?, locked_until=NULL, last_status=?, last_error=?, updated_at=? WHERE id=?", nextAt, statusCode, errMsg, t, row.id);
    return 'retried';
  }
  store.run("UPDATE webhook_outbox SET status='failed', locked_until=NULL, last_status=?, last_error=?, updated_at=? WHERE id=?", statusCode, errMsg, t, row.id);
  return 'failed';
}

function recoverExpiredLeases() {
  const t = now();
  store.run("UPDATE webhook_outbox SET status='queued', locked_until=NULL, updated_at=? WHERE status='sending' AND (locked_until IS NULL OR locked_until < ?)", t, t);
}

async function processOutboxOnce(options = {}) {
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 32));
  recoverExpiredLeases();
  const t = now();
  const lockUntil = new Date(Date.now() + LEASE_MS).toISOString();
  const candidates = store.all("SELECT id FROM webhook_outbox WHERE status='queued' AND next_attempt_at <= ? ORDER BY next_attempt_at ASC, created_at ASC LIMIT ?", t, limit);
  const claimed = [];
  for (const c of candidates) {
    const r = store.run("UPDATE webhook_outbox SET status='sending', locked_until=?, attempts=attempts+1, updated_at=? WHERE id=? AND status='queued' AND next_attempt_at<=?", lockUntil, now(), c.id, t);
    if (r.changes === 1) {
      const row = store.get('SELECT * FROM webhook_outbox WHERE id=?', c.id);
      if (row) claimed.push(row);
    }
  }
  const counts = { processed: claimed.length, done: 0, retried: 0, failed: 0 };
  let idx = 0;
  async function runner() {
    while (idx < claimed.length) {
      const row = claimed[idx++];
      const hook = store.get('SELECT * FROM webhooks WHERE id=?', row.webhook_id);
      if (!hook) {
        store.run("UPDATE webhook_outbox SET status='failed', last_error='webhook 已删除', updated_at=? WHERE id=?", now(), row.id);
        counts.failed++;
        continue;
      }
      try {
        const outcome = await sendOutboxRow(row, hook);
        counts[outcome] = (counts[outcome] || 0) + 1;
      } catch (e) {
        store.run("UPDATE webhook_outbox SET status='queued', locked_until=NULL, last_error=?, updated_at=? WHERE id=?", String(e.message || e).slice(0, 1000), now(), row.id);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, claimed.length) }, () => runner()));
  return counts;
}

function scheduleNextTimer() {
  if (workerTimer) { clearTimeout(workerTimer); workerTimer = null; }
  if (explicitlyStopped) return;
  let delay = IDLE_POLL_MS;
  try {
    const next = store.get("SELECT MIN(next_attempt_at) AS n FROM webhook_outbox WHERE status='queued'");
    if (next && next.n) delay = Math.max(50, Math.min(IDLE_POLL_MS, Date.parse(next.n) - Date.now()));
    else delay = IDLE_POLL_MS;
  } catch {}
  workerTimer = setTimeout(async () => {
    workerTimer = null;
    if (explicitlyStopped) return;
    if (!draining) {
      draining = true;
      try { await processOutboxOnce({ limit: 16 }); } catch (e) { console.error('[webhook outbox]', e.message); } finally { draining = false; }
    }
    scheduleNextTimer();
  }, delay);
  if (workerTimer.unref) workerTimer.unref();
}

function wakeWorker() {
  if (explicitlyStopped || wakeTimer) return;
  wakeTimer = setTimeout(async () => {
    wakeTimer = null;
    if (explicitlyStopped || draining) { if (!draining) scheduleNextTimer(); return; }
    draining = true;
    try { await processOutboxOnce({ limit: 16 }); } catch (e) { console.error('[webhook outbox]', e.message); } finally { draining = false; }
    if (!explicitlyStopped) scheduleNextTimer();
  }, 10);
  if (wakeTimer.unref) wakeTimer.unref();
}

function startOutboxWorker() {
  const wasRunning = workerTimer !== null || wakeTimer !== null || draining;
  explicitlyStopped = false;
  if (!wasRunning) recoverExpiredLeases();
  scheduleNextTimer();
  wakeWorker();
}

function stopOutboxWorker() {
  explicitlyStopped = true;
  if (workerTimer) { clearTimeout(workerTimer); workerTimer = null; }
  if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
}

function writeNotification(repo, userId, type, title, body, url) {
  store.run('INSERT INTO notifications(id,user_id,repo_id,type,title,body,url,created_at) VALUES(?,?,?,?,?,?,?,?)', id('ntf_'), userId, repo.id, type, title, String(body || '').slice(0, 2000), url || '', now());
}

function userCanAccess(repo, userId) {
  const u = store.get('SELECT * FROM users WHERE id=?', userId);
  if (!u) return false;
  return auth.repoAccess(repo, u) !== 'none';
}

function notifyWatchers(repo, actor, type, title, body = '', url = '') {
  if (!repo) return;
  const watchers = store.all('SELECT user_id FROM watches WHERE repo_id=? AND ignored=0', repo.id);
  const seen = new Set();
  for (const w of watchers) {
    if (seen.has(w.user_id)) continue;
    seen.add(w.user_id);
    if (actor && w.user_id === actor.id) continue;
    if (!userCanAccess(repo, w.user_id)) continue;
    writeNotification(repo, w.user_id, type, title, body, url);
  }
}

function notifyParticipants(repo, actor, { title, body = '', url = '', userIds = [], type = 'issue' } = {}) {
  if (!repo) return;
  const watchers = store.all('SELECT user_id FROM watches WHERE repo_id=? AND ignored=0', repo.id);
  const ids = new Set(watchers.map((w) => w.user_id));
  for (const uid of (Array.isArray(userIds) ? userIds : [])) if (uid) ids.add(uid);
  for (const uid of ids) {
    if (actor && uid === actor.id) continue;
    if (!userCanAccess(repo, uid)) continue;
    writeNotification(repo, uid, type, title, body, url);
  }
}

function emitRepoEvent(repo, event, payload, { actor, url, skipWorkflows = false } = {}) {
  const hooks = store.all('SELECT * FROM webhooks WHERE repo_id=? AND active=1', repo.id);
  for (const hook of hooks) {
    const parsed = jsonParse(hook.events, ['push']);
    const events = Array.isArray(parsed) ? parsed : (typeof parsed === 'string' ? [parsed] : []);
    if (events.includes(event) || events.includes('*')) {
      deliverWebhook(hook, event, {
        action: payload && payload.action,
        repository: { id: repo.id, full_name: `${repo.owner_name}/${repo.name}`, name: repo.name, private: !!repo.private },
        sender: actor ? { id: actor.id, login: actor.username } : undefined,
        ...(payload || {})
      }).catch((e) => console.error('[webhook] 入队失败:', e.message));
    }
  }
  if (!skipWorkflows && ['push', 'pull_request', 'workflow_dispatch', 'create', 'release'].includes(event)) {
    setImmediate(() => require('./workflows').onEvent(repo, event, payload, actor).catch((e) => console.error('[workflow]', e.message)));
  }
}

module.exports = { deliverWebhook, validateWebhookUrl, emitRepoEvent, notifyWatchers, notifyParticipants, startOutboxWorker, stopOutboxWorker, processOutboxOnce };
