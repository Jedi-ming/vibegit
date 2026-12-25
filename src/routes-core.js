'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('./db');
const git = require('./git');
const config = require('./config');
const { HttpError, now, id, asBool, assertName, assertRef, matchPattern, run, tempDir, removeDir } = require('./util');
const { hashPassword, verifyPassword, publicUser, issueToken, requireUser, requireScope, hasScope, validateScopes, normalizeScopes, FULL_SCOPES, requireRepo, repoAccess, repoJson, fingerprintKey, canonicalPublicKey } = require('./auth');
const { loadRepo, pagination } = require('./serializers');
const { emitRepoEvent } = require('./events');
const workflows = require('./workflows');
const vibe = require('./vibe');

const RESERVED_NAMES = new Set(['api', 'www', 'admin', 'internal']);
const ORG_ROLES = new Set(['owner', 'admin', 'member']);
const COLLAB_ROLES = new Set(['read', 'triage', 'write', 'maintain', 'admin']);
const CHECK_STATUSES = new Set(['queued', 'in_progress', 'completed']);
const CHECK_CONCLUSIONS = new Set(['success', 'failure', 'neutral', 'cancelled', 'skipped', 'timed_out', 'action_required', 'stale']);
const ZERO = git.ZERO || '0000000000000000000000000000000000000000';
const DUMMY_PASSWORD_HASH = `scrypt$${'0'.repeat(32)}$${crypto.scryptSync('vibegit-dummy-password', '0'.repeat(32), 64).toString('hex')}`;
const activeRepoWrites = new Map();

function beginRepoWrite(repoId) { activeRepoWrites.set(repoId, (activeRepoWrites.get(repoId) || 0) + 1); }
function endRepoWrite(repoId) { const n = (activeRepoWrites.get(repoId) || 1) - 1; if (n > 0) activeRepoWrites.set(repoId, n); else activeRepoWrites.delete(repoId); }

let rateLimitChecked = false;
let rateLimitModule = null;
async function enforceRate(key, limit, windowMs) {
  if (!rateLimitChecked) {
    rateLimitChecked = true;
    try { rateLimitModule = require('./rate-limit'); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND' || !String(e.message).includes('rate-limit')) throw e; }
  }
  if (!rateLimitModule || typeof rateLimitModule.checkRate !== 'function') return;
  const result = await rateLimitModule.checkRate(key, limit, windowMs);
  if (result === false || (result && typeof result === 'object' && (result.ok === false || result.allowed === false))) {
    const err = new HttpError(429, '请求过于频繁，请稍后重试');
    if (result.retryAfter || result.retry_after) err.details = { retry_after: result.retryAfter || result.retry_after };
    throw err;
  }
}

function clientIp(req) { return String(req.socket?.remoteAddress || req.headers['x-forwarded-for'] || 'unknown'); }
function assertAvailableNamespace(name, label) {
  if (RESERVED_NAMES.has(name)) throw new HttpError(409, `${label}为保留名称`);
  if (store.get('SELECT id FROM users WHERE lower(username)=lower(?)', name) || store.get('SELECT id FROM orgs WHERE lower(name)=lower(?)', name)) throw new HttpError(409, `${label}已存在`);
}
function orgMembership(org, user) {
  if (!org || !user) return null;
  return store.get('SELECT role FROM org_members WHERE org_id=? AND user_id=?', org.id, user.id);
}
function canManageOrg(org, user) {
  if (!org || !user) return false;
  if (user.is_admin) return true;
  const role = String(orgMembership(org, user)?.role || '').toLowerCase();
  return role === 'owner' || role === 'admin';
}
function canCreateInOrg(org, user) {
  if (!org || !user) return false;
  if (user.is_admin) return true;
  const role = String(orgMembership(org, user)?.role || '').toLowerCase();
  return role === 'owner' || role === 'admin' || role === 'write';
}
function isOrgAdminOrOwner(org, user) {
  if (!org || !user) return false;
  if (user.is_admin) return true;
  return String(orgMembership(org, user)?.role || '').toLowerCase() === 'owner';
}
function isSessionTokenUser(user) { return !user.tokenKind || user.tokenKind === 'session'; }
function requireSessionUser(req, scope) {
  const u = requireUser(req, scope);
  if (!isSessionTokenUser(u)) throw new HttpError(403, '令牌管理仅允许会话凭证操作');
  return u;
}
function writeRepo(ctx, minimum = 'write') { requireUser(ctx.req, 'repo:write'); return loadRepo(ctx.params, ctx.req.user, minimum); }
function rulesRepo(ctx) { requireUser(ctx.req, 'repo:write'); return loadRepo(ctx.params, ctx.req.user, 'maintain'); }
function workflowWriteRepo(ctx) {
  const u = requireUser(ctx.req, 'workflow:write');
  const repo = store.get('SELECT * FROM repos WHERE lower(owner_name)=lower(?) AND lower(name)=lower(?)', ctx.params.owner, ctx.params.repo);
  if (!repo || repo.status === 'deleting') throw new HttpError(404, '仓库不存在');
  if (repo.archived) throw new HttpError(423, '仓库已归档');
  if (!['write', 'maintain', 'admin', 'owner'].includes(repoAccess(repo, u))) throw new HttpError(403, '没有该仓库的写权限');
  return repo;
}
function checkWriteRepo(ctx) {
  const u = requireUser(ctx.req);
  if (u.tokenKind && u.tokenKind !== 'session' && !hasScope(u, 'repo:write') && !hasScope(u, 'workflow:write')) throw new HttpError(403, '缺少 workflow:write 或 repo:write scope');
  const repo = store.get('SELECT * FROM repos WHERE lower(owner_name)=lower(?) AND lower(name)=lower(?)', ctx.params.owner, ctx.params.repo);
  if (!repo || repo.status === 'deleting') throw new HttpError(404, '仓库不存在');
  if (!['write', 'maintain', 'admin', 'owner'].includes(repoAccess(repo, u))) throw new HttpError(u ? 403 : 401, '没有该仓库的写权限');
  return repo;
}
function normalizedBranchName(value) {
  let branch = String(value || '');
  if (branch.startsWith('refs/heads/')) branch = branch.slice(11);
  else if (branch.startsWith('refs/')) throw new HttpError(400, '分支引用必须位于 refs/heads/ 下');
  assertRef(branch);
  if (branch.startsWith('-') || branch.includes('*')) throw new HttpError(400, '无效的分支名称');
  return branch;
}
function normalizedTagName(value) {
  let tag = String(value || '');
  if (tag.startsWith('refs/tags/')) tag = tag.slice(10);
  else if (tag.startsWith('refs/')) throw new HttpError(400, '标签引用必须位于 refs/tags/ 下');
  assertRef(tag);
  if (tag.startsWith('-')) throw new HttpError(400, '无效的标签名称');
  return tag;
}
function normalizedNoteNamespace(value) {
  let ns = String(value || 'vibe').trim();
  if (ns.startsWith('refs/notes/')) ns = ns.slice(11);
  else if (ns.startsWith('refs/')) throw new HttpError(400, 'notes namespace 必须位于 refs/notes/ 下');
  assertRef(ns);
  if (!ns || ns.startsWith('-')) throw new HttpError(400, '无效的 notes namespace');
  return ns;
}
async function refObjectExists(repo, fullRef) {
  const r = await git.git(repo, ['show-ref', '--verify', '--quiet', fullRef], { allowError: true });
  return r.code === 0;
}
async function currentBranchSha(repo, branch) {
  const r = await git.git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { allowError: true });
  return r.code === 0 ? r.stdout.trim() : '';
}
function matchingRules(repo, branch) { return store.all('SELECT * FROM branch_rules WHERE repo_id=?', repo.id).filter((r) => matchPattern(r.pattern, branch)); }
function isRuleAdmin(repo, user) { return !!(user && (user.is_admin || String(user.username).toLowerCase() === String(repo.owner_name).toLowerCase())); }
async function assertBranchMutationAllowed(repo, branch, user, { deleting = false, force = false, newSha = null } = {}) {
  const full = `refs/heads/${branch}`;
  const oldSha = (await currentBranchSha(repo, branch)) || ZERO;
  await require('./branch-rules').checkDirectBranchUpdate(repo, branch, {
    oldSha, newSha: deleting ? ZERO : (newSha || oldSha), user,
    action: deleting ? 'branch-delete' : 'direct-ref-update', allowNonFastForward: false
  });
  return full;
}
function safeRepoDir(repo) {
  const root = path.resolve(config.REPOS_DIR);
  const dir = path.resolve(git.repoDir(repo));
  if (!dir.startsWith(root + path.sep)) throw new HttpError(403, '仓库目录越界');
  return dir;
}
function configureBareMirrorSettings(repo) {
  return (async () => {
    for (const [k, v] of [['http.receivepack', 'true'], ['uploadpack.allowFilter', 'true'], ['uploadpack.allowReachableSHA1InWant', 'true'], ['receive.denyNonFastForwards', 'false'], ['receive.denyDeletes', 'false'], ['core.logAllRefUpdates', 'true']]) await git.git(repo, ['config', k, v]);
  })();
}
async function stripNonBranchTagRefs(repo) {
  const refs = await git.allRefs(repo);
  for (const r of refs) {
    if (!r.ref.startsWith('refs/heads/') && !r.ref.startsWith('refs/tags/')) await git.git(repo, ['update-ref', '-d', r.ref], { allowError: true });
  }
}
async function syncHeadToBranch(repo, branch, updateDb = true) {
  assertRef(branch);
  if (!(await git.refExists(repo, `refs/heads/${branch}`))) throw new HttpError(422, `远端默认分支不存在: ${branch}`);
  await git.git(repo, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  if (updateDb) store.run('UPDATE repos SET default_branch=? WHERE id=?', branch, repo.id);
  repo.default_branch = branch;
}
async function remoteHeadBranch(repo) {
  const head = (await git.git(repo, ['symbolic-ref', 'HEAD'], { allowError: true })).stdout.trim();
  return head.startsWith('refs/heads/') ? head.slice(11) : '';
}

function register(router) {
  router.add('POST', '/api/v1/auth/register', async (ctx) => {
    if (process.env.VIBEGIT_ALLOW_REGISTRATION === 'false') throw new HttpError(403, '当前实例已关闭注册');
    await enforceRate(`register:${clientIp(ctx.req)}`, 30, 3600000);
    const b = ctx.body || {};
    const username = String(b.username || '').toLowerCase(); assertName(username, '用户名');
    assertAvailableNamespace(username, '用户名');
    const passwordHash = hashPassword(b.password);
    const uid = id('usr_'); const t = now();
    try { store.run('INSERT INTO users(id,username,password_hash,display_name,email,is_admin,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', uid, username, passwordHash, b.display_name || username, b.email || '', 0, t, t); }
    catch (e) { if (e.errcode === 1555 || e.errcode === 2067 || e.code === 'SQLITE_CONSTRAINT_UNIQUE') throw new HttpError(409, '用户名已存在'); throw e; }
    const tok = issueToken(uid, 'registration', FULL_SCOPES, undefined, 'session');
    return { status: 201, body: { user: publicUser(store.get('SELECT * FROM users WHERE id=?', uid), { id: uid, is_admin: false }), token: tok.token } };
  });
  router.add('POST', '/api/v1/auth/login', async (ctx) => {
    const b = ctx.body || {};
    const username = String(b.username || '').toLowerCase();
    await enforceRate(`login:${clientIp(ctx.req)}:${username}`, 10, 5 * 60 * 1000);
    const u = store.get('SELECT * FROM users WHERE username=?', username);
    const valid = verifyPassword(b.password, u ? u.password_hash : DUMMY_PASSWORD_HASH);
    if (!u || !valid) throw new HttpError(401, '用户名或密码错误');
    const tok = issueToken(u.id, b.name || 'web-session', FULL_SCOPES, undefined, 'session');
    return { user: publicUser(u, u), token: tok.token };
  });
  router.add('GET', '/api/v1/user', (ctx) => { const u = requireUser(ctx.req, 'user:read'); return { user: publicUser(store.get('SELECT * FROM users WHERE id=?', u.id) || u, u) }; });
  router.add('PATCH', '/api/v1/user', (ctx) => {
    const u = requireUser(ctx.req, 'user:write'); const b = ctx.body;
    store.run('UPDATE users SET display_name=COALESCE(?,display_name), email=COALESCE(?,email), avatar_color=COALESCE(?,avatar_color), updated_at=? WHERE id=?', b.display_name ?? null, b.email ?? null, b.avatar_color ?? null, now(), u.id);
    return { user: publicUser(store.get('SELECT * FROM users WHERE id=?', u.id), u) };
  });
  router.add('POST', '/api/v1/user/password', (ctx) => {
    const u = requireUser(ctx.req, 'user:write'); const b = ctx.body || {};
    const row = store.get('SELECT * FROM users WHERE id=?', u.id);
    const oldPassword = b.old_password ?? b.current_password ?? b.oldPassword;
    if (!row || !verifyPassword(oldPassword, row.password_hash)) throw new HttpError(401, '原密码不正确');
    const hash = hashPassword(b.new_password ?? b.newPassword ?? b.password);
    const keepCurrent = b.keep_current === undefined ? true : asBool(b.keep_current);
    store.transaction(() => {
      store.run('UPDATE users SET password_hash=?, updated_at=? WHERE id=?', hash, now(), u.id);
      if (keepCurrent && u.tokenId) store.run('DELETE FROM tokens WHERE user_id=? AND id<>?', u.id, u.tokenId);
      else store.run('DELETE FROM tokens WHERE user_id=?', u.id);
    });
    return { ok: true };
  });
  router.add('POST', '/api/v1/users/:username/reset-password', (ctx) => {
    const u = requireUser(ctx.req, 'user:write');
    if (!u.is_admin) throw new HttpError(403, '需要管理员权限');
    const target = store.get('SELECT * FROM users WHERE lower(username)=lower(?)', ctx.params.username); if (!target) throw new HttpError(404, '用户不存在');
    const hash = hashPassword(ctx.body?.new_password ?? ctx.body?.password);
    store.transaction(() => {
      store.run('UPDATE users SET password_hash=?, updated_at=? WHERE id=?', hash, now(), target.id);
      store.run('DELETE FROM tokens WHERE user_id=?', target.id);
    });
    return { ok: true };
  });
  router.add('GET', '/api/v1/users', (ctx) => store.all('SELECT * FROM users ORDER BY username LIMIT 200').map((u) => publicUser(u, ctx.req.user)));
  router.add('GET', '/api/v1/users/:username', (ctx) => {
    const u = store.get('SELECT * FROM users WHERE lower(username)=lower(?)', ctx.params.username);
    if (!u) throw new HttpError(404, '用户不存在');
    const repos = store.all('SELECT * FROM repos WHERE lower(owner_name)=lower(?) AND private=0 ORDER BY updated_at DESC LIMIT 30', u.username).filter((r) => repoAccess(r, ctx.req.user) !== 'none').map((r) => repoJson(r, ctx.req.user));
    return { user: publicUser(u, ctx.req.user), repos };
  });
  router.add('GET', '/api/v1/user/tokens', (ctx) => {
    const u = requireUser(ctx.req, 'user:read');
    return store.all('SELECT id,name,scopes,last_used_at,expires_at,created_at FROM tokens WHERE user_id=? ORDER BY created_at DESC', u.id).map((x) => ({ ...x, scopes: normalizeScopes(JSON.parse(x.scopes || '[]')) }));
  });
  router.add('POST', '/api/v1/user/tokens', (ctx) => {
    const u = requireSessionUser(ctx.req, 'user:write');
    const requested = ctx.body.scopes === undefined ? ['repo', 'user', 'workflow'] : ctx.body.scopes;
    const scopes = validateScopes(requested);
    for (const s of scopes) if (!hasScope(u, s)) throw new HttpError(403, `不能签发超出当前凭证权限的 scope: ${s}`);
    let expires;
    if (ctx.body.expires_in_days !== undefined && ctx.body.expires_in_days !== null) {
      const days = Number(ctx.body.expires_in_days);
      if (!Number.isFinite(days) || days <= 0) throw new HttpError(400, 'expires_in_days 必须是正数');
      try { expires = new Date(Date.now() + days * 86400000).toISOString(); } catch { throw new HttpError(400, 'expires_in_days 无效'); }
    }
    return issueToken(u.id, ctx.body.name || 'api', scopes, expires, 'pat');
  });
  router.add('DELETE', '/api/v1/user/tokens/:tokenId', (ctx) => { const u = requireSessionUser(ctx.req, 'user:write'); store.run('DELETE FROM tokens WHERE id=? AND user_id=?', ctx.params.tokenId, u.id); return { ok: true }; });
  router.add('GET', '/api/v1/user/keys', (ctx) => store.all('SELECT id,title,public_key,fingerprint,created_at FROM ssh_keys WHERE user_id=?', requireUser(ctx.req, 'user:read').id));
  router.add('POST', '/api/v1/user/keys', (ctx) => {
    const u = requireUser(ctx.req, 'user:write'); const key = canonicalPublicKey(ctx.body.public_key || ctx.body.key || ''); const fp = fingerprintKey(key);
    if (store.get('SELECT id FROM ssh_keys WHERE fingerprint=?', fp)) throw new HttpError(409, 'SSH 公钥已被绑定');
    const kid = id('key_'); store.run('INSERT INTO ssh_keys(id,user_id,title,public_key,fingerprint,created_at) VALUES(?,?,?,?,?,?)', kid, u.id, ctx.body.title || 'SSH key', key, fp, now());
    return { status: 201, body: { id: kid, title: ctx.body.title || 'SSH key', public_key: key, fingerprint: fp } };
  });
  router.add('DELETE', '/api/v1/user/keys/:keyId', (ctx) => { store.run('DELETE FROM ssh_keys WHERE id=? AND user_id=?', ctx.params.keyId, requireUser(ctx.req, 'user:write').id); return { ok: true }; });
  router.add('GET', '/api/v1/user/gpg-keys', (ctx) => store.all('SELECT id,key_id,created_at FROM gpg_keys WHERE user_id=?', requireUser(ctx.req, 'user:read').id));
  router.add('POST', '/api/v1/user/gpg-keys', (ctx) => {
    const u = requireUser(ctx.req, 'user:write'); const armored = String(ctx.body.armored_key || ctx.body.key || '');
    if (!armored.includes('BEGIN PGP PUBLIC KEY BLOCK') || /[\r\n]{3,}/.test(armored)) throw new HttpError(400, '需要 PGP 公钥');
    const gid = id('gpg_'); const keyId = crypto.createHash('sha256').update(armored).digest('hex').slice(-16).toUpperCase();
    store.run('INSERT INTO gpg_keys(id,user_id,armored_key,key_id,created_at) VALUES(?,?,?,?,?)', gid, u.id, armored, keyId, now());
    return { status: 201, body: { id: gid, key_id: keyId } };
  });

  router.add('GET', '/api/v1/orgs', () => store.all('SELECT * FROM orgs ORDER BY name LIMIT 200'));
  router.add('POST', '/api/v1/orgs', (ctx) => {
    const u = requireUser(ctx.req, 'user:write'); const name = assertName(String(ctx.body.name || '').toLowerCase(), '组织名');
    assertAvailableNamespace(name, '名称');
    const oid = id('org_');
    store.transaction(() => {
      store.run('INSERT INTO orgs(id,name,display_name,description,owner_id,created_at) VALUES(?,?,?,?,?,?)', oid, name, ctx.body.display_name || name, ctx.body.description || '', u.id, now());
      store.run('INSERT INTO org_members(org_id,user_id,role) VALUES(?,?,?)', oid, u.id, 'owner');
    });
    return { status: 201, body: store.get('SELECT * FROM orgs WHERE id=?', oid) };
  });
  router.add('GET', '/api/v1/orgs/:org', (ctx) => {
    const org = store.get('SELECT * FROM orgs WHERE lower(name)=lower(?)', ctx.params.org); if (!org) throw new HttpError(404, '组织不存在');
    const repos = store.all('SELECT * FROM repos WHERE lower(owner_name)=lower(?)', org.name).filter((r) => r.status !== 'deleting' && repoAccess(r, ctx.req.user) !== 'none').map((r) => repoJson(r, ctx.req.user));
    return { ...org, members: store.all('SELECT m.role, u.username, u.id FROM org_members m JOIN users u ON u.id=m.user_id WHERE m.org_id=?', org.id), repos };
  });
  router.add('DELETE', '/api/v1/orgs/:org', (ctx) => {
    const u = requireUser(ctx.req, 'user:write'); const org = store.get('SELECT * FROM orgs WHERE lower(name)=lower(?)', ctx.params.org);
    if (!org) throw new HttpError(404, '组织不存在');
    if (!isOrgAdminOrOwner(org, u)) throw new HttpError(403, '只有组织所有者可以删除组织');
    if (store.get('SELECT id FROM repos WHERE lower(owner_name)=lower(?) LIMIT 1', org.name)) throw new HttpError(409, '组织下仍有仓库，无法删除');
    store.run('DELETE FROM orgs WHERE id=?', org.id);
    return { ok: true };
  });
  router.add('PUT', '/api/v1/orgs/:org/members/:username', (ctx) => {
    const u = requireUser(ctx.req, 'user:write'); const org = store.get('SELECT * FROM orgs WHERE lower(name)=lower(?)', ctx.params.org);
    if (!org || !canManageOrg(org, u)) throw new HttpError(403, '只有组织 owner/admin 可以管理成员');
    const target = store.get('SELECT * FROM users WHERE lower(username)=lower(?)', ctx.params.username); if (!target) throw new HttpError(404, '用户不存在');
    const role = String(ctx.body.role || 'member').toLowerCase(); if (!ORG_ROLES.has(role)) throw new HttpError(400, '无效的组织角色');
    store.transaction(() => {
      const existing = store.get('SELECT role FROM org_members WHERE org_id=? AND user_id=?', org.id, target.id);
      if (existing && String(existing.role).toLowerCase() === 'owner' && role !== 'owner') {
        const owners = store.get("SELECT COUNT(*) AS c FROM org_members WHERE org_id=? AND lower(role)='owner'", org.id).c;
        if (owners <= 1) throw new HttpError(409, '不能降级组织最后一位 owner');
      }
      store.run('INSERT INTO org_members(org_id,user_id,role) VALUES(?,?,?) ON CONFLICT(org_id,user_id) DO UPDATE SET role=excluded.role', org.id, target.id, role);
    });
    return { ok: true };
  });
  router.add('DELETE', '/api/v1/orgs/:org/members/:username', (ctx) => {
    const u = requireUser(ctx.req, 'user:write'); const org = store.get('SELECT * FROM orgs WHERE lower(name)=lower(?)', ctx.params.org);
    if (!org || !canManageOrg(org, u)) throw new HttpError(403, '只有组织 owner/admin 可以管理成员');
    const target = store.get('SELECT id FROM users WHERE lower(username)=lower(?)', ctx.params.username);
    store.transaction(() => {
      if (target) {
        const existing = store.get('SELECT role FROM org_members WHERE org_id=? AND user_id=?', org.id, target.id);
        if (existing && String(existing.role).toLowerCase() === 'owner' && store.get("SELECT COUNT(*) AS c FROM org_members WHERE org_id=? AND lower(role)='owner'", org.id).c <= 1) throw new HttpError(409, '不能删除组织最后一位 owner');
      }
      store.run('DELETE FROM org_members WHERE org_id=? AND user_id=(SELECT id FROM users WHERE lower(username)=lower(?))', org.id, ctx.params.username);
    });
    return { ok: true };
  });

  router.add('GET', '/api/v1/repos', (ctx) => {
    const q = String(ctx.query.q || '').toLowerCase(); const { limit, offset } = pagination(ctx.query);
    const all = store.all('SELECT * FROM repos ORDER BY updated_at DESC LIMIT 2000').filter((r) => r.status !== 'deleting' && (repoAccess(r, ctx.req.user) !== 'none' && (!q || `${r.owner_name}/${r.name} ${r.description}`.toLowerCase().includes(q)) || (q && r.private === 0 && `${r.owner_name}/${r.name} ${r.description}`.toLowerCase().includes(q))));
    return { total: all.length, items: all.slice(offset, offset + limit).map((r) => repoJson(r, ctx.req.user)) };
  });
  router.add('POST', '/api/v1/user/repos', (ctx) => createRepo(requireUser(ctx.req, 'repo:write'), ctx.body));
  router.add('POST', '/api/v1/orgs/:org/repos', (ctx) => {
    const u = requireUser(ctx.req, 'repo:write'); const org = store.get('SELECT * FROM orgs WHERE lower(name)=lower(?)', ctx.params.org);
    if (!org) throw new HttpError(404, '组织不存在');
    if (!canCreateInOrg(org, u)) throw new HttpError(403, '只有组织 owner/admin 或 write 成员可以在组织下创建仓库');
    return createRepo(u, { ...ctx.body, owner: org.name });
  });

  function resolveOwnerForCreate(user, rawOwner, { fork = false } = {}) {
    const requested = String(rawOwner || user.username);
    const ownerUser = store.get('SELECT * FROM users WHERE lower(username)=lower(?)', requested);
    if (ownerUser) {
      if (ownerUser.id !== user.id && (fork || !user.is_admin)) throw new HttpError(403, '只能使用本人个人空间作为仓库所有者');
      return { id: ownerUser.id, username: ownerUser.username, display_name: ownerUser.display_name };
    }
    const org = store.get('SELECT * FROM orgs WHERE lower(name)=lower(?)', requested);
    if (org) {
      const allowed = fork ? (orgMembership(org, user) || user.is_admin) : canCreateInOrg(org, user);
      if (!allowed) throw new HttpError(403, '没有在该组织下创建仓库的权限');
      return { id: org.id, username: org.name, display_name: org.display_name, isOrg: true };
    }
    throw new HttpError(400, '仓库所有者不存在');
  }

  async function createRepo(user, b = {}) {
    requireUser({ user }, 'repo:write');
    const ownerInfo = resolveOwnerForCreate(user, b.owner);
    const name = assertName(String(b.name || ''), '仓库名');
    if (name.toLowerCase().endsWith('.wiki')) throw new HttpError(409, '仓库名不能以 .wiki 结尾');
    let defaultBranch = normalizedBranchName(b.default_branch || 'main');
    const checkRef = await run('git', ['check-ref-format', '--branch', defaultBranch], { allowError: true });
    if (checkRef.code !== 0) throw new HttpError(400, '默认分支名称无效');
    const importUrlRaw = b.import_url ? String(b.import_url) : '';
    let importUrl = null;
    if (importUrlRaw) {
      try { importUrl = new URL(importUrlRaw); } catch { throw new HttpError(400, '导入 URL 无效'); }
      if (!['http:', 'https:'].includes(importUrl.protocol)) throw new HttpError(400, '导入仅支持 http/https URL');
      if (b.auto_init !== undefined && asBool(b.auto_init)) throw new HttpError(400, 'import_url 与 auto_init 不能同时使用');
    }
    const ownerName = ownerInfo.username;
    if (store.get('SELECT id FROM repos WHERE lower(owner_name)=lower(?) AND lower(name)=lower(?)', ownerName, name)) throw new HttpError(409, '同名仓库已存在');
    const rid = id('repo_'); const t = now();
    const repoRow = { id: rid, owner_name: ownerName, name };
    const targetDir = safeRepoDir(repoRow);
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    store.run('INSERT INTO repos(id,owner_id,owner_name,name,description,private,default_branch,template,issues_enabled,wiki_enabled,lfs_enabled,website,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', rid, ownerInfo.id, ownerName, name, String(b.description || ''), asBool(b.private) ? 1 : 0, defaultBranch, b.template ? 1 : 0, b.issues_enabled === false ? 0 : 1, b.wiki_enabled === false ? 0 : 1, b.lfs_enabled === false ? 0 : 1, b.website || '', t, t);
    beginRepoWrite(rid);
    try {
      const repo = store.get('SELECT * FROM repos WHERE id=?', rid);
      if (importUrl) {
        const stageDir = fs.mkdtempSync(path.join(path.dirname(targetDir), '.import-'));
        try {
          const mirrorDir = path.join(stageDir, 'mirror.git');
          await run('git', ['clone', '--mirror', '--', importUrl.toString(), mirrorDir], { timeout: 180000, errorStatus: 422, errorMessage: '仓库导入克隆失败' });
          fs.renameSync(mirrorDir, targetDir);
        } finally { fs.rmSync(stageDir, { recursive: true, force: true }); }
        await configureBareMirrorSettings(repo);
        await git.installHooks(repo);
        const headBranch = await remoteHeadBranch(repo);
        if (headBranch) await syncHeadToBranch(repo, headBranch, true);
        else if (await git.refExists(repo, `refs/heads/${defaultBranch}`)) await syncHeadToBranch(repo, defaultBranch, true);
      } else {
        await git.initRepo(repo, defaultBranch);
        if (b.auto_init !== false) {
          const files = [];
          if (b.readme !== false) files.push({ path: 'README.md', content: `# ${name}\n\n${b.description || ''}\n` });
          if (b.gitignore) files.push({ path: '.gitignore', content: gitignoreTemplate(b.gitignore) });
          if (b.license) files.push({ path: 'LICENSE', content: `MIT License\n\nCopyright (c) ${new Date().getFullYear()} ${ownerName}\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction...\n` });
          if (files.length) await git.commitFiles(repo, { branch: defaultBranch, message: 'Initial commit', files, authorName: user.display_name || user.username, authorEmail: user.email || `${user.username}@vibegit.local` });
        }
      }
      store.run('INSERT INTO watches(repo_id,user_id) VALUES(?,?) ON CONFLICT DO NOTHING', rid, user.id);
      const defaults = [['bug', 'd73a4a'], ['enhancement', '0366d6'], ['question', 'fbca04'], ['ai-generated', '6f42c1']];
      for (const [l, color] of defaults) store.run('INSERT OR IGNORE INTO labels(id,repo_id,name,color) VALUES(?,?,?,?)', id('lbl_'), rid, l, color);
      emitRepoEvent(store.get('SELECT * FROM repos WHERE id=?', rid), 'create', { action: 'created', ref_type: 'repository' }, { actor: user });
      return { status: 201, body: repoJson(store.get('SELECT * FROM repos WHERE id=?', rid), user) };
    } catch (e) {
      try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch {}
      store.run('DELETE FROM repos WHERE id=?', rid);
      throw e;
    } finally { endRepoWrite(rid); }
  }

  router.add('GET', '/api/v1/repos/:owner/:repo', (ctx) => repoJson(loadRepo(ctx.params, ctx.req.user), ctx.req.user));
  router.add('PATCH', '/api/v1/repos/:owner/:repo', async (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user, 'maintain'); const b = ctx.body || {};
    if (b.default_branch) {
      const branch = normalizedBranchName(b.default_branch);
      if (!(await refObjectExists(repo, `refs/heads/${branch}`))) throw new HttpError(400, '默认分支不存在');
      await git.git(repo, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
      store.run('UPDATE repos SET default_branch=? WHERE id=?', branch, repo.id);
    }
    store.run('UPDATE repos SET description=COALESCE(?,description), private=COALESCE(?,private), issues_enabled=COALESCE(?,issues_enabled), wiki_enabled=COALESCE(?,wiki_enabled), archived=COALESCE(?,archived), template=COALESCE(?,template), website=COALESCE(?,website), updated_at=? WHERE id=?', b.description ?? null, b.private == null ? null : (asBool(b.private) ? 1 : 0), b.issues_enabled == null ? null : (asBool(b.issues_enabled) ? 1 : 0), b.wiki_enabled == null ? null : (asBool(b.wiki_enabled) ? 1 : 0), b.archived == null ? null : (asBool(b.archived) ? 1 : 0), b.template == null ? null : (asBool(b.template) ? 1 : 0), b.website ?? null, now(), repo.id);
    return repoJson(store.get('SELECT * FROM repos WHERE id=?', repo.id), ctx.req.user);
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo', (ctx) => {
    requireUser(ctx.req, 'repo:write');
    const repo = loadRepo(ctx.params, ctx.req.user, 'admin');
    const user = ctx.req.user;
    const org = store.get('SELECT * FROM orgs WHERE lower(name)=lower(?)', repo.owner_name);
    const allowed = user.is_admin || (org ? String(orgMembership(org, user)?.role || '').toLowerCase() === 'owner' || String(orgMembership(org, user)?.role || '').toLowerCase() === 'admin' : String(repo.owner_name).toLowerCase() === String(user.username).toLowerCase());
    if (!allowed) throw new HttpError(403, '只有仓库所有者或组织 owner/admin 可以删除仓库');
    store.run("UPDATE repos SET status='deleting', updated_at=? WHERE id=?", now(), repo.id);
    try {
      if (activeRepoWrites.get(repo.id)) throw new HttpError(409, '仓库有进行中的写入或建仓操作，请稍后重试');
      const dir = safeRepoDir(repo);
      if (fs.existsSync(dir)) {
        const realRoot = fs.realpathSync(config.REPOS_DIR);
        const realDir = fs.realpathSync(dir);
        if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) throw new HttpError(403, '仓库真实路径越界');
      }
      fs.rmSync(dir, { recursive: true, force: true });
      try { fs.rmSync(path.join(config.DATA_DIR, 'release-assets', repo.id), { recursive: true, force: true }); } catch {}
      store.run('DELETE FROM repos WHERE id=?', repo.id);
    } catch (e) {
      store.run("UPDATE repos SET status='active' WHERE id=? AND status='deleting'", repo.id);
      throw e;
    }
    return { ok: true };
  });

  router.add('POST', '/api/v1/repos/:owner/:repo/fork', async (ctx) => {
    const source = loadRepo(ctx.params, ctx.req.user, 'read'); const user = requireUser(ctx.req, 'repo:write');
    const ownerInfo = resolveOwnerForCreate(user, ctx.body.organization || ctx.body.owner || user.username, { fork: true });
    const ownerName = ownerInfo.username; const name = assertName(ctx.body.name || source.name, '仓库名');
    if (name.toLowerCase().endsWith('.wiki')) throw new HttpError(409, '仓库名不能以 .wiki 结尾');
    if (store.get('SELECT id FROM repos WHERE lower(owner_name)=lower(?) AND lower(name)=lower(?)', ownerName, name)) throw new HttpError(409, '目标仓库已存在');
    const rid = id('repo_'); const t = now();
    const repoStub = { id: rid, owner_name: ownerName, name };
    const targetDir = safeRepoDir(repoStub);
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    const privateFlag = ctx.body.private === undefined ? (source.private ? 1 : 0) : (asBool(ctx.body.private) ? 1 : 0);
    store.run('INSERT INTO repos(id,owner_id,owner_name,name,description,private,default_branch,fork_of,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)', rid, ownerInfo.id, ownerName, name, source.description, privateFlag, source.default_branch, source.id, t, t);
    beginRepoWrite(rid);
    try {
      const fork = store.get('SELECT * FROM repos WHERE id=?', rid);
      await run('git', ['clone', '--mirror', '--', git.repoDir(source), targetDir], { timeout: 180000 });
      await configureBareMirrorSettings(fork);
      await git.git(fork, ['config', '--unset-all', 'remote.origin.mirror'], { allowError: true });
      await git.git(fork, ['config', 'remote.origin.url', `${config.BASE_URL}/${ownerName}/${name}.git`]);
      await git.git(fork, ['config', '--unset-all', 'remote.origin.fetch'], { allowError: true });
      await git.git(fork, ['config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*']);
      await git.git(fork, ['config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*']);
      await stripNonBranchTagRefs(fork);
      await git.git(fork, ['remote', 'add', 'upstream', `${config.BASE_URL}/${source.owner_name}/${source.name}.git`], { allowError: true });
      await git.installHooks(fork);
      const branch = (await remoteHeadBranch(fork)) || source.default_branch;
      if (await git.refExists(fork, `refs/heads/${branch}`)) await syncHeadToBranch(fork, branch, true);
      return { status: 202, body: repoJson(store.get('SELECT * FROM repos WHERE id=?', rid), user) };
    } catch (e) {
      try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch {}
      store.run('DELETE FROM repos WHERE id=?', rid);
      throw e;
    } finally { endRepoWrite(rid); }
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/sync-fork', async (ctx) => {
    const fork = writeRepo(ctx);
    if (fork.archived) throw new HttpError(423, '仓库已归档');
    if (!fork.fork_of) throw new HttpError(400, '该仓库不是 Fork');
    const upstream = store.get('SELECT * FROM repos WHERE id=?', fork.fork_of); if (!upstream) throw new HttpError(404, '上游仓库不存在');
    requireRepo(upstream, ctx.req.user, 'read');
    const branch = normalizedBranchName(ctx.body.branch || fork.default_branch);
    const oldSha = await currentBranchSha(fork, branch);
    const sourceSha = await git.resolveCommit(upstream, `refs/heads/${branch}`);
    await assertBranchMutationAllowed(fork, branch, ctx.req.user, { newSha: sourceSha });
    const r = await git.git(fork, ['fetch', '--no-tags', '--atomic', git.repoDir(upstream), `refs/heads/${branch}:refs/heads/${branch}`], { allowError: true });
    if (r.code !== 0) throw new HttpError(409, '同步失败（分支可能已分叉，请先手动合并上游）', { stderr: r.stderr });
    return { branch, sha: await git.resolveCommit(fork, `refs/heads/${branch}`), old_sha: oldSha || null };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/generate', async (ctx) => {
    const template = loadRepo(ctx.params, ctx.req.user, 'read');
    if (!template.template) throw new HttpError(400, '源仓库不是模板仓库');
    const isPrivate = ctx.body.private == null ? !!template.private : asBool(ctx.body.private);
    const created = await createRepo(ctx.req.user, { name: ctx.body.name, owner: ctx.body.owner || ctx.body.organization, private: isPrivate, description: ctx.body.description || `Generated from ${template.name}`, auto_init: false, default_branch: template.default_branch });
    const target = store.get('SELECT * FROM repos WHERE id=?', created.body.id);
    const targetDir = safeRepoDir(target);
    beginRepoWrite(target.id);
    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      await run('git', ['clone', '--mirror', '--', git.repoDir(template), targetDir], { timeout: 180000 });
      await configureBareMirrorSettings(target);
      await git.git(target, ['config', '--unset-all', 'remote.origin.mirror'], { allowError: true });
      await git.git(target, ['config', 'remote.origin.url', `${config.BASE_URL}/${target.owner_name}/${target.name}.git`]);
      await git.git(target, ['config', '--unset-all', 'remote.origin.fetch'], { allowError: true });
      await git.git(target, ['config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*']);
      await git.git(target, ['config', '--add', 'remote.origin.fetch', '+refs/tags/*:refs/tags/*']);
      await stripNonBranchTagRefs(target);
      await git.installHooks(target);
      const branch = (await remoteHeadBranch(target)) || template.default_branch;
      if (await git.refExists(target, `refs/heads/${branch}`)) await syncHeadToBranch(target, branch, true);
      else await git.git(target, ['symbolic-ref', 'HEAD', `refs/heads/${template.default_branch}`]);
      return { status: 201, body: repoJson(store.get('SELECT * FROM repos WHERE id=?', target.id), ctx.req.user) };
    } catch (e) {
      try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch {}
      store.run('DELETE FROM repos WHERE id=?', target.id);
      throw e;
    } finally { endRepoWrite(target.id); }
  });

  router.add('GET', '/api/v1/repos/:owner/:repo/topics', (ctx) => store.all('SELECT topic FROM topics WHERE repo_id=?', loadRepo(ctx.params, ctx.req.user).id).map((x) => x.topic));
  router.add('PUT', '/api/v1/repos/:owner/:repo/topics', (ctx) => {
    const repo = writeRepo(ctx); store.run('DELETE FROM topics WHERE repo_id=?', repo.id);
    for (const t of (ctx.body.names || ctx.body.topics || [])) store.run('INSERT OR IGNORE INTO topics(repo_id,topic) VALUES(?,?)', repo.id, String(t).toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 50));
    return store.all('SELECT topic FROM topics WHERE repo_id=?', repo.id).map((x) => x.topic);
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/collaborators', (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user, 'read'); return store.all('SELECT u.username, u.id, c.role FROM collaborators c JOIN users u ON u.id=c.user_id WHERE c.repo_id=?', repo.id); });
  router.add('PUT', '/api/v1/repos/:owner/:repo/collaborators/:username', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user, 'admin'); const u = store.get('SELECT * FROM users WHERE lower(username)=lower(?)', ctx.params.username); if (!u) throw new HttpError(404, '用户不存在');
    const role = String(ctx.body.role || 'write').toLowerCase(); if (!COLLAB_ROLES.has(role)) throw new HttpError(400, '无效的协作者角色');
    store.run('INSERT INTO collaborators(repo_id,user_id,role) VALUES(?,?,?) ON CONFLICT(repo_id,user_id) DO UPDATE SET role=excluded.role', repo.id, u.id, role); return { ok: true };
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/collaborators/:username', (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user, 'admin'); store.run('DELETE FROM collaborators WHERE repo_id=? AND user_id=(SELECT id FROM users WHERE lower(username)=lower(?))', repo.id, ctx.params.username); return { ok: true }; });
  router.add('GET', '/api/v1/repos/:owner/:repo/deploy-keys', (ctx) => store.all('SELECT id,title,public_key,read_only,created_at FROM deploy_keys WHERE repo_id=?', loadRepo(ctx.params, ctx.req.user, 'admin').id));
  router.add('POST', '/api/v1/repos/:owner/:repo/deploy-keys', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user, 'admin'); const key = canonicalPublicKey(ctx.body.public_key || ''); const fp = fingerprintKey(key);
    const dupUser = store.get('SELECT id FROM ssh_keys WHERE fingerprint=?', fp);
    const dupDeploy = store.all('SELECT public_key FROM deploy_keys').some((k) => { try { return fingerprintKey(k.public_key) === fp; } catch { return false; } });
    if (dupUser || dupDeploy) throw new HttpError(409, '公钥已被使用');
    const kid = id('dk_'); store.run('INSERT INTO deploy_keys(id,repo_id,title,public_key,read_only,created_at) VALUES(?,?,?,?,?,?)', kid, repo.id, ctx.body.title || 'deploy', key, ctx.body.read_only === false ? 0 : 1, now()); return { status: 201, body: { id: kid } };
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/deploy-keys/:keyId', (ctx) => { store.run('DELETE FROM deploy_keys WHERE id=? AND repo_id=?', ctx.params.keyId, loadRepo(ctx.params, ctx.req.user, 'admin').id); return { ok: true }; });

  router.add('PUT', '/api/v1/repos/:owner/:repo/star', (ctx) => { const u = requireUser(ctx.req, 'user:write'); const repo = loadRepo(ctx.params, ctx.req.user, 'read'); store.run('INSERT OR IGNORE INTO stars(repo_id,user_id,created_at) VALUES(?,?,?)', repo.id, u.id, now()); return { starred: true }; });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/star', (ctx) => { const u = requireUser(ctx.req, 'user:write'); const repo = loadRepo(ctx.params, ctx.req.user, 'read'); store.run('DELETE FROM stars WHERE repo_id=? AND user_id=?', repo.id, u.id); return { starred: false }; });
  router.add('PUT', '/api/v1/repos/:owner/:repo/watch', (ctx) => {
    const u = requireUser(ctx.req, 'user:write'); const repo = loadRepo(ctx.params, ctx.req.user, 'read'); const ignored = asBool(ctx.body.ignored);
    store.run('INSERT INTO watches(repo_id,user_id,ignored) VALUES(?,?,?) ON CONFLICT(repo_id,user_id) DO UPDATE SET ignored=excluded.ignored', repo.id, u.id, ignored ? 1 : 0); return { watching: !ignored, ignored };
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/watch', (ctx) => { const u = requireUser(ctx.req, 'user:write'); const repo = loadRepo(ctx.params, ctx.req.user, 'read'); store.run('DELETE FROM watches WHERE repo_id=? AND user_id=?', repo.id, u.id); return { watching: false, ignored: false }; });
  router.add('GET', '/api/v1/notifications', (ctx) => {
    const u = requireUser(ctx.req, 'user:read');
    const repoCache = new Map();
    return store.all('SELECT * FROM notifications WHERE user_id=? ORDER BY created_at DESC LIMIT 500', u.id).filter((n) => {
      if (!n.repo_id) return true;
      if (!repoCache.has(n.repo_id)) repoCache.set(n.repo_id, store.get('SELECT * FROM repos WHERE id=?', n.repo_id));
      return repoAccess(repoCache.get(n.repo_id), u) !== 'none';
    }).slice(0, 100);
  });
  router.add('POST', '/api/v1/notifications/read', (ctx) => {
    const u = requireUser(ctx.req, 'user:write'); const b = ctx.body || {};
    if (b.all === true) { store.run('UPDATE notifications SET read_at=? WHERE user_id=?', now(), u.id); return { ok: true }; }
    if (typeof b.id !== 'string' || !b.id) throw new HttpError(400, '标记已读需要有效的通知 id 或 all:true');
    store.run('UPDATE notifications SET read_at=? WHERE user_id=? AND id=?', now(), u.id, b.id); return { ok: true };
  });

  router.add('GET', '/api/v1/repos/:owner/:repo/branches', async (ctx) => ({ items: await git.listBranches(loadRepo(ctx.params, ctx.req.user)) }));
  router.add('POST', '/api/v1/repos/:owner/:repo/branches', async (ctx) => { const repo = writeRepo(ctx); if (repo.archived) throw new HttpError(423, '仓库已归档'); return { status: 201, body: await git.createBranch(repo, normalizedBranchName(ctx.body.name), ctx.body.from || ctx.body.sha) }; });
  router.add('GET', '/api/v1/repos/:owner/:repo/branches/:branch', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); const branch = normalizedBranchName(ctx.params.branch); return { name: branch, sha: await git.resolveCommit(repo, `refs/heads/${branch}`), protected: git.isProtected(repo, branch) }; });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/branches/:branch', async (ctx) => {
    const repo = writeRepo(ctx); const branch = normalizedBranchName(ctx.params.branch);
    if (repo.archived) throw new HttpError(423, '仓库已归档');
    if (branch === repo.default_branch) throw new HttpError(400, '不能删除默认分支');
    if (!(await refObjectExists(repo, `refs/heads/${branch}`))) throw new HttpError(404, '分支不存在');
    await assertBranchMutationAllowed(repo, branch, ctx.req.user, { deleting: true });
    await git.deleteBranch(repo, branch); return { ok: true };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/branches/:branch/rebase', async (ctx) => {
    const repo = writeRepo(ctx); if (repo.archived) throw new HttpError(423, '仓库已归档');
    const branch = normalizedBranchName(ctx.params.branch); const onto = normalizedBranchName(ctx.body.onto || repo.default_branch);
    if (!(await refObjectExists(repo, `refs/heads/${branch}`)) || !(await refObjectExists(repo, `refs/heads/${onto}`))) throw new HttpError(404, '分支不存在');
    return git.withTempClone(repo, branch, async (dir) => {
      const r = await run('git', ['-C', dir, 'rebase', `origin/${onto}`], { allowError: true });
      if (r.code !== 0) { await run('git', ['-C', dir, 'rebase', '--abort'], { allowError: true }); throw new HttpError(409, 'Rebase 冲突', { stderr: r.stderr }); }
      const newSha = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
      await assertBranchMutationAllowed(repo, branch, ctx.req.user, { force: true, newSha });
      await run('git', ['-C', dir, 'push', '--force-with-lease', 'origin', `HEAD:refs/heads/${branch}`], { env: { VIBEGIT_PUSH_USER: ctx.req.user.username } });
      return { branch, sha: await git.resolveCommit(repo, `refs/heads/${branch}`) };
    });
  });

  router.add('GET', '/api/v1/repos/:owner/:repo/tags', async (ctx) => ({ items: await git.listTags(loadRepo(ctx.params, ctx.req.user)) }));
  router.add('POST', '/api/v1/repos/:owner/:repo/tags', async (ctx) => { const repo = writeRepo(ctx); const tagName = normalizedTagName(ctx.body.name); if (await refObjectExists(repo, `refs/tags/${tagName}`)) throw new HttpError(409, '标签已存在'); const tag = await git.createTag(repo, tagName, ctx.body.target || ctx.body.sha, ctx.body.message || ''); emitRepoEvent(repo, 'create', { ref: tagName, ref_type: 'tag' }, { actor: ctx.req.user }); return { status: 201, body: tag || { name: tagName } }; });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/tags/:tag', async (ctx) => { const repo = writeRepo(ctx); const tag = normalizedTagName(ctx.params.tag); if (!(await refObjectExists(repo, `refs/tags/${tag}`))) throw new HttpError(404, '标签不存在'); await git.git(repo, ['update-ref', '-d', `refs/tags/${tag}`]); return { ok: true }; });
  router.add('GET', '/api/v1/repos/:owner/:repo/git/refs', async (ctx) => ({ items: await git.allRefs(loadRepo(ctx.params, ctx.req.user)) }));
  router.add('POST', '/api/v1/repos/:owner/:repo/git/refs', async (ctx) => {
    const repo = writeRepo(ctx); if (repo.archived) throw new HttpError(423, '仓库已归档');
    const inputRef = String(ctx.body.ref || ''); if (!inputRef) throw new HttpError(400, 'ref 必填');
    const ref = assertRef(inputRef.startsWith('refs/') ? inputRef : (inputRef.startsWith('heads/') || inputRef.startsWith('tags/') ? `refs/${inputRef}` : `refs/heads/${inputRef}`));
    if (!ref.startsWith('refs/heads/') && !ref.startsWith('refs/tags/')) throw new HttpError(400, '仅支持 refs/heads/ 或 refs/tags/ 引用');
    if (await refObjectExists(repo, ref)) throw new HttpError(409, '引用已存在');
    const sha = await git.resolveCommit(repo, ctx.body.sha || `refs/heads/${repo.default_branch}`);
    if (ref.startsWith('refs/heads/')) await assertBranchMutationAllowed(repo, ref.slice(11), ctx.req.user, { newSha: sha });
    await git.git(repo, ['update-ref', ref, sha, ZERO]); return { status: 201, body: { ref, sha } };
  });
  router.add('PATCH', '/api/v1/repos/:owner/:repo/git/refs', async (ctx) => {
    const repo = writeRepo(ctx); if (repo.archived) throw new HttpError(423, '仓库已归档');
    const ref = assertRef(String(ctx.body.ref || ''));
    if (!ref.startsWith('refs/heads/') && !ref.startsWith('refs/tags/')) throw new HttpError(400, '仅支持 refs/heads/ 或 refs/tags/ 引用');
    const sha = await git.resolveCommit(repo, ctx.body.sha);
    const force = asBool(ctx.body.force);
    if (!force) { const old = (await git.git(repo, ['rev-parse', '--verify', '--quiet', ref], { allowError: true })).stdout.trim(); if (old && (await git.git(repo, ['merge-base', '--is-ancestor', old, sha], { allowError: true })).code !== 0) throw new HttpError(422, '非快进更新需要 force=true'); }
    if (ref.startsWith('refs/heads/')) await assertBranchMutationAllowed(repo, ref.slice(11), ctx.req.user, { force, newSha: sha });
    const oldFull = (await git.git(repo, ['rev-parse', '--verify', '--quiet', ref], { allowError: true })).stdout.trim();
    await git.git(repo, ['update-ref', ref, sha, oldFull || ZERO]); return { ref, sha };
  });

  router.add('GET', '/api/v1/repos/:owner/:repo/rules', (ctx) => store.all('SELECT * FROM branch_rules WHERE repo_id=? ORDER BY pattern', rulesRepo(ctx).id).map(ruleJson));
  router.add('POST', '/api/v1/repos/:owner/:repo/rules', (ctx) => {
    const repo = rulesRepo(ctx); const b = ctx.body || {}; if (!b.pattern || typeof b.pattern !== 'string') throw new HttpError(400, 'pattern 必填');
    if (b.required_checks !== undefined && (!Array.isArray(b.required_checks) || b.required_checks.some((x) => typeof x !== 'string' || !x))) throw new HttpError(400, 'required_checks 必须是非空字符串数组');
    const approvals = Number(b.required_approvals || 0); if (!Number.isFinite(approvals) || approvals < 0 || !Number.isInteger(approvals)) throw new HttpError(400, 'required_approvals 必须是非负整数');
    const rid = id('rule_');
    store.run('INSERT INTO branch_rules(id,repo_id,pattern,require_pr,required_approvals,require_checks,required_checks,linear_history,block_force_push,block_deletion,allow_direct_push,bypass_admins,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(repo_id,pattern) DO UPDATE SET require_pr=excluded.require_pr,required_approvals=excluded.required_approvals,require_checks=excluded.require_checks,required_checks=excluded.required_checks,linear_history=excluded.linear_history,block_force_push=excluded.block_force_push,block_deletion=excluded.block_deletion,allow_direct_push=excluded.allow_direct_push,bypass_admins=excluded.bypass_admins', rid, repo.id, b.pattern, asBool(b.require_pr) ? 1 : 0, approvals, asBool(b.require_checks) ? 1 : 0, JSON.stringify(b.required_checks || []), asBool(b.linear_history) ? 1 : 0, b.block_force_push === false ? 0 : 1, b.block_deletion === false ? 0 : 1, b.allow_direct_push === false ? 0 : 1, b.bypass_admins === false ? 0 : 1, now());
    return { status: 201, body: ruleJson(store.get('SELECT * FROM branch_rules WHERE repo_id=? AND pattern=?', repo.id, b.pattern)) };
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/rules/:ruleId', (ctx) => { store.run('DELETE FROM branch_rules WHERE id=? AND repo_id=?', ctx.params.ruleId, rulesRepo(ctx).id); return { ok: true }; });

  router.add('GET', '/api/v1/repos/:owner/:repo/commits', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); return git.listCommits(repo, { ref: ctx.query.ref || ctx.query.sha || repo.default_branch, path: ctx.query.path, limit: ctx.query.limit || ctx.query.per_page, offset: ctx.query.offset || ((Number(ctx.query.page) - 1) * Number(ctx.query.per_page || 30)), author: ctx.query.author, since: ctx.query.since, until: ctx.query.until, grep: ctx.query.grep }); });
  router.add('GET', '/api/v1/repos/:owner/:repo/commits/:sha', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); const c = await git.commitDetail(repo, ctx.params.sha, ctx.query.diff !== '0'); c.statuses = store.all('SELECT * FROM commit_statuses WHERE repo_id=? AND sha=?', repo.id, c.sha); c.check_runs = store.all('SELECT * FROM check_runs WHERE repo_id=? AND sha=?', repo.id, c.sha); c.provenance = store.all('SELECT * FROM provenance WHERE repo_id=? AND commit_sha=?', repo.id, c.sha); return c; });
  router.add('GET', '/api/v1/repos/:owner/:repo/commits/:sha/branches', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); const sha = await git.resolveCommit(repo, ctx.params.sha); return (await git.listBranches(repo)).filter(async () => true).filter((b) => require('node:child_process').spawnSync('git', ['-C', git.repoDir(repo), 'merge-base', '--is-ancestor', sha, b.sha]).status === 0); });

  router.add('GET', '/api/v1/repos/:owner/:repo/git/trees', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); return { sha: await git.resolveCommit(repo, ctx.query.ref || repo.default_branch), tree: await git.listTree(repo, ctx.query.ref || repo.default_branch, ctx.query.path || '', ctx.query.recursive === '1' || ctx.query.recursive === 'true') }; });
  router.add('GET', '/api/v1/repos/:owner/:repo/git/blob', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); return git.getBlob(repo, ctx.query.ref || repo.default_branch, ctx.query.path); });
  router.add('GET', '/api/v1/repos/:owner/:repo/contents', async (ctx) => git.listTree(loadRepo(ctx.params, ctx.req.user), ctx.query.ref || 'main', '', false));
  router.add('GET', '/api/v1/repos/:owner/:repo/contents/*filePath', async (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const p = ctx.params.filePath || '';
    const ref = ctx.query.ref || repo.default_branch;
    try { return await git.getBlob(repo, ref, p); } catch (e) { const tree = await git.listTree(repo, ref, p, false).catch(() => null); if (tree) return tree; throw e; }
  });
  router.add('PUT', '/api/v1/repos/:owner/:repo/contents/*filePath', async (ctx) => { const repo = writeRepo(ctx); const r = await git.commitFiles(repo, { branch: ctx.body.branch || repo.default_branch, message: ctx.body.message, files: [{ path: ctx.params.filePath, content: ctx.body.content, encoding: ctx.body.encoding || 'utf8', executable: ctx.body.executable }], expectedHead: ctx.body.sha && ctx.body.expected_head ? ctx.body.sha : undefined, authorName: ctx.req.user?.display_name || ctx.req.user?.username, authorEmail: ctx.req.user?.email }); return { commit: r, content: { path: ctx.params.filePath, branch: r.branch } }; });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/contents/*filePath', async (ctx) => { const repo = writeRepo(ctx); return git.commitFiles(repo, { branch: ctx.body.branch || repo.default_branch, message: ctx.body.message || `Delete ${ctx.params.filePath}`, files: [{ path: ctx.params.filePath, delete: true }], authorName: ctx.req.user?.username }); });
  router.add('POST', '/api/v1/repos/:owner/:repo/git/batch-contents', async (ctx) => { const repo = writeRepo(ctx); return git.commitFiles(repo, { ...ctx.body, branch: ctx.body.branch || repo.default_branch, authorName: ctx.req.user?.username, authorEmail: ctx.req.user?.email }); });

  router.add('GET', '/api/v1/repos/:owner/:repo/git/blame', async (ctx) => git.blame(loadRepo(ctx.params, ctx.req.user), ctx.query.ref, ctx.query.path, ctx.query.start, ctx.query.end));
  router.add('GET', '/api/v1/repos/:owner/:repo/git/blame-ai', async (ctx) => vibe.aiLineBlame(loadRepo(ctx.params, ctx.req.user), ctx.query.path, ctx.query.ref));
  router.add('GET', '/api/v1/repos/:owner/:repo/compare', async (ctx) => git.compare(loadRepo(ctx.params, ctx.req.user), ctx.query.base || ctx.params.base, ctx.query.head || ctx.params.head));
  router.add('GET', '/api/v1/repos/:owner/:repo/compare/:base/:head', async (ctx) => git.compare(loadRepo(ctx.params, ctx.req.user), ctx.params.base, ctx.params.head));
  router.add('GET', '/api/v1/repos/:owner/:repo/diff', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); return git.diffCommits(repo, ctx.query.base, ctx.query.head || repo.default_branch, { context: ctx.query.context }); });
  router.add('GET', '/api/v1/repos/:owner/:repo/search/code', async (ctx) => ({ items: await git.searchCode(loadRepo(ctx.params, ctx.req.user), ctx.query.q, ctx.query.ref) }));
  router.add('GET', '/api/v1/repos/:owner/:repo/archive/:format', async (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const a = await git.archive(repo, ctx.query.ref || repo.default_branch, ctx.params.format === 'tar' ? 'tar' : (ctx.params.format || 'tar.gz'));
    ctx.res.writeHead(200, { 'Content-Type': a.contentType, 'Content-Length': a.buffer.length, 'Content-Disposition': `attachment; filename="${repo.name}-${(ctx.query.ref || repo.default_branch).replace(/[^a-zA-Z0-9.-]/g, '_')}.${a.ext}"` }); ctx.res.end(a.buffer); return { handled: true };
  });
  router.add('GET', '/api/v1/git/capabilities', () => ({ total: require('./git-commands').ALL_GIT_COMMANDS.length, items: require('./git-commands').capabilityList() }));
  router.add('GET', '/api/v1/repos/:owner/:repo/git/bundle', async (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const dir = tempDir('vibegit-bundle-'); const file = path.join(dir, 'repo.bundle');
    try {
      let spec;
      if (ctx.query.all === '1' || ctx.query.all === true) spec = '--all';
      else {
        const raw = String(ctx.query.ref || repo.default_branch);
        if (!raw || raw.startsWith('-') || raw.includes('..')) throw new HttpError(400, '无效的 bundle ref');
        assertRef(raw);
        if (raw.startsWith('refs/')) spec = raw;
        else if (await refObjectExists(repo, `refs/heads/${raw}`)) spec = `refs/heads/${raw}`;
        else if (await refObjectExists(repo, `refs/tags/${raw}`)) spec = `refs/tags/${raw}`;
        else spec = raw;
      }
      await git.git(repo, ['bundle', 'create', file, spec], { timeout: 180000 });
      const buf = fs.readFileSync(file); ctx.res.writeHead(200, { 'Content-Type': 'application/x-git-bundle', 'Content-Length': buf.length }); ctx.res.end(buf); return { handled: true };
    } finally { removeDir(dir); }
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/git/bundle', async (ctx) => {
    const repo = writeRepo(ctx); if (repo.archived) throw new HttpError(423, '仓库已归档');
    const dir = tempDir('vibegit-bundle-in-'); const file = path.join(dir, 'input.bundle');
    try {
      const rawBody = ctx.rawBody && ctx.rawBody.length ? ctx.rawBody : Buffer.from(String(ctx.body || ''));
      if (!rawBody.length) throw new HttpError(422, 'Bundle 内容为空');
      fs.writeFileSync(file, rawBody);
      const verify = await git.git(repo, ['bundle', 'verify', file], { allowError: true }); if (verify.code !== 0) throw new HttpError(422, 'Bundle 校验失败', { stderr: verify.stderr });
      const unbundle = await git.git(repo, ['bundle', 'unbundle', file], { allowError: true }); if (unbundle.code !== 0) throw new HttpError(422, 'Bundle 数据包校验失败', { stderr: unbundle.stderr });
      const branch = normalizedBranchName(ctx.query.ref || ctx.body.ref || `from-bundle-${Date.now()}`);
      const targetFull = `refs/heads/${branch}`;
      const headsOut = (await git.git(repo, ['bundle', 'list-heads', file])).stdout.trim().split('\n').map((l) => l.trim().split(/\s+/)).filter((x) => x[1]);
      const sourceRef = headsOut.find((h) => h[1] === targetFull)?.[1] || headsOut.find((h) => h[1].startsWith('refs/heads/'))?.[1];
      if (!sourceRef) throw new HttpError(422, 'Bundle 中没有可导入的分支引用');
      const sourceLine = headsOut.find((h) => h[1] === sourceRef);
      const sourceSha = sourceLine[0];
      await assertBranchMutationAllowed(repo, branch, ctx.req.user, { newSha: sourceSha });
      const fetch = await git.git(repo, ['fetch', '--no-tags', '--atomic', file, `${sourceRef}:${targetFull}`], { allowError: true });
      if (fetch.code !== 0) throw new HttpError(422, 'Bundle 导入失败', { stderr: fetch.stderr });
      return { status: 201, body: { ref: targetFull, branch, source_ref: sourceRef, sha: await git.resolveCommit(repo, targetFull) } };
    } finally { removeDir(dir); }
  });
  router.add('GET', '/api/v1/admin/ssh-authorized-keys', (ctx) => {
    const u = requireUser(ctx.req, 'admin'); if (!u.is_admin) throw new HttpError(403, '需要管理员权限');
    const script = path.join(config.ROOT, 'bin', 'vg-ssh.js');
    const opts = 'no-port-forwarding,no-X11-forwarding,no-agent-forwarding,no-pty';
    const escapeAuthCommand = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const userLines = store.all('SELECT k.*, u.username FROM ssh_keys k JOIN users u ON u.id=k.user_id ORDER BY u.username').map((k) => `command="${escapeAuthCommand(`${process.execPath} "${script}" --user=${k.username}`)}",${opts} ${canonicalPublicKey(k.public_key)}`);
    const deployLines = store.all('SELECT dk.id, dk.public_key FROM deploy_keys dk ORDER BY dk.created_at').map((k) => `command="${escapeAuthCommand(`${process.execPath} "${script}" --deploy-key=${k.id}`)}",${opts} ${canonicalPublicKey(k.public_key)}`);
    const lines = [...userLines, ...deployLines];
    ctx.res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); ctx.res.end(lines.join('\n') + (lines.length ? '\n' : '')); return { handled: true };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/git/exec', async (ctx) => {
    const gc = require('./git-commands');
    const input = ctx.body || {}; const command = String(input.command || '');
    const args = Array.isArray(input.args) ? input.args.map(String) : [];
    if (args.some((a) => a === '--output' || a.startsWith('--output=') || a === '--global' || a === '--system' || a === '--file' || a.startsWith('--file=') || a.startsWith('--exec-path') || a.startsWith('--git-dir') || a.startsWith('--work-tree') || a === '-c')) throw new HttpError(400, '不允许使用写配置文件、输出文件或目录覆盖参数');
    const forceWriteCommands = new Set(['archive', 'bundle', 'config', 'remote', 'update-ref', 'reflog', 'gc', 'pack-refs', 'prune', 'prune-packed', 'repack', 'worktree', 'symbolic-ref', 'notes', 'fast-import', 'update-index', 'read-tree', 'write-tree', 'mktree', 'mktag', 'hash-object', 'replace', 'commit-graph', 'multi-pack-index', 'index-pack', 'unpack-objects', 'pack-objects']);
    const branchListOnly = (command === 'branch' || command === 'tag') && (typeof gc.isReadOnlyArgs === 'function' ? gc.isReadOnlyArgs(command, args, !!input.push) : args.length === 0);
    const readOnly = gc.SAFE_READ_COMMANDS.has(command) && !forceWriteCommands.has(command) && !input.push && (branchListOnly || !['branch', 'tag'].includes(command)) && !(command === 'branch' && args.some((a) => ['-d','-D','-m','-M','-c','--delete','--move'].includes(a))) && !(command === 'tag' && args.some((a) => ['-d','-a','-s','-m'].includes(a)));
    const repo = loadRepo(ctx.params, ctx.req.user, readOnly ? 'read' : 'write');
    if (command === 'update-ref') {
      if (args.includes('--stdin')) throw new HttpError(400, '不允许通过 update-ref --stdin 批量写引用');
      const nonOpts = args.filter((a) => !a.startsWith('-'));
      const rawRef = nonOpts[0] || '';
      const deleting = args.includes('-d') || args.includes('--delete');
      if (rawRef) {
        const branch = rawRef.startsWith('refs/heads/') ? rawRef.slice(11) : rawRef;
        const full = `refs/heads/${branch}`;
        if (deleting && branch === repo.default_branch) throw new HttpError(400, '不能删除默认分支');
        if (deleting && !(await refObjectExists(repo, full))) throw new HttpError(404, '分支不存在');
        if (rawRef.startsWith('refs/heads/') || !rawRef.includes('/')) await assertBranchMutationAllowed(repo, branch, ctx.req.user, { deleting, force: true, newSha: nonOpts[1] });
      }
    }
    if (!readOnly && repo.archived) throw new HttpError(423, '仓库已归档');
    if (input.push) {
      const targetBranch = normalizedBranchName(input.target_branch || input.branch || repo.default_branch);
      await assertBranchMutationAllowed(repo, targetBranch, ctx.req.user, { force: true });
    }
    return gc.executeServerGit(repo, { ...input, args }, ctx.req.user);
  });

  router.add('POST', '/api/v1/repos/:owner/:repo/statuses/:sha', async (ctx) => {
    const repo = checkWriteRepo(ctx); const state = ctx.body.state;
    if (!['error','failure','pending','success'].includes(state)) throw new HttpError(state === undefined ? 422 : 400, '状态值无效');
    const context = ctx.body.context === undefined ? 'default' : ctx.body.context;
    if (typeof context !== 'string' || !context) throw new HttpError(400, 'context 必须是非空字符串');
    const sha = await git.resolveCommit(repo, ctx.params.sha);
    store.run('INSERT INTO commit_statuses(id,repo_id,sha,context,state,description,target_url,author_id,created_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(repo_id,sha,context) DO UPDATE SET state=excluded.state,description=excluded.description,target_url=excluded.target_url,created_at=excluded.created_at,author_id=excluded.author_id', id('sts_'), repo.id, sha, context, state, ctx.body.description || '', ctx.body.target_url || '', ctx.req.user?.id || null, now());
    return { status: 201, body: store.get('SELECT * FROM commit_statuses WHERE repo_id=? AND sha=? AND context=?', repo.id, sha, context) };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/statuses/:sha', (ctx) => store.all('SELECT * FROM commit_statuses WHERE repo_id=? AND sha=? ORDER BY created_at DESC', loadRepo(ctx.params, ctx.req.user).id, ctx.params.sha));
  router.add('POST', '/api/v1/repos/:owner/:repo/check-runs', async (ctx) => {
    const repo = checkWriteRepo(ctx); const b = ctx.body || {};
    if (!b.head_sha || typeof b.head_sha !== 'string') throw new HttpError(400, 'head_sha 必填');
    if (typeof b.name !== 'undefined' && (typeof b.name !== 'string' || !b.name)) throw new HttpError(400, 'name 无效');
    const status = b.status || 'queued'; if (!CHECK_STATUSES.has(status)) throw new HttpError(400, 'check run status 无效');
    const conclusion = b.conclusion == null || b.conclusion === '' ? null : b.conclusion;
    if (conclusion && !CHECK_CONCLUSIONS.has(conclusion)) throw new HttpError(400, 'check run conclusion 无效');
    if (status !== 'completed' && conclusion) throw new HttpError(400, '非 completed 状态不能设置 conclusion');
    const sha = await git.resolveCommit(repo, b.head_sha);
    const cid = id('chk_'); const t = now();
    store.run('INSERT INTO check_runs(id,repo_id,sha,name,status,conclusion,details,started_at,completed_at,external_id) VALUES(?,?,?,?,?,?,?,?,?,?)', cid, repo.id, sha, b.name || 'ci', status, status === 'completed' ? conclusion : null, b.output?.summary || b.details || '', t, status === 'completed' ? t : null, b.external_id || '');
    return { status: 201, body: store.get('SELECT * FROM check_runs WHERE id=?', cid) };
  });
  router.add('PATCH', '/api/v1/repos/:owner/:repo/check-runs/:checkId', (ctx) => {
    const repo = checkWriteRepo(ctx); const row = store.get('SELECT * FROM check_runs WHERE id=? AND repo_id=?', ctx.params.checkId, repo.id); if (!row) throw new HttpError(404, 'check run 不存在');
    const status = ctx.body.status || row.status; if (!CHECK_STATUSES.has(status)) throw new HttpError(400, 'check run status 无效');
    let conclusion = ctx.body.conclusion !== undefined ? (ctx.body.conclusion || null) : row.conclusion;
    if (conclusion && !CHECK_CONCLUSIONS.has(conclusion)) throw new HttpError(400, 'check run conclusion 无效');
    if (status !== 'completed' && ctx.body.conclusion) throw new HttpError(400, '非 completed 状态不能设置 conclusion');
    if (status !== 'completed') conclusion = null;
    const completedAt = status === 'completed' ? (row.status === 'completed' && row.completed_at ? row.completed_at : now()) : null;
    store.run('UPDATE check_runs SET status=?, conclusion=?, details=?, completed_at=? WHERE id=? AND repo_id=?', status, conclusion, ctx.body.details ?? ctx.body.output?.summary ?? row.details, completedAt, row.id, repo.id);
    return store.get('SELECT * FROM check_runs WHERE id=?', row.id);
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/commits/:sha/check-runs', (ctx) => store.all("SELECT * FROM check_runs WHERE repo_id=? AND sha=? ORDER BY COALESCE(started_at,'') DESC, rowid DESC", loadRepo(ctx.params, ctx.req.user).id, ctx.params.sha));

  router.add('GET', '/api/v1/repos/:owner/:repo/git/notes/:sha', async (ctx) => ({ sha: ctx.params.sha, note: await git.notesForCommit(loadRepo(ctx.params, ctx.req.user), ctx.params.sha, `refs/notes/${normalizedNoteNamespace(ctx.query.namespace)}`) }));
  router.add('PUT', '/api/v1/repos/:owner/:repo/git/notes/:sha', async (ctx) => { const repo = writeRepo(ctx); await git.setNote(repo, await git.resolveCommit(repo, ctx.params.sha), String(ctx.body.note || ''), `refs/notes/${normalizedNoteNamespace(ctx.body.namespace)}`); return { ok: true }; });

  router.add('GET', '/api/v1/repos/:owner/:repo/hooks', (ctx) => store.all('SELECT id,url,events,active,content_type,created_at FROM webhooks WHERE repo_id=?', loadRepo(ctx.params, ctx.req.user, 'admin').id).map((h) => ({ ...h, events: JSON.parse(h.events), active: !!h.active })));
  router.add('POST', '/api/v1/repos/:owner/:repo/hooks', async (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user, 'admin'); const b = ctx.body; if (!/^https?:\/\//.test(String(b.url || ''))) throw new HttpError(400, 'Webhook URL 必须是 http/https');
    const hid = id('hk_'); store.run('INSERT INTO webhooks(id,repo_id,url,secret,events,active,content_type,created_at) VALUES(?,?,?,?,?,?,?,?)', hid, repo.id, b.url, b.secret || '', JSON.stringify(b.events || ['push']), b.active === false ? 0 : 1, b.content_type || 'json', now());
    const hook = store.get('SELECT * FROM webhooks WHERE id=?', hid);
    if (b.test !== false) await require('./events').deliverWebhook(hook, 'ping', { zen: 'Keep vibing.', hook_id: hid });
    return { status: 201, body: { id: hid, url: b.url } };
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/hooks/:hookId', (ctx) => { store.run('DELETE FROM webhooks WHERE id=? AND repo_id=?', ctx.params.hookId, loadRepo(ctx.params, ctx.req.user, 'admin').id); return { ok: true }; });
  router.add('GET', '/api/v1/repos/:owner/:repo/hooks/:hookId/deliveries', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user, 'admin');
    const hook = store.get('SELECT * FROM webhooks WHERE id=? AND repo_id=?', ctx.params.hookId, repo.id);
    if (!hook) throw new HttpError(404, 'Webhook 不存在');
    return store.all('SELECT * FROM deliveries WHERE webhook_id=? ORDER BY created_at DESC LIMIT 100', hook.id);
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/hooks/:hookId/deliveries/:deliveryId/redeliver', async (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user, 'admin');
    const hook = store.get('SELECT * FROM webhooks WHERE id=? AND repo_id=?', ctx.params.hookId, repo.id);
    if (!hook) throw new HttpError(404, 'Webhook 不存在');
    const delivery = store.get('SELECT * FROM deliveries WHERE id=? AND webhook_id=?', ctx.params.deliveryId, hook.id);
    if (!delivery) throw new HttpError(404, '投递记录不存在或不属于该 Webhook');
    const match = store.all('SELECT * FROM webhook_outbox WHERE webhook_id=? ORDER BY created_at DESC', hook.id).find((row) => String(delivery.id).startsWith(`${row.delivery_id}:`));
    if (!match) throw new HttpError(404, '原投递载荷不存在，无法重投');
    const payload = JSON.parse(match.payload); const originalDeliveryId = payload.delivery_id; delete payload.delivery_id;
    const redelivered = await require('./events').deliverWebhook(hook, match.event, payload);
    return { status: 202, body: { ...redelivered, original_delivery_id: originalDeliveryId } };
  });
}

function ruleJson(r) { return { ...r, require_pr: !!r.require_pr, require_checks: !!r.require_checks, linear_history: !!r.linear_history, block_force_push: !!r.block_force_push, block_deletion: !!r.block_deletion, allow_direct_push: !!r.allow_direct_push, bypass_admins: !!r.bypass_admins, required_checks: JSON.parse(r.required_checks || '[]') }; }
function gitignoreTemplate(kind) {
  if (/node/i.test(kind)) return 'node_modules/\ndist/\n.env\n*.log\n.DS_Store\n';
  if (/python/i.test(kind)) return '__pycache__/\n*.pyc\n.venv/\nvenv/\ndist/\n.env\n';
  if (/rust/i.test(kind)) return '/target/\n.env\n';
  return '.env\n*.log\n.DS_Store\n';
}

module.exports = { register, ruleJson };
