(() => {
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const state = {
    token: localStorage.getItem('vg_token') || '', user: null, repo: null, branches: [], tags: [],
    sessionId: null, pullFilter: 'open', issueFilter: 'open', currentRef: '', currentBranch: '',
    fileCache: Object.create(null), reviewDrafts: [], reviewDraftPr: null
  };
  const pendingActions = new Set();
  let routeSeq = 0;
  let vibeTimer = null;
  let modalReturnFocus = null;
  let paletteReturnFocus = null;
  let last401Toast = 0;

  function esc(v) { return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function safeDecode(s) { try { return decodeURIComponent(s); } catch { return s; } }
  function avatarColor(v) { const s = String(v || ''); return /^#[0-9a-fA-F]{6}$/.test(s) ? s : '#6d28d9'; }
  function progressWidth(v) { const n = Number(v); return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : 0; }
  function shortSha(s) { return String(s || '').slice(0, 7); }
  function fmtDate(s) { if (!s) return ''; try { return new Date(s).toLocaleString('zh-CN', { hour12: false }); } catch { return String(s); } }
  function ago(s) { if (!s) return ''; const d = Date.now() - new Date(s).getTime(); const m = Math.floor(d / 60000); if (m < 1) return '刚刚'; if (m < 60) return `${m} 分钟前`; if (m < 1440) return `${Math.floor(m / 60)} 小时前`; return `${Math.floor(m / 1440)} 天前`; }
  function sizeFmt(n) { if (n == null) return ''; if (n < 1024) return `${n} B`; if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`; return `${(n / 1048576).toFixed(1)} MB`; }
  function ownerLogin(r) { return r.owner?.login || r.owner?.username || r.owner_name || ''; }
  function repoSlug(r = state.repo) { return `${ownerLogin(r)}/${r.name}`; }
  function statusBadge(value, label) {
    const map = { success: 'green', completed: 'green', merged: 'purple', open: 'green', active: 'green', closed: 'red', failure: 'red', failed: 'red', cancelled: 'red', pending: 'yellow', queued: 'yellow', in_progress: 'blue', running: 'blue', working: 'blue', draft: 'yellow', blocked: 'red' };
    return `<span class="badge badge-${map[value] || ''}">${esc(label || value || '')}</span>`;
  }
  function detailMessage(err) {
    const reasons = err?.details?.reasons;
    const extra = Array.isArray(reasons) ? reasons.join('；') : (err?.details ? JSON.stringify(err.details) : '');
    return extra ? `${err.message}（${extra}）` : (err?.message || String(err));
  }
  function toast(msg, type = 'success') {
    const root = $('#toastRoot'); if (!root) return;
    const el = document.createElement('div'); el.className = `toast ${type}`; el.textContent = String(msg);
    root.appendChild(el); setTimeout(() => el.remove(), type === 'error' ? 6500 : 4200);
  }
  async function api(method, path, body, opts = {}) {
    const headers = { Accept: 'application/json', ...(opts.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    if (body !== undefined && !(body instanceof Blob)) headers['Content-Type'] = 'application/json';
    const r = await fetch(path, { method, headers, body: body === undefined ? undefined : (body instanceof Blob ? body : JSON.stringify(body)), ...opts, headers });
    const text = await r.text(); let data; try { data = text ? JSON.parse(text) : {}; } catch { data = text; }
    if (!r.ok) {
      const e = new Error((data && (data.message || data.error)) || `HTTP ${r.status}`);
      e.details = data?.details; e.status = r.status;
      if (r.status === 401 && state.token) {
        state.token = ''; state.user = null; localStorage.removeItem('vg_token');
        try { renderUser(); } catch {}
        if (Date.now() - last401Toast > 2000) { last401Toast = Date.now(); toast('登录状态已失效，请重新登录', 'error'); }
      }
      throw e;
    }
    return data;
  }
  function copy(text) { navigator.clipboard?.writeText(text).then(() => toast('已复制到剪贴板')).catch(() => toast(text)); }
  function repoBase(r = state.repo) { return `/api/v1/repos/${encodeURIComponent(ownerLogin(r))}/${encodeURIComponent(r.name)}`; }
  function repoHash(section = 'code', extra = '') {
    const owner = encodeURIComponent(ownerLogin(state.repo) || '');
    const name = encodeURIComponent(state.repo?.name || '');
    return `#/repo/${owner}/${name}/${encodeURIComponent(section)}${extra}`;
  }
  function repoCodeQuery(ref, p = '') {
    const params = new URLSearchParams(); if (ref) params.set('ref', ref); if (p) params.set('path', p);
    const qs = params.toString(); return `#/repo/${encodeURIComponent(ownerLogin(state.repo))}/${encodeURIComponent(state.repo.name)}/code${qs ? '?' + qs : ''}`;
  }

  function markdown(md = '') {
    const blocks = []; const inlineCodes = [];
    const bToken = (i) => `\uE000B${i}\uE001`;
    const cToken = (i) => `\uE000C${i}\uE001`;
    let s = esc(String(md ?? '').replace(/\r\n?/g, '\n'));
    s = s.replace(/```[^\n]*\n?([\s\S]*?)```/g, (_, code) => {
      const clean = code.replace(/^\n/, '').replace(/\n$/, '');
      blocks.push(`<pre><code>${clean}</code></pre>`);
      return `\n${bToken(blocks.length - 1)}\n`;
    });
    s = s.replace(/`([^`\n]+)`/g, (_, code) => { inlineCodes.push(`<code>${code}</code>`); return cToken(inlineCodes.length - 1); });
    s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, label, url) => (/&quot;|&#39;/.test(url) ? m : `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`));
    const lines = s.split('\n'); const out = []; let para = []; let listType = null; let listItems = [];
    const flushPara = () => { if (para.length) { out.push(`<p>${para.join('<br>')}</p>`); para = []; } };
    const flushList = () => { if (listType) { out.push(`<${listType}>${listItems.map((x) => `<li>${x}</li>`).join('')}</${listType}>`); listType = null; listItems = []; } };
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) { flushPara(); flushList(); continue; }
      if (/^\uE000B\d+\uE001$/.test(line)) { flushPara(); flushList(); out.push(line); continue; }
      const hm = line.match(/^(#{1,3})\s+(.*)$/);
      if (hm) { flushPara(); flushList(); const n = hm[1].length; out.push(`<h${n}>${hm[2]}</h${n}>`); continue; }
      const ul = line.match(/^[-*]\s+(.*)$/); const ol = line.match(/^\d+\.\s+(.*)$/);
      if (ul || ol) {
        flushPara(); const want = ul ? 'ul' : 'ol';
        if (listType && listType !== want) flushList();
        listType = want; listItems.push((ul || ol)[1]); continue;
      }
      flushList(); para.push(rawLine.trim());
    }
    flushPara(); flushList();
    return out.join('\n')
      .replace(/\uE000C(\d+)\uE001/g, (_, i) => inlineCodes[Number(i)] || '')
      .replace(/\uE000B(\d+)\uE001/g, (_, i) => blocks[Number(i)] || '');
  }
  function diffHtml(patch = '', limit = 1200) {
    const lines = String(patch || '').split('\n'); let html = '';
    for (const l of lines.slice(0, limit)) {
      const cls = l.startsWith('+') && !l.startsWith('+++') ? 'diff-add' : l.startsWith('-') && !l.startsWith('---') ? 'diff-del' : l.startsWith('@@') ? 'diff-hunk' : '';
      html += `<div class="diff-line ${cls}">${esc(l || ' ')}</div>`;
    }
    if (lines.length > limit) html += `<div class="alert alert-warn">Diff 过长，仅显示前 ${limit} 行</div>`;
    return html;
  }

  function clearVibeTimer() { if (vibeTimer) { clearTimeout(vibeTimer); vibeTimer = null; } }
  function closePalette(restore = true) {
    const root = $('#paletteRoot'); if (root) root.innerHTML = '';
    if (restore && paletteReturnFocus?.isConnected !== false) { try { paletteReturnFocus?.focus?.(); } catch {} }
    paletteReturnFocus = null;
  }
  function closeModal(restore = true) {
    const root = $('#modalRoot'); if (root) root.innerHTML = '';
    if (restore && modalReturnFocus?.isConnected !== false) { try { modalReturnFocus?.focus?.(); } catch {} }
    modalReturnFocus = null;
  }

  async function boot() {
    renderUser();
    try { if (state.token) { const r = await api('GET', '/api/v1/user'); state.user = r.user; renderUser(); } } catch { state.token = ''; state.user = null; localStorage.removeItem('vg_token'); renderUser(); }
    try {
      const repoParam = new URLSearchParams(location.search).get('repo');
      if (repoParam && !location.hash.startsWith('#/repo/')) {
        const seg = repoParam.split('/').filter(Boolean).map(encodeURIComponent);
        if (seg.length >= 2) history.replaceState(null, '', `${location.pathname}#/repo/${seg.slice(0, 2).join('/')}/code`);
      }
    } catch {}
    window.addEventListener('hashchange', route);
    document.addEventListener('click', globalClick);
    document.addEventListener('input', (e) => { if (e.target?.classList?.contains('line-comment-input')) syncDraftFromInput(e.target, false); });
    document.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.target?.classList?.contains('line-comment-input') && e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (syncDraftFromInput(e.target, true)) toast('已加入行级评审草稿'); return; }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
      else if (e.key === 'Escape') {
        if ($('#paletteRoot')?.innerHTML) { e.preventDefault(); closePalette(); }
        else if ($('#modalRoot')?.innerHTML) { e.preventDefault(); closeModal(); }
      }
    });
    $('#globalSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.value.trim()) { location.hash = `#/explore?q=${encodeURIComponent(e.target.value.trim())}`; e.target.blur(); } });
    $('#notificationsBtn').addEventListener('click', () => showNotifications().catch((err) => { toast(err.message, 'error'); if (err.status === 401 || !state.user) openLogin(); }));
    await route();
  }
  function renderUser() {
    const box = $('#userBox'); if (!box) return;
    box.innerHTML = state.user
      ? `<span class="avatar" style="background:${avatarColor(state.user.avatar_color)}">${esc((state.user.username || '?')[0].toUpperCase())}</span><span class="small">${esc(state.user.username)}</span><button type="button" class="btn btn-sm btn-link" id="logoutBtn">退出</button>`
      : '<button type="button" class="btn btn-sm" id="loginBtn">登录</button>';
    $('#loginBtn')?.addEventListener('click', () => openLogin());
    $('#logoutBtn')?.addEventListener('click', () => { localStorage.removeItem('vg_token'); state.token = ''; state.user = null; renderUser(); location.hash = '#/explore'; route(); });
  }

  function parseRoute() {
    let hash = String(location.hash || '#/explore');
    if (hash.startsWith('#')) hash = hash.slice(1);
    if (hash.startsWith('/')) hash = hash.slice(1);
    const qi = hash.indexOf('?');
    const pathPart = qi >= 0 ? hash.slice(0, qi) : hash;
    const qs = qi >= 0 ? hash.slice(qi + 1) : '';
    const parts = pathPart.split('/').filter(Boolean).map(safeDecode);
    let query = {}; try { query = Object.fromEntries(new URLSearchParams(qs)); } catch {}
    return { parts, query };
  }
  async function route() {
    const seq = ++routeSeq;
    const { parts, query } = parseRoute();
    const stillVibe = parts[0] === 'repo' && parts[3] === 'vibe';
    if (!stillVibe) clearVibeTimer();
    $('#main').innerHTML = '<div class="loading">加载中…</div>';
    try {
      if (parts[0] !== 'repo' || !parts[1] || !parts[2]) {
        $('#repoTabs').classList.add('hidden'); state.repo = null;
        await explorePage(query); return;
      }
      const repo = await api('GET', `/api/v1/repos/${encodeURIComponent(parts[1])}/${encodeURIComponent(parts[2])}`);
      if (seq !== routeSeq) return;
      state.repo = repo; const section = parts[3] || 'code';
      await setRepoHeader(repo, section);
      if (seq !== routeSeq) return;
      if (section === 'code') return await codePage(query);
      if (section === 'commits') return await commitsPage(query);
      if (section === 'commit') return await commitDetailPage(parts.slice(4).join('/'));
      if (section === 'compare') return await comparePage(query);
      if (section === 'branches') return await branchesPage();
      if (section === 'issues') return await (parts[4] ? issueDetailPage(parts[4]) : issuesPage());
      if (section === 'pulls') return await (parts[4] ? pullDetailPage(parts[4]) : pullsPage());
      if (section === 'vibe') return await vibePage(query);
      if (section === 'releases') return await releasesPage();
      if (section === 'wiki') return await wikiPage(parts[4] || '');
      if (section === 'actions') return await actionsPage();
      if (section === 'settings') {
        const role = repo.permissions?.role;
        if (!['admin', 'owner'].includes(role)) throw new Error('当前账号没有查看仓库设置所需的权限');
        return await settingsPage();
      }
      return await codePage(query);
    } catch (e) {
      if (seq !== routeSeq) return;
      $('#main').innerHTML = `<div class="alert alert-error">加载失败：${esc(e.message)}${e.details ? `<pre class="mt">${esc(JSON.stringify(e.details, null, 2))}</pre>` : ''}</div><a class="btn" href="#/explore">返回仓库列表</a>`;
    }
  }

  async function setRepoHeader(r, active) {
    const slug = `${encodeURIComponent(ownerLogin(r))}/${encodeURIComponent(r.name)}`;
    $('#repoTabs').classList.remove('hidden');
    const tabs = [['code', '⌘ 代码'], ['issues', `Issues <span class="badge">${Number(r.open_issues_count) || 0}</span>`], ['pulls', `Pull requests <span class="badge">${Number(r.open_prs_count) || 0}</span>`], ['vibe', '✦ Vibe 空间'], ['commits', '提交历史'], ['branches', '分支与标签'], ['compare', '对比'], ['actions', 'CI / Actions'], ['releases', 'Releases'], ['wiki', 'Wiki']];
    if (r.permissions?.role === 'admin' || r.permissions?.role === 'owner') tabs.push(['settings', '设置']);
    $('#repoTabs').innerHTML = `<div class="repo-head"><div class="repo-title">${r.private ? '🔒' : '📦'} <a href="#/repo/${slug}/code">${esc(ownerLogin(r))}</a><span class="dim">/</span><a href="#/repo/${slug}/code">${esc(r.name)}</a>${r.private ? '<span class="badge">私有</span>' : '<span class="badge">公开</span>'}${r.archived ? '<span class="badge badge-yellow">已归档</span>' : ''}</div><div class="row"><button type="button" class="btn btn-sm" data-action="star">${r.starred ? '★ 已 Star' : '☆ Star'} (${Number(r.stars_count) || 0})</button><button type="button" class="btn btn-sm" data-action="fork">Fork ${Number(r.forks_count) || 0}</button><button type="button" class="btn btn-sm" data-action="copy-clone">复制 Clone 地址</button></div></div><nav class="repo-nav">${tabs.map(([id, label]) => `<a href="#/repo/${slug}/${id}" class="${active === id ? 'active' : ''}">${label}</a>`).join('')}</nav>`;
  }

  async function explorePage(query = {}) {
    const q = query.q || '';
    const r = await api('GET', `/api/v1/repos${q ? '?q=' + encodeURIComponent(q) : ''}`);
    const items = r.items || [];
    const myRepos = items.filter((x) => state.user && ownerLogin(x).toLowerCase() === state.user.username.toLowerCase()).length;
    $('#main').innerHTML = `<section class="hero"><span class="badge badge-purple">Git Native · AI Provenance · Multi-Agent</span><h1 class="mt">为 Vibe Coding 而生的代码托管平台</h1><p>完整 Git 推拉、分支、合并与协作语义，叠加提示词时间线、随时安全回滚的检查点、AI 代码溯源、风险扫描与并行智能体工作区。</p><div class="row"><button type="button" class="btn btn-primary" data-action="new-repo">＋ 创建第一个仓库</button><button type="button" class="btn" data-action="quickstart">CLI 快速上手</button><a class="btn" href="/api/v1/git/capabilities" target="_blank" rel="noopener noreferrer">Git 命令能力 API</a></div><div class="stats"><span>可见仓库 <b>${esc(r.total ?? items.length)}</b></span><span>我创建的 <b>${myRepos}</b></span><span>原生 Git Smart HTTP · LFS · Hooks</span></div></section>
      <div class="toolbar"><h2>仓库</h2><input class="grow" id="repoFilter" aria-label="筛选仓库" placeholder="筛选名称或描述…" value="${esc(q)}"></div>
      <div class="grid grid-3" id="repoCards">${items.map(repoCard).join('') || '<div class="empty card">还没有仓库，点击右上角新建仓库开始</div>'}</div>`;
    $('#repoFilter').addEventListener('input', (e) => { clearTimeout(window._rf); window._rf = setTimeout(() => { location.hash = `#/explore?q=${encodeURIComponent(e.target.value)}`; }, 300); });
  }
  function repoCard(r) {
    const owner = encodeURIComponent(ownerLogin(r)); const name = encodeURIComponent(r.name);
    return `<div class="card card-pad repo-card"><div class="row between"><h3><a href="#/repo/${owner}/${name}/code">${esc(r.full_name || `${ownerLogin(r)}/${r.name}`)}</a></h3><span class="badge">${r.private ? '私有' : '公开'}</span></div><p>${esc(r.description || '暂无描述')}</p><div class="row small muted"><span>⑂ ${esc(r.default_branch)}</span><span>★ ${esc(r.stars_count ?? 0)}</span><span>! ${esc(r.open_issues_count ?? 0)}</span><span>PR ${esc(r.open_prs_count ?? 0)}</span><span class="right">${ago(r.updated_at)}</span></div>${(r.topics || []).length ? `<div class="row mt">${r.topics.map((t) => `<span class="badge badge-blue">${esc(t)}</span>`).join('')}</div>` : ''}</div>`;
  }

  function contentApiPath(p) { return `${repoBase()}/contents${p ? '/' + String(p).split('/').map(encodeURIComponent).join('/') : ''}`; }
  async function loadContent(ref, p) {
    try {
      const res = await api('GET', `${contentApiPath(p)}?ref=${encodeURIComponent(ref)}`);
      if (Array.isArray(res) || res?.tree) return { list: Array.isArray(res) ? res : res.tree, blob: null };
      if (res && (res.text !== undefined || res.content !== undefined || res.type === 'file' || res.binary)) return { list: [], blob: res };
      return { list: [], blob: null };
    } catch (err) {
      if (!p) return { list: [], blob: null, error: err };
      try { const blob = await api('GET', `${repoBase()}/git/blob?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(p)}`); return { list: [], blob }; }
      catch { return { list: [], blob: null, error: err }; }
    }
  }
  function blobText(b) { if (!b) return ''; if (typeof b.text === 'string') return b.text; return typeof b.content === 'string' ? b.content : ''; }

  async function codePage(query) {
    const r = state.repo; const ref = query.ref || r.default_branch; const p = query.path || '';
    const [branchesRes, tagsRes, loaded, commits] = await Promise.all([
      api('GET', `${repoBase()}/branches`).catch(() => ({ items: [] })),
      api('GET', `${repoBase()}/tags`).catch(() => ({ items: [] })),
      loadContent(ref, p),
      api('GET', `${repoBase()}/commits?ref=${encodeURIComponent(ref)}&limit=8`).catch(() => ({ commits: [] }))
    ]);
    const branches = branchesRes.items || branchesRes || [];
    const tags = tagsRes.items || tagsRes || [];
    state.branches = branches; state.tags = tags; state.currentRef = ref;
    state.currentBranch = branches.some((b) => b.name === ref) ? ref : r.default_branch;
    const latest = (commits.commits || [])[0];
    const crumbs = p.split('/').filter(Boolean); let accum = '';
    const crumbHtml = `<a href="${repoCodeQuery(ref)}">${esc(r.name)}</a>${crumbs.map((c, i) => { accum = (accum ? accum + '/' : '') + c; return ` <span>/</span> ${i === crumbs.length - 1 ? `<strong>${esc(c)}</strong>` : `<a href="${repoCodeQuery(ref, accum)}">${esc(c)}</a>`}`; }).join('')}`;
    let content = '';
    const { list, blob } = loaded;
    if (blob && (blob.text !== undefined || blob.content !== undefined || !list.length)) {
      const text = blobText(blob); state.fileCache[p] = text; state.fileCache[`${ref}:${p}`] = text;
      content = `<div class="card"><div class="card-head"><span class="mono">${esc(p)}</span><div class="row"><span class="small muted">${sizeFmt(blob.size)}</span><button type="button" class="btn btn-sm" data-action="edit-file" data-path="${esc(p)}">编辑</button><a class="btn btn-sm" href="/${encodeURIComponent(ownerLogin(r))}/${encodeURIComponent(r.name)}/raw?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(p)}" data-action="download-raw" data-filename="${esc(p.split('/').pop())}">Raw</a></div></div><div class="blob-view">${blob.too_large ? '<div class="empty">文件过大，请使用 Raw 下载</div>' : blob.binary ? `<div class="empty">二进制文件（${sizeFmt(blob.size)}）</div>` : text.split('\n').map((l, i) => `<div class="code-line"><span class="line-no">${i + 1}</span><span class="line-text">${esc(l)}</span></div>`).join('')}</div></div>`;
    } else {
      let readmeHtml = '';
      const readme = list.find((x) => /^readme(\.md)?$/i.test(x.name || x.path || ''));
      if (readme) {
        const rp = readme.path || (p ? `${p}/${readme.name}` : readme.name);
        const b = await api('GET', `${contentApiPath(rp)}?ref=${encodeURIComponent(ref)}`).catch(() => null);
        if (b && !Array.isArray(b)) {
          const text = blobText(b); state.fileCache[rp] = text; state.fileCache[`${ref}:${rp}`] = text;
          readmeHtml = `<div class="card mt"><div class="card-head"><span>📄 ${esc(rp)}</span><button type="button" class="btn btn-sm btn-link" data-action="edit-file" data-path="${esc(rp)}">编辑</button></div><div class="markdown">${markdown(text)}</div></div>`;
        }
      }
      content = `<div class="card"><div class="card-head"><div class="row"><span>📁 文件</span><span class="muted small">${latest ? `${esc(latest.message)} · ${ago(latest.committed_at)}` : '空分支或目录'}</span></div><div class="row"><button type="button" class="btn btn-sm" data-action="new-file">＋ 新建文件</button><button type="button" class="btn btn-sm" data-action="upload-file">上传/批量提交</button><button type="button" class="btn btn-sm btn-primary" data-action="quick-checkpoint">✦ 创建检查点</button></div></div>${list.map((e) => { const full = e.path || (p ? `${p}/${e.name}` : e.name); return `<div class="file-row"><span>${e.type === 'dir' ? '📂' : '📄'}</span><a class="file-name mono" href="${repoCodeQuery(ref, full)}">${esc(full.slice(p ? p.length + 1 : 0))}</a><span class="file-size">${e.type === 'file' ? sizeFmt(e.size) : ''}</span></div>`; }).join('') || `<div class="empty">${loaded.error ? esc(loaded.error.message) : '这个分支还是空的。可以用 Git 推送代码，或点击“新建文件”。'}</div>`}</div>${readmeHtml}`;
    }
    const cloneCmd = `git clone ${r.clone_url || `${location.origin}/${repoSlug(r)}.git`}`;
    const branchOptions = branches.map((b) => `<option value="${esc(b.name)}" ${b.name === ref ? 'selected' : ''}>分支：${esc(b.name)}</option>`).join('');
    const tagOptions = tags.map((t) => `<option value="${esc(t.name)}" ${t.name === ref ? 'selected' : ''}>标签：${esc(t.name)}</option>`).join('');
    const known = branches.some((b) => b.name === ref) || tags.some((t) => t.name === ref);
    $('#main').innerHTML = `<div class="toolbar"><label class="row small muted">引用 <select id="refSelect" aria-label="选择分支或标签">${branchOptions ? `<optgroup label="分支">${branchOptions}</optgroup>` : ''}${tagOptions ? `<optgroup label="标签">${tagOptions}</optgroup>` : ''}${!known ? `<option value="${esc(ref)}" selected>当前：${esc(ref)}</option>` : ''}</select></label><span class="breadcrumb">${crumbHtml}</span><div class="right row"><input readonly class="mono small nowrap-input" aria-label="Clone 命令" value="${esc(cloneCmd)}"><button type="button" class="btn btn-sm" data-action="copy-text" data-text="${esc(cloneCmd)}">复制</button><a class="btn btn-sm" href="${repoBase()}/archive/tar.gz?ref=${encodeURIComponent(ref)}" data-action="download-archive">下载 tar.gz</a><a class="btn btn-sm" href="${repoBase()}/archive/zip?ref=${encodeURIComponent(ref)}" data-action="download-archive">下载 zip</a></div></div>${content}<div class="card mt"><div class="card-head"><span>最近提交</span><a href="${repoHash('commits')}?ref=${encodeURIComponent(ref)}">查看全部 →</a></div>${(commits.commits || []).slice(0, 5).map(commitRow).join('') || '<div class="empty">暂无提交</div>'}</div>`;
    $('#refSelect').addEventListener('change', (e) => { location.hash = repoCodeQuery(e.target.value); });
  }

  function commitRow(c) {
    const sha = encodeURIComponent(c.sha || '');
    return `<div class="list-row"><span class="avatar">${esc((c.author?.name || '?')[0])}</span><div class="grow"><a href="${repoHash('commit', '/' + sha)}" class="mono">${esc(c.message)}</a><div class="small muted">${esc(c.author?.name)} · ${ago(c.committed_at)} ${c.parents?.length > 1 ? '<span class="badge badge-purple">merge</span>' : ''}</div></div><a class="badge mono" href="${repoHash('commit', '/' + sha)}">${esc(c.short_sha || shortSha(c.sha))}</a></div>`;
  }
  async function commitsPage(query) {
    const ref = query.ref || state.repo.default_branch; const r = await api('GET', `${repoBase()}/commits?ref=${encodeURIComponent(ref)}&limit=80`);
    $('#main').innerHTML = `<div class="toolbar"><h2>提交历史</h2><span class="badge mono">${esc(ref)}</span></div><div class="card">${(r.commits || []).map(commitRow).join('') || '<div class="empty">暂无提交</div>'}</div>`;
  }
  async function commitDetailPage(sha) {
    const c = await api('GET', `${repoBase()}/commits/${encodeURIComponent(sha)}`);
    $('#main').innerHTML = `<div class="breadcrumb"><a href="${repoHash('commits')}">提交</a> / <span class="mono">${esc(c.sha)}</span></div><div class="card mb"><div class="card-head"><h2>${esc(c.message)}</h2><div class="row">${c.verification?.verified ? '<span class="badge badge-green">签名已验证</span>' : ''}${c.provenance?.length ? '<span class="badge badge-purple">✦ AI 溯源</span>' : ''}<button type="button" class="btn btn-sm" data-action="copy-text" data-text="${esc(c.sha)}">复制 SHA</button></div></div><div class="card-body"><div class="muted small">${esc(c.author?.name)} &lt;${esc(c.author?.email)}&gt; · ${fmtDate(c.committed_at)} · 父提交 ${(c.parents || []).map(shortSha).join(', ')}</div>${c.body ? `<p class="mt">${esc(c.body)}</p>` : ''}${c.vibe_note ? `<pre class="card card-pad mono small mt">${esc(c.vibe_note)}</pre>` : ''}${c.statuses?.length ? `<div class="row mt">${c.statuses.map((s) => `<span class="badge badge-${s.state === 'success' ? 'green' : 'red'}">${esc(s.context)}: ${esc(s.state)}</span>`).join('')}</div>` : ''}</div></div><div class="card"><div class="card-head"><span>变更（${c.files?.length || 0} 个文件）</span><span class="small muted">${(c.files || []).reduce((a, f) => a + (f.additions || 0), 0)}+ / ${(c.files || []).reduce((a, f) => a + (f.deletions || 0), 0)}-</span></div><div class="blob-wrap"><pre class="blob-view">${diffHtml(c.patch, 5000)}</pre></div></div>`;
  }

  async function comparePage(query = {}) {
    const r = state.repo;
    const [bs, ts] = await Promise.all([api('GET', `${repoBase()}/branches`).catch(() => ({ items: [] })), api('GET', `${repoBase()}/tags`).catch(() => ({ items: [] }))]);
    const branches = bs.items || bs || []; const tags = ts.items || ts || [];
    const base = query.base || r.default_branch;
    const head = query.head || (branches.find((b) => b.name !== base)?.name || r.default_branch);
    let cmp = null; let error = '';
    if (base && head) {
      try { cmp = await api('GET', `${repoBase()}/compare?base=${encodeURIComponent(base)}&head=${encodeURIComponent(head)}`); }
      catch (e) { error = detailMessage(e); }
    }
    const opts = (selected) => `<optgroup label="分支">${branches.map((b) => `<option value="${esc(b.name)}" ${b.name === selected ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</optgroup><optgroup label="标签">${tags.map((t) => `<option value="${esc(t.name)}" ${t.name === selected ? 'selected' : ''}>${esc(t.name)}</option>`).join('')}</optgroup>`;
    $('#main').innerHTML = `<div class="toolbar"><h2>比较更改</h2></div><div class="card card-pad mb"><form id="compareForm"><div class="row"><label class="field grow"><span>Base（基准）</span><input name="base" list="compareRefs" value="${esc(base)}" required>${''}</label><label class="field grow"><span>Head（对比）</span><input name="head" list="compareRefs" value="${esc(head)}" required></label><button type="submit" class="btn btn-primary">比较</button></div><datalist id="compareRefs">${branches.map((b) => `<option value="${esc(b.name)}">分支</option>`).join('')}${tags.map((t) => `<option value="${esc(t.name)}">标签</option>`).join('')}</datalist></form></div>
      ${error ? `<div class="alert alert-error">${esc(error)}</div>` : ''}
      ${cmp ? `<div class="card mb"><div class="card-head"><div class="row"><span class="badge badge-purple">领先 ahead_by: ${esc(cmp.ahead_by ?? 0)}</span><span class="badge badge-blue">落后 behind_by: ${esc(cmp.behind_by ?? 0)}</span><span class="muted small">${esc(cmp.status || '')} · ${esc(cmp.base)} → ${esc(cmp.head)}</span></div></div><div>${(cmp.commits || []).map(commitRow).join('') || '<div class="empty small">没有额外提交</div>'}</div></div><div class="card"><div class="card-head"><h3>Diff（${cmp.files?.length || 0} 个文件）</h3></div><div class="blob-wrap"><pre class="blob-view">${diffHtml(cmp.patch || '', 5000)}</pre></div></div>` : ''}`;
    $('#compareForm').addEventListener('submit', (e) => {
      e.preventDefault(); const f = new FormData(e.target);
      location.hash = `${repoHash('compare')}?base=${encodeURIComponent(String(f.get('base') || ''))}&head=${encodeURIComponent(String(f.get('head') || ''))}`;
    });
  }

  async function branchesPage() {
    const r = state.repo; const [bs, ts] = await Promise.all([api('GET', `${repoBase()}/branches`), api('GET', `${repoBase()}/tags`)]);
    const branches = bs.items || bs || []; const tags = ts.items || ts || [];
    state.branches = branches;
    const compareHref = (b) => `${repoHash('compare')}?base=${encodeURIComponent(r.default_branch)}&head=${encodeURIComponent(b.name)}`;
    $('#main').innerHTML = `<div class="toolbar"><h2>分支与标签</h2><button type="button" class="btn btn-sm btn-primary right" data-action="new-branch">新建分支</button><button type="button" class="btn btn-sm" data-action="new-tag">新建标签</button></div><div class="grid grid-2"><div class="card"><div class="card-head"><h3>Branches (${branches.length})</h3></div>${branches.map((b) => `<div class="list-row"><div class="grow"><a class="mono" href="${repoHash('code')}?ref=${encodeURIComponent(b.name)}">${esc(b.name)}</a><div class="small muted">${esc(b.commit?.subject || '')} · ${ago(b.date)}</div></div>${b.name === r.default_branch ? '<span class="badge badge-blue">默认</span>' : ''}${b.protected ? '<span class="badge badge-green">受保护</span>' : ''}<a class="btn btn-sm" href="${compareHref(b)}">比较</a><button type="button" class="btn btn-sm btn-link" data-action="rebase-branch" data-branch="${esc(b.name)}">Rebase</button>${b.name !== r.default_branch && !b.protected ? `<button type="button" class="btn btn-sm btn-link" data-action="delete-branch" data-branch="${esc(b.name)}">删除</button>` : ''}</div>`).join('')}</div><div class="card"><div class="card-head"><h3>Tags (${tags.length})</h3></div>${tags.map((t) => `<div class="list-row"><div class="grow"><span class="mono">🏷 ${esc(t.name)}</span><div class="small muted">${esc(t.message || '')} · ${esc(shortSha(t.sha))}</div></div><button type="button" class="btn btn-sm btn-link" data-action="delete-tag" data-tag="${esc(t.name)}">删除</button></div>`).join('') || '<div class="empty">暂无标签</div>'}</div></div>`;
  }

  async function issuesPage() {
    const stateFilter = state.issueFilter; const r = await api('GET', `${repoBase()}/issues?state=${encodeURIComponent(stateFilter)}`);
    $('#main').innerHTML = `<div class="toolbar"><h2>Issues</h2><div class="row"><button type="button" class="btn btn-sm ${stateFilter === 'open' ? 'btn-primary' : ''}" data-action="filter-issue" data-value="open">Open</button><button type="button" class="btn btn-sm ${stateFilter === 'closed' ? 'btn-primary' : ''}" data-action="filter-issue" data-value="closed">Closed</button></div><button type="button" class="btn btn-sm btn-primary right" data-action="new-issue">＋ 新建 Issue</button></div><div class="card">${(r.items || []).map((i) => `<div class="list-row"><span>${i.state === 'open' ? '◉' : '✓'}</span><div class="grow"><a href="${repoHash('issues', '/' + encodeURIComponent(i.number))}">${esc(i.title)}</a><div class="row small muted mt"><span>#${esc(i.number)} · 由 ${esc(i.user?.username || 'unknown')} 创建于 ${ago(i.created_at)}</span>${(i.labels || []).map((l) => `<span class="badge">${esc(l)}</span>`).join('')}</div></div><span class="muted small">💬 ${esc(i.comments_count ?? 0)}</span></div>`).join('') || '<div class="empty">没有匹配的 Issue</div>'}</div>`;
  }
  async function issueDetailPage(number) {
    const i = await api('GET', `${repoBase()}/issues/${encodeURIComponent(number)}`);
    const labels = i.labels || []; const comments = i.comments || [];
    $('#main').innerHTML = `<div class="breadcrumb"><a href="${repoHash('issues')}">Issues</a> / #${esc(i.number)}</div><div class="split"><div><div class="card mb"><div class="card-head"><h2>${esc(i.title)} <span class="muted">#${esc(i.number)}</span></h2>${statusBadge(i.state, i.state === 'open' ? 'Open' : 'Closed')}</div><div class="card-body"><div class="small muted mb">${esc(i.user?.username || '')} 发表于 ${ago(i.created_at)}</div><div class="markdown markdown-flush">${markdown(i.body || '*暂无正文*')}</div><div class="row mt">${labels.map((l) => `<span class="badge badge-purple">${esc(l)}</span>`).join('')}</div></div></div><div class="card"><div class="card-head"><span>讨论 (${comments.length})</span></div>${comments.map((c) => `<div class="list-row"><span class="avatar">${esc(String(c.author_id || c.user?.username || '?')[0])}</span><div class="grow"><div class="markdown markdown-flush">${markdown(c.body)}</div><div class="small dim mt">${fmtDate(c.created_at)}</div></div></div>`).join('') || '<div class="empty">暂无评论</div>'}<form id="commentForm" class="card-pad"><label class="field"><span class="small muted">评论</span><textarea name="body" aria-label="Issue 评论" placeholder="${i.locked ? 'Issue 已锁定，无法发表评论' : '写下评论（支持 Markdown）…'}" ${i.locked ? 'disabled' : ''} required></textarea></label>${i.locked ? '<div class="alert alert-warn">此 Issue 已被锁定，解锁后才能发表评论。</div>' : ''}<div class="row mt"><button type="submit" class="btn btn-primary btn-sm" ${i.locked ? 'disabled' : ''}>发表评论</button></div></form></div></div><div class="card card-pad"><h3>操作</h3><div class="row"><button type="button" class="btn btn-sm" data-action="toggle-issue" data-number="${esc(i.number)}" data-state="${esc(i.state)}">${i.state === 'open' ? '关闭 Issue' : '重新打开'}</button><button type="button" class="btn btn-sm" data-action="lock-issue" data-number="${esc(i.number)}" data-locked="${i.locked ? 'true' : 'false'}">${i.locked ? '解锁' : '锁定'}</button></div><hr class="sep"><div class="field"><label for="issueLabels">标签（逗号分隔）</label><input id="issueLabels" value="${esc(labels.join(','))}"></div><button type="button" class="btn btn-sm w-100" id="saveIssueLabels">保存标签</button></div></div>`;
    $('#commentForm').addEventListener('submit', async (e) => {
      e.preventDefault(); if (i.locked) return;
      try { const body = new FormData(e.target).get('body'); await api('POST', `${repoBase()}/issues/${encodeURIComponent(number)}/comments`, { body }); toast('评论已发布'); await route(); }
      catch (err) { toast(detailMessage(err), 'error'); if (err.status === 401) openLogin(); }
    });
    $('#saveIssueLabels').addEventListener('click', async (e) => {
      const b = e.currentTarget; b.disabled = true;
      try { await api('PATCH', `${repoBase()}/issues/${encodeURIComponent(number)}`, { labels: $('#issueLabels').value.split(',').map((s) => s.trim()).filter(Boolean) }); toast('标签已保存'); await route(); }
      catch (err) { toast(detailMessage(err), 'error'); if (err.status === 401) openLogin(); }
      finally { b.disabled = false; }
    });
  }

  async function pullsPage() {
    const stateFilter = state.pullFilter; const prs = await api('GET', `${repoBase()}/pulls?state=${encodeURIComponent(stateFilter)}`);
    $('#main').innerHTML = `<div class="toolbar"><h2>Pull Requests</h2><div class="row">${['open', 'closed', 'merged'].map((s) => `<button type="button" class="btn btn-sm ${stateFilter === s ? 'btn-primary' : ''}" data-action="filter-pr" data-value="${s}">${s}</button>`).join('')}</div><button type="button" class="btn btn-sm btn-primary right" data-action="new-pr">＋ 新建 Pull Request</button></div><div class="card">${(prs || []).map((p) => `<div class="list-row"><span>${p.state === 'merged' ? '⑂' : p.state === 'open' ? '⑃' : '✕'}</span><div class="grow"><a href="${repoHash('pulls', '/' + encodeURIComponent(p.number))}">${esc(p.title)}</a> ${p.draft ? '<span class="badge badge-yellow">Draft</span>' : ''}<div class="small muted mt">${esc(p.head_branch)} → ${esc(p.base_branch)} · #${esc(p.number)} · ${esc(p.user?.username || '')} · ${ago(p.created_at)}</div></div>${statusBadge(p.state)}</div>`).join('') || '<div class="empty">没有匹配的 Pull Request</div>'}</div>`;
  }

  function parsePatchFiles(patch = '', meta = []) {
    const text = String(patch || ''); const files = []; let cur = null; let oldLine = 0; let newLine = 0;
    const ensure = () => { if (!cur) { cur = { path: meta[0]?.path || '', lines: [] }; files.push(cur); } return cur; };
    for (const raw of text.split('\n')) {
      if (raw.startsWith('diff --git ')) {
        const m = raw.match(/^diff --git (?:a\/)?(.*?) (?:b\/)(.*)$/);
        cur = { path: m ? m[2] : '', lines: [{ text: raw, kind: 'meta', path: m ? m[2] : '' }] }; files.push(cur); continue;
      }
      const f = ensure();
      const hm = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hm) { oldLine = Number(hm[1]); newLine = Number(hm[2]); f.lines.push({ text: raw, kind: 'hunk' }); continue; }
      if (raw.startsWith('+++ ')) {
        const p = raw.slice(4).replace(/^b\//, ''); if (p !== '/dev/null') f.path = p;
        f.lines.push({ text: raw, kind: 'meta' }); continue;
      }
      if (raw.startsWith('--- ') || raw.startsWith('index ') || raw.startsWith('new file') || raw.startsWith('deleted file')) { f.lines.push({ text: raw, kind: 'meta' }); continue; }
      if (raw.startsWith('+')) { f.lines.push({ text: raw, kind: 'add', line: newLine, side: 'RIGHT' }); newLine++; }
      else if (raw.startsWith('-')) { f.lines.push({ text: raw, kind: 'del', oldLine }); oldLine++; }
      else if (raw.startsWith('@@')) { f.lines.push({ text: raw, kind: 'hunk' }); }
      else { f.lines.push({ text: raw, kind: 'ctx', line: newLine, side: 'RIGHT' }); newLine++; }
    }
    return files.filter((f) => f.lines.length || f.path);
  }
  function reviewDiffHtml(patch, meta) {
    const files = parsePatchFiles(patch, meta);
    return files.map((f) => `<section class="card diff-file" data-diff-path="${esc(f.path)}"><div class="card-head"><strong class="mono">${esc(f.path)}</strong><span class="small dim">点击右侧行“评论”添加行级评审意见</span></div><div class="diff-table">${f.lines.map((l) => {
      const cls = l.kind === 'add' ? 'diff-add' : l.kind === 'del' ? 'diff-del' : l.kind === 'hunk' ? 'diff-hunk' : '';
      const no = l.line ? `<span class="line-no">${l.line}</span>` : `<span class="line-no">${l.oldLine || ''}</span>`;
      const btn = l.line != null && (l.kind === 'ctx' || l.kind === 'add') ? `<button type="button" class="btn diff-comment-btn" data-action="line-comment" data-path="${esc(f.path)}" data-line="${l.line}" data-side="RIGHT" aria-label="评论 ${esc(f.path)} 第 ${l.line} 行">评论</button>` : '<span class="line-no"></span>';
      const editor = l.line != null && (l.kind === 'ctx' || l.kind === 'add') ? `<div class="line-comment-editor hidden" data-path="${esc(f.path)}" data-line="${l.line}"><input type="text" class="line-comment-input" aria-label="行级评论 ${esc(f.path)}:${l.line}" placeholder="对此行提出意见…"><button type="button" class="btn btn-sm btn-primary" data-action="add-review-draft" data-path="${esc(f.path)}" data-line="${l.line}" data-side="RIGHT">加入评审草稿</button></div>` : '';
      return `<div class="diff-row-wrap" data-path="${esc(f.path)}"${l.line != null ? ` data-line="${l.line}"` : ''}><div class="diff-row ${cls}">${no}<span class="diff-text">${esc(l.text || ' ')}</span>${btn}</div>${editor}</div>`;
    }).join('')}</div></section>`).join('') || '<div class="empty small">暂无可展示的补丁</div>';
  }
  function syncDraftFromInput(input, trimBody = true) {
    const box = input.closest?.('.line-comment-editor') || input.parentElement;
    const path = box?.dataset?.path || input.dataset?.path; const line = Number(box?.dataset?.line || input.dataset?.line);
    if (!path || !line) return false;
    const body = String(input.value || (trimBody ? '' : ' '));
    const idx = state.reviewDrafts.findIndex((c) => c.path === path && Number(c.line) === line);
    if (body.trim()) {
      const item = { path, line, side: 'RIGHT', body: trimBody ? body.trim() : body };
      if (idx >= 0) state.reviewDrafts[idx] = item; else state.reviewDrafts.push(item);
    } else if (idx >= 0) state.reviewDrafts.splice(idx, 1);
    renderReviewDrafts();
    return !!body.trim();
  }
  function collectDomDrafts() {
    $$('.line-comment-editor input').forEach((input) => { if (String(input.value || '').trim()) syncDraftFromInput(input, true); });
  }
  function renderReviewDrafts() {
    const list = $('#reviewDraftsList'); if (!list) return;
    list.innerHTML = state.reviewDrafts.length ? state.reviewDrafts.map((c, i) => `<div class="alert small"><div class="row between"><b class="mono">${esc(c.path)}:${esc(c.line)}</b><button type="button" class="btn btn-sm btn-link" data-action="remove-review-draft" data-index="${i}">移除</button></div><div class="mt">${esc(c.body)}</div></div>`).join('') : '<div class="small muted">尚无行级评论草稿</div>';
    const count = $('#reviewDraftCount'); if (count) count.textContent = String(state.reviewDrafts.length);
  }

  async function pullDetailPage(number) {
    const [p, f] = await Promise.all([api('GET', `${repoBase()}/pulls/${encodeURIComponent(number)}`), api('GET', `${repoBase()}/pulls/${encodeURIComponent(number)}/files`).catch(() => ({ files: [], patch: '' }))]);
    const rd = p.readiness || {}; const reviews = p.reviews || []; const comments = p.comments || []; const inline = p.inline_comments || [];
    const draftKey = `${repoSlug(p) || state.repo.full_name}#${p.number}`;
    const key = `${ownerLogin(state.repo)}/${state.repo.name}#${p.number}`;
    if (state.reviewDraftPr !== key) { state.reviewDrafts = []; state.reviewDraftPr = key; }
    void draftKey;
    $('#main').innerHTML = `<div class="breadcrumb"><a href="${repoHash('pulls')}">Pull Requests</a> / #${esc(p.number)}</div>
      <div class="hero hero-compact"><div class="row between"><div><h1>${esc(p.title)} <span class="dim">#${esc(p.number)}</span> ${p.draft ? '<span class="badge badge-yellow">Draft</span>' : ''}</h1><div class="muted small mt"><span class="mono">${esc(p.head_branch)}</span> → <span class="mono">${esc(p.base_branch)}</span> · 由 ${esc(p.user?.username || '')} 创建 · 领先 ${p.compare?.ahead_by ?? '-'} 个提交</div></div>${statusBadge(p.state, p.state === 'merged' ? 'Merged' : p.state)}</div></div>
      <div class="split"><div>
        <div class="card mb"><div class="card-head"><h3>说明</h3><button type="button" class="btn btn-sm" data-action="edit-pr" data-number="${esc(p.number)}" data-title="${esc(p.title)}" data-body="${esc(p.body)}">编辑</button></div><div class="card-body"><div class="markdown markdown-flush">${markdown(p.body || '*暂无描述*')}</div></div></div>
        <div class="card mb"><div class="card-head"><h3>评审与讨论</h3><span class="small muted">审批通过：${esc(p.approvals || 0)}</span></div><div class="card-body">
          ${reviews.map((r) => `<div class="list-row review-item"><span class="badge badge-${r.state === 'APPROVED' ? 'green' : r.state === 'REQUEST_CHANGES' ? 'red' : ''}">${esc(r.state)}</span><div class="grow"><div>${esc(r.body || '已提交评审')}</div><div class="small dim">${ago(r.created_at)}</div></div></div>`).join('') || '<div class="muted small">尚无评审</div>'}
          ${p.state === 'open' ? `<div class="review-box"><label class="field"><span class="small muted">评审意见</span><input id="reviewBody" aria-label="评审意见" placeholder="评审意见（可选）…"></label><div class="row"><button type="button" class="btn btn-sm btn-success" data-action="review" data-state="APPROVED" data-number="${esc(p.number)}">✓ Approve</button><button type="button" class="btn btn-sm btn-danger" data-action="review" data-state="REQUEST_CHANGES" data-number="${esc(p.number)}">Request changes</button><button type="button" class="btn btn-sm" data-action="review" data-state="COMMENTED" data-number="${esc(p.number)}">Comment</button></div><div class="row mt small muted">行级评论草稿 <span id="reviewDraftCount" class="badge">${state.reviewDrafts.length}</span></div><div id="reviewDraftsList" class="mt"></div></div>` : ''}
          <hr class="sep"><h4>讨论评论 (${comments.length})</h4><div id="prComments">${comments.map((c) => `<div class="list-row review-item"><div class="grow"><div class="markdown markdown-flush">${markdown(c.body)}</div><div class="small dim mt">${esc(c.user?.username || '')} ${fmtDate(c.created_at)}</div></div></div>`).join('') || '<div class="empty small">暂无评论</div>'}</div>
          <div class="row mt"><label class="grow"><span class="sr-only">PR 评论</span><input id="prCommentBody" class="w-100" aria-label="添加 PR 评论" placeholder="添加 PR 评论…"></label><button type="button" class="btn btn-sm" data-action="pr-comment" data-number="${esc(p.number)}">发送</button></div>
        </div></div>
        <details class="card mb" open><summary class="card-head"><span>文件变更 (${f.files?.length || 0})</span><span class="small muted">行级评审 Diff</span></summary><div class="card-body">${reviewDiffHtml(f.patch || '', f.files || [])}</div></details>
        ${inline.length ? `<div class="card mb"><div class="card-head"><span>行级评审意见 (${inline.length})</span></div>${inline.map((c) => `<div class="list-row"><div class="grow"><div class="small mono muted">${esc(c.path)}:${esc(c.line ?? '')}</div><div>${esc(c.body)}</div></div></div>`).join('')}</div>` : ''}
      </div><aside><div class="card card-pad"><h3>合并门禁</h3>${rd.ready ? '<div class="alert alert-success">✓ 所有分支规则与检查均已满足</div>' : `<div class="alert ${rd.reasons?.some((r) => r.includes('冲突')) ? 'alert-error' : 'alert-warn'}">${(rd.reasons || ['PR 未处于开放状态']).map((r) => `<div>• ${esc(r)}</div>`).join('')}</div>`}<div class="row mb">${(rd.statuses || []).map((s) => `<span class="badge badge-${s.state === 'success' ? 'green' : s.state === 'pending' ? 'yellow' : 'red'}">${esc(s.context)}: ${esc(s.state)}</span>`).join('') || '<span class="small muted">暂无 CI 状态报告</span>'}</div>${p.state === 'open' ? `<div class="field"><label for="mergeMethod">合并策略</label><select id="mergeMethod"><option value="merge">Merge commit</option><option value="squash">Squash and merge</option><option value="rebase">Rebase and merge</option></select></div><label class="check-field"><input type="checkbox" id="deleteHead"> 合并后删除源分支</label><button type="button" class="btn btn-success w-100" data-action="merge-pr" data-number="${esc(p.number)}">Merge Pull Request</button><button type="button" class="btn btn-sm w-100 mt" data-action="enqueue-pr" data-number="${esc(p.number)}">加入合并队列</button><hr class="sep"><div class="row"><button type="button" class="btn btn-sm" data-action="update-pr-branch" data-number="${esc(p.number)}">更新 Base 代码</button><button type="button" class="btn btn-sm btn-link" data-action="close-pr" data-number="${esc(p.number)}">关闭 PR</button></div>` : (p.merge_commit_sha ? `<div class="small muted">合并提交 <span class="mono">${esc(shortSha(p.merge_commit_sha))}</span> · ${fmtDate(p.merged_at)}</div>` : `<button type="button" class="btn btn-sm" data-action="reopen-pr" data-number="${esc(p.number)}">重新打开</button>`)}</div></aside></div>`;
    renderReviewDrafts();
  }

  async function releasesPage() {
    const rels = await api('GET', `${repoBase()}/releases`);
    $('#main').innerHTML = `<div class="toolbar"><h2>Releases</h2><button type="button" class="btn btn-sm btn-primary right" data-action="new-release">＋ 新建 Release</button></div><div class="card">${(rels || []).map((r) => `<div class="list-row"><span>🏷</span><div class="grow"><div class="release-title">${esc(r.title || r.name)} <span class="mono muted">${esc(r.tag_name)}</span></div><div class="small muted">${r.draft ? '<span class="badge badge-yellow">Draft</span>' : ''} ${r.prerelease ? '<span class="badge badge-purple">Pre-release</span>' : ''} ${ago(r.created_at)}</div><div class="markdown mt markdown-flush">${markdown(r.body)}</div><div class="row mt">${(r.assets || []).map((a) => `<a class="btn btn-sm" href="/api/v1/assets/${encodeURIComponent(a.id)}">⬇ ${esc(a.name)} (${sizeFmt(a.size)})</a>`).join('')}</div></div><div class="row"><a class="btn btn-sm" href="${repoBase()}/archive/tar.gz?ref=${encodeURIComponent(r.tag_name)}" data-action="download-archive">下载 tar.gz</a><button type="button" class="btn btn-sm btn-link" data-action="upload-asset" data-release="${esc(r.id)}">传资产</button><button type="button" class="btn btn-sm btn-link" data-action="delete-release" data-release="${esc(r.id)}">删除</button></div></div>`).join('') || '<div class="empty">暂无 Release</div>'}</div>`;
  }
  async function wikiPage(slug) {
    let pages = []; try { pages = await api('GET', `${repoBase()}/wiki`); } catch (e) { if (e.status !== 410) throw e; }
    pages = Array.isArray(pages) ? pages : (pages.items || []);
    let current = null;
    if (slug) current = await api('GET', `${repoBase()}/wiki/${encodeURIComponent(slug)}`).catch(() => null);
    else if (pages[0]) current = await api('GET', `${repoBase()}/wiki/${encodeURIComponent(pages[0].slug)}`).catch(() => null);
    $('#main').innerHTML = `<div class="toolbar"><h2>Wiki</h2><button type="button" class="btn btn-sm btn-primary right" data-action="new-wiki">新建页面</button></div><div class="split-wide"><div class="card"><div class="card-head"><span>页面</span></div>${pages.map((p) => `<div class="file-row"><a class="grow" href="${repoHash('wiki', '/' + encodeURIComponent(p.slug))}">${esc(p.title)}</a><button type="button" class="btn btn-sm btn-link" data-action="edit-wiki" data-slug="${esc(p.slug)}">编辑</button></div>`).join('') || '<div class="empty">暂无页面</div>'}</div><div>${current ? `<div class="card"><div class="card-head"><h3>${esc(current.title)}</h3><button type="button" class="btn btn-sm" data-action="edit-wiki" data-slug="${esc(current.slug)}">编辑页面</button></div><div class="markdown">${markdown(current.content)}</div></div><p class="small muted">Wiki 同步保存在独立的 .wiki.git 仓库中，修订历史共 ${current.revisions?.length || 0} 版。</p>` : '<div class="card empty">创建 Wiki 首页开始记录项目知识</div>'}</div></div>`;
  }

  async function vibePage(query = {}) {
    const [sessions, cps, agents, queue] = await Promise.all([
      api('GET', `${repoBase()}/vibe/sessions`), api('GET', `${repoBase()}/vibe/checkpoints`),
      api('GET', `${repoBase()}/vibe/agents`), api('GET', `${repoBase()}/vibe/merge-queue`)
    ]);
    const selectedId = query.session || state.sessionId || sessions[0]?.id;
    state.sessionId = selectedId;
    const replay = selectedId ? await api('GET', `${repoBase()}/vibe/sessions/${encodeURIComponent(selectedId)}`).catch(() => null) : null;
    $('#main').innerHTML = `<div class="hero hero-compact"><div class="row between"><div><span class="badge badge-purple">VIBE CODING WORKSPACE</span><h1 class="mt vibe-title">AI 编程会话、检查点与多智能体协作</h1><p class="vibe-sub">每一个关键节点都是可恢复的真实 Git 提交对象，不污染分支，不丢失实验。</p></div><div class="row"><button type="button" class="btn btn-primary" data-action="new-session">＋ 新建会话</button><button type="button" class="btn" data-action="quick-checkpoint">✦ 立即检查点</button><button type="button" class="btn" data-action="open-risk-scan">安全/风险扫描</button></div></div></div>
      <div class="stats-grid"><div class="metric">会话数<b>${sessions.length}</b></div><div class="metric">检查点<b>${cps.length}</b></div><div class="metric">活跃智能体<b>${agents.filter((a) => a.status !== 'completed').length}</b></div><div class="metric">合并队列<b>${queue.filter((q) => q.status === 'queued').length}</b></div></div>
      <div class="vibe-layout">
        <div class="card"><div class="card-head"><span>AI 会话</span></div>${sessions.map((s) => `<a href="${repoHash('vibe')}?session=${encodeURIComponent(s.id)}" class="list-row session-row ${s.id === selectedId ? 'selected' : ''}"><div class="row between w-100"><strong>${esc(s.name)}</strong><span class="badge ${s.status === 'active' ? 'badge-green' : ''}">${esc(s.status)}</span></div><div class="small muted mt">${esc(s.agent)} ${esc(s.model || '')} · ${esc(s.events_count)} 事件</div><div class="small dim mono">${esc(s.branch)}</div></a>`).join('') || '<div class="empty small">还没有会话<br>AI 编码前先创建一个</div>'}</div>
        <div class="card"><div class="card-head"><span>${replay ? esc(replay.session.name) : '会话时间线'}</span>${replay ? `<div class="row"><button type="button" class="btn btn-sm" data-action="session-event" data-session="${esc(replay.session.id)}">记录事件</button><button type="button" class="btn btn-sm" data-action="fork-session" data-session="${esc(replay.session.id)}">Fork</button><button type="button" class="btn btn-sm" data-action="export-context" data-session="${esc(replay.session.id)}">导出 LLM 上下文</button><button type="button" class="btn btn-sm btn-primary" data-action="checkpoint-session" data-session="${esc(replay.session.id)}" data-branch="${esc(replay.session.branch)}">打检查点</button></div>` : ''}</div>${replay ? `<div class="card-body timeline-meta"><div class="small muted">目标：${esc(replay.session.goal || '未填写')}</div><div class="row small muted mt"><span>Agent: <b>${esc(replay.session.agent)}</b></span><span>Base: <code>${shortSha(replay.session.base_sha)}</code></span><span>分支: <code>${esc(replay.session.branch)}</code></span><span>AI 溯源提交: ${replay.stats?.commits || 0}</span></div></div><div class="card-body max-h"><div class="timeline">${(replay.timeline || []).map((x) => x.kind === 'event' ? `<div class="timeline-item"><div class="row between"><span><b>${esc(x.data.type)}</b> <span class="small muted">${esc(x.data.role)}</span></span><span class="small dim">${fmtDate(x.data.at)}</span></div><div class="event-content">${esc(x.data.content)}</div></div>` : `<div class="timeline-item"><div class="row between"><span class="badge badge-purple">✦ 检查点 · ${esc(x.data.label)}</span><span class="small dim">${ago(x.data.at)}</span></div><div class="small mt">${esc(x.data.summary)} <a href="${repoHash('commit', '/' + encodeURIComponent(x.data.commit_sha))}" class="mono">${shortSha(x.data.commit_sha)}</a></div></div>`).join('') || '<div class="empty">时间线暂无事件</div>'}</div></div>` : '<div class="empty">选择一个会话查看提示词、决策和检查点时间线</div>'}</div>
        <div class="card"><div class="card-head"><span>可恢复检查点</span><span class="badge">${cps.length}</span></div><div class="max-h">${cps.map((c) => `<div class="list-row stack"><div class="row between w-100"><strong>${esc(c.label)}</strong><span class="badge badge-${c.risk?.blocked ? 'red' : c.risk?.score ? 'yellow' : 'green'}">风险 ${esc(c.risk?.score ?? 0)}</span></div><div class="small muted mt">${esc(c.summary)}</div><div class="row small mt w-100"><a class="mono" href="${repoHash('commit', '/' + encodeURIComponent(c.commit_sha))}">${shortSha(c.commit_sha)}</a><span class="dim">${esc(c.branch)}</span><button type="button" class="btn btn-sm right" data-action="restore-checkpoint" data-cp="${esc(c.id)}">安全回滚</button></div></div>`).join('') || '<div class="empty small">暂无检查点</div>'}</div></div>
      </div>
      <div class="grid grid-2 mt"><div class="card"><div class="card-head"><h3>并行智能体（独立分支 / Worktree）</h3><button type="button" class="btn btn-sm btn-primary" data-action="spawn-agent">＋ 启动智能体</button></div>${agents.map((a) => `<div class="list-row"><div class="grow"><div class="row"><strong>${esc(a.name)}</strong>${statusBadge(a.status)}<span class="mono small muted">${esc(a.branch)}</span></div><div class="small muted mt">${esc(a.task)}</div><div class="progress mt"><i style="width:${progressWidth(a.progress)}%"></i></div></div><div class="row"><button type="button" class="btn btn-sm" data-action="sync-agent" data-agent="${esc(a.id)}">同步</button><button type="button" class="btn btn-sm" data-action="agent-merge" data-branch="${esc(a.branch)}">入队合并</button><button type="button" class="btn btn-sm btn-link" data-action="remove-agent" data-agent="${esc(a.id)}">移除</button></div></div>`).join('') || '<div class="empty small">让多个 AI Agent 在独立分支上并行工作，再按队列合并</div>'}</div>
      <div class="card"><div class="card-head"><h3>串行合并队列</h3><button type="button" class="btn btn-sm" data-action="enqueue-branch">＋ 添加分支</button></div>${queue.map((q) => `<div class="list-row"><span class="badge mono">#${esc(q.position)}</span><div class="grow"><b>${esc(q.branch)}</b> → ${esc(q.target_branch)}<div class="small muted">${statusBadge(q.status)} ${q.result?.sha ? `<span class="mono">${esc(shortSha(q.result.sha))}</span>` : ''} ${q.result?.error ? `<span class="error-text">${esc(q.result.error)}</span>` : ''}</div></div></div>`).join('') || '<div class="empty small">合并队列为空</div>'}<div class="card-pad"><button type="button" class="btn btn-sm" data-action="process-queue">立即处理队列</button></div></div></div>`;
    clearVibeTimer();
    if (agents.some((a) => ['running', 'working'].includes(a.status))) {
      vibeTimer = setTimeout(() => {
        vibeTimer = null; const { parts } = parseRoute();
        if (parts[0] === 'repo' && parts[3] === 'vibe') route(); else clearVibeTimer();
      }, 3000);
    }
  }

  async function actionsPage() {
    const [w, runs] = await Promise.all([api('GET', `${repoBase()}/workflows`), api('GET', `${repoBase()}/workflow-runs`)]);
    $('#main').innerHTML = `<div class="toolbar"><h2>CI / 工作流</h2><span class="small muted">支持 .github/workflows/*.yml 或 .vibe/workflows/*.json 中的 run 步骤</span><div class="right row"><button type="button" class="btn btn-sm" data-action="refresh-actions">刷新运行记录</button><button type="button" class="btn btn-sm" data-action="workflow-guide">工作流格式说明</button></div></div><div class="grid grid-2"><div class="card"><div class="card-head"><h3>工作流定义 (${w.workflows.length})</h3></div>${w.workflows.map((x) => `<div class="list-row"><div class="grow"><b>${esc(x.name)}</b><div class="small mono muted">${esc(x.path)}</div></div><button type="button" class="btn btn-sm btn-primary" data-action="dispatch-workflow" data-path="${esc(x.path)}">运行</button></div>`).join('') || '<div class="empty small">提交 .github/workflows/ci.yml 后可在此触发</div>'}</div><div class="card"><div class="card-head"><h3>运行记录</h3><button type="button" class="btn btn-sm btn-link" data-action="refresh-actions">手动刷新</button></div>${runs.map((r) => `<div class="list-row"><div class="grow"><button type="button" class="btn btn-link" data-action="workflow-logs" data-run="${esc(r.id)}"><b>${esc(r.workflow_name)}</b></button><div class="small muted">${esc(r.event)} · <span class="mono">${shortSha(r.sha)}</span> · ${ago(r.created_at)}</div></div>${statusBadge(r.conclusion || r.status)}</div>`).join('') || '<div class="empty small">尚无运行记录（push 事件会自动触发匹配的工作流）</div>'}</div></div>`;
  }

  async function settingsPage() {
    const r = state.repo; const [rules, hooks, collabs] = await Promise.all([api('GET', `${repoBase()}/rules`), api('GET', `${repoBase()}/hooks`), api('GET', `${repoBase()}/collaborators`)]);
    $('#main').innerHTML = `<div class="grid grid-2"><div class="card card-pad"><h3>仓库设置</h3><form id="repoSettingsForm"><label class="field"><span>描述</span><input name="description" value="${esc(r.description)}"></label><label class="field"><span>默认分支</span><input name="default_branch" value="${esc(r.default_branch)}"></label><label class="check-field"><input type="checkbox" name="private" ${r.private ? 'checked' : ''}> 私有仓库</label><label class="check-field"><input type="checkbox" name="issues_enabled" ${r.issues_enabled ? 'checked' : ''}> 启用 Issues</label><label class="check-field"><input type="checkbox" name="wiki_enabled" ${r.wiki_enabled ? 'checked' : ''}> 启用 Wiki</label><label class="check-field"><input type="checkbox" name="archived" ${r.archived ? 'checked' : ''}> 归档仓库（只读）</label><label class="field"><span>网站</span><input name="website" value="${esc(r.website)}"></label><button type="submit" class="btn btn-primary btn-sm">保存设置</button></form></div>
      <div class="card card-pad"><h3>协作者</h3><div class="row mb"><input id="collabName" class="grow" aria-label="协作者用户名" placeholder="用户名"><select id="collabRole" aria-label="协作者权限"><option value="read">Read</option><option value="triage">Triage</option><option value="write" selected>Write</option><option value="maintain">Maintain</option><option value="admin">Admin</option></select><button type="button" class="btn btn-sm btn-primary" id="addCollab">添加</button></div>${collabs.map((c) => `<div class="list-row"><div class="grow">${esc(c.username)}</div><span class="badge">${esc(c.role)}</span></div>`).join('') || '<div class="small muted">暂无协作者</div>'}</div>
      <div class="card card-pad"><h3>分支保护规则</h3>${rules.map((x) => `<div class="list-row"><div class="grow"><b class="mono">${esc(x.pattern)}</b><div class="small muted">${x.require_pr ? '必须 PR · ' : ''}审批 ${esc(x.required_approvals)} · ${x.require_checks ? '必需 CI · ' : ''}${x.linear_history ? '线性历史' : ''}</div></div><button type="button" class="btn btn-sm btn-link" data-action="delete-rule" data-rule="${esc(x.id)}">删除</button></div>`).join('') || '<div class="small muted mb">尚未配置规则</div>'}<hr class="sep"><form id="ruleForm" class="mt"><div class="row"><label class="grow"><span class="sr-only">规则匹配模式</span><input name="pattern" aria-label="规则匹配模式" placeholder="main 或 release/*" class="w-100" required></label></div><label class="check-field"><input type="checkbox" name="require_pr"> 必须通过 PR 合并</label><div class="row"><label class="small">最少审批人数 <input type="number" name="required_approvals" value="0" min="0" class="num-input"></label><label class="check-field"><input type="checkbox" name="require_checks"> 必须通过 CI 检查</label><label class="check-field"><input type="checkbox" name="linear_history"> 线性历史</label></div><label class="check-field"><input type="checkbox" name="bypass_admins"> 允许管理员绕过</label><button type="submit" class="btn btn-sm btn-primary">添加规则</button></form></div>
      <div class="card card-pad"><h3>Webhooks</h3>${hooks.map((h) => `<div class="list-row"><div class="grow"><b class="mono small">${esc(h.url)}</b><div class="small muted">${(h.events || []).map(esc).join(', ')} · ${h.active ? '启用' : '停用'}</div></div><button type="button" class="btn btn-sm btn-link" data-action="delete-hook" data-hook="${esc(h.id)}">删除</button></div>`).join('') || '<div class="small muted">尚无 Webhook</div>'}<hr class="sep"><form id="hookForm" class="mt"><div class="field"><label>Webhook URL<input name="url" placeholder="https://example.com/webhook" required></label></div><div class="field"><label>签名密钥<input name="secret" placeholder="HMAC 签名密钥（可选）"></label></div><div class="field"><label>事件列表<input name="events" value="push,pull_request,issues,release" placeholder="事件，逗号分隔"></label></div><button type="submit" class="btn btn-sm btn-primary">添加 Webhook</button></form></div>
      <div class="card card-pad danger-card"><h3>危险操作</h3><p class="small muted">删除仓库会同时删除磁盘上的 Git 裸仓库，不可恢复。</p><button type="button" class="btn btn-danger btn-sm" data-action="delete-repo">删除仓库</button></div>
      <div class="card card-pad"><h3>服务端 Git 命令执行器</h3><p class="small muted">可对当前仓库执行受控非交互 Git 子命令（如 rev-list、fsck、format-patch、cherry-pick 后可选推回）。</p><div class="row"><label class="grow"><span class="sr-only">Git 子命令</span><input id="gitExecCmd" aria-label="Git 子命令" class="mono w-100" value="rev-list --count HEAD"></label><button type="button" class="btn btn-sm" id="runGitExec">执行</button></div><pre id="gitExecOut" class="event-content mt hidden"></pre></div></div>`;
    const bindForm = (id, fn) => $(id).addEventListener('submit', async (e) => { e.preventDefault(); const btn = e.target.querySelector('[type=submit]'); if (btn) btn.disabled = true; try { await fn(e); } catch (err) { toast(detailMessage(err), 'error'); } finally { if (btn) btn.disabled = false; } });
    bindForm('#repoSettingsForm', async (e) => { const f = new FormData(e.target); await api('PATCH', repoBase(), { description: f.get('description'), default_branch: f.get('default_branch'), private: f.has('private'), issues_enabled: f.has('issues_enabled'), wiki_enabled: f.has('wiki_enabled'), archived: f.has('archived'), website: f.get('website') }); toast('仓库设置已保存'); state.repo = await api('GET', repoBase()); setRepoHeader(state.repo, 'settings'); });
    $('#addCollab').addEventListener('click', async (e) => { const b = e.currentTarget; b.disabled = true; try { await api('PUT', `${repoBase()}/collaborators/${encodeURIComponent($('#collabName').value)}`, { role: $('#collabRole').value }); toast('协作者已添加'); route(); } catch (err) { toast(detailMessage(err), 'error'); } finally { b.disabled = false; } });
    bindForm('#ruleForm', async (e) => { const f = new FormData(e.target); await api('POST', `${repoBase()}/rules`, { pattern: f.get('pattern'), require_pr: f.has('require_pr'), required_approvals: Number(f.get('required_approvals')), require_checks: f.has('require_checks'), linear_history: f.has('linear_history'), bypass_admins: f.has('bypass_admins') }); toast('分支规则已创建'); route(); });
    bindForm('#hookForm', async (e) => { const f = new FormData(e.target); await api('POST', `${repoBase()}/hooks`, { url: f.get('url'), secret: f.get('secret'), events: String(f.get('events')).split(',').map((s) => s.trim()), test: false }); toast('Webhook 已创建'); route(); });
    $('#runGitExec').addEventListener('click', async (e) => { e.currentTarget.disabled = true; try { const parts = $('#gitExecCmd').value.trim().split(/\s+/); const res = await api('POST', `${repoBase()}/git/exec`, { command: parts[0], args: parts.slice(1) }); const el = $('#gitExecOut'); el.classList.remove('hidden'); el.textContent = `exit=${res.exit_code}\n${res.stdout}\n${res.stderr}`; } catch (err) { toast(err.message, 'error'); } finally { $('#runGitExec').disabled = false; } });
  }

  function openModal(title, html, onSubmit, submitLabel = '确定') {
    if (!$('#modalRoot').innerHTML) modalReturnFocus = document.activeElement;
    const root = $('#modalRoot');
    root.innerHTML = `<div class="modal-backdrop"><div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}"><div class="modal-head"><h3>${esc(title)}</h3><button type="button" class="btn btn-sm btn-link" data-close-modal aria-label="关闭弹窗">✕</button></div><form id="modalForm"><div class="modal-body">${html}</div><div class="modal-foot"><button type="button" class="btn" data-close-modal>取消</button>${onSubmit ? `<button type="submit" class="btn btn-primary">${esc(submitLabel)}</button>` : ''}</div></form></div></div>`;
    $$('[data-close-modal]', root).forEach((b) => b.addEventListener('click', () => closeModal()));
    $('.modal-backdrop', root).addEventListener('mousedown', (e) => { if (e.target.classList.contains('modal-backdrop')) closeModal(); });
    const form = $('#modalForm', root);
    form.addEventListener('submit', async (e) => {
      e.preventDefault(); const fd = new FormData(form); const data = Object.fromEntries(fd.entries());
      $$('input[type=checkbox]', form).forEach((c) => { data[c.name] = c.checked; });
      const submitBtn = form.querySelector('[type=submit]'); if (submitBtn) submitBtn.disabled = true;
      try {
        const result = onSubmit ? await onSubmit(data, fd, form) : undefined;
        if (result !== false) closeModal();
      } catch (err) { toast(detailMessage(err), 'error'); if (submitBtn?.isConnected !== false && submitBtn) submitBtn.disabled = false; }
    });
    setTimeout(() => { const first = form.querySelector('input:not([type=hidden]),textarea,select,button'); try { first?.focus(); } catch {} }, 0);
  }
  function openLogin() {
    openModal('登录 VibeGit', `<p class="small muted">首次启动管理员密码见服务端控制台或 <code>data/initial-admin-password.txt</code>（也可设置 <code>VIBEGIT_ADMIN_PASSWORD</code>）。</p><div class="field"><label>用户名<input name="username" value="${esc(state.user?.username || 'admin')}" autocomplete="username"></label></div><div class="field"><label>密码<input type="password" name="password" value="" placeholder="输入密码（使用令牌登录时可留空）" autocomplete="current-password"></label></div><div class="field"><label>粘贴令牌登录（可选）<input name="token" placeholder="vgp_..." aria-label="登录令牌"></label></div><p class="small dim">密码或令牌至少填写一项；若两者同时填写，将优先使用密码登录。</p>`, async (d) => {
      const password = String(d.password || ''); const token = String(d.token || '').trim();
      if (!password && !token) throw new Error('请填写密码或粘贴令牌');
      if (password) {
        const r = await api('POST', '/api/v1/auth/login', { username: d.username, password });
        state.token = r.token; state.user = r.user; localStorage.setItem('vg_token', state.token);
      } else {
        const prev = state.token; state.token = token;
        try { const r = await api('GET', '/api/v1/user'); state.user = r.user; localStorage.setItem('vg_token', token); }
        catch (err) { state.token = prev; state.user = null; throw new Error('令牌无效或已过期'); }
      }
      renderUser(); toast('登录成功'); closeModal(); await route();
      return false;
    }, '登录');
  }
  function openNewRepo() {
    openModal('新建托管仓库', `<div class="form-grid"><label class="field"><span>仓库名称</span><input name="name" placeholder="my-vibe-app" required></label><label class="field"><span>所属用户或组织</span><input name="owner" value="${esc(state.user?.username || '')}"></label></div><label class="field"><span>描述</span><input name="description" placeholder="这个项目做什么…"></label><label class="check-field"><input type="checkbox" name="private"> 私有仓库</label><label class="check-field"><input type="checkbox" name="auto_init" checked> 初始化 README</label><label class="row small">.gitignore <select name="gitignore"><option value="">无</option><option value="node">Node.js</option><option value="python">Python</option><option value="rust">Rust</option></select></label><hr class="sep"><label class="field"><span>从外部 URL 导入（可选，http/https 镜像 URL）</span><input name="import_url" placeholder="https://github.com/user/repo.git"></label>`, async (d) => {
      const r = await api('POST', '/api/v1/user/repos', { ...d, owner: d.owner || undefined, auto_init: !!d.auto_init, readme: !!d.auto_init });
      toast('仓库创建成功'); location.hash = `#/repo/${encodeURIComponent(ownerLogin(r) || r.full_name.split('/')[0])}/${encodeURIComponent(r.name || r.full_name.split('/')[1])}/code`;
    }, '创建仓库');
  }
  function openFileEditor(filePath = '', content = '') {
    const branch = state.currentBranch || state.repo.default_branch;
    openModal(filePath ? `编辑 ${filePath}` : '新建文件', `<label class="field"><span>文件路径</span><input name="path" value="${esc(filePath)}" placeholder="src/index.js" required></label><label class="field"><span>目标分支</span><input name="branch" value="${esc(branch)}" required></label><label class="field"><span>文件内容</span><textarea name="content" rows="16" class="code-editor">${esc(content)}</textarea></label><label class="field"><span>提交说明</span><input name="message" value="${filePath ? esc('Update ' + filePath) : 'Add file via VibeGit'}" required></label>`, async (d) => {
      await api('PUT', `${repoBase()}/contents/${String(d.path).split('/').map(encodeURIComponent).join('/')}`, { content: d.content, branch: d.branch, message: d.message });
      toast('文件已提交'); location.hash = repoCodeQuery(d.branch, d.path);
    }, '提交更改');
  }
  function openNewPR() {
    const names = state.branches.length ? state.branches.map((b) => b.name) : [state.repo.default_branch];
    openModal('新建 Pull Request', `<div class="row mb"><label class="field grow"><span>Base（合入分支）</span><select name="base">${names.map((b) => `<option value="${esc(b)}" ${b === state.repo.default_branch ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select></label><label class="field grow"><span>Head（来源分支）</span><input name="head" list="branchList" placeholder="feature/vibe" required><datalist id="branchList">${names.map((b) => `<option value="${esc(b)}">`).join('')}</datalist></label></div><label class="field"><span>标题</span><input name="title" required></label><label class="field"><span>描述</span><textarea name="body" placeholder="改了什么？为什么这样改？"></textarea></label><label class="check-field"><input type="checkbox" name="draft"> 草稿 PR</label>`, async (d) => {
      const p = await api('POST', `${repoBase()}/pulls`, { ...d, head_branch: d.head, base_branch: d.base }); toast('PR 已创建'); location.hash = `${repoHash('pulls')}/${encodeURIComponent(p.number)}`;
    }, '创建 PR');
  }
  function openNewSession() {
    openModal('启动 Vibe Coding 会话', `<label class="field"><span>会话名称</span><input name="name" placeholder="实现用户认证" required></label><label class="field"><span>目标 / Prompt</span><textarea name="goal" placeholder="详细描述希望 AI 完成的目标与验收标准…"></textarea></label><label class="field"><span>项目规范 / 约束（AGENTS.md / Spec）</span><textarea name="spec" placeholder="代码风格、不可触碰的模块、测试要求…"></textarea></label><div class="row"><label class="field grow"><span>Agent</span><select name="agent"><option value="codex">Codex</option><option value="claude">Claude Code</option><option value="cursor">Cursor</option><option value="kimi">Kimi Code</option><option value="custom">其他</option></select></label><label class="field grow"><span>模型</span><input name="model" placeholder="模型名称"></label></div><label class="check-field"><input type="checkbox" name="create_branch" checked> 同时从默认分支创建会话分支</label>`, async (d) => {
      if (d.create_branch) {
        const suffix = Math.random().toString(36).slice(2, 8).padEnd(6, '0');
        d.branch = `vibe/${d.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24).replace(/^-|-$/g, '') || 'session'}-${suffix}`;
      }
      const s = await api('POST', `${repoBase()}/vibe/sessions`, d); state.sessionId = s.id; toast('会话已启动'); location.hash = `${repoHash('vibe')}?session=${encodeURIComponent(s.id)}`;
    }, '启动会话');
  }

  async function downloadUrl(url, filename) {
    const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};
    const r = await fetch(url, { headers }); if (!r.ok) throw new Error(`下载失败（HTTP ${r.status}）`);
    const blob = await r.blob(); const obj = URL.createObjectURL(blob);
    const link = document.createElement('a'); link.href = obj; link.download = filename || ''; document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(obj), 1000);
  }

  const busyLabels = { review: 'review', 'merge-pr': 'merge', 'enqueue-pr': 'enqueue' };
  async function globalClick(e) {
    const btn = e.target.closest('[data-action]'); if (!btn || btn.disabled) return;
    const a = btn.dataset.action;
    if (!a) return;
    e.preventDefault();
    const key = `${a}:${btn.dataset.number || btn.dataset.id || btn.dataset.path || btn.dataset.run || btn.dataset.agent || btn.dataset.slug || btn.dataset.branch || ''}`;
    if (pendingActions.has(key)) return;
    pendingActions.add(key); if (btn.tagName === 'BUTTON') btn.disabled = true;
    try {
      if (a === 'new-repo') { if (!state.user) return openLogin(); openNewRepo(); }
      else if (a === 'quickstart') openModal('CLI 与 Agent 快速上手', `<pre class="event-content max-content"># 在项目目录使用 vg 命令\nnode bin/vg.js auth login --username ${esc(state.user?.username || 'your-username')}\nnode bin/vg.js auth setup-git\nnode bin/vg.js repo create hello-vibe --gitignore node\nnode bin/vg.js clone ${esc(state.user?.username || 'your-username')}/hello-vibe\n\n# 启动 MCP Server\nnode src/mcp.js</pre>`);
      else if (a === 'star') { const next = !state.repo.starred; await api(next ? 'PUT' : 'DELETE', `${repoBase()}/star`, next ? {} : undefined); state.repo.starred = next; state.repo.stars_count = Math.max(0, (Number(state.repo.stars_count) || 0) + (next ? 1 : -1)); btn.textContent = `${next ? '★ 已 Star' : '☆ Star'} (${state.repo.stars_count})`; toast(next ? '已 Star' : '已取消 Star'); }
      else if (a === 'fork') { const f = await api('POST', `${repoBase()}/fork`, {}); toast('Fork 完成'); location.hash = `#/repo/${encodeURIComponent(ownerLogin(f))}/${encodeURIComponent(f.name)}/code`; }
      else if (a === 'copy-clone') copy(state.repo.clone_url || `${location.origin}/${repoSlug(state.repo)}.git`);
      else if (a === 'copy-text') copy(btn.dataset.text || '');
      else if (a === 'download-archive' || a === 'download-raw') { const href = btn.getAttribute('href'); const name = btn.dataset.filename || href.split('/').pop().split('?')[0] || 'download'; await downloadUrl(href, name); }
      else if (a === 'new-file') openFileEditor();
      else if (a === 'edit-file') {
        const p = btn.dataset.path || ''; let content = state.fileCache[`${state.currentRef}:${p}`] ?? state.fileCache[p];
        if (content === undefined) { const b = await api('GET', `${repoBase()}/git/blob?ref=${encodeURIComponent(state.currentRef || state.repo.default_branch)}&path=${encodeURIComponent(p)}`); content = blobText(b); state.fileCache[p] = content; }
        openFileEditor(p, content);
      }
      else if (a === 'upload-file') openFileEditor();
      else if (a === 'quick-checkpoint' || a === 'checkpoint-session') {
        const body = { label: `检查点 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}` }; if (btn.dataset.session) body.session_id = btn.dataset.session; if (btn.dataset.branch) body.branch = btn.dataset.branch;
        const cp = await api('POST', `${repoBase()}/vibe/checkpoints`, body); toast(`检查点已创建：${shortSha(cp.commit_sha)}（风险 ${cp.risk?.score ?? 0}）`); route();
      }
      else if (a === 'restore-checkpoint') { if (!confirm('回滚将把对应分支指向该检查点。原分支状态会自动保存到安全分支，继续？')) return; const r = await api('POST', `${repoBase()}/vibe/checkpoints/${encodeURIComponent(btn.dataset.cp)}/restore`, {}); toast(`已回滚，原状态保存在 ${r.safety_branch || '新分支'}`); route(); }
      else if (a === 'new-branch') openModal('新建分支', `<label class="field"><span>分支名</span><input name="name" placeholder="feature/my-idea" required></label><label class="field"><span>基于</span><input name="from" value="${esc(state.repo.default_branch)}"></label>`, async (d) => { await api('POST', `${repoBase()}/branches`, d); toast('分支已创建'); route(); });
      else if (a === 'new-tag') openModal('新建标签', `<label class="field"><span>标签名</span><input name="name" placeholder="v1.0.0" required></label><label class="field"><span>目标提交</span><input name="target" value="${esc(state.repo.default_branch)}"></label><label class="field"><span>说明</span><input name="message"></label>`, async (d) => { await api('POST', `${repoBase()}/tags`, d); toast('标签已创建'); route(); });
      else if (a === 'delete-branch') { if (confirm(`删除分支 ${btn.dataset.branch}？`)) { await api('DELETE', `${repoBase()}/branches/${encodeURIComponent(btn.dataset.branch)}`); toast('分支已删除'); route(); } }
      else if (a === 'delete-tag') { await api('DELETE', `${repoBase()}/tags/${encodeURIComponent(btn.dataset.tag)}`); route(); }
      else if (a === 'rebase-branch') { await api('POST', `${repoBase()}/branches/${encodeURIComponent(btn.dataset.branch)}/rebase`, { onto: state.repo.default_branch }); toast('Rebase 完成'); }
      else if (a === 'filter-issue') { state.issueFilter = btn.dataset.value; await issuesPage(); }
      else if (a === 'new-issue') openModal('新建 Issue', `<label class="field"><span>标题</span><input name="title" required></label><label class="field"><span>内容</span><textarea name="body"></textarea></label><label class="field"><span>标签（逗号分隔）</span><input name="labels" placeholder="bug, enhancement"></label>`, async (d) => { const i = await api('POST', `${repoBase()}/issues`, { ...d, labels: d.labels ? d.labels.split(',') : [] }); location.hash = `${repoHash('issues')}/${encodeURIComponent(i.number)}`; }, '创建 Issue');
      else if (a === 'toggle-issue') { await api('PATCH', `${repoBase()}/issues/${encodeURIComponent(btn.dataset.number)}`, { state: btn.dataset.state === 'open' ? 'closed' : 'open' }); await route(); }
      else if (a === 'lock-issue') {
        const locked = btn.dataset.locked !== undefined ? btn.dataset.locked === 'true' : /解锁/.test(btn.textContent || '');
        if (locked) await api('DELETE', `${repoBase()}/issues/${encodeURIComponent(btn.dataset.number)}/lock`);
        else await api('POST', `${repoBase()}/issues/${encodeURIComponent(btn.dataset.number)}/lock`, {});
        toast(locked ? 'Issue 已解锁' : 'Issue 已锁定'); await route();
      }
      else if (a === 'filter-pr') { state.pullFilter = btn.dataset.value; await pullsPage(); }
      else if (a === 'new-pr') { if (!state.branches.length) state.branches = (await api('GET', `${repoBase()}/branches`)).items || []; openNewPR(); }
      else if (a === 'edit-pr') openModal('编辑 Pull Request', `<label class="field"><span>标题</span><input name="title" value="${esc(btn.dataset.title)}"></label><label class="field"><span>描述</span><textarea name="body">${esc(btn.dataset.body)}</textarea></label>`, async (d) => { await api('PATCH', `${repoBase()}/pulls/${encodeURIComponent(btn.dataset.number)}`, d); route(); }, '保存');
      else if (a === 'line-comment') {
        const wrap = btn.closest('.diff-row-wrap'); const editor = wrap?.querySelector('.line-comment-editor');
        if (editor) { editor.classList.toggle('hidden'); if (!editor.classList.contains('hidden')) editor.querySelector('input')?.focus(); }
      }
      else if (a === 'add-review-draft') {
        const wrap = btn.closest('.line-comment-editor'); const input = wrap?.querySelector('.line-comment-input');
        if (!input || !String(input.value || '').trim()) return toast('请输入行级评论内容', 'error');
        syncDraftFromInput(input, true);
        input.value = ''; wrap?.classList.add('hidden'); renderReviewDrafts(); toast('已加入行级评审草稿');
      }
      else if (a === 'remove-review-draft') { state.reviewDrafts.splice(Number(btn.dataset.index), 1); renderReviewDrafts(); }
      else if (a === 'review') {
        collectDomDrafts();
        const body = $('#reviewBody')?.value || '';
        const payload = { state: btn.dataset.state, body, comments: state.reviewDrafts.map((c) => ({ path: c.path, line: Number(c.line), side: c.side || 'RIGHT', body: c.body })) };
        await api('POST', `${repoBase()}/pulls/${encodeURIComponent(btn.dataset.number)}/reviews`, payload);
        state.reviewDrafts = []; toast('评审已提交'); await route();
      }
      else if (a === 'pr-comment') { const input = $('#prCommentBody'); const body = String(input?.value || '').trim(); if (!body) return toast('评论不能为空', 'error'); await api('POST', `${repoBase()}/pulls/${encodeURIComponent(btn.dataset.number)}/comments`, { body }); toast('评论已发布'); await route(); }
      else if (a === 'merge-pr') {
        const method = $('#mergeMethod')?.value || 'merge'; const deleteBranch = !!$('#deleteHead')?.checked;
        try { const r = await api('PUT', `${repoBase()}/pulls/${encodeURIComponent(btn.dataset.number)}/merge`, { merge_method: method, delete_branch: deleteBranch }); toast('合并成功：' + shortSha(r.sha)); await route(); }
        catch (err) { if (err.status === 409 && err.details?.reasons) { const alertEl = document.createElement('div'); alertEl.className = 'alert alert-error'; alertEl.textContent = detailMessage(err); $('#main').prepend(alertEl); } throw err; }
      }
      else if (a === 'enqueue-pr') { const method = $('#mergeMethod')?.value || 'merge'; const deleteBranch = !!$('#deleteHead')?.checked; await api('POST', `${repoBase()}/pulls/${encodeURIComponent(btn.dataset.number)}/enqueue`, { method, delete_branch: deleteBranch }); toast('已加入合并队列'); await route(); }
      else if (a === 'update-pr-branch') { await api('POST', `${repoBase()}/pulls/${encodeURIComponent(btn.dataset.number)}/update-branch`, {}); toast('分支已更新'); await route(); }
      else if (a === 'close-pr') { await api('PATCH', `${repoBase()}/pulls/${encodeURIComponent(btn.dataset.number)}`, { state: 'closed' }); await route(); }
      else if (a === 'reopen-pr') { await api('PATCH', `${repoBase()}/pulls/${encodeURIComponent(btn.dataset.number)}`, { state: 'open' }); await route(); }
      else if (a === 'new-release') openModal('新建 Release', `<div class="row"><label class="field grow"><span>Tag</span><input name="tag_name" placeholder="v1.0.0" required></label><label class="field grow"><span>目标分支</span><input name="target" value="${esc(state.repo.default_branch)}"></label></div><label class="field"><span>标题</span><input name="name" required></label><label class="field"><span>Release Notes</span><textarea name="body"></textarea></label><label class="check-field"><input type="checkbox" name="draft"> Draft</label><label class="check-field"><input type="checkbox" name="prerelease"> Pre-release</label>`, async (d) => { await api('POST', `${repoBase()}/releases`, { ...d, title: d.name }); toast('Release 已发布'); route(); }, '发布');
      else if (a === 'delete-release') { if (confirm('删除这个 Release（保留 Git Tag）？')) { await api('DELETE', `${repoBase()}/releases/${encodeURIComponent(btn.dataset.release)}`); route(); } }
      else if (a === 'upload-asset') { const input = document.createElement('input'); input.type = 'file'; input.addEventListener('change', async () => { if (!input.files[0]) return; try { await api('POST', `${repoBase()}/releases/${encodeURIComponent(btn.dataset.release)}/assets?name=${encodeURIComponent(input.files[0].name)}`, input.files[0]); toast('资产已上传'); route(); } catch (err) { toast(detailMessage(err), 'error'); } }); input.click(); }
      else if (a === 'new-wiki') openModal('Wiki 页面', `<label class="field"><span>页面名称</span><input name="title" placeholder="Home 或 架构说明" required></label><label class="field"><span>Markdown 内容</span><textarea name="content" rows="14"></textarea></label>`, async (d) => { const draftSlug = encodeURIComponent(d.title.replace(/\s+/g, '-')); const saved = await api('PUT', `${repoBase()}/wiki/${draftSlug}`, { title: d.title, content: d.content }); location.hash = repoHash('wiki', '/' + encodeURIComponent(saved.slug || d.title)); }, '保存页面');
      else if (a === 'edit-wiki') {
        const slug = btn.dataset.slug || ''; const page = await api('GET', `${repoBase()}/wiki/${encodeURIComponent(slug)}`);
        openModal(`编辑 Wiki: ${page.title || slug}`, `<input type="hidden" name="slug" value="${esc(page.slug || slug)}"><label class="field"><span>标题</span><input name="title" value="${esc(page.title || '')}"></label><label class="field"><span>Markdown 内容</span><textarea name="content" rows="16" class="code-editor">${esc(page.content || '')}</textarea></label>`, async (d) => { const saved = await api('PUT', `${repoBase()}/wiki/${encodeURIComponent(d.slug)}`, { title: d.title, content: d.content }); location.hash = repoHash('wiki', '/' + encodeURIComponent(saved.slug || d.slug)); await route(); }, '保存页面');
      }
      else if (a === 'new-session') openNewSession();
      else if (a === 'session-event') openModal('记录会话事件', `<div class="row"><label class="field grow"><span>类型</span><select name="type"><option value="prompt">prompt</option><option value="plan">plan</option><option value="tool_call">tool_call</option><option value="tool_result">tool_result</option><option value="decision">decision</option><option value="note">note</option></select></label><label class="field grow"><span>角色</span><select name="role"><option value="user">user</option><option value="assistant">assistant</option><option value="tool">tool</option></select></label></div><label class="field"><span>事件内容</span><textarea name="content" rows="7" required></textarea></label>`, async (d) => { await api('POST', `${repoBase()}/vibe/sessions/${encodeURIComponent(btn.dataset.session)}/events`, d); toast('事件已记录'); route(); });
      else if (a === 'fork-session') { const s = await api('POST', `${repoBase()}/vibe/sessions/${encodeURIComponent(btn.dataset.session)}/fork`, {}); state.sessionId = s.id; toast('会话已 Fork'); location.hash = `${repoHash('vibe')}?session=${encodeURIComponent(s.id)}`; }
      else if (a === 'export-context') { const b = await api('GET', `${repoBase()}/vibe/sessions/${encodeURIComponent(btn.dataset.session)}/context`); const url = URL.createObjectURL(new Blob([b.prompt], { type: 'text/markdown' })); const link = document.createElement('a'); link.href = url; link.download = `context-${state.repo.name}-${b.estimated_tokens}tokens.md`; link.click(); URL.revokeObjectURL(url); toast(`上下文包已导出（约 ${b.estimated_tokens} tokens）`); }
      else if (a === 'open-risk-scan') {
        openModal('密钥与危险变更风险扫描', `<label class="field"><span>粘贴代码、Diff 或命令文本</span><textarea name="text" rows="12" placeholder="可直接粘贴 git diff 输出…"></textarea></label>`, async (d) => {
          const r = await api('POST', `${repoBase()}/vibe/risk-scan`, { text: d.text });
          openModal(`风险评分：${r.score} / 100 ${r.blocked ? '（阻断）' : ''}`, r.findings?.length ? `<pre class="event-content">${esc(JSON.stringify(r.findings, null, 2))}</pre>` : '<div class="alert alert-success">未发现已知密钥或危险命令模式</div>');
          return false;
        }, '扫描');
      }
      else if (a === 'spawn-agent') openModal('启动并行智能体', `<div class="row"><label class="field grow"><span>名称</span><input name="name" placeholder="backend-fix" required></label><label class="field grow"><span>模型</span><input name="model" placeholder="可选"></label></div><label class="field"><span>任务描述</span><textarea name="task" placeholder="独立完成某个子任务并提交…"></textarea></label><label class="field"><span>自动执行命令（可选，会在独立 worktree 运行）</span><input name="command" placeholder="npm test"></label>`, async (d) => { await api('POST', `${repoBase()}/vibe/agents`, d); toast('智能体已启动'); route(); });
      else if (a === 'sync-agent') { await api('POST', `${repoBase()}/vibe/agents/${encodeURIComponent(btn.dataset.agent)}/sync`, {}); toast('已同步 worktree 变更到分支'); route(); }
      else if (a === 'agent-merge' || a === 'enqueue-branch') openModal('加入合并队列', `<label class="field"><span>分支名</span><input name="branch" value="${esc(btn.dataset.branch || '')}" required></label><label class="field"><span>目标分支</span><input name="target_branch" value="${esc(state.repo.default_branch)}"></label><label class="field"><span>合并策略</span><select name="method"><option value="merge">merge</option><option value="squash">squash</option><option value="rebase">rebase</option></select></label>`, async (d) => { await api('POST', `${repoBase()}/vibe/merge-queue`, d); toast('已加入合并队列'); route(); });
      else if (a === 'process-queue') { await api('POST', `${repoBase()}/vibe/merge-queue/process`, {}); toast('队列已触发'); await route(); }
      else if (a === 'remove-agent') { await api('DELETE', `${repoBase()}/vibe/agents/${encodeURIComponent(btn.dataset.agent)}`); route(); }
      else if (a === 'workflow-guide') openModal('工作流格式', `<pre class="event-content max-content">${esc('name: CI\non:\n  push:\n    branches: [main]\n  pull_request:\n  workflow_dispatch:\njobs:\n  test:\n    steps:\n      - name: Run tests\n        run: npm test')}</pre>`);
      else if (a === 'dispatch-workflow') { await api('POST', `${repoBase()}/workflows/${encodeURIComponent(btn.dataset.path)}/dispatch`, { ref: state.repo.default_branch }); toast('工作流已排队'); setTimeout(() => { const { parts } = parseRoute(); if (parts[3] === 'actions') route(); }, 800); }
      else if (a === 'refresh-actions') await route();
      else if (a === 'workflow-logs') { const r = await api('GET', `${repoBase()}/workflow-runs/${encodeURIComponent(btn.dataset.run)}`); openModal(`${r.workflow_name} · ${r.conclusion || r.status}`, `<pre class="event-content log-pre">${esc(r.logs || '暂无日志')}</pre>`); }
      else if (a === 'delete-rule') { await api('DELETE', `${repoBase()}/rules/${encodeURIComponent(btn.dataset.rule)}`); route(); }
      else if (a === 'delete-hook') { await api('DELETE', `${repoBase()}/hooks/${encodeURIComponent(btn.dataset.hook)}`); route(); }
      else if (a === 'delete-repo') { if (prompt('输入仓库名确认删除：') === state.repo.name) { await api('DELETE', repoBase()); location.hash = '#/explore'; toast('仓库已删除'); } else toast('名称不匹配，未删除', 'error'); }
    } catch (err) {
      toast(detailMessage(err), 'error');
      if (err.status === 401 || (!state.user && ['new-issue', 'new-pr', 'fork'].includes(a))) { if (!$('#modalRoot').innerHTML) openLogin(); }
    } finally {
      pendingActions.delete(key); if (btn.isConnected !== false) btn.disabled = false;
    }
  }

  async function showNotifications() {
    if (!state.user) { openLogin(); return; }
    const items = await api('GET', '/api/v1/notifications');
    $('#notifDot').classList.toggle('hidden', !items.some((n) => !n.read_at));
    openModal('通知', items.length ? items.map((n) => `<div class="list-row"><div><b>${esc(n.title)}</b><div class="small muted">${esc(n.body)} · ${ago(n.created_at)}</div></div></div>`).join('') : '<div class="empty">暂无通知</div>', async () => { await api('POST', '/api/v1/notifications/read', {}); toast('已全部标为已读'); });
  }
  function openPalette() {
    if (!$('#paletteRoot').innerHTML) paletteReturnFocus = document.activeElement;
    $('#paletteRoot').innerHTML = `<div class="palette"><div class="palette-box" role="dialog" aria-modal="true" aria-label="命令面板"><input id="palInput" aria-label="搜索命令" placeholder="输入命令或仓库名…" autocomplete="off"><div id="palItems" role="listbox"></div></div></div>`;
    const cmds = [
      ['新建仓库', () => state.user ? openNewRepo() : openLogin()], ['查看所有仓库', () => { location.hash = '#/explore'; }],
      ...(state.repo ? [
        ['当前仓库代码', () => { location.hash = repoHash('code'); }],
        ['当前仓库 PR', () => { location.hash = repoHash('pulls'); }],
        ['Vibe 空间', () => { location.hash = repoHash('vibe'); }],
        ['创建检查点', async () => { await api('POST', `${repoBase()}/vibe/checkpoints`, { label: '命令面板检查点' }); toast('检查点已创建'); }]
      ] : [])
    ];
    let filtered = cmds.slice(); let activeIndex = 0;
    const run = async (cmd) => { if (!cmd) return; closePalette(false); try { await cmd[1](); } catch (err) { toast(detailMessage(err), 'error'); } };
    function draw(filter = '') {
      filtered = cmds.filter((c) => c[0].includes(filter)); if (activeIndex >= filtered.length) activeIndex = Math.max(0, filtered.length - 1);
      $('#palItems').innerHTML = filtered.map((c, i) => `<button type="button" class="palette-item ${i === activeIndex ? 'active' : ''}" data-i="${i}"><span>${esc(c[0])}</span><span class="dim">↵</span></button>`).join('') || '<div class="empty small">无匹配命令</div>';
      $$('.palette-item', $('#palItems')).forEach((el) => el.addEventListener('click', () => run(filtered[Number(el.dataset.i)])));
    }
    const input = $('#palInput');
    input.addEventListener('input', (e) => { activeIndex = 0; draw(e.target.value); });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); if (filtered.length) { activeIndex = (activeIndex + 1) % filtered.length; draw(input.value); } }
      else if (e.key === 'ArrowUp') { e.preventDefault(); if (filtered.length) { activeIndex = (activeIndex - 1 + filtered.length) % filtered.length; draw(input.value); } }
      else if (e.key === 'Enter') { e.preventDefault(); run(filtered[activeIndex]); }
    });
    $('.palette').addEventListener('mousedown', (e) => { if (e.target.classList.contains('palette')) closePalette(); });
    draw(); input.focus();
  }
  boot();
})();
