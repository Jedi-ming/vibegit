'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const zlib = require('node:zlib');
const { createIsolatedEnv } = require('./safe-env');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-git-kernel-'));
const env = createIsolatedEnv(sandbox, { VIBEGIT_DATA_DIR: path.join(sandbox, 'data'), VIBEGIT_DB_PATH: path.join(sandbox, 'data', 'git.db'), VIBEGIT_SECRET: 'git-kernel-secret-0123456789abcdef' });
for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v;
process.env.VIBEGIT_BASE_URL = 'http://127.0.0.1:1';

function git(cwd, args, opts = {}) {
  const e = createIsolatedEnv(sandbox, opts.env || {});
  try { return { code: 0, stdout: execFileSync('git', args, { cwd, env: e, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }), stderr: '' }; }
  catch (err) { if (opts.allowFail) return { code: err.status || 1, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; throw err; }
}

test('Git 内核原子性、锁、冲突清理、notes 与归档边界', { timeout: 120000 }, async (t) => {
  const store = require('../src/db');
  const gitMod = require('../src/git');
  t.after(() => { store.close(); fs.rmSync(sandbox, { recursive: true, force: true }); });
  const now = new Date().toISOString();
  store.run('INSERT INTO users(id,username,password_hash,created_at,updated_at) VALUES(?,?,?,?,?)', 'u1', 'admin', 'x', now, now);
  const repo = { id: 'kr1', owner_id: 'u1', owner_name: 'admin', name: 'kernel', default_branch: 'main', private: 0, created_at: now, updated_at: now };
  store.run('INSERT INTO repos(id,owner_id,owner_name,name,default_branch,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', repo.id, repo.owner_id, repo.owner_name, repo.name, 'main', now, now);
  await gitMod.initRepo(repo, 'main');
  await gitMod.commitFiles(repo, { branch: 'main', message: 'initial', files: [{ path: 'a.txt', content: 'l1\nl2\n' }, { path: '.gitignore', content: '*.log\n' }], authorName: 'A', authorEmail: 'a@t' });
  const firstCommitSha = await gitMod.resolveCommit(repo, 'refs/heads/main');
  await gitMod.commitFiles(repo, { branch: 'main', message: 'second', files: [{ path: 'a.txt', content: 'l1\nl2\nl3\n' }], authorName: 'B', authorEmail: 'b@t' });

  let active = 0, maxActive = 0;
  await Promise.all(Array.from({ length: 12 }, (_, i) => gitMod.withRepoLock('unit-lock', async () => { active++; maxActive = Math.max(maxActive, active); await new Promise((r) => setTimeout(r, 10)); active--; return i; })));
  assert.equal(maxActive, 1);

  const tipMain = await gitMod.resolveCommit(repo, 'refs/heads/main');
  const races = await Promise.allSettled(Array.from({ length: 6 }, () => gitMod.createBranch(repo, 'race/one', tipMain)));
  assert.equal(races.filter((r) => r.status === 'fulfilled').length, 1, '原子 update-ref ZERO 保证同名并发只有一个成功');
  assert.equal(races.filter((r) => r.status === 'rejected' && r.reason.status === 409).length, 5);

  assert.throws(() => require('../src/util').assertRelativePath('a/../.GIT/hooks/pre-commit'));
  const rootBranch = await gitMod.resolveCommit(repo, 'refs/heads/main');
  const commitRes = await gitMod.commitFiles(repo, { branch: 'main', message: 'fourth', files: [{ path: 'a.txt', content: 'l1\nl2\nl3\nl4\n' }], expectedHead: firstCommitSha, actorUsername: 'admin' }).catch((e) => e);
  assert(commitRes instanceof Error && commitRes.status === 409, `过期 expectedHead 应返回409，实际 ${commitRes.message || commitRes.sha}`);

  await gitMod.createBranch(repo, 'conflict/head', rootBranch);
  await gitMod.commitFiles(repo, { branch: 'conflict/head', message: 'head side', files: [{ path: 'a.txt', content: 'head version\n' }], actorUsername: 'admin' });
  await gitMod.commitFiles(repo, { branch: 'main', message: 'main side', files: [{ path: 'a.txt', content: 'main version\n' }], actorUsername: 'admin' });
  const baseBefore = await gitMod.resolveCommit(repo, 'refs/heads/main');
  await assert.rejects(gitMod.mergeBranches(repo, { headBranch: 'conflict/head', baseBranch: 'main', method: 'squash' }));
  assert.equal(await gitMod.resolveCommit(repo, 'refs/heads/main'), baseBefore, '冲突 squash 绝不能移动 base 分支');

  const cleanBase = await gitMod.resolveCommit(repo, 'refs/heads/main');
  await gitMod.createBranch(repo, 'clean/head', cleanBase);
  await gitMod.commitFiles(repo, { branch: 'clean/head', message: 'clean extra', files: [{ path: 'extra.txt', content: 'extra\n' }], actorUsername: 'admin' });
  let preparedAt = null;
  await gitMod.mergeBranches(repo, { headBranch: 'clean/head', baseBranch: 'main', method: 'squash', internalAuthorized: true, pushUser: 'admin', onPrepared: (sha) => { preparedAt = sha; } });
  assert(preparedAt && /^[0-9a-f]{40}$/.test(preparedAt));
  assert.equal(await gitMod.resolveCommit(repo, 'refs/heads/main'), preparedAt);

  await gitMod.setNote(repo, preparedAt, 'note-one', 'refs/notes/team');
  const noteRefs = await gitMod.allRefs(repo);
  assert(noteRefs.some((r) => r.ref === 'refs/notes/team'), 'setNote 支持 refs/notes/... 全引用');
  assert(!noteRefs.some((r) => r.ref.includes('refs/notes/refs/notes/')), '不能生成双重嵌套 notes ref');

  const blameLines = await gitMod.blame(repo, 'main', 'a.txt');
  assert.equal(blameLines.length, 1);
  assert.equal(blameLines[0].line, 'main version');

  const tgz = await gitMod.archive(repo, 'main', 'tar.gz');
  assert(zlib.gunzipSync(tgz.buffer).toString('latin1').includes('a.txt'));
  const zip = await gitMod.archive(repo, 'main', 'zip');
  assert.equal(zip.buffer.subarray(0, 2).toString('latin1'), 'PK');

  const hookDir = path.join(gitMod.repoDir(repo), 'hooks');
  for (const f of ['pre-receive', 'post-receive']) {
    assert.equal(fs.statSync(path.join(hookDir, f)).mode & 0o077, 0, `hook ${f} 权限应仅属主可读写执行`);
    assert(!fs.readFileSync(path.join(hookDir, f), 'utf8').includes(process.env.VIBEGIT_SECRET), 'hook 文件不得写入明文 SECRET');
  }

  const work = path.join(sandbox, 'push-test');
  git(sandbox, ['clone', gitMod.repoDir(repo), work]);
  git(work, ['config', 'user.name', 'Tester']); git(work, ['config', 'user.email', 'tester@local']);
  const delDefault = git(work, ['push', 'origin', ':main'], { allowFail: true });
  assert.notEqual(delDefault.code, 0, 'push 删除默认分支必须被 hook 拒绝');
  const fakeVibe = git(work, ['push', 'origin', `${tipMain}:refs/vibe/forged/test`], { allowFail: true });
  assert.notEqual(fakeVibe.code, 0, '外部 push 不得伪造 refs/vibe 内部检查点命名空间');
  const uploadRefPush = git(work, ['push', 'origin', `${tipMain}:refs/vibe-upload/admin/test-1`], { allowFail: true });
  assert.equal(uploadRefPush.code, 0, `授权上传 refs/vibe-upload 不应被 hideRefs 拒绝: ${uploadRefPush.stderr}`);
  git(work, ['checkout', '-b', 'unprotected-local']);
  fs.writeFileSync(path.join(work, 'ok.txt'), 'ok\n'); git(work, ['add', 'ok.txt']); git(work, ['commit', '-m', 'ok']);
  const okPush = git(work, ['push', 'origin', 'unprotected-local'], { allowFail: true });
  assert.equal(okPush.code, 0, `即使后台 HTTP 回调不可达，非保护分支 push 也应成功: ${okPush.stderr}`);
});
