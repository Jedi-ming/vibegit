'use strict';
const crypto = require('node:crypto');
const { api, localGit, detectRepoSlug } = require('./client');

const MAX_FRAME = 16 * 1024 * 1024;
const MAX_HEADER = 64 * 1024;
const COMMON_PROPERTIES = { repo: { type: 'string' } };

const TOOLS = [
  ['vibe_list_sessions', '列出当前仓库的 AI 编程会话', { status: { type: 'string' } }, async (a, slug) => api('GET', `/api/v1/repos/${slug}/vibe/sessions${a.status ? `?status=${encodeURIComponent(a.status)}` : ''}`), []],
  ['vibe_create_session', '创建 Vibe Coding 会话并关联目标、规范与 Agent', { name: { type: 'string' }, goal: { type: 'string' }, spec: { type: 'string' }, agent: { type: 'string' }, model: { type: 'string' }, base_branch: { type: 'string' } }, async (a, slug) => api('POST', `/api/v1/repos/${slug}/vibe/sessions`, a), []],
  ['vibe_log_event', '记录提示词、计划、工具调用、决策等会话事件', { session_id: { type: 'string' }, type: { type: 'string' }, role: { type: 'string' }, content: { type: 'string' }, metadata: { type: 'object' } }, async (a, slug) => api('POST', `/api/v1/repos/${slug}/vibe/sessions/${encodeURIComponent(a.session_id)}/events`, a), ['session_id', 'content']],
  ['vibe_list_checkpoints', '列出可恢复的检查点', { session_id: { type: 'string' } }, async (a, slug) => api('GET', `/api/v1/repos/${slug}/vibe/checkpoints${a.session_id ? `?session_id=${encodeURIComponent(a.session_id)}` : ''}`), []],
  ['vibe_create_checkpoint', '创建不移动当前分支的 Git 检查点；local=true 时在本地仓库生成脏工作区快照', { session_id: { type: 'string' }, label: { type: 'string' }, branch: { type: 'string' }, files: { type: 'array' }, local: { type: 'boolean' } }, async (a, slug) => {
    if (a.local === true || (!a.files && process.env.VIBEGIT_LOCAL_CHECKPOINT === '1')) return localCheckpoint(a);
    return api('POST', `/api/v1/repos/${slug}/vibe/checkpoints`, a);
  }, []],
  ['vibe_restore_checkpoint', '在远端恢复检查点并自动保存原状态到远端安全分支（不修改本地工作区）', { checkpoint_id: { type: 'string' }, target_branch: { type: 'string' }, mode: { type: 'string', enum: ['branch', 'new-branch'] } }, async (a, slug) => {
    const r = await api('POST', `/api/v1/repos/${slug}/vibe/checkpoints/${encodeURIComponent(a.checkpoint_id)}/restore`, a);
    const branch = r.branch || a.target_branch || '';
    return { ...r, local_workspace_updated: false, message: `远端分支 ${branch} 已恢复到提交 ${r.sha}（原状态保存在安全分支 ${r.safety_branch || '无'}）。本地工作区未做改动，请先运行 git fetch origin，再切换到分支 ${branch}（如 git switch ${branch} 或 git switch -C ${branch} origin/${branch}）同步本地代码。` };
  }, ['checkpoint_id']],
  ['repo_read_file', '读取仓库指定引用下的文件内容', { path: { type: 'string' }, ref: { type: 'string' } }, async (a, slug) => api('GET', `/api/v1/repos/${slug}/git/blob?path=${encodeURIComponent(a.path || '')}&ref=${encodeURIComponent(a.ref || '')}`), ['path']],
  ['repo_tree', '列出仓库文件树', { ref: { type: 'string' }, recursive: { type: 'boolean' } }, async (a, slug) => api('GET', `/api/v1/repos/${slug}/git/trees?ref=${encodeURIComponent(a.ref || '')}&recursive=${a.recursive ? '1' : '0'}`), []],
  ['repo_search', '在仓库代码中搜索字符串', { q: { type: 'string' }, ref: { type: 'string' } }, async (a, slug) => api('GET', `/api/v1/repos/${slug}/search/code?q=${encodeURIComponent(a.q || '')}&ref=${encodeURIComponent(a.ref || '')}`), ['q']],
  ['repo_diff', '比较两个分支或提交并返回补丁', { base: { type: 'string' }, head: { type: 'string' } }, async (a, slug) => api('GET', `/api/v1/repos/${slug}/diff?base=${encodeURIComponent(a.base || '')}&head=${encodeURIComponent(a.head || '')}`), []],
  ['vibe_scan_risk', '扫描提示文本、补丁或两个引用间变更的密钥泄漏与危险命令', { text: { type: 'string' }, base: { type: 'string' }, head: { type: 'string' } }, async (a, slug) => {
    if (a.text && !a.base) {
      try { return await api('POST', `/api/v1/repos/${slug}/vibe/risk-scan`, { text: a.text }); } catch { return scanLocalOrText(a); }
    }
    if (slug) return api('POST', `/api/v1/repos/${slug}/vibe/risk-scan`, a);
    return scanLocalOrText(a);
  }, []],
  ['repo_context_bundle', '生成供 LLM 阅读的仓库代码与上下文包', { session_id: { type: 'string' }, paths: { type: 'array' }, max_bytes: { type: 'number' } }, async (a, slug) => api('POST', `/api/v1/repos/${slug}/vibe/context`, a), []],
  ['pr_list', '列出 Pull Request', { state: { type: 'string' } }, async (a, slug) => api('GET', `/api/v1/repos/${slug}/pulls?state=${encodeURIComponent(a.state || 'open')}`), []],
  ['pr_create', '创建 Pull Request', { title: { type: 'string' }, body: { type: 'string' }, head: { type: 'string' }, base: { type: 'string' }, draft: { type: 'boolean' } }, async (a, slug) => api('POST', `/api/v1/repos/${slug}/pulls`, a), ['title', 'head']],
  ['pr_merge', '合并 Pull Request（自动执行分支保护门禁）', { number: { type: 'number' }, merge_method: { type: 'string', enum: ['merge', 'squash', 'rebase'] } }, async (a, slug) => api('PUT', `/api/v1/repos/${slug}/pulls/${a.number}/merge`, a), ['number']],
  ['merge_queue_enqueue', '把分支或 PR 加入串行合并队列', { branch: { type: 'string' }, pull_number: { type: 'number' }, method: { type: 'string' } }, async (a, slug) => api('POST', `/api/v1/repos/${slug}/vibe/merge-queue`, a), []]
];

function localCheckpoint(a = {}) {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vg-mcp-index-'));
  try {
    const env = { GIT_INDEX_FILE: path.join(dir, 'index') };
    const headR = localGit(['rev-parse', '--verify', 'HEAD'], { allowError: true });
    const head = headR.code === 0 ? headR.stdout.trim() : '';
    localGit(head ? ['read-tree', head] : ['read-tree', '--empty'], { env });
    localGit(['add', '-A'], { env });
    const tree = localGit(['write-tree'], { env }).stdout.trim();
    const trailer = a.session_id ? `\n\nVibe-Session: ${String(a.session_id).replace(/[\r\n]/g, '')}` : '';
    const msg = `vibe(checkpoint): ${a.label || 'MCP checkpoint'}${trailer}`;
    const args = ['commit-tree', tree, '-m', msg];
    if (head) args.push('-p', head);
    const sha = localGit(args, { env }).stdout.trim();
    const ref = `refs/vibe/checkpoints/local/${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    localGit(['update-ref', ref, sha, '0000000000000000000000000000000000000000']);
    return { commit_sha: sha, ref, local: true, session_id: a.session_id || null };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function scanLocalOrText(a) {
  const { scanPatch, scanText } = require('./vibe');
  if (a.text) return scanText(a.text);
  return scanPatch(localGit(['diff', `${a.base || 'HEAD'}...${a.head || 'HEAD'}`], { allowError: true }).stdout, []);
}

async function handle(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
  const id = hasId && msg.id !== undefined ? msg.id : null;
  const { method, params } = msg;
  if (typeof method !== 'string') return hasId ? { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } } : null;

  let resp = null;
  if (method.startsWith('notifications/')) return null;
  if (method === 'initialize') {
    resp = { jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'vibegit-mcp', version: '0.1.0' }, instructions: 'VibeGit MCP：在开始非平凡修改前创建会话和检查点，关键阶段记录事件并创建检查点；合并前运行 vibe_scan_risk。' } };
  } else if (method === 'ping') {
    resp = { jsonrpc: '2.0', id, result: {} };
  } else if (method === 'tools/list') {
    resp = {
      jsonrpc: '2.0', id,
      result: {
        tools: TOOLS.map(([name, description, properties, , required]) => ({
          name,
          description,
          inputSchema: {
            type: 'object',
            properties: { ...properties, ...COMMON_PROPERTIES },
            required: Array.isArray(required) ? required : [],
            additionalProperties: true,
          },
        })),
      },
    };
  } else if (method === 'tools/call') {
    const tool = TOOLS.find((t) => t[0] === params?.name);
    if (!tool) {
      resp = { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${params?.name}` } };
    } else {
      try {
        const a = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const slug = a.repo || detectRepoSlug();
        const isLocalCp = tool[0] === 'vibe_create_checkpoint' && (a.local === true || (!a.files && process.env.VIBEGIT_LOCAL_CHECKPOINT === '1'));
        const isLocalTextScan = tool[0] === 'vibe_scan_risk' && a.text && !a.base;
        if (!slug && !isLocalCp && !isLocalTextScan) throw new Error('无法识别仓库，请传 repo="owner/name" 或配置 origin 远程地址');
        const result = await tool[3](a, slug);
        resp = { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }] } };
      } catch (e) {
        resp = { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `${e.message}${e.details ? '\n' + JSON.stringify(e.details) : ''}` }] } };
      }
    }
  } else if (hasId) {
    resp = { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
  return hasId ? resp : null;
}

function createStdioParser(onMessage, onError) {
  let buf = Buffer.alloc(0);
  const reportProtocolError = (frame) => (onError || onMessage)(frame);
  const emitInternalError = (id, e) => reportProtocolError({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: e && e.message ? e.message : String(e) } });

  function handleBody(text) {
    let msg;
    try { msg = JSON.parse(text); } catch {
      reportProtocolError({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      reportProtocolError({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    try {
      const r = onMessage(msg);
      if (r && typeof r.catch === 'function') r.catch((e) => emitInternalError(msg.id, e));
    } catch (e) {
      emitInternalError(msg.id, e);
    }
  }

  function resync(rest) {
    const s = rest.toString('latin1');
    const m = s.match(/\{|[Cc][Oo][Nn][Tt][Ee][Nn][Tt]-[Ll][Ee][Nn][Gg][Tt][Hh]\s*:/);
    return m ? rest.subarray(m.index) : Buffer.alloc(0);
  }

  function push(chunk) {
    if (!chunk || !chunk.length) return;
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    if (buf.length > MAX_FRAME + MAX_HEADER) {
      process.stderr.write('MCP stdio: 缓冲区超过 16MB 上限，已清空\n');
      buf = Buffer.alloc(0);
      return;
    }
    while (buf.length) {
      while (buf.length && (buf[0] === 10 || buf[0] === 13)) buf = buf.subarray(1);
      if (!buf.length) break;

      const headProbe = buf.toString('latin1', 0, Math.min(buf.length, MAX_HEADER));
      if (/^content-(?:length|type)\s*:/i.test(headProbe)) {
        const crlfEnd = buf.indexOf('\r\n\r\n');
        const lfEnd = buf.indexOf('\n\n');
        let endIdx = -1, sepLen = 0;
        if (crlfEnd >= 0 && (lfEnd < 0 || crlfEnd <= lfEnd)) { endIdx = crlfEnd; sepLen = 4; }
        else if (lfEnd >= 0) { endIdx = lfEnd; sepLen = 2; }

        if (endIdx < 0) {
          if (buf.length > MAX_HEADER) {
            process.stderr.write('MCP stdio: 帧头过大或缺少结束空行，已重同步\n');
            buf = resync(buf.subarray(1));
            continue;
          }
          break;
        }

        const headerText = buf.toString('latin1', 0, endIdx);
        const m = headerText.match(/^content-length\s*:\s*(\d+)\s*$/im);
        const len = m ? Number(m[1]) : NaN;
        const bodyStart = endIdx + sepLen;
        if (!m || !Number.isSafeInteger(len) || len <= 0 || len > MAX_FRAME) {
          process.stderr.write('MCP stdio: 非法 Content-Length，已丢弃帧头并重同步\n');
          buf = resync(buf.subarray(bodyStart));
          continue;
        }
        if (buf.length < bodyStart + len) break;
        const body = buf.subarray(bodyStart, bodyStart + len);
        buf = buf.subarray(bodyStart + len);
        handleBody(body.toString('utf8'));
        continue;
      }

      const nl = buf.indexOf('\n');
      if (nl < 0) {
        if (buf.length > MAX_FRAME) {
          process.stderr.write('MCP stdio: 单行消息超过 16MB，已丢弃\n');
          buf = Buffer.alloc(0);
        }
        break;
      }
      const line = buf.subarray(0, nl).toString('utf8').trim();
      buf = buf.subarray(nl + 1);
      if (line) handleBody(line);
    }
  }

  return {
    push,
    end() {
      if (buf.length) {
        const tail = buf.toString('utf8').trim();
        buf = Buffer.alloc(0);
        if (tail && !/^content-/i.test(tail)) handleBody(tail);
      }
    },
    bufferedLength() { return buf.length; },
  };
}

function serveStdio() {
  process.stdout.on('error', (e) => { if (e && e.code === 'EPIPE') process.exit(0); });
  process.stdin.on('error', () => {});
  let writeQueue = Promise.resolve();
  const writeFrame = (obj) => {
    writeQueue = writeQueue.then(() => new Promise((resolve) => {
      try { process.stdout.write(JSON.stringify(obj) + '\n', () => resolve()); } catch { resolve(); }
    })).catch(() => {});
  };
  const processMsg = async (msg) => {
    let resp;
    try { resp = await handle(msg); } catch (e) {
      resp = { jsonrpc: '2.0', id: msg && msg.id !== undefined ? msg.id : null, error: { code: -32603, message: e && e.message ? e.message : String(e) } };
    }
    if (resp) writeFrame(resp);
  };
  const parser = createStdioParser(
    (msg) => { void processMsg(msg); },
    (errFrame) => writeFrame(errFrame)
  );
  process.stdin.on('data', (chunk) => {
    try { parser.push(chunk); } catch (e) { process.stderr.write(`MCP parser error: ${e.message}\n`); }
  });
  process.stdin.on('end', () => { try { parser.end(); } catch {} });
  process.stdin.resume();
}

module.exports = { TOOLS, handle, serveStdio, createStdioParser, localCheckpoint, scanLocalOrText };
if (require.main === module) serveStdio();
