'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const { createIsolatedEnv } = require('./safe-env');

const BOOT_SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-parity-bootstrap-'));
const BOOT_ENV = createIsolatedEnv(BOOT_SANDBOX);
for (const k of ['HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_TERMINAL_PROMPT', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE']) process.env[k] = BOOT_ENV[k];
process.env.VIBEGIT_DATA_DIR = path.join(BOOT_SANDBOX, 'data');
process.env.VIBEGIT_DB_PATH = path.join(BOOT_SANDBOX, 'data', 'parity.db');
process.env.VIBEGIT_SECRET = 'parity-bootstrap-secret-0123456789abcdef';

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vg.js');
const { ALL_GIT_COMMANDS, capabilityList } = require('../src/git-commands');

function sh(args, cwd, opts = {}) {
  const env = { ...SAFE_ENV, ...(opts.env || {}), HOME: SAFE_ENV.HOME, GIT_CONFIG_GLOBAL: SAFE_ENV.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: SAFE_ENV.GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM: '1' };
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024, input: opts.input });
  if (!opts.allowFail && r.status !== 0) throw new Error(`git ${args.join(' ')} failed:\n${r.stderr}`);
  return { code: r.status, signal: r.signal, stdout: r.stdout || '', stderr: r.stderr || '' };
}
function vg(args, cwd, opts = {}) {
  const env = { ...SAFE_ENV, ...(opts.env || {}), HOME: SAFE_ENV.HOME, GIT_CONFIG_GLOBAL: SAFE_ENV.GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM: SAFE_ENV.GIT_CONFIG_SYSTEM, GIT_CONFIG_NOSYSTEM: '1' };
  const r = spawnSync(process.execPath, [BIN, 'git', ...args], { cwd, encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024 });
  if (!opts.allowFail && r.status !== 0) throw new Error(`vg git ${args.join(' ')} failed:\n${r.stderr}`);
  return { code: r.status, signal: r.signal, stdout: r.stdout || '', stderr: r.stderr || '' };
}

let SAFE_ROOT, SAFE_ENV;

test('Git 内建命令清单独立核验与原生语义正反例透传', { timeout: 120000 }, (t) => {
  SAFE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-parity-safe-'));
  SAFE_ENV = createIsolatedEnv(SAFE_ROOT);
  t.after(() => { try { require('../src/db').close(); } catch {} fs.rmSync(SAFE_ROOT, { recursive: true, force: true }); fs.rmSync(BOOT_SANDBOX, { recursive: true, force: true }); });

  const builtins = execFileSync('git', ['--list-cmds=builtins'], { encoding: 'utf8', env: SAFE_ENV }).split(/\s+/).filter(Boolean);
  for (const b of builtins) assert(ALL_GIT_COMMANDS.includes(b), `能力清单缺少内建命令 ${b}`);
  const essential = ['init','clone','add','commit','status','log','diff','branch','checkout','switch','merge','rebase','reset','restore','stash','tag','push','pull','fetch','remote','cherry-pick','revert','bisect','blame','worktree','submodule','sparse-checkout','reflog','notes','bundle','archive','format-patch','apply','am','fast-export','fast-import','gc','fsck','filter-branch','mergetool','request-pull'];
  for (const c of essential) assert(ALL_GIT_COMMANDS.includes(c), `缺少关键 Git 子命令 ${c}`);
  const caps = capabilityList();
  const byName = Object.fromEntries(caps.map((c) => [c.command, c]));
  assert.equal(byName.diff.category, '提交与历史');
  assert.equal(byName.grep.category, '提交与历史');
  for (const c of ['daemon','http-backend','fsmonitor--daemon']) if (byName[c]) assert.equal(byName[c].server_api, false);

  const dir = path.join(SAFE_ROOT, 'repo');
  vg(['init', '-b', 'main', dir], SAFE_ROOT);
  sh(['config', 'user.name', 'Parity Tester'], dir);
  sh(['config', 'user.email', 'parity@test.local'], dir);

  fs.writeFileSync(path.join(dir, 'a.txt'), 'line1\nline2\n');
  fs.writeFileSync(path.join(dir, 'mod.js'), 'let a=1\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), '*.tmp\n');
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.js text eol=lf\n');
  fs.writeFileSync(path.join(dir, 'secret.tmp'), 'ignored\n');
  vg(['add', '.'], dir);
  const treeSha = vg(['write-tree'], dir).stdout.trim();
  const rootCommit = vg(['commit-tree', treeSha, '-m', 'root commit'], dir).stdout.trim();
  vg(['update-ref', 'refs/heads/main', rootCommit], dir);
  sh(['reset', '--hard'], dir);

  assert.equal(vg(['cat-file', '-t', treeSha], dir).stdout.trim(), 'tree');
  assert(vg(['ls-tree', '--name-only', 'HEAD'], dir).stdout.split('\n').includes('a.txt'));
  assert.equal(vg(['check-ignore', 'secret.tmp'], dir).code, 0);
  assert.equal(vg(['check-ignore', 'a.txt'], dir, { allowFail: true }).code, 1);
  assert.match(vg(['check-attr', 'eol', '--', 'mod.js'], dir).stdout, /eol:\s*lf/);
  assert.equal(vg(['check-ref-format', 'refs/heads/ok'], dir).code, 0);
  assert.equal(vg(['check-ref-format', 'refs/heads/bad..name'], dir, { allowFail: true }).code, 1);

  vg(['tag', '-a', 'v1', '-m', 'first tag'], dir);
  assert.equal(vg(['describe', '--tags'], dir).stdout.trim(), 'v1');
  vg(['branch', 'dev'], dir); vg(['switch', 'dev'], dir);
  fs.writeFileSync(path.join(dir, 'dev.txt'), 'dev change\n'); vg(['add', 'dev.txt'], dir); vg(['commit', '-m', 'dev commit'], dir);
  vg(['switch', 'main'], dir);
  vg(['merge', '--no-ff', 'dev', '-m', 'merge dev'], dir);

  fs.appendFileSync(path.join(dir, 'a.txt'), 'stash line\n');
  vg(['stash', 'push', '-m', 'save dirty'], dir);
  assert(!fs.readFileSync(path.join(dir, 'a.txt'), 'utf8').includes('stash line'));
  vg(['stash', 'pop'], dir);
  assert(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8').includes('stash line'));
  vg(['restore', 'a.txt'], dir);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'line1\nline2\n');
  vg(['reset', '--hard', 'HEAD'], dir);

  const feature = path.join(SAFE_ROOT, 'cherry-source');
  sh(['clone', dir, feature], SAFE_ROOT);
  sh(['config', 'user.name', 'Cherry'], feature);
  sh(['config', 'user.email', 'cherry@test'], feature);
  fs.writeFileSync(path.join(feature, 'pick.txt'), 'pick me\n');
  sh(['add', 'pick.txt'], feature); sh(['commit', '-m', 'pick source'], feature);
  const pickSha = sh(['rev-parse', 'HEAD'], feature).stdout.trim();
  vg(['fetch', feature, 'main'], dir);

  vg(['switch', '-c', 'pick-branch', 'v1'], dir);
  vg(['cherry-pick', pickSha], dir);
  assert.equal(fs.readFileSync(path.join(dir, 'pick.txt'), 'utf8'), 'pick me\n');
  assert.notEqual(vg(['rev-parse', 'HEAD'], dir).stdout.trim(), pickSha);

  sh(['switch', '-c', 'cp-src', 'v1'], feature);
  fs.writeFileSync(path.join(feature, 'a.txt'), 'source version of a.txt\n');
  sh(['commit', '-am', 'source conflict change'], feature);
  const sourceConflictSha = sh(['rev-parse', 'HEAD'], feature).stdout.trim();
  vg(['fetch', feature, 'cp-src'], dir);
  vg(['switch', '-c', 'conflict-branch', 'v1'], dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'target conflicting content\n');
  sh(['commit', '-am', 'target conflict change'], dir);
  const cpConflict = vg(['cherry-pick', sourceConflictSha], dir, { allowFail: true });
  assert.notEqual(cpConflict.code, 0, '预期 cherry-pick 冲突');
  assert.equal(sh(['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], dir).code, 0);
  vg(['cherry-pick', '--abort'], dir);
  assert.equal(sh(['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], dir, { allowFail: true }).code, 1);

  vg(['switch', '-c', 'rebase-feature', 'v1'], dir);
  fs.writeFileSync(path.join(dir, 'feature-only.txt'), 'feature content\n');
  vg(['add', 'feature-only.txt'], dir); vg(['commit', '-m', 'feature-only commit'], dir);
  vg(['rebase', 'main'], dir);
  assert.equal(sh(['merge-base', '--is-ancestor', 'main', 'HEAD'], dir).code, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'feature-only.txt'), 'utf8'), 'feature content\n');

  assert.equal(vg(['log', '--format=%s', '-1'], dir).stdout.trim(), 'feature-only commit');
  vg(['revert', '--no-edit', 'HEAD'], dir);
  assert.equal(fs.existsSync(path.join(dir, 'feature-only.txt')), false);
  vg(['switch', 'main'], dir);

  vg(['bisect', 'start'], dir); vg(['bisect', 'bad'], dir); vg(['bisect', 'good', 'v1'], dir);
  assert(vg(['bisect', 'log'], dir).stdout.includes('git bisect start'));
  vg(['bisect', 'reset'], dir);
  assert.equal(vg(['rev-parse', '--abbrev-ref', 'HEAD'], dir).stdout.trim(), 'main');
  assert(vg(['reflog', '--all'], dir).stdout.length > 0);
  assert(vg(['blame', 'a.txt'], dir).stdout.includes('line1'));
  assert(vg(['merge-base', 'main', 'dev'], dir).stdout.trim().length === 40);
  assert.equal(vg(['merge-tree', '--write-tree', 'main', 'dev'], dir).code, 0);

  const wt = path.join(SAFE_ROOT, 'wt-feature');
  vg(['worktree', 'add', '-b', 'wt-branch', wt, 'v1'], dir);
  assert(fs.existsSync(path.join(wt, 'a.txt')));
  vg(['worktree', 'remove', '--force', wt], dir);
  assert.equal(vg(['worktree', 'list'], dir).stdout.includes(wt), false);

  vg(['notes', 'add', '-m', '{"agent":"codex"}', 'HEAD'], dir);
  assert(vg(['notes', 'show', 'HEAD'], dir).stdout.includes('codex'));

  vg(['switch', '-c', 'patch-base', 'v1'], dir);
  fs.writeFileSync(path.join(dir, 'patch-demo.txt'), 'one\n'); vg(['add', 'patch-demo.txt'], dir); vg(['commit', '-m', 'patch add'], dir);
  fs.writeFileSync(path.join(dir, 'patch-demo.txt'), 'two\n'); vg(['commit', '-am', 'patch update'], dir);
  const patchDir = path.join(SAFE_ROOT, 'patches');
  vg(['format-patch', '-1', '-o', patchDir, 'HEAD'], dir);
  const patchFile = path.join(patchDir, fs.readdirSync(patchDir).find((f) => f.endsWith('.patch')));
  vg(['switch', '-c', 'patch-clean', 'HEAD~1'], dir);
  assert.equal(vg(['apply', '--check', patchFile], dir).code, 0);
  vg(['apply', patchFile], dir);
  assert.equal(fs.readFileSync(path.join(dir, 'patch-demo.txt'), 'utf8'), 'two\n');
  vg(['commit', '-am', 'apply patch commit'], dir);
  assert.notEqual(vg(['apply', '--check', patchFile], dir, { allowFail: true }).code, 0, '重复应用同一补丁必须失败');

  const bundlePath = path.join(SAFE_ROOT, 'all.bundle');
  assert.equal(vg(['bundle', 'create', bundlePath, '--all'], dir).code, 0);
  assert.equal(vg(['bundle', 'verify', bundlePath], dir).code, 0);
  const rawBundle = fs.readFileSync(bundlePath);
  const truncatedPath = path.join(SAFE_ROOT, 'truncated.bundle'); fs.writeFileSync(truncatedPath, rawBundle.subarray(0, 10));
  assert.notEqual(vg(['bundle', 'verify', truncatedPath], dir, { allowFail: true }).code, 0, '截断 bundle 头部必须 verify 失败');
  const corrupt = Buffer.from(rawBundle); corrupt[corrupt.length - 20] ^= 0xff;
  const corruptPath = path.join(SAFE_ROOT, 'corrupt.bundle'); fs.writeFileSync(corruptPath, corrupt);
  const corruptClone = sh(['clone', corruptPath, path.join(SAFE_ROOT, 'corrupt-clone')], SAFE_ROOT, { allowFail: true });
  assert.notEqual(corruptClone.code, 0, '损坏的 pack 包体在 clone/unbundle 时必须失败');

  const tarPath = path.join(SAFE_ROOT, 'src.tar');
  const tarFd = fs.openSync(tarPath, 'w');
  const archiveR = spawnSync('node', [BIN, 'git', 'archive', '--format=tar', 'HEAD'], { cwd: dir, stdio: ['ignore', tarFd, 'pipe'], env: SAFE_ENV });
  fs.closeSync(tarFd);
  assert.equal(archiveR.status, 0);
  assert(execFileSync('tar', ['-tf', tarPath], { encoding: 'utf8' }).includes('a.txt'));

  const fastExport = vg(['fast-export', '--all'], dir).stdout;
  assert(fastExport.includes('blob'));
  const imported = path.join(SAFE_ROOT, 'imported.git');
  sh(['init', '--bare', imported], SAFE_ROOT);
  const imp = spawnSync('node', [BIN, 'git', 'fast-import'], { cwd: imported, input: fastExport, encoding: 'utf8', env: SAFE_ENV });
  assert.equal(imp.status, 0, imp.stderr);
  assert.equal(sh(['rev-parse', '--verify', 'refs/heads/main^{commit}'], imported).code, 0);

  assert.equal(vg(['fsck', '--full'], dir).code, 0);
  vg(['gc'], dir); vg(['pack-refs', '--all'], dir);
  assert(vg(['count-objects', '-v'], dir).stdout.includes('packs:'));
  assert(vg(['for-each-ref'], dir).stdout.includes('refs/heads'));
  assert.equal(Number(vg(['rev-list', '--count', 'HEAD'], dir).stdout.trim()) > 0, true);
  assert(vg(['grep', '-n', 'line2', 'HEAD'], dir).stdout.includes('a.txt'));

  const subSource = path.join(SAFE_ROOT, 'sub-source');
  sh(['init', '-b', 'main', subSource], SAFE_ROOT);
  fs.writeFileSync(path.join(subSource, 'sub.txt'), 'submodule content'); sh(['add', '.'], subSource); sh(['commit', '-m', 'sub init'], subSource);
  vg(['switch', '-c', 'submodule-branch', 'main'], dir);
  assert.notEqual(vg(['submodule', 'add', subSource, 'denied/sub'], dir, { allowFail: true }).code, 0, '默认应拒绝 file:// 子模块传输');
  assert.equal(vg(['-c', 'protocol.file.allow=always', 'submodule', 'add', subSource, 'vendor/sub'], dir).code, 0);
  assert(fs.existsSync(path.join(dir, '.gitmodules')) && fs.existsSync(path.join(dir, 'vendor/sub/sub.txt')));
  assert(vg(['ls-files', '-s', 'vendor/sub'], dir).stdout.trim().startsWith('160000 '));

  vg(['sparse-checkout', 'init', '--cone'], dir);
  vg(['sparse-checkout', 'set', 'vendor'], dir);
  vg(['sparse-checkout', 'list'], dir);
  vg(['sparse-checkout', 'disable'], dir);
  vg(['add', '-A'], dir); vg(['commit', '-m', 'submodule setup'], dir);

  vg(['switch', 'main'], dir);
  const headBeforeReset = vg(['rev-parse', 'HEAD'], dir).stdout.trim();
  vg(['reset', '--hard', 'v1'], dir);
  assert.notEqual(vg(['rev-parse', 'HEAD'], dir).stdout.trim(), headBeforeReset);
  assert(vg(['reflog'], dir).stdout.length > 0, 'reflog 必须保留历史引用');
  assert.equal(vg(['cat-file', '-e', `${headBeforeReset}^{commit}`], dir).code, 0);
});
