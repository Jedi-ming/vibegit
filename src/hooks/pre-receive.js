#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const input = fs.readFileSync(0, 'utf8').trim();
if (!input) process.exit(0);
const dbPath = process.env.VIBEGIT_DB;
const gitDir = process.env.GIT_DIR || process.cwd();
const zero = '0000000000000000000000000000000000000000';

function fail(msg) {
  process.stderr.write(`VibeGit pre-receive: ${msg}\n`);
  process.exit(1);
}

function git(args) {
  return spawnSync('git', args, {
    cwd: gitDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_DIR: gitDir,
      HOME: '/tmp/vibegit-safe-home',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '/bin/false'
    }
  });
}

function globMatch(pattern, value) {
  pattern = String(pattern || '');
  if (pattern === '*' || pattern === '**') return true;
  const escaped = pattern.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '.*');
  return new RegExp(`^${escaped}$`).test(value);
}

function expectedSecret() {
  const file = process.env.VIBEGIT_SECRET_FILE;
  if (file) {
    try { return fs.readFileSync(file, 'utf8').trim(); } catch (e) { fail(`无法读取内部密钥文件: ${e.message}`); }
  }
  return String(process.env.EXPECTED_INTERNAL_SECRET || '').trim();
}

function isInternalPush() {
  const given = String(process.env.VIBEGIT_INTERNAL_SECRET || '');
  const expected = expectedSecret();
  if (!given || !expected || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

let db;
try {
  if (!dbPath || !fs.existsSync(dbPath)) fail('数据库配置缺失');
  db = new DatabaseSync(dbPath, { readOnly: true });
  const actor = process.env.VIBEGIT_PUSH_USER || process.env.REMOTE_USER || '';
  const internalAuthorized = isInternalPush();
  const internalMerge = internalAuthorized && process.env.VIBEGIT_INTERNAL_OPERATION === 'merge';
  const repoRow = db.prepare('SELECT * FROM repos WHERE id=? OR (owner_name || \'/\' || name)=? LIMIT 1').get(process.env.VIBEGIT_REPO_ID || '', process.env.VIBEGIT_REPO_FULL_NAME || '');
  if (!repoRow) fail('仓库不存在或无法识别');
  if (repoRow.status === 'deleting') fail('仓库正在删除，禁止推送');
  if (repoRow.archived) fail('仓库已归档，禁止写入');

  const userRow = actor ? db.prepare('SELECT * FROM users WHERE username=?').get(actor) : null;
  const isAdmin = !!(userRow && userRow.is_admin === 1) || (!!actor && actor.toLowerCase() === String(repoRow.owner_name).toLowerCase());

  const expectedHeadRef = process.env.VIBEGIT_EXPECTED_HEAD_REF;
  const expectedHeadSha = process.env.VIBEGIT_EXPECTED_HEAD_SHA;
  if (expectedHeadRef && expectedHeadSha) {
    const cur = git(['rev-parse', '--verify', '--quiet', expectedHeadRef]);
    if (cur.status !== 0 || cur.stdout.trim() !== expectedHeadSha) fail('预期分支头已变化，拒绝更新');
  }

  for (const line of input.split('\n')) {
    if (!line.trim()) continue;
    const [oldSha, newSha, ref] = line.split(/\s+/);
    if (!ref || !oldSha || !newSha) fail('推送数据格式无效');
    if (!ref.startsWith('refs/heads/')) {
      if (ref.startsWith('refs/vibe-upload/')) {
        if (!internalAuthorized && oldSha !== zero) fail('检查点上传暂存引用只允许新建，禁止覆盖');
        continue;
      }
      if ((ref.startsWith('refs/vibe/') || ref.startsWith('refs/pull/')) && !internalAuthorized) fail('该引用命名空间仅限内部写入');
      continue;
    }
    const branch = ref.slice(11);
    if (newSha === zero && branch === repoRow.default_branch) fail('禁止删除默认分支');
    if (branch.startsWith('vibe/safety/') && !internalAuthorized) fail('安全检查分支仅限平台内部管理');

    const rules = db.prepare('SELECT * FROM branch_rules WHERE repo_id=?').all(repoRow.id).filter((r) => globMatch(r.pattern, branch));
    for (const rule of rules) {
      if (isAdmin && rule.bypass_admins) continue;
      const failRule = (msg) => fail(`分支保护 (${rule.pattern}): ${msg}`);
      if (!internalMerge && (Number(rule.required_approvals || 0) > 0 || Number(rule.require_checks || 0) === 1)) failRule('该分支要求通过 PR 审批与状态检查合并');
      if (newSha === zero) {
        if (rule.block_deletion) failRule('禁止删除受保护分支');
        continue;
      }
      if (oldSha !== zero && rule.block_force_push) {
        if (git(['merge-base', '--is-ancestor', oldSha, newSha]).status !== 0) failRule('禁止强制推送（非快进更新）');
      }
      if (rule.linear_history) {
        const range = oldSha !== zero ? `${oldSha}..${newSha}` : newSha;
        const merges = git(['rev-list', '--merges', range]);
        if (merges.status !== 0 || merges.stdout.trim()) failRule('要求线性历史，请使用 rebase 或 squash 合并');
      }
      if ((rule.require_pr || !rule.allow_direct_push) && !internalMerge) failRule('该分支要求通过 Pull Request 合并或禁止直推');
    }
  }
  db.close();
  process.exit(0);
} catch (error) {
  try { db?.close(); } catch {}
  process.stderr.write(`VibeGit pre-receive 检查异常: ${error.message}\n`);
  process.exit(1);
}
