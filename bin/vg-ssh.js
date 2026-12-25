#!/usr/bin/env node
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const config = require('../src/config');
const { isolatedGitEnv } = require('../src/git-env');

const RANK = { none: 0, read: 1, triage: 2, write: 3, maintain: 4, admin: 5 };
const COLLAB_ROLES = new Set(['read', 'triage', 'write', 'maintain', 'admin']);

function rankOf(role) { return RANK[role] ?? 0; }

function parseUserArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--user=')) return a.slice('--user='.length);
    if (a === '--user') return argv[i + 1] || '';
  }
  return '';
}

function parseSshCommand(cmd) {
  const m = String(cmd || '').match(/^git-(upload-pack|receive-pack) (?:'(\/[^']*)'|(\/[^'"\s]+))$/);
  if (!m) return null;
  const mode = m[1];
  const p = m[2] || m[3];
  const pm = p.match(/^\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*?)(\.git)?$/);
  if (!pm) return null;
  const owner = pm[1];
  let repoName = pm[2];
  if (pm[3]) {
    if (repoName.endsWith('.git')) return null;
  }
  if (!repoName || repoName === '.' || repoName === '..' || owner === '.' || owner === '..') return null;
  return { mode, owner, repoName, fullName: `${owner}/${repoName}` };
}

function resolveRole(repo, user, queries) {
  let role = repo.private ? 'none' : 'read';
  if (!user) return role;
  if (user.is_admin || String(user.username).toLowerCase() === String(repo.owner_name).toLowerCase()) return 'admin';
  const c = queries.collab(repo.id, user.id);
  if (c && COLLAB_ROLES.has(c.role) && rankOf(c.role) > rankOf(role)) role = c.role;
  const om = queries.orgMember(repo.owner_name, user.id);
  if (om) {
    const orgRole = (om.role === 'owner' || om.role === 'admin') ? 'admin' : 'read';
    if (rankOf(orgRole) > rankOf(role)) role = orgRole;
  }
  return role;
}

function exitFromSpawn(r) {
  if (r && typeof r.status === 'number') process.exit(r.status);
  const sigNum = r && r.signal ? (os.constants.signals[r.signal] || 0) : 0;
  process.exit(sigNum ? 128 + sigNum : 1);
}

function fail(msg, code = 1) {
  process.stderr.write(`VibeGit SSH: ${msg}\n`);
  process.exit(code);
}

function parseDeployKeyArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--deploy-key=')) return a.slice(13);
    if (a === '--deploy-key') return argv[i + 1] || '';
  }
  return '';
}

function main() {
  const argv = process.argv.slice(2);
  const deployKeyId = parseDeployKeyArg(argv);
  const username = parseUserArg(argv);
  if (deployKeyId && !/^[A-Za-z0-9_-]+$/.test(deployKeyId)) fail('无效的 --deploy-key 参数', 126);
  if (!deployKeyId && (!username || /[\r\n'"\s]/.test(username))) fail('缺少有效的 --user 参数', 126);
  const parsed = parseSshCommand(process.env.SSH_ORIGINAL_COMMAND || '');
  if (!parsed) fail('只允许 git-upload-pack / git-receive-pack 的标准仓库路径命令', 126);

  let db;
  try { db = new DatabaseSync(config.DB_PATH, { readOnly: true }); } catch { fail('数据库不可用'); }
  let repo, u, role, actorName = '';
  try {
    if (deployKeyId) {
      const dk = db.prepare('SELECT k.*, r.owner_name, r.name AS repo_name, r.private, r.archived, r.status AS repo_status FROM deploy_keys k JOIN repos r ON r.id=k.repo_id WHERE k.id=?').get(deployKeyId);
      if (!dk || dk.owner_name.toLowerCase() !== parsed.owner.toLowerCase() || dk.repo_name.toLowerCase() !== parsed.repoName.toLowerCase()) fail('Deploy Key 与目标仓库不匹配', 128);
      const row = db.prepare('SELECT r.* FROM deploy_keys k JOIN repos r ON r.id=k.repo_id WHERE k.id=?').get(deployKeyId);
      repo = row;
      if (!repo || repo.status === 'deleting') fail('仓库不可用', 128);
      role = dk.read_only ? 'read' : 'write';
      actorName = 'deploy-key';
    } else {
      repo = db.prepare('SELECT * FROM repos WHERE lower(owner_name)=lower(?) AND lower(name)=lower(?)').get(parsed.owner, parsed.repoName);
      if (!repo) fail('仓库不存在', 128);
      u = db.prepare('SELECT * FROM users WHERE lower(username)=lower(?)').get(username) || null;
      role = resolveRole(repo, u, {
        collab: (rid, uid) => db.prepare('SELECT role FROM collaborators WHERE repo_id=? AND user_id=?').get(rid, uid),
        orgMember: (ownerName, uid) => db.prepare('SELECT m.role FROM org_members m JOIN orgs o ON o.id=m.org_id WHERE lower(o.name)=lower(?) AND m.user_id=?').get(ownerName, uid),
      });
      actorName = u ? u.username : '';
    }
    if (repo.status === 'deleting') fail('仓库正在删除', 128);
    const r = rankOf(role);
    if (parsed.mode === 'upload-pack' && r < RANK.read) fail('没有读取该私有仓库的权限', 128);
    if (parsed.mode === 'receive-pack' && (r < RANK.write || repo.archived)) fail('没有向该仓库推送的权限或仓库已归档', 128);
  } finally {
    try { db.close(); } catch {}
  }

  const full = path.join(config.REPOS_DIR, repo.owner_name, `${repo.name}.git`);
  if (!fs.existsSync(full)) fail('仓库目录不存在', 128);
  const env = isolatedGitEnv({
    VIBEGIT_PUSH_USER: actorName,
    VIBEGIT_DB: config.DB_PATH,
    VIBEGIT_REPO_ID: repo.id,
    VIBEGIT_REPO_FULL_NAME: `${repo.owner_name}/${repo.name}`,
    VIBEGIT_INTERNAL_URL: `${config.BASE_URL}/internal/git-event`
  }, { denyCredentialHelper: true });
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.VIBEGIT_INTERNAL_SECRET;
  delete env.EXPECTED_INTERNAL_SECRET;

  const r = spawnSync('git', [parsed.mode, full], { cwd: full, stdio: 'inherit', env });
  exitFromSpawn(r);
}

module.exports = { RANK, rankOf, parseUserArg, parseDeployKeyArg, parseSshCommand, resolveRole };
if (require.main === module) main();
