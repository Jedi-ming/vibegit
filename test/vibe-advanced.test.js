'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFileSync, spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { createIsolatedEnv } = require('./safe-env');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vg.js');
const BRIDGE = path.join(ROOT, 'bin', 'vg-ssh.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function freePort() { return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); }

test('远端脏快照、Deploy Key、保护旁路、在线备份与审计闭环', { timeout: 180000 }, async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-adv-'));
  const port = await freePort(); const base = `http://127.0.0.1:${port}`;
  const backupDir = path.join(sandbox, 'backups');
  const cliConfig = path.join(sandbox, 'cli.json');
  const env = createIsolatedEnv(sandbox, {
    VIBEGIT_DATA_DIR: path.join(sandbox, 'data'), VIBEGIT_DB_PATH: path.join(sandbox, 'data', 'app.db'),
    VIBEGIT_PORT: String(port), VIBEGIT_BASE_URL: base, VIBEGIT_BACKUP_DIR: backupDir,
    VIBEGIT_SECRET: 'advanced-suite-secret-0123456789abcdef', VIBEGIT_ADMIN_PASSWORD: 'advanced-admin-pass', VIBEGIT_CONFIG: cliConfig
  });
  const server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; server.stdout.on('data', (d) => { logs += d; }); server.stderr.on('data', (d) => { logs += d; });
  t.after(async () => { if (server.exitCode === null) { server.kill('SIGTERM'); await Promise.race([new Promise((r) => server.once('exit', r)), sleep(3000)]); if (server.exitCode === null) server.kill('SIGKILL'); } fs.rmSync(sandbox, { recursive: true, force: true }); });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/healthz')).ok) break; } catch {} await sleep(100); }

  let token = '';
  async function req(method, p, body, tk = token) {
    const headers = {}; if (tk) headers.Authorization = `Bearer ${tk}`;
    if (body !== undefined && !Buffer.isBuffer(body)) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
    const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data, text };
  }
  async function ok(method, p, body, tk) { const r = await req(method, p, body, tk); assert(r.status < 300, `${method} ${p} -> ${r.status} ${r.text}\nSERVER LOG:\n${logs.slice(-2000)}`); return r.data; }
  function run(cmd, args, cwd, extraEnv = {}, allowFail = false) {
    const r = spawnSync(cmd, args, { cwd, env: createIsolatedEnv(sandbox, { ...env, ...extraEnv, VIBEGIT_CONFIG: cliConfig, VIBEGIT_URL: base }), encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (!allowFail && r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr}`);
    return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  }

  token = (await ok('POST', '/api/v1/auth/login', { username: 'admin', password: 'advanced-admin-pass' }, null)).token;
  run(process.execPath, [BIN, 'auth', 'login', '--url', base, '--username', 'admin', '--password', 'advanced-admin-pass']);

  await t.test('本地脏快照 --push 上传远端、不碰 index、可恢复到新分支', async () => {
    await ok('POST', '/api/v1/user/repos', { name: 'cp-host', auto_init: true });
    const local = path.join(sandbox, 'local-cp');
    run(process.execPath, [BIN, 'clone', 'admin/cp-host', local]);
    fs.writeFileSync(path.join(local, 'README.md'), '# modified dirty locally\n');
    fs.writeFileSync(path.join(local, 'untracked-note.md'), 'untracked local draft\n');
    run('git', ['add', 'README.md'], local);
    const indexBefore = run('git', ['ls-files', '--stage'], local).stdout;
    const headBefore = run('git', ['rev-parse', 'HEAD'], local).stdout.trim();

    const out = run(process.execPath, [BIN, 'checkpoint', 'create', '--push', '--label', 'remote dirty snapshot'], local, { VIBEGIT_TOKEN: token });
    const result = JSON.parse(out.stdout);
    assert(result.dirty_snapshot && result.real_index_untouched);
    assert(result.remote && result.remote.commit_sha, `应有远端检查点: ${out.stdout}`);
    assert.equal(run('git', ['ls-files', '--stage'], local).stdout, indexBefore, '真实 index 不得改变');
    assert.equal(run('git', ['rev-parse', 'HEAD'], local).stdout.trim(), headBefore, 'HEAD 不得移动');
    assert.equal(run('git', ['show', `${result.remote.commit_sha}:untracked-note.md`], local).stdout, 'untracked local draft\n');

    const refs = await ok('GET', '/api/v1/repos/admin/cp-host/git/refs');
    assert(!refs.items.some((r) => r.ref.startsWith('refs/vibe-upload/')), '上传暂存 ref 登记后必须清理');
    assert(refs.items.some((r) => r.ref === result.remote.metadata.ref && r.sha === result.remote.commit_sha), '检查点 ref 必须持久锚定提交');

    const restored = await ok('POST', `/api/v1/repos/admin/cp-host/vibe/checkpoints/${result.remote.id}/restore`, { mode: 'new-branch', new_branch: 'restored-dirty-check' });
    assert.equal(restored.sha, result.remote.commit_sha);
    const blob = await ok('GET', `/api/v1/repos/admin/cp-host/git/blob?path=README.md&ref=${encodeURIComponent(restored.branch)}`);
    assert(blob.text.includes('modified dirty locally'));
    const lsRemote = run('git', ['ls-remote', `${base}/admin/cp-host.git`], local).stdout;
    assert(!lsRemote.includes('refs/vibe/'), '对外 upload-pack 不广播内部 refs/vibe');
  });

  await t.test('Deploy Key 权限、真实 pack 推送与 authorized_keys 格式', async () => {
    const kdir = path.join(sandbox, 'dk-keys'); fs.mkdirSync(kdir);
    run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', path.join(kdir, 'ro')]);
    run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', path.join(kdir, 'rw')]);
    const roPub = fs.readFileSync(path.join(kdir, 'ro.pub'), 'utf8').trim();
    const rwPub = fs.readFileSync(path.join(kdir, 'rw.pub'), 'utf8').trim();
    const roKey = await ok('POST', '/api/v1/repos/admin/cp-host/deploy-keys', { title: 'ro', public_key: roPub, read_only: true });
    const roId = roKey.id || roKey.body?.id;
    const rwKey = await ok('POST', '/api/v1/repos/admin/cp-host/deploy-keys', { title: 'rw', public_key: rwPub, read_only: false });
    const rwId = rwKey.id || rwKey.body?.id;

    const dkEnv = createIsolatedEnv(sandbox, { ...env, SSH_ORIGINAL_COMMAND: "git-receive-pack '/admin/cp-host.git'" });
    const roPush = spawnSync(process.execPath, [BRIDGE, `--deploy-key=${roId}`], { env: dkEnv, input: '0000', encoding: 'utf8' });
    assert.equal(roPush.status, 128, '只读 Deploy Key 推送必须拒绝');
    const roFetch = spawnSync(process.execPath, [BRIDGE, `--deploy-key=${roId}`], { env: { ...dkEnv, SSH_ORIGINAL_COMMAND: "git-upload-pack '/admin/cp-host.git'" }, input: '0000', encoding: 'utf8' });
    assert.equal(roFetch.status, 0, `只读 Deploy Key 拉取应允许: ${roFetch.stderr}`);

    const roWrap = path.join(sandbox, 'dk-rw-push.sh');
    fs.writeFileSync(roWrap, `#!/bin/sh\nexport SSH_ORIGINAL_COMMAND="git-receive-pack '/admin/cp-host.git'"\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(BRIDGE)} --deploy-key=${rwId}\n`, { mode: 0o755 });
    fs.chmodSync(roWrap, 0o755);
    const work = path.join(sandbox, 'dk-work');
    run('git', ['clone', `${base}/admin/cp-host.git`, work]);
    fs.writeFileSync(path.join(work, 'deploy.txt'), 'deploy key rw push\n');
    run('git', ['add', 'deploy.txt'], work); run('git', ['-c', 'user.name=DK', '-c', 'user.email=dk@local', 'commit', '-m', 'deploy key commit'], work);
    const pushRes = run('git', ['push', `--receive-pack=${roWrap}`, path.join(sandbox, 'data', 'repos', 'admin', 'cp-host.git'), 'HEAD:refs/heads/deploy-key-branch'], work);
    assert(pushRes.code === 0);
    await ok('GET', '/api/v1/repos/admin/cp-host/branches/deploy-key-branch');

    const auth = await fetch(`${base}/api/v1/admin/ssh-authorized-keys`, { headers: { Authorization: `Bearer ${token}` } });
    const text = await auth.text();
    assert(text.includes('--deploy-key=') && text.includes('\\\"'), `authorized_keys 内层引号需转义: ${text.slice(0, 180)}`);
    for (const line of text.trim().split('\n').filter(Boolean)) {
      const m = line.match(/^command="((?:[^"\\]|\\.)*)",/);
      assert(m, `authorized_keys command 引号结构不合法: ${line.slice(0, 100)}`);
      assert(m[1].replace(/\\"/g, '"').includes('vg-ssh.js'));
    }
  });

  await t.test('审批规则拦截直改 refs、保护分支回滚与 safety 分支保护', async () => {
    const slug = 'admin/cp-host';
    await ok('POST', `/api/v1/repos/${slug}/branches`, { name: 'guarded', from: 'main' });
    await ok('POST', `/api/v1/repos/${slug}/branches`, { name: 'other-source', from: 'main' });
    await ok('PUT', `/api/v1/repos/${slug}/contents/other.txt`, { content: 'other\n', branch: 'other-source', message: 'other' });
    const cp = await ok('POST', `/api/v1/repos/${slug}/vibe/checkpoints`, { branch: 'guarded', label: 'guard base' });
    await ok('PUT', `/api/v1/repos/${slug}/contents/after-cp.txt`, { content: 'later\n', branch: 'guarded', message: 'later' });
    const laterSha = (await ok('GET', `/api/v1/repos/${slug}/branches/guarded`)).sha;
    await ok('POST', `/api/v1/repos/${slug}/rules`, { pattern: 'guarded', require_pr: false, allow_direct_push: true, required_approvals: 1, bypass_admins: false, block_force_push: true, block_deletion: true });
    const other = await ok('GET', `/api/v1/repos/${slug}/branches/other-source`);
    const patchRef = await req('PATCH', `/api/v1/repos/${slug}/git/refs`, { ref: 'refs/heads/guarded', sha: other.sha, force: true });
    assert(patchRef.status >= 400 && patchRef.status < 500, `required_approvals 不得被直接 update-ref 绕过: ${patchRef.status}`);
    assert.equal((await ok('GET', `/api/v1/repos/${slug}/branches/guarded`)).sha, laterSha);
    const rw = await req('POST', `/api/v1/repos/${slug}/vibe/checkpoints/${cp.id}/restore`, { target_branch: 'guarded' });
    assert(rw.status >= 400 && rw.status < 500, '受保护分支回滚不得绕过规则直写');
    assert.equal((await ok('GET', `/api/v1/repos/${slug}/branches/guarded`)).sha, laterSha);
    const safeRw = await ok('POST', `/api/v1/repos/${slug}/vibe/checkpoints/${cp.id}/restore`, { target_branch: 'guarded', mode: 'new-branch', new_branch: 'guard-rewind-inspect' });
    assert(safeRw.sha === cp.commit_sha);
  });

  await t.test('在线一致性备份与审计日志权限', async () => {
    const other = await ok('POST', '/api/v1/auth/register', { username: 'plainuser', password: 'plain-pass-123456' }, null);
    assert.equal((await req('GET', '/api/v1/admin/audit-logs', undefined, other.token)).status, 403);
    assert.equal((await req('POST', '/api/v1/admin/backup', { path: '/tmp/evil' }, other.token)).status, 403);

    const bk = await ok('POST', '/api/v1/admin/backup', { path: '/tmp/should-be-ignored' });
    assert(bk.path.startsWith(backupDir + path.sep), '备份目录必须由服务端配置决定');
    const snap = new DatabaseSync(path.join(bk.path, 'vibegit.db'), { readOnly: true });
    assert.equal(snap.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    assert(snap.prepare('SELECT COUNT(*) c FROM repos').get().c >= 1);
    snap.close();

    const logsRes = await ok('GET', '/api/v1/admin/audit-logs?limit=100');
    assert(Array.isArray(logsRes) && logsRes.some((x) => String(x.action).includes('/contents')) && logsRes.some((x) => x.action === 'admin.backup'));
    const fkCheck = new DatabaseSync(path.join(sandbox, 'data', 'app.db'), { readOnly: true }).prepare('PRAGMA foreign_key_check').all();
    assert.deepEqual(fkCheck, []);
  });
});
