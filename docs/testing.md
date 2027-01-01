# Testing and Release Verification

## Current checks

[GitHub Actions](https://github.com/Jedi-ming/vibegit/actions/workflows/ci.yml) records the test results by commit. Run `npm run demo` for a standalone CLI round trip using a temporary Git repository. It checks that only the two example files are saved, that checkpoint creation preserves HEAD and the staged tree, and that rewind recovers the files and leaves recovery refs.

## Verification before v0.1.0

Recorded before the public v0.1.0 release on **macOS arm64**, **Node.js v26.15.0**, **Git 2.54.0**:

Two consecutive complete runs of `npm test` were executed in an environment with an isolated temporary `HOME`, `GIT_CONFIG_NOSYSTEM=1`, empty global and system Git config files, and non-interactive `GIT_ASKPASS`:

| Run | Exit code | Tests | Pass | Fail | Cancelled / skipped | Duration |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 0 | 35 | 35 | 0 | 0 / 0 | 70.37 s |
| 2 | 0 | 35 | 35 | 0 | 0 / 0 | 71.20 s |

Contract checks (`npm run test:contracts`) also passed:

- 177 registered HTTP routes, zero exact duplicate route registrations
- 177 Git subcommands in the capability matrix (all system `builtins` plus external `exec-path` commands such as `filter-branch`, `mergetool`, `request-pull`)
- 64 server-API allowlisted non-interactive commands, consistent with execution enforcement

No Keychain dialogs or terminal credential prompts appeared during the runs, and the project `data/` directory remained empty except `.gitkeep`.

## Reproduce on your machine

```bash
git clone https://github.com/Jedi-ming/vibegit.git
cd vibegit
./scripts/verify.sh
```

`scripts/verify.sh` refuses Node.js versions older than 24 and Git absence, then runs contract checks and the complete test suite under an isolated temporary `HOME` so your global Git configuration or OS Keychain credential helpers are never invoked by test repositories.

## What the suites cover

- **Native Git interoperability**: anonymous public clone and private credential-helper push over Smart HTTP, Git LFS, protocol v2, shallow and blob-filtered partial clone, SSH forced-command upload-pack/receive-pack pack transfer, bundles, archive formats.
- **Native command semantics**: positive and negative cases for cherry-pick, conflicts and `--abort`, revert, rebase, bisect, worktree, submodule transport rules, sparse-checkout, format-patch/apply, fast-import, notes, fsck/gc/pack-refs, reflog recovery.
- **Security boundaries**: empty-scope PATs, cross-owner repository creation, anonymous Issue/PR writes, cross-repository Webhook delivery IDOR, `.GIT` and symlink path escapes, direct branch-protection bypass attempts, private release assets, malicious Host headers and double URL encoding.
- **AI / Vibe Coding**: session timelines, deduplicated checkpoints, local dirty snapshots without index mutation, cross-machine dirty snapshot upload and restore, CAS rewind and safety branches, AI provenance notes without raw prompts, risk scanning and sensitive-file filtering in context bundles.
- **Concurrency and crash recovery**: 4-process atomic issue/PR number allocation, notes concurrency, simultaneous PR merges, CI cancellation, merge queue restart recovery, Webhook outbox lease recovery, push event exactly-once processing, online backup via `VACUUM INTO`.

## Continuous integration

GitHub Actions runs on every push to `main` and every pull request: see the [Actions dashboard](https://github.com/Jedi-ming/vibegit/actions) and the README CI badge.

- **Test matrix**: `ubuntu-latest` and `macos-latest` × Node.js 24 and 26, running contract checks and the full test suite. Linux runners have no OS user gecos identity, so server and test Git environments supply an isolated fallback `[user]` identity in `empty-gitconfig` (overridable by repo-local config or `-c`).
- **Ubuntu is blocking; macOS is advisory on GitHub-hosted runners**: in December 2026 GitHub's `macos-latest` (arm64) hosted pool is capacity-constrained and cancels queued jobs after ~15 minutes without assigning a runner (`The job was not acquired by Runner of type hosted even after multiple attempts`), while retired labels like `macos-13` queue indefinitely. macOS matrix legs therefore set `continue-on-error: true` so GitHub capacity cancellations do not mask the blocking Ubuntu + Docker results; macOS tests still execute and report real results whenever a runner is assigned. macOS 24 & 26 legs already passed on GitHub-hosted `macos-latest` (run `51805771271`) and locally on macOS arm64.
- **Docker smoke**: builds the image and runs `scripts/docker-smoke.sh` to verify non-root UID `10001`, anonymous public clone, authenticated push, and data persistence across container restart.
- **Release images**: `.github/workflows/docker-publish.yml` builds multi-arch `linux/amd64` and `linux/arm64` images and pushes them to `ghcr.io/jedi-ming/vibegit` on `v*` tags or manual dispatch.
