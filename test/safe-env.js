'use strict';
const fs = require('node:fs');
const path = require('node:path');

function createIsolatedEnv(sandbox, extra = {}, { denyCredentialHelper = false } = {}) {
  const root = path.join(sandbox, '.safe-git-env');
  const home = path.join(root, 'home');
  const xdg = path.join(root, 'xdg');
  fs.mkdirSync(xdg, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(home, 0o700); } catch {}
  const emptyConfig = path.join(root, 'empty-gitconfig');
  fs.writeFileSync(emptyConfig, '[user]\n\tname = VibeGit Test\n\temail = test@vibegit.local\n[credential]\n\thelper =\n', { mode: 0o600 });
  const deny = path.join(root, 'deny-askpass.sh');
  fs.writeFileSync(deny, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  fs.chmodSync(deny, 0o700);
  const env = {
    ...process.env,
    ...extra,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: emptyConfig,
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: deny,
    SSH_ASKPASS: deny,
    SSH_ASKPASS_REQUIRE: 'never',
    SSH_AUTH_SOCK: ''
  };
  if (denyCredentialHelper) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'credential.helper';
    env.GIT_CONFIG_VALUE_0 = '';
  } else {
    delete env.GIT_CONFIG_COUNT;
    delete env.GIT_CONFIG_KEY_0;
    delete env.GIT_CONFIG_VALUE_0;
  }
  return env;
}

module.exports = { createIsolatedEnv };
