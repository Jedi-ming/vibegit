'use strict';
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vibegit-demo-'));
const cwd = path.join(sandbox, 'repo');
// Rewind uses git reset. Never inherit the caller's repository, index, hooks or credentials.
const env = {
  PATH: process.env.PATH, HOME: sandbox, TMPDIR: sandbox,
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0'
};
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8' }).trim();
const git = (...args) => run('git', ...args);
const vg = (...args) => JSON.parse(run(process.execPath, path.resolve(__dirname, '../bin/vg.js'), ...args));
const write = (name, code) => fs.writeFileSync(path.join(cwd, name), code + '\n');
const slug = () => run(process.execPath, 'example.js');

try {
  fs.mkdirSync(cwd);
  git('init', '-q', '-b', 'main');
  write('slug.js', 'module.exports = s => s;');
  git('add', 'slug.js');
  git('-c', 'user.name=VibeGit Demo', '-c', 'user.email=demo@example.org', 'commit', '-qm', 'Initial version');
  const head = git('rev-parse', 'HEAD');
  write('slug.js', 'module.exports = s => s.toLowerCase();');
  git('add', 'slug.js');
  const index = git('write-tree');
  const working = "module.exports = s => s.toLowerCase().replaceAll(' ', '-');";
  write('slug.js', working);
  write('example.js', "console.log(require('./slug')('Hello World'));");
  assert.equal(slug(), 'hello-world');
  console.log('1  Before the refactor    Hello World → hello-world');
  console.log(git('status', '--short'));

  const checkpoint = vg('checkpoint', 'create', '--local', '--label', 'Before refactor');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('write-tree'), index);
  assert.equal(git('ls-tree', '--name-only', checkpoint.ref), 'example.js\nslug.js');
  assert.equal(git('show', checkpoint.ref + ':slug.js'), working);
  assert.equal(git('rev-parse', checkpoint.ref + ':example.js'), git('hash-object', 'example.js'));
  console.log('2  Checkpoint ' + checkpoint.commit_sha.slice(0, 8) + '   HEAD and staging area unchanged');

  const broken = working.replace("'-'", "''");
  write('slug.js', broken);
  const actual = slug();
  assert.equal(actual, 'helloworld');
  console.log('3  Simulated AI edit      FAIL  ' + actual + ' (missing hyphen)');
  fs.unlinkSync(path.join(cwd, 'example.js'));

  const result = vg('rewind', checkpoint.commit_sha);
  assert.equal(git('rev-parse', 'HEAD'), checkpoint.commit_sha);
  assert.equal(git('rev-parse', result.safety_branch), head);
  assert.equal(git('status', '--short'), '');
  assert.equal(git('show', result.dirty_snapshot.ref + ':slug.js'), broken);
  const restored = slug();
  assert.equal(restored, 'hello-world');
  console.log('4  Rewind                 PASS  ' + restored + ' (both files restored)');
  console.log('   Verified both recovery refs. Cleaning up the temporary repository.');
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}
