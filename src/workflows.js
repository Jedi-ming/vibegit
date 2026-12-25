'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const config = require('./config');
const store = require('./db');
const git = require('./git');
const { isolatedGitEnv } = require('./git-env');
const { now, id, run, tempDir, removeDir, HttpError, asBool } = require('./util');
const { parseYaml } = require('./yaml');

const MAX_CONCURRENCY = Math.max(1, Number(process.env.VIBEGIT_WORKFLOW_CONCURRENCY || 2) || 2);
const MAX_REPO_QUEUED = Math.max(1, Number(process.env.VIBEGIT_WORKFLOW_MAX_QUEUED || 100) || 100);
const LOG_LIMIT = 512 * 1024;
const LEASE_MS = 5 * 60 * 1000;

const active = new Set();
const cancelSet = new Set();
const runningProcs = new Map();
const runInputs = new Map();
let shuttingDown = false;
let pumping = false;
let pumpAgain = false;

function truncLog(s, max = LOG_LIMIT) {
  s = String(s || '');
  return s.length > max ? s.slice(s.length - max) : s;
}

function safeRemove(dir) {
  if (!dir) return;
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  catch { try { removeDir(dir); } catch {} }
}

function runUrl(repo, runId) {
  return `${config.BASE_URL}/?repo=${repo ? `${repo.owner_name}/${repo.name}` : ''}&workflow=${runId}`;
}

function updateCommitStatus(repoId, sha, context, state, description = '', targetUrl = '') {
  if (repoId && typeof repoId === 'object') repoId = repoId.id;
  store.run(
    "INSERT INTO commit_statuses(id,repo_id,sha,context,state,description,target_url,created_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(repo_id,sha,context) DO UPDATE SET state=excluded.state,description=excluded.description,target_url=CASE WHEN excluded.target_url!='' THEN excluded.target_url ELSE commit_statuses.target_url END,created_at=excluded.created_at",
    id('sts_'), repoId, sha, context, state, String(description || '').slice(0, 1000), targetUrl || '', now()
  );
}

function ensureCheckRun(rec) {
  let row = store.get('SELECT id FROM check_runs WHERE external_id=?', rec.id);
  if (row) return row.id;
  row = store.get('SELECT id FROM check_runs WHERE repo_id=? AND sha=? AND name=? AND (external_id IS NULL OR external_id=?) ORDER BY started_at DESC LIMIT 1', rec.repo_id, rec.sha, rec.workflow_name, rec.id);
  if (row) {
    store.run('UPDATE check_runs SET external_id=? WHERE id=?', rec.id, row.id);
    return row.id;
  }
  const cid = id('chk_');
  store.run('INSERT INTO check_runs(id,repo_id,sha,name,status,started_at,external_id) VALUES(?,?,?,?,?,?,?)', cid, rec.repo_id, rec.sha, rec.workflow_name, rec.status || 'queued', now(), rec.id);
  return cid;
}

function updateProgress(rec, status, conclusion, logs, description) {
  const checkId = ensureCheckRun(rec);
  const completed = status === 'completed';
  const t = now();
  store.run('UPDATE check_runs SET status=?, conclusion=?, details=?, started_at=COALESCE(started_at,?), completed_at=? WHERE id=?',
    status, conclusion || null, truncLog(logs, 20000), rec.started_at || t, completed ? t : null, checkId);
  const state = !completed ? 'pending' : (conclusion === 'success' ? 'success' : 'failure');
  const repo = store.get('SELECT * FROM repos WHERE id=?', rec.repo_id);
  updateCommitStatus(rec.repo_id, rec.sha, rec.workflow_name, state, description || (completed ? (conclusion === 'success' ? 'Passed' : (conclusion === 'cancelled' ? 'Cancelled' : 'Failed')) : 'Running'), runUrl(repo, rec.id));
}

function isCancelled(runId) {
  if (cancelSet.has(runId)) return true;
  const r = store.get('SELECT status, conclusion, cancel_requested FROM workflow_runs WHERE id=?', runId);
  if (!r) return true;
  return Number(r.cancel_requested) === 1 || (r.status === 'completed' && r.conclusion === 'cancelled');
}

function persistCancelled(runId, message = '\nCancelled.\n') {
  const rec = store.get('SELECT * FROM workflow_runs WHERE id=?', runId);
  if (!rec) return null;
  if (rec.status === 'completed' && rec.conclusion && rec.conclusion !== 'cancelled') return rec;
  const t = now();
  const logs = truncLog((rec.logs || '') + message);
  store.run("UPDATE workflow_runs SET status='completed', conclusion='cancelled', cancel_requested=1, completed_at=?, lease_until=NULL, logs=? WHERE id=?", t, logs, runId);
  const fresh = store.get('SELECT * FROM workflow_runs WHERE id=?', runId);
  updateProgress(fresh, 'completed', 'cancelled', logs, 'Cancelled');
  return fresh;
}

function killProcGroup(child) {
  if (!child || child.pid == null) return;
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  try { child.kill('SIGKILL'); } catch {}
}

function runShell(cmd, cwd, env, timeoutMs, runId, onChunk) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('/bin/sh', ['-c', cmd], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: 1, output: String(e.message || e) });
      return;
    }
    let set = runningProcs.get(runId);
    if (!set) { set = new Set(); runningProcs.set(runId, set); }
    set.add(child);
    let out = '';
    let outBytes = 0;
    let settled = false;
    let killTimer = null;
    const finish = (code, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      try { child.stdout.destroy(); } catch {}
      try { child.stderr.destroy(); } catch {}
      const s = runningProcs.get(runId);
      if (s) { s.delete(child); if (!s.size) runningProcs.delete(runId); }
      if (extra) out += extra;
      resolve({ code: code ?? 1, output: out.slice(-LOG_LIMIT) });
    };
    const append = (c) => {
      if (outBytes >= LOG_LIMIT) return;
      const remain = LOG_LIMIT - outBytes;
      const b = c.length > remain ? c.subarray(0, remain) : c;
      const piece = b.toString('utf8');
      out += piece;
      outBytes += b.length;
      if (onChunk) { try { onChunk(piece); } catch {} }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('error', (e) => finish(1, `\n${String(e.message || e)}\n`));
    child.on('close', (code) => finish(code == null ? 1 : code));
    const ms = Math.max(1, Number(timeoutMs) || config.WORKFLOW_TIMEOUT_MS || 600000);
    const timer = setTimeout(() => {
      killProcGroup(child);
      killTimer = setTimeout(() => finish(1, `\n[timeout after ${ms}ms]\n`), 250);
    }, ms);
    if (isCancelled(runId)) killProcGroup(child);
  });
}

function cancelRun(repoId, runId) {
  const rec = store.get('SELECT * FROM workflow_runs WHERE id=? AND repo_id=?', runId, repoId);
  if (!rec) return null;
  if (rec.status === 'completed' && rec.conclusion) return rec;
  cancelSet.add(runId);
  if (rec.status === 'queued') {
    const changed = store.run("UPDATE workflow_runs SET status='completed', conclusion='cancelled', cancel_requested=1, completed_at=?, lease_until=NULL WHERE id=? AND status='queued'", now(), runId);
    if (changed.changes) persistCancelled(runId, '\nCancelled while queued.\n');
    return store.get('SELECT * FROM workflow_runs WHERE id=?', runId);
  }
  store.run("UPDATE workflow_runs SET status='completed', conclusion='cancelled', cancel_requested=1, completed_at=?, lease_until=NULL WHERE id=?", now(), runId);
  persistCancelled(runId, '\nCancelled by user.\n');
  const procs = runningProcs.get(runId);
  if (procs) for (const child of procs) killProcGroup(child);
  return store.get('SELECT * FROM workflow_runs WHERE id=?', runId);
}

async function startRun(repo, { workflowPath, workflowName, sha, branch = '', event = 'workflow_dispatch', actor, payload = {}, inputs, dedupeKey = null } = {}) {
  if (!repo || !repo.id) throw new HttpError(400, '缺少仓库信息');
  if (!workflowPath || !sha) throw new HttpError(400, '缺少 workflowPath 或 sha');
  const wfName = workflowName || path.basename(String(workflowPath)).replace(/\.(ya?ml|json)$/, '');
  const dedupe = typeof dedupeKey === 'string' && dedupeKey.trim() ? dedupeKey.trim() : null;
  const runId = id('run_');
  const t = now();
  const triggeredBy = (actor && typeof actor === 'object' && actor.username) || (typeof actor === 'string' ? actor : '') || 'system';

  const row = store.transaction(() => {
    if (dedupe) {
      const existing = store.get('SELECT * FROM workflow_runs WHERE repo_id=? AND dedupe_key=?', repo.id, dedupe);
      if (existing) return existing;
    }
    const q = store.get("SELECT COUNT(*) AS n FROM workflow_runs WHERE repo_id=? AND status='queued'", repo.id);
    if (Number(q.n) >= MAX_REPO_QUEUED) throw new HttpError(429, `排队任务过多（上限 ${MAX_REPO_QUEUED}），请稍后重试`);
    store.run('INSERT INTO workflow_runs(id,repo_id,workflow_name,workflow_path,sha,branch,event,status,triggered_by,created_at,dedupe_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      runId, repo.id, wfName, workflowPath, sha, branch || '', event, 'queued', triggeredBy, t, dedupe);
    const cid = id('chk_');
    store.run('INSERT INTO check_runs(id,repo_id,sha,name,status,started_at,external_id) VALUES(?,?,?,?,?,?,?)', cid, repo.id, sha, wfName, 'queued', t, runId);
    updateCommitStatus(repo.id, sha, wfName, 'pending', 'Queued', runUrl(repo, runId));
    return store.get('SELECT * FROM workflow_runs WHERE id=?', runId);
  });

  if (inputs && typeof inputs === 'object') runInputs.set(row.id, inputs);
  else if (payload && payload.inputs && typeof payload.inputs === 'object') runInputs.set(row.id, payload.inputs);
  if (row.id === runId) processQueue();
  return row;
}

function processQueue() {
  if (shuttingDown) return;
  if (pumping) { pumpAgain = true; return; }
  pumping = true;
  try {
    do {
      pumpAgain = false;
      while (active.size < MAX_CONCURRENCY && !shuttingDown) {
        const candidates = store.all("SELECT id FROM workflow_runs WHERE status='queued' ORDER BY created_at ASC, rowid ASC LIMIT 50");
        let claimed = null;
        for (const c of candidates) {
          if (active.has(c.id) || cancelSet.has(c.id)) continue;
          const res = store.run("UPDATE workflow_runs SET status='in_progress', started_at=?, lease_until=?, attempts=COALESCE(attempts,0)+1 WHERE id=? AND status='queued' AND COALESCE(cancel_requested,0)=0",
            now(), new Date(Date.now() + LEASE_MS).toISOString(), c.id);
          if (res.changes === 1) { claimed = c.id; break; }
        }
        if (!claimed) break;
        active.add(claimed);
        executeRun(claimed).catch((e) => console.error('[workflow run]', e)).finally(() => {
          active.delete(claimed);
          processQueue();
        });
      }
    } while (pumpAgain && active.size < MAX_CONCURRENCY && !shuttingDown);
  } finally { pumping = false; }
}

function isInside(baseReal, targetReal) {
  const rel = path.relative(baseReal, targetReal);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function buildRunEnv(rec, repo, dir, runHome, tmpDir, emptyGitConfig, extraEnv) {
  const iso = isolatedGitEnv({}, { denyCredentialHelper: true });
  const gitSafe = {};
  for (const k of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_TERMINAL_PROMPT', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) {
    if (iso[k] !== undefined) gitSafe[k] = String(iso[k]);
  }
  gitSafe.GIT_CONFIG_GLOBAL = emptyGitConfig;
  gitSafe.GIT_CONFIG_SYSTEM = emptyGitConfig;
  gitSafe.HOME = runHome;

  const merged = {};
  for (const layer of extraEnv) {
    if (!layer || typeof layer !== 'object') continue;
    for (const [k, v] of Object.entries(layer)) {
      if (v !== undefined && v !== null) merged[k] = String(v);
    }
  }
  const branch = rec.branch || repo.default_branch || 'main';
  const ref = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
  const fixed = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: runHome,
    XDG_CONFIG_HOME: path.join(runHome, '.config'),
    TMPDIR: tmpDir,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    GITHUB_WORKSPACE: dir,
    GITHUB_SHA: rec.sha,
    GITHUB_REF: ref,
    GITHUB_REF_NAME: branch.replace(/^refs\/(heads|tags)\//, ''),
    GITHUB_REPOSITORY: `${repo.owner_name}/${repo.name}`,
    GITHUB_EVENT_NAME: rec.event,
    GITHUB_ACTOR: rec.triggered_by || 'system',
    RUNNER_ENVIRONMENT: 'vibegit',
    VIBEGIT_RUN_ID: rec.id,
    SSH_AUTH_SOCK: ''
  };
  return { ...merged, ...fixed, ...gitSafe };
}

// Unknown GitHub expressions are conservatively skipped (not executed) and logged.
function evalCondition(cond, failedBefore) {
  if (cond === undefined || cond === null || cond === '') return null;
  if (cond === false) return false;
  if (cond === true) return true;
  let s = String(cond).trim();
  if (s.startsWith('${{') && s.endsWith('}}')) s = s.slice(3, -2).trim();
  if (s === 'false' || s === 'False') return false;
  if (s === 'true' || s === 'True') return true;
  if (/^always\(\)$/i.test(s)) return true;
  if (/^failure\(\)$/i.test(s)) return Boolean(failedBefore);
  if (/^success\(\)$/i.test(s)) return !failedBefore;
  return false;
}

function truthyFlag(v) {
  if (asBool(v)) return true;
  return typeof v === 'string' && v.replace(/\s/g, '') === '${{true}}';
}

function dirSize(target) {
  const st = fs.lstatSync(target);
  if (st.isSymbolicLink()) return 0;
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const entry of fs.readdirSync(target)) total += dirSize(path.join(target, entry));
  return total;
}

function sanitizeArtifactName(name) {
  const clean = String(name || 'artifact').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 120);
  return clean || 'artifact';
}

async function executeRun(runId) {
  const rec = store.get('SELECT * FROM workflow_runs WHERE id=?', runId);
  if (!rec || rec.status !== 'in_progress') return;
  const repo = store.get('SELECT * FROM repos WHERE id=?', rec.repo_id);
  if (!repo) { store.run("UPDATE workflow_runs SET status='completed', conclusion='failure', completed_at=? WHERE id=?", now(), runId); return; }
  if (isCancelled(runId)) { persistCancelled(runId, '\nCancelled before execution.\n'); return; }

  ensureCheckRun(rec);
  updateProgress(store.get('SELECT * FROM workflow_runs WHERE id=?', runId), 'in_progress', null, rec.logs || '', 'Running');

  const dir = tempDir('vibegit-ci-');
  fs.chmodSync(dir, 0o700);
  const homeRoot = tempDir('vibegit-ci-home-');
  const runHome = path.join(homeRoot, 'home');
  const tmpDir = path.join(homeRoot, 'tmp');
  fs.mkdirSync(path.join(runHome, '.config'), { recursive: true, mode: 0o700 });
  fs.chmodSync(runHome, 0o700);
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const emptyGitConfig = path.join(homeRoot, 'empty-gitconfig');
  fs.writeFileSync(emptyGitConfig, '', { mode: 0o600 });

  let conclusion = 'success';
  let logs = `Workflow: ${rec.workflow_name}\nEvent: ${rec.event} Sha: ${rec.sha}\n`;
  const flushLogs = () => {
    try { store.run('UPDATE workflow_runs SET logs=?, lease_until=? WHERE id=? AND status=?', truncLog(logs), new Date(Date.now() + LEASE_MS).toISOString(), runId, 'in_progress'); } catch {}
  };

  try {
    const cl = await run('git', ['clone', '--no-checkout', git.repoDir(repo), dir], { allowError: true, timeout: 180000 });
    if (cl.code !== 0) throw new Error(`clone failed: ${cl.stderr || cl.stdout}`);
    const co = await run('git', ['-C', dir, 'checkout', '--detach', rec.sha], { allowError: true, timeout: 120000 });
    if (co.code !== 0) throw new Error(`checkout failed: ${co.stderr || co.stdout}`);

    if (isCancelled(runId)) throw Object.assign(new Error('cancelled'), { cancelled: true });
    const dirReal = fs.realpathSync(dir);
    const blob = await git.getBlob(repo, rec.sha, rec.workflow_path, { maxSize: 1024 * 1024 });
    const wf = rec.workflow_path.endsWith('.json') ? JSON.parse(blob.text) : parseYaml(blob.text);
    const jobs = wf && wf.jobs && typeof wf.jobs === 'object' && !Array.isArray(wf.jobs) ? Object.entries(wf.jobs) : [];
    if (!jobs.length) logs += 'No jobs defined.\n';
    const inputs = runInputs.get(runId) || {};
    const inputEnv = {};
    for (const [k, v] of Object.entries(inputs)) inputEnv[`INPUT_${k.toUpperCase().replace(/[^A-Z0-9_]/g, '_')}`] = v == null ? '' : (typeof v === 'object' ? JSON.stringify(v) : String(v));

    let anyJobFailed = false;
    for (const [jobKey, job] of jobs) {
      if (isCancelled(runId)) break;
      if (!job || typeof job !== 'object') continue;
      const jobIf = job.if;
      if (jobIf !== undefined && jobIf !== null) {
        const pass = evalCondition(jobIf, anyJobFailed);
        if (pass === false || (pass === null && anyJobFailed)) {
          logs += `\n== Job ${job.name || jobKey} skipped by if condition (unknown conditions default to skip). ==\n`;
          continue;
        }
      } else if (anyJobFailed) {
        logs += `\n== Job ${job.name || jobKey} skipped (previous job failed, no if: always()). ==\n`;
        continue;
      }

      logs += `\n== Job: ${job.name || jobKey} ==\n`;
      let jobFailed = false;
      const steps = Array.isArray(job.steps) ? job.steps : [];
      for (const step of steps) {
        if (isCancelled(runId)) break;
        if (!step || typeof step !== 'object') continue;
        const cond = evalCondition(step.if, jobFailed);
        const shouldRun = cond === null ? !jobFailed : cond;
        if (!shouldRun) {
          const why = (typeof step.if === 'string' && !/^(false|\$\{\{\s*false\s*\}\}|true|\$\{\{\s*true\s*\}\}|always\(\)|failure\(\)|success\(\))$/i.test(step.if.trim())) ? 'unsupported if condition (default skip)' : 'if condition';
          logs += `\n$ ${step.name || step.run || step.uses || 'step'} — Skipped by ${why}.\n`;
          continue;
        }
        const label = step.name || step.run || step.uses || 'step';
        logs += `\n$ ${label}\n`;
        let stepCode = 0;
        try {
          if (step.run !== undefined && step.run !== null && String(step.run) !== '') {
            const wdInput = step['working-directory'];
            const wdCandidate = wdInput ? path.resolve(dir, String(wdInput)) : dir;
            if (!fs.existsSync(wdCandidate) || !fs.statSync(wdCandidate).isDirectory()) throw new Error(`working-directory 目录不存在: ${wdInput}`);
            const wdReal = fs.realpathSync(wdCandidate);
            if (!isInside(dirReal, wdReal)) throw new Error(`working-directory 越界: ${wdInput}`);
            const env = buildRunEnv(rec, repo, dir, runHome, tmpDir, emptyGitConfig, [wf.env, job.env, step.env, inputEnv]);
            let lastLiveFlush = 0;
            const onChunk = () => {
              const t = Date.now();
              if (t - lastLiveFlush < 150) return;
              lastLiveFlush = t;
              try { store.run("UPDATE workflow_runs SET logs=? WHERE id=? AND status='in_progress'", (logs + stepOutPending).slice(-512000), runId); } catch {}
            };
            let stepOutPending = '';
            const flushChunk = (piece) => { stepOutPending += piece; onChunk(); };
            try { store.run("UPDATE workflow_runs SET logs=? WHERE id=? AND status='in_progress'", logs.slice(-512000), runId); } catch {}
            const r = await runShell(String(step.run), wdReal, env, config.WORKFLOW_TIMEOUT_MS, runId, flushChunk);
            logs += r.output;
            logs += `\n[exit ${r.code}]\n`;
            stepCode = r.code;
          } else if (step.uses && String(step.uses).startsWith('actions/upload-artifact')) {
            const srcInput = String(step.with?.path || '.');
            const source = path.resolve(dir, srcInput);
            if (!fs.existsSync(source)) throw new Error(`artifact path 不存在: ${srcInput}`);
            const srcReal = fs.realpathSync(source);
            if (!isInside(dirReal, srcReal)) throw new Error(`artifact path 越界: ${srcInput}`);
            const artifactId = id('art_');
            const destDir = path.join(config.ARTIFACTS_DIR, runId, artifactId);
            fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
            const baseName = path.basename(srcReal) || 'artifact';
            const dest = path.join(destDir, baseName);
            if (!isInside(destDir, path.resolve(dest))) throw new Error('artifact 目标路径越界');
            fs.cpSync(srcReal, dest, { recursive: true, dereference: false });
            const size = dirSize(dest);
            store.run('INSERT INTO workflow_artifacts(id,run_id,name,path,size,created_at) VALUES(?,?,?,?,?,?)',
              artifactId, runId, sanitizeArtifactName(step.with?.name || baseName), dest, size, now());
            logs += `Artifact uploaded (${size} bytes).\n`;
          } else if (step.uses) {
            logs += `Action ${step.uses} 未在内置 Runner 中执行（支持 run 步骤与 upload-artifact）。\n`;
          }
        } catch (stepErr) {
          logs += `\nStep error: ${stepErr.message || stepErr}\n`;
          stepCode = 1;
        }
        if (stepCode !== 0 && !truthyFlag(step['continue-on-error'])) {
          jobFailed = true;
          if (!isCancelled(runId)) { conclusion = 'failure'; }
        }
        flushLogs();
      }
      if (jobFailed) {
        const jobAllowedFailure = truthyFlag(job['continue-on-error']);
        if (!jobAllowedFailure) anyJobFailed = true;
      }
      flushLogs();
    }
    conclusion = anyJobFailed ? 'failure' : conclusion;
  } catch (e) {
    if (e && e.cancelled) logs += '\nCancelled.\n';
    else { conclusion = 'failure'; logs += `\nRunner error: ${e.stack || e.message}\n`; }
  } finally {
    safeRemove(dir);
    safeRemove(homeRoot);
    runInputs.delete(runId);
  }

  const done = now();
  try {
    const current = store.get('SELECT status, conclusion, cancel_requested FROM workflow_runs WHERE id=?', runId);
    if (cancelSet.has(runId) || Number(current?.cancel_requested) === 1 || (current?.status === 'completed' && current?.conclusion === 'cancelled')) {
      cancelSet.delete(runId);
      persistCancelled(runId, '');
      return;
    }
    logs = truncLog(logs);
    store.run("UPDATE workflow_runs SET status='completed', conclusion=?, logs=?, completed_at=?, lease_until=NULL WHERE id=? AND status='in_progress'", conclusion, logs, done, runId);
    const fresh = store.get('SELECT * FROM workflow_runs WHERE id=?', runId);
    if (fresh.status === 'completed' && fresh.conclusion === 'cancelled') return;
    updateProgress(fresh, 'completed', conclusion, logs, conclusion === 'success' ? 'Passed' : 'Failed');
    cancelSet.delete(runId);
  } catch (e) { console.warn(`[workflow] 写回运行结果失败 ${runId}: ${e.message}`); }
}

function globBranchMatch(pattern, branch) {
  if (pattern === '*' || pattern === '**') return true;
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') { re += '.*'; i++; }
      else re += '[^/]*';
    } else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  try { return new RegExp(`^${re}$`).test(branch); } catch { return pattern === branch; }
}

function eventMatches(workflow, event, payload = {}) {
  const doc = workflow && workflow.doc ? workflow.doc : workflow;
  if (!doc) return false;
  const on = doc.on !== undefined ? doc.on : doc.true;
  if (!on) return false;
  if (typeof on === 'string') return on === event;
  if (Array.isArray(on)) return on.includes(event);
  if (typeof on !== 'object') return false;
  if (!Object.prototype.hasOwnProperty.call(on, event)) return false;
  const cfg = on[event];
  if (!cfg || typeof cfg !== 'object') return true;

  const isPr = event === 'pull_request' || event === 'pull_request_target';
  const branch = isPr
    ? (payload.pull_request?.base?.ref || payload.pull_request?.base_branch || payload.base_branch || payload.branch || '')
    : (payload.branch || (typeof payload.ref === 'string' ? payload.ref.replace(/^refs\/heads\//, '') : '') || payload.head_branch || '');

  const branches = cfg.branches ? (Array.isArray(cfg.branches) ? cfg.branches : [cfg.branches]) : null;
  if (branches && branches.length) {
    if (!branch) return false;
    if (!branches.some((p) => globBranchMatch(String(p), branch))) return false;
  }
  const ignored = cfg['branches-ignore'] ? (Array.isArray(cfg['branches-ignore']) ? cfg['branches-ignore'] : [cfg['branches-ignore']]) : null;
  if (ignored && ignored.length && branch && ignored.some((p) => globBranchMatch(String(p), branch))) return false;
  return true;
}

async function listWorkflows(repo, ref = null) {
  ref = ref || repo.default_branch;
  let tree;
  try { tree = await git.listTree(repo, ref, '', true); }
  catch (e) { console.warn(`[workflow] 列出工作流失败 (${ref}): ${e.message}`); return []; }
  const paths = tree
    .filter((e) => e.type === 'file' && (e.path.startsWith('.github/workflows/') || e.path.startsWith('.vibe/workflows/')) && /\.(ya?ml|json)$/.test(e.path))
    .map((e) => e.path);
  const out = [];
  for (const p of paths) {
    try {
      const blob = await git.getBlob(repo, ref, p, { maxSize: 1024 * 1024 });
      const doc = p.endsWith('.json') ? JSON.parse(blob.text) : parseYaml(blob.text);
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('工作流内容不是有效对象');
      const on = doc.on !== undefined ? doc.on : doc.true;
      let triggers = [];
      if (typeof on === 'string') triggers = [on];
      else if (Array.isArray(on)) triggers = on.filter((x) => typeof x === 'string');
      else if (on && typeof on === 'object') triggers = Object.keys(on);
      out.push({ name: doc.name || path.basename(p).replace(/\.(ya?ml|json)$/, ''), path: p, state: 'active', triggers, doc });
    } catch (e) {
      console.warn(`[workflow] 工作流解析失败 ${p}: ${e.message}`);
      out.push({ name: path.basename(p).replace(/\.(ya?ml|json)$/, ''), path: p, state: 'error', error: e.message, triggers: [], doc: null });
    }
  }
  return out;
}

async function onEvent(repo, event, payload = {}, actor) {
  const rawSha = payload.sha || payload.head_sha || payload.after || payload.pull_request?.head_sha || payload.pull_request?.head?.sha;
  if (!rawSha || rawSha === git.ZERO || typeof rawSha !== 'string' || !/^[0-9a-f]{7,40}$/i.test(rawSha)) return [];
  const vr = await git.git(repo, ['rev-parse', '--verify', `${rawSha}^{commit}`], { allowError: true });
  if (vr.code !== 0) return [];
  const sha = vr.stdout.trim();
  const branch = event === 'pull_request' || event === 'pull_request_target'
    ? (payload.pull_request?.head?.ref || payload.head_branch || payload.branch || '')
    : (payload.branch || (typeof payload.ref === 'string' ? payload.ref.replace(/^refs\/heads\//, '') : '') || repo.default_branch);

  const workflows = await listWorkflows(repo, sha);
  const started = [];
  for (const wf of workflows) {
    if (wf.error || !eventMatches(wf, event, { ...payload, branch })) continue;
    if (event === 'push' && branch) {
      const oldQueued = store.all("SELECT * FROM workflow_runs WHERE repo_id=? AND workflow_path=? AND branch=? AND status='queued'", repo.id, wf.path, branch);
      for (const old of oldQueued) {
        cancelSet.add(old.id);
        store.run("UPDATE workflow_runs SET status='completed', conclusion='cancelled', cancel_requested=1, completed_at=? WHERE id=? AND status='queued'", now(), old.id);
        const fresh = store.get('SELECT * FROM workflow_runs WHERE id=?', old.id);
        updateProgress(fresh, 'completed', 'cancelled', fresh.logs, 'Cancelled: superseded by newer push');
      }
    }
    try {
      const rec = await startRun(repo, { workflowPath: wf.path, workflowName: wf.name, sha, branch, event, actor, payload, inputs: payload.inputs });
      started.push(rec);
    } catch (e) {
      console.warn(`[workflow] 触发失败 ${wf.path}: ${e.message}`);
    }
  }
  return started;
}

async function workflowDispatch(repo, workflowRef, opts = {}, actor) {
  let ref, inputs = {}, realActor = actor;
  const looksLegacyActor4 = arguments.length >= 4 && opts && typeof opts === 'object' && !('ref' in opts) && !('inputs' in opts) && ('username' in opts || 'branch' in opts || 'id' in opts) && actor !== undefined && (actor === null || typeof actor !== 'string' || !actor);
  if (looksLegacyActor4 || (arguments.length >= 4 && opts && typeof opts === 'object' && ('branch' in opts || 'username' in opts) && !('ref' in opts) && !('inputs' in opts))) {
    realActor = opts;
    ref = opts.ref || opts.branch;
    inputs = actor && typeof actor === 'object' ? actor : {};
  } else if (opts && typeof opts === 'object') {
    if (actor === undefined && ('username' in opts || 'id' in opts) && !('ref' in opts) && !('inputs' in opts)) {
      realActor = opts;
      ref = opts.branch;
    } else {
      ref = opts.ref;
      inputs = opts.inputs && typeof opts.inputs === 'object' ? opts.inputs : {};
    }
  } else if (typeof opts === 'string') {
    ref = opts;
  }
  if (ref !== undefined && (typeof ref !== 'string' || !ref.trim())) ref = undefined;
  ref = ref || repo.default_branch;
  const sha = await git.resolveCommit(repo, ref);
  const workflows = await listWorkflows(repo, sha);
  const wf = workflows.find((w) => w.path === workflowRef || w.name === workflowRef || path.basename(w.path) === workflowRef || path.basename(w.path).replace(/\.(ya?ml|json)$/, '') === workflowRef);
  if (!wf) throw new HttpError(404, `工作流不存在: ${workflowRef}`);
  if (wf.error || !wf.doc) throw new HttpError(400, `工作流解析失败: ${wf.error || '无效格式'}`);
  if (!eventMatches(wf, 'workflow_dispatch', {})) throw new Error('该工作流未启用 workflow_dispatch');
  const branch = String(ref).replace(/^refs\/heads\//, '');
  return startRun(repo, { workflowPath: wf.path, workflowName: wf.name, sha, branch, event: 'workflow_dispatch', actor: realActor, inputs });
}

async function recoverRuns() {
  shuttingDown = false;
  const stuck = store.all("SELECT * FROM workflow_runs WHERE status='in_progress'");
  for (const rec of stuck) {
    const t = now();
    store.run("UPDATE workflow_runs SET status='completed', conclusion='cancelled', lease_until=NULL, completed_at=?, logs=COALESCE(logs,'')||? WHERE id=?", t, '\nInterrupted by server restart.\n', rec.id);
    const fresh = store.get('SELECT * FROM workflow_runs WHERE id=?', rec.id);
    updateProgress(fresh, 'completed', 'cancelled', fresh.logs, 'Cancelled: server restart');
  }
  processQueue();
  return stuck.length;
}

function getArtifact(repoId, artifactId) {
  if (repoId && typeof repoId === 'object') repoId = repoId.id;
  const row = store.get('SELECT a.* FROM workflow_artifacts a JOIN workflow_runs r ON r.id=a.run_id WHERE a.id=? AND r.repo_id=?', artifactId, repoId);
  if (!row) return null;
  const root = path.resolve(config.ARTIFACTS_DIR, row.run_id);
  const target = path.resolve(String(row.path || ''));
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return row;
}

async function shutdownRunner() {
  shuttingDown = true;
  for (const runId of active) cancelSet.add(runId);
  for (const [, set] of runningProcs) for (const child of set) killProcGroup(child);
  const deadline = Date.now() + 3000;
  while (active.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  return { stopped: true, remaining: active.size };
}

module.exports = {
  parseYaml,
  listWorkflows,
  startRun,
  onEvent,
  workflowDispatch,
  updateCommitStatus,
  recoverRuns,
  cancelRun,
  getArtifact,
  shutdownRunner,
  processQueue,
  processPending: processQueue,
  eventMatches
};
