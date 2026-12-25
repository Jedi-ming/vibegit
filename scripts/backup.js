#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const dest = process.argv[2];
if (!dest || process.argv.includes('--help')) {
  process.stdout.write('用法（服务停止或维护窗口中执行）：\n  VIBEGIT_DATA_DIR=/path/to/data node scripts/backup.js /path/to/backup-dir\n');
  process.exit(dest ? 0 : 1);
}
const { createBackup } = require('../src/backup');
createBackup(dest).then((info) => {
  process.stdout.write(JSON.stringify({ ok: true, ...info }, null, 2) + '\n');
  return require('../src/db').close();
}).catch((e) => { console.error('备份失败:', e.message); process.exit(1); });
