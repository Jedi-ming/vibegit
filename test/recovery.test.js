'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { createIsolatedEnv } = require('./safe-env');

const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function freePort() { return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); }

test('持久队列取消、服务重启恢复与事件恰好一次', { timeout: 180000 }, async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-recovery-'));
  const port = await freePort(); const base = `http://127.0.0.1:${port}`;
  const dbPath = path.join(sandbox, 'data', 'vibegit.db');
  const env = createIsolatedEnv(sandbox, {
    VIBEGIT_DATA_DIR: path.join(sandbox, 'data'), VIBEGIT_DB_PATH: dbPath,
    VIBEGIT_PORT: String(port), VIBEGIT_BASE_URL: base,
    VIBEGIT_SECRET: 'recovery-suite-secret-0123456789abcdef', VIBEGIT_ADMIN_PASSWORD: 'recovery-admin-pass'
  });

  const received = [];
  const receiver = http.createServer((req, res) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => { received.push({ headers: req.headers, raw: Buffer.concat(chunks) }); res.writeHead(200); res.end('ok'); }); });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  t.after(() => receiver.close());

  let server = null; let logs = '';
  const startServer = async () => {
    server = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    logs = '';
    server.stdout.on('data', (d) => { logs += d.toString(); }); server.stderr.on('data', (d) => { logs += d.toString(); });
    for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/healthz')).ok) return; } catch {} await sleep(100); }
    throw new Error('服务启动超时: ' + logs);
  };
  const stopServer = async () => {
    if (!server || server.exitCode !== null) return;
    server.kill('SIGTERM');
    await Promise.race([new Promise((r) => server.once('exit', r)), sleep(5000)]);
    if (server.exitCode === null) server.kill('SIGKILL');
    await sleep(200);
  };
  t.after(async () => { await stopServer(); fs.rmSync(sandbox, { recursive: true, force: true }); });

  await startServer();
  let token = '';
  async function req(method, p, body) {
    const headers = { 'Content-Type': 'application/json' }; if (token) headers.Authorization = `Bearer ${token}`;
    const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data, text };
  }
  async function ok(method, p, body) { const r = await req(method, p, body); assert(r.status < 300, `${method} ${p} -> ${r.status} ${r.text}`); return r.data; }
  async function waitFor(fn, timeout = 20000) { const start = Date.now(); while (Date.now() - start < timeout) { const v = await fn(); if (v) return v; await sleep(300); } throw new Error('等待恢复超时: ' + logs.slice(-2000)); }

  token = (await ok('POST', '/api/v1/auth/login', { username: 'admin', password: 'recovery-admin-pass' })).token;
  const repo = await ok('POST', '/api/v1/user/repos', { name: 'recovery-app', auto_init: true });
  const slug = repo.full_name;
  await ok('POST', `/api/v1/repos/${slug}/branches`, { name: 'feature-rec', from: 'main' });
  await ok('PUT', `/api/v1/repos/${slug}/contents/recover.txt`, { content: 'recovered content\n', branch: 'feature-rec', message: 'feat: recoverable work' });
  const featBranch = await ok('GET', `/api/v1/repos/${slug}/branches/feature-rec`);
  const featTip = featBranch.sha;

  const hook = await ok('POST', `/api/v1/repos/${slug}/hooks`, { url: `http://127.0.0.1:${receiver.address().port}/hook`, secret: 'recovery-hook-secret', events: ['push'], test: false });

  const wf = { name: 'Slow CI', on: { workflow_dispatch: null }, jobs: { slow: { steps: [{ name: 'long sleep', run: 'echo CI_STARTED && sleep 20' }] } } };
  await ok('PUT', `/api/v1/repos/${slug}/contents/.vibe/workflows/slow.json`, { content: JSON.stringify(wf, null, 2), branch: 'main', message: 'ci: slow workflow' });
  const launched = await ok('POST', `/api/v1/repos/${slug}/workflows/${encodeURIComponent('.vibe/workflows/slow.json')}/dispatch`, { ref: 'main' });
  await waitFor(async () => { const r = await ok('GET', `/api/v1/repos/${slug}/workflow-runs/${launched.id}`); return r.status === 'in_progress' && r.logs.includes('CI_STARTED') ? r : null; });
  await ok('POST', `/api/v1/repos/${slug}/workflow-runs/${launched.id}/cancel`, {});
  await sleep(2500);
  const afterCancel = await ok('GET', `/api/v1/repos/${slug}/workflow-runs/${launched.id}`);
  assert.equal(afterCancel.conclusion, 'cancelled', `取消后2.5秒状态仍须为cancelled: ${afterCancel.conclusion}`);

  await stopServer();
  assert.equal(server.exitCode, 0, `优雅停机应退出0: signal=${server.signal} ${logs}`);

  const db = new DatabaseSync(dbPath);
  const nowIso = new Date().toISOString();
  db.prepare("INSERT INTO workflow_runs(id,repo_id,workflow_name,workflow_path,sha,branch,event,status,triggered_by,logs,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run('run_stuck_recovery', repo.id, 'Stuck Interrupted', '.vibe/workflows/slow.json', featTip, 'main', 'workflow_dispatch', 'in_progress', 'admin', '', nowIso);
  db.prepare("INSERT INTO check_runs(id,repo_id,sha,name,status,details,started_at) VALUES(?,?,?,?,?,?,?)").run('chk_stuck_recovery', repo.id, featTip, 'Stuck Interrupted', 'in_progress', '', nowIso);

  db.prepare("INSERT INTO merge_queue(id,repo_id,branch,target_branch,position,status,result,created_at,updated_at,expected_sha) VALUES(?,?,?,?,?,?,?,?,?,?)").run('mq_stuck_recovery', repo.id, 'feature-rec', 'main', 999, 'merging', '{}', nowIso, nowIso, featTip);

  db.prepare("INSERT INTO webhook_outbox(id,webhook_id,event,delivery_id,payload,status,attempts,next_attempt_at,locked_until,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run('outbox_stuck_recovery', hook.id, 'push', 'dlv_fixed_recovery_123', JSON.stringify({ event: 'push', delivery_id: 'dlv_fixed_recovery_123', recovery_marker: true }), 'sending', 1, nowIso, new Date(Date.now() - 60000).toISOString(), nowIso, nowIso);

  const { execFileSync } = require('node:child_process');
  const prevMainSha = execFileSync('git', ['-C', path.join(sandbox, 'data', 'repos', 'admin', 'recovery-app.git'), 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).trim();
  const pushInput = `${prevMainSha} ${featTip} refs/heads/feature-rec\n`;
  const eventKey = crypto.createHash('sha256').update(repo.id + '\n' + pushInput).digest('hex');
  db.prepare("INSERT INTO push_events(id,event_key,repo_id,actor_name,changes_json,status,created_at) VALUES(?,?,?,?,?,?,?)").run('push_evt_recovery', eventKey, repo.id, 'admin', JSON.stringify([{ ref: 'refs/heads/feature-rec', old: prevMainSha, new: featTip, branch: 'feature-rec' }]), 'pending', nowIso);
  db.close();

  await startServer();
  await waitFor(async () => {
    const db2 = new DatabaseSync(dbPath, { readOnly: true });
    const r = db2.prepare('SELECT status,conclusion FROM workflow_runs WHERE id=?').get('run_stuck_recovery');
    db2.close();
    return r && r.status === 'completed' ? r : null;
  });
  await waitFor(async () => { const q = await ok('GET', `/api/v1/repos/${slug}/vibe/merge-queue`); const item = q.find((x) => x.id === 'mq_stuck_recovery'); return item && item.status === 'merged' ? item : null; }, 45000);

  await waitFor(() => received.some((x) => x.headers['x-vibegit-delivery'] === 'dlv_fixed_recovery_123'), 20000);
  const recoveredHookMsg = received.find((x) => x.headers['x-vibegit-delivery'] === 'dlv_fixed_recovery_123');
  const expectedSig = 'sha256=' + crypto.createHmac('sha256', 'recovery-hook-secret').update(recoveredHookMsg.raw).digest('hex');
  assert.equal(recoveredHookMsg.headers['x-vibegit-signature-256'], expectedSig);

  await waitFor(() => received.some((x) => { try { return JSON.parse(x.raw.toString('utf8')).after === featTip; } catch { return false; } }), 20000);
  await sleep(2000);
  const matchingPushDeliveries = received.filter((x) => { try { const p = JSON.parse(x.raw.toString('utf8')); return p.after === featTip && p.ref === 'refs/heads/feature-rec'; } catch { return false; } });
  assert.equal(matchingPushDeliveries.length, 1, `同一持久 push 事件不应重复投递，实际收到 ${matchingPushDeliveries.length} 次`);

  const db3 = new DatabaseSync(dbPath, { readOnly: true });
  const outboxRow = db3.prepare('SELECT status FROM webhook_outbox WHERE id=?').get('outbox_stuck_recovery');
  db3.close();
  assert.equal(outboxRow.status, 'done');
});
