'use strict';
const fs = require('node:fs');
const path = require('node:path');
const store = require('./db');
const config = require('./config');
const { HttpError, now, id, sha256 } = require('./util');
const { requireRepo } = require('./auth');

const LFS_MIME = 'application/vnd.git-lfs+json';
const uploadLocks = new Map();

function lfsPath(repoId, oid, createDir = true) {
  const dir = path.join(config.LFS_DIR, repoId, oid.slice(0, 2));
  if (createDir) fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, oid.slice(2));
}

function localObjectSize(repoId, oid) {
  const p = lfsPath(repoId, oid, false);
  if (!fs.existsSync(p)) return null;
  try {
    const st = fs.statSync(p);
    return st.isFile() ? st.size : null;
  } catch { return null; }
}

function isArchived(repo) {
  return !!repo.archived || repo.status === 'archived';
}

function assertNotArchived(repo) {
  if (isArchived(repo)) throw new HttpError(423, '仓库已归档，禁止写入');
}

function withUploadLock(key, fn) {
  const prev = uploadLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  uploadLocks.set(key, next);
  return next.finally(() => { if (uploadLocks.get(key) === next) uploadLocks.delete(key); });
}

function encodeCursor(offset) { return Buffer.from(String(offset), 'utf8').toString('base64url'); }
function decodeCursor(cursor) {
  if (cursor == null || cursor === '') return 0;
  const raw = Buffer.from(String(cursor), 'base64url').toString('utf8');
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : Math.max(0, Number.parseInt(String(cursor), 10) || 0);
}

function normalizeLimit(value, fallback = 100) {
  const n = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(n) || n <= 0) return fallback;
  return Math.min(n, 1000);
}

function validLockPath(p) {
  if (typeof p !== 'string' || !p || p.length >= 1024 || p.includes('\0') || /[\x00-\x1f]/.test(p)) return null;
  if (p.startsWith('/') || p.endsWith('/') || p.includes('\\')) return null;
  const norm = path.posix.normalize(p);
  const segs = norm.split('/');
  if (norm === '.' || norm === '..' || norm.startsWith('../') || segs.includes('..')) return null;
  return norm;
}

function lfsLockJson(l) {
  return {
    id: l.id,
    path: l.path,
    locked_at: l.locked_at,
    owner: { name: store.get('SELECT username FROM users WHERE id=?', l.owner_id)?.username || 'unknown' }
  };
}

function lfsJson(res, status, data) {
  const s = JSON.stringify(data);
  const headers = { 'Content-Type': LFS_MIME, 'Content-Length': Buffer.byteLength(s) };
  if (status === 401 && !res.getHeader('WWW-Authenticate')) headers['WWW-Authenticate'] = 'Basic realm="VibeGit Git"';
  res.writeHead(status, headers);
  res.end(s);
}

async function handleBatch(repo, req, res) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.startsWith('application/vnd.git-lfs+json') && !ct.startsWith('application/json')) {
    throw new HttpError(415, 'Content-Type 必须是 application/vnd.git-lfs+json 或 application/json');
  }
  const b = req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) && !Array.isArray(req.body) ? req.body : {};
  const operation = b.operation;
  if (operation !== 'upload' && operation !== 'download') throw new HttpError(422, 'operation 必须是 upload 或 download');
  requireRepo(repo, req.user, operation === 'upload' ? 'write' : 'read');
  if (operation === 'upload') assertNotArchived(repo);
  if (!Array.isArray(b.objects)) throw new HttpError(422, 'objects 必须是数组');
  if (b.objects.length > 1000) throw new HttpError(422, 'objects 数量不能超过 1000');

  const base = `${config.BASE_URL}/${repo.owner_name}/${repo.name}.git/info/lfs`;
  const objects = [];
  for (const o of b.objects) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) {
      objects.push({ error: { code: 422, message: '对象项必须是非空对象' } });
      continue;
    }
    const oid = o.oid;
    const size = o.size;
    const invalidItem = (message) => {
      const item = { oid: typeof oid === 'string' ? oid : '' };
      if (typeof size === 'number' && Number.isFinite(size)) item.size = size;
      item.error = { code: 422, message };
      objects.push(item);
    };
    if (typeof oid !== 'string' || !/^[0-9a-f]{64}$/.test(oid)) { invalidItem('OID 必须是 64 位小写 hex sha256'); continue; }
    if (!Number.isSafeInteger(size) || size < 0) { invalidItem('size 必须是非负安全整数'); continue; }

    const dbObj = store.get('SELECT size FROM lfs_objects WHERE repo_id=? AND oid=?', repo.id, oid);
    if (dbObj && dbObj.size !== size) { invalidItem('请求 size 与已有 LFS 对象不一致'); continue; }
    const diskSize = localObjectSize(repo.id, oid);
    const validLocal = diskSize !== null && diskSize === size && (!dbObj || dbObj.size === size);

    const item = { oid, size };
    if (operation === 'download') {
      if (validLocal) item.actions = { download: { href: `${base}/objects/${oid}`, expires_in: 3600 } };
      else item.error = { code: 404, message: 'LFS 对象不存在' };
    } else if (validLocal) {
      store.run('INSERT INTO lfs_objects(repo_id,oid,size,path,created_at) VALUES(?,?,?,?,?) ON CONFLICT(repo_id,oid) DO NOTHING', repo.id, oid, size, lfsPath(repo.id, oid), now());
    } else {
      item.actions = {
        upload: { href: `${base}/objects/${oid}`, header: { 'Content-Type': 'application/octet-stream' }, expires_in: 3600 },
        verify: { href: `${base}/objects/${oid}/verify`, header: { 'Content-Type': 'application/vnd.git-lfs+json' }, expires_in: 3600 }
      };
    }
    objects.push(item);
  }
  return lfsJson(res, 200, { transfer: 'basic', objects });
}

function queryLocks(repo, params, limitDefault) {
  const conds = ['repo_id=?'];
  const args = [repo.id];
  const p = params.path;
  const lid = params.id;
  if (typeof p === 'string' && p) { conds.push('path=?'); args.push(p); }
  if (typeof lid === 'string' && lid) { conds.push('id=?'); args.push(lid); }
  const limit = normalizeLimit(params.limit, limitDefault);
  const offset = decodeCursor(params.cursor);
  const rows = store.all(`SELECT * FROM lfs_locks WHERE ${conds.join(' AND ')} ORDER BY locked_at DESC, id DESC LIMIT ? OFFSET ?`, ...args, limit + 1, offset);
  const hasMore = rows.length > limit;
  return { rows: hasMore ? rows.slice(0, limit) : rows, nextCursor: hasMore ? encodeCursor(offset + limit) : null };
}

async function handleLfs(repo, rest, req, res, urlObj) {
  try {
    if (rest === 'objects/batch' && req.method === 'POST') return await handleBatch(repo, req, res);

    if (rest === 'locks' && req.method === 'POST') {
      requireRepo(repo, req.user, 'write');
      assertNotArchived(repo);
      const b = req.body || {};
      const lockPath = validLockPath(b.path);
      if (!lockPath) throw new HttpError(422, '锁路径必须是非空合法相对路径且长度小于 1024');
      const existing = store.get('SELECT * FROM lfs_locks WHERE repo_id=? AND path=?', repo.id, lockPath);
      if (existing) return lfsJson(res, 409, { lock: lfsLockJson(existing), message: '文件已被锁定' });
      try {
        store.run('INSERT INTO lfs_locks(id,repo_id,path,owner_id,locked_at) VALUES(?,?,?,?,?)', id('lfslock_'), repo.id, lockPath, req.user.id, now());
      } catch (e) {
        const again = store.get('SELECT * FROM lfs_locks WHERE repo_id=? AND path=?', repo.id, lockPath);
        if (again) return lfsJson(res, 409, { lock: lfsLockJson(again), message: '文件已被锁定' });
        throw e;
      }
      const l = store.get('SELECT * FROM lfs_locks WHERE repo_id=? AND path=?', repo.id, lockPath);
      return lfsJson(res, 201, { lock: lfsLockJson(l) });
    }

    if (rest === 'locks' && req.method === 'GET') {
      requireRepo(repo, req.user, 'read');
      const q = urlObj && urlObj.searchParams ? Object.fromEntries(urlObj.searchParams.entries()) : {};
      const { rows, nextCursor } = queryLocks(repo, q, 100);
      const out = { locks: rows.map(lfsLockJson) };
      if (nextCursor) out.next_cursor = nextCursor;
      return lfsJson(res, 200, out);
    }

    if (rest === 'locks/verify' && req.method === 'POST') {
      requireRepo(repo, req.user, 'write');
      const b = req.body && typeof req.body === 'object' ? req.body : {};
      const { rows, nextCursor } = queryLocks(repo, b, 100);
      const ours = [], theirs = [];
      for (const l of rows) (l.owner_id === req.user.id ? ours : theirs).push(lfsLockJson(l));
      const out = { ours, theirs };
      if (nextCursor) out.next_cursor = nextCursor;
      return lfsJson(res, 200, out);
    }

    const unlock = rest.match(/^locks\/([^/]+)\/unlock$/);
    if (unlock && req.method === 'POST') {
      requireRepo(repo, req.user, 'write');
      assertNotArchived(repo);
      const lock = store.get('SELECT * FROM lfs_locks WHERE id=? AND repo_id=?', unlock[1], repo.id);
      if (!lock) throw new HttpError(404, '锁不存在');
      if (lock.owner_id !== req.user.id) requireRepo(repo, req.user, 'admin');
      store.run('DELETE FROM lfs_locks WHERE id=?', lock.id);
      return lfsJson(res, 200, { lock: lfsLockJson(lock) });
    }

    const objMatch = rest.match(/^objects\/([0-9a-f]{64})(\/verify)?$/);
    if (objMatch) {
      const oid = objMatch[1];
      const p = lfsPath(repo.id, oid, false);

      if (!objMatch[2] && req.method === 'PUT') {
        requireRepo(repo, req.user, 'write');
        assertNotArchived(repo);
        const buf = Buffer.isBuffer(req.rawBody) ? req.rawBody : (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
        if (sha256(buf) !== oid) throw new HttpError(422, 'LFS 对象 SHA-256 校验失败');
        await withUploadLock(`${repo.id}:${oid}`, async () => {
          const target = lfsPath(repo.id, oid);
          const tmp = path.join(path.dirname(target), `.${oid}.${process.pid}.${id('tmp')}.tmp`);
          try {
            fs.writeFileSync(tmp, buf);
            if (fs.statSync(tmp).size !== buf.length) throw new HttpError(422, 'LFS 写入长度校验失败');
            fs.renameSync(tmp, target);
          } finally {
            try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
          }
          store.run('INSERT INTO lfs_objects(repo_id,oid,size,path,created_at) VALUES(?,?,?,?,?) ON CONFLICT(repo_id,oid) DO UPDATE SET size=excluded.size, path=excluded.path', repo.id, oid, buf.length, target, now());
        });
        return lfsJson(res, 200, {});
      }

      if (objMatch[2] && req.method === 'POST') {
        requireRepo(repo, req.user, 'write');
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (b.oid !== oid) throw new HttpError(422, 'LFS verify OID 不匹配');
        if (!Number.isInteger(b.size) || b.size < 0) throw new HttpError(422, 'LFS verify size 必须是非负整数');
        const diskSize = localObjectSize(repo.id, oid);
        if (diskSize === null || diskSize !== b.size) throw new HttpError(422, 'LFS 对象校验失败：大小不一致或对象不存在');
        return lfsJson(res, 200, { oid, size: b.size });
      }

      if (!objMatch[2] && (req.method === 'GET' || req.method === 'HEAD')) {
        requireRepo(repo, req.user, 'read');
        const diskSize = localObjectSize(repo.id, oid);
        if (diskSize === null) throw new HttpError(404, 'LFS 对象不存在');
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': diskSize });
        if (req.method === 'HEAD') return res.end();
        const stream = fs.createReadStream(p);
        stream.on('error', () => { try { res.destroy(); } catch {} });
        return stream.pipe(res);
      }
    }

    throw new HttpError(404, `未知 LFS 接口: ${rest}`);
  } catch (e) {
    if (res.writableEnded) return;
    const status = e instanceof HttpError || (e && e.status) ? (e.status || 500) : 500;
    const message = String((e && e.message) || '服务器内部错误');
    return lfsJson(res, status, { error: message, message });
  }
}

module.exports = { handleLfs, lfsJson };
