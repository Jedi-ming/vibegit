'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('前端符合 CSP 与 XSS 基线', () => {
  const pub = path.join(__dirname, '..', 'public');
  const app = fs.readFileSync(path.join(pub, 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(pub, 'index.html'), 'utf8');
  assert(!/\sonclick\s*=/.test(app) && !/\sonclick\s*=/.test(html));
  assert(!/javascript\s*:/i.test(app) && !/javascript\s*:/i.test(html));
  assert(!/\beval\s*\(/.test(app) && !/new\s+Function\s*\(/.test(app));
  assert(!app.includes('admin123'), '前端不得再写死默认管理员密码');
  assert(app.includes("section === 'compare'") || app.includes('comparePage'), '前端必须实现 Compare 页面');
  assert(app.includes('/lock'), 'Issue 锁接口保留');
});
