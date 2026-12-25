#!/usr/bin/env node
'use strict';
const fs = require('node:fs');

function readSecret() {
  if (process.env.VIBEGIT_SECRET_FILE) {
    try { return fs.readFileSync(process.env.VIBEGIT_SECRET_FILE, 'utf8').trim(); } catch {}
  }
  return process.env.EXPECTED_INTERNAL_SECRET || '';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  let input = '';
  try { input = fs.readFileSync(0, 'utf8'); } catch {}
  if (!input.trim()) return;
  const url = process.env.VIBEGIT_INTERNAL_URL;
  if (!url) {
    process.stderr.write('VibeGit post-receive: 未配置 VIBEGIT_INTERNAL_URL，推送事件未投递\n');
    return;
  }
  const secret = readSecret();
  const payload = JSON.stringify({
    repoId: process.env.VIBEGIT_REPO_ID,
    actor: process.env.VIBEGIT_PUSH_USER || '',
    input
  });
  const deadline = Date.now() + 20000;
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-VibeGit-Internal': secret },
        body: payload,
        signal: AbortSignal.timeout(Math.min(6000, remaining))
      });
      if (res.ok) return;
      lastError = new Error(`HTTP ${res.status}`);
      try { await res.arrayBuffer(); } catch {}
    } catch (e) {
      lastError = e;
    }
    if (attempt < 2) await sleep(150 * (attempt + 1));
  }
  process.stderr.write(`VibeGit post-receive: 推送事件通知失败（已重试）: ${lastError?.message || 'unknown'}\n`);
}

main()
  .catch((e) => { process.stderr.write(`VibeGit post-receive 异常: ${e.message}\n`); })
  .finally(() => process.exit(0));
