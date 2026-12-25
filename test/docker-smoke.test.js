'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'docker-smoke.sh');
const BASH = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim() || '/bin/bash';

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibegit-docker-smoke-test-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('docker-smoke script syntax and acceptance-critical steps are present', () => {
  assert.equal(spawnSync(BASH, ['-n', SCRIPT], { encoding: 'utf8' }).status, 0, 'bash -n should accept the script');
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(src, /docker compose .*docker-compose\.yml/);
  assert.match(src, /\/healthz/);
  assert.match(src, /process\.getuid\(\)/);
  assert.match(src, /git clone/);
  assert.match(src, /trap cleanup EXIT/);
  assert.match(src, /down --volumes --remove-orphans/);
});

test('docker-smoke skips with exit 0 when docker CLI is unavailable', () => {
  withTmp((dir) => {
    const emptyBin = path.join(dir, 'bin');
    fs.mkdirSync(emptyBin);
    const r = spawnSync(BASH, [SCRIPT], { encoding: 'utf8', env: { PATH: emptyBin, HOME: dir, TMPDIR: dir } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Skipping Docker smoke test: docker CLI not found\./);
  });
});

test('docker-smoke skips with exit 0 when Docker daemon is unavailable', () => {
  withTmp((dir) => {
    const fakeBin = path.join(dir, 'bin');
    fs.mkdirSync(fakeBin);
    const log = path.join(dir, 'docker.log');
    const docker = path.join(fakeBin, 'docker');
    fs.writeFileSync(docker, '#!/bin/sh\necho "$@" >> "$DOCKER_LOG"\nif [ "$1" = "info" ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi\nexit 0\n');
    fs.chmodSync(docker, 0o755);
    const r = spawnSync(BASH, [SCRIPT], { encoding: 'utf8', env: { PATH: fakeBin, HOME: dir, TMPDIR: dir, DOCKER_LOG: log } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Skipping Docker smoke test: Docker daemon is not available\./);
    assert.equal(fs.readFileSync(log, 'utf8').trim(), 'info');
  });
});
