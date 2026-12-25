'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-contracts-'));
process.env.VIBEGIT_DATA_DIR = path.join(scratchDir, 'data');
process.env.VIBEGIT_DB_PATH = path.join(scratchDir, 'data', 'contracts.db');
process.env.VIBEGIT_SECRET = 'contract-script-secret-0123456789abcdef';

function mustExport(mod, names, label) {
  for (const n of names) assert.equal(typeof mod[n], 'function', `${label} 缺少函数导出 ${n}`);
}
async function main() {
  mustExport(require('../src/auth'), ['normalizeScopes', 'hasScope', 'requireScope', 'requireUser', 'requireRepo', 'issueToken', 'resolveUser'], 'auth');
  mustExport(require('../src/git'), ['withRepoLock', 'mergeBranches', 'commitFiles', 'initRepo', 'setNote', 'diffCommits'], 'git');
  mustExport(require('../src/workflows'), ['parseYaml', 'listWorkflows', 'startRun', 'workflowDispatch', 'recoverRuns', 'cancelRun', 'getArtifact', 'shutdownRunner'], 'workflows');
  mustExport(require('../src/vibe'), ['createSession', 'createCheckpoint', 'restoreCheckpoint', 'scanText', 'scanPatch', 'recoverQueues', 'processMergeQueue'], 'vibe');
  mustExport(require('../src/events'), ['deliverWebhook', 'validateWebhookUrl', 'startOutboxWorker', 'stopOutboxWorker', 'processOutboxOnce'], 'events');

  const { Router } = require('../src/router');
  const router = new Router();
  require('../src/routes-core').register(router);
  require('../src/routes-collab').register(router);
  require('../src/routes-vibe').register(router);
  const seen = new Map();
  for (const r of router.routes) {
    const key = `${r.method} ${r.pattern}`;
    assert(!seen.has(key), `重复注册路由: ${key}`);
    seen.set(key, r);
  }

  const gc = require('../src/git-commands');
  for (const name of ['filter-branch', 'mergetool', 'request-pull', 'rebase', 'bisect']) assert(gc.ALL_GIT_COMMANDS.includes(name), `命令清单缺 ${name}`);
  for (const c of ['daemon', 'http-backend', 'fsmonitor--daemon', 'send-email']) {
    const item = gc.capabilityList().find((x) => x.command === c);
    if (item) assert.equal(item.server_api, false, `${c} 不应标为服务端可执行`);
  }

  const appSource = fs.readFileSync(require('node:path').join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert(!/\sonclick\s*=/.test(appSource), '前端存在内联 onclick（CSP script-src self 下会失效或带来注入面）');
  assert(!/javascript\s*:/i.test(appSource), '前端存在 javascript: URL');

  require('../src/db').close();
  fs.rmSync(scratchDir, { recursive: true, force: true });
  process.stdout.write(JSON.stringify({ ok: true, routes: router.routes.length, git_commands: gc.ALL_GIT_COMMANDS.length, server_api_commands: gc.capabilityList().filter((x) => x.server_api).length }) + '\n');
}
main().catch((e) => { try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch {} console.error(e); process.exit(1); });
