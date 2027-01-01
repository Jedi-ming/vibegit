'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { createIsolatedEnv } = require('./safe-env');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-rewind-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(cwd);
  const env = createIsolatedEnv(root);
  const opts = { cwd, env, encoding: 'utf8' };
  const git = (...args) => execFileSync('git', args, opts).trim();
  const rewind = sha => spawnSync(process.execPath, [path.resolve(__dirname, '../bin/vg.js'), 'rewind', sha], opts);
  const write = text => fs.writeFileSync(path.join(cwd, 'example.txt'), text);
  git('init', '-q', '-b', 'main');
  write('original');
  git('add', 'example.txt');
  git('commit', '-qm', 'base');
  const target = git('rev-parse', 'HEAD');
  return { cwd, git, write, rewind, target, opts };
}

test('restore one hunk from a local checkpoint and keep both the other edit and the staged version', t => {
  const { cwd, git, write, target, opts } = fixture(t);
  write('staged version\n');
  git('add', 'example.txt');
  const index = git('write-tree');
  const gap = Array.from({ length: 12 }, (_, i) => 'unchanged line ' + i + '\n').join('');
  write('working parser\n' + gap + 'old log\n');
  const checkpoint = JSON.parse(execFileSync(process.execPath, [
    path.resolve(__dirname, '../bin/vg.js'), 'checkpoint', 'create', '--local', '--label', 'Before refactor'
  ], opts));
  write('broken parser\n' + gap + 'better log\n');
  execFileSync('git', ['restore', '--patch', '--source=' + checkpoint.commit_sha, '--worktree', '--', 'example.txt'],
    { ...opts, input: 'y\nn\n', timeout: 10000 });
  assert.equal(fs.readFileSync(path.join(cwd, 'example.txt'), 'utf8'), 'working parser\n' + gap + 'better log\n');
  assert.equal(git('write-tree'), index);
  assert.equal(git('rev-parse', 'HEAD'), target);
});

test('rewind stops before reset if Git cannot create a safety branch', t => {
  const { git, write, rewind, target, cwd } = fixture(t);
  write('new commit');
  git('commit', '-qam', 'second');
  const head = git('rev-parse', 'HEAD');
  git('branch', 'vibe'); // Blocks refs/heads/vibe/safety-local/*.
  write('staged');
  git('add', 'example.txt');
  write('working');
  const result = rewind(target);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /safety-local/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('show', ':example.txt'), 'staged');
  assert.equal(fs.readFileSync(path.join(cwd, 'example.txt'), 'utf8'), 'working');
});

test('rewind saves untracked files even when git status normally hides them', t => {
  const { git, write, rewind, target } = fixture(t);
  git('rm', '-q', 'example.txt');
  git('commit', '-qm', 'remove example');
  git('config', 'status.showUntrackedFiles', 'no');
  write('unsaved draft');
  assert.equal(git('status', '--porcelain'), '');
  const result = rewind(target);
  assert.equal(result.status, 0, result.stderr);
  const { dirty_snapshot } = JSON.parse(result.stdout);
  assert.ok(dirty_snapshot);
  assert.equal(git('show', dirty_snapshot.ref + ':example.txt'), 'unsaved draft');
  assert.equal(git('show', 'HEAD:example.txt'), 'original');
});

test('hard rewind refuses to overwrite an ignored file without backing up its contents', t => {
  const { cwd, git, write, rewind, target } = fixture(t);
  git('rm', '-q', 'example.txt');
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'example.txt\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'local configuration only');
  const head = git('rev-parse', 'HEAD');
  write('private setting');
  const result = rewind(target);
  assert.notEqual(result.status, 0);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('for-each-ref', 'refs/vibe/checkpoints'), '');
  assert.equal(fs.readFileSync(path.join(cwd, 'example.txt'), 'utf8'), 'private setting');
});

test('an ignored directory cannot be replaced by a file from the target', t => {
  const { cwd, git, rewind, target } = fixture(t);
  git('rm', '-q', 'example.txt');
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'example.txt/\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'local directory');
  const dir = path.join(cwd, 'example.txt');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'draft'), 'local');
  const result = rewind(target);
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'draft'), 'utf8'), 'local');
});

test('an ignored file cannot be replaced by a target directory from a subfolder', t => {
  const { cwd, git } = fixture(t);
  fs.mkdirSync(path.join(cwd, 'nested'));
  fs.writeFileSync(path.join(cwd, 'nested/file'), 'target');
  git('add', 'nested/file');
  git('commit', '-qm', 'nested file');
  const target = git('rev-parse', 'HEAD');
  git('rm', '-q', 'nested/file');
  fs.writeFileSync(path.join(cwd, '.gitignore'), 'nested\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'local file');
  fs.writeFileSync(path.join(cwd, 'nested'), 'local');
  const subdir = path.join(cwd, 'subdir');
  fs.mkdirSync(subdir);
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../bin/vg.js'), 'rewind', target], {
    cwd: subdir, env: createIsolatedEnv(path.dirname(cwd)), encoding: 'utf8'
  });
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(path.join(cwd, 'nested'), 'utf8'), 'local');
});

test('a hard rewind keeps unrelated ignored files and does not save them', t => {
  const { cwd, git, write, rewind, target } = fixture(t);
  fs.writeFileSync(path.join(cwd, '.gitignore'), '*.local\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'keep settings private');
  fs.writeFileSync(path.join(cwd, 'config.local'), 'private');
  write('work');
  const result = rewind(target);
  assert.equal(result.status, 0, result.stderr);
  const { dirty_snapshot } = JSON.parse(result.stdout);
  assert.doesNotMatch(git('ls-tree', '-r', '--name-only', dirty_snapshot.ref), /config\.local/);
  assert.equal(fs.readFileSync(path.join(cwd, 'config.local'), 'utf8'), 'private');
});
