'use strict';
const { spawn } = require('node:child_process');
const zlib = require('node:zlib');
const config = require('./config');
const auth = require('./auth');
const git = require('./git');
const { isolatedGitEnv } = require('./git-env');
const { HttpError } = require('./util');

const HOP_BY_HOP = new Set([
  'connection', 'transfer-encoding', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'trailers', 'upgrade', 'status'
]);
const MAX_CGI_HEADERS = 64 * 1024;

function smartHttpMatch(pathname) {
  if (typeof pathname !== 'string') return null;
  const m = pathname.match(/^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack|HEAD|objects\/.+|info\/(?!lfs(?:\/|$)).+)$/);
  return m ? { owner: m[1], name: m[2], subPath: m[3] } : null;
}

async function handleSmartHttp(repo, req, res, subPath, url) {
  if (!repo) throw new HttpError(404, '仓库不存在');
  const urlObj = url instanceof URL ? url : new URL(url || '/', 'http://localhost');
  const services = urlObj.searchParams.getAll('service');
  const service = services.length ? services[services.length - 1] : '';
  const isWrite = subPath === 'git-receive-pack' || service === 'git-receive-pack';

  try {
    auth.requireRepo(repo, req.user, isWrite ? 'write' : 'read');
  } catch (e) {
    if (e && e.status === 401) res.setHeader('WWW-Authenticate', 'Basic realm="VibeGit Git"');
    throw e;
  }
  if (isWrite && repo.archived) throw new HttpError(423, '仓库已归档');

  if (subPath === 'HEAD' && (req.method === 'GET' || req.method === 'HEAD')) {
    const r = await git.git(repo, ['symbolic-ref', 'HEAD'], { allowError: true });
    let ref = (r.stdout || '').trim();
    if (!ref || !ref.startsWith('ref:')) ref = `ref: refs/heads/${repo.default_branch || 'main'}`;
    const body = Buffer.from(`${ref}\n`, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') res.end(); else res.end(body);
    return { handled: true };
  }

  const contentEncoding = String(req.headers['content-encoding'] || '').toLowerCase();
  const useGunzip = contentEncoding.includes('gzip');
  const hasContentLength = req.headers['content-length'] !== undefined;
  const timeoutMs = Number(process.env.VIBEGIT_GIT_HTTP_TIMEOUT_MS || 10 * 60 * 1000);
  const maxRequestBuffer = process.env.VIBEGIT_GIT_HTTP_MAX_BUFFER || '1024M';

  const cgi = {
    GIT_PROJECT_ROOT: config.REPOS_DIR,
    GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: `/${repo.owner_name}/${repo.name}.git/${subPath}`,
    REQUEST_METHOD: req.method,
    QUERY_STRING: urlObj.search.slice(1),
    CONTENT_TYPE: String(req.headers['content-type'] || ''),
    REMOTE_USER: req.user?.username || '',
    VIBEGIT_PUSH_USER: req.user?.username || '',
    VIBEGIT_INTERNAL_SECRET: req.headers['x-vibegit-internal'] === config.SECRET ? config.SECRET : '',
    EXPECTED_INTERNAL_SECRET: config.SECRET,
    VIBEGIT_SECRET_FILE: config.SECRET_FILE,
    VIBEGIT_DB: config.DB_PATH,
    VIBEGIT_REPO_ID: String(repo.id),
    VIBEGIT_REPO_FULL_NAME: `${repo.owner_name}/${repo.name}`,
    VIBEGIT_INTERNAL_URL: `${(process.env.VIBEGIT_BASE_URL || config.BASE_URL || '').replace(/\/$/, '')}/internal/git-event`,
    GIT_HTTP_MAX_REQUEST_BUFFER: maxRequestBuffer
  };
  if (hasContentLength && !useGunzip) cgi.CONTENT_LENGTH = String(req.headers['content-length']);
  if (contentEncoding && !useGunzip) {
    cgi.HTTP_CONTENT_ENCODING = String(req.headers['content-encoding']);
    cgi.CONTENT_ENCODING = String(req.headers['content-encoding']);
  }
  if (req.headers['git-protocol'] !== undefined) cgi.HTTP_GIT_PROTOCOL = String(req.headers['git-protocol']);

  const env = isolatedGitEnv(cgi, { denyCredentialHelper: true });

  await new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('git', ['http-backend'], { env, cwd: config.REPOS_DIR, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { reject(e); return; }

    let settled = false;
    let responded = false;
    let headerBuf = Buffer.alloc(0);
    let stderrBuf = '';
    const gunzip = useGunzip ? zlib.createGunzip() : null;

    const killChild = () => {
      try { child.kill('SIGKILL'); } catch {}
    };
    const cleanupTimer = setTimeout(() => {
      if (!res.headersSent && !res.writableEnded) {
        try {
          res.writeHead(504, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
          res.end(JSON.stringify({ error: 'Git 请求超时' }));
        } catch {}
      }
      killChild();
    }, timeoutMs);
    if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(cleanupTimer);
      fn(arg);
    };

    child.on('error', (err) => {
      if (!res.writableEnded && !res.destroyed) {
        if (res.headersSent) { try { res.destroy(); } catch {} } else finish(reject, err);
      }
      killChild();
    });

    child.stdin.on('error', () => { try { req.resume(); } catch {} });

    const onAbort = () => { killChild(); if (!res.writableEnded) { try { res.destroy(); } catch {} } };
    req.on('aborted', onAbort);
    res.on('close', () => {
      clearTimeout(cleanupTimer);
      if (!res.writableEnded) killChild();
      else if (child.exitCode === null && child.signalCode === null && !responded) killChild();
    });

    child.stdout.on('data', (chunk) => {
      if (responded) return;
      headerBuf = Buffer.concat([headerBuf, chunk]);
      if (headerBuf.length > MAX_CGI_HEADERS) {
        killChild();
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'Git 后端响应头过大' }));
        }
        return;
      }
      let idx = headerBuf.indexOf('\r\n\r\n');
      let sepLen = 4;
      if (idx < 0) { idx = headerBuf.indexOf('\n\n'); sepLen = 2; }
      if (idx < 0) return;

      responded = true;
      const headerText = headerBuf.slice(0, idx).toString('utf8');
      const rest = headerBuf.slice(idx + sepLen);
      headerBuf = Buffer.alloc(0);

      let status = 200;
      const headers = {};
      for (const line of headerText.split(/\r?\n/)) {
        const ci = line.indexOf(':');
        if (ci < 0) continue;
        const key = line.slice(0, ci).trim();
        const val = line.slice(ci + 1).trim();
        const lower = key.toLowerCase();
        if (lower === 'status') {
          const n = parseInt(val.split(/\s+/)[0], 10);
          if (n >= 100 && n < 600) status = n;
        } else if (!HOP_BY_HOP.has(lower)) {
          headers[key] = val;
        }
      }
      if (status !== 200 || !headers['Cache-Control']) headers['Cache-Control'] = headers['Cache-Control'] || 'no-cache';
      clearTimeout(cleanupTimer);

      try {
        res.writeHead(status, headers);
        if (rest.length) res.write(rest);
      } catch { killChild(); return; }
      child.stdout.pipe(res);
    });

    child.stderr.on('data', (c) => { if (stderrBuf.length < 65536) stderrBuf += c.toString('utf8'); });

    child.on('close', (code) => {
      clearTimeout(cleanupTimer);
      req.removeListener('aborted', onAbort);
      if (!responded) {
        if (code !== 0) console.error(`[smart-http] git http-backend 退出 code=${code}: ${stderrBuf.slice(0, 2000)}`);
        finish(() => {
          if (!res.writableEnded && !res.destroyed) {
            if (res.headersSent) { try { res.destroy(); } catch {} return; }
            try {
              res.writeHead(code === 0 ? 200 : 500, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(code === 0 ? '' : JSON.stringify({ error: 'Git HTTP 后端响应异常' }));
            } catch {}
          }
        });
        return;
      }
      if (code !== 0) console.error(`[smart-http] git http-backend 退出 code=${code}: ${stderrBuf.slice(0, 2000)}`);
      if (!res.writableEnded && !res.destroyed) {
        try { res.end(); } catch {}
      }
      finish(() => {});
    });

    if (gunzip) {
      gunzip.on('error', () => {
        killChild();
        if (!res.headersSent && !res.writableEnded) {
          try { res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' }); res.end(JSON.stringify({ error: 'gzip 请求体无效' })); } catch {}
        }
      });
      req.pipe(gunzip).pipe(child.stdin);
    } else {
      req.pipe(child.stdin);
    }
  });
  return { handled: true };
}

module.exports = { handleSmartHttp, smartHttpMatch };
