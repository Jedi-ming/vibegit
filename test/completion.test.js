'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createIsolatedEnv } = require('./safe-env');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'vg.js');

function runVg(args, sandbox) {
  const env = createIsolatedEnv(sandbox, {
    VIBEGIT_URL: 'http://127.0.0.1:9',
    VIBEGIT_TOKEN: '',
    VIBEGIT_REPO: '',
    VIBEGIT_DATA_DIR: path.join(sandbox, 'data'),
    VIBEGIT_DB_PATH: path.join(sandbox, 'data', 'completion.db'),
    VIBEGIT_SECRET: 'completion-secret-0123456789abcdef',
  });
  return spawnSync(process.execPath, [BIN, ...args], { cwd: sandbox, encoding: 'utf8', env, input: '' });
}

test('vg completion 为 bash/zsh/fish 离线输出非空补全脚本并包含核心命令与常用 flag', (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-completion-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const markers = { bash: 'complete -F _vg_completions vg', zsh: '#compdef vg', fish: 'complete -c vg' };
  for (const shell of ['bash', 'zsh', 'fish']) {
    const r = runVg(['completion', shell], sandbox);
    assert.equal(r.status, 0, `${shell} 应该以 0 退出: ${r.stderr}`);
    assert.equal(r.stderr, '', `${shell} 不应在 stderr 输出内容`);
    const out = r.stdout;
    assert(out.trim().length > 0, `${shell} 输出不能为空`);
    for (const cmd of ['checkpoint', 'session', 'pr', 'completion']) {
      assert(out.includes(cmd), `${shell} 补全脚本应包含命令 ${cmd}`);
    }
    if (shell === 'fish') {
      assert(out.includes('-l push') && out.includes('-l repo'), `${shell} 补全脚本应包含常用 flag`);
    } else {
      assert(out.includes('--push') && out.includes('--repo'), `${shell} 补全脚本应包含常用 flag`);
    }
    assert(out.includes(markers[shell]), `${shell} 补全脚本缺少对应 shell 的注册语句`);
  }

  if (spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0) {
    const bash = runVg(['completion', 'bash'], sandbox);
    const syntax = spawnSync('bash', ['-n'], { input: bash.stdout, encoding: 'utf8' });
    assert.equal(syntax.status, 0, `bash 补全脚本语法错误: ${syntax.stderr}`);
  }
  if (spawnSync('zsh', ['--version'], { encoding: 'utf8' }).status === 0) {
    const zsh = runVg(['completion', 'zsh'], sandbox);
    const syntax = spawnSync('zsh', ['-n'], { input: zsh.stdout, encoding: 'utf8' });
    assert.equal(syntax.status, 0, `zsh 补全脚本语法错误: ${syntax.stderr}`);
  }
  if (spawnSync('fish', ['--version'], { encoding: 'utf8' }).status === 0) {
    const fish = runVg(['completion', 'fish'], sandbox);
    const syntax = spawnSync('fish', ['-n'], { input: fish.stdout, encoding: 'utf8' });
    assert.equal(syntax.status, 0, `fish 补全脚本语法错误: ${syntax.stderr}`);
  }
});

test('vg completion 对不支持的 shell 以非零状态退出并给出提示', (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-completion-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const invalid = runVg(['completion', 'invalid-shell'], sandbox);
  assert.notEqual(invalid.status, 0, 'invalid-shell 必须非零退出');
  assert.equal(invalid.stdout, '', 'invalid-shell 不应向 stdout 输出补全脚本');
  assert.match(invalid.stderr, /invalid-shell/, '错误信息应指出无效的 shell');
  assert.match(invalid.stderr, /bash/, '错误信息应提示 bash');
  assert.match(invalid.stderr, /zsh/, '错误信息应提示 zsh');
  assert.match(invalid.stderr, /fish/, '错误信息应提示 fish');

  const missing = runVg(['completion'], sandbox);
  assert.notEqual(missing.status, 0, '未指定 shell 必须非零退出');
  assert.match(missing.stderr, /bash\|zsh\|fish|bash.*zsh.*fish/, '错误信息应包含用法提示');
});
