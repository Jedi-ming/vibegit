'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function configPath() { return process.env.VIBEGIT_CONFIG || path.join(os.homedir(), '.config', 'vibegit', 'config.json'); }
function readDiskConfig() {
  try { return JSON.parse(fs.readFileSync(configPath(), 'utf8')); } catch { return {}; }
}
function loadConfig() {
  const data = readDiskConfig();
  return { url: process.env.VIBEGIT_URL || data.url || 'http://127.0.0.1:3000', token: process.env.VIBEGIT_TOKEN || data.token || '', username: process.env.VIBEGIT_USERNAME || data.username || '', repo: process.env.VIBEGIT_REPO || data.repo || '' };
}
function saveConfig(patch) {
  const clean = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (typeof v === 'string' && /[\r\n]/.test(v)) throw new Error(`配置 ${k} 不能包含换行符`);
    clean[k] = v;
  }
  const next = { ...readDiskConfig(), ...clean };
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return loadConfig();
}
async function api(method, pathname, body, opts = {}) {
  const cfg = { ...loadConfig(), ...opts };
  const base = cfg.url.replace(/\/+$/, '');
  const target = new URL(pathname.startsWith('http') ? pathname : base + (pathname.startsWith('/') ? pathname : `/${pathname}`));
  const headers = { Accept: 'application/json' };
  if (body !== undefined && !(body instanceof Buffer) && !(body instanceof Uint8Array)) headers['Content-Type'] = 'application/json';
  if (cfg.token && target.origin === new URL(base).origin) headers.Authorization = `Bearer ${cfg.token}`;
  const r = await fetch(target, { method, headers, body: body === undefined ? undefined : (Buffer.isBuffer(body) || body instanceof Uint8Array ? body : JSON.stringify(body)), signal: AbortSignal.timeout(opts.timeoutMs || 120000) });
  const text = await r.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!r.ok) { const err = new Error(data.message || data.error || `HTTP ${r.status}`); err.status = r.status; err.details = data.details; throw err; }
  return data;
}
function localGit(args, opts = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT || '1', ...opts.env };
  const r = spawnSync('git', args, { cwd: opts.cwd || process.cwd(), encoding: 'utf8', input: opts.input, env, maxBuffer: 32 * 1024 * 1024, timeout: opts.timeout || 120000 });
  if (!opts.allowError && r.status !== 0) throw new Error(r.stderr || r.stdout || `git ${args.join(' ')} 失败`);
  return { stdout: r.stdout || '', stderr: r.stderr || '', code: r.status ?? (r.signal ? 128 + (os.constants.signals[r.signal] || 1) : 1), signal: r.signal };
}
function parseRepoSlugFromUrl(url) {
  if (!url) return '';
  const clean = url.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  const m = clean.match(/^(?:https?:\/\/[^/]+\/|ssh:\/\/[^/]+\/|[^@\s]+@[^:\s]+:)(.+)$/);
  const tail = m ? m[1] : clean;
  const parts = tail.split('/').filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : '';
}
function detectRepoSlug(explicit) {
  if (explicit) return explicit.replace(/\.git$/, '');
  const cfg = loadConfig(); if (cfg.repo) return cfg.repo;
  const url = localGit(['remote', 'get-url', 'origin'], { allowError: true }).stdout.trim();
  return parseRepoSlugFromUrl(url);
}
module.exports = { get CONFIG_FILE() { return configPath(); }, loadConfig, saveConfig, api, localGit, detectRepoSlug, parseRepoSlugFromUrl };
