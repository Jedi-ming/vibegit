'use strict';
const store = require('./db');
const git = require('./git');
const { HttpError, matchPattern, asBool } = require('./util');

function rulesFor(repoId, branch) {
  return store.all('SELECT * FROM branch_rules WHERE repo_id=? ORDER BY pattern', repoId).filter((r) => matchPattern(r.pattern, branch));
}

async function checkDirectBranchUpdate(repo, branch, { oldSha = git.ZERO, newSha = git.ZERO, user = null, action = 'update-ref', allowNonFastForward = false } = {}) {
  if (repo.archived || repo.status === 'deleting') throw new HttpError(repo.archived ? 423 : 409, '仓库已归档或正在删除');
  const targetRef = `refs/heads/${branch}`;
  if (branch === repo.default_branch && newSha === git.ZERO) throw new HttpError(423, '禁止删除默认分支');
  if (branch.startsWith('vibe/safety/') && (newSha === git.ZERO || action !== 'restore-safety')) throw new HttpError(423, '安全检查分支禁止删除或改写');
  const rules = rulesFor(repo.id, branch);
  if (!rules.length) return { allowed: true, rules };
  const isAdmin = !!user && (user.is_admin || String(user.username || '').toLowerCase() === String(repo.owner_name || '').toLowerCase());
  const enforced = rules.filter((r) => !(r.bypass_admins && isAdmin));
  if (!enforced.length) return { allowed: true, bypassed: true, rules };
  if (newSha === git.ZERO && enforced.some((r) => r.block_deletion)) throw new HttpError(423, `分支保护禁止通过 ${action} 删除分支`);
  if (oldSha && oldSha !== git.ZERO && newSha !== git.ZERO && !allowNonFastForward && enforced.some((r) => r.block_force_push)) {
    const ff = await git.git(repo, ['merge-base', '--is-ancestor', oldSha, newSha], { allowError: true });
    if (ff.code !== 0) throw new HttpError(422, '分支保护禁止非快进更新');
  }
  if (enforced.some((r) => r.require_pr || !r.allow_direct_push || r.required_approvals > 0 || r.require_checks || asBool(r.required_approvals))) {
    throw new HttpError(409, `分支保护要求通过 Pull Request、审批与检查流程变更分支（拒绝直接 ${action}）`, { pattern: enforced[0].pattern });
  }
  if (enforced.some((r) => r.linear_history) && oldSha !== git.ZERO && newSha !== git.ZERO) {
    const merges = await git.git(repo, ['rev-list', '--merges', `${oldSha}..${newSha}`], { allowError: true });
    if (merges.stdout.trim()) throw new HttpError(422, '分支保护要求线性历史');
  }
  return { allowed: true, rules: enforced };
}

function protectSafetyRefsOnPush(repoId) {
  return branch => rulesFor(repoId, branch);
}

module.exports = { rulesFor, checkDirectBranchUpdate };
