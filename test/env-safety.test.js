'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createIsolatedEnv } = require('./safe-env');

test('隔离环境忽略全局 osxkeychain，绝不触发外部凭据助手', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-env-safety-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, '.gitconfig'), '[credential]\n\thelper = !echo SHOULD_NOT_RUN\n');
  const marker = path.join(dir, 'must-not-exist');
  fs.writeFileSync(path.join(dir, 'evil-gitconfig'), `[credential]\n\thelper = !touch ${marker}\n`);
  const env = createIsolatedEnv(dir);
  const r = spawnSync('git', ['config', '--show-origin', '--get-all', 'credential.helper'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert(!r.stdout.includes('osxkeychain') && !r.stdout.includes('SHOULD_NOT_RUN'));
  assert.equal(fs.existsSync(marker), false);

  const envFile = path.join(dir, 'test.db');
  const child = spawnSync(process.execPath, ['-e', `
    const { run } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'util'))});
    process.env.VIBEGIT_DATA_DIR = ${JSON.stringify(path.join(dir, 'data'))};
    (async () => {
      const r = await run('git', ['config', '--get-all', 'credential.helper'], { allowError: true });
      process.stdout.write(JSON.stringify({ code: r.code, out: r.stdout }));
    })();
  `], { env: { ...env, GIT_CONFIG_GLOBAL: path.join(dir, 'evil-gitconfig'), VIBEGIT_DATA_DIR: path.join(dir, 'data') }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  const parsed = JSON.parse(child.stdout);
  assert.equal(parsed.out.trim(), '');
  assert.equal(fs.existsSync(marker), false);
});
