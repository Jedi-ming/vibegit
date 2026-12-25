'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { createIsolatedEnv } = require('./safe-env');

const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function freePort() { return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); }

test('安全与越权攻击面回归', { timeout: 240000 }, async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-security-'));
  const port = await freePort(); const base = `http://127.0.0.1:${port}`;
  const secret = 'security-suite-internal-secret-0123456789abcdef';
  const adminPass = 'security-admin-password-123';
  const env = createIsolatedEnv(sandbox, {
    VIBEGIT_DATA_DIR: path.join(sandbox, 'data'), VIBEGIT_DB_PATH: path.join(sandbox, 'data', 'db.sqlite'),
    VIBEGIT_PORT: String(port), VIBEGIT_BASE_URL: base, VIBEGIT_SECRET: secret, VIBEGIT_ADMIN_PASSWORD: adminPass
  });
  fs.writeFileSync(path.join(sandbox, '.gitconfig'), '[credential]\n\thelper = osxkeychain\n');

  let server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = ''; server.stdout.on('data', (d) => { logs += d.toString(); }); server.stderr.on('data', (d) => { logs += d.toString(); });
  const stopServer = async () => {
    if (!server || server.exitCode !== null) return;
    server.kill('SIGTERM');
    await Promise.race([new Promise((r) => server.once('exit', r)), sleep(3000)]);
    if (server.exitCode === null) server.kill('SIGKILL');
  };
  t.after(async () => { await stopServer(); fs.rmSync(sandbox, { recursive: true, force: true }); });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/healthz')).ok) break; } catch {} await sleep(100); }

  let adminToken = '';
  async function req(method, p, body, token = adminToken) {
    const headers = {}; if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined && !Buffer.isBuffer(body)) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
    const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data, headers: r.headers, text };
  }
  async function ok(method, p, body, token) { const r = await req(method, p, body, token); assert(r.status < 300, `${method} ${p} -> ${r.status} ${r.text}`); return r.data; }
  const rejected = async (method, p, body, token, label) => {
    const r = await req(method, p, body, token);
    assert(r.status >= 400 && r.status < 500, `${label || method + ' ' + p} 应返回4xx拒绝，实际 ${r.status}: ${r.text}`);
    return r;
  };

  await t.test('随机密钥文件与 hook 不内嵌密钥', async () => {
    const secretFile = path.join(sandbox, 'data', 'secret.key');
    assert.equal(fs.existsSync(secretFile), true, '有效密钥同步到0600密钥文件供hook读取');
    assert.equal(fs.statSync(secretFile).mode & 0o077, 0);
    assert(!logs.includes(secret), '日志不得打印内部 SECRET');
    assert(!logs.includes(adminPass), '日志不得打印环境变量传入的明文管理员密码');
    const adminLogin = await ok('POST', '/api/v1/auth/login', { username: 'admin', password: adminPass }, null);
    adminToken = adminLogin.token;
    const repo = await ok('POST', '/api/v1/user/repos', { name: 'sec-app', private: false });
    for (const h of ['pre-receive', 'post-receive']) {
      const content = fs.readFileSync(path.join(sandbox, 'data', 'repos', 'admin', 'sec-app.git', 'hooks', h), 'utf8');
      assert(!content.includes(secret), `hook ${h} 不得内嵌明文 SECRET`);
    }
    assert(repo.clone_url.startsWith(base));
  });

  await t.test('恶意 Host、双重编码路径和错误后不崩溃', async () => {
    const rawHost = await new Promise((resolve, reject) => {
      const net = require('node:net'); const sock = net.connect(port, '127.0.0.1', () => sock.write('GET /healthz HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n'));
      let data = ''; sock.on('data', (d) => { data += d; }); sock.on('end', () => resolve(data)); sock.on('error', reject); setTimeout(() => { sock.destroy(); resolve(data); }, 3000);
    });
    assert(rawHost.startsWith('HTTP/1.1 400'), `非法 Host 应返回400，实际 ${rawHost.slice(0, 80)}`);
    assert.equal((await fetch(base + '/healthz')).status, 200);
    await rejected('GET', '/api/v1/repos/admin/sec-app/contents/src%252Fsecret.js', undefined, adminToken, '双重编码路径');
    await rejected('GET', '/api/v1/repos/admin/sec-app/contents/%ZZ', undefined, adminToken, '非法百分号编码');
    assert.equal((await fetch(base + '/healthz')).status, 200);
  });

  await t.test('匿名公开库写操作与 PAT Scope 收紧', async () => {
    const issue = await ok('POST', '/api/v1/repos/admin/sec-app/issues', { title: 'secure issue', body: 'x' });
    await rejected('PATCH', `/api/v1/repos/admin/sec-app/issues/${issue.number}`, { state: 'closed' }, null);
    await rejected('POST', `/api/v1/repos/admin/sec-app/pulls/999/reviews`, { state: 'APPROVED' }, null);
    const stillOpen = await ok('GET', `/api/v1/repos/admin/sec-app/issues/${issue.number}`);
    assert.equal(stillOpen.state, 'open');

    const emptyPat = await ok('POST', '/api/v1/user/tokens', { name: 'empty', scopes: [] });
    await rejected('POST', '/api/v1/user/tokens', { name: 'mint' }, emptyPat.token);
    await rejected('PUT', '/api/v1/repos/admin/sec-app/contents/bad.txt', { content: 'bad', message: 'bad' }, emptyPat.token);
    await rejected('DELETE', '/api/v1/repos/admin/sec-app', undefined, emptyPat.token);

    const readPat = await ok('POST', '/api/v1/user/tokens', { name: 'read-only', scopes: ['repo:read'] });
    assert.equal((await req('GET', '/api/v1/repos/admin/sec-app', undefined, readPat.token)).status, 200);
    await rejected('PUT', '/api/v1/repos/admin/sec-app/contents/bad.txt', { content: 'bad', message: 'bad' }, readPat.token);
    const mintEscalation = await req('POST', '/api/v1/user/tokens', { name: 'escalate', scopes: ['admin'] }, readPat.token);
    assert(mintEscalation.status >= 400 && mintEscalation.status < 500);

    const tmpUser = await ok('POST', '/api/v1/auth/register', { username: 'keytester', password: 'key-pass-123456' }, null);
    await rejected('PUT', '/api/v1/repos/admin/sec-app/contents/nope.txt', { content: 'x', message: 'x' }, tmpUser.token, '非协作者写公开库');
  });

  await t.test('跨 Owner 建仓/Fork、组织同名与末位 Owner 保护', async () => {
    const alice = await ok('POST', '/api/v1/auth/register', { username: 'bobuser', password: 'bob-pass-123456' }, null);
    await rejected('POST', '/api/v1/user/repos', { name: 'stolen-owner', owner: 'admin' }, alice.token);
    await ok('POST', '/api/v1/orgs', { name: 'secure-org' });
    await rejected('POST', '/api/v1/auth/register', { username: 'SECURE-ORG', password: 'bob-pass-123456' }, null);
    const org = await ok('GET', '/api/v1/orgs/secure-org');
    assert(org.members.length === 1);
    const removeLast = await req('DELETE', `/api/v1/orgs/secure-org/members/admin`);
    assert(removeLast.status >= 400 && removeLast.status < 500, '最后一个组织 owner 不可移除');
    await ok('POST', '/api/v1/orgs/secure-org/repos', { name: 'secret-repo', private: true });
    const anonOrg = await ok('GET', '/api/v1/orgs/secure-org', undefined, null);
    assert(!anonOrg.repos.some((r) => r.name === 'secret-repo'), '匿名不能从组织详情看到私有库');
    await rejected('POST', '/api/v1/repos/admin/sec-app/fork', { organization: 'secure-org' }, alice.token, '非成员 Fork 进私有组织');
  });

  await t.test('导入失败零残留与私有资产鉴权', async () => {
    const imp = await req('POST', '/api/v1/user/repos', { name: 'failed-import', import_url: 'http://127.0.0.1:1/unreachable.git' });
    assert(imp.status >= 400 && imp.status < 600);
    await ok('POST', '/api/v1/user/repos', { name: 'failed-import', auto_init: true });
    await ok('PUT', '/api/v1/repos/admin/sec-app/tags', {}).catch(() => null);

    const rel = await ok('POST', '/api/v1/repos/admin/sec-app/releases', { tag_name: 'sec-v1', target: 'main', title: 'sec release' });
    const asset = await ok('POST', `/api/v1/repos/admin/sec-app/releases/${rel.id}/assets?name=a.txt`, Buffer.from('private secret asset'));
    await ok('PATCH', '/api/v1/repos/admin/sec-app', { private: true });
    const anonAsset = await fetch(`${base}/api/v1/assets/${asset.id}`);
    assert(anonAsset.status === 401 || anonAsset.status === 403, `私有仓库资产匿名下载必须拒绝，实际 ${anonAsset.status}`);
    const authAsset = await fetch(`${base}/api/v1/assets/${asset.id}`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(authAsset.status, 200);
    await ok('PATCH', '/api/v1/repos/admin/sec-app', { private: false });
  });

  await t.test('.GIT 大小写、符号链接与路径穿越防护', async () => {
    await ok('PUT', '/api/v1/repos/admin/sec-app/contents/seed.txt', { content: 'seed\n', branch: 'main', message: 'seed' });
    for (const p of ['a/../.GIT/hooks/pre-commit', '.Git/config', '.git/config', '../outside']) {
      await rejected('PUT', `/api/v1/repos/admin/sec-app/contents/${p.split('/').map(encodeURIComponent).join('/')}`, { content: 'evil', message: 'evil' });
    }
    const outsideDir = path.join(sandbox, 'outside'); fs.mkdirSync(outsideDir);
    const sentinel = path.join(outsideDir, 'sentinel.txt'); fs.writeFileSync(sentinel, 'ORIGINAL');
    const localDir = path.join(sandbox, 'symlink-seed');
    execFileSync('git', ['clone', `${base}/admin/sec-app.git`, localDir], { env, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: localDir, env });
    execFileSync('git', ['config', 'user.email', 't@t'], { cwd: localDir, env });
    fs.symlinkSync(sentinel, path.join(localDir, 'danger-link'));
    execFileSync('git', ['add', 'danger-link'], { cwd: localDir, env });
    execFileSync('git', ['commit', '-m', 'add symlink'], { cwd: localDir, env });
    execFileSync('git', ['-c', `http.extraHeader=Authorization: Basic ${Buffer.from('admin:' + adminToken).toString('base64')}`, 'push', 'origin', 'main'], { cwd: localDir, env });
    const resp = await req('PUT', '/api/v1/repos/admin/sec-app/contents/danger-link', { content: 'OVERWRITTEN', message: 'symlink attack' });
    assert(resp.status >= 400 && resp.status < 500, `符号链接末段写入必须拒绝，实际 ${resp.status}`);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'ORIGINAL');
  });

  await t.test('Smart HTTP 鉴权与伪造 service 参数无效', async () => {
    await ok('PATCH', '/api/v1/repos/admin/sec-app', { private: true });
    const privateAdv = await fetch(`${base}/admin/sec-app.git/info/refs?service=git-upload-pack`);
    assert.equal(privateAdv.status, 401);
    assert((privateAdv.headers.get('www-authenticate') || '').includes('Basic'));
    const disguised = await fetch(`${base}/admin/sec-app.git/info/refs?service=git%2Dreceive-pack`);
    assert.equal(disguised.status, 401);

    await ok('PATCH', '/api/v1/repos/admin/sec-app', { private: false });
    const r1 = await fetch(`${base}/admin/sec-app.git/info/refs?service=git-upload-pack&x=service%3Dgit-receive-pack`);
    assert.equal(r1.status, 200, '伪造第二段字符串不得误判 receive-pack');
    const r2 = await fetch(`${base}/admin/sec-app.git/info/refs?service=git-upload-pack&service=git%2Dreceive-pack`);
    assert.equal(r2.status, 401, '最后一个解码后 service 是 receive-pack 时应要求写权限');
    const gitProto2 = await fetch(`${base}/admin/sec-app.git/info/refs?service=git-upload-pack`, { headers: { 'Git-Protocol': 'version=2' } });
    const p2buf = Buffer.from(await gitProto2.arrayBuffer());
    assert(p2buf.toString('utf8').includes('version 2') || p2buf.toString('utf8').includes('version 0') === false, '协议 v2 请求应协商 v2');

    const anonCreate = await fetch(`${base}/admin/sec-app.git/info/refs?service=git-upload-pack&service=git%2Dreceive-pack`, { method: 'POST', headers: { 'Content-Type': 'application/x-git-receive-pack-request' }, body: '0000' });
    assert(anonCreate.status === 401 || anonCreate.status === 404 || anonCreate.status === 405);
  });

  await t.test('分支保护不被 API 提交、refs 写入和裸库 exec 绕过', async () => {
    await ok('POST', '/api/v1/repos/admin/sec-app/rules', { pattern: 'main', require_pr: true, required_approvals: 1, allow_direct_push: false, block_force_push: true, block_deletion: true, bypass_admins: false });
    const before = await ok('GET', '/api/v1/repos/admin/sec-app/branches/main');
    await rejected('PUT', '/api/v1/repos/admin/sec-app/contents/direct-main.txt', { content: 'direct', branch: 'main', message: 'direct' });
    await rejected('PATCH', '/api/v1/repos/admin/sec-app/git/refs', { ref: 'refs/heads/main', sha: before.sha, force: true });
    await rejected('POST', '/api/v1/repos/admin/sec-app/git/exec', { command: 'update-ref', args: ['refs/heads/main', before.sha], bare: true });
    const after = await ok('GET', '/api/v1/repos/admin/sec-app/branches/main');
    assert.equal(after.sha, before.sha);
    await rejected('DELETE', '/api/v1/repos/admin/sec-app/branches/main');

    const archive = await fetch(`${base}/api/v1/repos/admin/sec-app/archive/tar.gz?ref=main`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(archive.status, 200);
    const gz = Buffer.from(await archive.arrayBuffer());
    const tarBuf = require('node:zlib').gunzipSync(gz);
    const tarText = tarBuf.toString('latin1');
    assert(tarText.includes('README.md'), 'tar.gz 归档必须真实可解压且包含 README');
  });

  await t.test('PR 审批绑定当前 head，强推新提交后旧审批失效', async () => {
    const slug = 'admin/sec-app';
    await ok('POST', `/api/v1/repos/${slug}/branches`, { name: 'feature/sec-pr', from: 'main' });
    await ok('PUT', `/api/v1/repos/${slug}/contents/pr-file.txt`, { content: 'v1\n', branch: 'feature/sec-pr', message: 'feature v1' });
    const pr = await ok('POST', `/api/v1/repos/${slug}/pulls`, { title: 'Security PR', head: 'feature/sec-pr', base: 'main' });
    await ok('POST', `/api/v1/repos/${slug}/pulls/${pr.number}/reviews`, { state: 'APPROVED', body: 'self' });
    const afterSelf = await ok('GET', `/api/v1/repos/${slug}/pulls/${pr.number}`);
    assert.equal(afterSelf.readiness.ready, false, '作者自审批不满足外部审批门禁');

    const alice = await ok('POST', '/api/v1/auth/register', { username: 'reviewer2', password: 'review-pass-123456' }, null);
    await ok('PUT', `/api/v1/repos/${slug}/collaborators/reviewer2`, { role: 'write' });
    await ok('POST', `/api/v1/repos/${slug}/pulls/${pr.number}/reviews`, { state: 'APPROVED', body: 'LGTM v1' }, alice.token);
    await ok('PUT', `/api/v1/repos/${slug}/contents/pr-file.txt`, { content: 'v2-unreviewed\n', branch: 'feature/sec-pr', message: 'unreviewed v2' });
    const stale = await ok('GET', `/api/v1/repos/${slug}/pulls/${pr.number}`);
    assert.equal(stale.readiness.ready, false, '新推提交后旧审批必须失效');
    await rejected('PUT', `/api/v1/repos/${slug}/pulls/${pr.number}/merge`, { merge_method: 'squash' });
    await ok('POST', `/api/v1/repos/${slug}/pulls/${pr.number}/reviews`, { state: 'APPROVED', body: 'LGTM v2' }, alice.token);
    const merged = await ok('PUT', `/api/v1/repos/${slug}/pulls/${pr.number}/merge`, { merge_method: 'squash' });
    assert.equal(merged.merged, true);
  });

  await t.test('跨仓 Webhook deliveries 读取与重放 IDOR 被拒绝', async () => {
    const mallory = await ok('POST', '/api/v1/auth/register', { username: 'mallory', password: 'mallory-pass-123' }, null);
    await ok('POST', '/api/v1/user/repos', { name: 'mallory-repo' }, mallory.token);
    let hits = 0; const bodies = [];
    const receiver = http.createServer((rq, rs) => { const cs = []; rq.on('data', (c) => cs.push(c)); rq.on('end', () => { hits++; bodies.push(Buffer.concat(cs)); rs.writeHead(200); rs.end('ok'); }); });
    await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
    t.after(() => receiver.close());
    const victimHook = await ok('POST', '/api/v1/repos/admin/sec-app/hooks', { url: `http://127.0.0.1:${receiver.address().port}/victim`, secret: 'victim-secret', events: ['push'], test: false });
    await ok('POST', '/api/v1/repos/admin/sec-app/branches', { name: 'hook-source', from: 'main' });
    await ok('PUT', '/api/v1/repos/admin/sec-app/contents/hook-event.txt', { content: 'hook event\n', branch: 'hook-source', message: 'hook event' });
    for (let i = 0; i < 40 && !hits; i++) await sleep(200);
    assert(hits >= 1, '受害仓库 Webhook 应先收到真实 push 投递');

    const idorList = await req('GET', `/api/v1/repos/mallory/mallory-repo/hooks/${victimHook.id}/deliveries`, undefined, mallory.token);
    assert.equal(idorList.status, 404, '不能用自己仓库路径读取别人 hook 的 deliveries');
    const deliveries = await ok('GET', `/api/v1/repos/admin/sec-app/hooks/${victimHook.id}/deliveries`);
    assert(deliveries.length >= 1);
    const idorReplay = await req('POST', `/api/v1/repos/mallory/mallory-repo/hooks/${victimHook.id}/deliveries/${deliveries[0].id}/redeliver`, {}, mallory.token);
    assert.equal(idorReplay.status, 404);
    await sleep(400);
    const hitsBefore = hits;
    const validReplay = await ok('POST', `/api/v1/repos/admin/sec-app/hooks/${victimHook.id}/deliveries/${deliveries[0].id}/redeliver`, {});
    assert(validReplay.deliveryId);
    for (let i = 0; i < 30 && hits === hitsBefore; i++) await sleep(200);
    assert(hits > hitsBefore, '所有者重投应真正重放原始投递内容');

    const writeBob = await ok('POST', '/api/v1/auth/register', { username: 'writeagent', password: 'write-pass-123456' }, null);
    await ok('PUT', '/api/v1/repos/admin/sec-app/collaborators/writeagent', { role: 'write' });
    const marker = path.join(sandbox, 'agent-command-must-not-run');
    await rejected('POST', '/api/v1/repos/admin/sec-app/vibe/agents', { name: 'rce-agent', command: `touch ${marker}`, create_worktree: false }, writeBob.token);
    assert.equal(fs.existsSync(marker), false);
  });
});
