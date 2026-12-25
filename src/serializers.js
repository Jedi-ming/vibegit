'use strict';
const store = require('./db');
const { jsonParse, HttpError } = require('./util');
const { requireRepo, publicUser } = require('./auth');

function loadRepo(params, user, minimum = 'read') {
  const repo = store.get('SELECT * FROM repos WHERE lower(owner_name)=lower(?) AND lower(name)=lower(?)', params.owner, params.repo);
  if (!repo) throw new HttpError(404, '仓库不存在');
  requireRepo(repo, user, minimum);
  return repo;
}
function issueJson(i) {
  if (!i) return null;
  const u = i.author_id ? store.get('SELECT * FROM users WHERE id=?', i.author_id) : null;
  const labels = jsonParse(i.labels, []);
  const assignees = jsonParse(i.assignees, []);
  const milestone = i.milestone_id ? store.get('SELECT * FROM milestones WHERE id=?', i.milestone_id) : null;
  return {
    ...i,
    labels: Array.isArray(labels) ? labels : [],
    assignees: Array.isArray(assignees) ? assignees : [],
    milestone: milestone || null,
    locked: !!i.locked,
    user: publicUser(u),
    comments_count: store.get("SELECT COUNT(*) AS c FROM comments WHERE target_type='issue' AND target_id=?", i.id).c
  };
}
function latestReviews(pullId) {
  const rows = store.all('SELECT *, rowid AS _rowid FROM pull_reviews WHERE pull_id=? ORDER BY created_at DESC, rowid DESC', pullId);
  const seen = new Map();
  for (const r of rows) {
    if (r.author_id && !seen.has(r.author_id)) seen.set(r.author_id, r);
  }
  return [...seen.values()];
}
function pullJson(p) {
  if (!p) return null;
  const u = p.author_id ? store.get('SELECT * FROM users WHERE id=?', p.author_id) : null;
  const approvals = latestReviews(p.id).filter((r) => r.state === 'APPROVED' && r.commit_sha === p.head_sha && r.author_id !== p.author_id).length;
  return {
    ...p,
    draft: !!p.draft,
    user: publicUser(u),
    approvals,
    reviews: store.all('SELECT * FROM pull_reviews WHERE pull_id=? ORDER BY created_at, rowid', p.id),
    reviewers: store.all('SELECT u.username FROM pull_reviewers r JOIN users u ON u.id=r.user_id WHERE r.pull_id=?', p.id).map((r) => r.username)
  };
}
function releaseJson(r) {
  if (!r) return null;
  const assets = store.all('SELECT id,name,content_type,size,downloads,created_at FROM release_assets WHERE release_id=?', r.id);
  return { ...r, draft: !!r.draft, prerelease: !!r.prerelease, assets };
}
function pagination(query) {
  const perPage = Math.min(Math.max(Number(query.per_page || query.limit) || 30, 1), 100);
  const page = Math.max(Number(query.page) || 1, 1);
  return { limit: perPage, offset: (page - 1) * perPage, page, per_page: perPage };
}
module.exports = { loadRepo, issueJson, pullJson, releaseJson, pagination };
