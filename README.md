# VibeGit

**Save your uncommitted work before an AI coding agent edits it.** Restore selected edits or a file with Git, or rewind the whole workspace with VibeGit.

AI 改代码前，先给未提交的工作区存一份快照。改坏了，可以只还原一段代码、取回一个文件，或回到检查点。

[![CI](https://github.com/Jedi-ming/vibegit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Jedi-ming/vibegit/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)  **[Watch the 11-second demo](https://jedi-ming.github.io/vibegit/) · [Run it locally](#try-the-demo) · [简体中文](#中文指南) · [Self-host](#60-second-quickstart) · [Docker](#run-with-docker-compose) · [MCP](#mcp-for-coding-agents)**

[![A local checkpoint saves two files. A simulated edit turns hello-world into helloworld and removes example.js. Rewind recovers both files.](docs/rewind.gif)](https://jedi-ming.github.io/vibegit/)

## Try the demo

With **Node.js 24+** and **Git 2.28+**, run this from a directory where you want to clone VibeGit. The demo needs no account, server, API key or `npm install`.

```bash
git clone --depth 1 https://github.com/Jedi-ming/vibegit.git
cd vibegit
npm run demo
```

The demo creates a temporary Git repository. It stages one version of `slug.js`, keeps a newer edit in the working tree and adds an untracked `example.js`. Watch for these two lines.

```text
3  Simulated AI edit      FAIL  helloworld (missing hyphen)
4  Rewind                 PASS  hello-world (both files restored)
```

The first failure is deliberate. [The script](scripts/demo.js) checks the restored output, the original branch tip and a backup of the broken edit, then removes the temporary repository. No model runs during the demo.

**Try it on your own code** with the [local CLI walkthrough](#local-checkpoints). You can keep your existing Git remote. For shared sessions, [start the server](#60-second-quickstart) or [connect an MCP client](#mcp-for-coding-agents).

## English

VibeGit works locally as a Git CLI. It also runs as a self-hosted Git server with Smart HTTP, LFS, pull requests, agent worktrees and a merge queue. Both use system Git and standard Git objects.

### Local checkpoints

Run these commands from the root of your project. Set `VG` to the absolute path of the CLI in the VibeGit clone.

```bash
VG=/absolute/path/to/vibegit/bin/vg.js
git status --short
node "$VG" checkpoint create --local --label "Before refactor"
node "$VG" checkpoint list --local
```

**Take the checkpoint before the edit.** It records one tree with the current file contents, including untracked files that Git would add. It leaves HEAD and the index in place. If a file has both staged and unstaged edits, the snapshot contains its working copy. Review untracked files for secrets before saving or sharing a checkpoint.

Copy the printed `commit_sha` into `CP`. To inspect one file without changing your working tree, replace the example path below with your own.

```bash
CP=replace_with_commit_sha
git diff "$CP" -- src/parser.js
git show "$CP:src/parser.js"
```

If the refactor fixed the logging but broke the parser in the same tracked file, [pick the hunks to restore](https://git-scm.com/docs/git-restore). Save any newer edits you might want back before continuing.

```bash
git restore --patch --source="$CP" --worktree -- src/parser.js
```

Answer `y` for a hunk to take from the checkpoint and `n` for one to keep as it is now. If Git groups both edits, use `s` to split the hunk when offered. If you can't separate them, skip that hunk. The staged version and HEAD stay put. [See the two-hunk test](test/rewind.test.js).

- **One file** — `git restore --source="$CP" --worktree -- src/parser.js` replaces the entire working file and leaves its staged version intact.
- **Entire checkout** — `node "$VG" rewind "$CP"` moves HEAD to the snapshot using `git reset --hard` by default. It creates a safety branch for the previous HEAD and checkpoints dirty files first. It stops before reset if Git cannot create the safety branch. A hard rewind checks for ignored files that the target would overwrite. Move those files aside before retrying. Untracked files hidden by `status.showUntrackedFiles=no` still count as changes. The staged/unstaged split is not restored. Ignored files are outside the snapshot.

### When to start the server

| Workflow | What the server adds |
|---|---|
| Resume work on a second machine | Upload a checkpoint to your VibeGit remote and restore it on a new branch. |
| Review changes from several agents | Give each agent a branch and worktree. The merge queue rechecks readiness before merging. |
| Trace a change | Link commits to sessions with Git Notes containing model, agent and prompt hash. |
| Work from an editor or agent | Use the [MCP server](#mcp-for-coding-agents) for sessions, checkpoints, diffs, reviews and pull requests. |

### What it looks like

<table>
  <tr>
    <td width="50%" align="center"><strong>Vibe workspace: timeline, checkpoints & agents</strong><br><img src="docs/screenshots/vibe-workspace.png" alt="Vibe Coding workspace"></td>
    <td width="50%" align="center"><strong>PR review, inline line comments & merge gates</strong><br><img src="docs/screenshots/pr-review.png" alt="Pull request review and merge readiness"></td>
  </tr>
  <tr>
    <td width="50%" align="center"><strong>Native repository browser & README</strong><br><img src="docs/screenshots/code-browser.png" alt="Repository code browser"></td>
    <td width="50%" valign="middle">

**Self-hosted, local-first, inspectable**

- Dark developer console, anonymous public browsing, real login and PAT scopes
- Real SQLite + bare Git storage you can inspect and back up
- No external SaaS required, no prompt text stored in Git refs, no telemetry

</td>
  </tr>
</table>

### How it compares

VibeGit is young and single-node today. We think it solves a different problem than a Git fork or a hosted-only workspace:

| Alternative | What it does well | Where VibeGit differs |
|---|---|---|
| GitHub / GitLab hosted AI workflows | Mature scale, deep platform integrations and sandboxed CI | VibeGit is self-hosted, stores portable Git refs/notes, works with your own native `git` client, and focuses on dirty-work snapshots + rewind + session lineage. GitLab/GitHub remain stronger for enterprise scale. |
| Cursor worktrees / IDE agent features | Tight editor-local parallel agent isolation | VibeGit persists server-side sessions, cross-machine dirty snapshot push, branch-protection-aware restore, PR merge queue and MCP tools for non-Cursor clients. |
| Gitea | Lightweight, mature, plugin-rich Git forge | VibeGit puts AI session replay, dirty checkpoints, risk scanning and a 16-tool MCP server in the core model. Gitea has a much larger community and plugin ecosystem. |
| Writing a brand-new VCS | Custom data model experiments | VibeGit deliberately does **not** invent an incompatible object format. Git compatibility comes from running Git itself. |

### Architecture

```mermaid
flowchart LR
  A["Coding agents<br>Codex · Claude · Cursor · MCP clients"] -->|MCP stdio / REST / vg CLI| S["VibeGit Server<br>Node.js 24 · zero npm runtime deps"]
  H["Human developers<br>Browser SPA · native git · SSH"] -->|HTTPS Smart HTTP / SSH bridge| S
  S --> G[("Bare Git repositories<br>Smart HTTP · LFS · refs/pull/* · refs/vibe/*")]
  S --> N[("Git Notes<br>refs/notes/vibe — prompt_hash only")]
  S --> D[("SQLite (WAL)<br>ACL · issues · PRs · sessions<br>CI queue · merge queue · webhook outbox")]
  G --> HK["pre-receive branch rules<br>post-receive durable push inbox"]
  HK --> Q["Workers in server<br>CI queue · merge queue · webhook retries"]
  Q --> G
  Q --> W["External webhook receivers<br>HMAC-SHA256 signed"]
```

## 60-second Quickstart

### Prerequisites

- **Node.js >= 24.0** (uses built-in `node:sqlite`) and **Git >= 2.28** for the direct Node path — **no `npm install` needed** because there are zero runtime npm dependencies.
- Or **Docker / Docker Compose** — no host Node or Git required.

### Run with Node.js

```bash
git clone https://github.com/Jedi-ming/vibegit.git
cd vibegit
npm start
```

Open **http://127.0.0.1:3000**.

- If you did not set `VIBEGIT_ADMIN_PASSWORD`, VibeGit creates a strong random initial password and prints it once; it is also saved at `data/initial-admin-password.txt` (mode `0600`).
- You can set credentials explicitly for shared deployments:

```bash
VIBEGIT_ADMIN_PASSWORD='choose-a-strong-password' \
VIBEGIT_SECRET='at-least-24-random-characters' \
npm start
```

You do not need to log in to browse public repositories. Click **登录 / Login** to use the admin account.

### Run with Docker Compose

```bash
git clone https://github.com/Jedi-ming/vibegit.git
cd vibegit
docker compose up -d --build

# Retrieve the auto-generated initial password (or set VIBEGIT_ADMIN_PASSWORD in .env first):
docker compose exec vibegit cat /data/initial-admin-password.txt
```

Open **http://localhost:3000**. Compose binds host port to `127.0.0.1:3000` by default (`VIBEGIT_BIND_ADDRESS` can override). The container runs as non-root UID `10001`, persists everything in a named volume at `/data`, includes a `/healthz` healthcheck and runs `init: true` for child-process reaping.

### Run the prebuilt public image (no build step)

Multi-arch (`linux/amd64` and `linux/arm64`) images are published on GitHub Container Registry and can be pulled anonymously:

```bash
docker run -d --name vibegit \
  -p 127.0.0.1:3000:3000 \
  -e VIBEGIT_ADMIN_PASSWORD='choose-a-strong-password' \
  -e VIBEGIT_SECRET='at-least-24-random-characters' \
  -e VIBEGIT_BASE_URL=http://localhost:3000 \
  -v vibegit-data:/data \
  ghcr.io/jedi-ming/vibegit:0.1.0

# Or pull only:
docker pull ghcr.io/jedi-ming/vibegit:0.1.0
```

Available tags: `0.1.0` (immutable release), `0.1` (patch series), `latest` (latest release).

> Public deployment checklist: put Caddy/Nginx HTTPS in front, set `VIBEGIT_BASE_URL=https://git.example.com`, `VIBEGIT_ADMIN_PASSWORD` and `VIBEGIT_SECRET`, and review the host-runner boundary in [Known Limits](#known-limits--honest-boundaries).

### Verify a fresh install

```bash
./scripts/verify.sh
```

This checks Node/Git prerequisites, runs contract checks and runs the full test suite in an isolated temporary `HOME` so your global Git configuration or OS Keychain credential helper is never touched.

## Use it with native Git in 30 seconds

Public repositories can be cloned directly with native Git:

```bash
git clone http://localhost:3000/admin/my-repo.git
```

For private repositories and pushes, use the `vg` CLI credential helper so tokens never appear in URLs and **your global OS Keychain helper is not overwritten**:

```bash
# From the cloned vibegit directory (or run `npm link` for global `vg`):
node bin/vg.js auth login --url http://127.0.0.1:3000 --username admin --password '<your-password>'
node bin/vg.js auth setup-git

git clone http://127.0.0.1:3000/admin/my-repo.git
cd my-repo
git push
```

`setup-git` configures a **per-URL helper for your VibeGit server only**; it leaves your existing global `osxkeychain`/SSH credentials for other remotes intact. `vg credential` also checks `protocol` and `host` in Git's stdin request so your VibeGit token is never returned for `github.com`.

Shell completions for the `vg` CLI (built-in subcommands and common flags) are generated offline without a server or credentials:

```bash
source <(vg completion bash)   # or save to ~/.local/share/bash-completion/completions/vg
vg completion zsh              # e.g. save as _vg in your zsh fpath, or source <(vg completion zsh)
vg completion fish | source    # or save to ~/.config/fish/completions/vg.fish
```

## Vibe Coding workflows

### 1. Share a checkpoint through your VibeGit remote

Use this workflow after authenticating to VibeGit and cloning a repository from that server. For a local-only snapshot, see [Local checkpoints](#local-checkpoints).

```bash
cd my-repo

# Start a tracked session (goal + spec + branch)
node /path/to/vibegit/bin/vg.js session start admin/my-repo \
  --goal "Implement OAuth login without breaking existing tests" \
  --agent codex

# Snapshot the working tree, including non-ignored untracked files.
# Check for sensitive files before using --push to share the snapshot.
node /path/to/vibegit/bin/vg.js checkpoint create --local --push --label "Before big refactor"
```

How cross-machine dirty snapshot push works under the hood:

1. Snapshot commit objects are pushed to a random `refs/vibe-upload/local/...` ref (hidden from external advertisement and externally create-only).
2. Server `POST .../vibe/checkpoints` verifies the upload ref points to that exact commit and creates a durable `refs/vibe/checkpoints/...` anchor, then cleans up the temporary upload ref.
3. Duplicates for the same `(session, commit)` are deduplicated with a per-session lock and database unique index.

### 2. REST session + checkpoint + safe rewind

Create a session (`input.branch` is created from base if missing):

```bash
export VG_TOKEN='<your-vgp-token>'
export VG_HOST='http://127.0.0.1:3000'

curl -s -H "Authorization: Bearer $VG_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"Token rotation","goal":"One-time refresh rotation with replay tests","spec":"No hardcoded secrets; add node:test cases","agent":"codex","branch":"vibe/token-rotation"}' \
  "$VG_HOST/api/v1/repos/admin/my-repo/vibe/sessions"
```

Create a checkpoint from files and rewind safely:

```bash
# Server-side file snapshot commit (respects branch protection rules)
curl -s -H "Authorization: Bearer $VG_TOKEN" -H 'Content-Type: application/json' \
  -d '{"session_id":"<session-id>","label":"CP1","files":[{"path":"src/token.js","content":"export const v = 1;\n"}]}' \
  "$VG_HOST/api/v1/repos/admin/my-repo/vibe/checkpoints"

# Safe restore (use mode=new-branch when target branch protection requires PR flow)
curl -s -X POST -H "Authorization: Bearer $VG_TOKEN" -H 'Content-Type: application/json' \
  -d '{"target_branch":"vibe/token-rotation","mode":"new-branch","new_branch":"inspect-checkpoint-1"}' \
  "$VG_HOST/api/v1/repos/admin/my-repo/vibe/checkpoints/<checkpoint-id>/restore"
```

### 3. Multi-agent isolated worktrees and merge queue

```bash
node /path/to/vibegit/bin/vg.js agent spawn admin/my-repo backend --task "Implement token rotation API"
node /path/to/vibegit/bin/vg.js agent spawn admin/my-repo tests --task "Write replay and expiry tests"
```

- Each agent receives its own `agent/<name>` branch and worktree under `data/worktrees/`.
- A branch currently checked out in a server worktree cannot be overwritten by an API temporary-clone commit (`409 Conflict`); edit inside that worktree and call `/vibe/agents/:id/sync`.
- Merge queue entries record `expected_sha` at enqueue time. Before processing a PR, `mergeReadiness` runs again on the fixed head commit. Failed items are recorded without blocking subsequent queued items. On restart, stuck `merging` items reconcile against `merge_sha` or requeue and resume automatically.

### AI provenance and AI-aware blame

```bash
# Commit locally + write Git notes (offline by default; add --remote-provenance to post to server)
node /path/to/vibegit/bin/vg.js commit -m "feat: rotate refresh tokens" --agent codex --model gpt-5-codex

# Query line provenance via API: GET /api/v1/repos/:owner/:repo/git/blame-ai?path=src/token.js
```

- `refs/notes/vibe` JSON stores `prompt_hash`, **not the raw prompt**, reducing secret/prompt leakage.
- Notes writes are serialized per repository so concurrent agents do not overwrite each other's notes ref.

### Risk scanner and context bundles

`POST .../vibe/risk-scan` and the Web UI scan for private keys, common API tokens, `curl | sh`, root `rm -rf`, destructive SQL, TLS verification disablement, force-push commands and dependency manifest changes, returning a 0–100 score and masked findings.

Context bundles (`POST .../vibe/context` or Web "导出 LLM 上下文") default to the session branch, skip `.env`, private keys and credential paths, escape file wrapper tags and estimate tokens.

## Full Git and forge compatibility

### 177 Git commands, native Git underneath

- `vg git <subcommand> ...` (or unambiguous `vg <subcommand> ...`, including `vg -C dir status` and external `git-*` tools) passes arguments, stdin/stdout, TTY and exit code directly to system Git. Use `vg git config ...` for Git config (`vg config` views VibeGit client config).
- Smart HTTP runs `git http-backend` with streaming request and response piping (CGI headers buffered up to 64 KB, pack streams not buffered whole in RAM), Git protocol v0/v2 (`Git-Protocol` forwarded), shallow and `--filter` partial clone, push options, LFS Batch + Locks and pack-based `clone/push/pull`.
- SSH hosting integrates with system `sshd` through `bin/vg-ssh.js` forced-command bridge and `/api/v1/admin/ssh-authorized-keys` export (user SSH keys and read-only/read-write deploy keys).
- Server `POST .../git/exec` runs a controlled allowlist of **64 non-interactive commands** in bare read mode or an isolated temporary clone. Network `clone/fetch/push` are restricted to Smart HTTP / SSH endpoints.

See the complete per-command matrix: **[docs/Git功能逐项对标.md](docs/Git功能逐项对标.md)**.

### Code hosting & collaboration features

- **Users, orgs, scopes**: session tokens vs scoped PATs (`repo:read`, `repo:write`, `user:read`, `user:write`, `workflow:write`, `admin`), password change + session revocation, rate limiting, org roles, collaborator roles, SSH/GPG keys, read-only/read-write deploy keys.
- **Repositories**: public/private, templates and generate, external URL import via temporary directory with atomic placement and zero-residue cleanup, fork with upstream remote and sync, topics, stars, watches and notifications.
- **Issues & PRs**: labels, milestones, comments, locking, reactions, timelines; PR reviews with line-level comments on parsed hunk line numbers, requested reviewers, draft state, `refs/pull/N/head` and merge refs, merge / squash / rebase, merge queue.
- **Branch protections**: glob rules, force-push and deletion blocks, required PR, required approval count (non-author approvals on current head), required check contexts, linear history, admin bypass flag enforced in `pre-receive`, REST ref updates, content API and merge readiness.
- **Releases, wiki, webhooks, audit & backup**: GitHub-style releases and binary assets (private assets require repo read permission), Git-backed `.wiki.git` pages with revisions and sidebar, durable HMAC-SHA256 webhook outbox with retries and true payload replay, audit log API, online `VACUUM INTO` backups and offline `npm run backup`.

## MCP for coding agents

VibeGit's built-in MCP server speaks stdio JSON-RPC (newline JSON and `Content-Length` frames, 16 MB frame bound, resync after malformed headers, UTF-8 across chunks).

**16 tools**: `vibe_list_sessions`, `vibe_create_session`, `vibe_log_event`, `vibe_list_checkpoints`, `vibe_create_checkpoint` (supports `local:true` local snapshots), `vibe_restore_checkpoint`, `repo_read_file`, `repo_tree`, `repo_search`, `repo_diff`, `vibe_scan_risk`, `repo_context_bundle`, `pr_list`, `pr_create`, `pr_merge`, `merge_queue_enqueue`.

Generate a token in the UI or via `POST /api/v1/user/tokens`, then configure your MCP client. Replace `<absolute-clone-path>` with your actual clone directory:

### Claude Desktop / Cursor / generic JSON MCP config

```json
{
  "mcpServers": {
    "vibegit": {
      "command": "node",
      "args": ["<absolute-clone-path>/src/mcp.js"],
      "env": {
        "VIBEGIT_URL": "http://127.0.0.1:3000",
        "VIBEGIT_TOKEN": "<your-vgp-token>",
        "VIBEGIT_REPO": "admin/my-repo"
      }
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.vibegit]
command = "node"
args = ["<absolute-clone-path>/src/mcp.js"]

[mcp_servers.vibegit.env]
VIBEGIT_URL = "http://127.0.0.1:3000"
VIBEGIT_TOKEN = "<your-vgp-token>"
VIBEGIT_REPO = "admin/my-repo"
```

## Security model highlights

- **Git object format is untouched**; protected refs (`refs/vibe/`, `refs/pull/`) reject external client forgery; default branch cannot be deleted even over raw push.
- **File write sandboxing**: case-insensitive `.git` segment rejection, parent *and* final-component symlink rejection, atomic same-directory temp rename, optimistic `expectedHead` and lease-checked non-force pushes.
- **Branch protection**: API file commits do not carry internal secrets. Internal merge secrets are only attached after server-side `mergeReadiness` passes, with hook-side expected head verification at ref update time.
- **Secrets & tokens**: no default password or hardcoded server secret; random key files are `0600` and hook wrappers reference the key file path instead of embedding the secret. PATs cannot mint new tokens. Context bundles and notes omit raw prompts and sensitive files.
- **Web security**: CSP `script-src 'self'` with no inline `onclick` or `javascript:` URLs; private release assets enforce repository permissions; Cross-repo hook delivery reads/replays are rejected; malicious Host headers and double-encoded URL paths tested.
- Report vulnerabilities privately: see [SECURITY.md](SECURITY.md) and [GitHub Security Advisories](https://github.com/Jedi-ming/vibegit/security/advisories/new).

## Verification and tests

Run `./scripts/verify.sh` to check the API contracts and run the test suite with an isolated Git configuration. The demo test supplies external Git paths and verifies the caller's directory stays untouched.

[Latest CI runs](https://github.com/Jedi-ming/vibegit/actions/workflows/ci.yml) · [Coverage and release checks](docs/testing.md)

## FAQ

**Is this a fork of Git or a custom Git protocol?**  
No. It uses system Git, bare repositories, standard refs, Smart HTTP and LFS. Standard `git clone`, `git push` and GUI clients work directly.

**When would I use this instead of `git stash`?**

`git stash push -u` saves tracked changes and untracked files, then clears them from the working tree. A local VibeGit checkpoint lets the agent continue editing the files in place. Use Git stash when you want a clean checkout for another task.

**Does a checkpoint overwrite my index or working tree?**  
No. Local checkpoints use a temporary `GIT_INDEX_FILE` and commit-tree. They leave your index and HEAD unchanged.

**Does VibeGit store my raw prompts in Git objects?**  
No. Git notes store `prompt_hash`, model/agent metadata and line counts. Session prompts recorded in the database can be managed via session API events with write permissions.

**Can I run a public multi-tenant SaaS on this today?**  
Not without isolating CI and reviewing multi-tenant hardening. The built-in CI `run` runner executes on host `/bin/sh` for trusted repositories, and storage is single-node SQLite + local bare repositories.

**Do I need to build the Docker image myself?**  
No. You can pull the public multi-arch image `ghcr.io/jedi-ming/vibegit:0.1.0` anonymously without logging in. `docker compose up -d --build` is also provided if you prefer to build locally from source for full transparency.

## Known Limits / Honest Boundaries

1. **Git-compatible forge, not a new VCS**: native Git semantics come from system Git itself. GUI, interactive and daemon commands (`git gui`, `rebase -i`, `send-email`, `git daemon`) run locally via `vg git` or your OS tools, not through server `/git/exec`.
2. **Single-node persistence**: SQLite + local filesystem bare repositories with process locks and Git ref CAS. Multi-node shared storage coordination and horizontal merge-worker sharding are not implemented.
3. **Trusted-project built-in CI**: `run` steps execute host `/bin/sh`. VibeGit provides environment allowlisting, workspace path checks and process-group cleanup, **not container/VM isolation**. Marketplace `uses:` actions are not executed (local artifact upload handling is supported). For untrusted multi-tenant code, use external containerized CI via commit statuses.
4. **Agent `command` startup is host execution**: repository admins can spawn an agent with a `command` in its worktree. Only grant repo admin to users trusted with code execution on that host runner.
5. **Agent runtime capture**: session events are recorded when agents/users report them via CLI, API, Web UI or MCP. Transparent capture of *every* editor-local prompt or file write depends on the external coding tool's hook system.
6. **SSH**: provided via your system `sshd` plus the forced-command bridge, not an embedded SSH crypto daemon.

## Roadmap & community

Planned high-value directions (ideas and PRs welcome):

- Optional container-isolated CI runner (`docker`/`podman` worker profile) and external runner worker mode
- Automatic agent pre-edit checkpoint hooks for popular coding clients
- Cross-repository code search index and more granular branch rulesets

Join the conversation:

- [Issues](https://github.com/Jedi-ming/vibegit/issues) — bugs and concrete proposals
- [Help wanted](https://github.com/Jedi-ming/vibegit/issues/3) — design a container-isolated CI runner
- [Discussions](https://github.com/Jedi-ming/vibegit/discussions) — usage questions, architecture ideas and AI coding workflows

Please read [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md). Licensed under the [MIT License](LICENSE).

---

## 中文指南

[观看 17 秒中文演示](https://jedi-ming.github.io/vibegit/rewind-zh.mp4) · [按需查看恢复命令](https://jedi-ming.github.io/vibegit/#quickstart)

你写好了一个函数，暂存了一部分修改，又新建了一个例子。让 AI 重构后，函数行为变了，例子也被删了。怎么取回刚才能跑的版本？

### 先在临时仓库里试一次

准备好 **Node.js 24+** 和 **Git 2.28+**，无需安装 npm 依赖、登录或配置模型。

```bash
git clone --depth 1 https://github.com/Jedi-ming/vibegit.git
cd vibegit
npm run demo
```

看到 `FAIL  helloworld` 是预期结果。演示会调用真实的 `vg rewind`，恢复原来的连字符和被删除的文件，输出 `PASS  hello-world`。它还会检查原分支指向和改坏的代码都能找回，然后清理临时仓库。

### 用在自己的项目里

在项目根目录执行 [本地检查点示例](#local-checkpoints)。**先存快照，再让 AI 修改**。创建快照时，HEAD 和暂存区保持原样。同一文件如果有暂存后又改过的内容，快照保存的是工作区中的最终版本。未忽略的新文件也会被收录，请先检查敏感文件。

假设同一个文件里，AI 改好了日志，却改坏了解析逻辑。把检查点的 `commit_sha` 赋给 `CP`，将下面的路径换成自己的已跟踪文件。先检查差异，另存想保留的新内容，再按块选择。

```bash
git diff "$CP" -- src/parser.js
git restore --patch --source="$CP" --worktree -- src/parser.js
```

遇到改坏的解析逻辑，按 `y` 从快照还原这一块。遇到有用的日志改动，按 `n` 保留当前内容。如果两处改动在同一块，Git 提供 `s` 时可以尝试拆分。拆不开先跳过。这种操作保留暂存内容和 HEAD。

整仓 `rewind` 默认执行 `git reset --hard`，会移动当前分支，并把快照中的新文件纳入 Git 跟踪。无法创建安全分支时，回退会在重置前停止。即使配置了 `status.showUntrackedFiles=no`，未忽略的新文件仍会触发保护快照。硬回退若会覆盖被忽略的文件，会先停止，请移走冲突文件后再试。快照不包含被忽略的文件，也不会恢复原来的暂存分界。

### 启动自托管服务

如果需要跨机器恢复、团队评审或 MCP 协作，在刚才克隆的 `vibegit` 目录执行以下命令。

```bash
npm start
# 打开 http://127.0.0.1:3000
# 初始管理员账号 admin，随机初始密码见 data/initial-admin-password.txt 或启动日志
```

也可以用 Docker（本机不用装 Node/Git）：

```bash
# 方式 A：直接拉公开多架构预构建镜像（支持 linux/amd64 与 linux/arm64，无需登录）
docker run -d --name vibegit \
  -p 127.0.0.1:3000:3000 \
  -e VIBEGIT_ADMIN_PASSWORD='请改成强密码' \
  -e VIBEGIT_SECRET='至少24位随机字符串密钥' \
  -e VIBEGIT_BASE_URL=http://localhost:3000 \
  -v vibegit-data:/data \
  ghcr.io/jedi-ming/vibegit:0.1.0

# 方式 B：克隆源码后用 Compose 本地构建（初始随机密码自动写入数据卷）
docker compose up -d --build
docker compose exec vibegit cat /data/initial-admin-password.txt
# 打开 http://localhost:3000
```

自检命令：`./scripts/verify.sh`（强制隔离 HOME，不会触发你的系统钥匙串或全局凭据助手）。

### 中文场景速查

下表用 `vg` 代指 `node /绝对路径/vibegit/bin/vg.js`。

| 你想做什么 | 怎么做 |
|---|---|
| 修改前保存本地快照 | `vg checkpoint create --local --label "大改前"`。需要共享时，先检查敏感文件并配置 VibeGit 远端，再加 `--push` |
| 本地回滚又怕丢当前改动 | `vg rewind <commit或本地快照SHA>`，自动建立 `vibe/safety-local/*` 安全分支和脏区快照 |
| 从网页/接口安全回到检查点 | Web 检查点右侧点「安全回滚」，或调 `POST .../checkpoints/:id/restore`；受保护分支用 `mode:"new-branch"` |
| 让 Codex/Claude/Cursor 直接操作平台 | 按上文 [MCP 配置](#mcp-for-coding-agents) 接入 16 个 MCP 工具 |
| 原生 Git 推拉私有库 | `vg auth login` 后 `vg auth setup-git`（只配本服务器 URL 的凭据助手，不抹掉你的 osxkeychain） |
| 看每一行是不是 AI 写的 | `blame-ai` API / `vg blame-ai`，底层读 `refs/notes/vibe` 的 `prompt_hash` 与 Agent 信息（Git Notes 不含 Prompt 原文） |
| 多 Agent 并行开发后合并 | 每个 Agent 独立 worktree；改动走 `/vibe/agents/:id/sync`；加入合并队列串行验证合并 |

更详细的中文 API、规则、MCP、SSH 和运维说明可参考 [托管与 Vibe 功能对标文档](docs/托管与Vibe功能对标.md)。使用问题、想法和自定义工作流欢迎到 [Discussions](https://github.com/Jedi-ming/vibegit/discussions) 交流。
