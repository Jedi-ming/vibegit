'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const config = require('./config');
const store = require('./db');
const { isolatedGitEnv } = require('./git-env');
const { HttpError, run, runBuffer, assertName, assertRef, assertRelativePath, tempDir, removeDir, matchPattern } = require('./util');

const ZERO = '0000000000000000000000000000000000000000';
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const repoDir = (repo) => path.join(config.REPOS_DIR, assertName(repo.owner_name, '所有者'), `${assertName(repo.name, '仓库名')}.git`);
const git = (repo, args, opts = {}) => run('git', ['-C', repoDir(repo), ...args], opts);
const gitBuffer = (repo, args, opts = {}) => runBuffer('git', ['-C', repoDir(repo), ...args], opts);

const lockChains = new Map();
function withRepoLock(key, fn) {
  const mapKey = String(key);
  const prev = lockChains.get(mapKey) || Promise.resolve();
  const runNext = prev.then(() => fn(), () => fn());
  const tail = runNext.then(() => {}, () => {});
  lockChains.set(mapKey, tail);
  return runNext.finally(() => { if (lockChains.get(mapKey) === tail) lockChains.delete(mapKey); });
}
function withLocks(keys, fn) {
  const sorted = [...new Set(keys.map(String))].sort();
  const step = (i) => (i >= sorted.length ? fn() : withRepoLock(sorted[i], () => step(i + 1)));
  return step(0);
}
const repoLockKey = (repo, ref) => `${repoDir(repo)}::${ref}`;
const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const shDQuote = (s) => `"${String(s).replace(/(["\\$`])/g, '\\$1')}"`;

function assertRepoWritable(repo) {
  if (repo?.archived) throw new HttpError(423, '仓库已归档，禁止写入');
  if (repo?.status === 'deleting') throw new HttpError(423, '仓库正在删除，禁止写入');
}

function normalizeBranchName(name) {
  if (typeof name !== 'string') throw new HttpError(400, '分支名无效');
  const bare = name.startsWith('refs/heads/') ? name.slice(11) : (name.startsWith('refs/') ? null : name);
  if (!bare || bare.startsWith('-') || bare.startsWith('/')) throw new HttpError(400, '无效的分支名称');
  assertRef(bare);
  return bare;
}
const branchFullRef = (branch) => `refs/heads/${normalizeBranchName(branch)}`;

function installHooks(repo) {
  const dir = path.join(repoDir(repo), 'hooks');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ['pre-receive', 'post-receive']) {
    const target = path.join(__dirname, 'hooks', `${name}.js`);
    const dest = path.join(dir, name);
    const script = [
      '#!/bin/sh',
      `export VIBEGIT_DB=${shQuote(config.DB_PATH)}`,
      `export VIBEGIT_REPO_ID=${shQuote(repo.id)}`,
      `export VIBEGIT_REPO_FULL_NAME=${shQuote(`${repo.owner_name}/${repo.name}`)}`,
      `export GIT_DIR=${shQuote(repoDir(repo))}`,
      `export VIBEGIT_INTERNAL_URL=${shQuote(`${config.BASE_URL}/internal/git-event`)}`,
      `export VIBEGIT_SECRET_FILE="${String(config.SECRET_FILE).replace(/"/g, '\\"')}"`,
      `exec ${shQuote(process.execPath)} ${shQuote(target)}`,
      ''
    ].join('\n');
    fs.writeFileSync(dest, script, { mode: 0o700 });
    fs.chmodSync(dest, 0o700);
  }
}

async function initRepo(repo, initialBranch = 'main') {
  initialBranch = normalizeBranchName(initialBranch);
  fs.mkdirSync(path.dirname(repoDir(repo)), { recursive: true });
  await run('git', ['init', '--bare', `--initial-branch=${initialBranch}`, repoDir(repo)]);
  await run('git', ['-C', repoDir(repo), 'config', 'http.receivepack', 'true']);
  await run('git', ['-C', repoDir(repo), 'config', 'receive.advertisePushOptions', 'true']);
  await run('git', ['-C', repoDir(repo), 'config', 'uploadpack.hideRefs', 'refs/vibe/']);
  await run('git', ['-C', repoDir(repo), 'config', '--add', 'uploadpack.hideRefs', 'refs/vibe-upload/']);
  await run('git', ['-C', repoDir(repo), 'config', 'uploadpack.allowFilter', 'true']);
  await run('git', ['-C', repoDir(repo), 'config', 'uploadpack.allowReachableSHA1InWant', 'true']);
  await run('git', ['-C', repoDir(repo), 'config', 'receive.denyNonFastForwards', 'false']);
  await run('git', ['-C', repoDir(repo), 'config', 'receive.denyDeletes', 'false']);
  await run('git', ['-C', repoDir(repo), 'config', 'core.logAllRefUpdates', 'true']);
  installHooks(repo);
}

async function updateDefaultBranch(repo) {
  const head = await git(repo, ['symbolic-ref', 'HEAD'], { allowError: true });
  const exists = await refExists(repo, `refs/heads/${repo.default_branch}`);
  if (exists && head.stdout.trim() !== `refs/heads/${repo.default_branch}`) await git(repo, ['symbolic-ref', 'HEAD', `refs/heads/${repo.default_branch}`]);
}

async function refExists(repo, ref) {
  assertRef(ref);
  const args = ref.startsWith('refs/') ? ['show-ref', '--verify', '--quiet', ref] : ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`];
  const r = await git(repo, args, { allowError: true });
  return r.code === 0;
}

async function exactRefSha(repo, fullRef) {
  assertRef(fullRef);
  const r = await git(repo, ['rev-parse', '--verify', '--quiet', `${fullRef}^{commit}`], { allowError: true });
  return r.code === 0 ? r.stdout.trim() : null;
}
const branchSha = (repo, branch) => exactRefSha(repo, `refs/heads/${normalizeBranchName(branch)}`);

async function resolveCommit(repo, ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 240 || ref.startsWith('-') || /[\s\x00-\x1f\\]/.test(ref)) throw new HttpError(400, `无效的引用名称: ${String(ref).slice(0, 80)}`);
  const r = await git(repo, ['rev-parse', '--verify', `${ref}^{commit}`], { allowError: true });
  if (r.code !== 0) throw new HttpError(404, `引用不存在: ${ref}`);
  return r.stdout.trim();
}
async function resolveBranchCommit(repo, branch) {
  const full = branchFullRef(branch);
  const sha = await exactRefSha(repo, full);
  if (!sha) throw new HttpError(404, `分支不存在: ${branch}`);
  return sha;
}
async function defaultBranchExists(repo) { return refExists(repo, `refs/heads/${repo.default_branch}`); }

function isProtected(repo, branch) {
  const rules = store.all('SELECT pattern FROM branch_rules WHERE repo_id=?', repo.id);
  return rules.some((r) => matchPattern(r.pattern, branch));
}

async function listBranches(repo) {
  const fmt = '%(refname)%00%(objectname)%00%(committerdate:iso-strict)%00%(subject)%00%(upstream)';
  const r = await git(repo, ['for-each-ref', `--format=${fmt}`, 'refs/heads'], { allowError: true });
  if (r.code !== 0) throw new HttpError(500, '读取分支列表失败', { stderr: r.stderr });
  const records = r.stdout.trim() ? r.stdout.trim().split('\n') : [];
  return records.map((line) => {
    const [full, sha, date, subject, upstream] = line.split('\0');
    const name = full.startsWith('refs/heads/') ? full.slice(11) : full;
    return { name, sha, commit: { sha, date, subject }, date, upstream: upstream || null, protected: isProtected(repo, name) };
  });
}

async function listTags(repo) {
  const fmt = '%(refname)%00%(objectname)%00%(*objectname)%00%(*objecttype)%00%(creatordate:iso-strict)%00%(subject)';
  const r = await git(repo, ['for-each-ref', `--format=${fmt}`, '--sort=-creatordate', 'refs/tags'], { allowError: true });
  if (r.code !== 0) throw new HttpError(500, '读取标签列表失败', { stderr: r.stderr });
  return r.stdout.trim().split('\n').filter(Boolean).map((line) => {
    const [full, sha, peeled, peeledType, date, subject] = line.split('\0');
    const name = full.startsWith('refs/tags/') ? full.slice(10) : full;
    return { name, sha: peeledType === 'commit' && peeled ? peeled : sha, object_sha: sha, target_type: peeledType || undefined, annotated: !!peeled, date, message: subject || '' };
  });
}

async function listCommits(repo, { ref, path: filePath, limit = 50, offset = 0, author, since, until, grep } = {}) {
  ref = ref || repo.default_branch;
  if (typeof ref !== 'string' || ref.startsWith('-') || /[\s\x00-\x1f]/.test(ref)) throw new HttpError(400, `无效的提交范围: ${ref}`);
  if (!ref.includes('..') && !(await refExists(repo, ref)) && !(await git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { allowError: true })).stdout.trim()) return { commits: [], total: 0 };
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
  const safeOffset = Math.min(Math.max(Number(offset) || 0, 0), 10000);
  const args = ['log', `--max-count=${safeLimit}`, `--skip=${safeOffset}`, '--date=iso-strict', '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%s%x1f%b%x1e'];
  if (author) args.push(`--author=${String(author).replace(/[\r\n]/g, '')}`);
  if (since) args.push(`--since=${String(since).replace(/[\r\n]/g, '')}`);
  if (until) args.push(`--until=${String(until).replace(/[\r\n]/g, '')}`);
  if (grep) args.push(`--grep=${String(grep).replace(/[\r\n]/g, '')}`);
  args.push(ref);
  if (filePath) { const p = assertRelativePath(filePath); args.push('--', `:(literal)${p}`); }
  const r = await git(repo, args, { allowError: true });
  if (r.code !== 0) throw new HttpError(400, '提交查询失败', { stderr: r.stderr.slice(0, 2000) });
  const commits = r.stdout.split('\x1e').map((s) => s.replace(/^\n+/, '').trimEnd()).filter(Boolean).map((line) => {
    const [sha, parents, author_name, author_email, authored_at, committer_name, committer_email, committed_at, subject, body] = line.split('\x1f');
    return { sha, short_sha: sha.slice(0, 7), parents: (parents || '').split(' ').filter(Boolean), author: { name: author_name, email: author_email }, committer: { name: committer_name, email: committer_email }, authored_at, committed_at, message: subject || '', body: (body || '').trim() };
  });
  return { commits };
}

async function commitDetail(repo, sha, includeDiff = true) {
  sha = await resolveCommit(repo, sha);
  const list = await listCommits(repo, { ref: sha, limit: 1 });
  const commit = list.commits[0];
  const numstat = (await git(repo, ['-c', 'core.quotePath=false', 'show', '--format=', '--numstat', '-z', '-M', sha])).stdout;
  const files = parseNumstat(numstat);
  let patch = '';
  if (includeDiff) patch = (await git(repo, ['show', '--format=fuller', '--find-renames', '--stat', '--patch', '--no-ext-diff', sha], { maxBuffer: 64 * 1024 * 1024, errorStatus: 413 })).stdout;
  const verification = await git(repo, ['verify-commit', sha], { allowError: true, timeout: 10000 });
  const notes = await git(repo, ['notes', '--ref=refs/notes/vibe', 'show', sha], { allowError: true });
  return { ...commit, files, patch, verification: { verified: verification.code === 0, output: (verification.stdout + verification.stderr).slice(0, 8192).trim() }, vibe_note: notes.code === 0 ? notes.stdout.trim() : null };
}

function parseNumstat(text) {
  const out = [];
  const tokens = String(text || '').split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const parts = token.split('\t');
    const add = parts[0] === '-' ? null : (/^\d+$/.test(parts[0]) ? Number(parts[0]) : null);
    const del = parts[1] === '-' ? null : (/^\d+$/.test(parts[1]) ? Number(parts[1]) : null);
    if (add === null && parts[0] !== '-' || del === null && parts[1] !== '-') continue;
    if (parts.length >= 3) out.push({ path: parts.slice(2).join('\t'), additions: add, deletions: del, binary: add === null });
    else if (parts.length === 2 && i + 2 < tokens.length) {
      const oldPath = tokens[++i];
      const newPath = tokens[++i];
      if (newPath) out.push({ path: newPath, previous_path: oldPath, renamed: true, additions: add, deletions: del, binary: add === null });
    }
  }
  return out;
}

function parseTreeEntries(raw, dirPath = '') {
  return raw.split('\0').filter(Boolean).map((line) => {
    const m = line.match(/^(\d+)\s+(\w+)\s+([0-9a-f]+)\s+([^\t]*)\t([\s\S]*)$/);
    if (!m) return null;
    const mode = m[1];
    const type = mode === '120000' ? 'symlink' : (m[2] === 'blob' ? 'file' : (m[2] === 'commit' ? 'submodule' : 'dir'));
    const fullPath = dirPath ? `${dirPath}/${m[5]}` : m[5];
    return { mode, type, git_type: m[2], symlink: mode === '120000', sha: m[3], size: m[4] === '-' ? null : Number(m[4]), path: fullPath, name: m[5].split('/').pop() };
  }).filter(Boolean);
}

async function listTree(repo, ref = null, dirPath = '', recursive = false) {
  ref = ref || repo.default_branch;
  const commit = await resolveCommit(repo, ref);
  if (dirPath) {
    dirPath = assertRelativePath(dirPath);
    if (dirPath.startsWith(':')) throw new HttpError(400, '无效的目录路径');
  }
  const target = dirPath ? `${commit}:${dirPath}` : commit;
  const args = ['-c', 'core.quotePath=false', 'ls-tree', '-z', '-l', ...(recursive ? ['-r'] : []), target];
  const r = await git(repo, args, { allowError: true });
  if (r.code !== 0) throw new HttpError(404, '目录不存在');
  return parseTreeEntries(r.stdout, dirPath);
}

async function getBlob(repo, ref, filePath, { maxSize = 20 * 1024 * 1024 } = {}) {
  ref = ref || repo.default_branch;
  filePath = assertRelativePath(filePath);
  if (filePath.startsWith(':')) throw new HttpError(400, '无效的文件路径');
  const commit = await resolveCommit(repo, ref);
  const tree = await git(repo, ['-c', 'core.quotePath=false', 'ls-tree', '-z', '-l', commit, '--', filePath], { allowError: true });
  if (tree.code !== 0 || !tree.stdout) throw new HttpError(404, '文件不存在');
  const entry = parseTreeEntries(tree.stdout)[0];
  if (!entry || entry.path !== filePath || entry.git_type !== 'blob') throw new HttpError(400, '目标不是文件');
  const sizeResult = await git(repo, ['cat-file', '-s', entry.sha]);
  const size = Number(sizeResult.stdout.trim());
  if (size > maxSize) return { ...entry, size, binary: null, text: null, encoding: 'none', content: null, too_large: true };
  const content = await gitBuffer(repo, ['cat-file', 'blob', entry.sha]);
  if (content.code !== 0) throw new HttpError(404, '文件内容读取失败');
  const buf = content.stdout;
  let binary = buf.includes(0);
  if (!binary) { try { new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { binary = true; } }
  const text = binary ? null : buf.toString('utf8');
  return { ...entry, path: filePath, size, binary, encoding: binary ? 'base64' : 'utf-8', content: binary ? buf.toString('base64') : text, text, sha: commit };
}

async function blame(repo, ref, filePath, start = 1, end = 0) {
  ref = ref || repo.default_branch;
  filePath = assertRelativePath(filePath);
  const commitSha = await resolveCommit(repo, ref);
  const args = ['blame', '--line-porcelain'];
  const hasStart = start !== undefined && start !== null && start !== '';
  const s = hasStart ? Number(start) : 0;
  const e = end !== undefined && end !== null && end !== '' ? Number(end) : 0;
  if (hasStart && (!Number.isInteger(s) || s <= 0)) throw new HttpError(400, 'start 必须为正整数');
  if (end !== undefined && end !== null && end !== '' && (!Number.isInteger(e) || e < 0)) throw new HttpError(400, 'end 必须为非负整数');
  if (hasStart) args.push('-L', e > 0 ? `${s},${e}` : `${s},`);
  args.push(commitSha, '--', filePath);
  const r = await git(repo, args, { allowError: true });
  if (r.code !== 0) throw new HttpError(404, '无法 Blame 该文件');
  const lines = [];
  const commits = {};
  let current = null;
  const metaKeys = new Set(['author', 'author-mail', 'author-time', 'author-tz', 'committer', 'committer-mail', 'committer-time', 'committer-tz', 'summary', 'previous', 'filename']);
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('\t')) {
      if (current) {
        const c = commits[current.sha] || {};
        lines.push({ ...current, line: line.slice(1), author: c.author, author_email: c.email, author_time: c.time, summary: c.summary });
      }
      current = null;
      continue;
    }
    const header = line.match(/^([0-9a-f]{40})\s+(\d+)\s+(\d+)(?:\s+(\d+))?$/);
    if (header) { current = { sha: header[1], orig_line: Number(header[2]), final_line: Number(header[3]), line: '' }; continue; }
    if (current) {
      const sp = line.indexOf(' ');
      if (sp <= 0) continue;
      const k = line.slice(0, sp);
      if (!metaKeys.has(k)) continue;
      const v = line.slice(sp + 1);
      commits[current.sha] = commits[current.sha] || {};
      if (k === 'author') commits[current.sha].author = v;
      else if (k === 'author-mail') commits[current.sha].email = v.replace(/[<>]/g, '');
      else if (k === 'author-time') commits[current.sha].time = new Date(Number(v) * 1000).toISOString();
      else if (k === 'summary') commits[current.sha].summary = v;
    }
  }
  const shas = [...new Set(lines.map((l) => l.sha))];
  const notes = {};
  await Promise.all(shas.map(async (sha) => { const n = await git(repo, ['notes', '--ref=refs/notes/vibe', 'show', sha], { allowError: true }); if (n.code === 0) { try { notes[sha] = JSON.parse(n.stdout); } catch {} } }));
  return lines.map((l) => ({ ...l, provenance: notes[l.sha] || null }));
}

async function diffCommits(repo, base, head, { path: filePath, context = 3 } = {}) {
  const headSha = await resolveCommit(repo, head);
  let baseSha;
  if (base === EMPTY_TREE) baseSha = EMPTY_TREE;
  else if (base) baseSha = await resolveCommit(repo, base);
  else {
    const p = await git(repo, ['rev-parse', '--verify', '--quiet', `${headSha}^1`], { allowError: true });
    baseSha = p.code === 0 ? p.stdout.trim() : EMPTY_TREE;
  }
  const extra = [];
  if (filePath) { const fp = assertRelativePath(filePath); extra.push('--', `:(literal)${fp}`); }
  const stat = (await git(repo, ['-c', 'core.quotePath=false', 'diff', '--numstat', '-z', '-M', baseSha, headSha, ...extra])).stdout;
  const patch = (await git(repo, ['-c', 'core.quotePath=false', 'diff', `--unified=${Math.min(Math.max(Number(context) || 3, 0), 100)}`, '--find-renames', '--no-ext-diff', baseSha, headSha, ...extra], { maxBuffer: 64 * 1024 * 1024, errorStatus: 413 })).stdout;
  return { base: baseSha, head: headSha, files: parseNumstat(stat), patch };
}

async function compare(repo, baseRef, headRef) {
  const baseSha = await resolveCommit(repo, baseRef);
  const headSha = await resolveCommit(repo, headRef);
  const counts = (await git(repo, ['rev-list', '--left-right', '--count', `${baseSha}...${headSha}`])).stdout.trim().split(/\s+/).map(Number);
  const mergeBase = (await git(repo, ['merge-base', baseSha, headSha], { allowError: true })).stdout.trim() || null;
  const d = await diffCommits(repo, mergeBase || baseSha, headSha);
  const log = await listCommits(repo, { ref: `${baseSha}..${headSha}`, limit: 250 });
  const ahead = counts[1] || 0;
  const behind = counts[0] || 0;
  const status = ahead === 0 && behind === 0 ? 'identical' : (ahead === 0 ? 'behind' : (behind === 0 ? 'ahead' : 'diverged'));
  return { ...d, base: baseRef, head: headRef, base_sha: baseSha, head_sha: headSha, merge_base: mergeBase, behind_by: behind, ahead_by: ahead, status, commits: log.commits };
}

async function branchDiff(repo, baseBranch, headBranch) {
  const base = await resolveBranchCommit(repo, baseBranch);
  const head = await resolveBranchCommit(repo, headBranch);
  const mb = (await git(repo, ['merge-base', base, head])).stdout.trim();
  return diffCommits(repo, mb || base, head);
}

async function isMergeable(repo, baseBranch, headBranch) {
  const baseSha = await resolveCommit(repo, baseBranch);
  const headSha = await resolveCommit(repo, headBranch);
  const r = await git(repo, ['merge-tree', '--write-tree', '--quiet', baseSha, headSha], { allowError: true });
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new HttpError(422, '合并可行性检查失败', { stderr: r.stderr });
}

async function withTempClone(repo, branch, fn, { depth = 0 } = {}) {
  const dir = tempDir('vibegit-clone-');
  try {
    const args = ['clone', '--no-tags'];
    if (depth) args.push(`--depth=${depth}`);
    const branchExists = branch ? await refExists(repo, `refs/heads/${normalizeBranchName(branch)}`) : false;
    if (branchExists) args.push('--branch', normalizeBranchName(branch));
    args.push(repoDir(repo), dir);
    const r = await run('git', args, { allowError: true, timeout: 180000 });
    if (r.code !== 0) throw new HttpError(422, '克隆临时工作区失败', { stderr: r.stderr });
    await run('git', ['-C', dir, 'config', 'user.name', 'VibeGit'], { allowError: true });
    await run('git', ['-C', dir, 'config', 'user.email', 'vibegit@localhost'], { allowError: true });
    return await fn(dir);
  } finally { removeDir(dir); }
}

function safeTarget(root, rel) {
  rel = assertRelativePath(rel);
  const parts = rel.split('/');
  if (parts.some((s) => s.toLowerCase() === '.git')) throw new HttpError(400, '路径不能包含 .git 目录段');
  const rootReal = fs.realpathSync(root);
  let cur = rootReal;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = path.join(cur, parts[i]);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) throw new HttpError(400, `路径包含符号链接目录: ${parts.slice(0, i + 1).join('/')}`);
    if (st && !st.isDirectory()) throw new HttpError(400, `路径父级不是目录: ${parts.slice(0, i + 1).join('/')}`);
  }
  const target = path.join(rootReal, rel);
  const targetStat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (targetStat && targetStat.isSymbolicLink()) throw new HttpError(400, `目标文件不能是符号链接: ${rel}`);
  let probe = targetStat ? target : path.dirname(target);
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = fs.realpathSync(probe);
  if (realProbe !== rootReal && !realProbe.startsWith(rootReal + path.sep)) throw new HttpError(400, '目标路径越界');
  return target;
}

function writeFileAtomic(target, buf, executable) {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.vibegit-tmp-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  try {
    fs.writeFileSync(tmp, buf, { flag: 'wx', mode: executable ? 0o755 : 0o644 });
    fs.chmodSync(tmp, executable ? 0o755 : 0o644);
    fs.renameSync(tmp, target);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function applyFiles(dir, files, hadBranch) {
  for (const f of files) {
    const target = safeTarget(dir, f.path);
    if (f.delete || f.content === null) { fs.rmSync(target, { recursive: true, force: true }); continue; }
    const buf = f.encoding === 'base64' ? Buffer.from(f.content, 'base64') : Buffer.from(String(f.content ?? ''), 'utf8');
    writeFileAtomic(target, buf, !!(f.executable || f.mode === '100755'));
    void hadBranch;
  }
}

function isCasPushFailure(stderr) {
  return /stale info|cannot lock ref|fetch first|non-fast-forward|already exists|incorrect old value/i.test(String(stderr || ''));
}

async function commitFiles(repo, { branch, base, message, files, authorName = 'VibeGit', authorEmail = 'vibegit@localhost', actorUsername, expectedHead, allowEmpty = false } = {}) {
  if (!Array.isArray(files) || !files.length) throw new HttpError(400, '至少提供一个文件变更');
  if (!message || typeof message !== 'string') throw new HttpError(400, '提交说明不能为空');
  assertRepoWritable(repo);
  branch = normalizeBranchName(branch || repo.default_branch);
  const fullRef = `refs/heads/${branch}`;
  return withRepoLock(repoLockKey(repo, branch), async () => {
    const worktrees = await git(repo, ['worktree', 'list', '--porcelain'], { allowError: true });
    if (worktrees.code === 0 && worktrees.stdout.split('\n').some((line) => line.trim() === `branch ${fullRef}`)) {
      throw new HttpError(409, `分支 ${branch} 正被服务器上的工作区（Agent worktree）检出，请在该工作区修改后调用同步接口，避免工作区索引与分支不一致`);
    }
    const oldSha = await exactRefSha(repo, fullRef);
    if (expectedHead !== undefined && expectedHead !== null && expectedHead !== '') {
      const expected = expectedHead === ZERO ? null : expectedHead;
      if (oldSha !== expected) throw new HttpError(409, '分支已被其他提交更新，请刷新后重试');
    }
    const dir = tempDir('vibegit-commit-');
    try {
      const cr = await run('git', ['clone', '--no-tags', repoDir(repo), dir], { allowError: true, timeout: 180000 });
      if (cr.code !== 0) throw new HttpError(422, '克隆临时工作区失败', { stderr: cr.stderr });
      await run('git', ['-C', dir, 'config', 'user.name', authorName]);
      await run('git', ['-C', dir, 'config', 'user.email', authorEmail]);
      let startSha = oldSha;
      if (!startSha && base) {
        const baseBranch = normalizeBranchName(base);
        startSha = await branchSha(repo, baseBranch);
        if (!startSha) throw new HttpError(404, `基准分支不存在: ${baseBranch}`);
      }
      if (!startSha && !oldSha) startSha = await branchSha(repo, repo.default_branch);
      if (startSha) {
        const co = await run('git', ['-C', dir, 'checkout', '--detach', startSha], { allowError: true });
        if (co.code !== 0) throw new HttpError(409, '基准提交不可用', { stderr: co.stderr });
      } else {
        await run('git', ['-C', dir, 'symbolic-ref', 'HEAD', fullRef]);
      }
      applyFiles(dir, files, !!oldSha);
      await run('git', ['-C', dir, 'add', '-A']);
      const commitArgs = ['-C', dir, 'commit', '-m', message];
      if (allowEmpty) commitArgs.push('--allow-empty');
      await run('git', commitArgs);
      const sha = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
      const liveBeforePush = await exactRefSha(repo, fullRef);
      if (liveBeforePush !== oldSha) throw new HttpError(409, '分支已被其他提交更新，请刷新后重试');
      const expectedOld = oldSha || ZERO;
      const push = await run('git', ['-C', dir, 'push', `--force-with-lease=${fullRef}:${expectedOld}`, 'origin', `HEAD:${fullRef}`], {
        allowError: true,
        env: { VIBEGIT_PUSH_USER: actorUsername || authorEmail, VIBEGIT_INTERNAL_SECRET: '' }
      });
      if (push.code !== 0) {
        if (isCasPushFailure(push.stderr)) throw new HttpError(409, '分支引用已变化（CAS 冲突）', { stderr: push.stderr.slice(0, 4000) });
        throw new HttpError(422, '提交推送失败（可能被分支保护拒绝）', { stderr: push.stderr.slice(0, 4000) });
      }
      return { sha, branch, commit_url: `${config.BASE_URL}/${repo.owner_name}/${repo.name}/commit/${sha}` };
    } finally { removeDir(dir); }
  });
}

async function createBranch(repo, name, from = null) {
  assertRepoWritable(repo);
  const bare = normalizeBranchName(name);
  const full = `refs/heads/${bare}`;
  const chk = await git(repo, ['check-ref-format', '--branch', bare], { allowError: true });
  if (chk.code !== 0 || bare.startsWith('-')) throw new HttpError(400, '无效的分支名称');
  return withRepoLock(repoLockKey(repo, bare), async () => {
    const start = from || repo.default_branch;
    let sha;
    if (typeof start === 'string' && !start.startsWith('refs/') && /^[0-9a-f]{40}$/.test(start)) sha = await resolveCommit(repo, start);
    else {
      const bareFrom = typeof start === 'string' && start.startsWith('refs/heads/') ? start.slice(11) : start;
      const bSha = typeof bareFrom === 'string' ? await branchSha(repo, bareFrom).catch(() => null) : null;
      sha = bSha || await resolveCommit(repo, start);
    }
    const r = await git(repo, ['update-ref', full, sha, ZERO], { allowError: true });
    if (r.code !== 0) throw new HttpError(409, '分支已存在或创建冲突', { stderr: r.stderr });
    return { name: bare, sha };
  });
}

async function updateRef(repo, ref, sha, { expectedSha, oldSha } = {}) {
  assertRepoWritable(repo);
  ref = assertRef(ref);
  if (!ref.startsWith('refs/')) throw new HttpError(400, '引用必须以 refs/ 开头');
  const hasExpected = expectedSha !== undefined || oldSha !== undefined;
  const expected = expectedSha !== undefined ? expectedSha : oldSha;
  return withRepoLock(repoLockKey(repo, ref), async () => {
    const current = (await git(repo, ['rev-parse', '--verify', '--quiet', ref], { allowError: true })).stdout.trim() || null;
    if (hasExpected) {
      const exp = expected === ZERO || expected === '' ? null : expected;
      if (current !== exp) throw new HttpError(409, '引用已被更新');
    }
    const r = await git(repo, ['update-ref', ref, sha, hasExpected ? (expected || ZERO) : (current || ZERO)], { allowError: true });
    if (r.code !== 0) throw new HttpError(409, '引用更新冲突', { stderr: r.stderr });
    return { ref, sha };
  });
}

async function deleteBranch(repo, name, expectedSha = null) {
  assertRepoWritable(repo);
  const bare = normalizeBranchName(name);
  if (typeof expectedSha === 'object' && expectedSha !== null) expectedSha = expectedSha.expectedSha ?? expectedSha.expected_sha ?? null;
  if (bare === repo.default_branch) throw new HttpError(400, '不能删除默认分支');
  const full = `refs/heads/${bare}`;
  return withRepoLock(repoLockKey(repo, bare), async () => {
    const current = await branchSha(repo, bare);
    if (!current) throw new HttpError(404, '分支不存在');
    if (expectedSha && current !== expectedSha) throw new HttpError(409, '分支头已变化，拒绝删除');
    const r = await git(repo, ['update-ref', '-d', full, expectedSha || current], { allowError: true });
    if (r.code !== 0) throw new HttpError(409, '删除分支失败（引用已变化）', { stderr: r.stderr });
    return { ok: true, name: bare };
  });
}

async function createTag(repo, name, target, message = '') {
  assertRepoWritable(repo);
  name = assertRef(name);
  const full = `refs/tags/${name}`;
  const rChk = await git(repo, ['check-ref-format', full], { allowError: true });
  if (rChk.code !== 0) throw new HttpError(400, '无效的标签名称');
  return withRepoLock(repoLockKey(repo, `tag:${name}`), async () => {
    const sha = await resolveCommit(repo, target || repo.default_branch);
    let r;
    if (message) {
      r = await git(repo, ['-c', 'user.name=VibeGit', '-c', 'user.email=vibegit@localhost', 'tag', '-a', name, sha, '-m', message], { allowError: true });
    } else {
      r = await git(repo, ['update-ref', full, sha, ZERO], { allowError: true });
    }
    if (r.code !== 0) throw new HttpError(409, '标签已存在或创建失败', { stderr: r.stderr });
    return (await listTags(repo)).find((t) => t.name === name) || { name, sha, object_sha: sha, annotated: !!message };
  });
}

async function deleteTag(repo, name, expectedSha = null) {
  assertRepoWritable(repo);
  name = assertRef(name);
  const full = `refs/tags/${name}`;
  return withRepoLock(repoLockKey(repo, `tag:${name}`), async () => {
    const cur = (await git(repo, ['rev-parse', '--verify', '--quiet', full], { allowError: true })).stdout.trim();
    if (!cur) throw new HttpError(404, '标签不存在');
    const r = await git(repo, ['update-ref', '-d', full, expectedSha || cur], { allowError: true });
    if (r.code !== 0) throw new HttpError(409, '删除标签失败（引用已变化）', { stderr: r.stderr });
    return { ok: true, name };
  });
}

async function mergeBranches(repo, {
  headBranch, baseBranch, method = 'merge', message, authorName = 'VibeGit', authorEmail = 'vibegit@localhost',
  deleteHead = false, headSha, expectedBaseSha, expectedHeadSha, internalAuthorized = false, pushUser,
  linearHistory = false, onPrepared
} = {}) {
  assertRepoWritable(repo);
  if (!['merge', 'squash', 'rebase'].includes(method)) throw new HttpError(400, 'method 必须是 merge/squash/rebase');
  headBranch = normalizeBranchName(headBranch);
  baseBranch = normalizeBranchName(baseBranch);
  const headRef = `refs/heads/${headBranch}`;
  const baseRef = `refs/heads/${baseBranch}`;
  if (linearHistory && method === 'merge') throw new HttpError(409, 'linear_history 规则禁止使用 merge 方式合并');

  return withLocks([repoLockKey(repo, baseBranch), repoLockKey(repo, headBranch)], async () => {
    const currentBase = await exactRefSha(repo, baseRef);
    if (!currentBase) throw new HttpError(404, `目标分支不存在: ${baseBranch}`);
    if (expectedBaseSha && currentBase !== expectedBaseSha) throw new HttpError(409, '目标分支已推进，请刷新后重试');
    const currentHead = await exactRefSha(repo, headRef);
    if (expectedHeadSha && currentHead !== expectedHeadSha) throw new HttpError(409, '源分支头已变化');
    if (headSha) {
      if (currentHead !== headSha) throw new HttpError(409, '源分支当前引用与指定 headSha 不一致');
    }
    const sourceSha = headSha || currentHead;
    if (!sourceSha) throw new HttpError(404, `源分支不存在: ${headBranch}`);
    await resolveCommit(repo, sourceSha);

    const dir = tempDir('vibegit-merge-');
    try {
      const cr = await run('git', ['clone', '--no-tags', repoDir(repo), dir], { allowError: true, timeout: 180000 });
      if (cr.code !== 0) throw new HttpError(422, '克隆合并工作区失败', { stderr: cr.stderr });
      await run('git', ['-C', dir, 'config', 'user.name', authorName]);
      await run('git', ['-C', dir, 'config', 'user.email', authorEmail]);

      let r;
      if (method === 'squash') {
        await run('git', ['-C', dir, 'checkout', '--detach', currentBase]);
        const sq = await run('git', ['-C', dir, 'merge', '--squash', sourceSha], { allowError: true });
        if (sq.code !== 0) throw new HttpError(409, `Squash 合并冲突: ${(sq.stderr || sq.stdout).slice(0, 2000)}`);
        r = await run('git', ['-C', dir, 'commit', '--allow-empty', '-m', message || `Squash merge ${headBranch} into ${baseBranch}`], { allowError: true });
        if (r.code !== 0) throw new HttpError(409, 'Squash 提交失败', { stderr: r.stderr });
      } else if (method === 'rebase') {
        const tmpBranch = `__vibegit_merge_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        await run('git', ['-C', dir, 'checkout', '-b', tmpBranch, sourceSha]);
        const rb = await run('git', ['-C', dir, 'rebase', currentBase], { allowError: true });
        if (rb.code !== 0) { await run('git', ['-C', dir, 'rebase', '--abort'], { allowError: true }); throw new HttpError(409, 'Rebase 存在冲突', { stderr: rb.stderr }); }
        await run('git', ['-C', dir, 'checkout', '--detach', currentBase]);
        r = await run('git', ['-C', dir, 'merge', '--ff-only', tmpBranch], { allowError: true });
        await run('git', ['-C', dir, 'branch', '-D', tmpBranch], { allowError: true });
      } else {
        await run('git', ['-C', dir, 'checkout', '--detach', currentBase]);
        r = await run('git', ['-C', dir, 'merge', '--no-ff', '--no-edit', '-m', message || `Merge ${headBranch} into ${baseBranch}`, sourceSha], { allowError: true });
        if (r.code !== 0) { await run('git', ['-C', dir, 'merge', '--abort'], { allowError: true }); }
      }
      if (r.code !== 0) throw new HttpError(409, '合并冲突或合并失败，请先解决冲突', { stderr: (r.stderr || r.stdout || '').slice(0, 4000) });

      const commitSha = (await run('git', ['-C', dir, 'rev-parse', 'HEAD'])).stdout.trim();
      if (linearHistory || method === 'squash' || method === 'rebase') {
        const merges = await run('git', ['-C', dir, 'rev-list', '--merges', `${currentBase}..${commitSha}`], { allowError: true });
        if (merges.stdout.trim()) throw new HttpError(409, '合并结果包含 merge commit，违反线性历史要求');
      }
      if (typeof onPrepared === 'function') await onPrepared(commitSha);

      const liveBase = await exactRefSha(repo, baseRef);
      if (liveBase !== currentBase || (expectedBaseSha && liveBase !== expectedBaseSha)) throw new HttpError(409, '目标分支在合并过程中已被更新');
      const pushEnv = {
        VIBEGIT_PUSH_USER: pushUser || authorEmail,
        VIBEGIT_INTERNAL_SECRET: internalAuthorized === true ? config.SECRET : ''
      };
      if (internalAuthorized === true) {
        pushEnv.VIBEGIT_INTERNAL_OPERATION = 'merge';
        pushEnv.VIBEGIT_EXPECTED_HEAD_REF = headRef;
        pushEnv.VIBEGIT_EXPECTED_HEAD_SHA = sourceSha;
      }
      const push = await run('git', ['-C', dir, 'push', `--force-with-lease=${baseRef}:${currentBase}`, 'origin', `HEAD:${baseRef}`], { allowError: true, env: pushEnv });
      if (push.code !== 0) {
        if (isCasPushFailure(push.stderr)) throw new HttpError(409, '合并推送 CAS 冲突', { stderr: push.stderr.slice(0, 4000) });
        throw new HttpError(422, '合并结果推送失败（可能违反分支保护）', { stderr: push.stderr.slice(0, 4000) });
      }

      let headDeleted = false;
      let headDeleteError = null;
      if (deleteHead && headBranch !== baseBranch) {
        try { await deleteBranch(repo, headBranch, currentHead || sourceSha); headDeleted = true; }
        catch (e) { headDeleteError = e.message; }
      }
      return { sha: commitSha, method, headDeleted, ...(headDeleteError ? { headDeleteError } : {}) };
    } finally { removeDir(dir); }
  });
}

async function archive(repo, ref, format = 'tar.gz', prefix = '') {
  ref = ref || repo.default_branch;
  if (typeof ref !== 'string' || !ref || ref.startsWith('-') || /[\s\x00-\x1f]/.test(ref)) throw new HttpError(400, '无效的归档 ref');
  const commitSha = await resolveCommit(repo, ref);
  const fmt = format === 'zip' ? 'zip' : (format === 'tar' ? 'tar' : 'tar.gz');
  const args = ['archive', `--format=${fmt}`];
  if (prefix !== undefined && prefix !== null && prefix !== '') {
    if (typeof prefix !== 'string' || /[\x00\r\n]/.test(prefix)) throw new HttpError(400, '无效的归档前缀');
    const clean = prefix.replace(/\/+$/, '');
    if (!clean || clean === '.' || clean === '..' || clean.startsWith('/') || clean.split('/').some((s) => !s || s === '..')) throw new HttpError(400, '无效的归档前缀');
    args.push(`--prefix=${clean}/`);
  }
  args.push(commitSha);
  const result = await runBuffer('git', ['-C', repoDir(repo), ...args], { maxOutput: 512 * 1024 * 1024, timeout: 120000 });
  if (result.code !== 0) throw new HttpError(500, '归档生成失败', { stderr: result.stderr });
  return {
    buffer: result.stdout,
    contentType: fmt === 'zip' ? 'application/zip' : (fmt === 'tar.gz' ? 'application/gzip' : 'application/x-tar'),
    ext: fmt
  };
}

async function searchCode(repo, query, ref) {
  if (!query || String(query).length > 200) throw new HttpError(400, '搜索词无效');
  const r = await git(repo, ['grep', '-n', '-I', '-i', '-e', String(query), ref || repo.default_branch], { allowError: true });
  return r.stdout.split('\n').filter(Boolean).slice(0, 200).map((line) => {
    const m = line.match(/^([^:]+):([^:]+):(\d+):(.*)$/);
    return m ? { ref: m[1], path: m[2], line: Number(m[3]), text: m[4] } : { raw: line };
  });
}

async function handleGitHttp(repo, req, res, subPath, queryString, { onPush } = {}) {
  const services = new URLSearchParams(queryString || '').getAll('service');
  const service = services.at(-1);
  const isReceive = subPath === 'git-receive-pack' || (subPath === 'info/refs' && service === 'git-receive-pack');
  {
    const { requireRepo } = require('./auth');
    requireRepo(repo, req.user, isReceive ? 'write' : 'read');
    if (isReceive && repo.archived) throw new HttpError(423, '仓库已归档');
    if (isReceive && repo.status === 'deleting') throw new HttpError(423, '仓库正在删除');
  }
  const body = req.rawBody || (Buffer.isBuffer(req.body) ? req.body : (req.body && Object.keys(req.body).length ? Buffer.from(JSON.stringify(req.body)) : Buffer.alloc(0)));
  const before = isReceive ? await snapshotHeads(repo) : {};
  const env = isolatedGitEnv({
    GIT_PROJECT_ROOT: config.REPOS_DIR,
    GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: `/${repo.owner_name}/${repo.name}.git/${subPath}`,
    REQUEST_METHOD: req.method,
    QUERY_STRING: queryString || '',
    CONTENT_TYPE: String(req.headers['content-type'] || ''),
    CONTENT_LENGTH: String(body.length),
    HTTP_CONTENT_ENCODING: String(req.headers['content-encoding'] || ''),
    REMOTE_USER: req.user?.username || '',
    VIBEGIT_PUSH_USER: req.user?.username || '',
    VIBEGIT_INTERNAL_SECRET: '',
    VIBEGIT_SECRET_FILE: config.SECRET_FILE,
    GIT_HTTP_MAX_REQUEST_BUFFER: '100M'
  });
  const result = await new Promise((resolve, reject) => {
    const child = spawn('git', ['http-backend'], { env, cwd: repoDir(repo), stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = []; const errs = [];
    let outSize = 0;
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 120000);
    timer.unref?.();
    child.stdout.on('data', (c) => { if (outSize < 256 * 1024 * 1024) { chunks.push(c); outSize += c.length; } });
    child.stderr.on('data', (c) => errs.push(c));
    child.stdin.on('error', () => {});
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out: Buffer.concat(chunks), err: Buffer.concat(errs).toString() }); });
    child.stdin.end(body);
  });
  let sep = result.out.indexOf('\r\n\r\n');
  let sepLen = 4;
  if (sep < 0) { sep = result.out.indexOf('\n\n'); sepLen = 2; }
  if (sep < 0) throw new HttpError(502, 'Git HTTP 后端响应异常', { stderr: result.err });
  const headerText = result.out.slice(0, sep).toString('utf8');
  const payload = result.out.slice(sep + sepLen);
  let status = 200;
  res.setHeader('Cache-Control', 'no-cache');
  for (const line of headerText.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim(); const val = line.slice(idx + 1).trim();
    if (key.toLowerCase() === 'status') status = Number(val.split(' ')[0]) || 200;
    else res.setHeader(key, val);
  }
  if (result.code !== 0) status = 502;
  res.writeHead(status);
  res.end(payload);
  if (isReceive && status < 300 && onPush) {
    let after;
    try { after = await snapshotHeads(repo); } catch (e) { console.error('[post-push] snapshot 失败，跳过事件:', e.message); return; }
    const changes = [];
    for (const ref of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[ref] !== after[ref]) changes.push({ ref, old: before[ref] || ZERO, new: after[ref] || ZERO, branch: ref.startsWith('refs/heads/') ? ref.slice(11) : ref.slice(10) });
    }
    if (changes.length) setImmediate(() => onPush(repo, changes, req.user).catch((e) => console.error('[post-push]', e.message)));
  }
}

async function snapshotHeads(repo) {
  const r = await git(repo, ['for-each-ref', '--format=%(refname) %(objectname)'], { allowError: true });
  if (r.code !== 0) throw new HttpError(500, '读取仓库引用快照失败', { stderr: r.stderr });
  const map = {};
  for (const line of r.stdout.trim().split('\n')) if (line) { const [ref, sha] = line.split(' '); map[ref] = sha; }
  return map;
}

async function allRefs(repo) {
  const r = await git(repo, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)'], { allowError: true });
  if (r.code !== 0) throw new HttpError(500, '读取引用列表失败', { stderr: r.stderr });
  return r.stdout.trim().split('\n').filter(Boolean).map((l) => { const [ref, sha, type] = l.split('\0'); return { ref, sha, type }; });
}

function normalizeNoteRef(namespace = 'vibe') {
  let ns = String(namespace || 'vibe');
  if (!ns.startsWith('refs/')) ns = `refs/notes/${ns}`;
  if (!ns.startsWith('refs/notes/')) throw new HttpError(400, 'notes namespace 必须位于 refs/notes/ 下');
  assertRef(ns);
  return ns;
}

async function notesForCommit(repo, sha, namespace = 'vibe') {
  const fullRef = normalizeNoteRef(namespace);
  assertRef(sha);
  const r = await git(repo, ['notes', `--ref=${fullRef}`, 'show', sha], { allowError: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function setNote(repo, sha, content, namespace = 'vibe') {
  const fullRef = normalizeNoteRef(namespace);
  assertRef(sha);
  await withRepoLock(`${repoDir(repo)}::notes::${fullRef}`, async () => {
    await git(repo, ['-c', 'user.name=VibeGit', '-c', 'user.email=vibegit@localhost', 'notes', `--ref=${fullRef}`, 'add', '-f', '-m', String(content ?? ''), sha], {
      env: { GIT_COMMITTER_NAME: 'VibeGit', GIT_COMMITTER_EMAIL: 'vibegit@localhost' }
    });
  });
}

module.exports = {
  ZERO, EMPTY_TREE, withRepoLock, repoDir, git, gitBuffer, initRepo, installHooks, updateDefaultBranch, refExists, resolveCommit, defaultBranchExists,
  listBranches, isProtected, listTags, listCommits, commitDetail, listTree, getBlob, blame, diffCommits, compare, branchDiff,
  isMergeable, withTempClone, safeTarget, commitFiles, createBranch, updateRef, deleteBranch, createTag, deleteTag, mergeBranches, archive, searchCode,
  handleGitHttp, snapshotHeads, allRefs, notesForCommit, setNote
};
