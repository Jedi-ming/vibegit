'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const config = require('./config');
const store = require('./db');
const { Router, sendJson, sendRaw, HttpError } = require('./router');
const { now, sha256, run } = require('./util');
const auth = require('./auth');
const git = require('./git');
const vibe = require('./vibe');
const routesCore = require('./routes-core');
const routesCollab = require('./routes-collab');
const routesVibe = require('./routes-vibe');
const events = require('./events');
const workflows = require('./workflows');
const { handleLfs } = require('./lfs');
const { isolatedGitEnv } = require('./git-env');
const { handleSmartHttp, smartHttpMatch } = require('./smart-http');
const { createBackup } = require('./backup');
const auditLog = require('./audit');

let runtimeBaseUrl = null;
const pushRepoQueues = new Map();
const retryTimers = new Set();
let drainPromise = null;
let pushEventsClosed = false;

function getRuntimeBaseUrl() {
  if (process.env.VIBEGIT_BASE_URL && String(process.env.VIBEGIT_BASE_URL).trim()) return String(process.env.VIBEGIT_BASE_URL).replace(/\/$/, '');
  if (runtimeBaseUrl) return runtimeBaseUrl;
  return config.BASE_URL;
}

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { throw new HttpError(400, '无效的 URL 编码'); }
}
function getRepo(owner, name) {
  return store.get('SELECT * FROM repos WHERE lower(owner_name)=lower(?) AND lower(name)=lower(?)', owner, name);
}

function secretEquals(a, b) {
  const ba = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || String(addr || '').startsWith('127.');
}

async function readBody(req, limit) {
  if (req.rawBody) { req.body = req.parsedBody ?? {}; return req.parsedBody; }
  const res = req.res;
  const fail413 = () => {
    try { req.removeAllListeners('data'); req.resume(); } catch {}
    if (res && !res.headersSent && !res.writableEnded) { try { res.setHeader('Connection', 'close'); } catch {} }
    const err = new HttpError(413, '请求体过大');
    err.closeConnection = true;
    throw err;
  };
  const lenHeader = req.headers['content-length'];
  if (lenHeader !== undefined) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > limit) fail413();
  }
  const type = String(req.headers['content-type'] || '').toLowerCase();
  const raw = await new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const cleanup = () => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
    };
    const onData = (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        cleanup();
        try { req.resume(); } catch {}
        const err = new HttpError(413, '请求体过大');
        err.closeConnection = true;
        reject(err);
        return;
      }
      chunks.push(Buffer.from(chunk));
    };
    const onEnd = () => { if (done) return; done = true; cleanup(); resolve(Buffer.concat(chunks)); };
    const onError = (e) => { if (done) return; done = true; cleanup(); reject(e); };
    const onAborted = () => { if (done) return; done = true; cleanup(); reject(new HttpError(400, '客户端中断请求')); };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
  req.rawBody = raw;
  if (raw.length && type.includes('json')) {
    try { req.parsedBody = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'JSON 格式无效'); }
  } else if (raw.length && type.split(';')[0].trim() === 'application/x-www-form-urlencoded') {
    req.parsedBody = Object.fromEntries(new URLSearchParams(raw.toString('utf8')).entries());
  } else {
    req.parsedBody = {};
  }
  req.body = req.parsedBody;
  return req.parsedBody;
}

let cachedGitVersion = null;
async function gitVersion() {
  if (cachedGitVersion !== null) return cachedGitVersion;
  try {
    const r = await run('git', ['--version'], { timeout: 5000 });
    cachedGitVersion = r.code === 0 ? r.stdout.trim() : '';
  } catch { cachedGitVersion = ''; }
  return cachedGitVersion;
}

async function healthCheck() {
  const checks = { db: false, data_dir: false, git: false };
  try { const r = store.get('SELECT 1 AS one'); checks.db = Number(r?.one) === 1; } catch { checks.db = false; }
  try { fs.accessSync(config.DATA_DIR, fs.constants.W_OK); checks.data_dir = true; } catch { checks.data_dir = false; }
  const gv = await gitVersion();
  checks.git = !!gv && gv.startsWith('git version');
  return { ok: checks.db && checks.data_dir && checks.git, checks, git_version: gv };
}

function normalizePushInput(input) {
  return String(input || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim().split(/\s+/).filter(Boolean).join(' '))
    .filter(Boolean)
    .join('\n');
}

function parsePushChanges(normalizedInput) {
  const changes = [];
  for (const line of normalizedInput.split('\n')) {
    if (!line) continue;
    const parts = line.split(' ');
    const oldSha = parts[0]; const newSha = parts[1]; const ref = parts[2];
    if (!ref || !oldSha || !newSha) continue;
    const branch = ref.startsWith('refs/heads/') ? ref.slice(11) : ref.startsWith('refs/tags/') ? ref.slice(10) : ref;
    changes.push({ ref, old: oldSha, new: newSha, branch });
  }
  return changes;
}

async function processPush(repo, changes, actor) {
  const { emitRepoEvent } = events;
  for (const raw of changes) {
    const c = { ...raw };
    const oldSha = c.old || git.ZERO;
    const newSha = c.new || git.ZERO;
    const ref = String(c.ref || '');
    const tagName = ref.startsWith('refs/tags/') ? ref.slice(10) : (c.branch || '');
    if (ref.startsWith('refs/tags/')) {
      if (newSha === git.ZERO) {
        emitRepoEvent(repo, 'delete', { ref: tagName, ref_name: tagName, ref_type: 'tag', before: oldSha, sha: git.ZERO }, { actor });
      } else if (oldSha === git.ZERO) {
        emitRepoEvent(repo, 'create', { ref: tagName, ref_name: tagName, ref_type: 'tag', sha: newSha }, { actor });
      } else {
        emitRepoEvent(repo, 'create', { ref: tagName, ref_name: tagName, ref_type: 'tag', action: 'update', before: oldSha, after: newSha, sha: newSha }, { actor });
      }
      continue;
    }
    if (!ref.startsWith('refs/heads/')) continue;
    const branch = c.branch || ref.slice(11);
    const deleted = newSha === git.ZERO;
    let commits = [];
    if (!deleted) {
      if (branch === repo.default_branch) await git.updateDefaultBranch(repo).catch(() => {});
      try {
        commits = (await git.listCommits(repo, { ref: oldSha !== git.ZERO ? `${oldSha}..${newSha}` : newSha, limit: 30 })).commits || [];
      } catch { commits = []; }
    }
    emitRepoEvent(repo, 'push', {
      ref, branch, before: oldSha, after: newSha, sha: deleted ? git.ZERO : newSha,
      created: !deleted && oldSha === git.ZERO, deleted,
      commits: commits.map((x) => ({ id: x.sha, message: x.message, author: x.author }))
    }, { actor });
  }
  if (typeof routesCollab.refreshOpenPulls === 'function') await routesCollab.refreshOpenPulls(repo, changes);
  if (typeof vibe.handlePushVibe === 'function') await vibe.handlePushVibe(repo, changes, actor);
}

function enqueueRepoPush(repoId, fn) {
  const prev = pushRepoQueues.get(repoId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  pushRepoQueues.set(repoId, next.catch(() => {}));
  return next;
}

function schedulePushRetry(delayMs = 5000) {
  const t = setTimeout(() => { retryTimers.delete(t); if (!pushEventsClosed) drainPushEvents().catch((e) => console.error('[push-events] drain', e)); }, delayMs);
  if (typeof t.unref === 'function') t.unref();
  retryTimers.add(t);
}

async function doDrainPushEvents() {
  for (let batch = 0; batch < 5; batch++) {
    if (pushEventsClosed) break;
    const rows = store.all("SELECT * FROM push_events WHERE status='pending' ORDER BY created_at ASC, id ASC LIMIT 100");
    if (!rows.length) break;
    let progressed = false;
    for (const row of rows) {
      if (pushEventsClosed) break;
      const claim = store.run("UPDATE push_events SET status='processing' WHERE id=? AND status='pending'", row.id);
      if (Number(claim.changes) !== 1) continue;
      progressed = true;
      const repo = store.get('SELECT * FROM repos WHERE id=?', row.repo_id);
      let changes = [];
      try { changes = JSON.parse(row.changes_json || '[]'); } catch { changes = []; }
      try {
        if (!repo) throw new Error('仓库不存在');
        const actor = row.actor_name ? store.get('SELECT * FROM users WHERE username=?', row.actor_name) : null;
        await enqueueRepoPush(row.repo_id, () => processPush(repo, changes, actor));
        store.run("UPDATE push_events SET status='processed', processed_at=?, last_error='' WHERE id=?", now(), row.id);
      } catch (e) {
        const msg = String(e && e.message ? e.message : e).slice(0, 1000);
        const attempts = Number(row.attempts || 0) + 1;
        store.run('UPDATE push_events SET status=?, attempts=?, last_error=? WHERE id=?', attempts < 3 ? 'pending' : 'failed', attempts, msg, row.id);
        if (attempts < 3) schedulePushRetry(3000 * attempts);
      }
    }
    if (!progressed) break;
  }
}

function drainPushEvents() {
  if (pushEventsClosed) return Promise.resolve();
  if (drainPromise) return drainPromise;
  drainPromise = doDrainPushEvents().finally(() => { drainPromise = null; });
  return drainPromise;
}

function attachmentDisposition(filename) {
  const clean = String(filename || 'download').replace(/[\r\n"]/g, '_');
  const ascii = clean.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '') || 'download';
  const encoded = encodeURIComponent(clean).replace(/['()!*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function sendFileAttachment(req, res, filePath, filename, contentType = 'application/octet-stream') {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) throw new HttpError(404, '资产文件不存在');
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Content-Disposition': attachmentDisposition(filename),
    'Cache-Control': 'private, no-store'
  });
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => { if (!res.writableEnded) res.destroy(); });
  stream.pipe(res);
}

async function handleAssetDownload(req, res, assetId) {
  const a = store.get('SELECT a.*, rel.repo_id AS repo_id FROM release_assets a JOIN releases rel ON rel.id=a.release_id WHERE a.id=?', assetId);
  if (!a) throw new HttpError(404, '资产不存在');
  const repo = store.get('SELECT * FROM repos WHERE id=?', a.repo_id);
  auth.requireRepo(repo, req.user, 'read');
  if (!a.path || !fs.existsSync(a.path)) throw new HttpError(404, '资产文件不存在');
  store.run('UPDATE release_assets SET downloads=downloads+1 WHERE id=?', assetId);
  sendFileAttachment(req, res, a.path, a.name || 'asset', 'application/octet-stream');
}

async function handleWorkflowArtifactDownload(artifactId, req, res) {
  const row = store.get('SELECT a.*, wr.repo_id AS repo_id FROM workflow_artifacts a JOIN workflow_runs wr ON wr.id=a.run_id WHERE a.id=?', artifactId);
  if (!row) throw new HttpError(404, '构建产物不存在');
  const repo = store.get('SELECT * FROM repos WHERE id=?', row.repo_id);
  auth.requireRepo(repo, req.user, 'read');
  if (!row.path || !fs.existsSync(row.path)) throw new HttpError(404, '构建产物文件不存在');
  const stat = fs.statSync(row.path);
  if (stat.isFile()) {
    sendFileAttachment(req, res, row.path, row.name || 'artifact', 'application/octet-stream');
    return { handled: true };
  }
  if (stat.isDirectory()) {
    const baseName = (row.name || 'artifact').replace(/[^A-Za-z0-9._-]/g, '_') || 'artifact';
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Disposition': attachmentDisposition(`${baseName}.tar.gz`), 'Cache-Control': 'private, no-store' });
    if (req.method === 'HEAD') { res.end(); return { handled: true }; }
    const tar = spawn('tar', ['-czf', '-', '-C', row.path, '.'], { env: isolatedGitEnv({}), stdio: ['ignore', 'pipe', 'pipe'] });
    tar.stdout.pipe(res);
    tar.on('error', () => { if (!res.writableEnded) res.destroy(); });
    tar.stderr.on('data', () => {});
    tar.on('close', (code) => { if (code !== 0 && !res.writableEnded) res.destroy(); });
    res.on('close', () => { if (res.destroyed && !res.writableEnded) { try { tar.kill('SIGKILL'); } catch {} } });
    return { handled: true };
  }
  throw new HttpError(404, '不支持的构建产物类型');
}

async function handleInternalGitEvent(req, res) {
  const ra = req.socket?.remoteAddress || '';
  const allowRemote = process.env.VIBEGIT_ALLOW_REMOTE_INTERNAL === '1' || process.env.VIBEGIT_INTERNAL_ALLOW_REMOTE === '1';
  if (!allowRemote && !isLoopback(ra)) throw new HttpError(403, '禁止非本机访问内部接口');
  if (!secretEquals(req.headers['x-vibegit-internal'], config.SECRET)) throw new HttpError(403, '禁止访问');
  await readBody(req, 5 * 1024 * 1024);
  const body = req.parsedBody || {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '请求体必须是 JSON 对象');
  if (!body.repoId) throw new HttpError(400, 'repoId 必填');
  const repo = store.get('SELECT * FROM repos WHERE id=?', String(body.repoId));
  if (!repo) return sendJson(res, 202, { accepted: false, duplicate: false });
  const normalized = normalizePushInput(body.input);
  if (!normalized) return sendJson(res, 202, { accepted: false, duplicate: false });
  const changes = parsePushChanges(normalized);
  if (!changes.length) return sendJson(res, 202, { accepted: false, duplicate: false });
  const eventKey = sha256(`${repo.id}\n${normalized}`);
  const r = store.run(
    "INSERT OR IGNORE INTO push_events(id,event_key,repo_id,actor_name,changes_json,status,attempts,created_at,last_error) VALUES(?,?,?,?,?,'pending',0,?,?)",
    crypto.randomUUID(), eventKey, repo.id, String(body.actor || ''), JSON.stringify(changes), now(), ''
  );
  const duplicate = Number(r.changes) === 0;
  sendJson(res, 202, { accepted: true, duplicate });
  if (!duplicate) setImmediate(() => { if (!pushEventsClosed) drainPushEvents().catch((e) => console.error('[push-events] drain', e)); });
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.wasm': 'application/wasm', '.map': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8'
};

function serveStatic(req, pathname, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(404, '资源不存在');
  if (pathname === '/api' || pathname.startsWith('/api/') || /^\/api%2f/i.test(pathname)) throw new HttpError(404, '接口不存在');
  if (/\/\.git(\/|$)/.test(pathname) || /\/[^/]+\.git(\/|$)/.test(pathname)) throw new HttpError(404, '资源不存在');
  const publicDir = path.join(config.ROOT, 'public');
  let rel = pathname === '/' ? '/index.html' : pathname;
  let file = path.resolve(publicDir, `.${rel}`);
  if (file !== publicDir && !file.startsWith(publicDir + path.sep)) throw new HttpError(403, '禁止访问');
  const exists = fs.existsSync(file) && fs.statSync(file).isFile();
  if (!exists) {
    const ext = path.extname(pathname.split('?')[0]);
    if (ext) throw new HttpError(404, '资源不存在');
    file = path.join(publicDir, 'index.html');
  }
  const stat = fs.statSync(file);
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  if (req.headers['if-none-match'] === etag) { res.writeHead(304); return res.end(); }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'ETag': etag,
    'Cache-Control': file.endsWith('index.html') ? 'no-cache' : 'no-cache'
  });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(file);
  stream.on('error', () => { if (!res.writableEnded) res.destroy(); });
  stream.pipe(res);
}

function ensureInitialAdmin() {
  const envPass = process.env.VIBEGIT_ADMIN_PASSWORD;
  if (envPass !== undefined && envPass !== null && envPass !== '' && String(envPass).length < 12) {
    throw new Error('VIBEGIT_ADMIN_PASSWORD 长度至少 12 位');
  }
  const res = typeof store.ensureDefaultAdmin === 'function' ? store.ensureDefaultAdmin() : null;
  if (!res) return null;
  if (envPass) {
    console.log('[VibeGit] 已使用环境变量设置初始管理员密码');
    return { username: res.username || 'admin' };
  }
  const randomPass = crypto.randomBytes(12).toString('base64url');
  const username = res.username || 'admin';
  store.run('UPDATE users SET password_hash=? WHERE username=?', auth.hashPassword(randomPass), username);
  try {
    const file = path.join(config.DATA_DIR, 'initial-admin-password.txt');
    fs.writeFileSync(file, `${randomPass}\n`, { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch (e) { console.error('[VibeGit] 写入初始管理员密码文件失败:', e.message); }
  console.log(`[VibeGit] 初始管理员 ${username} 的随机密码: ${randomPass}（已写入 DATA_DIR/initial-admin-password.txt）`);
  return { username, password: randomPass };
}

function reqIp(req) { return String(req?.socket?.remoteAddress || ''); }

function createApp() {
  pushEventsClosed = false;
  const initialPassword = ensureInitialAdmin();
  const router = new Router();
  routesCore.register(router);
  if (typeof routesCollab.register === 'function') routesCollab.register(router);
  if (typeof routesVibe.register === 'function') routesVibe.register(router);
  let activeHttpWrites = 0;
  let maintenanceMode = false;
  router.add('GET', '/api/v1/admin/audit-logs', (ctx) => {
    const u = require('./auth').requireUser(ctx.req, 'admin'); if (!u.is_admin) throw new HttpError(403, '需要管理员权限');
    return auditLog.listAudit(ctx.query.repo_id || null, Math.min(Number(ctx.query.limit) || 200, 500));
  });
  router.add('POST', '/api/v1/admin/backup', async (ctx) => {
    const u = require('./auth').requireUser(ctx.req, 'admin'); if (!u.is_admin) throw new HttpError(403, '需要管理员权限');
    if (maintenanceMode) throw new HttpError(409, '备份正在进行中');
    maintenanceMode = true;
    try {
      const deadline = Date.now() + 5000;
      while (activeHttpWrites > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      fs.mkdirSync(config.BACKUP_DIR, { recursive: true, mode: 0o700 });
      const dest = path.join(config.BACKUP_DIR, `backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 6)}`);
      const info = await createBackup(dest);
      auditLog.recordAudit({ userId: u.id, action: 'admin.backup', details: { path: info.path }, ip: reqIp(ctx.req) });
      return { status: 201, body: info };
    } finally { maintenanceMode = false; }
  });

  if (!router.routes.some((r) => String(r.pattern).includes('workflow-artifacts'))) {
    router.add('GET', '/api/v1/workflow-artifacts/:artifactId', (ctx) => handleWorkflowArtifactDownload(ctx.params.artifactId, ctx.req, ctx.res));
  }

  function handleRouteResult(ctx, result) {
    const { res, req } = ctx;
    if (result?.handled || res.writableEnded || res.destroyed) return;
    if (result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'status') && Object.prototype.hasOwnProperty.call(result, 'body')) {
      return sendJson(res, result.status, result.body);
    }
    if (typeof result === 'string') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(req.method === 'HEAD' ? undefined : result);
    }
    return sendJson(res, 200, result === undefined ? null : result);
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      try {
        if (res.writableEnded || res.destroyed) return;
        if (res.headersSent) { res.destroy(); return; }
        console.error('[server] 未捕获请求异常:', err && err.stack ? err.stack : err);
        sendJson(res, 500, { error: '服务器内部错误', message: '服务器内部错误' });
      } catch {}
    });
  });

  async function handleRequest(req, res) {
    res.req = req;
    let pathname = '';
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'SAMEORIGIN');
      res.setHeader('Referrer-Policy', 'same-origin');
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'");

      const allowedOrigins = String(process.env.VIBEGIT_ALLOWED_ORIGINS || process.env.VIBEGIT_CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
      const origin = req.headers.origin;
      if (origin) {
        res.setHeader('Vary', 'Origin');
        if (allowedOrigins.includes(origin)) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Requested-With, X-VibeGit-Internal, X-VibeGit-Actor');
          res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS');
        }
      }
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

      let url;
      try { url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`); }
      catch { throw new HttpError(400, '无效的请求 URL 或 Host'); }
      pathname = url.pathname;

      req.user = auth.resolveUser(req);

      if (pathname === '/healthz') {
        res.setHeader('Cache-Control', 'no-store');
        const h = await healthCheck();
        return sendJson(res, h.ok ? 200 : 503, { ok: h.ok, name: 'vibegit', version: '0.1.0', time: now(), checks: h.checks, git_version: h.git_version });
      }
      if (pathname === '/internal/git-event' && req.method === 'POST') return await handleInternalGitEvent(req, res);

      const assetMatch = pathname.match(/^\/api\/v1\/assets\/([^/]+)$/);
      if (assetMatch && (req.method === 'GET' || req.method === 'HEAD')) {
        res.setHeader('Cache-Control', 'no-store');
        return await handleAssetDownload(req, res, safeDecode(assetMatch[1]));
      }


      const lfsMatch = pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?\/info\/lfs\/(.+)$/);
      if (lfsMatch) {
        const owner = safeDecode(lfsMatch[1]); const name = safeDecode(lfsMatch[2]);
        const repo = getRepo(owner, name);
        if (!repo) throw new HttpError(404, '仓库不存在');
        await readBody(req, 1024 * 1024 * 1024);
        req.parsedBody = req.parsedBody || {}; req.body = req.parsedBody;
        return await handleLfs(repo, safeDecode(lfsMatch[3]), req, res, url);
      }

      const sm = smartHttpMatch(pathname);
      if (sm) {
        const repo = getRepo(safeDecode(sm.owner), safeDecode(sm.name));
        return await handleSmartHttp(repo, req, res, sm.subPath, url);
      }
      if (/\/[^/]+\.git(\/|$)/.test(pathname) || /\/(git-upload-pack|git-receive-pack|info\/refs)(\/|$|\?)/.test(pathname)) {
        throw new HttpError(404, 'Git 路径不存在');
      }

      const rawMatch = pathname.match(/^\/([^/]+)\/([^/]+)\/raw$/);
      if (rawMatch) {
        const repo = getRepo(safeDecode(rawMatch[1]), safeDecode(rawMatch[2]));
        if (!repo) throw new HttpError(404, '仓库不存在');
        auth.requireRepo(repo, req.user, 'read');
        const b = await git.getBlob(repo, url.searchParams.get('ref') || repo.default_branch, url.searchParams.get('path') || '');
        const buf = b.encoding === 'base64' ? Buffer.from(b.content, 'base64') : Buffer.from(b.content || '', 'utf8');
        return sendRaw(res, 200, buf, b.binary ? 'application/octet-stream' : 'text/plain; charset=utf-8');
      }
      const prPatch = pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)\.(diff|patch)$/);
      if (prPatch) {
        const repo = getRepo(safeDecode(prPatch[1]), safeDecode(prPatch[2]));
        if (!repo) throw new HttpError(404, '仓库不存在');
        auth.requireRepo(repo, req.user, 'read');
        const pr = store.get('SELECT * FROM pulls WHERE repo_id=? AND number=?', repo.id, Number(prPatch[3]));
        if (!pr) throw new HttpError(404, 'PR 不存在');
        const out = (await git.git(repo, prPatch[4] === 'patch' ? ['format-patch', '--stdout', `${pr.base_branch}..${pr.head_sha}`] : ['diff', `${pr.base_branch}...${pr.head_sha}`], { maxBuffer: 64 * 1024 * 1024 })).stdout;
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': Buffer.byteLength(out) });
        return res.end(req.method === 'HEAD' ? undefined : out);
      }

      if (pathname === '/api' || pathname.startsWith('/api/') || /^\/api%2f/i.test(pathname)) {
        if (pathname === '/api' || /^\/api%2f/i.test(pathname)) throw new HttpError(404, '接口不存在');
        await readBody(req, 50 * 1024 * 1024);
        const found = router.match(req.method, pathname);
        if (!found) throw new HttpError(404, `接口不存在: ${req.method} ${pathname}`);
        const ctx = {
          req, res, params: found.params,
          query: Object.fromEntries(url.searchParams.entries()),
          body: req.parsedBody ?? {}, rawBody: req.rawBody, headers: req.headers
        };
        const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
        if (maintenanceMode && isMutating && pathname !== '/api/v1/admin/backup') throw new HttpError(503, '系统正在执行一致性备份，请稍后重试');
        const countWrite = isMutating && pathname !== '/api/v1/admin/backup';
        if (countWrite) activeHttpWrites++;
        try {
          const result = await found.handler(ctx);
          const statusCode = (result && result.status) || 200;
          if (isMutating && statusCode < 400) auditLog.recordAudit({ userId: req.user?.id || null, repoId: store.get('SELECT id FROM repos WHERE lower(owner_name)=lower(?) AND lower(name)=lower(?)', found.params.owner || '', found.params.repo || '')?.id || null, action: `${req.method} ${pathname}`, details: {}, ip: reqIp(req) });
          return handleRouteResult(ctx, result);
        } finally { if (countWrite) activeHttpWrites--; }
      }

      return serveStatic(req, pathname, res);
    } catch (e) {
      try {
        if (res.writableEnded || res.destroyed) return;
        if (res.headersSent) { res.destroy(); return; }
        let status = Number(e?.status) || 500;
        const rawCode = e?.code !== undefined ? String(e.code) : '';
        if (e?.errcode === 1555 || e?.errcode === 2067 || e?.code === 'SQLITE_CONSTRAINT_UNIQUE' || e?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || rawCode === 'SQLITE_CONSTRAINT_UNIQUE') {
          status = 409;
          e = Object.assign(new HttpError(409, '记录已存在（唯一约束冲突）'), {});
        } else if (e?.errcode === 787 || e?.errcode === 1299 || e?.errcode === 275 || ['SQLITE_CONSTRAINT_FOREIGNKEY', 'SQLITE_CONSTRAINT_NOTNULL', 'SQLITE_CONSTRAINT_CHECK'].includes(rawCode)) {
          status = 422;
          e = new HttpError(422, '数据校验失败：违反数据约束');
        }
        if (status >= 500) console.error(`[500] ${req.method} ${pathname}`, e?.stack || e);
        if (e?.closeConnection || status === 413) { try { res.setHeader('Connection', 'close'); res.shouldKeepAlive = false; } catch {} }
        if (status === 401 && !res.getHeader('WWW-Authenticate')) res.setHeader('WWW-Authenticate', 'Basic realm="VibeGit Git"');
        if (status !== 401 && res.getHeader('WWW-Authenticate')) { try { res.removeHeader('WWW-Authenticate'); } catch {} }
        if (!res.getHeader('Cache-Control') && (pathname.startsWith('/api') || pathname === '/healthz')) res.setHeader('Cache-Control', 'no-store');

        if (pathname.includes('/info/lfs/')) {
          const payload = { message: status >= 500 ? '服务器内部错误' : (e.message || '请求失败') };
          if (status < 500 && e.details?.lock) payload.lock = e.details.lock;
          return sendJson(res, status, payload, { 'Content-Type': 'application/vnd.git-lfs+json' });
        }
        const body = status >= 500
          ? { error: '服务器内部错误', message: '服务器内部错误' }
          : { error: e?.message || '请求失败', message: e?.message || '请求失败', ...(e?.details !== undefined ? { details: e.details } : {}) };
        return sendJson(res, status, body);
      } catch (inner) {
        try { if (!res.writableEnded) res.destroy(); } catch {}
      }
    }
  }

  let lastHookBase = null;
  server.on('listening', () => {
    const addr = server.address();
    if (!addr || typeof addr !== 'object') return;
    if (!(process.env.VIBEGIT_BASE_URL && String(process.env.VIBEGIT_BASE_URL).trim())) {
      runtimeBaseUrl = `http://${config.HOST}:${addr.port}`;
      config.BASE_URL = getRuntimeBaseUrl();
    }
    const base = getRuntimeBaseUrl();
    if (base !== lastHookBase) { lastHookBase = base; refreshHookUrls(base); }
  });

  server.on('clientError', (err, socket) => {
    try {
      if (!socket.writable || socket.destroyed) { socket.destroy(); return; }
      const body = JSON.stringify({ error: 'Bad Request', message: 'Bad Request' });
      socket.end(`HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, () => socket.destroy());
    } catch { try { socket.destroy(); } catch {} }
  });

  let closePromise = null;
  function close() {
    if (closePromise) return closePromise;
    pushEventsClosed = true;
    for (const t of retryTimers) clearTimeout(t);
    retryTimers.clear();
    closePromise = (async () => {
      await new Promise((resolve) => {
        if (!server.listening) return resolve();
        const t = setTimeout(() => { try { server.closeAllConnections?.(); } catch {} resolve(); }, 3000);
        if (typeof t.unref === 'function') t.unref();
        server.close(() => { clearTimeout(t); resolve(); });
        try { server.closeIdleConnections?.(); } catch {}
      });
      try { if (typeof events.stopOutboxWorker === 'function') await events.stopOutboxWorker(); } catch (e) { console.error('[close] stopOutboxWorker:', e.message); }
      try { if (typeof workflows.shutdownRunner === 'function') await workflows.shutdownRunner(); } catch (e) { console.error('[close] shutdownRunner:', e.message); }
      try { store.close(); } catch {}
    })();
    return closePromise;
  }

  try { store.run("UPDATE push_events SET status='pending' WHERE status='processing'"); } catch {}
  const ready = Promise.all([
    Promise.resolve().then(() => { if (typeof workflows.recoverRuns === 'function') return workflows.recoverRuns(); }).catch((e) => console.error('[startup] recoverRuns:', e.message)),
    Promise.resolve().then(() => { if (typeof vibe.recoverQueues === 'function') return vibe.recoverQueues(); }).catch((e) => console.error('[startup] recoverQueues:', e.message)),
    Promise.resolve().then(() => { if (typeof events.startOutboxWorker === 'function') return events.startOutboxWorker(); }).catch((e) => console.error('[startup] startOutboxWorker:', e.message)),
    drainPushEvents().catch((e) => console.error('[startup] drainPushEvents:', e.message))
  ]).then(() => undefined);

  return { server, router, initialPassword, ready, close };
}

function refreshHookUrls(baseUrl) {
  try {
    const repos = store.all('SELECT * FROM repos');
    for (const repo of repos) {
      try { if (typeof git.installHooks === 'function') git.installHooks(repo); } catch {}
    }
  } catch {}
}

function start() {
  const app = createApp();
  const { server } = app;
  const port = Number(process.env.VIBEGIT_PORT ?? process.env.PORT ?? config.PORT);
  server.listen(port, config.HOST, () => {
    const addr = server.address();
    if (addr && typeof addr === 'object') console.log(`VibeGit 已启动: ${getRuntimeBaseUrl()}（端口 ${addr.port}）`);
  });
  server.app = app;
  return server;
}

if (require.main === module) {
  const server = start();
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const timer = setTimeout(() => process.exit(0), 5000);
    if (typeof timer.unref === 'function') timer.unref();
    Promise.resolve(server.app?.close ? server.app.close() : null)
      .catch((e) => console.error('[shutdown]', e))
      .finally(() => { clearTimeout(timer); process.exit(0); });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

module.exports = { createApp, start, getRuntimeBaseUrl, readBody, drainPushEvents };
