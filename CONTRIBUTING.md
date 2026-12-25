# Contributing to VibeGit

Thanks for considering a contribution. VibeGit aims to stay **Git-native, easy to self-host, and honest about AI provenance and safety boundaries**.

## Development setup

Requirements:

- Node.js **>= 24.0** (uses the built-in `node:sqlite` module; no `npm install` needed)
- Git **>= 2.28** (tested on Git 2.54)

```bash
git clone https://github.com/Jedi-ming/vibegit.git
cd vibegit
npm test
npm run test:contracts
```

## Optional Docker smoke test

If Docker (with the Compose plugin) is installed and the daemon is running, you can run an end-to-end container smoke test:

```bash
./scripts/docker-smoke.sh
```

It builds the `Dockerfile`, starts `docker-compose.yml` on a random local port, polls `/healthz`, checks the container runs as non-root, creates a public test repository through the API, and performs one anonymous `git clone` from the host. Containers, the volume and temporary directories are always removed on exit (success or failure). The script exits `0` with a skip message when Docker or the daemon is unavailable, and it is never required by `npm test`.

Stop any existing `vibegit` container first, since `docker-compose.yml` fixes `container_name: vibegit`.

## Ground rules for tests

- Never modify a developer's global Git configuration, global credential helpers, SSH config, or OS Keychain in tests.
- Run tests in temporary data directories with an isolated `HOME` and `GIT_CONFIG_NOSYSTEM=1` / empty `GIT_CONFIG_GLOBAL` (see `test/safe-env.js`).
- Do not add runtime npm dependencies without an explicit architecture discussion. Zero runtime npm dependencies is a deliberate project feature.
- Git protocol behavior must use real Git repositories, refs and objects — avoid mocking away semantics that real Git clients rely on.

## Code layout

- `src/git.js`, `src/smart-http.js` — bare repo operations, object/history queries and Git Smart HTTP transport
- `src/auth.js`, `src/hooks/` — token scopes, ACL, pre-receive branch protection and post-receive events
- `src/routes-*.js`, `src/server.js` — REST API and HTTP lifecycle
- `src/vibe.js` — Vibe sessions, checkpoints, provenance, risk scanning, agents and merge queue
- `src/workflows.js`, `src/yaml.js` — persistent CI queue and workflow runner
- `src/events.js`, `src/lfs.js` — durable webhook outbox and Git LFS Batch/Locks
- `src/mcp.js`, `bin/vg.js`, `bin/vg-ssh.js` — MCP stdio server, CLI and SSH forced-command bridge
- `public/` — zero-build browser SPA

## Good first contributions

Browse [`good first issue`](https://github.com/Jedi-ming/vibegit/labels/good%20first%20issue) and [`help wanted`](https://github.com/Jedi-ming/vibegit/labels/help%20wanted) labels. Before starting a large feature, open an issue or a [Discussion](https://github.com/Jedi-ming/vibegit/discussions) so scope and boundaries can be aligned early.

## Pull requests

1. Fork and create a focused branch (`feat/...`, `fix/...`, `docs/...`).
2. Keep each PR scoped to one coherent change; avoid unrelated formatting churn.
3. Add regression tests for bug fixes and update README/docs when behavior changes.
4. Run `npm test` and `npm run test:contracts` locally and include the results in the PR description.
5. Never commit `data/`, `.env`, tokens, private keys or local runtime passwords.

See [Code of Conduct](CODE_OF_CONDUCT.md) and [Security Policy](SECURITY.md).
