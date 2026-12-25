'use strict';
const crypto = require('node:crypto');
const store = require('./db');
const config = require('./config');
const { HttpError, now, id, sha256 } = require('./util');

const SCOPES = Object.freeze(['repo:read', 'repo:write', 'user:read', 'user:write', 'workflow:write', 'admin']);
const FULL_SCOPES = Object.freeze([...SCOPES]);
const SCOPE_ALIASES = { repo: ['repo:read', 'repo:write'], user: ['user:read', 'user:write'], workflow: ['workflow:write'] };

function normalizeScopes(scopes) {
  const input = Array.isArray(scopes) ? scopes : (typeof scopes === 'string' ? scopes.split(',') : []);
  const expanded = new Set();
  for (const item of input) {
    const value = String(item || '').trim().toLowerCase();
    if (!value) continue;
    const mapped = SCOPE_ALIASES[value] || [value];
    for (const s of mapped) if (SCOPES.includes(s)) expanded.add(s);
  }
  return SCOPES.filter((s) => expanded.has(s));
}

function validateScopes(scopes) {
  if (!Array.isArray(scopes)) throw new HttpError(400, 'scopes 必须是数组');
  for (const item of scopes) {
    if (typeof item !== 'string') throw new HttpError(400, 'scope 必须是字符串');
    const value = item.trim().toLowerCase();
    if (!SCOPES.includes(value) && !SCOPE_ALIASES[value]) throw new HttpError(400, `无效的 scope: ${item}`);
  }
  return normalizeScopes(scopes);
}

function hasScope(user, scope) {
  if (!user) return false;
  const target = String(scope || '').trim().toLowerCase();
  if ((user.scopes === undefined || user.scopes === null) && user.tokenKind !== 'pat' && user.authType !== 'token') return true;
  const scopes = normalizeScopes(user.scopes);
  if (scopes.includes('admin')) return true;
  if (scopes.includes(target)) return true;
  if (target === 'repo:read' && scopes.includes('repo:write')) return true;
  if (target === 'user:read' && scopes.includes('user:write')) return true;
  return false;
}

function requireScope(user, scope) {
  if (!user) throw new HttpError(401, '请先登录或提供访问令牌');
  if (!hasScope(user, scope)) throw new HttpError(403, `缺少所需权限 scope: ${scope}`);
  return true;
}

function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 6) throw new HttpError(400, '密码长度至少为 6 位');
  const salt = crypto.randomBytes(16).toString('hex');
  return `scrypt$${salt}$${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}
function verifyPassword(password, stored) {
  try {
    if (typeof stored !== 'string') return false;
    const [scheme, salt, hash] = stored.split('$');
    if (scheme !== 'scrypt' || !salt || !/^[0-9a-f]{128}$/i.test(hash || '')) return false;
    const actual = crypto.scryptSync(String(password || ''), salt, 64);
    const expected = Buffer.from(hash, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch { return false; }
}
function publicUser(u, viewer) {
  if (!u) return null;
  const out = { id: u.id, username: u.username, display_name: u.display_name, avatar_color: u.avatar_color, created_at: u.created_at || u.user_created };
  if (viewer && (viewer.is_admin || viewer.id === u.id)) { out.email = u.email; out.is_admin = !!u.is_admin; }
  return out;
}
function defaultExpiry() {
  const days = Number(config.TOKEN_TTL_DAYS);
  if (!Number.isFinite(days) || days <= 0) throw new HttpError(400, '令牌有效期配置无效');
  try { return new Date(Date.now() + days * 86400000).toISOString(); } catch { throw new HttpError(400, '令牌有效期配置无效'); }
}
function issueToken(userId, name = 'cli', scopes = ['repo', 'user', 'workflow'], expiresAt = undefined, kind = 'pat') {
  const normalized = validateScopes(scopes);
  let expires;
  try { expires = expiresAt === undefined || expiresAt === null ? defaultExpiry() : (expiresAt instanceof Date ? expiresAt.toISOString() : String(expiresAt)); }
  catch { throw new HttpError(400, '令牌过期时间无效'); }
  if (expires !== null && (typeof expires !== 'string' || Number.isNaN(Date.parse(expires)))) throw new HttpError(400, '令牌过期时间无效');
  const raw = `vgp_${crypto.randomBytes(32).toString('hex')}`;
  const tokenId = id('tok_');
  const tokenKind = kind === 'session' ? 'session' : 'pat';
  store.run('INSERT INTO tokens(id,user_id,name,token_hash,scopes,expires_at,created_at,kind) VALUES(?,?,?,?,?,?,?,?)', tokenId, userId, String(name || 'cli').slice(0, 100), sha256(raw), JSON.stringify(normalized), expires, now(), tokenKind);
  return { id: tokenId, token: raw, scopes: normalized, kind: tokenKind, expires_at: expires };
}

function userFromTokenRow(row) {
  const scopes = normalizeScopes(JSON.parse(row.scopes || '[]'));
  const tokenKind = row.kind || 'pat';
  return { id: row.user_id, username: row.username, display_name: row.display_name, email: row.email, avatar_color: row.avatar_color, is_admin: !!row.is_admin, created_at: row.user_created, tokenId: row.id, scopes, authType: tokenKind === 'session' ? 'session' : 'token', tokenKind };
}
function findToken(token) {
  if (!token) return null;
  const row = store.get('SELECT t.*, u.username, u.display_name, u.email, u.avatar_color, u.is_admin, u.created_at AS user_created FROM tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=?', sha256(token));
  if (!row || (row.expires_at && (Number.isNaN(Date.parse(row.expires_at)) || Date.parse(row.expires_at) <= Date.now()))) return null;
  store.run('UPDATE tokens SET last_used_at=? WHERE id=?', now(), row.id);
  return row;
}
function resolveUser(req) {
  const header = String(req.headers.authorization || '');
  let token = null;
  let basicUser = null;
  let basicPass = null;
  if (header.startsWith('Bearer ')) token = header.slice(7).trim();
  else if (header.startsWith('token ')) token = header.slice(6).trim();
  else if (header.startsWith('Basic ')) {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep <= 0) return null;
    basicUser = decoded.slice(0, sep); basicPass = decoded.slice(sep + 1);
  }
  if (token) {
    const row = findToken(token);
    if (!row) return null;
    return userFromTokenRow(row);
  }
  if (basicUser !== null) {
    if (basicPass.startsWith('vgp_')) {
      const row = findToken(basicPass);
      if (row) return userFromTokenRow(row);
    }
    const u = store.get('SELECT * FROM users WHERE username=?', basicUser);
    if (u && verifyPassword(basicPass, u.password_hash)) return { ...publicUser(u, u), email: u.email, scopes: [...FULL_SCOPES], authType: 'session', tokenKind: null };
  }
  if (req.headers['x-vibegit-internal'] === config.SECRET) {
    const name = String(req.headers['x-vibegit-actor'] || 'admin');
    const u = store.get('SELECT * FROM users WHERE username=?', name) || store.get('SELECT * FROM users WHERE is_admin=1 LIMIT 1');
    if (u) return { ...publicUser(u, u), email: u.email, scopes: [...FULL_SCOPES], authType: 'session', tokenKind: null, internal: true };
  }
  return null;
}
function roleLevel(role) { return { none: 0, read: 1, triage: 2, write: 3, maintain: 4, admin: 5, owner: 5 }[role] || 0; }
const COLLAB_ROLES = new Set(['read', 'triage', 'write', 'maintain', 'admin']);
function repoAccess(repo, user) {
  if (!repo) return 'none';
  let role = repo.private ? 'none' : 'read';
  if (!user) return role;
  if (user.is_admin) return 'admin';
  const uname = String(user.username || '').toLowerCase();
  if (uname && uname === String(repo.owner_name).toLowerCase()) {
    const isOrg = store.get('SELECT id FROM orgs WHERE lower(name)=lower(?)', repo.owner_name);
    if (!isOrg) return 'owner';
  }
  const collab = store.get('SELECT role FROM collaborators WHERE repo_id=? AND user_id=?', repo.id, user.id);
  if (collab) {
    const cr = String(collab.role || '').toLowerCase();
    if (COLLAB_ROLES.has(cr) && roleLevel(cr) > roleLevel(role)) role = cr;
  }
  const member = store.get('SELECT m.role FROM org_members m JOIN orgs o ON o.id=m.org_id WHERE lower(o.name)=lower(?) AND m.user_id=?', repo.owner_name, user.id);
  if (member) {
    const mr = String(member.role || '').toLowerCase();
    const orgRole = mr === 'owner' || mr === 'admin' ? 'admin' : (mr === 'member' ? 'read' : 'none');
    if (roleLevel(orgRole) > roleLevel(role)) role = orgRole;
  }
  return role;
}
function requireRepo(repo, user, minimum = 'read') {
  if (!repo || repo.status === 'deleting') throw new HttpError(404, '仓库不存在');
  const requiredScope = ['triage', 'write', 'maintain', 'admin'].includes(minimum) ? 'repo:write' : 'repo:read';
  if (user && ((user.tokenKind && user.tokenKind !== 'session') || (!user.tokenKind && user.authType !== 'session' && !user.internal && Array.isArray(user.scopes)))) requireScope(user, requiredScope);
  const role = repoAccess(repo, user);
  if (role === 'none' || roleLevel(role) < roleLevel(minimum)) throw new HttpError(user ? 403 : 401, '没有该仓库的访问权限');
  return role;
}
function requireUser(req, scope) {
  if (!req.user) throw new HttpError(401, '请先登录或提供访问令牌');
  if (scope) requireScope(req.user, scope);
  return req.user;
}
function repoJson(repo, user) {
  if (!repo) return null;
  const stars = store.get('SELECT COUNT(*) AS c FROM stars WHERE repo_id=?', repo.id).c;
  const forks = store.get('SELECT COUNT(*) AS c FROM repos WHERE fork_of=?', repo.id).c;
  const topics = store.all('SELECT topic FROM topics WHERE repo_id=?', repo.id).map((x) => x.topic);
  const openIssues = store.get("SELECT COUNT(*) AS c FROM issues WHERE repo_id=? AND state='open'", repo.id).c;
  const openPrs = store.get("SELECT COUNT(*) AS c FROM pulls WHERE repo_id=? AND state='open'", repo.id).c;
  return {
    id: repo.id, name: repo.name, full_name: `${repo.owner_name}/${repo.name}`, owner: { login: repo.owner_name },
    description: repo.description, private: !!repo.private, default_branch: repo.default_branch, fork_of: repo.fork_of,
    template: !!repo.template, archived: !!repo.archived, issues_enabled: !!repo.issues_enabled, wiki_enabled: !!repo.wiki_enabled, website: repo.website, stars_count: stars, forks_count: forks,
    open_issues_count: openIssues, open_prs_count: openPrs, topics, permissions: { role: repoAccess(repo, user) },
    clone_url: `${config.BASE_URL}/${repo.owner_name}/${repo.name}.git`, html_url: `${config.BASE_URL}/?repo=${encodeURIComponent(`${repo.owner_name}/${repo.name}`)}`,
    created_at: repo.created_at, updated_at: repo.updated_at
  };
}
function canonicalPublicKey(publicKey) {
  const raw = String(publicKey || '').trim();
  if (!raw || /[\r\n\x00-\x1f]/.test(raw)) throw new HttpError(400, '无效的 SSH 公钥');
  const parts = raw.split(/\s+/);
  if (parts.length < 2 || !/^(ssh-rsa|ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521)$/.test(parts[0])) throw new HttpError(400, '无效的 SSH 公钥类型');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(parts[1])) throw new HttpError(400, '无效的 SSH 公钥编码');
  const buf = Buffer.from(parts[1], 'base64');
  if (buf.length < 8 || buf.length > 16384 || buf.toString('base64').replace(/=+$/, '') !== parts[1].replace(/=+$/, '')) throw new HttpError(400, '无效的 SSH 公钥编码');
  const typeLen = buf.readUInt32BE(0);
  if (typeLen > buf.length - 4 || buf.subarray(4, 4 + typeLen).toString('utf8') !== parts[0]) throw new HttpError(400, 'SSH 公钥内容不匹配');
  return `${parts[0]} ${parts[1]}`;
}
function fingerprintKey(publicKey) {
  const canonical = canonicalPublicKey(publicKey);
  const buf = Buffer.from(canonical.split(' ')[1], 'base64');
  return `SHA256:${crypto.createHash('sha256').update(buf).digest('base64').replace(/=+$/, '')}`;
}

module.exports = { SCOPES, FULL_SCOPES, normalizeScopes, validateScopes, hasScope, requireScope, hashPassword, verifyPassword, publicUser, issueToken, resolveUser, repoAccess, roleLevel, requireRepo, requireUser, repoJson, fingerprintKey, canonicalPublicKey };
