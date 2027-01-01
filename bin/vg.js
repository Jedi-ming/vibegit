#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { api, loadConfig, saveConfig, localGit, detectRepoSlug, CONFIG_FILE } = require('../src/client');

const KNOWN = new Set(['help', '-h', '--help', 'version', '--version', 'serve', 'auth', 'credential', 'clone', 'repo', 'pr', 'issue', 'session', 'checkpoint', 'rewind', 'commit', 'provenance', 'blame-ai', 'review', 'risk', 'context', 'agent', 'merge-queue', 'workflow', 'hooks', 'capabilities', 'mcp', 'git', 'vg-config', 'config', 'completion']);

const COMPLETION_COMMANDS = [
  ['help', '显示 VibeGit 帮助'],
  ['version', '显示 VibeGit 与 Git 版本'],
  ['serve', '启动 VibeGit 服务端'],
  ['auth', '登录、登出与配置凭据助手'],
  ['credential', 'Git 凭据助手入口'],
  ['clone', '克隆仓库并配置凭据'],
  ['repo', '创建、查看与管理仓库'],
  ['pr', '创建、查看与合并 Pull Request'],
  ['issue', '创建、查看与管理 Issue'],
  ['session', '记录与回放 Vibe 会话'],
  ['checkpoint', '创建、列出与恢复检查点'],
  ['rewind', '安全回退到提交或检查点'],
  ['commit', '提交并写入 AI 溯源 notes'],
  ['provenance', '写入 AI 提交溯源'],
  ['blame-ai', 'AI 行级溯源'],
  ['review', '扫描密钥与危险变更'],
  ['risk', '扫描风险变更'],
  ['context', '导出 LLM 上下文包'],
  ['agent', '管理多 Agent 工作树'],
  ['merge-queue', '管理合并队列'],
  ['workflow', '查看与触发 Workflow'],
  ['hooks', '管理 Webhook'],
  ['capabilities', '查看 Git 子命令能力映射'],
  ['mcp', '启动 MCP stdio 服务'],
  ['git', '原样调用系统 Git'],
  ['config', '查看或设置 VibeGit 客户端配置'],
  ['completion', '输出 shell 补全脚本'],
];
const COMPLETION_FLAGS = [
  '--help', '--json', '--repo', '--token', '--url', '--local', '--push', '--base', '--head', '--title',
  '--session', '--agent', '--model', '--label', '--branch', '--remote', '--soft', '--mixed', '--hard',
  '--yes', '--force', '--output', '--squash', '--rebase', '--draft', '--private'
];

function parseArgs(argv) {
  const flags = {};
  const pos = [];
  const bools = new Set([
    'json', 'push', 'all', 'force', 'yes', 'help', 'draft', 'private', 'public', 'no-worktree', 'no-init',
    'prerelease', 'soft', 'mixed', 'hard', 'squash', 'rebase', 'local', 'remote', 'no-checkout',
    'local-checkpoint', 'remote-provenance', 'shallow', 'no-tags', 'bare', 'recursive',
  ]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { pos.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        const key = a.slice(2, eq);
        let val = a.slice(eq + 1);
        if (bools.has(key)) {
          if (val === 'true') val = true;
          else if (val === 'false') val = false;
        }
        flags[key] = val;
        continue;
      }
      const key = a.slice(2);
      if (bools.has(key) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) flags[key] = true;
      else flags[key] = argv[++i];
      continue;
    }
    if (a.startsWith('-') && a.length >= 2 && !/^-\d/.test(a)) {
      const key = a[1];
      if (a.length > 2 && a[2] === '=') { flags[key] = a.slice(3); continue; }
      if (a.length > 2) { flags[key] = a.slice(2); continue; }
      if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) flags[key] = argv[++i];
      else flags[key] = true;
      continue;
    }
    pos.push(a);
  }
  return { flags, pos };
}

function strFlag(v) { return typeof v === 'string' && v !== '' ? v : undefined; }

function isSlug(s) {
  if (typeof s !== 'string') return false;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return false;
  return s.split('/').every((seg) => !seg.startsWith('.') && seg !== '');
}

function slugArg(tail, flags) {
  if (strFlag(flags.repo)) return strFlag(flags.repo);
  if (isSlug(tail[0])) return tail[0];
  const found = tail.find(isSlug);
  return found || detectRepoSlug();
}

function splitSlug(tailPos, flags) {
  if (strFlag(flags.repo)) return { slug: strFlag(flags.repo), rest: tailPos };
  if (isSlug(tailPos[0])) return { slug: tailPos[0], rest: tailPos.slice(1) };
  return { slug: detectRepoSlug(), rest: tailPos };
}

function requireSlug(slug) {
  if (!isSlug(slug)) throw new Error('缺少有效的 owner/repo（可用 --repo owner/repo 指定）');
  return slug;
}

function gitExitCode(r) {
  if (r && typeof r.status === 'number') return r.status;
  if (r && r.signal) {
    const n = os.constants.signals[r.signal];
    if (n) return 128 + n;
  }
  return 1;
}

function out(data, raw = false) {
  if (raw || typeof data === 'string') process.stdout.write(String(data) + (String(data).endsWith('\n') ? '' : '\n'));
  else process.stdout.write(JSON.stringify(data, null, 2) + '\n');
}

function passthroughGit(args) {
  const r = spawnSync('git', args, { stdio: 'inherit' });
  process.exit(gitExitCode(r));
}

function normProtoHost(protocol, host) {
  const proto = String(protocol || '').toLowerCase().replace(/:$/, '');
  let h = String(host || '').toLowerCase().trim();
  try { h = new URL(`${proto || 'https'}://${h}`).host.toLowerCase(); } catch {}
  return { proto, host: h };
}

function credential(action) {
  let input = '';
  try { input = fs.readFileSync(0, 'utf8'); } catch {}
  if (action !== 'get') return;
  const fields = {};
  for (const rawLine of input.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line === '') break;
    const idx = line.indexOf('=');
    if (idx > 0) {
      const k = line.slice(0, idx);
      if (!(k in fields)) fields[k] = line.slice(idx + 1);
    }
  }
  const cfg = loadConfig();
  if (!cfg.token) return;

  let inProto = fields.protocol || '';
  let inHost = fields.host || '';
  if (fields.url) {
    try {
      const u = new URL(fields.url);
      inProto = u.protocol.replace(/:$/, '');
      inHost = u.host;
    } catch { return; }
  }
  const normIn = normProtoHost(inProto, inHost);
  let cfgU;
  try { cfgU = new URL(cfg.url); } catch { return; }
  const cfgProto = cfgU.protocol.replace(/:$/, '').toLowerCase();
  const cfgHost = cfgU.host.toLowerCase();
  if (!normIn.host || normIn.host !== cfgHost || (normIn.proto && normIn.proto !== cfgProto)) return;

  if (fields.path && cfg.repo) {
    const want = String(cfg.repo).replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
    const got = String(fields.path).replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
    if (got !== want && !got.startsWith(want + '/')) return;
  }

  const username = cfg.username || 'token';
  const password = cfg.token;
  if (/[\r\n]/.test(username) || /[\r\n]/.test(password)) {
    process.stderr.write('凭据包含非法换行符，已拒绝输出\n');
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`username=${username}\npassword=${password}\n\n`);
}

function cleanCommitArgs(rawArgs) {
  const valueFlags = new Set(['--agent', '--model', '--session', '--session-id', '--repo', '--prompt', '--prompt-hash']);
  const boolFlags = new Set(['--push', '--remote-provenance', '--local']);
  const gitValueFlags = new Set(['-m', '--message', '-F', '--file', '-C', '--reuse-message', '-c', '--reedit-message', '--author', '--date', '--template', '-t', '--cleanup', '--trailer']);
  const clean = [];
  for (let i = 1; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === '--') { clean.push(...rawArgs.slice(i)); break; }
    if (valueFlags.has(a)) { if (i + 1 < rawArgs.length) i++; continue; }
    if ([...valueFlags, ...boolFlags].some((k) => a.startsWith(k + '='))) continue;
    if (boolFlags.has(a)) continue;
    if (gitValueFlags.has(a)) { clean.push(a); if (i + 1 < rawArgs.length) clean.push(rawArgs[++i]); continue; }
    clean.push(a);
  }
  return clean;
}

function numstatForCommit(sha) {
  const r = localGit(['show', '--numstat', '--format=', sha], { allowError: true });
  let added = 0, deleted = 0;
  const files = [];
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const a = Number(parts[0]), d = Number(parts[1]);
    if (Number.isFinite(a)) added += a;
    if (Number.isFinite(d)) deleted += d;
    files.push(parts.slice(2).join('\t'));
  }
  return { lines_added: added, lines_deleted: deleted, files };
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (!rawArgs.length) return printHelp();
  const head = rawArgs[0];
  if (head === 'help') return rawArgs.length === 1 ? printHelp() : passthroughGit(['help', ...rawArgs.slice(1)]);
  if ((head === '--help' || head === '-h') && rawArgs.length === 1) return printHelp();
  if (head === 'version' || head === '--version') return out('vibegit 0.1.0 (' + localGit(['--version']).stdout.trim() + ')');
  if (head === 'git') return passthroughGit(rawArgs.slice(1));
  if (!KNOWN.has(head)) {
    if (head.startsWith('git-')) return passthroughGit([head.slice(4), ...rawArgs.slice(1)]);
    return passthroughGit(rawArgs);
  }
  if (head === 'credential') return credential(rawArgs[1] || 'get');
  if (head === 'serve') { require('../src/server').start(); return; }
  if (head === 'mcp') { require('../src/mcp').serveStdio(); return; }
  if (head === 'capabilities') {
    const { capabilityList } = require('../src/git-commands');
    const items = capabilityList();
    if (rawArgs.includes('--json')) return out(items);
    const byCat = {};
    for (const c of items) (byCat[c.category] ||= []).push(c.command);
    for (const [cat, cmds] of Object.entries(byCat)) out(`\n${cat} (${cmds.length}):\n  ${cmds.join(', ')}`);
    return out(`\n共收录 ${items.length} 个 Git 子命令。本地执行 vg git <cmd> ... 原样调用 Git。`);
  }

  const parsedArgs = parseArgs(rawArgs);
  const flags = parsedArgs.flags;
  const pos = parsedArgs.pos.slice(1);

  switch (head) {
    case 'auth': {
      const sub = pos[0] || 'status';
      if (sub === 'login') {
        const cfg = loadConfig();
        const newUrl = (strFlag(flags.url) || cfg.url).replace(/\/+$/, '');
        if (strFlag(flags.token)) {
          saveConfig({ url: newUrl, token: flags.token, username: strFlag(flags.username) || cfg.username || '' });
          return out({ ok: true, url: newUrl });
        }
        const username = strFlag(flags.username) || pos[1];
        const password = strFlag(flags.password) || pos[2];
        const r = await api('POST', newUrl + '/api/v1/auth/login', { username, password, name: 'vg-cli' }, { url: newUrl, token: '' });
        saveConfig({ url: newUrl, token: r.token, username: r.user?.username || username || '' });
        return out({ ok: true, user: r.user, token_saved: true });
      }
      if (sub === 'logout') { saveConfig({ token: '' }); return out({ ok: true }); }
      if (sub === 'setup-git') {
        const baseUrl = (strFlag(flags.url) || loadConfig().url || '').replace(/\/+$/, '');
        const u = new URL(baseUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('setup-git 仅支持 http/https 服务器 URL');
        const key = `credential.${baseUrl}.helper`;
        const helper = `!node "${__filename}" credential`;
        localGit(['config', '--global', '--unset-all', key], { allowError: true });
        localGit(['config', '--global', '--add', key, '']);
        localGit(['config', '--global', '--add', key, helper]);
        return out({ ok: true, url: baseUrl, key, helper, message: `已仅为 ${baseUrl} 配置 VibeGit credential helper，未修改全局 credential.helper` });
      }
      const u = await api('GET', '/api/v1/user');
      return out({ url: loadConfig().url, config_file: CONFIG_FILE, user: u.user });
    }

    case 'clone': {
      const src = pos[0];
      if (!src) throw new Error('用法: vg clone <owner/repo> [目录]');
      const isLocalPath = src.startsWith('./') || src.startsWith('../') || src.startsWith('/') || src.startsWith('file://') || fs.existsSync(src);
      if (isLocalPath) return passthroughGit(['clone', ...rawArgs.slice(1)]);

      const isFullUrl = /^(https?|ssh|git):\/\/|^git@/.test(src);
      const cleanSrc = src.replace(/\.git$/, '');
      const url = isFullUrl ? src : `${loadConfig().url.replace(/\/+$/, '')}/${cleanSrc}.git`;
      const helper = `!node "${__filename}" credential`;
      const dest = pos[1] || (isFullUrl ? url.replace(/\/+$/, '').split('/').pop().replace(/\.git$/, '') : cleanSrc.split('/').pop());
      const args = ['-c', 'credential.helper=', '-c', `credential.helper=${helper}`, 'clone', ...(flags.shallow === true ? ['--depth', '1'] : []), url, ...(pos[1] ? [pos[1]] : [])];
      const r = spawnSync('git', args, { stdio: 'inherit' });
      const code = gitExitCode(r);
      if (code !== 0) { process.exitCode = code; return; }
      if (dest && fs.existsSync(path.join(dest, '.git'))) {
        localGit(['-C', dest, 'config', '--local', '--unset-all', 'credential.helper'], { allowError: true });
        localGit(['-C', dest, 'config', '--local', '--add', 'credential.helper', ''], { allowError: true });
        localGit(['-C', dest, 'config', '--local', '--add', 'credential.helper', helper], { allowError: true });
      }
      return;
    }

    case 'repo': {
      const sub = pos[0] || 'list';
      if (sub === 'list') {
        const r = await api('GET', `/api/v1/repos${strFlag(flags.q) ? '?q=' + encodeURIComponent(flags.q) : ''}`);
        return out(r.items || r);
      }
      if (sub === 'create') {
        const name = strFlag(flags.name) || pos[1];
        if (!name) throw new Error('用法: vg repo create <name> [--owner org] [--private]');
        const body = { name, description: flags.description || '', private: flags.private === true, auto_init: !flags['no-init'], gitignore: flags.gitignore, default_branch: flags['default-branch'] || 'main', owner: strFlag(flags.owner), import_url: flags['import-url'] };
        return out(await api('POST', strFlag(flags.org) ? `/api/v1/orgs/${encodeURIComponent(flags.org)}/repos` : '/api/v1/user/repos', body));
      }
      if (sub === 'branch' || sub === 'tag') {
        const tail = pos.slice(1);
        const { slug, rest } = tail.length >= 2 ? splitSlug(tail, flags) : { slug: strFlag(flags.repo) || detectRepoSlug(), rest: tail };
        requireSlug(slug);
        const name = strFlag(flags.name) || rest[0];
        if (sub === 'branch') return out(await api('POST', `/api/v1/repos/${slug}/branches`, { name, from: flags.from }));
        return out(await api('POST', `/api/v1/repos/${slug}/tags`, { name, target: flags.target }));
      }
      const { slug } = splitSlug(pos.slice(1), flags);
      requireSlug(slug);
      if (sub === 'get') return out(await api('GET', `/api/v1/repos/${slug}`));
      if (sub === 'delete') return out(await api('DELETE', `/api/v1/repos/${slug}`));
      if (sub === 'fork') return out(await api('POST', `/api/v1/repos/${slug}/fork`, { owner: flags.owner, organization: flags.org }));
      throw new Error(`未知 repo 子命令: ${sub}`);
    }

    case 'pr': {
      const sub = pos[0] || 'list';
      const { slug, rest } = splitSlug(pos.slice(1), flags);
      requireSlug(slug);
      if (sub === 'list') return out(await api('GET', `/api/v1/repos/${slug}/pulls?state=${encodeURIComponent(flags.state || 'open')}`));
      if (sub === 'create') {
        const curBranch = localGit(['branch', '--show-current'], { allowError: true }).stdout.trim();
        return out(await api('POST', `/api/v1/repos/${slug}/pulls`, { title: strFlag(flags.title) || rest[0] || 'Vibe Coding PR', body: flags.body || '', head: strFlag(flags.head) || curBranch, base: flags.base, draft: flags.draft === true }));
      }
      const num = flags.number !== undefined && flags.number !== true ? flags.number : rest.find((x) => /^\d+$/.test(x));
      if (sub === 'view' || sub === 'get') return out(await api('GET', `/api/v1/repos/${slug}/pulls/${num}`));
      if (sub === 'merge') return out(await api('PUT', `/api/v1/repos/${slug}/pulls/${num}/merge`, { merge_method: flags.squash ? 'squash' : (flags.rebase ? 'rebase' : (flags.method || 'merge')) }));
      if (sub === 'close') return out(await api('PATCH', `/api/v1/repos/${slug}/pulls/${num}`, { state: 'closed' }));
      if (sub === 'enqueue') return out(await api('POST', `/api/v1/repos/${slug}/pulls/${num}/enqueue`, {}));
      throw new Error(`未知 pr 子命令: ${sub}`);
    }

    case 'issue': {
      const sub = pos[0] || 'list';
      const { slug, rest } = splitSlug(pos.slice(1), flags);
      requireSlug(slug);
      if (sub === 'list') return out(await api('GET', `/api/v1/repos/${slug}/issues?state=${encodeURIComponent(flags.state || 'open')}`));
      if (sub === 'create') {
        const title = strFlag(flags.title) || rest.join(' ');
        return out(await api('POST', `/api/v1/repos/${slug}/issues`, { title, body: flags.body || '', labels: flags.labels ? String(flags.labels).split(',') : [] }));
      }
      const issueNum = flags.number !== undefined && flags.number !== true ? flags.number : rest[0];
      if (sub === 'close') return out(await api('PATCH', `/api/v1/repos/${slug}/issues/${issueNum}`, { state: 'closed' }));
      if (sub === 'comment') {
        const bodyTail = (flags.number !== undefined && flags.number !== true) ? rest : rest.slice(1);
        const body = typeof flags.body === 'string' ? flags.body : bodyTail.join(' ');
        return out(await api('POST', `/api/v1/repos/${slug}/issues/${issueNum}/comments`, { body }));
      }
      throw new Error(`未知 issue 子命令: ${sub}`);
    }

    case 'session': {
      const sub = pos[0] || 'list';
      const { slug, rest } = splitSlug(pos.slice(1), flags);
      requireSlug(slug);
      if (sub === 'list') return out(await api('GET', `/api/v1/repos/${slug}/vibe/sessions`));
      if (sub === 'start') {
        const body = { goal: strFlag(flags.goal) || rest.join(' ') || undefined, spec: strFlag(flags.spec) || '', agent: strFlag(flags.agent) || 'codex', model: strFlag(flags.model) || '' };
        if (strFlag(flags.name)) body.name = flags.name;
        const s = await api('POST', `/api/v1/repos/${slug}/vibe/sessions`, body);
        const gitDir = localGit(['rev-parse', '--git-dir'], { allowError: true }).stdout.trim();
        if (gitDir) fs.writeFileSync(path.join(gitDir, 'vibe-session'), s.id);
        return out(s);
      }
      const flagSid = strFlag(flags['session-id']) || strFlag(flags.session);
      const sid = flagSid || rest[0];
      const afterSid = flagSid ? rest : rest.slice(1);
      if (sub === 'show' || sub === 'replay') return out(await api('GET', `/api/v1/repos/${slug}/vibe/sessions/${encodeURIComponent(sid)}`));
      if (sub === 'event') {
        const content = typeof flags.content === 'string' ? flags.content : afterSid.join(' ');
        return out(await api('POST', `/api/v1/repos/${slug}/vibe/sessions/${encodeURIComponent(sid)}/events`, { type: flags.type || 'message', role: flags.role || 'user', content }));
      }
      if (sub === 'fork') return out(await api('POST', `/api/v1/repos/${slug}/vibe/sessions/${encodeURIComponent(sid)}/fork`, { name: flags.name }));
      if (sub === 'close') return out(await api('PATCH', `/api/v1/repos/${slug}/vibe/sessions/${encodeURIComponent(sid)}`, { status: flags.status || 'completed' }));
      throw new Error(`未知 session 子命令: ${sub}`);
    }

    case 'checkpoint': {
      const sub = pos[0] || 'list';
      const { slug, rest } = splitSlug(pos.slice(1), flags);
      if (sub === 'create') {
        const insideWorkTree = localGit(['rev-parse', '--is-inside-work-tree'], { allowError: true }).stdout.includes('true');
        if (flags.remote === true || !insideWorkTree) {
          requireSlug(slug);
          return out(await api('POST', `/api/v1/repos/${slug}/vibe/checkpoints`, { session_id: strFlag(flags.session) || strFlag(flags['session-id']), branch: flags.branch, label: strFlag(flags.label) || rest[0], summary: flags.summary }));
        }
        return out(await localCheckpoint(flags, slug));
      }
      if (sub === 'list') {
        if (flags.local === true) {
          const refs = localGit(['for-each-ref', '--format=%(refname) %(objectname) %(subject)', 'refs/vibe/checkpoints'], { allowError: true }).stdout;
          return out(refs || '(无本地检查点)', true);
        }
        requireSlug(slug);
        return out(await api('GET', `/api/v1/repos/${slug}/vibe/checkpoints${strFlag(flags.session) ? '?session_id=' + encodeURIComponent(flags.session) : ''}`));
      }
      if (sub === 'restore' || sub === 'rewind') {
        const cp = strFlag(flags.checkpoint) || rest[0];
        if (flags.local === true || !slug || /^[0-9a-f]{7,40}$/.test(cp || '') || (cp && localGit(['rev-parse', '--verify', `refs/vibe/checkpoints/${cp}`], { allowError: true }).code === 0)) {
          return localRestore(cp, flags);
        }
        requireSlug(slug);
        return out(await api('POST', `/api/v1/repos/${slug}/vibe/checkpoints/${cp}/restore`, { target_branch: flags.branch, mode: flags['new-branch'] ? 'new-branch' : 'branch' }));
      }
      throw new Error(`未知 checkpoint 子命令: ${sub}`);
    }

    case 'rewind': {
      const slug = slugArg(pos, flags);
      const posTarget = pos.filter((x) => x !== slug);
      const target = strFlag(flags.target) || posTarget[0];
      if (!target) throw new Error('用法: vg rewind <commit|checkpoint-id>');
      if (/^[0-9a-f]{7,40}$/.test(target) && localGit(['cat-file', '-t', target], { allowError: true }).code === 0) return localRestore(target, flags);
      requireSlug(slug);
      return out(await api('POST', `/api/v1/repos/${slug}/vibe/checkpoints/${encodeURIComponent(target)}/restore`, {}));
    }

    case 'commit': {
      const clean = cleanCommitArgs(rawArgs);
      const r = spawnSync('git', ['commit', ...clean], { stdio: 'inherit' });
      if (gitExitCode(r) !== 0) { process.exitCode = gitExitCode(r); return; }
      const sha = localGit(['rev-parse', 'HEAD']).stdout.trim();
      const sInfo = strFlag(flags.session) ? { id: flags.session } : currentSessionInfo();
      const promptHash = strFlag(flags['prompt-hash']) || (strFlag(flags.prompt) ? crypto.createHash('sha256').update(flags.prompt).digest('hex') : '');
      const stats = numstatForCommit(sha);
      const payload = {
        session_id: sInfo.id || null,
        agent: strFlag(flags.agent) || 'human',
        model: strFlag(flags.model) || '',
        ...(promptHash ? { prompt_hash: promptHash } : {}),
        lines_added: stats.lines_added,
        lines_deleted: stats.lines_deleted,
        files: stats.files,
      };
      localGit(['notes', '--ref=vibe', 'add', '-f', '-m', JSON.stringify(payload), sha], { allowError: true });
      if (flags.push === true || flags['remote-provenance'] === true) {
        const slug = strFlag(flags.repo) || detectRepoSlug();
        try { await api('POST', `/api/v1/repos/${slug}/vibe/provenance`, { commit_sha: sha, ...payload }); } catch (e) { process.stderr.write(`远端溯源记录跳过: ${e.message}\n`); }
      }
      return out({ commit: sha, note_ref: 'refs/notes/vibe', agent: payload.agent });
    }

    case 'provenance': {
      const slug = requireSlug(strFlag(flags.repo) || detectRepoSlug());
      const body = { commit_sha: strFlag(flags.sha) || pos.find((x) => /^[0-9a-f]{7,40}$/.test(x)), session_id: strFlag(flags.session), agent: strFlag(flags.agent) || 'ai', model: flags.model };
      if (strFlag(flags.prompt)) body.prompt = flags.prompt;
      return out(await api('POST', `/api/v1/repos/${slug}/vibe/provenance`, body));
    }

    case 'blame-ai': {
      const { slug, rest } = splitSlug(pos, flags);
      const nonOpts = rest.filter((x) => !x.startsWith('-'));
      const pathLike = nonOpts.filter((x) => x.includes('/') || x.includes('.') || fs.existsSync(x));
      const p = strFlag(flags.path) || pathLike[pathLike.length - 1] || nonOpts[nonOpts.length - 1];
      if (!p) throw new Error('用法: vg blame-ai [owner/repo] <file> [--local]');
      const insideWorkTree = localGit(['rev-parse', '--is-inside-work-tree'], { allowError: true }).stdout.includes('true');
      if (flags.local === true || (!strFlag(flags.repo) && insideWorkTree)) {
        const lines = localGit(['blame', '--line-porcelain', '--', p]).stdout;
        const shas = [...new Set(lines.split('\n').map((l) => l.match(/^([0-9a-f]{40}) /)?.[1]).filter(Boolean))];
        const map = {};
        for (const s of shas) {
          const n = localGit(['notes', '--ref=vibe', 'show', s], { allowError: true });
          if (n.code === 0) { try { map[s] = JSON.parse(n.stdout); } catch {} }
        }
        return out({ path: p, commits: Object.entries(map).map(([sha, v]) => ({ sha, ...v })) });
      }
      requireSlug(slug);
      return out(await api('GET', `/api/v1/repos/${slug}/git/blame-ai?path=${encodeURIComponent(p)}`));
    }

    case 'review': case 'risk': {
      const slug = slugArg(pos, flags);
      if (localGit(['rev-parse', '--is-inside-work-tree'], { allowError: true }).stdout.includes('true') && flags.local === true) {
        const patch = localGit(['diff', `${flags.base || 'HEAD'}`]).stdout + '\n' + localGit(['diff', '--cached']).stdout;
        const { scanPatch } = require('../src/vibe');
        return out(scanPatch(patch, []));
      }
      requireSlug(slug);
      return out(await api('POST', `/api/v1/repos/${slug}/vibe/risk-scan`, { base: flags.base, head: flags.head || 'HEAD' }).catch(() => {
        const { scanPatch } = require('../src/vibe');
        return scanPatch(localGit(['diff', flags.base || 'HEAD']).stdout, []);
      }));
    }

    case 'context': {
      const slug = requireSlug(slugArg(pos, flags));
      const b = await api('POST', `/api/v1/repos/${slug}/vibe/context`, { ref: flags.ref, session_id: flags.session, max_bytes: flags['max-bytes'] ? Number(flags['max-bytes']) : undefined, paths: flags.paths ? String(flags.paths).split(',') : undefined });
      if (strFlag(flags.output) || strFlag(flags.o)) {
        const file = strFlag(flags.output) || flags.o;
        fs.writeFileSync(file, b.prompt);
        out({ file, estimated_tokens: b.estimated_tokens });
      } else out(b.prompt, true);
      return;
    }

    case 'agent': {
      const sub = pos[0] || 'list';
      const { slug, rest } = splitSlug(pos.slice(1), flags);
      requireSlug(slug);
      const aid = strFlag(flags.id) || rest[0];
      if (sub === 'list') return out(await api('GET', `/api/v1/repos/${slug}/vibe/agents`));
      if (sub === 'spawn') {
        const flagName = strFlag(flags.name);
        const task = strFlag(flags.task) || (flagName ? rest : rest.slice(1)).join(' ');
        return out(await api('POST', `/api/v1/repos/${slug}/vibe/agents`, { name: flagName || rest[0], task, model: flags.model, base: flags.base, command: flags.run || flags.command, create_worktree: !flags['no-worktree'] }));
      }
      if (sub === 'sync') return out(await api('POST', `/api/v1/repos/${slug}/vibe/agents/${aid}/sync`, {}));
      if (sub === 'diff') return out(await api('GET', `/api/v1/repos/${slug}/vibe/agents/${aid}/diff`));
      if (sub === 'remove') return out(await api('DELETE', `/api/v1/repos/${slug}/vibe/agents/${aid}`));
      throw new Error(`未知 agent 子命令: ${sub}`);
    }

    case 'merge-queue': {
      const sub = pos[0] || 'list';
      const { slug, rest } = splitSlug(pos.slice(1), flags);
      requireSlug(slug);
      if (sub === 'list') return out(await api('GET', `/api/v1/repos/${slug}/vibe/merge-queue`));
      if (sub === 'add') return out(await api('POST', `/api/v1/repos/${slug}/vibe/merge-queue`, { branch: strFlag(flags.branch) || rest[0], pull_number: flags.pr, method: flags.method }));
      if (sub === 'process') return out(await api('POST', `/api/v1/repos/${slug}/vibe/merge-queue/process`, {}));
      throw new Error(`未知 merge-queue 子命令: ${sub}`);
    }

    case 'workflow': {
      const sub = pos[0] || 'list';
      const { slug, rest } = splitSlug(pos.slice(1), flags);
      requireSlug(slug);
      if (sub === 'list') return out(await api('GET', `/api/v1/repos/${slug}/workflows`));
      if (sub === 'runs') return out(await api('GET', `/api/v1/repos/${slug}/workflow-runs`));
      if (sub === 'logs') { const r = await api('GET', `/api/v1/repos/${slug}/workflow-runs/${strFlag(flags.run) || rest[0]}`); return out(r.logs, true); }
      if (sub === 'run' || sub === 'dispatch') return out(await api('POST', `/api/v1/repos/${slug}/workflows/${encodeURIComponent(strFlag(flags.name) || rest[0])}/dispatch`, { ref: flags.ref }));
      throw new Error(`未知 workflow 子命令: ${sub}`);
    }

    case 'hooks': {
      const sub = pos[0] || 'list';
      const { slug, rest } = splitSlug(pos.slice(1), flags);
      requireSlug(slug);
      if (sub === 'list') return out(await api('GET', `/api/v1/repos/${slug}/hooks`));
      if (sub === 'create') return out(await api('POST', `/api/v1/repos/${slug}/hooks`, { url: strFlag(flags.url) || rest[0], secret: flags.secret, events: flags.events ? String(flags.events).split(',') : ['push'] }));
      throw new Error(`未知 hooks 子命令: ${sub}`);
    }

    case 'config':
    case 'vg-config': {
      if (strFlag(flags.url) || strFlag(flags.token)) {
        saveConfig({ ...(strFlag(flags.url) ? { url: flags.url } : {}), ...(strFlag(flags.token) ? { token: flags.token } : {}) });
      }
      const cfg = loadConfig();
      return out({ ...cfg, token: cfg.token ? '***已配置***' : '' });
    }

    case 'completion': {
      const shell = pos[0];
      const script = completionScript(shell);
      if (!script) throw new Error(`不支持的 shell: ${shell || '(未指定)'}。用法: vg completion <bash|zsh|fish>`);
      return out(script, true);
    }

    default:
      return passthroughGit(rawArgs);
  }
}

function currentSessionInfo() {
  const gitDir = localGit(['rev-parse', '--git-dir'], { allowError: true }).stdout.trim();
  try { return { id: fs.readFileSync(path.join(gitDir, 'vibe-session'), 'utf8').trim() }; } catch { return {}; }
}

async function localCheckpoint(flags = {}, slug = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-index-'));
  try {
    const userName = localGit(['config', 'user.name'], { allowError: true }).stdout.trim() || 'VibeGit Checkpoint';
    const userEmail = localGit(['config', 'user.email'], { allowError: true }).stdout.trim() || 'checkpoint@vibegit.local';
    const env = { GIT_INDEX_FILE: path.join(dir, 'index'), GIT_AUTHOR_NAME: userName, GIT_AUTHOR_EMAIL: userEmail, GIT_COMMITTER_NAME: userName, GIT_COMMITTER_EMAIL: userEmail };
    const headR = localGit(['rev-parse', '--verify', 'HEAD'], { allowError: true });
    const head = headR.code === 0 ? headR.stdout.trim() : '';
    localGit(head ? ['read-tree', head] : ['read-tree', '--empty'], { env });
    localGit(['add', '-A'], { env });
    const tree = localGit(['write-tree'], { env }).stdout.trim();
    const sessionId = strFlag(flags.session) || strFlag(flags['session-id']) || currentSessionInfo().id || 'local';
    const msg = `vibe(checkpoint): ${strFlag(flags.label) || 'snapshot'}\n\nVibe-Session: ${sessionId}\nVibe-Agent: ${strFlag(flags.agent) || 'local'}`;
    const args = ['commit-tree', tree, '-m', msg];
    if (head) args.push('-p', head);
    const sha = localGit(args, { env }).stdout.trim();
    const zero = '0000000000000000000000000000000000000000';
    let ref = '';
    for (let attempt = 0; attempt < 5; attempt++) {
      const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '') + '-' + Date.now() % 1000;
      const candidate = `refs/vibe/checkpoints/local/${ts}-${crypto.randomBytes(3).toString('hex')}`;
      const u = localGit(['update-ref', candidate, sha, zero], { allowError: true });
      if (u.code === 0) { ref = candidate; break; }
    }
    if (!ref) throw new Error('创建本地检查点引用失败');
    let remote = null;
    if (flags.push === true) {
      if (!isSlug(slug)) throw new Error('推送远端检查点需要有效的 owner/repo');
      const remoteRef = `refs/vibe-upload/local/${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
      const p = localGit(['push', 'origin', `${sha}:${remoteRef}`], { allowError: true });
      if (p.code !== 0) throw new Error(`推送检查点对象失败: ${p.stderr}`);
      const sessionId = strFlag(flags.session) || currentSessionInfo().id || '';
      remote = await api('POST', `/api/v1/repos/${slug}/vibe/checkpoints`, {
        commit_sha: sha, uploaded_ref: remoteRef, label: strFlag(flags.label) || '本地快照',
        ...(flags.branch ? { branch: flags.branch } : {}), ...(sessionId ? { session_id: sessionId } : {})
      });
    }
    return { commit_sha: sha, ref, head: head || null, dirty_snapshot: true, real_index_untouched: true, remote };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function protectIgnoredFiles(sha) {
  const ignored = localGit(['ls-files', '--others', '--ignored', '--exclude-standard', '--full-name', '-z', '--', ':/']).stdout;
  if (!ignored) return;
  const insensitive = localGit(['config', '--bool', 'core.ignorecase'], { allowError: true }).stdout.trim() === 'true';
  const paths = output => new Set((insensitive ? output.toLowerCase() : output).split('\0').filter(Boolean));
  const local = paths(ignored);
  const target = paths(localGit(['ls-tree', '-r', '--full-tree', '--name-only', '-z', sha]).stdout);
  // Either side can be a file that the other side needs as a directory.
  function check(files, other) {
    for (let file of files) {
      while (file) {
        if (other.has(file)) throw new Error('目标将覆盖 Git 忽略的本地文件，已停止回退。请先移走冲突文件。');
        const slash = file.lastIndexOf('/');
        if (slash < 0) break;
        file = file.slice(0, slash);
      }
    }
  }
  check(local, target);
  check(target, local);
}

async function localRestore(target, flags = {}) {
  if (!target) throw new Error('缺少提交或检查点引用');
  const resolved = localGit(['rev-parse', '--verify', `${target}^{commit}`], { allowError: true });
  if (resolved.code !== 0 || !/^[0-9a-f]{40}$/.test(resolved.stdout.trim())) {
    throw new Error(`目标 "${target}" 不是本地存在的 Git commit，无法恢复`);
  }
  const sha = resolved.stdout.trim();
  const mode = flags.soft === true ? '--soft' : (flags.mixed === true ? '--mixed' : '--hard');
  const ts = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(3).toString('hex');
  const safetyBranch = `vibe/safety-local/${ts}-${rand}`;
  const head = localGit(['rev-parse', '--verify', 'HEAD'], { allowError: true }).stdout.trim();
  if (mode === '--hard') protectIgnoredFiles(sha);
  const status = localGit(['status', '--porcelain', '--untracked-files=normal']).stdout;
  let dirtySnapshot = null;
  if (status.trim()) {
    const cp = await localCheckpoint({ label: '自动恢复前保护脏工作区' }, '');
    dirtySnapshot = { commit_sha: cp.commit_sha, ref: cp.ref };
  }
  if (head) localGit(['branch', safetyBranch, head]);
  localGit(['reset', mode, sha]);
  const recovery = head
    ? `git reset --hard ${safetyBranch}` + (dirtySnapshot ? ` # 原脏工作区快照见 ${dirtySnapshot.ref} (${dirtySnapshot.commit_sha.slice(0, 8)})` : '')
    : '';
  return out({ restored_to: sha, mode, safety_branch: head ? safetyBranch : null, dirty_snapshot: dirtySnapshot, recovery });
}

function completionScript(shell) {
  if (!['bash', 'zsh', 'fish'].includes(shell)) return null;
  const names = COMPLETION_COMMANDS.map(([c]) => c).join(' ');
  const flags = COMPLETION_FLAGS.join(' ');
  if (shell === 'bash') return `# bash completion for VibeGit (vg)
_vg_completions() {
  local cur
  cur="\${COMP_WORDS[COMP_CWORD]}"
  if [ "\${COMP_WORDS[1]}" = "completion" ] && [ "\${COMP_CWORD}" -eq 2 ]; then
    COMPREPLY=( \$(compgen -W "bash zsh fish" -- "\$cur") )
    return 0
  fi
  if [ "\$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( \$(compgen -W "${names} ${flags}" -- "\$cur") )
    return 0
  fi
  COMPREPLY=( \$(compgen -W "${flags}" -- "\$cur") )
  return 0
}
complete -F _vg_completions vg
`;
  if (shell === 'zsh') return `#compdef vg
_vg() {
  local -a commands
  commands=(
${COMPLETION_COMMANDS.map(([c, d]) => `    '${c}:${d}'`).join('\n')}
  )
  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi
  if [[ "\${words[2]}" == "completion" ]] && (( CURRENT == 3 )); then
    compadd bash zsh fish
    return
  fi
  compadd -- ${flags}
}
if [ "\${funcstack[1]}" = "_vg" ]; then
  _vg "\$@"
else
  compdef _vg vg
fi
`;
  return `# fish completion for VibeGit (vg)
${COMPLETION_COMMANDS.map(([c, d]) => `complete -c vg -f -n '__fish_use_subcommand' -a '${c}' -d '${d.replace(/'/g, "\\'")}'`).join('\n')}
complete -c vg -f -n '__fish_seen_subcommand_from completion' -a 'bash zsh fish'
${COMPLETION_FLAGS.map((f) => `complete -c vg -n 'not __fish_use_subcommand' -l ${f.slice(2)}`).join('\n')}
complete -c vg -s h -l help -d '显示帮助'
`;
}

function printHelp() {
  out(`VibeGit (vg) — Git 原生代码托管 + Vibe Coding 协作工具
注意：Git config 请用 vg git config ...（vg config 用于查看/设置 VibeGit 自身配置，别名 vg vg-config）
帮助：vg help 显示本帮助；Git 子命令帮助请用 vg git help <cmd>（如 vg git help status）
透传：未识别的首参数默认原样透传给 git（如 vg -C dir status、vg --exec-path、vg filter-branch、外置 git-foo）
版本：vg version 显示 VibeGit 版本；vg git version 显示原生 Git 版本

用法:
  vg auth login --url http://127.0.0.1:3000 --username admin --password admin123
  vg auth setup-git                         仅为 VibeGit 服务器 URL 配置主机级凭据助手（保留全局 helper）
  vg git <任意 git 子命令> [参数...]          原样调用系统 Git（完整 Git 功能）
  vg repo create <name> [--owner ORG] [--private] [--gitignore node] [--import-url URL]
  vg clone <owner/repo|本地路径> [目录]      本地路径直接透传 git clone；远端克隆自动配置凭据
  vg pr create <owner/repo> --title T --head B [--base main]
  vg pr merge <owner/repo> <number> [--squash|--rebase]
  vg issue create <owner/repo> --title T
  vg session start <owner/repo> [--goal "..."] [--agent codex --model ...]
  vg session event <owner/repo> <session> --type prompt --content "..."
  vg checkpoint create [owner/repo] --label L [--push]   默认本地脏工作区快照（不改 index）
  vg checkpoint create <owner/repo> --remote --session ID  服务端分支检查点
  vg checkpoint list [owner/repo] | --local
  vg rewind <commit|checkpoint-id> [--soft|--mixed|--hard] 恢复并自动保护当前脏区与原 HEAD
  vg commit [git commit 参数] [--agent A --model M --push] 提交并写本地 vibe notes（显式 --push 才上报）
  vg blame-ai [owner/repo] <file> [--local]               AI 行级溯源
  vg review [owner/repo] [--local]                        密钥/危险命令/依赖变更扫描
  vg context [owner/repo] [--session ID] [-o context.md]  导出 LLM 上下文包
  vg agent spawn <owner/repo> <name> --task "..." [--run "npm test"]
  vg merge-queue add <owner/repo> <branch>
  vg workflow list|runs|run <owner/repo> ...
  vg mcp                                   启动 MCP stdio 服务
  vg completion <bash|zsh|fish>            输出 shell 补全脚本
  vg capabilities [--json]                 查看 Git 子命令能力映射`);
}

module.exports = { parseArgs, slugArg, isSlug, gitExitCode, cleanCommitArgs, credential, localCheckpoint, localRestore };
if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`错误: ${e.message}\n`);
    if (e.details) process.stderr.write(JSON.stringify(e.details, null, 2) + '\n');
    process.exit(1);
  });
}
