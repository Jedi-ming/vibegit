'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { HttpError, tempDir, removeDir, run } = require('./util');

const SAFE_EXEC_ENV = {
  HOME: '/tmp/vibegit-safe-home',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '/bin/false'
};

function gitEnv(extra = {}) {
  return require('./git-env').isolatedGitEnv({ ...SAFE_EXEC_ENV, ...extra }, { denyCredentialHelper: true });
}

const EXTRA_COMMANDS = [
  'add', 'add--interactive', 'am', 'annotate', 'apply', 'archive', 'bisect', 'blame', 'branch', 'bugreport', 'bundle', 'cat-file',
  'check-attr', 'check-ignore', 'check-mailmap', 'check-ref-format', 'checkout', 'checkout-index', 'cherry', 'cherry-pick', 'citool',
  'clean', 'clone', 'column', 'commit', 'commit-graph', 'commit-tree', 'config', 'count-objects', 'credential', 'credential-cache',
  'credential-store', 'daemon', 'describe', 'diagnose', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'difftool', 'fast-export',
  'fast-import', 'fetch', 'fetch-pack', 'filter-branch', 'for-each-ref', 'for-each-repo', 'format-patch', 'fsck', 'fsmonitor--daemon',
  'gc', 'get-tar-commit-id', 'grep', 'gui', 'hash-object', 'help', 'hook', 'http-backend', 'http-fetch', 'http-push', 'index-pack',
  'init', 'init-db', 'instaweb', 'interpret-trailers', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'mailinfo', 'mailsplit', 'maintenance',
  'merge', 'merge-base', 'merge-file', 'merge-index', 'merge-one-file', 'merge-tree', 'mergetool', 'mktag', 'mktree', 'multi-pack-index',
  'mv', 'name-rev', 'notes', 'pack-objects', 'pack-redundant', 'pack-refs', 'patch-id', 'prune', 'prune-packed', 'pull', 'push',
  'quiltimport', 'range-diff', 'read-tree', 'rebase', 'receive-pack', 'reflog', 'remote', 'repack', 'replace', 'rerere', 'request-pull',
  'reset', 'restore', 'rev-list', 'rev-parse', 'revert', 'rm', 'send-email', 'send-pack', 'shortlog', 'show', 'show-branch', 'show-index',
  'show-ref', 'sparse-checkout', 'stage', 'stash', 'status', 'stripspace', 'submodule', 'subtree', 'switch', 'symbolic-ref', 'tag',
  'unpack-file', 'unpack-objects', 'update-index', 'update-ref', 'update-server-info', 'upload-archive', 'upload-pack', 'var',
  'verify-commit', 'verify-pack', 'verify-tag', 'version', 'web--browse', 'whatchanged', 'worktree', 'write-tree', 'archive--remote'
];

function scanExecPath() {
  try {
    const dir = execFileSync('git', ['--exec-path'], { encoding: 'utf8', env: { ...process.env, ...SAFE_EXEC_ENV } }).trim();
    return fs.readdirSync(dir)
      .filter((f) => f.startsWith('git-') && !f.includes('--'))
      .filter((f) => { try { return fs.statSync(path.join(dir, f)).isFile(); } catch { return false; } })
      .map((f) => f.slice(4));
  } catch { return []; }
}

let builtinCommands = [];
try {
  builtinCommands = execFileSync('git', ['--list-cmds=builtins'], { encoding: 'utf8', env: { ...process.env, ...SAFE_EXEC_ENV } }).split(/\s+/);
} catch {}

const ALL_GIT_COMMANDS = [...new Set([
  ...EXTRA_COMMANDS,
  ...builtinCommands,
  ...scanExecPath(),
  'filter-branch', 'mergetool', 'request-pull'
])].map((s) => String(s).trim()).filter(Boolean).sort();

const CATEGORY_MAP = {
  分支与标签: ['branch', 'tag', 'switch', 'checkout', 'worktree', 'symbolic-ref', 'check-ref-format', 'replace', 'sparse-checkout'],
  提交与历史: [
    'commit', 'log', 'show', 'whatchanged', 'shortlog', 'describe', 'name-rev', 'blame', 'annotate', 'bisect', 'reflog', 'notes',
    'cherry', 'rev-list', 'merge-base', 'grep', 'diff', 'diff-tree', 'diff-index', 'diff-files', 'diff-pairs', 'range-diff',
    'show-branch', 'format-patch', 'show-index'
  ],
  暂存与工作区: [
    'add', 'stage', 'rm', 'mv', 'reset', 'restore', 'clean', 'status', 'stash', 'commit', 'write-tree', 'read-tree',
    'commit-tree', 'ls-files', 'ls-tree', 'checkout-index', 'update-index', 'checkout--worker'
  ],
  合并与变基: ['merge', 'merge-base', 'merge-tree', 'merge-file', 'rebase', 'cherry-pick', 'revert', 'rerere', 'apply', 'am', 'filter-branch', 'fmt-merge-msg'],
  远程同步: ['clone', 'fetch', 'pull', 'push', 'remote', 'ls-remote', 'submodule', 'bundle', 'send-pack', 'fetch-pack', 'request-pull', 'http-fetch', 'http-push', 'archive--remote'],
  对象与存储维护: [
    'init', 'init-db', 'cat-file', 'hash-object', 'mktree', 'mktag', 'pack-objects', 'unpack-objects', 'index-pack', 'pack-refs',
    'repack', 'gc', 'prune', 'prune-packed', 'fsck', 'fsck-objects', 'count-objects', 'verify-pack', 'verify-commit', 'verify-tag',
    'commit-graph', 'multi-pack-index', 'pack-redundant', 'maintenance', 'update-server-info', 'for-each-repo'
  ],
  补丁与邮件: ['am', 'apply', 'mailinfo', 'mailsplit', 'send-email', 'patch-id', 'interpret-trailers', 'stripspace', 'get-tar-commit-id', 'quiltimport'],
  归档与导出: ['archive', 'fast-export', 'fast-import', 'upload-archive'],
  配置与诊断: ['config', 'help', 'version', 'var', 'bugreport', 'diagnose', 'check-attr', 'check-ignore', 'check-mailmap', 'column', 'credential', 'credential-cache', 'credential-store', 'hook', 'merge-one-file']
};

const SERVER_EXEC_ALLOWLIST = new Set([
  // 只读 porcelain / plumbing
  'cat-file', 'count-objects', 'show', 'log', 'shortlog', 'rev-list', 'rev-parse', 'diff', 'diff-tree', 'diff-index',
  'diff-files', 'ls-files', 'ls-tree', 'show-ref', 'for-each-ref', 'describe', 'name-rev', 'merge-base', 'merge-tree',
  'blame', 'annotate', 'fsck', 'verify-pack', 'verify-commit', 'verify-tag', 'check-ref-format', 'check-attr',
  'check-ignore', 'var', 'version', 'get-tar-commit-id', 'grep', 'status', 'cherry', 'range-diff', 'show-branch',
  // config 只读（参数另行限制为 --get/--list）
  'config',
  // 分支与标签（子参数写操作仅在受控工作区且需写权限）
  'branch', 'tag',
  // 受控临时工作区写 porcelain
  'merge', 'rebase', 'cherry-pick', 'revert', 'apply', 'am', 'stash', 'reset', 'checkout', 'switch', 'commit',
  'add', 'stage', 'rm', 'mv', 'restore', 'clean', 'rerere',
  // 对象构造（仅临时工作区，bare 模式禁止）
  'write-tree', 'commit-tree', 'mktree', 'mktag', 'hash-object', 'read-tree', 'unpack-file'
]);

const SAFE_READ_COMMANDS = new Set([
  'cat-file', 'count-objects', 'show', 'log', 'shortlog', 'rev-list', 'rev-parse', 'diff', 'diff-tree', 'diff-index',
  'diff-files', 'ls-files', 'ls-tree', 'show-ref', 'for-each-ref', 'branch', 'tag', 'describe', 'name-rev', 'merge-base',
  'merge-tree', 'blame', 'annotate', 'fsck', 'verify-pack', 'verify-commit', 'verify-tag', 'check-ref-format', 'check-attr',
  'check-ignore', 'var', 'version', 'get-tar-commit-id', 'grep', 'status', 'cherry', 'range-diff', 'show-branch', 'config'
]);

const BARE_READ_COMMANDS = new Set([
  'cat-file', 'count-objects', 'fsck', 'verify-pack', 'verify-commit', 'verify-tag', 'show-ref', 'for-each-ref', 'ls-tree',
  'rev-parse', 'rev-list', 'merge-base', 'get-tar-commit-id', 'check-ref-format', 'show', 'log', 'shortlog', 'diff',
  'diff-tree', 'diff-index', 'diff-files', 'describe', 'name-rev', 'blame', 'annotate', 'grep', 'merge-tree', 'cherry',
  'range-diff', 'var', 'version'
]);

const FORBIDDEN_FLAGS = [
  '-c', '--exec-path', '--git-dir', '--work-tree', '--namespace', '--global', '--system', '--file', '-C',
  '--shared', '--local', '--worktree', '--blob', '--resolve-git-dir'
];

function flagName(a) { return String(a).split('=')[0]; }

function checkCommonArgSafety(args) {
  for (const raw of args) {
    const a = String(raw);
    if (a.includes('\0')) throw new HttpError(400, '参数包含非法空字符');
    const f = flagName(a);
    if (FORBIDDEN_FLAGS.includes(f) || f.startsWith('--git-dir') || f.startsWith('--work-tree') || f.startsWith('--exec-path') || f.startsWith('--config-env')) {
      throw new HttpError(400, `不允许使用参数 ${f}`);
    }
  }
}

function isReadOnlyArgs(command, args = [], push = false) {
  if (push) return false;
  const a = args.map(String);
  if (command === 'config') {
    if (a[0] !== '--get' && a[0] !== '--list') return false;
    return a.slice(1).every((x) => !String(x).startsWith('-'));
  }
  if (command === 'branch') {
    const writeFlags = new Set(['-d', '-D', '-m', '-M', '-c', '-C', '-u', '--delete', '--move', '--copy', '--edit-description', '--set-upstream-to', '--unset-upstream', '--track']);
    const valueFlags = new Set(['--sort', '--format', '--contains', '--no-contains', '--merged', '--no-merged', '--color', '--set-upstream-to', '-u']);
    if (a.some((x) => writeFlags.has(flagName(x)))) return false;
    if (a[0] === '--list' || a[0] === '-l') return a.every((x) => x === '-l' || !writeFlags.has(flagName(x)));
    for (let i = 0; i < a.length; i++) {
      const x = a[i];
      if (x.startsWith('-')) { if (!valueFlags.has(flagName(x)) && x.includes('=')) continue; continue; }
      if (valueFlags.has(flagName(a[i - 1] || ''))) continue;
      return false;
    }
    return true;
  }
  if (command === 'tag') {
    const writeFlags = new Set(['-d', '-a', '-s', '-m', '-F', '-u', '--delete', '--annotate', '--sign', '--message', '--file', '--local-user']);
    if (a.some((x) => writeFlags.has(flagName(x)))) return false;
    if (a.length === 0) return true;
    if (a[0] !== '-l' && a[0] !== '--list') return false;
    return true;
  }
  if (command === 'reflog') return a.length === 0 || a[0] === 'show' || a[0] === 'exists';
  if (command === 'symbolic-ref') return a.filter((x) => !x.startsWith('-')).length <= 1;
  if (command === 'stash') return ['list', 'show'].includes(a[0]);
  return SAFE_READ_COMMANDS.has(command);
}

function capabilityList() {
  const groups = Object.entries(CATEGORY_MAP);
  return ALL_GIT_COMMANDS.map((command) => {
    let category = '其他底层命令';
    for (const [cat, cmds] of groups) if (cmds.includes(command)) { category = cat; break; }
    const serverApi = SERVER_EXEC_ALLOWLIST.has(command);
    const transport = serverApi
      ? '服务端受控执行 API + 本地 CLI'
      : (['clone', 'fetch', 'pull', 'push', 'ls-remote', 'http-backend', 'upload-pack', 'receive-pack', 'send-pack'].includes(command) ? 'Smart HTTP / SSH / 本地 CLI 专用通道' : '本地 vg CLI 原生直通');
    return {
      command,
      category,
      transport,
      local_cli: true,
      server_api: serverApi,
      notes: serverApi ? '通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行）' : '仅通过本地 vg git CLI 或专用 Git 服务接口运行'
    };
  });
}

async function executeServerGit(repo, input, actor) {
  const git = require('./git');
  const auth = require('./auth');
  const command = String(input?.command || '');
  const args = Array.isArray(input?.args) ? input.args.map(String) : [];
  if (!ALL_GIT_COMMANDS.includes(command) || !SERVER_EXEC_ALLOWLIST.has(command)) {
    throw new HttpError(400, `命令 ${command || '(空)'} 不允许通过服务端 API 执行，可使用本地 vg git 或对应专用 API`);
  }
  checkCommonArgSafety(args);
  if (command === 'config' && args[0] !== '--get' && args[0] !== '--list') {
    throw new HttpError(400, '服务端 config 仅允许只读 --get 或 --list');
  }

  const readOnly = isReadOnlyArgs(command, args, input.push === true);
  auth.requireRepo(repo, actor, readOnly ? 'read' : 'write');
  if (repo.archived && !readOnly) throw new HttpError(423, '仓库已归档');

  const branch = String(input.branch || repo.default_branch || 'main');
  const timeout = Math.min(Math.max(Number(input.timeout) || 60000, 1000), 300000);
  const isBare = input.bare === true ? true : BARE_READ_COMMANDS.has(command) && readOnly;

  if (isBare) {
    if (!readOnly || !BARE_READ_COMMANDS.has(command)) {
      throw new HttpError(400, `命令 ${command} 不允许在裸仓库直接执行，请在受控临时工作区运行`);
    }
    if (command === 'symbolic-ref' && args.filter((x) => !x.startsWith('-')).length > 1) throw new HttpError(400, '不允许写 symbolic-ref');
    const r = await run('git', ['-C', git.repoDir(repo), command, ...args], {
      allowError: true, timeout, maxBuffer: 32 * 1024 * 1024, input: input.stdin, env: gitEnv()
    });
    return { command, mode: 'bare', exit_code: r.code, stdout: r.stdout, stderr: r.stderr };
  }

  const dir = tempDir('vibegit-exec-');
  try {
    const cl = await run('git', ['clone', '--no-tags', git.repoDir(repo), dir], { allowError: true, timeout: 180000, env: gitEnv() });
    if (cl.code !== 0) throw new HttpError(422, '临时工作区创建失败', { stderr: cl.stderr });
    await run('git', ['-C', dir, 'remote', 'remove', 'origin'], { allowError: true, env: gitEnv() });
    await run('git', ['-C', dir, 'remote', 'add', 'origin', git.repoDir(repo)], { allowError: true, env: gitEnv() });
    const co = await run('git', ['-C', dir, 'checkout', '-B', input.checkout_branch || `vg-exec-${Date.now()}`, `origin/${branch}`], { allowError: true, env: gitEnv() });
    if (co.code !== 0) {
      const co2 = await run('git', ['-C', dir, 'checkout', branch], { allowError: true, env: gitEnv() });
      if (co2.code !== 0) throw new HttpError(422, `无法检出分支 ${branch}`);
    }
    await run('git', ['-C', dir, 'config', 'user.name', input.author_name || actor?.display_name || actor?.username || 'VibeGit'], { env: gitEnv() });
    await run('git', ['-C', dir, 'config', 'user.email', input.author_email || actor?.email || 'vibe@vibegit.local'], { env: gitEnv() });

    const r = await run('git', ['-C', dir, command, ...args], {
      allowError: true, timeout, maxBuffer: 32 * 1024 * 1024, input: input.stdin, env: gitEnv()
    });
    let pushed = null;
    if (input.push === true) {
      if (r.code !== 0) {
        pushed = { exit_code: null, skipped: true, reason: '命令非零退出，未推送', target_branch: input.target_branch || branch };
      } else {
        const targetBranch = String(input.target_branch || branch);
        if (!/^[A-Za-z0-9][A-Za-z0-9/._-]*$/.test(targetBranch) || targetBranch.includes('..') || targetBranch.startsWith('-')) {
          throw new HttpError(400, '目标分支名无效');
        }
        const p = await run('git', ['-C', dir, 'push', 'origin', `HEAD:refs/heads/${targetBranch}`], {
          allowError: true, timeout: 120000, env: gitEnv({ VIBEGIT_PUSH_USER: actor?.username || '', VIBEGIT_INTERNAL_SECRET: '' })
        });
        pushed = { exit_code: p.code, stderr: p.stderr, target_branch: targetBranch };
      }
    }
    return { command, mode: 'worktree', exit_code: r.code, stdout: r.stdout, stderr: r.stderr, pushed };
  } finally {
    removeDir(dir);
  }
}

module.exports = {
  ALL_GIT_COMMANDS, SAFE_READ_COMMANDS, SERVER_EXEC_ALLOWLIST, BARE_READ_COMMANDS,
  capabilityList, executeServerGit, isReadOnlyArgs
};
