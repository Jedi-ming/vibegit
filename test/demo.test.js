'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createIsolatedEnv } = require('./safe-env');

test('demo recovers a broken edit without inheriting the caller’s Git paths', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-demo-test-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const env = createIsolatedEnv(cwd, {
    TMPDIR: cwd, GIT_DIR: path.join(cwd, '.git'), GIT_WORK_TREE: cwd,
    GIT_INDEX_FILE: path.join(cwd, 'index')
  });
  const output = execFileSync(process.execPath, [path.resolve(__dirname, '../scripts/demo.js')], {
    cwd, env, encoding: 'utf8'
  });
  assert.match(output, /FAIL.*helloworld/);
  assert.match(output, /PASS.*hello-world/);
  assert.deepEqual(fs.readdirSync(cwd), ['.safe-git-env']);
});
