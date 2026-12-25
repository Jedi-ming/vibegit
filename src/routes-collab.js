'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const store = require('./db');
const git = require('./git');
const config = require('./config');
const { HttpError, now, id, asBool, jsonParse, matchPattern, run } = require('./util');
const { publicUser, requireUser, requireRepo, repoAccess, roleLevel } = require('./auth');
const { loadRepo, issueJson, pullJson, releaseJson, pagination } = require('./serializers');
const { emitRepoEvent, notifyWatchers } = require('./events');
const vibe = require('./vibe');

const ZERO_SHA = '0000000000000000000000000000000000000000';
const MAX_ASSET_SIZE = 100 * 1024 * 1024;
const REACTION_CONTENTS = new Set(['+1', '-1', 'laugh', 'confused', 'heart', 'hooray', 'rocket', 'eyes']);
const REVIEW_STATES = {
  APPROVE: 'APPROVED',
  APPROVED: 'APPROVED',
  REQUEST_CHANGES: 'REQUEST_CHANGES',
  COMMENT: 'COMMENTED',
  COMMENTED: 'COMMENTED'
};
const RESERVED_WIKI_SLUGS = new Set(['_sidebar', '_header', '_footer']);
const localLocks = new Map();

function withLock(key, fn) {
  if (typeof git.withRepoLock === 'function') return git.withRepoLock(key, fn);
  const prev = localLocks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  localLocks.set(key, next);
  return next.finally(() => { if (localLocks.get(key) === next) localLocks.delete(key); });
}
function withBranchLocks(repo, branches, fn) {
  const keys = [...new Set(branches.map((b) => `${repo.id}:branch:${b}`))].sort();
  const step = (i) => (i >= keys.length ? fn() : withLock(keys[i], () => step(i + 1)));
  return step(0);
}

function addIssueEvent(repoId, issueId, actorId, type, data = {}) {
  store.run('INSERT INTO issue_events(id,repo_id,issue_id,actor_id,type,data,created_at) VALUES(?,?,?,?,?,?,?)', id('ie_'), repoId, issueId, actorId || null, type, JSON.stringify(data), now());
}

function isRepoAdmin(repo, user) {
  return !!user && (user.is_admin || roleLevel(repoAccess(repo, user)) >= roleLevel('admin'));
}
function isRepoOwnerOrSiteAdmin(repo, user) {
  return !!user && !!(user.is_admin || user.username.toLowerCase() === repo.owner_name.toLowerCase());
}
function hasRole(repo, user, role) {
  return roleLevel(repoAccess(repo, user)) >= roleLevel(role);
}

function cleanLabels(repoId, labels) {
  if (labels == null) return [];
  if (!Array.isArray(labels)) throw new HttpError(400, 'labels 必须是数组');
  const out = [];
  for (const item of labels) {
    if (typeof item !== 'string') throw new HttpError(400, 'labels 元素必须是字符串');
    const name = item.trim();
    if (!name || out.includes(name)) continue;
    if (!store.get('SELECT id FROM labels WHERE repo_id=? AND name=?', repoId, name)) throw new HttpError(422, `标签不存在: ${name}`);
    out.push(name);
    if (out.length >= 30) break;
  }
  return out;
}
function cleanAssignees(assignees) {
  if (assignees == null) return [];
  if (!Array.isArray(assignees)) throw new HttpError(400, 'assignees 必须是数组');
  const out = [];
  for (const item of assignees) {
    if (typeof item !== 'string' || !item.trim()) throw new HttpError(400, 'assignees 元素必须是非空用户名');
    const name = item.trim();
    const u = store.get('SELECT id FROM users WHERE lower(username)=lower(?) OR id=?', name, name);
    if (!u) throw new HttpError(422, `指派人不存在: ${name}`);
    if (!out.includes(name)) out.push(name);
  }
  return out;
}
function validMilestoneId(repoId, milestoneId) {
  if (milestoneId === undefined || milestoneId === null || milestoneId === '') return null;
  const ms = store.get('SELECT id FROM milestones WHERE id=? AND repo_id=?', String(milestoneId), repoId);
  if (!ms) throw new HttpError(422, '里程碑不存在或不属于该仓库');
  return ms.id;
}
function normalizeLabelColor(color, fallback = '6e40c9') {
  if (color === undefined || color === null || color === '') return fallback;
  const clean = String(color).trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) throw new HttpError(400, '标签颜色必须是 6 位十六进制');
  return clean.toLowerCase();
}
function normalizeBranchInput(value, label, repo) {
  let raw = String(value || '').trim();
  if (!raw) throw new HttpError(400, `${label} 分支不能为空`);
  if (raw.startsWith('refs/heads/')) raw = raw.slice(11);
  else if (raw.startsWith('refs/')) throw new HttpError(400, `${label} 必须是分支 refs/heads 引用`);
  if (raw.includes(':')) {
    const idx = raw.indexOf(':');
    const ownerPart = raw.slice(0, idx);
    raw = raw.slice(idx + 1);
    if (repo && ownerPart.toLowerCase() !== repo.owner_name.toLowerCase()) throw new HttpError(400, '暂不支持跨仓库 Pull Request');
  }
  if (!raw || raw.startsWith('-')) throw new HttpError(400, `${label} 分支名无效`);
  return raw;
}
async function resolveBranch(repo, branch) {
  return git.resolveCommit(repo, `refs/heads/${branch}`).catch(() => null);
}
async function resolveRefSha(repo, ref) {
  const r = await git.git(repo, ['rev-parse', '--verify', '--quiet', ref], { allowError: true });
  return r.code === 0 ? r.stdout.trim() : null;
}
async function updatePullRefCAS(repo, ref, newSha) {
  const oldSha = await resolveRefSha(repo, ref);
  const args = oldSha ? ['update-ref', ref, newSha, oldSha] : ['update-ref', ref, newSha, ZERO_SHA];
  let r = await git.git(repo, args, { allowError: true });
  if (r.code !== 0) {
    const freshOld = await resolveRefSha(repo, ref);
    const retry = freshOld ? ['update-ref', ref, newSha, freshOld] : ['update-ref', ref, newSha, ZERO_SHA];
    r = await git.git(repo, retry, { allowError: true });
  }
  return r.code === 0;
}
async function deletePullRefCAS(repo, ref) {
  const oldSha = await resolveRefSha(repo, ref);
  const args = oldSha ? ['update-ref', '-d', ref, oldSha] : ['update-ref', '-d', ref];
  const r = await git.git(repo, args, { allowError: true });
  if (r.code !== 0) await git.git(repo, ['update-ref', '-d', ref], { allowError: true });
}

function getIssue(repo, number) {
  const issue = store.get('SELECT * FROM issues WHERE repo_id=? AND number=?', repo.id, Number(number));
  if (!issue) throw new HttpError(404, 'Issue 不存在');
  return issue;
}
function getPr(repo, number) {
  const p = store.get('SELECT * FROM pulls WHERE repo_id=? AND number=?', repo.id, Number(number));
  if (!p) throw new HttpError(404, 'PR 不存在');
  return p;
}

function matchingRules(repo, branch) {
  return store.all('SELECT * FROM branch_rules WHERE repo_id=?', repo.id).filter((r) => matchPattern(r.pattern, branch));
}

function effectiveStatuses(repo, sha) {
  const map = new Map();
  if (!sha) return [];
  const consider = (item) => {
    const prev = map.get(item.context);
    if (!prev || item.ts > prev.ts || (item.ts === prev.ts && (item.priority > prev.priority || (item.priority === prev.priority && item.rid > prev.rid)))) map.set(item.context, item);
  };
  for (const s of store.all("SELECT context,state,description,target_url,COALESCE(created_at,'') AS ts,rowid AS rid FROM commit_statuses WHERE repo_id=? AND sha=? AND context IS NOT NULL", repo.id, sha)) {
    consider({ context: s.context, state: s.state, description: s.description || '', target_url: s.target_url || '', ts: String(s.ts || ''), priority: 1, rid: s.rid });
  }
  for (const c of store.all("SELECT name,conclusion,status,COALESCE(started_at,'') AS ts,rowid AS rid FROM check_runs WHERE repo_id=? AND sha=? AND name IS NOT NULL", repo.id, sha)) {
    const state = c.status !== 'completed' ? 'pending' : (['success', 'neutral', 'skipped'].includes(c.conclusion) ? 'success' : 'failure');
    consider({ context: c.name, state, check: true, ts: String(c.ts || ''), priority: 2, rid: c.rid });
  }
  return [...map.values()].map(({ ts, priority, rid, ...rest }) => rest).sort((a, b) => a.context.localeCompare(b.context));
}

function latestReviews(prId) {
  const rows = store.all('SELECT *, rowid AS _rowid FROM pull_reviews WHERE pull_id=? ORDER BY created_at DESC, rowid DESC', prId);
  const seen = new Map();
  for (const r of rows) {
    if (r.author_id && !seen.has(r.author_id)) seen.set(r.author_id, r);
  }
  return [...seen.values()];
}
function currentHeadReviews(pr, headSha) {
  return latestReviews(pr.id).filter((r) => r.commit_sha && r.commit_sha === headSha && r.author_id !== pr.author_id);
}

async function mergeReadiness(repo, pr, actor, opts = {}) {
  const method = typeof opts === 'string' ? opts : (opts.method || 'merge');
  const reasons = [];
  const rules = matchingRules(repo, pr.base_branch);
  const isAdmin = isRepoOwnerOrSiteAdmin(repo, actor) || !!(actor && actor.is_admin);
  const enforced = rules.filter((r) => !(r.bypass_admins && isAdmin));

  if (pr.state !== 'open') reasons.push('PR 不是开放状态');
  if (pr.draft) reasons.push('草稿 PR 不能合并');

  const branchHeadSha = await resolveBranch(repo, pr.head_branch);
  const branchBaseSha = await resolveBranch(repo, pr.base_branch);
  const headSha = branchHeadSha || pr.head_sha || null;
  const baseSha = branchBaseSha || pr.base_sha || null;
  const fresh = !!branchHeadSha && branchHeadSha === pr.head_sha;
  if (!branchHeadSha) reasons.push('Head 分支不存在或已删除');
  else if (!fresh) reasons.push('分支已更新，需要重新审批/检查');

  const mergeable = !!(headSha && baseSha && branchHeadSha && branchBaseSha)
    ? await git.isMergeable(repo, baseSha, headSha).catch(() => false)
    : false;
  if (!mergeable) reasons.push('存在合并冲突');

  const headReviews = currentHeadReviews(pr, headSha);
  const approvals = headReviews.filter((r) => r.state === 'APPROVED').length;
  const changes = headReviews.filter((r) => r.state === 'REQUEST_CHANGES');
  const hasRequirePr = enforced.some((r) => r.require_pr);
  const rawNeeded = Math.max(0, ...enforced.map((r) => Number(r.required_approvals) || 0));
  const needed = hasRequirePr && rawNeeded === 0 ? 1 : rawNeeded;
  if (approvals < needed) reasons.push(`需要至少 ${needed} 个审批通过（当前 ${approvals}）`);
  if (changes.length) reasons.push('存在未解除的 Request Changes 评审');

  const statuses = effectiveStatuses(repo, headSha);
  const requireChecks = enforced.some((r) => r.require_checks);
  const requiredContexts = [...new Set(enforced.flatMap((r) => jsonParse(r.required_checks, [])).filter((x) => typeof x === 'string' && x))];
  if (requiredContexts.length) {
    for (const c of requiredContexts) {
      const s = statuses.find((x) => x.context === c);
      if (!s || s.state !== 'success') reasons.push(`必需检查未通过: ${c}`);
    }
  } else if (requireChecks) {
    if (!statuses.length) reasons.push('尚未有任何 CI/状态检查报告');
    for (const s of statuses) if (s.state !== 'success') reasons.push(`检查未通过: ${s.context} (${s.state})`);
  }

  const linear = enforced.some((r) => r.linear_history);
  if (linear && method === 'merge') reasons.push('linear_history 规则要求使用 squash 或 rebase 合并');

  return { ready: reasons.length === 0, reasons, mergeable, fresh, approvals, statuses, linear_history: linear, head_sha: headSha, base_sha: baseSha };
}

async function syncPullRefs(repo, pr) {
  const headTip = (await resolveBranch(repo, pr.head_branch)) || pr.head_sha;
  if (headTip) await updatePullRefCAS(repo, `refs/pull/${pr.number}/head`, headTip);
  if (pr.merge_commit_sha) await git.git(repo, ['update-ref', `refs/pull/${pr.number}/merge`, pr.merge_commit_sha], { allowError: true });
}

async function refreshOpenPulls(repo, changedBranches = null) {
  let branchFilter = null;
  if (changedBranches != null) {
    const list = Array.isArray(changedBranches) ? changedBranches : [changedBranches];
    branchFilter = new Set();
    for (const item of list) {
      let name = typeof item === 'string' ? item : (item && (item.branch || item.ref));
      if (!name) continue;
      name = String(name).replace(/^refs\/heads\//, '');
      if (name) branchFilter.add(name);
    }
  }
  const allOpen = store.all("SELECT * FROM pulls WHERE repo_id=? AND state='open'", repo.id);
  for (const pr of allOpen) {
    if (branchFilter && !branchFilter.has(pr.head_branch) && !branchFilter.has(pr.base_branch)) continue;
    const pullHeadRef = `refs/pull/${pr.number}/head`;
    const headTip = await resolveBranch(repo, pr.head_branch);
    if (headTip) {
      await updatePullRefCAS(repo, pullHeadRef, headTip);
      const baseTip = (await resolveBranch(repo, pr.base_branch)) || pr.base_sha;
      const mergeable = baseTip ? await git.isMergeable(repo, baseTip, headTip).catch(() => false) : false;
      store.run('UPDATE pulls SET head_sha=?, base_sha=?, mergeable=? WHERE id=?', headTip, baseTip, mergeable ? 1 : 0, pr.id);
    } else {
      await deletePullRefCAS(repo, pullHeadRef);
      const t = now();
      const res = store.run("UPDATE pulls SET state='closed', closed_at=?, updated_at=?, mergeable=0 WHERE id=? AND state='open'", t, t, pr.id);
      if (Number(res.changes) > 0) {
        const updated = store.get('SELECT * FROM pulls WHERE id=?', pr.id);
        emitRepoEvent(repo, 'pull_request', { action: 'closed', reason: 'head_branch_deleted', number: pr.number, pull_request: pullJson(updated), branch: pr.head_branch }, {});
      }
    }
  }
}

function notifyParticipants(repo, actor, targetType, target, title, body = '') {
  try {
    const ids = new Set();
    if (target.author_id) ids.add(target.author_id);
    for (const c of store.all('SELECT DISTINCT author_id FROM comments WHERE target_type=? AND target_id=?', targetType, target.id)) if (c.author_id) ids.add(c.author_id);
    const t = now();
    for (const uid of ids) {
      if (actor && uid === actor.id) continue;
      const u = store.get('SELECT * FROM users WHERE id=?', uid);
      if (!u || repoAccess(repo, u) === 'none') continue;
      const already = store.get('SELECT id FROM notifications WHERE user_id=? AND repo_id=? AND title=? AND created_at=?', uid, repo.id, title, t);
      if (!already) store.run('INSERT INTO notifications(id,user_id,repo_id,type,title,body,url,created_at) VALUES(?,?,?,?,?,?,?,?)', id('ntf_'), uid, repo.id, targetType === 'pull' ? 'pull' : 'issue', title.slice(0, 200), String(body || '').slice(0, 2000), '', t);
    }
  } catch {}
}

function normalizeWikiSlug(input) {
  const raw = String(input ?? '').normalize('NFC').trim();
  const slug = raw.replace(/\s+/gu, '-').replace(/[^\p{L}\p{N}._-]+/gu, '-');
  if (!slug || slug === '.' || slug === '..' || RESERVED_WIKI_SLUGS.has(slug.toLowerCase())) {
    throw new HttpError(400, `无效的 Wiki slug: ${String(input ?? '').slice(0, 80)}`);
  }
  return slug;
}
function wikiSidebarContent(pages) {
  const sorted = pages.filter((p) => p.slug.toLowerCase() !== 'home' && p.slug.toLowerCase() !== '_sidebar')
    .sort((a, b) => (a.title === b.title ? (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0) : (a.title < b.title ? -1 : 1)));
  return sorted.length ? sorted.map((p) => `- [[${p.slug}]]`).join('\n') + '\n' : '';
}
function wikiGitDir(repo) {
  return path.join(config.REPOS_DIR, repo.owner_name, `${repo.name}.wiki.git`);
}
async function commitWikiFiles(repo, { message, files, user }) {
  return withLock(`${repo.id}:wiki`, async () => {
    const wikiDir = wikiGitDir(repo);
    fs.mkdirSync(path.dirname(wikiDir), { recursive: true });
    if (!fs.existsSync(path.join(wikiDir, 'HEAD'))) {
      await run('git', ['init', '--bare', '--initial-branch=main', wikiDir]);
      await run('git', ['-C', wikiDir, 'config', 'receive.denyNonFastForwards', 'false']);
    }
    const bridgeName = `wb${crypto.createHash('sha1').update(String(repo.id)).digest('hex').slice(0, 16)}`;
    const bridgeRepo = { ...repo, name: bridgeName, default_branch: 'main', archived: 0, status: 'active' };
    const bridgeDir = git.repoDir(bridgeRepo);
    try { fs.unlinkSync(bridgeDir); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    fs.symlinkSync(wikiDir, bridgeDir, 'dir');
    try {
      return await git.commitFiles(bridgeRepo, {
        branch: 'main',
        message,
        files,
        authorName: user?.username || 'wiki',
        authorEmail: user?.email || 'wiki@vibegit.local',
        allowEmpty: true
      });
    } finally {
      try { fs.unlinkSync(bridgeDir); } catch {}
    }
  });
}

function register(router) {
  router.add('GET', '/api/v1/repos/:owner/:repo/issues', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const { limit, offset } = pagination(ctx.query);
    let items = store.all('SELECT * FROM issues WHERE repo_id=? ORDER BY number DESC', repo.id);
    if (ctx.query.state && ctx.query.state !== 'all') items = items.filter((i) => i.state === ctx.query.state);
    if (ctx.query.labels) { const labels = String(ctx.query.labels).split(','); items = items.filter((i) => labels.every((l) => jsonParse(i.labels, []).includes(l))); }
    if (ctx.query.q) { const q = String(ctx.query.q).toLowerCase(); items = items.filter((i) => (i.title + i.body).toLowerCase().includes(q)); }
    return { total: items.length, items: items.slice(offset, offset + limit).map(issueJson) };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/issues', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user); if (!repo.issues_enabled) throw new HttpError(410, 'Issues 已关闭');
    const b = ctx.body || {}; if (!b.title || !String(b.title).trim()) throw new HttpError(400, '标题不能为空');
    const labels = cleanLabels(repo.id, b.labels);
    const assignees = cleanAssignees(b.assignees);
    const milestoneId = validMilestoneId(repo.id, b.milestone_id);
    const number = store.nextNumber(repo.id); const iid = id('iss_'); const t = now();
    store.run('INSERT INTO issues(id,repo_id,number,title,body,author_id,state,labels,assignees,milestone_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', iid, repo.id, number, String(b.title).slice(0, 300), String(b.body || ''), user.id, 'open', JSON.stringify(labels), JSON.stringify(assignees), milestoneId, t, t);
    const issue = store.get('SELECT * FROM issues WHERE id=?', iid);
    addIssueEvent(repo.id, iid, user.id, 'opened', {});
    emitRepoEvent(repo, 'issues', { action: 'opened', issue: issueJson(issue) }, { actor: user });
    notifyWatchers(repo, user, 'issue', `新 Issue #${number}: ${issue.title}`, issue.body);
    return { status: 201, body: issueJson(issue) };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/issues/:number', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const issue = getIssue(repo, ctx.params.number);
    return { ...issueJson(issue), comments: store.all("SELECT * FROM comments WHERE target_type='issue' AND target_id=? ORDER BY created_at, rowid", issue.id), events: store.all('SELECT * FROM issue_events WHERE issue_id=? ORDER BY created_at, rowid', issue.id).map((e) => ({ ...e, data: jsonParse(e.data, {}) })) };
  });
  router.add('PATCH', '/api/v1/repos/:owner/:repo/issues/:number', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user);
    const issue = getIssue(repo, ctx.params.number);
    const role = repoAccess(repo, user); const triagePlus = roleLevel(role) >= roleLevel('triage'); const isAuthor = issue.author_id === user.id;
    if (issue.locked && !isAuthor && !triagePlus) throw new HttpError(423, 'Issue 已锁定');
    if (!isAuthor && !triagePlus) throw new HttpError(403, '只有 Issue 作者或 triage 及以上权限成员可以编辑');
    const b = ctx.body || {};
    if (b.state !== undefined && !['open', 'closed'].includes(b.state)) throw new HttpError(400, 'state 必须是 open 或 closed');
    if (b.title !== undefined && (typeof b.title !== 'string' || !b.title.trim())) throw new HttpError(400, '标题不能为空');
    const labels = b.labels !== undefined ? JSON.stringify(cleanLabels(repo.id, b.labels)) : null;
    const assignees = b.assignees !== undefined ? JSON.stringify(cleanAssignees(b.assignees)) : null;
    const milestoneProvided = b.milestone_id !== undefined;
    const milestoneId = milestoneProvided ? validMilestoneId(repo.id, b.milestone_id) : null;
    const state = b.state !== undefined ? b.state : issue.state;
    const closing = b.state === 'closed' && issue.state !== 'closed'; const reopening = b.state === 'open' && issue.state !== 'open';
    const t = now();
    store.run('UPDATE issues SET title=?, body=?, state=?, labels=?, assignees=?, milestone_id=?, closed_at=CASE WHEN ?=\'closed\' THEN COALESCE(closed_at,?) WHEN ?=\'open\' THEN NULL ELSE closed_at END, updated_at=? WHERE id=?',
      b.title !== undefined ? String(b.title).slice(0, 300) : issue.title,
      b.body !== undefined ? String(b.body) : issue.body,
      state,
      labels !== null ? labels : issue.labels,
      assignees !== null ? assignees : issue.assignees,
      milestoneProvided ? milestoneId : issue.milestone_id,
      state, t, state, t, issue.id);
    const updated = store.get('SELECT * FROM issues WHERE id=?', issue.id);
    const changed = closing || reopening || b.title !== undefined || b.body !== undefined || b.labels !== undefined || b.assignees !== undefined || milestoneProvided;
    if (changed) addIssueEvent(repo.id, issue.id, user.id, closing ? 'closed' : reopening ? 'reopened' : 'edited', { state: b.state, labels: b.labels, assignees: b.assignees });
    emitRepoEvent(repo, 'issues', { action: closing ? 'closed' : reopening ? 'reopened' : 'edited', issue: issueJson(updated) }, { actor: user });
    return issueJson(updated);
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/issues/:number/lock', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'triage'); const issue = getIssue(repo, ctx.params.number);
    store.run('UPDATE issues SET locked=1, updated_at=? WHERE id=?', now(), issue.id);
    addIssueEvent(repo.id, issue.id, user.id, 'locked', {});
    return { locked: true };
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/issues/:number/lock', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'triage'); const issue = getIssue(repo, ctx.params.number);
    store.run('UPDATE issues SET locked=0, updated_at=? WHERE id=?', now(), issue.id);
    addIssueEvent(repo.id, issue.id, user.id, 'unlocked', {});
    return { locked: false };
  });

  router.add('GET', '/api/v1/repos/:owner/:repo/issues/:number/comments', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const issue = getIssue(repo, ctx.params.number);
    return store.all("SELECT * FROM comments WHERE target_type='issue' AND target_id=? ORDER BY created_at, rowid", issue.id);
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/issues/:number/comments', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user); const issue = getIssue(repo, ctx.params.number);
    if (issue.locked && issue.author_id !== user.id && !hasRole(repo, user, 'triage')) throw new HttpError(423, 'Issue 已锁定');
    if (!String(ctx.body?.body || '').trim()) throw new HttpError(400, '评论不能为空');
    const cid = id('cmt_'); const t = now();
    store.run('INSERT INTO comments(id,repo_id,target_type,target_id,author_id,body,reply_to,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)', cid, repo.id, 'issue', issue.id, user.id, String(ctx.body.body), ctx.body.reply_to || null, t, t);
    addIssueEvent(repo.id, issue.id, user.id, 'commented', { comment_id: cid });
    const comment = store.get('SELECT * FROM comments WHERE id=?', cid);
    emitRepoEvent(repo, 'issue_comment', { action: 'created', comment, issue: issueJson(issue) }, { actor: user });
    notifyParticipants(repo, user, 'issue', issue, `新评论 Issue #${issue.number}: ${issue.title}`, comment.body);
    return { status: 201, body: comment };
  });
  router.add('PATCH', '/api/v1/repos/:owner/:repo/comments/:commentId', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user);
    const c = store.get('SELECT * FROM comments WHERE id=? AND repo_id=?', ctx.params.commentId, repo.id);
    if (!c) throw new HttpError(404, '评论不存在');
    if (c.author_id !== user.id && !isRepoAdmin(repo, user)) throw new HttpError(403, '只能编辑自己的评论');
    if (!String(ctx.body?.body || '').trim()) throw new HttpError(400, '评论不能为空');
    store.run('UPDATE comments SET body=?, updated_at=? WHERE id=?', String(ctx.body.body), now(), c.id);
    if (c.target_type === 'issue') addIssueEvent(repo.id, c.target_id, user.id, 'comment_edited', { comment_id: c.id });
    return store.get('SELECT * FROM comments WHERE id=?', c.id);
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/comments/:commentId', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user);
    const c = store.get('SELECT * FROM comments WHERE id=? AND repo_id=?', ctx.params.commentId, repo.id);
    if (!c) throw new HttpError(404, '评论不存在');
    if (c.author_id !== user.id && !isRepoAdmin(repo, user)) throw new HttpError(403, '只能删除自己的评论');
    store.run('DELETE FROM comments WHERE id=? AND repo_id=?', c.id, repo.id);
    if (c.target_type === 'issue') addIssueEvent(repo.id, c.target_id, user.id, 'comment_deleted', { comment_id: c.id });
    emitRepoEvent(repo, 'issue_comment', { action: 'deleted', comment_id: c.id }, { actor: user });
    return { ok: true };
  });

  router.add('GET', '/api/v1/repos/:owner/:repo/comments', (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); return store.all('SELECT * FROM comments WHERE repo_id=? ORDER BY created_at DESC LIMIT 200', repo.id); });

  const reactionTargetTypes = { issue: 'issues', pull: 'pulls', pull_request: 'pulls', comment: 'comments', issue_comment: 'comments', release: 'releases' };
  function checkReactionTarget(repo, targetType, targetId) {
    const table = reactionTargetTypes[targetType];
    if (!table) throw new HttpError(400, '不支持的 target_type');
    const row = store.get(`SELECT id FROM ${table} WHERE id=? AND repo_id=?`, String(targetId || ''), repo.id);
    if (!row) throw new HttpError(404, 'Reaction 目标不存在');
  }
  router.add('POST', '/api/v1/repos/:owner/:repo/reactions', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user); const b = ctx.body || {};
    if (!b.target_type || !b.target_id || !b.content) throw new HttpError(400, 'target_type/target_id/content 必填');
    if (!REACTION_CONTENTS.has(b.content)) throw new HttpError(400, '无效的 reaction content');
    checkReactionTarget(repo, b.target_type, b.target_id);
    store.run('INSERT OR IGNORE INTO reactions(id,user_id,target_type,target_id,content,created_at) VALUES(?,?,?,?,?,?)', id('rxn_'), user.id, b.target_type, b.target_id, b.content, now());
    return store.all('SELECT content, COUNT(*) AS count FROM reactions WHERE target_type=? AND target_id=? GROUP BY content', b.target_type, b.target_id);
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/reactions', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user);
    checkReactionTarget(repo, ctx.query.target_type || '', ctx.query.target_id || '');
    return store.all('SELECT r.*, u.username FROM reactions r JOIN users u ON u.id=r.user_id WHERE r.target_type=? AND r.target_id=? ORDER BY r.created_at', ctx.query.target_type, ctx.query.target_id);
  });

  router.add('GET', '/api/v1/repos/:owner/:repo/labels', (ctx) => store.all('SELECT * FROM labels WHERE repo_id=? ORDER BY name', loadRepo(ctx.params, ctx.req.user).id));
  router.add('POST', '/api/v1/repos/:owner/:repo/labels', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'triage'); const b = ctx.body || {};
    const name = String(b.name || '').trim(); if (!name) throw new HttpError(400, '标签名称不能为空');
    const color = normalizeLabelColor(b.color); const lid = id('lbl_');
    try { store.run('INSERT INTO labels(id,repo_id,name,color,description) VALUES(?,?,?,?,?)', lid, repo.id, name, color, String(b.description || '')); }
    catch { throw new HttpError(409, '标签已存在'); }
    return { status: 201, body: store.get('SELECT * FROM labels WHERE id=?', lid) };
  });
  router.add('PATCH', '/api/v1/repos/:owner/:repo/labels/:labelId', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'triage');
    const label = store.get('SELECT * FROM labels WHERE id=? AND repo_id=?', ctx.params.labelId, repo.id); if (!label) throw new HttpError(404, '标签不存在');
    const b = ctx.body || {};
    const name = b.name !== undefined ? String(b.name).trim() : label.name; if (!name) throw new HttpError(400, '标签名称不能为空');
    const color = b.color !== undefined ? normalizeLabelColor(b.color, label.color) : label.color;
    try {
      store.transaction(() => {
        store.run('UPDATE labels SET name=?, color=?, description=? WHERE id=? AND repo_id=?', name, color, b.description !== undefined ? String(b.description) : label.description, label.id, repo.id);
        if (name !== label.name) {
          for (const iss of store.all('SELECT id,labels FROM issues WHERE repo_id=?', repo.id)) {
            const arr = jsonParse(iss.labels, []); if (!Array.isArray(arr) || !arr.includes(label.name)) continue;
            const next = [...new Set(arr.map((x) => x === label.name ? name : x))];
            store.run('UPDATE issues SET labels=? WHERE id=?', JSON.stringify(next), iss.id);
          }
        }
      });
    } catch (e) { if (e.status) throw e; throw new HttpError(409, '标签已存在'); }
    return store.get('SELECT * FROM labels WHERE id=?', label.id);
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/labels/:labelId', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'triage');
    const label = store.get('SELECT * FROM labels WHERE id=? AND repo_id=?', ctx.params.labelId, repo.id); if (!label) throw new HttpError(404, '标签不存在');
    store.transaction(() => {
      store.run('DELETE FROM labels WHERE id=? AND repo_id=?', label.id, repo.id);
      for (const iss of store.all('SELECT id,labels FROM issues WHERE repo_id=?', repo.id)) {
        const arr = jsonParse(iss.labels, []); if (!Array.isArray(arr) || !arr.includes(label.name)) continue;
        store.run('UPDATE issues SET labels=? WHERE id=?', JSON.stringify(arr.filter((x) => x !== label.name)), iss.id);
      }
    });
    return { ok: true };
  });

  router.add('GET', '/api/v1/repos/:owner/:repo/milestones', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user);
    return store.all("SELECT m.*, (SELECT COUNT(*) FROM issues i WHERE i.milestone_id=m.id AND i.state='open') AS open_issues, (SELECT COUNT(*) FROM issues i WHERE i.milestone_id=m.id AND i.state='closed') AS closed_issues FROM milestones m WHERE m.repo_id=? ORDER BY m.created_at DESC", repo.id);
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/milestones', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'triage'); const b = ctx.body || {};
    if (!b.title || !String(b.title).trim()) throw new HttpError(400, '里程碑标题不能为空');
    const mid = id('ms_'); store.run('INSERT INTO milestones(id,repo_id,title,description,state,due_on,created_at) VALUES(?,?,?,?,?,?,?)', mid, repo.id, String(b.title).trim(), String(b.description || ''), 'open', b.due_on || null, now());
    return { status: 201, body: store.get('SELECT * FROM milestones WHERE id=?', mid) };
  });
  router.add('PATCH', '/api/v1/repos/:owner/:repo/milestones/:milestoneId', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'triage');
    const ms = store.get('SELECT * FROM milestones WHERE id=? AND repo_id=?', ctx.params.milestoneId, repo.id); if (!ms) throw new HttpError(404, '里程碑不存在');
    const b = ctx.body || {};
    if (b.state !== undefined && !['open', 'closed'].includes(b.state)) throw new HttpError(400, '里程碑 state 必须是 open 或 closed');
    if (b.title !== undefined && !String(b.title).trim()) throw new HttpError(400, '里程碑标题不能为空');
    store.run('UPDATE milestones SET title=?, description=?, state=?, due_on=? WHERE id=? AND repo_id=?', b.title !== undefined ? String(b.title).trim() : ms.title, b.description !== undefined ? String(b.description) : ms.description, b.state !== undefined ? b.state : ms.state, b.due_on !== undefined ? b.due_on : ms.due_on, ms.id, repo.id);
    return store.get('SELECT * FROM milestones WHERE id=?', ms.id);
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/milestones/:milestoneId', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'triage');
    const ms = store.get('SELECT * FROM milestones WHERE id=? AND repo_id=?', ctx.params.milestoneId, repo.id); if (!ms) throw new HttpError(404, '里程碑不存在');
    store.transaction(() => {
      store.run('UPDATE issues SET milestone_id=NULL WHERE repo_id=? AND milestone_id=?', repo.id, ms.id);
      store.run('DELETE FROM milestones WHERE id=? AND repo_id=?', ms.id, repo.id);
    });
    return { ok: true };
  });

  router.add('GET', '/api/v1/repos/:owner/:repo/pulls', async (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); let items = store.all('SELECT * FROM pulls WHERE repo_id=? ORDER BY number DESC', repo.id);
    if (ctx.query.state && ctx.query.state !== 'all') items = items.filter((p) => p.state === ctx.query.state);
    if (ctx.query.head) items = items.filter((p) => p.head_branch === ctx.query.head);
    if (ctx.query.base) items = items.filter((p) => p.base_branch === ctx.query.base);
    return items.map(pullJson);
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/pulls', async (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write'); const b = ctx.body || {};
    if (b.head_repo_id && b.head_repo_id !== repo.id) throw new HttpError(400, '暂不支持跨仓库 Pull Request，请使用本仓库分支');
    const headBranch = normalizeBranchInput(b.head_branch || b.head || '', 'Head', repo);
    const baseBranch = normalizeBranchInput(b.base_branch || b.base || repo.default_branch, 'Base', repo);
    if (headBranch === baseBranch) throw new HttpError(400, 'Head 与 Base 分支不能相同');
    const headSha = await resolveBranch(repo, headBranch); if (!headSha) throw new HttpError(400, 'Head 分支不存在');
    const baseSha = await resolveBranch(repo, baseBranch); if (!baseSha) throw new HttpError(400, 'Base 分支不存在');
    const dup = store.get("SELECT id FROM pulls WHERE repo_id=? AND head_branch=? AND base_branch=? AND state='open'", repo.id, headBranch, baseBranch);
    if (dup) throw new HttpError(409, '相同分支的开放 PR 已存在');
    const number = store.nextNumber(repo.id); const pid = id('pr_'); const t = now();
    store.run('INSERT INTO pulls(id,repo_id,number,title,body,author_id,head_branch,base_branch,head_repo_id,head_sha,base_sha,state,draft,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', pid, repo.id, number, String(b.title || headBranch).slice(0, 300), String(b.body || ''), user.id, headBranch, baseBranch, b.head_repo_id || null, headSha, baseSha, 'open', asBool(b.draft) ? 1 : 0, t, t);
    const mergeable = await git.isMergeable(repo, baseSha, headSha).catch(() => false);
    store.run('UPDATE pulls SET mergeable=? WHERE id=?', mergeable ? 1 : 0, pid);
    const pr = store.get('SELECT * FROM pulls WHERE id=?', pid); await syncPullRefs(repo, pr);
    emitRepoEvent(repo, 'pull_request', { action: 'opened', number, pull_request: pullJson(pr), head_sha: headSha, branch: headBranch }, { actor: user });
    notifyWatchers(repo, user, 'pull', `新 PR #${number}: ${pr.title}`, pr.body);
    return { status: 201, body: pullJson(store.get('SELECT * FROM pulls WHERE id=?', pid)) };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/pulls/:number', async (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const pr = getPr(repo, ctx.params.number);
    const compare = await git.compare(repo, `refs/heads/${pr.base_branch}`, pr.head_sha).catch(() => null);
    const readiness = await mergeReadiness(repo, pr, ctx.req.user);
    return { ...pullJson(pr), head_sha: pr.head_sha, compare, readiness, comments: store.all("SELECT * FROM comments WHERE target_type='pull' AND target_id=? ORDER BY created_at, rowid", pr.id), inline_comments: store.all("SELECT * FROM comments WHERE target_type='pull_inline' AND target_id=? ORDER BY created_at, rowid", pr.id) };
  });
  router.add('PATCH', '/api/v1/repos/:owner/:repo/pulls/:number', async (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write'); const pr = getPr(repo, ctx.params.number); const b = ctx.body || {};
    let state = pr.state;
    if (b.state !== undefined) {
      if (!['open', 'closed'].includes(b.state)) throw new HttpError(400, 'state 只能是 open 或 closed');
      if (pr.state === 'merged' && b.state !== 'closed') throw new HttpError(409, '已合并的 PR 不能重新打开');
      state = b.state;
    }
    let baseBranch = pr.base_branch; let baseSha = pr.base_sha; let mergeable = pr.mergeable;
    if (b.base_branch !== undefined) {
      baseBranch = normalizeBranchInput(b.base_branch, 'Base', repo);
      if (baseBranch === pr.head_branch) throw new HttpError(400, 'Base 分支不能与 Head 分支相同');
      baseSha = await resolveBranch(repo, baseBranch); if (!baseSha) throw new HttpError(400, 'Base 分支不存在');
      mergeable = await git.isMergeable(repo, baseSha, pr.head_sha).catch(() => false);
    } else if (baseBranch === pr.head_branch) {
      throw new HttpError(400, 'Base 分支不能与 Head 分支相同');
    }
    const closedAt = state !== pr.state ? (state === 'closed' ? now() : null) : pr.closed_at;
    store.run('UPDATE pulls SET title=?, body=?, base_branch=?, base_sha=?, state=?, draft=?, mergeable=?, closed_at=?, updated_at=? WHERE id=?',
      b.title !== undefined ? String(b.title).slice(0, 300) : pr.title,
      b.body !== undefined ? String(b.body) : pr.body,
      baseBranch, baseSha, state, b.draft !== undefined ? (asBool(b.draft) ? 1 : 0) : pr.draft, mergeable, closedAt, now(), pr.id);
    const updated = store.get('SELECT * FROM pulls WHERE id=?', pr.id);
    emitRepoEvent(repo, 'pull_request', { action: state !== pr.state ? (state === 'closed' ? 'closed' : 'reopened') : 'edited', pull_request: pullJson(updated), branch: updated.head_branch }, { actor: user });
    return pullJson(updated);
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/pulls/:number/files', async (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const pr = getPr(repo, ctx.params.number);
    const baseRef = `refs/heads/${pr.base_branch}`;
    const mb = await git.git(repo, ['merge-base', baseRef, pr.head_sha], { allowError: true });
    const d = await git.diffCommits(repo, mb.code === 0 ? mb.stdout.trim() : pr.base_sha, pr.head_sha);
    return { base_sha: pr.base_sha, head_sha: pr.head_sha, files: d.files, patch: d.patch };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/pulls/:number/commits', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); const pr = getPr(repo, ctx.params.number); return (await git.listCommits(repo, { ref: `refs/heads/${pr.base_branch}..${pr.head_sha}`, limit: 250 })).commits; });
  router.add('GET', '/api/v1/repos/:owner/:repo/pulls/:number/diff', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); const pr = getPr(repo, ctx.params.number); return (await git.compare(repo, `refs/heads/${pr.base_branch}`, pr.head_sha)).patch; });
  router.add('GET', '/api/v1/repos/:owner/:repo/pulls/:number/merge', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); const pr = getPr(repo, ctx.params.number); return { merged: pr.state === 'merged', sha: pr.merge_commit_sha, mergeable: (await mergeReadiness(repo, pr, ctx.req.user)).mergeable }; });
  router.add('GET', '/api/v1/repos/:owner/:repo/pulls/:number/comments', (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); const pr = getPr(repo, ctx.params.number); return store.all("SELECT * FROM comments WHERE target_type='pull' AND target_id=? ORDER BY created_at, rowid", pr.id); });
  router.add('POST', '/api/v1/repos/:owner/:repo/pulls/:number/comments', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user); const pr = getPr(repo, ctx.params.number);
    if (!String(ctx.body?.body || '').trim()) throw new HttpError(400, '评论不能为空');
    const cid = id('cmt_'); const t = now();
    store.run('INSERT INTO comments(id,repo_id,target_type,target_id,author_id,body,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', cid, repo.id, 'pull', pr.id, user.id, String(ctx.body.body), t, t);
    const comment = store.get('SELECT * FROM comments WHERE id=?', cid);
    emitRepoEvent(repo, 'issue_comment', { action: 'created', target: 'pull_request', comment, pull_request: pullJson(pr) }, { actor: user });
    notifyParticipants(repo, user, 'pull', pr, `新评论 PR #${pr.number}: ${pr.title}`, comment.body);
    return { status: 201, body: comment };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/pulls/:number/reviews', (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); return store.all('SELECT * FROM pull_reviews WHERE pull_id=? ORDER BY created_at, rowid', getPr(repo, ctx.params.number).id); });
  router.add('POST', '/api/v1/repos/:owner/:repo/pulls/:number/reviews', async (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user); const pr = getPr(repo, ctx.params.number); const b = ctx.body || {};
    const rawState = b.event !== undefined ? b.event : b.state;
    const normalized = REVIEW_STATES[String(rawState || '').trim().toUpperCase()];
    if (!normalized) throw new HttpError(400, '评审 state/event 必须是 APPROVE/APPROVED、REQUEST_CHANGES 或 COMMENT/COMMENTED');
    const sha = pr.head_sha;
    const inline = b.comments !== undefined ? b.comments : [];
    if (!Array.isArray(inline)) throw new HttpError(400, 'comments 必须是数组');
    const prepared = [];
    if (inline.length) {
      const baseRef = `refs/heads/${pr.base_branch}`;
      const mb = await git.git(repo, ['merge-base', baseRef, sha], { allowError: true });
      const diff = await git.diffCommits(repo, mb.code === 0 ? mb.stdout.trim() : pr.base_sha, sha).catch(() => null);
      const diffPaths = new Set((diff?.files || []).flatMap((f) => [f.path, f.old_path, f.previous_path]).filter(Boolean));
      for (const c of inline) {
        if (!c || typeof c.path !== 'string' || !diffPaths.has(c.path)) throw new HttpError(400, `评论路径不在 PR diff 中: ${c?.path}`);
        if (c.line === undefined || c.line === null || c.line === '' || !Number.isInteger(Number(c.line)) || Number(c.line) <= 0) throw new HttpError(400, '评论 line 必须是正整数');
        const side = c.side === undefined ? 'RIGHT' : String(c.side).toUpperCase();
        if (!['LEFT', 'RIGHT'].includes(side)) throw new HttpError(400, '评论 side 必须是 LEFT 或 RIGHT');
        if (!String(c.body || '').trim()) throw new HttpError(400, '评论内容不能为空');
        prepared.push({ body: String(c.body), path: c.path, line: Number(c.line), side });
      }
    }
    const rid = id('rev_'); const t = now(); const commentIds = [];
    store.transaction(() => {
      store.run('INSERT INTO pull_reviews(id,pull_id,author_id,state,body,commit_sha,created_at) VALUES(?,?,?,?,?,?,?)', rid, pr.id, user.id, normalized, String(b.body || ''), sha, t);
      for (const c of prepared) {
        const cid = id('cmt_'); commentIds.push(cid);
        store.run('INSERT INTO comments(id,repo_id,target_type,target_id,author_id,body,path,line,side,commit_sha,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', cid, repo.id, 'pull_inline', pr.id, user.id, c.body, c.path, c.line, c.side, sha, t, t);
      }
      store.run('DELETE FROM pull_reviewers WHERE pull_id=? AND user_id=?', pr.id, user.id);
    });
    const review = store.get('SELECT * FROM pull_reviews WHERE id=?', rid);
    emitRepoEvent(repo, 'pull_request_review', { action: 'submitted', review, pull_request: pullJson(pr) }, { actor: user });
    notifyParticipants(repo, user, 'pull', pr, `新评审 PR #${pr.number}: ${pr.title}`, review.body || normalized);
    const comments = commentIds.map((cid) => store.get('SELECT * FROM comments WHERE id=?', cid)).filter(Boolean);
    return { status: 201, body: { ...review, comments } };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/pulls/:number/requested_reviewers', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write'); const pr = getPr(repo, ctx.params.number);
    const names = ctx.body?.reviewers || [];
    if (!Array.isArray(names)) throw new HttpError(400, 'reviewers 必须是数组');
    const users = names.map((name) => {
      const u = typeof name === 'string' ? store.get('SELECT * FROM users WHERE lower(username)=lower(?)', name) : null;
      if (!u) throw new HttpError(400, `评审人不存在: ${name}`);
      return u;
    });
    for (const u of users) store.run('INSERT OR IGNORE INTO pull_reviewers(pull_id,user_id,requested_by,created_at) VALUES(?,?,?,?)', pr.id, u.id, user.id, now());
    return pullJson(store.get('SELECT * FROM pulls WHERE id=?', pr.id));
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/pulls/:number/requested_reviewers', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write'); const pr = getPr(repo, ctx.params.number);
    const names = ctx.body?.reviewers || [];
    if (!Array.isArray(names)) throw new HttpError(400, 'reviewers 必须是数组');
    for (const name of names) store.run('DELETE FROM pull_reviewers WHERE pull_id=? AND user_id=(SELECT id FROM users WHERE lower(username)=lower(?))', pr.id, String(name));
    return pullJson(store.get('SELECT * FROM pulls WHERE id=?', pr.id));
  });

  router.add('POST', '/api/v1/repos/:owner/:repo/pulls/:number/update-branch', async (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write'); const pr = getPr(repo, ctx.params.number);
    if (pr.state !== 'open') throw new HttpError(409, 'PR 不是开放状态');
    if (pr.draft) throw new HttpError(409, '草稿 PR 不能更新分支');
    return withBranchLocks(repo, [pr.base_branch, pr.head_branch], async () => {
      const currentPr = store.get('SELECT * FROM pulls WHERE id=?', pr.id);
      if (!currentPr || currentPr.state !== 'open' || currentPr.draft) throw new HttpError(409, 'PR 状态不可更新分支');
      const baseTip = await resolveBranch(repo, currentPr.base_branch); if (!baseTip) throw new HttpError(400, 'Base 分支不存在');
      const headTipBefore = await resolveBranch(repo, currentPr.head_branch); if (!headTipBefore) throw new HttpError(400, 'Head 分支不存在');
      const r = await git.mergeBranches(repo, {
        headBranch: currentPr.base_branch,
        baseBranch: currentPr.head_branch,
        method: 'merge',
        message: `Merge ${currentPr.base_branch} into ${currentPr.head_branch}`,
        authorName: user.display_name || user.username,
        authorEmail: user.email || `${user.username}@vibegit.local`,
        headSha: baseTip,
        expectedBaseSha: headTipBefore,
        expectedHeadSha: baseTip,
        internalAuthorized: true,
        pushUser: user.username,
        linearHistory: false
      });
      const newHeadSha = (await resolveBranch(repo, currentPr.head_branch)) || r.sha;
      const newBaseSha = (await resolveBranch(repo, currentPr.base_branch)) || baseTip;
      const mergeable = await git.isMergeable(repo, newBaseSha, newHeadSha).catch(() => false);
      store.run('UPDATE pulls SET head_sha=?, base_sha=?, mergeable=?, updated_at=? WHERE id=?', newHeadSha, newBaseSha, mergeable ? 1 : 0, now(), currentPr.id);
      await updatePullRefCAS(repo, `refs/pull/${currentPr.number}/head`, newHeadSha);
      return { head_sha: newHeadSha, base_sha: newBaseSha, message: 'Branch updated' };
    });
  });
  router.add('PUT', '/api/v1/repos/:owner/:repo/pulls/:number/merge', async (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write'); const initialPr = getPr(repo, ctx.params.number);
    const b = ctx.body || {}; const method = b.merge_method || b.method || 'merge';
    if (!['merge', 'squash', 'rebase'].includes(method)) throw new HttpError(400, 'merge_method 必须是 merge/squash/rebase');
    return withBranchLocks(repo, [initialPr.base_branch, initialPr.head_branch], async () => {
      const pr = store.get('SELECT * FROM pulls WHERE id=? AND repo_id=?', initialPr.id, repo.id);
      if (!pr || pr.state !== 'open') throw new HttpError(409, 'PR 已关闭或合并');
      if (pr.draft) throw new HttpError(409, '草稿 PR 不能合并');
      const readiness = await mergeReadiness(repo, pr, user, { method });
      const overrideRequested = asBool(b.admin_override);
      if (!readiness.ready) {
        const rules = matchingRules(repo, pr.base_branch);
        const rulesAllowOverride = rules.length === 0 || rules.every((r) => !!r.bypass_admins);
        const overrideAllowed = overrideRequested && isRepoOwnerOrSiteAdmin(repo, user) && rulesAllowOverride && readiness.mergeable && readiness.fresh;
        if (!overrideAllowed) throw new HttpError(409, `分支保护阻止合并: ${readiness.reasons.join('；')}`, readiness);
      }
      if (!readiness.mergeable || !readiness.fresh) throw new HttpError(409, `分支状态不满足合并条件: ${readiness.reasons.join('；')}`, readiness);
      const mergeHeadSha = readiness.head_sha;
      const branchTipNow = await resolveBranch(repo, pr.head_branch);
      const baseTipNow = await resolveBranch(repo, pr.base_branch);
      if (!branchTipNow || branchTipNow !== mergeHeadSha || branchTipNow !== pr.head_sha) throw new HttpError(409, '分支已更新，需要重新审批/检查');
      if (!baseTipNow || baseTipNow !== readiness.base_sha) throw new HttpError(409, 'Base 分支已更新，请重试');
      const merged = await git.mergeBranches(repo, {
        headBranch: pr.head_branch,
        baseBranch: pr.base_branch,
        method,
        message: b.commit_title || `${pr.title} (#${pr.number})`,
        authorName: user.display_name || user.username,
        authorEmail: user.email || `${user.username}@vibegit.local`,
        headSha: mergeHeadSha,
        expectedBaseSha: baseTipNow,
        expectedHeadSha: mergeHeadSha,
        internalAuthorized: true,
        pushUser: user.username,
        linearHistory: readiness.linear_history
      });
      const t = now();
      const res = store.run("UPDATE pulls SET state='merged', merge_method=?, merge_commit_sha=?, merged_at=?, merged_by=?, closed_at=?, updated_at=?, mergeable=1 WHERE id=? AND state='open'", method, merged.sha, t, user.id, t, t, pr.id);
      if (Number(res.changes) !== 1) throw new HttpError(409, 'PR 状态已变化，无法记录合并结果');
      await git.git(repo, ['update-ref', `refs/pull/${pr.number}/merge`, merged.sha], { allowError: true });
      const actualHeadTip = (await resolveBranch(repo, pr.head_branch)) || mergeHeadSha;
      await updatePullRefCAS(repo, `refs/pull/${pr.number}/head`, actualHeadTip);
      const warnings = [];
      if (b.delete_branch || b.delete_head) {
        try { await git.deleteBranch(repo, pr.head_branch); }
        catch (e) { warnings.push(`删除分支失败: ${e.message}`); console.warn(`[merge] 删除分支 ${pr.head_branch} 失败:`, e.message); }
      }
      if (b.provenance) await vibe.recordProvenance(repo, merged.sha, { ...b.provenance, session_id: b.session_id || b.provenance.session_id }).catch(() => {});
      const updated = store.get('SELECT * FROM pulls WHERE id=?', pr.id);
      emitRepoEvent(repo, 'pull_request', { action: 'closed', merged: true, merge_commit_sha: merged.sha, sha: merged.sha, head_sha: mergeHeadSha, branch: pr.base_branch, pull_request: pullJson(updated) }, { actor: user });
      return { merged: true, sha: merged.sha, message: 'Pull Request successfully merged', ...(warnings.length ? { warnings } : {}) };
    });
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/pulls/:number/enqueue', async (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write'); const pr = getPr(repo, ctx.params.number);
    if (pr.state !== 'open' || pr.draft) throw new HttpError(409, '草稿或已关闭的 PR 不能加入合并队列');
    const readiness = await mergeReadiness(repo, pr, user, { method: ctx.body?.method || ctx.body?.merge_method || 'merge' });
    if (!readiness.ready) throw new HttpError(409, `分支保护阻止合并: ${readiness.reasons.join('；')}`, readiness);
    const item = await vibe.enqueueMerge(repo, { ...ctx.body, pull_number: Number(ctx.params.number) }, user);
    setImmediate(() => vibe.processMergeQueue(repo.id));
    return { status: 202, body: item };
  });

  router.add('GET', '/api/v1/repos/:owner/:repo/releases', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user);
    const canWrite = hasRole(repo, ctx.req.user, 'write');
    return store.all(`SELECT * FROM releases WHERE repo_id=?${canWrite ? '' : ' AND draft=0'} ORDER BY created_at DESC`, repo.id).map(releaseJson);
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/releases', async (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write'); const b = ctx.body || {};
    if (!b.tag_name || typeof b.tag_name !== 'string') throw new HttpError(400, 'tag_name 必填');
    const tagName = b.tag_name.trim();
    const check = await git.git(repo, ['check-ref-format', `refs/tags/${tagName}`], { allowError: true });
    if (check.code !== 0 || tagName.startsWith('-')) throw new HttpError(400, '无效的标签名称');
    const existingRelease = store.get('SELECT id FROM releases WHERE repo_id=? AND tag_name=?', repo.id, tagName);
    if (existingRelease) throw new HttpError(409, '该标签的 Release 已存在');
    const target = b.target || b.target_commitish || repo.default_branch;
    const tagRefSha = await resolveRefSha(repo, `refs/tags/${tagName}`);
    if (tagRefSha) {
      const commitSha = await git.resolveCommit(repo, `refs/tags/${tagName}`).catch(() => null);
      if (!commitSha) throw new HttpError(400, '标签未指向 commit');
    } else {
      const targetSha = await git.resolveCommit(repo, String(target)).catch(() => null);
      if (!targetSha) throw new HttpError(400, '目标 commit 或分支不存在');
      await git.createTag(repo, tagName, targetSha, '');
    }
    const tagCommit = await git.resolveCommit(repo, `refs/tags/${tagName}`).catch(() => null);
    if (!tagCommit) throw new HttpError(400, '标签未指向 commit');
    const rid = id('rel_');
    store.run('INSERT INTO releases(id,repo_id,tag_name,target,title,body,draft,prerelease,author_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)', rid, repo.id, tagName, String(target), b.name || b.title || tagName, b.body || '', asBool(b.draft) ? 1 : 0, asBool(b.prerelease) ? 1 : 0, user.id, now());
    const rel = store.get('SELECT * FROM releases WHERE id=?', rid);
    emitRepoEvent(repo, 'release', { action: 'published', release: releaseJson(rel) }, { actor: user });
    return { status: 201, body: releaseJson(rel) };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/releases/:releaseId', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user);
    const r = store.get('SELECT * FROM releases WHERE repo_id=? AND (id=? OR tag_name=?)', repo.id, ctx.params.releaseId, ctx.params.releaseId);
    if (!r || (r.draft && !hasRole(repo, ctx.req.user, 'write'))) throw new HttpError(404, 'Release 不存在');
    return releaseJson(r);
  });
  router.add('PATCH', '/api/v1/repos/:owner/:repo/releases/:releaseId', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write');
    const r = store.get('SELECT * FROM releases WHERE id=? AND repo_id=?', ctx.params.releaseId, repo.id); if (!r) throw new HttpError(404, 'Release 不存在');
    store.run('UPDATE releases SET title=COALESCE(?,title), body=COALESCE(?,body), draft=COALESCE(?,draft), prerelease=COALESCE(?,prerelease) WHERE id=? AND repo_id=?', ctx.body?.name || ctx.body?.title || null, ctx.body?.body ?? null, ctx.body?.draft == null ? null : (asBool(ctx.body.draft) ? 1 : 0), ctx.body?.prerelease == null ? null : (asBool(ctx.body.prerelease) ? 1 : 0), r.id, repo.id);
    return releaseJson(store.get('SELECT * FROM releases WHERE id=?', r.id));
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/releases/:releaseId', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write');
    const r = store.get('SELECT * FROM releases WHERE id=? AND repo_id=?', ctx.params.releaseId, repo.id); if (!r) throw new HttpError(404, 'Release 不存在');
    const assets = store.all('SELECT path FROM release_assets WHERE release_id=?', r.id);
    store.run('DELETE FROM releases WHERE id=? AND repo_id=?', r.id, repo.id);
    const baseDir = path.resolve(config.DATA_DIR, 'release-assets');
    for (const a of assets) {
      try { const p = path.resolve(a.path); if (p.startsWith(baseDir + path.sep)) fs.rmSync(p, { force: true }); } catch {}
    }
    try { fs.rmSync(path.join(baseDir, repo.id, r.id), { recursive: true, force: true }); } catch {}
    return { ok: true };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/releases/:releaseId/assets', async (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write');
    const rel = store.get('SELECT * FROM releases WHERE id=? AND repo_id=?', ctx.params.releaseId, repo.id); if (!rel) throw new HttpError(404, 'Release 不存在');
    const useBodyContent = ctx.body && ctx.body.content !== undefined;
    const buf = !useBodyContent && Buffer.isBuffer(ctx.rawBody) ? ctx.rawBody : Buffer.from(String(ctx.body?.content || ''), ctx.body?.encoding === 'base64' ? 'base64' : 'utf8');
    if (!buf.length) throw new HttpError(400, '资产内容为空');
    if (buf.length > MAX_ASSET_SIZE) throw new HttpError(413, '资产大小不能超过 100MB');
    const rawName = String(ctx.query.name || ctx.body?.name || 'asset.bin');
    const base = path.basename(rawName).replace(/[^\w.-]/g, '_').replace(/^\.+/, '') || 'asset.bin';
    const name = base.slice(0, 180); const aid = id('ast_');
    const dir = path.join(config.DATA_DIR, 'release-assets', repo.id, rel.id); fs.mkdirSync(dir, { recursive: true }); const dest = path.join(dir, `${aid}-${name}`); fs.writeFileSync(dest, buf);
    const contentType = 'application/octet-stream';
    store.run('INSERT INTO release_assets(id,release_id,name,content_type,size,path,created_at) VALUES(?,?,?,?,?,?,?)', aid, rel.id, name, contentType, buf.length, dest, now());
    return { status: 201, body: { id: aid, name, content_type: contentType, size: buf.length, browser_download_url: `${config.BASE_URL}/api/v1/assets/${aid}` } };
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/releases/assets/:assetId', (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write');
    const a = store.get('SELECT a.* FROM release_assets a JOIN releases r ON r.id=a.release_id WHERE a.id=? AND r.repo_id=?', ctx.params.assetId, repo.id);
    if (!a) throw new HttpError(404, '资产不存在');
    store.run('DELETE FROM release_assets WHERE id=?', a.id);
    try { fs.rmSync(a.path, { force: true }); } catch {}
    return { ok: true };
  });

  router.add('GET', '/api/v1/repos/:owner/:repo/wiki', (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); if (!repo.wiki_enabled) throw new HttpError(410, 'Wiki 已关闭'); return store.all('SELECT id,slug,title,updated_by,updated_at FROM wiki_pages WHERE repo_id=? ORDER BY title', repo.id); });
  router.add('GET', '/api/v1/repos/:owner/:repo/wiki/:slug', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); if (!repo.wiki_enabled) throw new HttpError(410, 'Wiki 已关闭');
    const slug = normalizeWikiSlug(ctx.params.slug);
    const p = store.get('SELECT * FROM wiki_pages WHERE repo_id=? AND slug=?', repo.id, slug); if (!p) throw new HttpError(404, '页面不存在');
    return { ...p, revisions: store.all('SELECT id,author_id,created_at FROM wiki_revisions WHERE page_id=? ORDER BY created_at DESC, rowid DESC', p.id) };
  });
  router.add('PUT', '/api/v1/repos/:owner/:repo/wiki/:slug', async (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write'); if (!repo.wiki_enabled) throw new HttpError(410, 'Wiki 已关闭');
    const baseSlug = normalizeWikiSlug(ctx.params.slug); const b = ctx.body || {};
    const titleProvided = b.title !== undefined && String(b.title).trim() !== '';
    let existing = store.get('SELECT * FROM wiki_pages WHERE repo_id=? AND slug=?', repo.id, baseSlug);
    const title = titleProvided ? String(b.title).trim().slice(0, 300) : (existing ? existing.title : baseSlug);
    let slug = baseSlug;
    if (existing && existing.title !== title) {
      const hash = crypto.createHash('sha256').update(`${baseSlug}\n${title}`).digest('hex');
      let attempt = 0; let candidate = `${baseSlug}-${hash.slice(0, 8)}`;
      while (true) {
        const other = store.get('SELECT * FROM wiki_pages WHERE repo_id=? AND slug=?', repo.id, candidate);
        if (!other || other.title === title) { slug = candidate; existing = other; break; }
        attempt += 1;
        candidate = attempt === 1 ? `${baseSlug}-${hash.slice(0, 12)}` : `${baseSlug}-${hash.slice(0, 8)}-${attempt}`;
      }
    }
    const content = String(b.content ?? (existing ? existing.content : '') ?? '');
    const sidebarPages = store.all('SELECT slug,title FROM wiki_pages WHERE repo_id=? AND slug<>?', repo.id, slug);
    sidebarPages.push({ slug, title });
    const sidebar = wikiSidebarContent(sidebarPages);
    const t = now();
    const files = [{ path: `${slug}.md`, content }, { path: '_Sidebar.md', content: sidebar }];
    await commitWikiFiles(repo, { message: `wiki: update ${title}`, files, user });
    let pageId = existing ? existing.id : id('wki_');
    store.transaction(() => {
      if (existing) store.run('UPDATE wiki_pages SET title=?, content=?, updated_by=?, updated_at=? WHERE id=?', title, content, user.id, t, existing.id);
      else store.run('INSERT INTO wiki_pages(id,repo_id,slug,title,content,updated_by,updated_at) VALUES(?,?,?,?,?,?,?)', pageId, repo.id, slug, title, content, user.id, t);
      store.run('INSERT INTO wiki_revisions(id,page_id,content,author_id,created_at) VALUES(?,?,?,?,?)', id('wrev_'), pageId, content, user.id, t);
    });
    const page = store.get('SELECT * FROM wiki_pages WHERE id=?', pageId);
    return { ...page, revisions: store.all('SELECT * FROM wiki_revisions WHERE page_id=? ORDER BY created_at DESC, rowid DESC', pageId) };
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/wiki/:slug', async (ctx) => {
    const user = requireUser(ctx.req); const repo = loadRepo(ctx.params, user, 'write'); if (!repo.wiki_enabled) throw new HttpError(410, 'Wiki 已关闭');
    const slug = normalizeWikiSlug(ctx.params.slug);
    const p = store.get('SELECT * FROM wiki_pages WHERE repo_id=? AND slug=?', repo.id, slug); if (!p) throw new HttpError(404, '页面不存在');
    const remaining = store.all('SELECT slug,title FROM wiki_pages WHERE repo_id=? AND id<>?', repo.id, p.id);
    await commitWikiFiles(repo, {
      message: `wiki: delete ${p.title}`,
      files: [{ path: `${p.slug}.md`, delete: true }, { path: '_Sidebar.md', content: wikiSidebarContent(remaining) }],
      user
    });
    store.run('DELETE FROM wiki_pages WHERE id=? AND repo_id=?', p.id, repo.id);
    return { ok: true, slug: p.slug };
  });
}

async function getAsset(assetId) {
  const a = store.get('SELECT a.*, r.repo_id AS repo_id FROM release_assets a JOIN releases r ON r.id=a.release_id WHERE a.id=?', assetId);
  if (!a) throw new HttpError(404, '资产不存在');
  store.run('UPDATE release_assets SET downloads=downloads+1 WHERE id=?', assetId);
  return a;
}
function getAssetRepo(assetId) {
  const row = store.get('SELECT r.repo_id FROM release_assets a JOIN releases r ON r.id=a.release_id WHERE a.id=?', assetId);
  return row ? row.repo_id : null;
}

module.exports = { register, getAsset, getAssetRepo, refreshOpenPulls, mergeReadiness, syncPullRefs, effectiveStatuses, latestReviews, normalizeWikiSlug, wikiGitDir };
