<div align="center">

# VibeGit

**Git-native code hosting built for the AI coding era.**  
**Checkpoint AI work. Trace every change. Rewind safely.**

[![CI](https://github.com/Jedi-ming/vibegit/actions/workflows/ci.yml/badge.svg)](https://github.com/Jedi-ming/vibegit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js >= 24](https://img.shields.io/badge/Node.js-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero runtime npm deps](https://img.shields.io/badge/runtime_npm_deps-0-8b5cf6)](package.json)
[![Tests: 35/35 passing](https://img.shields.io/badge/tests-35%2F35_passing-10b981)](docs/testing.md)
[![Git Native](https://img.shields.io/badge/Git-Smart_HTTP_%2B_LFS-f05032?logo=git&logoColor=white)](docs/Git功能逐项对标.md)
[![Release](https://img.shields.io/github/v/release/Jedi-ming/vibegit)](https://github.com/Jedi-ming/vibegit/releases)

**[English](#english) · [简体中文](#中文指南) · [Quickstart](#60-second-quickstart) · [Docker](#run-with-docker-compose) · [MCP](#mcp-for-coding-agents) · [对标清单](docs/Git功能逐项对标.md)**

<img src="docs/social-preview.png" width="100%" alt="VibeGit — Git-native checkpoints, provenance and safe rewind for AI coding">

</div>

---

## English

VibeGit is a **self-hosted code forge on top of real Git** (bare repositories, Smart HTTP, LFS, hooks and standard refs), combined with a collaboration layer designed specifically for **Vibe Coding and autonomous coding agents**:

- AI agents write code in loops, forget context, hallucinate dependencies, and sometimes break a working tree *before* any commit exists.
- Ordinary Git remembers commits, not **why** an agent made them, what prompt/plan produced them, or what uncommitted working tree looked like ten minutes ago.
- VibeGit adds **non-destructive dirty-worktree checkpoints, CAS-safe rewind, replayable agent sessions, Git Notes AI provenance, multi-agent worktrees and a merge queue** — while `git clone`, `git push`, `git pull` and every standard Git GUI keep working natively.

Zero runtime npm dependencies. Requires **Node.js >= 24** and **Git >= 2.28**.

### Why people try it

| Moment in AI coding | What VibeGit gives you |
|---|---|
| "The agent just overwrote 20 files and nothing is committed yet." | `vg checkpoint create --local --push` snapshots staged, unstaged and untracked files using a temporary `GIT_INDEX_FILE`. Your real index and HEAD do not move. |
| "Rewinding fixed the branch but I might lose my latest changes." | Rewind creates safety refs/branches first (`vibe/safety/*` or `vibe/safety-local/*`) and uses compare-and-swap `update-ref` / `expected_sha`. |
| "Three agents keep stepping on each other." | Each agent gets an isolated branch and server worktree; merge queue items run sequentially and re-check `expected_sha` and PR readiness. |
| "Where did this line come from six months later?" | `refs/notes/vibe` stores structured JSON with `session_id`, `agent`, `model` and `prompt_hash` — **never raw prompt text** — plus AI-aware blame. |
| "I want Codex / Claude / Cursor to call the forge directly." | A built-in **16-tool MCP stdio server**, CLI (`vg`) and HTTP API expose sessions, checkpoints, diffs, risk scans, PRs and merge queues. |
| "I don't want a weird Git fork." | VibeGit runs **system Git** and `git http-backend`. Your Git client does not need a plugin. |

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

### How it compares (honestly)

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

This checks Node/Git prerequisites, runs contract checks and runs all 35 tests in an isolated temporary `HOME` so your global Git configuration or OS Keychain credential helper is never touched.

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

### 1. Dirty-worktree snapshot and rewind (local machine)

```bash
cd my-repo

# Start a tracked session (goal + spec + branch)
node /path/to/vibegit/bin/vg.js session start admin/my-repo \
  --goal "Implement OAuth login without breaking existing tests" \
  --agent codex

# Snapshot staged + unstaged + untracked files into a Git commit object.
# Real index and HEAD stay untouched. --push makes it recoverable on other machines.
node /path/to/vibegit/bin/vg.js checkpoint create --local --push --label "Before big refactor"

# Restore locally; saves current dirty state to vibe/safety-local/* before git reset
node /path/to/vibegit/bin/vg.js rewind <checkpoint-commit-sha>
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

Verified locally on macOS arm64, Node v26.15.0 and Git 2.54.0:

- **Two consecutive complete `npm test` runs: 35/35 passed, 0 failed each** (~70.4s and ~71.2s), zero Keychain dialogs.
- Contract verification (`npm run test:contracts`): 177 routes without exact duplicates, 177 Git commands, 64 server allowlist commands.
- Real browser verification on desktop and iPhone SE 375×667 viewport (public explore, login, code browser, PR detail and posting a PR comment, Vibe timeline/checkpoints/agents).

Full coverage list and reproducible output: **[docs/testing.md](docs/testing.md)**. Reproduce with `./scripts/verify.sh`.

## FAQ

**Is this a fork of Git or a custom Git protocol?**  
No. It uses system Git, bare repositories, standard refs, Smart HTTP and LFS. Standard `git clone`, `git push` and GUI clients work directly.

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
- [Good first issues](https://github.com/Jedi-ming/vibegit/contribute) — newcomer-friendly tasks
- [Discussions](https://github.com/Jedi-ming/vibegit/discussions) — usage questions, architecture ideas and AI coding workflows

Please read [CONTRIBUTING.md](CONTRIBUTING.md) and our [Code of Conduct](CODE_OF_CONDUCT.md). Licensed under the [MIT License](LICENSE).

---

## 中文指南

> Git-native 托管 + 面向 Vibe Coding 的安全网：AI 改崩了能退、每一行能追源、多个 Agent 不互相踩。

### 为什么做 VibeGit

普通 Git 只保存“已经 commit 的结果”，而 AI 编程最危险、最需要追溯的时刻往往发生在 **commit 之前**：

- Agent 一轮改了几十个文件，工作区还没提交就已经乱掉；
- 想回滚，又怕把刚才另一段有效改动一起滚掉；
- 三个月后看某一行代码，不知道是谁写的、依据哪段需求、哪个模型生成的；
- 多个 Agent 同时改一个目录互相覆盖，或者直接合并了未经评审的代码。

VibeGit 直接跑**真实 Git 裸仓库、Smart HTTP、LFS 和 hooks**，所以你的 `git clone/push/pull` 不需要任何插件；同时把检查点、回滚、会话、溯源和多智能体协作做成了平台一等公民。

### 60 秒跑起来

要求 **Node.js >= 24**、**Git >= 2.28**（零 npm 运行依赖，无需 `npm install`）：

```bash
git clone https://github.com/Jedi-ming/vibegit.git
cd vibegit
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

| 你想做什么 | 怎么做 |
|---|---|
| 未提交的工作区先存一份保险 | `vg checkpoint create --local --push --label "大改前"`（真实 index/HEAD 不动；`--push` 可跨机恢复） |
| 本地回滚又怕丢当前改动 | `vg rewind <commit或本地快照SHA>`，自动建立 `vibe/safety-local/*` 安全分支和脏区快照 |
| 从网页/接口安全回到检查点 | Web 检查点右侧点「安全回滚」，或调 `POST .../checkpoints/:id/restore`；受保护分支用 `mode:"new-branch"` |
| 让 Codex/Claude/Cursor 直接操作平台 | 按上文 [MCP 配置](#mcp-for-coding-agents) 接入 16 个 MCP 工具 |
| 原生 Git 推拉私有库 | `vg auth login` 后 `vg auth setup-git`（只配本服务器 URL 的凭据助手，不抹掉你的 osxkeychain） |
| 看每一行是不是 AI 写的 | `blame-ai` API / `vg blame-ai`，底层读 `refs/notes/vibe` 的 `prompt_hash` 与 Agent 信息（Git Notes 不含 Prompt 原文） |
| 多 Agent 并行开发后合并 | 每个 Agent 独立 worktree；改动走 `/vibe/agents/:id/sync`；加入合并队列串行验证合并 |

更详细的中文 API、规则、MCP、SSH 和运维说明可参考 [托管与 Vibe 功能对标文档](docs/托管与Vibe功能对标.md)。使用问题、想法和自定义工作流欢迎到 [Discussions](https://github.com/Jedi-ming/vibegit/discussions) 交流。
