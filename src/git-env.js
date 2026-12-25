'use strict';
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');

let cachedPaths = null;
function basePaths() {
  if (cachedPaths && fs.existsSync(cachedPaths.emptyConfig)) return cachedPaths;
  const home = path.join(config.DATA_DIR, '.git-home');
  const xdg = path.join(home, '.config');
  fs.mkdirSync(xdg, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(home, 0o700); } catch {}
  const emptyConfig = path.join(home, 'empty-gitconfig');
  const configContent = '[user]\n\tname = VibeGit Server\n\temail = server@vibegit.local\n[credential]\n\thelper =\n';
  if (!fs.existsSync(emptyConfig) || fs.readFileSync(emptyConfig, 'utf8') !== configContent) fs.writeFileSync(emptyConfig, configContent, { mode: 0o600 });
  const askpass = path.join(home, 'deny-askpass.sh');
  fs.writeFileSync(askpass, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  try { fs.chmodSync(askpass, 0o700); } catch {}
  cachedPaths = { home, xdg, emptyConfig, askpass };
  return cachedPaths;
}

function isolatedGitEnv(extra = {}, { denyCredentialHelper = true } = {}) {
  const p = basePaths();
  const env = {
    ...process.env,
    HOME: p.home,
    XDG_CONFIG_HOME: p.xdg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_SYSTEM: p.emptyConfig,
    GIT_CONFIG_GLOBAL: p.emptyConfig,
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: p.askpass,
    SSH_ASKPASS: p.askpass,
    SSH_ASKPASS_REQUIRE: 'never',
    SSH_AUTH_SOCK: '',
    ...extra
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

module.exports = { isolatedGitEnv, basePaths };
