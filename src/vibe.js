'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const store = require('./db');
const git = require('./git');
const config = require('./config');
const { HttpError, now, id, sha256, jsonParse, assertRef, assertRelativePath, run, matchPattern } = require('./util');
const { emitRepoEvent } = require('./events');

const EMPTY_TREE_FALLBACK = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const MAX_EVENT_CONTENT_BYTES = 200 * 1024;
const DEFAULT_TIMELINE_LIMIT = 5000;
const agentChildren = new Map();
const agentRemoving = new Set();
const localLockChains = new Map();
const mergeQueueRuns = new Map();
const pushChains = new Map();

const SECRET_PATTERNS = [
  { name: 'Private Key', severity: 'critical', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/ },
  { name: 'GitHub Token', severity: 'critical', re: /(?:ghp_|gho_|ghu_|ghs_|github_pat_)[A-Za-z0-9_]{20,}/ },
  { name: 'AWS Access Key', severity: 'high', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'OpenAI/LLM API Key', severity: 'high', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
  { name: 'Slack Token', severity: 'high', re: /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/ },
  { name: 'Hardcoded Credential', severity: 'medium', re: /(?:password|passwd|api_key|apikey|secret)\s*[:=]\s*(?:['"][^'"\s]{12,}['"]|(?!(?:process\.env|env\.))\S{12,})/i }
];
const DANGER_PATTERNS = [
  { name: 'Recursive root delete', severity: 'critical', re: /\brm\s+(?:-\w*r\w*f\w*|-\w*f\w*r\w*|-\w*r\w*\s+-\w*f\w*|-\w*f\w*\s+-\w*r\w*)\s+(?:-\w+\s+)*(?:--\s+)?["']?(?:\/|~\/|~(?!\S)|\$HOME\b|\$\{HOME\})/ },
  { name: 'Pipe remote script to shell', severity: 'high', re: /\b(?:curl|wget)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/ },
  { name: 'Disk formatting / raw write', severity: 'critical', re: /\b(?:mkfs(?:\.\w+)?|dd\s+if=)\b/ },
  { name: 'World writable permissions', severity: 'medium', re: /\bchmod\s+(?:-R\s+)?777\b/ },
  { name: 'SQL destructive statement', severity: 'high', re: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i },
  { name: 'Force push', severity: 'medium', re: /\bgit\s+push\b[^\n]*(?:--force\b|\s-f\b)/ },
  { name: 'Disable TLS verification', severity: 'medium', re: /(?:NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|curl\s+[^\n]*\s-k\b|--insecure)/ }
];

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function cleanMetadata(v) { return isPlainObject(v) ? v : {}; }

function truncateUtf8(text, maxBytes) {
  const buf = Buffer.from(String(text ?? ''), 'utf8');
  if (buf.length <= maxBytes) return { text: buf.toString('utf8'), truncated: false };
  let end = maxBytes;
  let out = buf.subarray(0, end).toString('utf8');
  while (end > 0 && Buffer.byteLength(out, 'utf8') > maxBytes) {
    end = Math.max(0, end - 4);
    out = buf.subarray(0, end).toString('utf8');
  }
  return { text: out, truncated: true };
}

function withLock(key, fn) {
  if (typeof git.withRepoLock === 'function') return git.withRepoLock(key, fn);
  const prev = localLockChains.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  localLockChains.set(key, next.finally(() => { if (localLockChains.get(key) === next) localLockChains.delete(key); }).catch(() => {}));
  return next;
}

async function isAncestor(repo, ancestor, descendant) {
  const r = await git.git(repo, ['merge-base', '--is-ancestor', ancestor, descendant], { allowError: true });
  return r.code === 0;
}

function parseNumstatFallback(stat) {
  const files = [];
  for (const line of String(stat || '').split('\n')) {
    if (!line.trim()) continue;
    const [a, d, ...rest] = line.split('\t');
    const p = rest.join('\t');
    files.push({ path: p, additions: a === '-' ? 0 : Number(a) || 0, deletions: d === '-' ? 0 : Number(d) || 0 });
  }
  return files;
}

async function diffFrom(repo, base, head) {
  const empty = git.EMPTY_TREE || EMPTY_TREE_FALLBACK;
  try {
    return await git.diffCommits(repo, base, head);
  } catch (e) {
    if (base !== empty) throw e;
    const stat = await git.git(repo, ['diff', '--numstat', '-M', base, head, '--']);
    const patch = await git.git(repo, ['diff', '--unified=3', '--find-renames', '--no-ext-diff', base, head, '--'], { maxBuffer: 64 * 1024 * 1024 });
    return { base, head, files: parseNumstatFallback(stat.stdout), patch: patch.stdout };
  }
}

function globalRegex(source, flags) { return new RegExp(source, [...new Set((flags + 'g').split(''))].join('')); }

function collectLineFindings(content, file, lineNo, out) {
  for (const p of SECRET_PATTERNS) {
    const re = globalRegex(p.re.source, p.re.flags);
    let m;
    while ((m = re.exec(content)) !== null) {
      out.push({ type: 'secret', name: p.name, severity: p.severity, file, line: lineNo, secret_hash: sha256(m[0]).slice(0, 12), detail: `${m[0].slice(0, 4)}…（已脱敏）#${sha256(m[0]).slice(0, 8)}` });
      if (!m[0]) re.lastIndex++;
    }
  }
  for (const p of DANGER_PATTERNS) {
    const re = globalRegex(p.re.source, p.re.flags);
    let m;
    while ((m = re.exec(content)) !== null) {
      out.push({ type: 'dangerous_pattern', name: p.name, severity: p.severity, file, line: lineNo, detail: m[0].slice(0, 160) });
      if (!m[0]) re.lastIndex++;
    }
  }
}

function evaluateFindings(rawFindings, extraFiles = []) {
  const findings = [...rawFindings];
  const files = Array.isArray(extraFiles) ? extraFiles : [];
  const deps = files.filter((f) => f && /(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|requirements[^/]*\.txt|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile)$/.test(f.path));
  if (deps.length) findings.push({ type: 'dependency_change', name: 'Dependency manifest changed', severity: 'info', file: deps.map((f) => f.path).join(', '), detail: '依赖或锁文件发生变更，建议检查新增包来源与许可证' });
  for (const f of files) if (f && (f.additions || 0) > 1500) findings.push({ type: 'large_change', name: 'Large generated change', severity: 'low', file: f.path, detail: `新增 ${f.additions} 行，建议确认是否为生成文件或需要拆分审查` });
  const unique = [];
  const seen = new Set();
  for (const f of findings) {
    const k = f.secret_hash ? `${f.type}:${f.name}:${f.file}:${f.line}:${f.secret_hash}` : `${f.type}:${f.name}:${f.file}:${f.line || 0}:${f.detail}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const item = { ...f };
    delete item.secret_hash;
    unique.push(item);
  }
  const weights = { critical: 45, high: 25, medium: 10, low: 3, info: 0 };
  const score = Math.min(100, unique.reduce((s, f) => s + (weights[f.severity] || 0), 0));
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  unique.forEach((f) => { counts[f.severity] = (counts[f.severity] || 0) + 1; });
  return { score, blocked: counts.critical > 0 || counts.high > 0, counts, findings: unique, scanned_at: now() };
}

function scanText(text) {
  const raw = [];
  String(text ?? '').split('\n').forEach((line, i) => collectLineFindings(line, '', i + 1, raw));
  return evaluateFindings(raw, []);
}

function scanPatch(patch, files = []) {
  const raw = [];
  let currentFile = '';
  let inHunk = false;
  for (const line of String(patch || '').split('\n')) {
    if (line.startsWith('diff --git ') || line.startsWith('Index: ')) { inHunk = false; continue; }
    if (!inHunk && line.startsWith('--- ')) continue;
    if (!inHunk && line.startsWith('+++ b/')) { currentFile = line.slice(6); continue; }
    if (!inHunk && line.startsWith('+++ ')) { currentFile = ''; continue; }
    if (line.startsWith('@@')) { inHunk = true; continue; }
    if (!line.startsWith('+')) continue;
    collectLineFindings(line.slice(1), currentFile, null, raw);
  }
  return evaluateFindings(raw, files);
}

function redactSecrets(text) {
  let out = String(text ?? '');
  for (const p of SECRET_PATTERNS) out = out.replace(globalRegex(p.re.source, p.re.flags + 'i'), '[REDACTED_SECRET]');
  return out;
}

function sessionJson(row) {
  if (!row) return null;
  const checkpoints = store.get('SELECT COUNT(*) AS c FROM checkpoints WHERE session_id=?', row.id).c;
  const events = store.get('SELECT COUNT(*) AS c FROM vibe_events WHERE session_id=?', row.id).c;
  return { ...row, metadata: jsonParse(row.metadata, {}), checkpoints_count: checkpoints, events_count: events };
}
function eventJson(row) { return { ...row, metadata: jsonParse(row.metadata, {}) }; }
function checkpointJson(row) { return row ? { ...row, risk: jsonParse(row.risk, {}), metadata: jsonParse(row.metadata, {}) } : null; }
function agentJson(row) { return row ? { ...row, metadata: jsonParse(row.metadata, {}) } : null; }

function insertEventTx(sessionId, { type = 'note', role = '', content = '', metadata = {} } = {}) {
  const meta = { ...cleanMetadata(metadata) };
  const truncated = truncateUtf8(String(content ?? ''), MAX_EVENT_CONTENT_BYTES);
  if (truncated.truncated) meta.truncated = true;
  const maxSeq = store.get('SELECT COALESCE(MAX(seq),0) AS m FROM vibe_events WHERE session_id=?', sessionId).m;
  const eid = id('evt_');
  const t = now();
  store.run('INSERT INTO vibe_events(id,session_id,seq,type,role,content,metadata,created_at) VALUES(?,?,?,?,?,?,?,?)', eid, sessionId, Number(maxSeq) + 1, String(type || 'note'), String(role || ''), truncated.text, JSON.stringify(meta), t);
  store.run('UPDATE vibe_sessions SET updated_at=? WHERE id=?', t, sessionId);
  return eventJson(store.get('SELECT * FROM vibe_events WHERE id=?', eid));
}

function addEvent(sessionId, event = {}) {
  if (!sessionId || !store.get('SELECT id FROM vibe_sessions WHERE id=?', sessionId)) throw new HttpError(404, '会话不存在');
  return store.transaction(() => insertEventTx(sessionId, event));
}

async function createSession(repo, actor, input = {}) {
  if (input.metadata !== undefined && input.metadata !== null && !isPlainObject(input.metadata)) throw new HttpError(400, 'metadata 必须是对象');
  const sid = input.id || id('ses_');
  const name = input.name || input.goal?.slice(0, 60) || `Session ${new Date().toISOString().slice(0, 16)}`;
  const baseBranch = input.base_branch || repo.default_branch;
  assertRef(baseBranch);
  const baseSha = input.base_sha ? await git.resolveCommit(repo, input.base_sha) : await git.resolveCommit(repo, `refs/heads/${baseBranch}`);
  const sessionBranch = input.branch || `vibe/${sid.slice(-8)}`;
  assertRef(sessionBranch);
  if (sessionBranch.startsWith('refs/')) throw new HttpError(400, '会话分支应为短分支名');
  const branchRef = `refs/heads/${sessionBranch}`;
  let createdBranch = false;
  if (await git.refExists(repo, branchRef)) {
    const existingSha = await git.resolveCommit(repo, branchRef);
    if (existingSha !== baseSha && input.reuse_branch !== true) throw new HttpError(409, `分支已存在且与基线不一致: ${sessionBranch}`);
  } else {
    await git.createBranch(repo, sessionBranch, baseSha);
    createdBranch = true;
  }
  const t = now();
  const metadata = cleanMetadata(input.metadata);
  try {
    store.transaction(() => {
      store.run('INSERT INTO vibe_sessions(id,repo_id,name,agent,model,goal,spec,status,base_branch,base_sha,branch,parent_session_id,created_by,metadata,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', sid, repo.id, String(name).slice(0, 200), input.agent || 'codex', input.model || '', input.goal || '', input.spec || '', 'active', baseBranch, baseSha, sessionBranch, input.parent_session_id || null, actor?.id || null, JSON.stringify(metadata), t, t);
      insertEventTx(sid, { type: 'session_start', role: 'system', content: input.goal || name, metadata: { agent: input.agent || 'codex', model: input.model || '', base_sha: baseSha, branch: sessionBranch } });
    });
  } catch (e) {
    if (createdBranch) await git.git(repo, ['update-ref', '-d', branchRef], { allowError: true }).catch(() => {});
    if (e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || e.code === 'SQLITE_CONSTRAINT_UNIQUE' || e.errcode === 1555 || e.errcode === 2067) throw new HttpError(409, '会话或分支已存在');
    throw e;
  }
  return sessionJson(store.get('SELECT * FROM vibe_sessions WHERE id=?', sid));
}

async function createCheckpoint(repo, actor, input = {}) {
  const lockKey = `${repo.id}:checkpoint-create:${String(input.session_id || input.branch || 'default')}`;
  return withLock(lockKey, () => createCheckpointInner(repo, actor, input));
}

async function createCheckpointInner(repo, actor, input = {}) {
  const session = input.session_id ? store.get('SELECT * FROM vibe_sessions WHERE id=? AND repo_id=?', input.session_id, repo.id) : null;
  if (input.session_id && !session) throw new HttpError(404, '会话不存在');
  if (session && input.branch && input.branch !== session.branch) throw new HttpError(400, '检查点分支必须与会话分支一致');
  const branch = input.branch || session?.branch || repo.default_branch;
  assertRef(branch);
  if (branch.startsWith('refs/')) throw new HttpError(400, 'branch 应为短分支名');
  const branchRef = `refs/heads/${branch}`;
  if (!(await git.refExists(repo, branchRef))) {
    const start = session?.base_sha || input.base || repo.default_branch;
    await git.createBranch(repo, branch, start);
  }

  let sha;
  if (input.commit_sha) {
    sha = await git.resolveCommit(repo, input.commit_sha);
    const uploadRef = typeof input.uploaded_ref === 'string' && input.uploaded_ref.startsWith('refs/vibe-upload/') ? input.uploaded_ref : null;
    if (uploadRef) {
      const uploadSha = (await git.git(repo, ['rev-parse', '--verify', `${uploadRef}^{commit}`], { allowError: true })).stdout.trim();
      if (uploadSha !== sha) throw new HttpError(400, 'uploaded_ref 指向的提交与 commit_sha 不一致');
    } else if (!(await isAncestor(repo, sha, branchRef))) throw new HttpError(400, 'commit_sha 不可从所选分支到达');
  } else if (Array.isArray(input.files) && input.files.length) {
    const result = await git.commitFiles(repo, {
      branch,
      base: session?.base_branch || repo.default_branch,
      message: input.message || `vibe(checkpoint): ${input.label || 'checkpoint'}`,
      files: input.files,
      authorName: actor?.username || session?.agent || input.agent || 'VibeGit',
      authorEmail: actor?.email || 'vibe@vibegit.local',
      actorUsername: actor?.username || session?.agent
    });
    sha = await git.resolveCommit(repo, result.sha);
    if (!(await isAncestor(repo, sha, branchRef))) throw new HttpError(400, '提交不可从所选分支到达');
  } else {
    sha = await git.resolveCommit(repo, branchRef);
  }

  const firstParentRes = await git.git(repo, ['rev-parse', '--verify', `${sha}^`], { allowError: true });
  const realParent = firstParentRes.code === 0 ? firstParentRes.stdout.trim() || null : null;
  let parent = realParent;
  if (input.parent_sha !== undefined) {
    if (!input.parent_sha || typeof input.parent_sha !== 'string') throw new HttpError(400, 'parent_sha 必须非空且为有效祖先提交');
    const requested = await git.resolveCommit(repo, input.parent_sha).catch(() => { throw new HttpError(400, 'parent_sha 不是有效提交'); });
    if (requested === sha || !(await isAncestor(repo, requested, sha))) throw new HttpError(400, 'parent_sha 不是该提交的祖先');
    parent = requested;
  }

  if (session) {
    const existing = store.get('SELECT * FROM checkpoints WHERE repo_id=? AND session_id=? AND commit_sha=? ORDER BY created_at, rowid LIMIT 1', repo.id, session.id, sha);
    if (existing) {
      if (typeof input.uploaded_ref === 'string' && input.uploaded_ref.startsWith('refs/vibe-upload/')) {
        await git.git(repo, ['update-ref', '-d', input.uploaded_ref, sha], { allowError: true }).catch(() => {});
      }
      if (!input.auto && Number(existing.auto) === 1) {
        const nextLabel = input.label || existing.label;
        const nextMeta = { ...jsonParse(existing.metadata, {}), ...cleanMetadata(input.metadata) };
        store.run('UPDATE checkpoints SET label=?, summary=COALESCE(?,summary), auto=0, metadata=? WHERE id=?', String(nextLabel).slice(0, 300), input.summary || null, JSON.stringify(nextMeta), existing.id);
        return checkpointJson(store.get('SELECT * FROM checkpoints WHERE id=?', existing.id));
      }
      return checkpointJson(existing);
    }
  }

  const emptyTree = git.EMPTY_TREE || EMPTY_TREE_FALLBACK;
  const diff = await diffFrom(repo, parent || emptyTree, sha);
  const risk = scanPatch(diff.patch || '', diff.files || []);
  const cpId = id('cp_');
  const ref = `refs/vibe/checkpoints/${session ? session.id.slice(-8) : 'repo'}/${cpId}`;
  const summary = input.summary || (diff.files?.length ? diff.files.slice(0, 6).map((f) => f.path).join(', ') + (diff.files.length > 6 ? ` 等 ${diff.files.length} 个文件` : '') : `指向提交 ${sha.slice(0, 7)}`);
  const label = input.label || `Checkpoint ${new Date().toISOString().slice(11, 19)}`;
  const meta = { ...cleanMetadata(input.metadata), ref };
  const t = now();
  await git.git(repo, ['update-ref', ref, sha]);
  try {
    store.transaction(() => {
      store.run('INSERT INTO checkpoints(id,repo_id,session_id,label,commit_sha,parent_sha,branch,author,summary,risk,auto,metadata,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', cpId, repo.id, session?.id || null, String(label).slice(0, 300), sha, parent, branch, input.agent || session?.agent || actor?.username || 'unknown', String(summary).slice(0, 2000), JSON.stringify(risk), input.auto ? 1 : 0, JSON.stringify(meta), t);
      if (session) insertEventTx(session.id, { type: 'checkpoint', role: 'system', content: `${label}: ${summary}`, metadata: { checkpoint_id: cpId, commit_sha: sha, ref, risk_score: risk.score, risk_blocked: risk.blocked } });
    });
  } catch (e) {
    await git.git(repo, ['update-ref', '-d', ref], { allowError: true }).catch(() => {});
    throw e;
  }
  if (typeof input.uploaded_ref === 'string' && input.uploaded_ref.startsWith('refs/vibe-upload/')) {
    await git.git(repo, ['update-ref', '-d', input.uploaded_ref, sha], { allowError: true }).catch(() => {});
  }
  return checkpointJson(store.get('SELECT * FROM checkpoints WHERE id=?', cpId));
}

function randomSuffix(n = 6) { return crypto.randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n); }

async function readBranchTip(repo, branchRef) {
  const r = await git.git(repo, ['rev-parse', '--verify', `${branchRef}^{commit}`], { allowError: true });
  return r.code === 0 ? r.stdout.trim() : null;
}

async function atomicCreateBranch(repo, name, sha) {
  assertRef(name);
  if (!name.startsWith('refs/')) {
    const chk = await git.git(repo, ['check-ref-format', '--branch', name], { allowError: true });
    if (chk.code !== 0 || name.startsWith('-')) throw new HttpError(400, '无效的分支名称');
  }
  const full = name.startsWith('refs/') ? name : `refs/heads/${name}`;
  const r = await git.git(repo, ['update-ref', full, sha, git.ZERO], { allowError: true });
  if (r.code !== 0) throw new HttpError(409, `分支已存在或创建失败: ${name}`);
  return full;
}

async function restoreCheckpoint(repo, cpId, actor, input = {}) {
  const cp = store.get('SELECT * FROM checkpoints WHERE id=? AND repo_id=?', cpId, repo.id);
  if (!cp) throw new HttpError(404, '检查点不存在');
  const cpSha = await git.resolveCommit(repo, cp.commit_sha);
  const targetBranch = input.target_branch || cp.branch || repo.default_branch;
  assertRef(targetBranch);
  if (targetBranch.startsWith('refs/')) throw new HttpError(400, 'target_branch 应为短分支名');
  const targetRef = `refs/heads/${targetBranch}`;
  if (input.mode === 'new-branch' && input.new_branch) {
    assertRef(input.new_branch);
    if (input.new_branch.startsWith('refs/') || input.new_branch.includes('..')) throw new HttpError(400, '无效的 new_branch');
  }

  return withLock(`${repo.id}:branch:${targetBranch}`, async () => {
    const current = await readBranchTip(repo, targetRef);
    if (input.expected_sha !== undefined && input.expected_sha !== null && input.expected_sha !== current) {
      throw new HttpError(409, '目标分支当前提交与 expected_sha 不一致');
    }

    let safetyBranch = null;
    if (current) {
      for (let attempt = 0; attempt < 5 && !safetyBranch; attempt++) {
        const candidate = `vibe/safety/${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}-${randomSuffix(6)}`;
        try { await atomicCreateBranch(repo, candidate, current); safetyBranch = candidate; } catch (e) { if (e.status !== 409) throw e; }
      }
      if (!safetyBranch) throw new HttpError(409, '无法创建安全检查分支');
    }
    const cleanupSafety = async () => {
      if (safetyBranch) await git.git(repo, ['update-ref', '-d', `refs/heads/${safetyBranch}`], { allowError: true }).catch(() => {});
    };

    if (input.mode === 'new-branch') {
      const newName = input.new_branch || `vibe/restore-${cp.id.slice(-6)}-${randomSuffix(4)}`;
      try { await atomicCreateBranch(repo, newName, cpSha); } catch (e) { await cleanupSafety(); throw e; }
      if (cp.session_id) addEvent(cp.session_id, { type: 'rewind', role: 'system', content: `恢复到新分支 ${newName}（来自 ${cp.label}）`, metadata: { checkpoint_id: cp.id, mode: 'new-branch', target_branch: newName, previous_sha: current || null, safety_branch: safetyBranch, actor: actor?.username } });
      return { mode: 'new-branch', branch: newName, sha: cpSha, safety_branch: safetyBranch, checkpoint: checkpointJson(cp) };
    }

    await require('./branch-rules').checkDirectBranchUpdate(repo, targetBranch, { oldSha: current || git.ZERO, newSha: cpSha, user: actor, action: 'checkpoint-restore', allowNonFastForward: true });
    const cas = await git.git(repo, ['update-ref', targetRef, cpSha, current || git.ZERO], { allowError: true });
    if (cas.code !== 0) {
      await cleanupSafety();
      throw new HttpError(409, '分支在回滚期间发生变更，已取消回滚并保留原分支');
    }
    if (cp.session_id) addEvent(cp.session_id, { type: 'rewind', role: 'system', content: `回滚到 ${cp.label}`, metadata: { checkpoint_id: cp.id, target_branch: targetBranch, previous_sha: current || null, safety_branch: safetyBranch, actor: actor?.username } });
    return { mode: 'branch', branch: targetBranch, sha: cpSha, previous_sha: current || null, safety_branch: safetyBranch, checkpoint: checkpointJson(cp) };
  });
}

async function recordProvenance(repo, commitSha, info = {}) {
  commitSha = await git.resolveCommit(repo, commitSha);
  let session = null;
  if (info.session_id) {
    session = store.get('SELECT * FROM vibe_sessions WHERE id=?', info.session_id);
    if (!session) throw new HttpError(400, '关联会话不存在');
    if (session.repo_id !== repo.id) throw new HttpError(400, '会话不属于当前仓库');
  }
  const parentRes = await git.git(repo, ['rev-parse', '--verify', `${commitSha}^`], { allowError: true });
  const parent = parentRes.code === 0 ? parentRes.stdout.trim() || null : null;
  const d = await diffFrom(repo, parent || (git.EMPTY_TREE || EMPTY_TREE_FALLBACK), commitSha);
  const additions = d.files.reduce((s, f) => s + (f.additions || 0), 0);
  const deletions = d.files.reduce((s, f) => s + (f.deletions || 0), 0);
  const agent = info.agent ? String(info.agent) : (session?.agent || 'ai');
  const model = info.model !== undefined ? String(info.model || '') : (agent === 'human' ? '' : (session?.model || ''));
  const payload = {
    session_id: info.session_id || null,
    agent,
    model,
    prompt_hash: info.prompt !== undefined && info.prompt !== null && info.prompt !== '' ? sha256(String(info.prompt)) : (info.prompt_hash || ''),
    lines_added: additions,
    lines_deleted: deletions,
    files: d.files.map((f) => f.path),
    timestamp: now()
  };
  const noteRef = 'refs/notes/vibe';

  return withLock(`${repo.id}:notes:vibe`, async () => {
    const prevNote = await git.git(repo, ['notes', '--ref=' + noteRef, 'show', commitSha], { allowError: true });
    const hadPrev = prevNote.code === 0;
    await git.git(repo, ['notes', `--ref=${noteRef}`, 'add', '-f', '-m', JSON.stringify(payload), commitSha]);
    try {
      store.transaction(() => {
        store.run('INSERT INTO provenance(id,repo_id,commit_sha,session_id,agent,model,prompt_hash,lines_added,lines_deleted,files,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(repo_id,commit_sha) DO UPDATE SET session_id=excluded.session_id,agent=excluded.agent,model=excluded.model,prompt_hash=excluded.prompt_hash,lines_added=excluded.lines_added,lines_deleted=excluded.lines_deleted,files=excluded.files', id('prv_'), repo.id, commitSha, payload.session_id, payload.agent, payload.model, payload.prompt_hash, additions, deletions, JSON.stringify(payload.files), now());
        if (payload.session_id) insertEventTx(payload.session_id, { type: 'commit', role: payload.agent === 'human' ? 'human' : 'assistant', content: String(info.message || `${payload.agent === 'human' ? '提交' : 'AI 提交'} ${commitSha.slice(0, 7)}`).slice(0, 500), metadata: { commit_sha: commitSha, additions, deletions, prompt_hash: payload.prompt_hash } });
      });
    } catch (e) {
      if (hadPrev) await git.git(repo, ['notes', `--ref=${noteRef}`, 'add', '-f', '-m', prevNote.stdout.trimEnd(), commitSha], { allowError: true }).catch(() => {});
      else await git.git(repo, ['notes', `--ref=${noteRef}`, 'remove', commitSha], { allowError: true }).catch(() => {});
      throw e;
    }
    return payload;
  });
}

async function sessionStats(repo, sid) {
  const rows = store.all('SELECT * FROM provenance WHERE repo_id=? AND session_id=?', repo.id, sid);
  return { commits: rows.length, lines_added: rows.reduce((s, r) => s + r.lines_added, 0), lines_deleted: rows.reduce((s, r) => s + r.lines_deleted, 0), ai_share_estimate: rows.length ? 1 : null, provenance: rows.map((r) => ({ ...r, files: jsonParse(r.files, []) })) };
}

async function replaySession(repo, sid, opts = {}) {
  const session = store.get('SELECT * FROM vibe_sessions WHERE id=? AND repo_id=?', sid, repo.id);
  if (!session) throw new HttpError(404, '会话不存在');
  const limit = opts.limit !== undefined ? Math.max(1, Math.min(Number(opts.limit) || DEFAULT_TIMELINE_LIMIT, 50000)) : DEFAULT_TIMELINE_LIMIT;
  const beforeSeq = opts.before_seq !== undefined && opts.before_seq !== null ? Number(opts.before_seq) : null;
  let eventRows;
  if (beforeSeq && Number.isFinite(beforeSeq)) {
    eventRows = store.all('SELECT * FROM vibe_events WHERE session_id=? AND seq<? ORDER BY seq DESC LIMIT ?', sid, beforeSeq, limit + 1);
    eventRows.reverse();
  } else {
    eventRows = store.all('SELECT * FROM vibe_events WHERE session_id=? ORDER BY seq LIMIT ?', sid, limit + 1);
  }
  const eventsTruncated = eventRows.length > limit;
  const events = eventRows.slice(0, limit).map(eventJson);
  const checkpoints = store.all('SELECT *, rowid AS _rowid FROM checkpoints WHERE session_id=? ORDER BY created_at, rowid', sid).map((r) => ({ ...checkpointJson(r), _rowid: r._rowid }));

  const linkedEventByCp = new Map();
  for (const e of events) {
    if (e.type === 'checkpoint' && e.metadata && e.metadata.checkpoint_id) linkedEventByCp.set(e.metadata.checkpoint_id, e);
  }
  const items = [];
  for (const e of events) items.push({ kind: 'event', at: e.created_at, data: e, _p: e.seq, _s: 1 });
  for (const c of checkpoints) {
    const ev = linkedEventByCp.get(c.id);
    items.push({ kind: 'checkpoint', at: ev ? ev.created_at : c.created_at, data: c, _p: ev ? ev.seq : c._rowid, _s: ev ? 0 : 0 });
    delete c._rowid;
  }
  items.sort((a, b) => a.at.localeCompare(b.at) || (a._p - b._p) || (a._s - b._s));
  let timeline = items.map(({ kind, at, data }) => ({ kind, at, data }));
  let truncated = eventsTruncated;
  if (timeline.length > limit) { timeline = timeline.slice(0, limit); truncated = true; }
  return { session: sessionJson(session), timeline, stats: await sessionStats(repo, sid), truncated, next_cursor: eventsTruncated && events.length ? events[events.length - 1].seq : null };
}

async function forkSession(repo, sid, actor, input = {}) {
  const oldRow = store.get('SELECT * FROM vibe_sessions WHERE id=? AND repo_id=?', sid, repo.id);
  if (!oldRow) throw new HttpError(404, '会话不存在');
  const old = sessionJson(oldRow);
  let baseSha;
  let maxSourceSeq = null;
  if (input.checkpoint_id) {
    const cp = store.get('SELECT * FROM checkpoints WHERE id=? AND repo_id=?', input.checkpoint_id, repo.id);
    if (!cp || cp.session_id !== sid) throw new HttpError(400, 'checkpoint_id 不属于该仓库会话');
    baseSha = await git.resolveCommit(repo, cp.commit_sha);
    const cpEv = store.get("SELECT seq FROM vibe_events WHERE session_id=? AND type='checkpoint' AND json_extract(metadata,'$.checkpoint_id')=? ORDER BY seq LIMIT 1", sid, cp.id);
    if (cpEv) maxSourceSeq = cpEv.seq;
  } else {
    baseSha = input.base_sha ? await git.resolveCommit(repo, input.base_sha) : await git.resolveCommit(repo, `refs/heads/${old.branch}`).catch(() => git.resolveCommit(repo, `refs/heads/${old.base_branch || repo.default_branch}`));
  }

  let srcEvents;
  if (maxSourceSeq !== null) srcEvents = store.all("SELECT * FROM vibe_events WHERE session_id=? AND type!='session_start' AND seq<=? ORDER BY seq", sid, maxSourceSeq);
  else srcEvents = store.all("SELECT * FROM vibe_events WHERE session_id=? AND type!='session_start' ORDER BY seq", sid);
  if (srcEvents.length > 5000) srcEvents = srcEvents.slice(-5000);

  const fork = await createSession(repo, actor, {
    name: input.name || `${old.name} (fork)`,
    goal: input.goal !== undefined ? input.goal : old.goal,
    spec: input.spec !== undefined ? input.spec : old.spec,
    agent: input.agent || old.agent,
    model: input.model !== undefined ? input.model : old.model,
    base_branch: old.base_branch || repo.default_branch,
    base_sha: baseSha,
    branch: input.branch,
    parent_session_id: old.id,
    metadata: { ...cleanMetadata(old.metadata), forked_from_checkpoint: input.checkpoint_id || null, fork_base_sha: baseSha }
  });

  store.transaction(() => {
    let seq = Number(store.get('SELECT COALESCE(MAX(seq),0) AS m FROM vibe_events WHERE session_id=?', fork.id).m) + 1;
    for (const ev of srcEvents) {
      const meta = { ...cleanMetadata(jsonParse(ev.metadata, {})), source_seq: ev.seq, imported_from: old.id };
      if (ev.type === 'checkpoint') { delete meta.checkpoint_id; delete meta.ref; meta.original_checkpoint_id = ev.metadata && ev.metadata.checkpoint_id || null; }
      const t = truncateUtf8(ev.content, MAX_EVENT_CONTENT_BYTES).text;
      store.run('INSERT INTO vibe_events(id,session_id,seq,type,role,content,metadata,created_at) VALUES(?,?,?,?,?,?,?,?)', id('evt_'), fork.id, seq++, ev.type, ev.role || '', t, JSON.stringify(meta), now());
    }
    const t = now();
    store.run('INSERT INTO vibe_events(id,session_id,seq,type,role,content,metadata,created_at) VALUES(?,?,?,?,?,?,?,?)', id('evt_'), fork.id, seq, 'fork', 'system', `Forked from ${old.name}`, JSON.stringify({ parent_session_id: old.id, base_sha: baseSha }), t);
    store.run('UPDATE vibe_sessions SET updated_at=? WHERE id=?', t, fork.id);
  });
  return sessionJson(store.get('SELECT * FROM vibe_sessions WHERE id=?', fork.id));
}

function agentWorktreeRoot(repo) {
  return path.resolve(config.DATA_DIR, 'worktrees', `${repo.owner_name}-${repo.name}`);
}

async function cleanupFailedAgent(repo, aid, branch, createdBranch, worktreePath, addedWorktree) {
  if (worktreePath && addedWorktree) {
    try { await run('git', ['--git-dir', git.repoDir(repo), 'worktree', 'remove', '--force', worktreePath], { allowError: true }); } catch {}
    if (fs.existsSync(worktreePath)) { try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch {} }
  }
  try { await run('git', ['--git-dir', git.repoDir(repo), 'worktree', 'prune'], { allowError: true }); } catch {}
  store.run('DELETE FROM agents WHERE id=?', aid);
  if (createdBranch && branch) await git.git(repo, ['update-ref', '-d', `refs/heads/${branch}`], { allowError: true }).catch(() => {});
}

async function spawnAgent(repo, actor, input = {}) {
  const rawName = String(input.name || `agent-${randomSuffix(5)}`).toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  const name = rawName || `agent-${randomSuffix(5)}`;
  const branch = input.branch || `agent/${name}`;
  assertRef(branch);
  if (branch.startsWith('refs/')) throw new HttpError(400, 'branch 应为短分支名');

  let session = null;
  if (input.session_id) {
    session = store.get('SELECT * FROM vibe_sessions WHERE id=? AND repo_id=?', input.session_id, repo.id);
    if (!session) throw new HttpError(404, '关联会话不存在');
  }

  return withLock(`${repo.id}:agent-name:${name}`, async () => {
    if (store.get('SELECT id FROM agents WHERE repo_id=? AND name=?', repo.id, name)) throw new HttpError(409, '同名智能体已存在');
    const branchRef = `refs/heads/${branch}`;
    const branchAlreadyExists = await git.refExists(repo, branchRef);
    let baseSha;
    if (branchAlreadyExists) {
      const owner = store.get('SELECT id, name FROM agents WHERE repo_id=? AND branch=?', repo.id, branch);
      if (owner) throw new HttpError(409, `分支已被智能体 ${owner.name} 占用`);
      baseSha = await git.resolveCommit(repo, branchRef);
    } else {
      baseSha = input.base ? await git.resolveCommit(repo, input.base) : (session?.base_sha || await git.resolveCommit(repo, session?.base_branch || repo.default_branch));
    }

    const aid = id('agt_');
    const t = now();
    const runToken = crypto.randomUUID();
    const metadata = { model: input.model || '', command: input.command || null, run_token: runToken };
    try {
      store.run("INSERT INTO agents(id,repo_id,session_id,name,task,branch,base_sha,head_sha,status,worktree_path,metadata,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", aid, repo.id, session?.id || null, name, input.task || '', branch, baseSha, baseSha, 'working', '', JSON.stringify(metadata), t, t);
    } catch (e) {
      if (e.code === 'SQLITE_CONSTRAINT_UNIQUE' || e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY' || e.errcode === 1555 || e.errcode === 2067) throw new HttpError(409, '同名智能体已存在');
      throw e;
    }

    let createdBranch = false;
    let worktreePath = '';
    let addedWorktree = false;
    try {
      if (!branchAlreadyExists) {
        await git.createBranch(repo, branch, baseSha);
        createdBranch = true;
      }
      if (input.create_worktree !== false) {
        const root = agentWorktreeRoot(repo);
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        worktreePath = path.join(root, name);
        await run('git', ['--git-dir', git.repoDir(repo), 'worktree', 'prune'], { allowError: true });
        if (fs.existsSync(worktreePath)) {
          const lst = await run('git', ['--git-dir', git.repoDir(repo), 'worktree', 'list', '--porcelain'], { allowError: true });
          const resolvedWp = path.resolve(worktreePath);
          const blocks = String(lst.stdout || '').split('\n\n');
          const ownBlock = blocks.find((b) => b.split('\n').some((l) => l.startsWith('worktree ') && path.resolve(l.slice(9).trim()) === resolvedWp));
          const ownBranch = ownBlock && ownBlock.includes(`branch refs/heads/${branch}\n`) || (ownBlock && ownBlock.endsWith(`branch refs/heads/${branch}`));
          if (ownBlock && ownBranch) {
            await run('git', ['--git-dir', git.repoDir(repo), 'worktree', 'remove', '--force', worktreePath], { allowError: true });
          }
          if (fs.existsSync(worktreePath)) {
            const entries = fs.readdirSync(worktreePath);
            if (entries.length > 0) throw new HttpError(409, 'worktree 目标目录已存在且非空（非本智能体残留）');
            fs.rmdirSync(worktreePath);
          }
        }
        const add = await run('git', ['--git-dir', git.repoDir(repo), 'worktree', 'add', worktreePath, branch], { allowError: true, timeout: 120000 });
        if (add.code !== 0) throw new HttpError(422, '创建 worktree 失败', { stderr: String(add.stderr || '').slice(0, 4000) });
        addedWorktree = true;
        store.run('UPDATE agents SET worktree_path=?, updated_at=? WHERE id=?', worktreePath, now(), aid);
      }
      const row = store.get('SELECT * FROM agents WHERE id=?', aid);
      if (input.command && worktreePath) launchAgentCommand(repo, row, input.command);
      return agentJson(store.get('SELECT * FROM agents WHERE id=?', aid));
    } catch (e) {
      await cleanupFailedAgent(repo, aid, branch, createdBranch, worktreePath, addedWorktree);
      throw e;
    }
  });
}

function launchAgentCommand(repo, agent, command) {
  const logDir = path.join(config.DATA_DIR, 'runs');
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(logDir, 0o700); } catch {}
  const logFile = path.join(logDir, `${agent.id}.log`);
  const outFd = fs.openSync(logFile, 'a', 0o600);
  try { fs.chmodSync(logFile, 0o600); } catch {}

  const runToken = crypto.randomUUID();
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: agent.worktree_path || logDir,
    LANG: process.env.LANG || 'C.UTF-8',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    VIBEGIT_SESSION_ID: agent.session_id || '',
    VIBEGIT_AGENT_ID: agent.id,
    VIBEGIT_BRANCH: agent.branch,
    VIBEGIT_REPO: `${repo.owner_name}/${repo.name}`,
    VIBEGIT_WORKTREE: agent.worktree_path || ''
  };
  if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;

  let child;
  try {
    child = spawn('/bin/sh', ['-c', String(command)], { cwd: agent.worktree_path || undefined, env, stdio: ['ignore', outFd, outFd], detached: true });
  } catch (e) {
    try { fs.closeSync(outFd); } catch {}
    throw e;
  }

  const entry = { child, runToken, logFd: outFd, fdClosed: false, finished: false };
  agentChildren.set(agent.id, entry);
  const closeFd = () => {
    if (entry.fdClosed) return;
    entry.fdClosed = true;
    try { fs.closeSync(entry.logFd); } catch {}
  };

  try {
    const meta = { ...cleanMetadata(jsonParse(agent.metadata, {})), run_token: runToken, log_file: logFile };
    store.run("UPDATE agents SET status='running', pid=?, metadata=?, updated_at=? WHERE id=?", child.pid || null, JSON.stringify(meta), now(), agent.id);
  } catch (e) {
    try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); } catch {}
    try { child.kill('SIGKILL'); } catch {}
    closeFd();
    if (agentChildren.get(agent.id) === entry) agentChildren.delete(agent.id);
    throw e;
  }

  const onFinish = (code, err) => {
    if (entry.finished) return;
    entry.finished = true;
    closeFd();
    if (agentChildren.get(agent.id) === entry) agentChildren.delete(agent.id);
    withAgentLock(agent.id, async () => {
      const row = store.get('SELECT * FROM agents WHERE id=? AND repo_id=?', agent.id, repo.id);
      if (!row || agentRemoving.has(agent.id)) return;
      const meta = cleanMetadata(jsonParse(row.metadata, {}));
      if (meta.run_token !== runToken) return;
      const head = await git.resolveCommit(repo, agent.branch).catch(() => row.head_sha);
      const failed = Boolean(err) || code !== 0;
      store.run('UPDATE agents SET status=?, head_sha=?, progress=?, pid=NULL, updated_at=? WHERE id=?', failed ? 'failed' : 'completed', head, failed ? row.progress : 100, now(), row.id);
    }).catch((e) => { console.error('[agent finish]', agent.id, e.message || e); });
  };
  child.once('error', (err) => onFinish(null, err));
  child.once('close', (code) => onFinish(code, null));
  return child;
}

function withAgentLock(aid, fn) { return withLock(`agent:${aid}`, fn); }

function isChildAlive(entry) {
  return Boolean(entry && entry.child && entry.child.exitCode === null && entry.child.signalCode === null);
}

function signalGroup(entry, signal) {
  if (!entry || !entry.child) return;
  const pid = entry.child.pid;
  if (pid) { try { process.kill(-pid, signal); return; } catch {} }
  try { entry.child.kill(signal); } catch {}
}

async function terminateAgentChild(entry, timeoutMs = 2000) {
  if (!isChildAlive(entry)) return;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
    const timer = setTimeout(() => {
      signalGroup(entry, 'SIGKILL');
      setTimeout(finish, 200).unref();
    }, timeoutMs);
    if (timer.unref) timer.unref();
    entry.child.once('close', finish);
    entry.child.once('exit', finish);
    signalGroup(entry, 'SIGTERM');
  });
}

async function validateAgentWorktree(repo, agent) {
  const wp = agent.worktree_path;
  if (!wp) throw new HttpError(400, '智能体没有 worktree');
  const resolved = path.resolve(wp);
  let lst;
  try { lst = fs.lstatSync(resolved); } catch { throw new HttpError(400, 'worktree 目录不存在'); }
  if (lst.isSymbolicLink()) throw new HttpError(400, 'worktree 不能是符号链接');
  if (!lst.isDirectory()) throw new HttpError(400, 'worktree 不是目录');
  const root = agentWorktreeRoot(repo);
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);
  const realWp = fs.realpathSync(resolved);
  if (!realWp.startsWith(realRoot + path.sep)) throw new HttpError(403, 'worktree 路径越界');

  const top = await run('git', ['-C', realWp, 'rev-parse', '--show-toplevel'], { allowError: true });
  if (top.code !== 0 || !top.stdout.trim()) throw new HttpError(400, 'worktree 不是有效 Git 工作区');
  const realTop = fs.realpathSync(top.stdout.trim());
  if (realTop !== realWp) throw new HttpError(403, 'worktree toplevel 与登记路径不一致');
  const br = await run('git', ['-C', realWp, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { allowError: true });
  if (br.code !== 0 || br.stdout.trim() !== agent.branch) throw new HttpError(409, 'worktree 当前分支与智能体分支不一致');
  return { path: realWp, head: (await run('git', ['-C', realWp, 'rev-parse', 'HEAD'])).stdout.trim() };
}

async function syncAgentWorktree(repo, aid, input = {}) {
  return withAgentLock(aid, async () => {
    const agent = store.get('SELECT * FROM agents WHERE id=? AND repo_id=?', aid, repo.id);
    if (!agent) throw new HttpError(404, '智能体不存在');
    if (agentRemoving.has(aid)) throw new HttpError(409, '智能体正在删除');
    const entry = agentChildren.get(aid);
    const alive = isChildAlive(entry) && entry.runToken === jsonParse(agent.metadata, {}).run_token;
    if (alive && agent.status === 'running' && input.commit !== false && !input.force) throw new HttpError(409, '智能体仍在运行，拒绝提交半成品（可显式传 force 强制同步）');

    let headSha;
    if (agent.worktree_path) {
      const wt = await validateAgentWorktree(repo, agent);
      if (input.commit !== false) {
        const status = (await run('git', ['-C', wt.path, 'status', '--porcelain'])).stdout;
        if (status.trim()) {
          await run('git', ['-C', wt.path, 'add', '-A']);
          const c = await run('git', ['-C', wt.path, '-c', `user.name=${input.authorName || agent.name}`, '-c', `user.email=${input.authorEmail || `${agent.name}@vibe.local`}`, 'commit', '--no-verify', '-m', String(input.message || `vibe(${agent.name}): ${agent.task || 'checkpoint'}`).slice(0, 120)], { allowError: true });
          if (c.code !== 0 && !/nothing to commit|no changes added/i.test(c.stdout + c.stderr)) throw new HttpError(422, '提交智能体工作区失败', { stderr: c.stderr });
        }
        const wtHead = (await run('git', ['-C', wt.path, 'rev-parse', 'HEAD'])).stdout.trim();
        const bareHead = await readBranchTip(repo, `refs/heads/${agent.branch}`);
        if (wtHead !== bareHead) {
          const push = await run('git', ['-C', wt.path, 'push', git.repoDir(repo), `HEAD:refs/heads/${agent.branch}`], { allowError: true, env: { VIBEGIT_PUSH_USER: input.authorUsername || agent.name, VIBEGIT_INTERNAL_SECRET: config.SECRET, EXPECTED_INTERNAL_SECRET: config.SECRET } });
          if (push.code !== 0) {
            if (/non-fast-forward|non-fast forward|fetch first|rejected|\[rejected\]|behind/i.test(push.stderr)) throw new HttpError(409, '智能体分支发生非快进冲突，请先合并最新分支', { stderr: push.stderr });
            throw new HttpError(422, '同步智能体分支失败', { stderr: push.stderr });
          }
        }
        headSha = (await run('git', ['-C', wt.path, 'rev-parse', 'HEAD'])).stdout.trim();
      } else {
        headSha = await git.resolveCommit(repo, agent.branch);
      }
    } else {
      headSha = await git.resolveCommit(repo, agent.branch);
    }

    const hasStatus = input.status !== undefined && input.status !== null;
    const hasProgress = input.progress !== undefined && input.progress !== null;
    store.run('UPDATE agents SET head_sha=?, status=CASE WHEN ? THEN ? ELSE status END, progress=CASE WHEN ? THEN ? ELSE progress END, updated_at=? WHERE id=?', headSha, hasStatus ? 1 : 0, input.status || null, hasProgress ? 1 : 0, input.progress ?? null, now(), aid);
    return agentJson(store.get('SELECT * FROM agents WHERE id=?', aid));
  });
}

async function removeAgent(repo, aid) {
  agentRemoving.add(aid);
  try {
    return await withAgentLock(aid, async () => {
      const agent = store.get('SELECT * FROM agents WHERE id=? AND repo_id=?', aid, repo.id);
      const entry = agentChildren.get(aid);
      if (!agent && !isChildAlive(entry)) return { ok: false, alreadyRemoved: true };
      if (agent) store.run("UPDATE agents SET status='removing', updated_at=? WHERE id=?", now(), aid);
      if (entry) await terminateAgentChild(entry, 2000);

      const warnings = [];
      let worktreeRemoved = false;
      if (agent?.worktree_path) {
        const wp = path.resolve(agent.worktree_path);
        const root = agentWorktreeRoot(repo);
        if (!wp.startsWith(root + path.sep)) {
          warnings.push('worktree 路径不在预期目录内，跳过删除目录');
        } else if (fs.existsSync(wp)) {
          const r = await run('git', ['--git-dir', git.repoDir(repo), 'worktree', 'remove', '--force', wp], { allowError: true });
          if (r.code === 0) worktreeRemoved = true;
          else {
            warnings.push(String(r.stderr || 'worktree remove 失败').slice(0, 500));
            await run('git', ['--git-dir', git.repoDir(repo), 'worktree', 'prune'], { allowError: true });
          }
          if (fs.existsSync(wp)) {
            try { fs.rmSync(wp, { recursive: true, force: true }); worktreeRemoved = !warnings.length || true; } catch (e) { warnings.push(`目录残留: ${e.message}`); }
          }
        } else {
          await run('git', ['--git-dir', git.repoDir(repo), 'worktree', 'prune'], { allowError: true });
          worktreeRemoved = true;
        }
      }

      let branchDeleted = false;
      if (agent?.branch && agent.branch.startsWith('agent/') && agent.branch !== repo.default_branch) {
        const shared = store.get('SELECT id FROM agents WHERE repo_id=? AND branch=? AND id<>? LIMIT 1', repo.id, agent.branch, aid);
        if (!shared && !git.isProtected(repo, agent.branch)) {
          await git.git(repo, ['update-ref', '-d', `refs/heads/${agent.branch}`], { allowError: true });
          branchDeleted = !(await git.refExists(repo, `refs/heads/${agent.branch}`).catch(() => false));
        }
      }
      if (agent) store.run('DELETE FROM agents WHERE id=?', aid);
      return { ok: true, worktree_removed: worktreeRemoved, branch_deleted: branchDeleted, warnings };
    });
  } finally {
    agentRemoving.delete(aid);
  }
}

async function enqueueMerge(repo, input = {}, actor) {
  let branch = input.branch;
  let target = input.target_branch || repo.default_branch;
  let prNumber = input.pull_number ? Number(input.pull_number) : null;
  let method = input.method || input.merge_method || 'merge';
  if (prNumber) {
    const pr = store.get('SELECT * FROM pulls WHERE repo_id=? AND number=?', repo.id, prNumber);
    if (!pr) throw new HttpError(404, 'PR 不存在');
    if (pr.state !== 'open') throw new HttpError(409, '只能为开放状态的 PR 入队');
    if (pr.draft) throw new HttpError(400, '草稿 PR 不能加入合并队列');
    branch = pr.head_branch;
    target = pr.base_branch;
    method = input.method || input.merge_method || pr.merge_method || 'merge';
  }
  assertRef(branch);
  assertRef(target);
  if (branch.startsWith('refs/') || target.startsWith('refs/')) throw new HttpError(400, 'branch/target_branch 应为短分支名');
  if (branch === target) throw new HttpError(400, '源分支与目标分支不能相同');
  if (!['merge', 'squash', 'rebase'].includes(method)) throw new HttpError(400, 'method 必须是 merge/squash/rebase');
  if (!(await git.refExists(repo, `refs/heads/${branch}`))) throw new HttpError(400, '合并分支不存在');
  if (!(await git.refExists(repo, `refs/heads/${target}`))) throw new HttpError(400, '目标分支不存在');

  if (!prNumber) {
    const rules = store.all('SELECT * FROM branch_rules WHERE repo_id=?', repo.id).filter((r) => matchPattern(r.pattern, target));
    if (rules.some((r) => r.require_pr)) throw new HttpError(409, '目标分支要求通过 Pull Request 合并，请先创建 PR');
  }

  const expectedSha = await git.resolveCommit(repo, `refs/heads/${branch}`);
  const baseSha = await git.resolveCommit(repo, `refs/heads/${target}`);
  const sessionId = input.session_id || null;
  if (sessionId && !store.get('SELECT id FROM vibe_sessions WHERE id=? AND repo_id=?', sessionId, repo.id)) throw new HttpError(400, 'session_id 不属于当前仓库');

  return store.transaction(() => {
    const dup = prNumber
      ? store.get("SELECT id FROM merge_queue WHERE repo_id=? AND status IN ('queued','merging') AND ((branch=? AND target_branch=?) OR pull_number=?)", repo.id, branch, target, prNumber)
      : store.get("SELECT id FROM merge_queue WHERE repo_id=? AND status IN ('queued','merging') AND branch=? AND target_branch=?", repo.id, branch, target);
    if (dup) throw new HttpError(409, '该分支或 PR 已在合并队列中');
    const position = Number(store.get('SELECT COALESCE(MAX(position),0)+1 AS p FROM merge_queue WHERE repo_id=?', repo.id).p);
    const qid = id('mq_');
    const t = now();
    store.run('INSERT INTO merge_queue(id,repo_id,pull_number,branch,target_branch,session_id,position,status,result,created_at,updated_at,expected_sha,base_sha,lease_until) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)', qid, repo.id, prNumber, branch, target, sessionId, position, 'queued', JSON.stringify({ method, delete_head: !!input.delete_head, enqueued_by: actor?.username || null }), t, t, expectedSha, baseSha);
    return mergeQueueJson(store.get('SELECT * FROM merge_queue WHERE id=?', qid));
  });
}
function mergeQueueJson(r) { return r ? { ...r, result: jsonParse(r.result, {}) } : null; }

async function processMergeQueue(repoId) {
  if (mergeQueueRuns.has(repoId)) return mergeQueueRuns.get(repoId);
  const runPromise = (async () => {
    try { return await drainMergeQueue(repoId); }
    finally { if (mergeQueueRuns.get(repoId) === runPromise) mergeQueueRuns.delete(repoId); }
  })();
  mergeQueueRuns.set(repoId, runPromise);
  return runPromise;
}

async function drainMergeQueue(repoId) {
  const repo = store.get('SELECT * FROM repos WHERE id=?', repoId);
  if (!repo) return [];
  let guard = 0;
  while (guard++ < 2000) {
    const candidates = store.all("SELECT * FROM merge_queue WHERE repo_id=? AND status='queued' ORDER BY position, created_at LIMIT 20", repoId);
    if (!candidates.length) break;
    let claimed = null;
    for (const c of candidates) {
      const lease = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      const r = store.run("UPDATE merge_queue SET status='merging', attempts=attempts+1, lease_until=?, updated_at=? WHERE id=? AND status='queued'", lease, now(), c.id);
      if (Number(r.changes) === 1) { claimed = store.get('SELECT * FROM merge_queue WHERE id=?', c.id); break; }
    }
    if (!claimed) {
      const anyLeft = store.get("SELECT id FROM merge_queue WHERE repo_id=? AND status='queued' LIMIT 1", repoId);
      if (!anyLeft) break;
      if (guard > 50 && !claimed) break;
      continue;
    }
    await processOneMergeItem(repo, claimed);
  }
  return store.all('SELECT * FROM merge_queue WHERE repo_id=? ORDER BY position, created_at', repoId).map(mergeQueueJson);
}

async function processOneMergeItem(repo, item) {
  const meta = { ...cleanMetadata(jsonParse(item.result, {})) };
  const method = meta.method || 'merge';
  const finishFail = (message, details) => {
    store.run("UPDATE merge_queue SET status='failed', lease_until=NULL, result=?, updated_at=? WHERE id=? AND status='merging'", JSON.stringify({ ...meta, error: String(message), details: details || null }), now(), item.id);
  };

  try {
    const onPrepared = async (arg) => {
      const mergeSha = typeof arg === 'string' ? arg : arg && (arg.sha || arg.merge_sha);
      if (!mergeSha) return;
      store.run("UPDATE merge_queue SET result=?, updated_at=? WHERE id=? AND status='merging'", JSON.stringify({ ...meta, merge_sha: mergeSha }), now(), item.id);
    };

    if (item.pull_number) {
      const pr = store.get('SELECT * FROM pulls WHERE repo_id=? AND number=?', repo.id, item.pull_number);
      if (!pr) { finishFail('关联 PR 不存在'); return; }
      if (pr.state !== 'open') { finishFail('关联 PR 已关闭或合并'); return; }
      if (pr.draft) { finishFail('草稿 PR 不能合并'); return; }
      const currentHead = await git.resolveCommit(repo, `refs/heads/${item.branch}`).catch(() => null);
      if (!currentHead) { finishFail('源分支不存在'); return; }
      if (item.expected_sha && currentHead !== item.expected_sha) { finishFail('分支在入队后发生变更，请重新入队'); return; }

      const actorUser = meta.enqueued_by ? store.get('SELECT * FROM users WHERE username=?', meta.enqueued_by) || null : null;
      const { mergeReadiness } = require('./routes-collab');
      const readiness = await mergeReadiness(repo, { ...pr, head_sha: currentHead }, actorUser, { method });
      if (!readiness || !readiness.ready) {
        finishFail(`分支保护或合并门禁未通过: ${(readiness && readiness.reasons || []).join('；') || 'readiness 检查未通过'}`, readiness || null);
        return;
      }

      const merged = await git.mergeBranches(repo, {
        headBranch: item.branch,
        baseBranch: item.target_branch,
        method,
        message: meta.message || `Merge ${item.branch} into ${item.target_branch} (#${pr.number})`,
        authorName: 'VibeGit Merge Queue',
        authorEmail: 'vibegit@localhost',
        headSha: item.expected_sha || currentHead,
        internalAuthorized: true,
        pushUser: meta.enqueued_by || undefined,
        onPrepared,
        deleteHead: false
      });
      const mergeSha = merged && merged.sha;
      if (!mergeSha) throw new Error('合并未返回 merge_sha');

      const updatedMeta = { ...meta, method, merge_sha: mergeSha, sha: mergeSha, pull_number: pr.number };
      let pullChanged = 0;
      store.transaction(() => {
        const t = now();
        const ur = store.run("UPDATE pulls SET state='merged', merge_method=?, merge_commit_sha=?, merged_at=?, merged_by=?, closed_at=?, updated_at=?, mergeable=1 WHERE id=? AND state='open'", method, mergeSha, t, actorUser?.id || null, t, t, pr.id);
        pullChanged = Number(ur.changes);
        if (pullChanged > 0) store.run("UPDATE merge_queue SET status='merged', lease_until=NULL, result=?, updated_at=? WHERE id=? AND status='merging'", JSON.stringify(updatedMeta), now(), item.id);
        else store.run("UPDATE merge_queue SET status='failed', lease_until=NULL, result=?, updated_at=? WHERE id=? AND status='merging'", JSON.stringify({ ...updatedMeta, error: 'PR 已被并发合并或状态已变更' }), now(), item.id);
      });

      await git.git(repo, ['update-ref', `refs/pull/${pr.number}/merge`, mergeSha], { allowError: true });
      await git.git(repo, ['update-ref', `refs/pull/${pr.number}/head`, currentHead], { allowError: true });
      if (meta.delete_head && item.branch !== item.target_branch && !store.get('SELECT id FROM pulls WHERE repo_id=? AND head_branch=? AND state=\'open\'', repo.id, item.branch)) {
        await git.git(repo, ['update-ref', '-d', `refs/heads/${item.branch}`], { allowError: true });
      }
      if (pullChanged > 0) {
        const updated = store.get('SELECT * FROM pulls WHERE id=?', pr.id);
        emitRepoEvent(repo, 'pull_request', { action: 'closed', merged: true, merge_commit_sha: mergeSha, sha: mergeSha, head_sha: currentHead, branch: pr.base_branch, pull_request: { ...updated, merged: true } }, { actor: actorUser || undefined });
      }
      return;
    }

    const merged = await git.mergeBranches(repo, {
      headBranch: item.branch,
      baseBranch: item.target_branch,
      method,
      message: meta.message || `Merge ${item.branch} into ${item.target_branch}`,
      authorName: 'VibeGit Merge Queue',
      authorEmail: 'vibegit@localhost',
      headSha: item.expected_sha || undefined,
      internalAuthorized: false,
      pushUser: meta.enqueued_by || undefined,
      onPrepared,
      deleteHead: false
    });
    const mergeSha = merged && merged.sha;
    store.run("UPDATE merge_queue SET status='merged', lease_until=NULL, result=?, updated_at=? WHERE id=? AND status='merging'", JSON.stringify({ ...meta, method, merge_sha: mergeSha, sha: mergeSha }), now(), item.id);
  } catch (e) {
    finishFail(e.message || String(e), e.details || null);
  }
}

async function recoverQueues(repoId = null) {
  const repos = repoId ? store.all('SELECT * FROM repos WHERE id=?', repoId) : store.all('SELECT * FROM repos');
  let recoveredMerges = 0;
  let resetMerges = 0;
  for (const repo of repos) {
    const stuck = store.all("SELECT * FROM merge_queue WHERE repo_id=? AND status='merging' ORDER BY position", repo.id);
    for (const item of stuck) {
      const meta = cleanMetadata(jsonParse(item.result, {}));
      let landed = false;
      if (meta.merge_sha) {
        const mergeCommit = await git.resolveCommit(repo, meta.merge_sha).catch(() => null);
        const targetTip = await git.resolveCommit(repo, `refs/heads/${item.target_branch}`).catch(() => null);
        if (mergeCommit && targetTip) landed = await isAncestor(repo, mergeCommit, targetTip);
      }
      if (landed) {
        const mergeSha = meta.merge_sha;
        let pullChanged = 0;
        store.transaction(() => {
          if (item.pull_number) {
            const pr = store.get('SELECT * FROM pulls WHERE repo_id=? AND number=?', repo.id, item.pull_number);
            if (pr && pr.state === 'open') {
              const t = now();
              const ur = store.run("UPDATE pulls SET state='merged', merge_method=?, merge_commit_sha=?, merged_at=?, closed_at=?, updated_at=?, mergeable=1 WHERE id=? AND state='open'", meta.method || 'merge', mergeSha, t, t, t, pr.id);
              pullChanged = Number(ur.changes);
            }
          }
          store.run("UPDATE merge_queue SET status='merged', lease_until=NULL, result=?, updated_at=? WHERE id=? AND status='merging'", JSON.stringify({ ...meta, sha: mergeSha }), now(), item.id);
        });
        if (item.pull_number) await git.git(repo, ['update-ref', `refs/pull/${item.pull_number}/merge`, mergeSha], { allowError: true }).catch(() => {});
        if (item.pull_number && pullChanged > 0) {
          const updated = store.get('SELECT * FROM pulls WHERE repo_id=? AND number=?', repo.id, item.pull_number);
          if (updated) emitRepoEvent(repo, 'pull_request', { action: 'closed', merged: true, merge_commit_sha: mergeSha, sha: mergeSha, head_sha: updated.head_sha, branch: updated.base_branch, pull_request: { ...updated, merged: true } });
        }
        recoveredMerges++;
      } else {
        const r = store.run("UPDATE merge_queue SET status='queued', lease_until=NULL, updated_at=? WHERE id=? AND status='merging'", now(), item.id);
        if (Number(r.changes) > 0) resetMerges++;
      }
    }

    const runningAgents = store.all("SELECT * FROM agents WHERE repo_id=? AND status='running'", repo.id);
    for (const row of runningAgents) {
      const entry = agentChildren.get(row.id);
      const inMemAlive = isChildAlive(entry);
      let pidAlive = false;
      if (row.pid) { try { process.kill(Number(row.pid), 0); pidAlive = true; } catch (e) { pidAlive = e.code !== 'ESRCH'; } }
      if (!inMemAlive || !pidAlive) {
        const head = await git.resolveCommit(repo, `refs/heads/${row.branch}`).catch(() => row.head_sha);
        store.run("UPDATE agents SET status='interrupted', head_sha=?, pid=NULL, updated_at=? WHERE id=?", head, now(), row.id);
      }
    }
  }
  if (resetMerges > 0) {
    for (const repo of repos) await processMergeQueue(repo.id).catch((e) => console.error('[recover merge queue]', repo.id, e.message));
  }
  return { merge_recovered: recoveredMerges, merge_requeued: resetMerges };
}

function isSensitivePath(p) {
  if (typeof p !== 'string') return false;
  const norm = p.replace(/\\/g, '/');
  const segs = norm.split('/');
  const base = segs[segs.length - 1] || '';
  if (/^\.env(\..*)?$/i.test(base)) return true;
  if (/\.(pem|key|p12|pfx)$/i.test(base)) return true;
  if (/^id_rsa/i.test(base)) return true;
  if (/^credentials(\..*)?$/i.test(base)) return true;
  if (/^\.npmrc$/i.test(base) || /^\.netrc$/i.test(base)) return true;
  return false;
}

function xmlAttr(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;'); }
function safeContextText(s) { return redactSecrets(s).replace(/<\/(file|context|session)/gi, '<\\/$1'); }
function estimateBundleTokens(text) {
  const s = String(text || '');
  let cjk = 0; let other = 0;
  for (const ch of s) { const c = ch.codePointAt(0); if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff)) cjk++; else other++; }
  return Math.ceil(cjk * 1.2 + other / 4);
}

async function buildContextBundle(repo, input = {}) {
  const sessionRow = input.session_id ? store.get('SELECT * FROM vibe_sessions WHERE id=? AND repo_id=?', input.session_id, repo.id) : null;
  if (input.session_id && !sessionRow) throw new HttpError(404, '会话不存在');
  const ref = input.ref || input.branch || sessionRow?.branch || repo.default_branch;
  const commit = await git.resolveCommit(repo, ref);
  const tree = await git.listTree(repo, commit, '', true);
  const nonDirFiles = tree.filter((e) => e.type === 'file' && !e.path.split('/').some((seg) => seg === 'node_modules' || seg === '.git'));
  const files = nonDirFiles.filter((e) => !isSensitivePath(e.path));
  const fileSet = new Set(files.map((f) => f.path));

  const skippedSensitive = [];
  let selected;
  if (Array.isArray(input.paths) && input.paths.length) {
    const seen = new Set();
    selected = [];
    for (const rawP of input.paths) {
      if (typeof rawP !== 'string' || /[\r\n\x00-\x1f]/.test(rawP)) continue;
      let p;
      try { p = assertRelativePath(rawP); } catch { continue; }
      if (seen.has(p)) continue;
      seen.add(p);
      if (isSensitivePath(p)) { skippedSensitive.push(p); continue; }
      selected.push(p);
    }
  } else {
    const basePaths = files.slice(0, 30).map((f) => f.path);
    const priority = ['README.md', 'AGENTS.md', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'];
    selected = [...new Set([...priority.filter((p) => fileSet.has(p)), ...basePaths])].slice(0, 40);
  }

  let maxBytes = 180000;
  if (input.max_bytes !== undefined && input.max_bytes !== null && input.max_bytes !== '') {
    const n = Number(input.max_bytes);
    maxBytes = Number.isFinite(n) ? Math.min(Math.max(0, Math.floor(n)), 10 * 1024 * 1024) : 180000;
  }

  let sessionBlock = '';
  if (sessionRow) {
    const recent = store.all("SELECT * FROM vibe_events WHERE session_id=? AND type IN ('prompt','message','decision','tool_result') ORDER BY seq DESC LIMIT 20", sessionRow.id).reverse();
    const body = `# 会话目标与规范\n${redactSecrets(sessionRow.goal)}\n\n${redactSecrets(sessionRow.spec)}\n\n# 最近上下文\n${recent.map((e) => `- [${e.data || e.type}] ${redactSecrets(e.content)}`).join('\n')}`;
    sessionBlock = `<session>\n${safeContextText(body)}\n</session>\n\n`;
  }
  const treePaths = files.slice(0, 300).map((f) => safeContextText(f.path)).join('\n');
  const header = `# 仓库 ${repo.owner_name}/${repo.name} 上下文包\nCommit: ${commit}\nRef: ${ref}\n生成时间: ${now()}\n\n${sessionBlock}# 仓库文件树（前 300 项）\n${treePaths}\n\n# 文件内容\n`;

  const chunks = [];
  let used = Buffer.byteLength(header, 'utf8');
  const closingReserve = 8;
  if (used <= maxBytes) {
    for (const p of selected) {
      if (!fileSet.has(p)) continue;
      try {
        const b = await git.getBlob(repo, commit, p, { maxSize: Math.max(maxBytes - used, 1024) });
        if (!b.text || b.binary || b.too_large) continue;
        const content = safeContextText(b.text).replace(/<\/file/gi, '<\\/file');
        const chunk = `<file path="${xmlAttr(p)}">\n${content}\n</file>\n`;
        const size = Buffer.byteLength(chunk, 'utf8');
        if (used + size + closingReserve > maxBytes) continue;
        used += size;
        chunks.push(chunk);
      } catch {}
    }
  }

  let prompt = header + chunks.join('');
  if (Buffer.byteLength(prompt, 'utf8') > maxBytes) prompt = truncateUtf8(prompt, maxBytes).text;
  return { commit, ref, files_included: chunks.length, total_files: files.length, bytes: Buffer.byteLength(prompt, 'utf8'), estimated_tokens: estimateBundleTokens(prompt), prompt, skipped_sensitive: skippedSensitive };
}

async function readNotesBatch(repo, commitShas) {
  const result = new Map();
  if (!commitShas.length) return result;
  const want = new Set(commitShas);
  const list = await git.git(repo, ['notes', '--ref=refs/notes/vibe', 'list'], { allowError: true });
  if (list.code !== 0 || !list.stdout.trim()) return result;
  const blobForCommit = new Map();
  for (const line of list.stdout.trim().split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && want.has(parts[1])) blobForCommit.set(parts[1], parts[0]);
  }
  const entries = [...blobForCommit.entries()];
  let idx = 0;
  async function worker() {
    while (idx < entries.length) {
      const [commitSha, blobSha] = entries[idx++];
      const r = await git.git(repo, ['cat-file', 'blob', blobSha], { allowError: true });
      if (r.code === 0) { try { result.set(commitSha, JSON.parse(r.stdout)); } catch {} }
    }
  }
  await Promise.all(Array.from({ length: Math.min(12, entries.length) }, worker));
  return result;
}

async function blameLines(repo, ref, filePath) {
  assertRelativePath(filePath);
  await git.resolveCommit(repo, ref);
  const r = await git.git(repo, ['blame', '--line-porcelain', '-M', '-C', ref, '--', filePath], { allowError: true });
  if (r.code !== 0) throw new HttpError(404, '无法 Blame 该文件');
  const lines = [];
  const commits = {};
  let current = null;
  for (const line of r.stdout.split('\n')) {
    const header = line.match(/^([0-9a-f]{40})\s+\d+\s+(\d+)(?:\s+\d+)?$/);
    if (header) { current = { sha: header[1], final_line: Number(header[2]), line: '' }; continue; }
    if (line.startsWith('\t')) {
      if (current) { current.line = line.slice(1); const c = commits[current.sha] || {}; lines.push({ ...current, filename: c.filename, author: c.author, author_email: c.email, author_time: c.time, summary: c.summary }); current = null; }
    } else if (current) {
      const sp = line.indexOf(' ');
      if (sp > 0) {
        const k = line.slice(0, sp); const v = line.slice(sp + 1);
        commits[current.sha] = commits[current.sha] || {};
        if (k === 'author') commits[current.sha].author = v;
        else if (k === 'author-mail') commits[current.sha].email = v.replace(/[<>]/g, '');
        else if (k === 'author-time') commits[current.sha].time = new Date(Number(v) * 1000).toISOString();
        else if (k === 'summary') commits[current.sha].summary = v;
        else if (k === 'filename') commits[current.sha].filename = v;
      }
    }
  }
  return lines;
}

async function aiLineBlame(repo, filePath, ref) {
  const lines = await blameLines(repo, ref || repo.default_branch, filePath);
  const shas = [...new Set(lines.map((l) => l.sha))];
  const pmap = new Map();
  for (let i = 0; i < shas.length; i += 400) {
    const chunk = shas.slice(i, i + 400);
    const rows = store.all(`SELECT * FROM provenance WHERE repo_id=? AND commit_sha IN (${chunk.map(() => '?').join(',')})`, repo.id, ...chunk);
    for (const r of rows) pmap.set(r.commit_sha, { session_id: r.session_id, agent: r.agent, model: r.model, prompt_hash: r.prompt_hash });
  }
  const missingShas = shas.filter((sha) => !pmap.has(sha));
  if (missingShas.length) {
    const notes = await readNotesBatch(repo, missingShas);
    for (const [sha, n] of notes) {
      if (n && typeof n === 'object') pmap.set(sha, { session_id: n.session_id || null, agent: n.agent || '', model: n.model || '', prompt_hash: n.prompt_hash || '' });
    }
  }
  return lines.map((l) => {
    const p = pmap.get(l.sha);
    if (!p || p.agent === 'human') return { ...l, ai: null };
    return { ...l, ai: { session_id: p.session_id, agent: p.agent, model: p.model, prompt_hash: p.prompt_hash } };
  });
}

function enqueueSessionPush(sid, fn) {
  const prev = pushChains.get(sid) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  pushChains.set(sid, next.finally(() => { if (pushChains.get(sid) === next) pushChains.delete(sid); }).catch(() => {}));
  return next;
}

async function handlePushVibe(repo, changes, actor) {
  if (!Array.isArray(changes)) return;
  for (const c of changes) {
    if (!c || typeof c.ref !== 'string' || !c.ref.startsWith('refs/heads/')) continue;
    if (c.ref.startsWith('refs/vibe/') || c.ref.startsWith('refs/notes/') || c.ref.startsWith('refs/pull/')) continue;
    const branch = c.ref.slice(11);
    if (!branch || c.new === git.ZERO || !c.new) continue;
    const linked = store.all('SELECT * FROM vibe_sessions WHERE repo_id=? AND branch=?', repo.id, branch);
    for (const s of linked) {
      await enqueueSessionPush(s.id, async () => {
        const fresh = store.get('SELECT * FROM vibe_sessions WHERE id=? AND branch=?', s.id, branch);
        if (!fresh) return;
        try {
          const duplicate = store.get('SELECT id FROM checkpoints WHERE repo_id=? AND session_id=? AND commit_sha=? LIMIT 1', repo.id, fresh.id, c.new);
          if (!duplicate) await createCheckpoint(repo, actor, {
            session_id: fresh.id,
            commit_sha: c.new,
            branch,
            label: `推送检查点 ${String(c.new).slice(0, 7)}`,
            auto: true,
            metadata: { push_old: c.old || null }
          });
        } catch (e) {
          console.error('[vibe push checkpoint]', fresh.id, e.message || e);
          try { addEvent(fresh.id, { type: 'risk_scan_error', role: 'system', content: `自动检查点/扫描失败: ${e.message || e}`, metadata: { error: String(e.message || e), sha: c.new, branch, stage: 'checkpoint' } }); } catch {}
        }
        try {
          let base = null;
          const emptyTree = git.EMPTY_TREE || EMPTY_TREE_FALLBACK;
          if (c.old && c.old !== git.ZERO) {
            if (await isAncestor(repo, c.old, c.new)) base = c.old;
            else base = (await git.git(repo, ['merge-base', c.old, c.new], { allowError: true })).stdout.trim() || emptyTree;
          } else {
            base = (await git.git(repo, ['merge-base', c.new, `refs/heads/${fresh.base_branch || repo.default_branch}`], { allowError: true })).stdout.trim() || emptyTree;
          }
          const d = await diffFrom(repo, base, c.new);
          const risk = scanPatch(d.patch || '', d.files || []);
          addEvent(fresh.id, { type: 'risk_scan', role: 'system', content: `风险评分 ${risk.score}/100`, metadata: { sha: c.new, base, old_sha: c.old || null, risk } });
          if (risk.blocked) emitRepoEvent(repo, 'vibe_risk', { action: 'high_risk_detected', sha: c.new, risk, session_id: fresh.id }, { actor, skipWorkflows: true });
        } catch (e) {
          console.error('[vibe push scan]', fresh.id, e.message || e);
          try { addEvent(fresh.id, { type: 'risk_scan_error', role: 'system', content: `风险扫描失败: ${e.message || e}`, metadata: { error: String(e.message || e), sha: c.new, old_sha: c.old || null, branch, stage: 'risk_scan' } }); } catch {}
        }
      }).catch((e) => console.error('[vibe push handler]', e.message || e));
    }
  }
}

module.exports = {
  scanText, scanPatch, sessionJson, eventJson, checkpointJson, agentJson, addEvent, createSession, createCheckpoint,
  restoreCheckpoint, recordProvenance, sessionStats, replaySession, forkSession, spawnAgent, syncAgentWorktree, removeAgent,
  launchAgentCommand, enqueueMerge, processMergeQueue, mergeQueueJson, buildContextBundle, aiLineBlame, handlePushVibe,
  recoverQueues, agentChildren
};
