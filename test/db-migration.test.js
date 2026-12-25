'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { createIsolatedEnv } = require('./safe-env');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-db-test-'));
const dataDir = path.join(sandbox, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.VIBEGIT_DATA_DIR = dataDir;
process.env.VIBEGIT_DB_PATH = path.join(dataDir, 'test.db');
process.env.VIBEGIT_SECRET = 'test-db-secret-1234567890abcdefgh';
process.env.VIBEGIT_ADMIN_PASSWORD = 'db-test-admin-password';

test('SQLite 迁移、原子编号、嵌套事务与一致性备份', { timeout: 60000 }, async (t) => {
  const store = require('../src/db');
  t.after(() => { store.close(); fs.rmSync(sandbox, { recursive: true, force: true }); });

  const admin = store.ensureDefaultAdmin();
  assert(admin && admin.username === 'admin');
  assert.equal(store.ensureDefaultAdmin(), null, '第二个已有用户库不应重复初始化 admin');
  const u = store.get('SELECT * FROM users WHERE username=?', 'admin');
  assert(u && u.password_hash.startsWith('scrypt$'));
  assert.equal(u.password_hash.includes('admin123'), false);

  store.run("INSERT INTO repos(id,owner_id,owner_name,name,default_branch,created_at,updated_at) VALUES('r1',?, 'admin','counter-test','main','t','t')", u.id);
  const nums = [];
  for (let i = 0; i < 10; i++) nums.push(store.nextNumber('r1'));
  assert.equal(new Set(nums).size, 10);
  const before = store.get('SELECT next_number n FROM counters WHERE repo_id=?', 'r1').n;
  store.transaction(() => { store.transaction(() => store.run('INSERT INTO labels(id,repo_id,name) VALUES(?,?,?)', 'l-inner', 'r1', 'inner')); });
  assert.equal(store.get('SELECT next_number n FROM counters WHERE repo_id=?', 'r1').n, before, '事务内未取号不应改动计数器');

  const r1Before = store.get('SELECT COUNT(*) c FROM labels WHERE repo_id=?', 'r1').c;
  assert.throws(() => store.transaction(() => { store.run('INSERT INTO labels(id,repo_id,name) VALUES(?,?,?)', 'l-rb', 'r1', 'rb'); throw new Error('rollback'); }));
  assert.equal(store.get('SELECT COUNT(*) c FROM labels WHERE repo_id=?', 'r1').c, r1Before);
  assert(store.get("SELECT name FROM sqlite_master WHERE name='webhook_outbox'"), 'outbox 迁移表存在');
  assert(store.get("SELECT name FROM sqlite_master WHERE name='push_events'"), 'push_events 迁移表存在');
  const mode = fs.statSync(process.env.VIBEGIT_DB_PATH).mode & 0o777;
  assert.equal(mode, 0o600, '数据库文件权限必须为 0600');

  const childEnv = createIsolatedEnv(sandbox, { VIBEGIT_DATA_DIR: dataDir, VIBEGIT_DB_PATH: process.env.VIBEGIT_DB_PATH, VIBEGIT_SECRET: process.env.VIBEGIT_SECRET });
  const code = `const s=require(${JSON.stringify(path.join(__dirname, '..', 'src', 'db'))});const a=[];for(let i=0;i<40;i++)a.push(s.nextNumber('r1'));process.stdout.write(JSON.stringify(a));s.close();`;
  const children = [0, 1, 2, 3].map(() => new Promise((resolve, reject) => {
    const p = require('node:child_process').spawn(process.execPath, ['-e', code], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (c) => c === 0 ? resolve(JSON.parse(out)) : reject(new Error(`child exit ${c}: ${err}`)));
  }));
  const groups = await Promise.all(children);
  const all = groups.flat();
  assert.equal(new Set(all).size, 160, '4 进程并发取号不得出现重复编号');
  const countersNext = store.get('SELECT next_number n FROM counters WHERE repo_id=?', 'r1').n;
  assert(all.every((n) => n < countersNext));

  store.run('INSERT INTO labels(id,repo_id,name) VALUES(?,?,?)', 'l-backup', 'r1', 'backup-row');
  const backupDir = path.join(sandbox, 'backups', 'snap1');
  const { createBackup } = require('../src/backup');
  await createBackup(backupDir);
  const checkDb = new DatabaseSync(path.join(backupDir, 'vibegit.db'), { readOnly: true });
  assert.equal(checkDb.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(checkDb.prepare('SELECT COUNT(*) c FROM labels').get().c, store.get('SELECT COUNT(*) c FROM labels').c);
  checkDb.close();
});
