'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createIsolatedEnv } = require('./safe-env');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-unit-comp-'));
process.env.VIBEGIT_DATA_DIR = path.join(sandbox, 'data');
process.env.VIBEGIT_DB_PATH = path.join(sandbox, 'data', 'unit.db');
process.env.VIBEGIT_SECRET = 'unit-component-secret-1234567890abcdef';
const SAFE_ENV = createIsolatedEnv(sandbox);

test('路径、URL、YAML 与限流基础组件边界', () => {
  const { assertRelativePath } = require('../src/util');
  const client = require('../src/client');
  const parseRepoSlugFromUrl = client.parseRepoSlugFromUrl;
  assert.equal(assertRelativePath('.github/workflows/ci.yml'), '.github/workflows/ci.yml');
  assert.equal(assertRelativePath('.gitignore'), '.gitignore');
  assert.equal(assertRelativePath('./src/a.js'), 'src/a.js');
  for (const bad of ['.git/config', '.GIT/hooks/pre-commit', 'a/../.Git/config', '../x', '/etc/passwd', 'a/b/']) {
    assert.throws(() => assertRelativePath(bad), undefined, `应拒绝路径 ${bad}`);
  }
  assert.equal(client.parseRepoSlugFromUrl('https://127.0.0.1:3000/admin/demo.git'), 'admin/demo');
  assert.equal(client.parseRepoSlugFromUrl('git@github.com:owner/repo.git'), 'owner/repo');
  assert.equal(client.parseRepoSlugFromUrl('ssh://git@host:22/team/sub/repo.git'), 'sub/repo');
  assert.equal(parseRepoSlugFromUrl(''), '');

  const { parseYaml } = require('../src/workflows');
  const y = [
    'name: YAML Test', 'on:', '  push:', "    branches: ['main', 'release/*']", '  workflow_dispatch: {}', 'env: { NODE_ENV: test, LABEL: "a:b" }',
    'jobs:', '  build:', '    steps:', '      - name: Multi', '        run: echo one: two', '        continue-on-error: true',
    '      - name: Block', '        env:', "          QUOTED: 'it''s ok # literal'", '          HASH: "value # inside"', '        run: |', '          echo first', '          echo second',
    '      - name: Folded', '        run: >', '          echo hello', '          world'
  ].join('\n');
  const doc = parseYaml(y);
  assert.equal(doc.name, 'YAML Test');
  assert.ok(doc.on && Array.isArray(doc.on.push.branches));
  assert.deepEqual(doc.on.push.branches, ['main', 'release/*']);
  assert.deepEqual(doc.on.workflow_dispatch, {});
  assert.equal(doc.env.NODE_ENV, 'test');
  assert.equal(doc.env.LABEL, 'a:b');
  const steps = doc.jobs.build.steps;
  assert.equal(steps.length, 3);
  assert.equal(steps[0].run, 'echo one: two');
  assert.equal(steps[0]['continue-on-error'], true);
  assert.equal(steps[1].env.QUOTED, "it's ok # literal");
  assert.equal(steps[1].env.HASH, 'value # inside');
  assert(steps[1].run.includes('echo first\n') && steps[1].run.includes('echo second'), `块文本缩进错误: ${JSON.stringify(steps[1].run)}`);
  assert(steps[2].run.includes('echo hello world'), `折叠块文本错误: ${JSON.stringify(steps[2].run)}`);

  const { Router } = require('../src/router');
  const r = new Router(); r.add('GET', '/repos/:owner/:branch', () => null);
  assert.equal(r.match('GET', '/repos/admin/feature%2Fone').params.branch, 'feature/one');
  assert.equal(r.match('GET', '/repos/admin/a%252Fb').params.branch, 'a%2Fb', '参数不得被二次解码成斜杠');

  const { checkRate, resetRateLimits } = require('../src/rate-limit');
  resetRateLimits();
  assert.equal(checkRate('login:127.0.0.1', 2, 60000), true);
  assert.equal(checkRate('login:127.0.0.1', 2, 60000), true);
  assert.equal(checkRate('login:127.0.0.1', 2, 60000), false);
  resetRateLimits();
});

test('MCP stdio 帧解析在跨chunk、小写头、畸形头与JSON错误后都能恢复', { timeout: 30000 }, async (t) => {
  const child = spawn(process.execPath, ['src/mcp.js'], { cwd: path.join(__dirname, '..'), env: { ...SAFE_ENV, VIBEGIT_DATA_DIR: process.env.VIBEGIT_DATA_DIR, VIBEGIT_DB_PATH: process.env.VIBEGIT_DB_PATH, VIBEGIT_SECRET: process.env.VIBEGIT_SECRET, VIBEGIT_URL: 'http://127.0.0.1:1', VIBEGIT_TOKEN: '', VIBEGIT_REPO: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); try { require('../src/db').close(); } catch {} fs.rmSync(sandbox, { recursive: true, force: true }); });
  let textBuf = ''; const messages = []; const waiters = [];
  child.stdout.on('data', (d) => {
    textBuf += d.toString('utf8');
    const lines = textBuf.split('\n'); textBuf = lines.pop();
    for (const l of lines) if (l.trim()) { try { messages.push(JSON.parse(l)); } catch {} }
    for (const fn of [...waiters]) fn();
  });
  child.stderr.on('data', () => {});
  function sendFrame(obj, headerPrefix = 'Content-Length', splitTiny = false) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const frame = Buffer.concat([Buffer.from(`${headerPrefix}: ${body.length}\r\n\r\n`), body]);
    if (splitTiny) {
      for (let i = 0; i < frame.length; i += 2) child.stdin.write(frame.subarray(i, Math.min(i + 2, frame.length)));
    } else child.stdin.write(frame);
  }
  function nextResponse(timeout = 3000) {
    const idx = messages.findIndex((m) => m && Object.prototype.hasOwnProperty.call(m, 'id'));
    if (idx >= 0) return Promise.resolve(messages.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { cleanup(); reject(new Error('MCP 响应超时')); }, timeout);
      const fn = () => { const j = messages.findIndex((m) => m && Object.prototype.hasOwnProperty.call(m, 'id')); if (j >= 0) { cleanup(); resolve(messages.splice(j, 1)[0]); } };
      const cleanup = () => { clearTimeout(timer); const k = waiters.indexOf(fn); if (k >= 0) waiters.splice(k, 1); };
      waiters.push(fn);
    });
  }

  sendFrame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', clientInfo: { name: '中文客户端🚀' } } }, 'content-length', true);
  const init = await nextResponse();
  assert.equal(init.id, 1);

  child.stdin.write('Content-Length: abc\r\n\r\n');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
  assert.equal((await nextResponse()).id, 2);

  child.stdin.write('{"broken":\n');
  const parseErr = await nextResponse();
  assert.equal(parseErr.error.code, -32700);
  child.stdin.write('null\n');
  const invalidErr = await nextResponse();
  assert.equal(invalidErr.error.code, -32600);

  const beforeCount = messages.length;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'ping' }) + '\n');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(messages.filter((m) => m.id === undefined).length, 0, '无 id 通知不得产生响应帧');

  sendFrame({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }, 'Content-Length', false);
  const list = await nextResponse();
  assert.equal(list.id, 9);
  assert.equal(list.result.tools.length, 16);
  for (const tool of list.result.tools) assert(Array.isArray(tool.inputSchema.required), `工具 ${tool.name} 缺 required 数组`);
  void beforeCount;
});
