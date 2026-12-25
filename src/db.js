'use strict';
const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const config = require('./config');
const { now } = require('./util');

const db = new DatabaseSync(config.DB_PATH);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', avatar_color TEXT NOT NULL DEFAULT '#6e40c9',
  is_admin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE, scopes TEXT NOT NULL DEFAULT '["repo","user","workflow"]',
  last_used_at TEXT, expires_at TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tokens_hash ON tokens(token_hash);
CREATE TABLE IF NOT EXISTS ssh_keys (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, title TEXT NOT NULL,
  public_key TEXT NOT NULL, fingerprint TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS gpg_keys (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, armored_key TEXT NOT NULL,
  key_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '', owner_id TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS org_members (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member', PRIMARY KEY(org_id,user_id)
);
CREATE TABLE IF NOT EXISTS repos (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, owner_name TEXT NOT NULL COLLATE NOCASE,
  name TEXT NOT NULL COLLATE NOCASE, description TEXT NOT NULL DEFAULT '', private INTEGER NOT NULL DEFAULT 0,
  default_branch TEXT NOT NULL DEFAULT 'main', fork_of TEXT, template INTEGER NOT NULL DEFAULT 0,
  issues_enabled INTEGER NOT NULL DEFAULT 1, wiki_enabled INTEGER NOT NULL DEFAULT 1, lfs_enabled INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0, website TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(owner_name,name)
);
CREATE TABLE IF NOT EXISTS collaborators (
  repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'write', PRIMARY KEY(repo_id,user_id)
);
CREATE TABLE IF NOT EXISTS deploy_keys (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, title TEXT NOT NULL,
  public_key TEXT NOT NULL, read_only INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stars (repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL, PRIMARY KEY(repo_id,user_id));
CREATE TABLE IF NOT EXISTS watches (repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, ignored INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(repo_id,user_id));
CREATE TABLE IF NOT EXISTS topics (repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, topic TEXT NOT NULL, PRIMARY KEY(repo_id,topic));
CREATE TABLE IF NOT EXISTS branch_rules (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, pattern TEXT NOT NULL,
  require_pr INTEGER NOT NULL DEFAULT 0, required_approvals INTEGER NOT NULL DEFAULT 0, require_checks INTEGER NOT NULL DEFAULT 0,
  required_checks TEXT NOT NULL DEFAULT '[]', linear_history INTEGER NOT NULL DEFAULT 0,
  block_force_push INTEGER NOT NULL DEFAULT 1, block_deletion INTEGER NOT NULL DEFAULT 1, allow_direct_push INTEGER NOT NULL DEFAULT 1,
  bypass_admins INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, UNIQUE(repo_id,pattern)
);
CREATE TABLE IF NOT EXISTS counters (repo_id TEXT PRIMARY KEY REFERENCES repos(id) ON DELETE CASCADE, next_number INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS issues (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, number INTEGER NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', author_id TEXT, state TEXT NOT NULL DEFAULT 'open',
  labels TEXT NOT NULL DEFAULT '[]', assignees TEXT NOT NULL DEFAULT '[]', milestone_id TEXT REFERENCES milestones(id) ON DELETE SET NULL,
  locked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT, UNIQUE(repo_id,number)
);
CREATE TABLE IF NOT EXISTS labels (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '#6e40c9', description TEXT NOT NULL DEFAULT '', UNIQUE(repo_id,name));
CREATE TABLE IF NOT EXISTS milestones (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'open', due_on TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, target_type TEXT NOT NULL, target_id TEXT NOT NULL,
  author_id TEXT, body TEXT NOT NULL, path TEXT, line INTEGER, side TEXT, commit_sha TEXT, reply_to TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_comments_target ON comments(target_type,target_id);
CREATE TABLE IF NOT EXISTS pulls (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, number INTEGER NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', author_id TEXT, head_branch TEXT NOT NULL, base_branch TEXT NOT NULL,
  head_repo_id TEXT, head_sha TEXT NOT NULL DEFAULT '', base_sha TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT 'open',
  draft INTEGER NOT NULL DEFAULT 0, mergeable INTEGER, merge_method TEXT, merged_at TEXT, merged_by TEXT, merge_commit_sha TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT, UNIQUE(repo_id,number)
);
CREATE TABLE IF NOT EXISTS pull_reviews (
  id TEXT PRIMARY KEY, pull_id TEXT NOT NULL REFERENCES pulls(id) ON DELETE CASCADE, author_id TEXT,
  state TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', commit_sha TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS commit_statuses (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, sha TEXT NOT NULL, context TEXT NOT NULL,
  state TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', target_url TEXT NOT NULL DEFAULT '', author_id TEXT, created_at TEXT NOT NULL,
  UNIQUE(repo_id,sha,context)
);
CREATE TABLE IF NOT EXISTS check_runs (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, sha TEXT NOT NULL, name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued', conclusion TEXT, details TEXT NOT NULL DEFAULT '', started_at TEXT, completed_at TEXT, external_id TEXT
);
CREATE TABLE IF NOT EXISTS releases (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, tag_name TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT 'main', title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', draft INTEGER NOT NULL DEFAULT 0,
  prerelease INTEGER NOT NULL DEFAULT 0, author_id TEXT, created_at TEXT NOT NULL, UNIQUE(repo_id,tag_name)
);
CREATE TABLE IF NOT EXISTS release_assets (
  id TEXT PRIMARY KEY, release_id TEXT NOT NULL REFERENCES releases(id) ON DELETE CASCADE, name TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/octet-stream', size INTEGER NOT NULL, path TEXT NOT NULL, downloads INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, url TEXT NOT NULL, secret TEXT NOT NULL DEFAULT '',
  events TEXT NOT NULL DEFAULT '["push"]', active INTEGER NOT NULL DEFAULT 1, content_type TEXT NOT NULL DEFAULT 'json', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE, event TEXT NOT NULL, status_code INTEGER, response TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS wiki_pages (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, slug TEXT NOT NULL, title TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '', updated_by TEXT, updated_at TEXT NOT NULL, UNIQUE(repo_id,slug)
);
CREATE TABLE IF NOT EXISTS wiki_revisions (id TEXT PRIMARY KEY, page_id TEXT NOT NULL REFERENCES wiki_pages(id) ON DELETE CASCADE, content TEXT NOT NULL, author_id TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, repo_id TEXT REFERENCES repos(id) ON DELETE CASCADE, type TEXT NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', read_at TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, workflow_name TEXT NOT NULL, workflow_path TEXT NOT NULL,
  sha TEXT NOT NULL, branch TEXT NOT NULL DEFAULT '', event TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', conclusion TEXT,
  triggered_by TEXT, logs TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT
);
CREATE TABLE IF NOT EXISTS workflow_artifacts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE, name TEXT NOT NULL, path TEXT NOT NULL, size INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lfs_objects (repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, oid TEXT NOT NULL, size INTEGER NOT NULL, path TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(repo_id,oid));
CREATE TABLE IF NOT EXISTS vibe_sessions (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, name TEXT NOT NULL, agent TEXT NOT NULL DEFAULT 'codex',
  model TEXT NOT NULL DEFAULT '', goal TEXT NOT NULL DEFAULT '', spec TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'active',
  base_branch TEXT NOT NULL DEFAULT 'main', base_sha TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', parent_session_id TEXT,
  created_by TEXT, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS vibe_events (
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES vibe_sessions(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
  type TEXT NOT NULL, role TEXT NOT NULL DEFAULT '', content TEXT NOT NULL DEFAULT '', metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vibe_events_session ON vibe_events(session_id,seq);
CREATE TABLE IF NOT EXISTS checkpoints (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, session_id TEXT REFERENCES vibe_sessions(id) ON DELETE SET NULL,
  label TEXT NOT NULL DEFAULT '', commit_sha TEXT NOT NULL, parent_sha TEXT, branch TEXT NOT NULL DEFAULT '', author TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '', risk TEXT NOT NULL DEFAULT '{}', auto INTEGER NOT NULL DEFAULT 0, metadata TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, session_id TEXT REFERENCES vibe_sessions(id) ON DELETE SET NULL,
  name TEXT NOT NULL, task TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL, base_sha TEXT NOT NULL, head_sha TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'working', progress INTEGER NOT NULL DEFAULT 0, worktree_path TEXT NOT NULL DEFAULT '', metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(repo_id,name)
);
CREATE TABLE IF NOT EXISTS merge_queue (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, pull_number INTEGER, branch TEXT NOT NULL,
  target_branch TEXT NOT NULL, session_id TEXT, position INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
  result TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS provenance (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, commit_sha TEXT NOT NULL, session_id TEXT,
  agent TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '', prompt_hash TEXT NOT NULL DEFAULT '', lines_added INTEGER NOT NULL DEFAULT 0,
  lines_deleted INTEGER NOT NULL DEFAULT 0, files TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, UNIQUE(repo_id,commit_sha)
);
CREATE TABLE IF NOT EXISTS api_idempotency (key TEXT PRIMARY KEY, user_id TEXT, response TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reactions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, target_type TEXT NOT NULL, target_id TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(user_id,target_type,target_id,content));
CREATE TABLE IF NOT EXISTS pull_reviewers (pull_id TEXT NOT NULL REFERENCES pulls(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, requested_by TEXT, created_at TEXT NOT NULL, PRIMARY KEY(pull_id,user_id));
CREATE TABLE IF NOT EXISTS issue_events (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, issue_id TEXT NOT NULL, actor_id TEXT, type TEXT NOT NULL, data TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lfs_locks (id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE, path TEXT NOT NULL, owner_id TEXT NOT NULL, locked_at TEXT NOT NULL, UNIQUE(repo_id,path));
`);

require('./migrations').runMigrations(db, config.DB_PATH);

const stmtCache = new Map();
function stmt(sql) {
  if (!stmtCache.has(sql)) stmtCache.set(sql, db.prepare(sql));
  return stmtCache.get(sql);
}
const run = (sql, ...params) => stmt(sql).run(...params);
const get = (sql, ...params) => stmt(sql).get(...params);
const all = (sql, ...params) => stmt(sql).all(...params);
let txDepth = 0;
let closed = false;
function transaction(fn) {
  if (txDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  txDepth++;
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  finally { txDepth--; }
}
function nextNumber(repoId) {
  return get('INSERT INTO counters(repo_id,next_number) VALUES(?,2) ON CONFLICT(repo_id) DO UPDATE SET next_number=counters.next_number+1 RETURNING next_number-1 AS n', repoId).n;
}
function close() { if (!closed) { closed = true; try { db.close(); } catch {} } }

function ensureDefaultAdmin(passwordOverride) {
  const existing = get('SELECT id FROM users WHERE username=?', 'admin') || get('SELECT id FROM users LIMIT 1');
  if (existing) return null;
  const provided = passwordOverride || process.env.VIBEGIT_ADMIN_PASSWORD;
  const password = provided || crypto.randomBytes(18).toString('base64url');
  if (password.length < 12) throw new Error('VIBEGIT_ADMIN_PASSWORD 长度至少为 12 位');
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  const t = now();
  run('INSERT OR IGNORE INTO users(id,username,password_hash,display_name,is_admin,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', 'usr_admin', 'admin', `scrypt$${salt}$${hash}`, 'Administrator', 1, t, t);
  return { username: 'admin', password, generated: !provided };
}

module.exports = { db, run, get, all, transaction, nextNumber, close, ensureDefaultAdmin };
