'use strict';
const fs = require('node:fs');
const path = require('node:path');
const store = require('./db');
const git = require('./git');
const vibe = require('./vibe');
const workflows = require('./workflows');
const config = require('./config');
const { HttpError, now } = require('./util');
const { loadRepo } = require('./serializers');
const { requireUser, requireRepo, repoAccess } = require('./auth');

const MAX_EVENT_CONTENT_BYTES = 200 * 1024;
function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function sessionFor(repo, sid) { const s = store.get('SELECT * FROM vibe_sessions WHERE id=? AND repo_id=?', sid, repo.id); if (!s) throw new HttpError(404, 'Vibe 会话不存在'); return s; }
function writeRepo(ctx) { requireUser(ctx.req, 'repo:write'); return loadRepo(ctx.params, ctx.req.user, 'write'); }
function workflowWriteRepo(ctx) {
  const u = requireUser(ctx.req, 'workflow:write');
  const repo = store.get('SELECT * FROM repos WHERE lower(owner_name)=lower(?) AND lower(name)=lower(?)', ctx.params.owner, ctx.params.repo);
  if (!repo || repo.status === 'deleting') throw new HttpError(404, '仓库不存在');
  if (repo.archived) throw new HttpError(423, '仓库已归档');
  if (!['write', 'maintain', 'admin', 'owner'].includes(repoAccess(repo, u))) throw new HttpError(403, '没有该仓库的写权限');
  return repo;
}
function sendArtifact(ctx, repo, artifactId) {
  requireUser(ctx.req, 'repo:read');
  requireRepo(repo, ctx.req.user, 'read');
  if (typeof workflows.getArtifact !== 'function') throw new HttpError(404, '产物服务不可用');
  return Promise.resolve(workflows.getArtifact(repo.id, artifactId)).then((artifact) => {
    if (!artifact) throw new HttpError(404, '产物不存在');
    const filePath = typeof artifact === 'string' ? artifact : artifact.path;
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) throw new HttpError(404, '产物文件不存在');
    const real = fs.realpathSync(filePath);
    const root = fs.realpathSync(config.ARTIFACTS_DIR);
    if (real !== root && !real.startsWith(root + path.sep)) throw new HttpError(403, '产物路径无效');
    const buf = fs.readFileSync(real);
    const name = String(artifact.name || path.basename(real)).replace(/[\r\n"\\/]/g, '_');
    ctx.res.writeHead(200, { 'Content-Type': artifact.content_type || 'application/octet-stream', 'Content-Length': buf.length, 'Content-Disposition': `attachment; filename="${name}"` });
    ctx.res.end(buf);
    return { handled: true };
  });
}

function register(router) {
  router.add('GET', '/api/v1/repos/:owner/:repo/vibe/sessions', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const rows0 = store.all('SELECT * FROM vibe_sessions WHERE repo_id=? ORDER BY updated_at DESC LIMIT 200', repo.id);
    const rows = ctx.query.status ? rows0.filter((s) => s.status === ctx.query.status) : rows0;
    return rows.map(vibe.sessionJson);
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/sessions', async (ctx) => {
    const repo = writeRepo(ctx);
    if (ctx.body.metadata !== undefined && !isPlainObject(ctx.body.metadata)) throw new HttpError(400, 'metadata 必须是普通对象');
    return { status: 201, body: await vibe.createSession(repo, ctx.req.user, ctx.body) };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/vibe/sessions/:sessionId', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); return vibe.replaySession(repo, sessionFor(repo, ctx.params.sessionId).id); });
  router.add('PATCH', '/api/v1/repos/:owner/:repo/vibe/sessions/:sessionId', (ctx) => {
    const repo = writeRepo(ctx); const s = sessionFor(repo, ctx.params.sessionId); const b = ctx.body;
    if (b.metadata !== undefined && !isPlainObject(b.metadata)) throw new HttpError(400, 'metadata 必须是普通对象');
    store.run('UPDATE vibe_sessions SET name=COALESCE(?,name), status=COALESCE(?,status), goal=COALESCE(?,goal), spec=COALESCE(?,spec), model=COALESCE(?,model), metadata=COALESCE(?,metadata), updated_at=? WHERE id=?', b.name || null, b.status || null, b.goal ?? null, b.spec ?? null, b.model || null, b.metadata ? JSON.stringify({ ...JSON.parse(s.metadata || '{}'), ...b.metadata }) : null, now(), s.id);
    return vibe.sessionJson(store.get('SELECT * FROM vibe_sessions WHERE id=?', s.id));
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/sessions/:sessionId/events', (ctx) => {
    const repo = writeRepo(ctx); sessionFor(repo, ctx.params.sessionId);
    if (ctx.body.content === undefined && !ctx.body.type) throw new HttpError(400, '事件内容为空');
    if (Buffer.byteLength(String(ctx.body.content ?? ''), 'utf8') > MAX_EVENT_CONTENT_BYTES) throw new HttpError(413, '事件 content 超过 200KB 上限');
    if (ctx.body.metadata !== undefined && !isPlainObject(ctx.body.metadata)) throw new HttpError(400, 'metadata 必须是普通对象');
    const e = vibe.addEvent(ctx.params.sessionId, ctx.body);
    for (const text of [ctx.body.content, JSON.stringify(ctx.body.metadata || {})]) { const r = vibe.scanText(String(text || ''), ctx.body.type || 'event'); if (r.blocked || r.findings.length) e.scan = r; }
    return { status: 201, body: e };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/vibe/sessions/:sessionId/events', (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); sessionFor(repo, ctx.params.sessionId); return store.all('SELECT * FROM vibe_events WHERE session_id=? ORDER BY seq', ctx.params.sessionId).map(vibe.eventJson); });
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/sessions/:sessionId/fork', async (ctx) => {
    const repo = writeRepo(ctx); sessionFor(repo, ctx.params.sessionId);
    return { status: 201, body: await vibe.forkSession(repo, ctx.params.sessionId, ctx.req.user, ctx.body) };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/vibe/sessions/:sessionId/context', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); sessionFor(repo, ctx.params.sessionId); return vibe.buildContextBundle(repo, { ...ctx.query, session_id: ctx.params.sessionId, paths: ctx.query.paths ? String(ctx.query.paths).split(',') : undefined }); });
  router.add('GET', '/api/v1/repos/:owner/:repo/vibe/sessions/:sessionId/stats', async (ctx) => { const repo = loadRepo(ctx.params, ctx.req.user); sessionFor(repo, ctx.params.sessionId); return vibe.sessionStats(repo, ctx.params.sessionId); });

  router.add('GET', '/api/v1/repos/:owner/:repo/vibe/checkpoints', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); let rows = store.all('SELECT * FROM checkpoints WHERE repo_id=? ORDER BY created_at DESC LIMIT 300', repo.id);
    if (ctx.query.session_id) rows = rows.filter((r) => r.session_id === ctx.query.session_id);
    return rows.map(vibe.checkpointJson);
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/checkpoints', async (ctx) => {
    const repo = writeRepo(ctx);
    const cp = await vibe.createCheckpoint(repo, ctx.req.user, ctx.body);
    return { status: 201, body: cp };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/vibe/checkpoints/:checkpointId/diff', async (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const cp = store.get('SELECT * FROM checkpoints WHERE id=? AND repo_id=?', ctx.params.checkpointId, repo.id); if (!cp) throw new HttpError(404, '检查点不存在');
    return git.diffCommits(repo, cp.parent_sha || `${cp.commit_sha}^`, cp.commit_sha);
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/checkpoints/:checkpointId/restore', async (ctx) => {
    const repo = writeRepo(ctx);
    const result = await vibe.restoreCheckpoint(repo, ctx.params.checkpointId, ctx.req.user, ctx.body || {});
    return { ...result, warning: result.safety_branch ? `原分支状态已保存到分支 ${result.safety_branch}` : null };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/checkpoints/:checkpointId/rewind', async (ctx) => {
    const repo = writeRepo(ctx);
    return vibe.restoreCheckpoint(repo, ctx.params.checkpointId, ctx.req.user, { ...(ctx.body || {}), mode: ctx.body?.mode || 'branch' });
  });

  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/provenance', async (ctx) => {
    const repo = writeRepo(ctx);
    return { status: 201, body: await vibe.recordProvenance(repo, ctx.body.commit_sha, ctx.body) };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/vibe/provenance', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); return store.all('SELECT * FROM provenance WHERE repo_id=? ORDER BY created_at DESC LIMIT 500', repo.id).map((r) => ({ ...r, files: JSON.parse(r.files || '[]') }));
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/risk-scan', async (ctx) => {
    requireUser(ctx.req, 'repo:read');
    const repo = loadRepo(ctx.params, ctx.req.user);
    if (ctx.body.text !== undefined) return vibe.scanText(ctx.body.text);
    if (ctx.body.patch !== undefined) return vibe.scanPatch(ctx.body.patch, ctx.body.files || []);
    const base = ctx.body.base || repo.default_branch; const head = ctx.body.head || repo.default_branch;
    const d = await git.diffCommits(repo, base, head); return { ...vibe.scanPatch(d.patch, d.files), base, head };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/context', async (ctx) => { requireUser(ctx.req, 'repo:read'); return vibe.buildContextBundle(loadRepo(ctx.params, ctx.req.user), ctx.body); });

  router.add('GET', '/api/v1/repos/:owner/:repo/vibe/agents', (ctx) => store.all('SELECT * FROM agents WHERE repo_id=? ORDER BY created_at DESC', loadRepo(ctx.params, ctx.req.user).id).map(vibe.agentJson));
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/agents', async (ctx) => {
    const repo = writeRepo(ctx);
    if (ctx.body && typeof ctx.body.command === 'string' && ctx.body.command.trim()) {
      loadRepo(ctx.params, ctx.req.user, 'admin');
    }
    return { status: 201, body: await vibe.spawnAgent(repo, ctx.req.user, ctx.body) };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/vibe/agents/:agentId/diff', async (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const a = store.get('SELECT * FROM agents WHERE id=? AND repo_id=?', ctx.params.agentId, repo.id); if (!a) throw new HttpError(404, '智能体不存在');
    const synced = await vibe.syncAgentWorktree(repo, a.id, { commit: false });
    return { agent: synced, ...(await git.compare(repo, a.base_sha, synced.head_sha)) };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/agents/:agentId/sync', async (ctx) => {
    const repo = writeRepo(ctx); return vibe.syncAgentWorktree(repo, ctx.params.agentId, ctx.body || {});
  });
  router.add('DELETE', '/api/v1/repos/:owner/:repo/vibe/agents/:agentId', async (ctx) => { const repo = writeRepo(ctx); await vibe.removeAgent(repo, ctx.params.agentId); return { ok: true }; });

  router.add('GET', '/api/v1/repos/:owner/:repo/vibe/merge-queue', (ctx) => store.all('SELECT * FROM merge_queue WHERE repo_id=? ORDER BY position, created_at', loadRepo(ctx.params, ctx.req.user).id).map(vibe.mergeQueueJson));
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/merge-queue', async (ctx) => {
    const repo = writeRepo(ctx); const item = await vibe.enqueueMerge(repo, ctx.body, ctx.req.user); setImmediate(() => vibe.processMergeQueue(repo.id).catch((e) => console.error('[merge queue]', e))); return { status: 201, body: item };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/vibe/merge-queue/process', async (ctx) => vibe.processMergeQueue(writeRepo(ctx).id));
  router.add('DELETE', '/api/v1/repos/:owner/:repo/vibe/merge-queue/:itemId', (ctx) => { const repo = writeRepo(ctx); store.run('DELETE FROM merge_queue WHERE id=? AND repo_id=?', ctx.params.itemId, repo.id); return { ok: true }; });

  router.add('GET', '/api/v1/repos/:owner/:repo/workflows', async (ctx) => ({ workflows: await workflows.listWorkflows(loadRepo(ctx.params, ctx.req.user)) }));
  router.add('POST', '/api/v1/repos/:owner/:repo/workflows/:workflowRef/dispatch', async (ctx) => {
    const repo = workflowWriteRepo(ctx);
    try {
      return { status: 201, body: await workflows.workflowDispatch(repo, ctx.params.workflowRef, { ref: ctx.body.ref || repo.default_branch, inputs: ctx.body.inputs || {} }, ctx.req.user) };
    } catch (e) { if (e.status) throw e; throw new HttpError(400, e.message); }
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/workflow-runs', (ctx) => store.all('SELECT id,workflow_name,workflow_path,sha,branch,event,status,conclusion,triggered_by,created_at,started_at,completed_at FROM workflow_runs WHERE repo_id=? ORDER BY created_at DESC LIMIT 100', loadRepo(ctx.params, ctx.req.user).id));
  router.add('GET', '/api/v1/repos/:owner/:repo/workflow-runs/:runId', (ctx) => {
    const repo = loadRepo(ctx.params, ctx.req.user); const r = store.get('SELECT * FROM workflow_runs WHERE id=? AND repo_id=?', ctx.params.runId, repo.id); if (!r) throw new HttpError(404, '运行记录不存在');
    return { ...r, artifacts: store.all('SELECT id,name,size,created_at FROM workflow_artifacts WHERE run_id=?', r.id) };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/workflow-runs/:runId/rerun', async (ctx) => {
    const repo = workflowWriteRepo(ctx); const r = store.get('SELECT * FROM workflow_runs WHERE id=? AND repo_id=?', ctx.params.runId, repo.id); if (!r) throw new HttpError(404, '运行记录不存在');
    return { status: 201, body: await workflows.startRun(repo, { workflowPath: r.workflow_path, workflowName: r.workflow_name, sha: r.sha, branch: r.branch, event: 'workflow_dispatch', actor: ctx.req.user }) };
  });
  router.add('POST', '/api/v1/repos/:owner/:repo/workflow-runs/:runId/cancel', async (ctx) => {
    const repo = workflowWriteRepo(ctx);
    if (typeof workflows.cancelRun !== 'function') throw new HttpError(404, '工作流取消服务不可用');
    await workflows.cancelRun(repo.id, ctx.params.runId);
    return { ok: true };
  });
  router.add('GET', '/api/v1/repos/:owner/:repo/workflow-artifacts/:artifactId', (ctx) => sendArtifact(ctx, loadRepo(ctx.params, ctx.req.user), ctx.params.artifactId));
  router.add('GET', '/api/v1/workflow-artifacts/:artifactId', (ctx) => {
    requireUser(ctx.req, 'repo:read');
    const row = store.get('SELECT a.id, r.repo_id, p.owner_name, p.name FROM workflow_artifacts a JOIN workflow_runs r ON r.id=a.run_id JOIN repos p ON p.id=r.repo_id WHERE a.id=?', ctx.params.artifactId);
    if (!row) throw new HttpError(404, '产物不存在');
    return sendArtifact(ctx, loadRepo({ owner: row.owner_name, repo: row.name }, ctx.req.user), ctx.params.artifactId);
  });
}
module.exports = { register };
