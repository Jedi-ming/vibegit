'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const now = () => new Date().toISOString();
const id = (prefix = '') => `${prefix}${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const hmac = (secret, value) => crypto.createHmac('sha256', secret).update(value).digest('hex');
const safeDecode = (value) => { try { return decodeURIComponent(value); } catch { throw new HttpError(400, '无效的 URL 编码'); } };
const jsonParse = (value, fallback = null) => { if (value == null || value === '') return fallback; try { return JSON.parse(value); } catch { return fallback; } };
const asBool = (value) => value === true || value === 1 || value === '1' || value === 'true';

function assertName(name, label = '名称') {
  const lower = typeof name === 'string' ? name.toLowerCase() : '';
  if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(name) || name === '.' || name === '..' || lower.endsWith('.git') || lower.endsWith('.wiki')) {
    throw new HttpError(400, `${label}格式无效：只能包含字母、数字、点、下划线、连字符，且不能以 .git 或 .wiki 结尾`);
  }
  return name;
}

function assertRef(ref) {
  if (typeof ref !== 'string' || !ref || ref.length > 240 || ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.') || ref.includes('..') || ref.includes('@{') || /[\s~^:?*\[\\\x00-\x1f]/.test(ref)) {
    throw new HttpError(400, `无效的引用名称: ${String(ref).slice(0, 80)}`);
  }
  return ref;
}

function assertRelativePath(filePath, { allowEmpty = false } = {}) {
  if (typeof filePath !== 'string' || (!allowEmpty && !filePath) || filePath.includes('\0') || /[\r\n\x00-\x1f]/.test(filePath) || path.isAbsolute(filePath)) {
    throw new HttpError(400, `无效的文件路径: ${String(filePath).slice(0, 120)}`);
  }
  const normalized = path.posix.normalize(filePath.replace(/\\/g, '/')).replace(/^\.\//, '');
  if (!allowEmpty && !normalized) throw new HttpError(400, '文件路径不能为空');
  const segments = normalized.split('/');
  if (normalized === '..' || normalized.startsWith('../') || segments.some((s) => s === '..' || s.toLowerCase() === '.git') || normalized.startsWith('/') || normalized.endsWith('/')) {
    throw new HttpError(400, '文件路径不能越界、以斜杠结尾或包含 .git 目录段');
  }
  return normalized;
}

function commandEnv(cmd, options) {
  return cmd === 'git'
    ? require('./git-env').isolatedGitEnv(options.env || {}, { denyCredentialHelper: options.allowLocalCredentialHelper !== true })
    : { ...process.env, ...options.env };
}

function run(cmd, args, options = {}) {
  const maxBuffer = options.maxBuffer || 32 * 1024 * 1024;
  const timeout = options.timeout || 120000;
  const encoding = options.encoding === null ? null : (options.encoding || 'utf8');
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args.map(String), { cwd: options.cwd, env: commandEnv(cmd, options), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      if (options.allowError) return resolve({ stdout: encoding === null ? Buffer.alloc(0) : '', stderr: String(error.message || error), code: 1 });
      return reject(new HttpError(options.errorStatus || 422, options.errorMessage || `${cmd} 执行失败`, { stderr: String(error.message || error) }));
    }
    const out = [];
    const err = [];
    let outSize = 0;
    let errSize = 0;
    let overflow = false;
    let timedOut = false;
    let spawnError = null;
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const outBuf = Buffer.concat(out);
      const errText = Buffer.concat(err).toString('utf8');
      const stdout = encoding === null ? outBuf : outBuf.toString(encoding);
      if (overflow || timedOut || spawnError || code !== 0) {
        if (options.allowError && !overflow && !timedOut) return resolve({ stdout, stderr: errText || spawnError?.message || '', code: code || 1 });
        const reason = overflow ? `${cmd} 输出超过缓冲区限制` : (timedOut ? `${cmd} 执行超时` : (options.errorMessage || `${cmd} 执行失败`));
        const err = new HttpError(options.errorStatus || (overflow ? 413 : 422), reason, { stderr: String(errText || spawnError?.message || '').slice(0, 8000), code: code || 1, overflow, timedOut });
        if (spawnError) err.cause = spawnError;
        return reject(err);
      }
      resolve({ stdout, stderr: errText, code: 0 });
    };
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, timeout);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      out.push(chunk);
      outSize += chunk.length;
      if (outSize > maxBuffer && !overflow) { overflow = true; try { child.kill('SIGKILL'); } catch {} }
    });
    child.stderr.on('data', (chunk) => { if (errSize < 1024 * 1024) { err.push(chunk); errSize += chunk.length; } });
    child.stdin.on('error', () => {});
    child.on('error', (e) => { spawnError = e; });
    child.on('close', (code) => finish(code));
    try { child.stdin.end(options.input != null ? options.input : undefined); } catch {}
  });
}

function runBuffer(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const maxOutput = options.maxOutput || 256 * 1024 * 1024;
    const timeout = options.timeout || 120000;
    const child = spawn(cmd, args.map(String), { cwd: options.cwd, env: commandEnv(cmd, options), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let size = 0;
    let errSize = 0;
    let overflow = false;
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, timeout);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      if (overflow) return;
      out.push(chunk);
      size += chunk.length;
      if (size > maxOutput) { overflow = true; try { child.kill('SIGKILL'); } catch {} }
    });
    child.stderr.on('data', (chunk) => { if (errSize < 1024 * 1024) { err.push(chunk); errSize += chunk.length; } });
    child.stdin.on('error', () => {});
    child.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (overflow) return reject(new HttpError(413, `${cmd} 输出超过大小限制`, { maxOutput }));
      if (timedOut) return reject(new HttpError(504, `${cmd} 执行超时`));
      resolve({ code: code == null ? 1 : code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') });
    });
    try { child.stdin.end(options.input != null ? options.input : undefined); } catch {}
  });
}

function tempDir(prefix = 'vibegit-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDir(dir) {
  if (dir && path.resolve(dir).startsWith(path.resolve(os.tmpdir())) && path.basename(dir).startsWith('vibegit-')) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function parseJsonBody(req, limit = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new HttpError(413, '请求体过大')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      req.rawBody = raw;
      if (!raw.length) return resolve({});
      const type = String(req.headers['content-type'] || '');
      if (type.includes('json') || type.includes('text')) {
        try { return resolve(JSON.parse(raw.toString('utf8'))); } catch { return reject(new HttpError(400, 'JSON 格式无效')); }
      }
      resolve(raw);
    });
    req.on('error', reject);
  });
}

function matchPattern(pattern, value) {
  pattern = String(pattern ?? '');
  if (pattern === '*' || pattern === '**') return true;
  const escaped = pattern.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`).test(value);
}

function estimateTokens(text) { return Math.ceil(Buffer.byteLength(String(text || ''), 'utf8') / 4); }

module.exports = { HttpError, now, id, sha256, hmac, safeDecode, jsonParse, asBool, assertName, assertRef, assertRelativePath, run, runBuffer, tempDir, removeDir, parseJsonBody, matchPattern, estimateTokens };
