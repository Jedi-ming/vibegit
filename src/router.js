'use strict';
const { HttpError } = require('./util');

function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function segmentRegex(part, names) {
  if (part.startsWith('*')) {
    const name = part.slice(1) || 'wildcard';
    names.push(name);
    return null;
  }
  const tokenRe = /:([A-Za-z_][A-Za-z0-9_]*)/g;
  let out = '';
  let last = 0;
  let m;
  while ((m = tokenRe.exec(part))) {
    out += escapeRegex(part.slice(last, m.index));
    names.push(m[1]);
    out += '([^/]+)';
    last = m.index + m[0].length;
  }
  out += escapeRegex(part.slice(last));
  return out;
}

class Router {
  constructor() { this.routes = []; }
  add(method, pattern, handler, meta = {}) {
    const names = [];
    const parts = String(pattern).split('/').filter(Boolean);
    let wildcard = false;
    const regexParts = [];
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].startsWith('*')) {
        if (i !== parts.length - 1) throw new HttpError(500, `通配符参数必须位于路径末尾: ${pattern}`);
        wildcard = true;
        segmentRegex(parts[i], names);
        continue;
      }
      regexParts.push(segmentRegex(parts[i], names));
    }
    const base = regexParts.length ? `/${regexParts.join('/')}` : '';
    const regex = new RegExp(wildcard ? `^${base}(?:/([^/]+(?:/[^/]+)*))?/?$` : `^${base || '/'}/?$`);
    this.routes.push({ method: method.toUpperCase(), pattern, regex, names, wildcard, handler, meta });
  }
  _matchMethod(method, pathname, allowHeadFallback) {
    for (const r of this.routes) {
      const ok = r.method === method || r.method === 'ALL' || (allowHeadFallback && r.method === 'GET');
      if (!ok) continue;
      const m = r.regex.exec(pathname);
      if (!m) continue;
      const params = {};
      r.names.forEach((n, i) => {
        const raw = m[i + 1];
        if (raw === undefined) { params[n] = ''; return; }
        try { params[n] = decodeURIComponent(raw); } catch { throw new HttpError(400, '无效的 URL 编码'); }
      });
      return { ...r, params };
    }
    return null;
  }
  match(method, pathname) {
    const m = String(method || '').toUpperCase();
    return this._matchMethod(m, pathname, false) || (m === 'HEAD' ? this._matchMethod(m, pathname, true) : null);
  }
}

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data === undefined ? null : data);
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), ...headers });
  if (res.req && res.req.method === 'HEAD') res.end();
  else res.end(body);
}

function sendRaw(res, status, buffer, contentType = 'application/octet-stream', headers = {}) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? '');
  if (res.writableEnded || res.destroyed) return;
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'Content-Type': contentType, 'Content-Length': buf.length, ...headers });
  if (res.req && res.req.method === 'HEAD') res.end();
  else res.end(buf);
}

module.exports = { Router, sendJson, sendRaw, HttpError };
