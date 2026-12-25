'use strict';
const fs = require('node:fs');

function ensureColumn(db, table, column, definition) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function runMigrations(db, dbPath) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY, user_id TEXT, repo_id TEXT, action TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '{}', ip TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_repo_time ON audit_logs(repo_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS webhook_outbox (
      id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
      event TEXT NOT NULL, delivery_id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT NOT NULL, locked_until TEXT, last_status INTEGER, last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_outbox_due ON webhook_outbox(status, next_attempt_at);
    CREATE TABLE IF NOT EXISTS push_events (
      id TEXT PRIMARY KEY, event_key TEXT NOT NULL UNIQUE, repo_id TEXT NOT NULL,
      actor_name TEXT NOT NULL DEFAULT '', changes_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, processed_at TEXT, last_error TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_push_events_status ON push_events(status, created_at);
    CREATE INDEX IF NOT EXISTS idx_check_runs_repo_sha ON check_runs(repo_id, sha);
    CREATE INDEX IF NOT EXISTS idx_deliveries_webhook ON deliveries(webhook_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id, read_at, created_at DESC);
  `);
  ensureColumn(db, 'tokens', 'kind', "TEXT NOT NULL DEFAULT 'pat'");
  ensureColumn(db, 'repos', 'status', "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn(db, 'workflow_runs', 'lease_until', 'TEXT');
  ensureColumn(db, 'workflow_runs', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'workflow_runs', 'cancel_requested', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'workflow_runs', 'dedupe_key', 'TEXT');
  ensureColumn(db, 'merge_queue', 'expected_sha', 'TEXT');
  ensureColumn(db, 'merge_queue', 'base_sha', 'TEXT');
  ensureColumn(db, 'merge_queue', 'lease_until', 'TEXT');
  ensureColumn(db, 'agents', 'pid', 'INTEGER');
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_dedupe ON workflow_runs(repo_id, dedupe_key) WHERE dedupe_key IS NOT NULL;`);
  try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_vibe_event_seq ON vibe_events(session_id, seq);'); } catch {}
  try { db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_checkpoint_session_commit ON checkpoints(repo_id, session_id, commit_sha) WHERE session_id IS NOT NULL;'); } catch {}
  try { fs.chmodSync(dbPath, 0o600); } catch {}
  db.exec('PRAGMA user_version = 2');
}

module.exports = { runMigrations };
