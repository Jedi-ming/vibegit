# Git 功能逐项对标清单

> 自动生成于项目代码。共收录 **177** 个 Git 子命令，其中当前系统 Git 的 `--list-cmds=builtins` 100% 在列。

## 1. 为什么“对标每一项”不会重新发明一套不兼容 Git

VibeGit 把系统 Git 作为唯一对象与协议内核：blob/tree/commit/tag、索引、delta、pack、reflog、ref、pack 协商全部来自真实 Git。因此用户直接执行 `git clone/fetch/pull/push` 就是原生 Git，而不会出现“自研对象格式导致第三方 Git 客户端不认”的问题。

在此之上提供四层执行入口：

| 入口 | 覆盖范围 | 语义保证 |
|---|---|---|
| `vg git <子命令> ...` 或 `vg <子命令> ...` | **全部** Git 子命令与参数（含交互式 TTY、GUI、alias、环境变量） | 直接 `spawnSync("git", args, { stdio: "inherit" })`，退出码与行为一致 |
| Smart HTTP `/{owner}/{repo}.git` | clone / fetch / pull / push / ls-remote、协议 v0/v2、浅克隆、部分克隆、LFS | 调用 `git http-backend`，认证与私有库权限在服务端前置检查 |
| SSH 强制命令桥 `bin/vg-ssh.js` | `git-upload-pack` / `git-receive-pack` | 配合系统 `sshd`、SSH 公钥和 authorized_keys，限制只能执行两个 Git 服务命令 |
| 服务端 REST `POST .../git/exec` | 64 个非交互子命令 | 在裸仓库或隔离临时 clone 中执行；写回分支需显式 `push:true`；拒绝 `-c` 覆盖配置 |

仅本地 CLI 执行（或经专用 HTTP 接口替代）的命令：`git add--interactive`、`git archive`、`git archive--remote`、`git backfill`、`git bisect`、`git bugreport`、`git bundle`、`git check-mailmap`、`git checkout--worker`、`git checkout-index`、`git citool`、`git clone`、`git column`、`git commit-graph`、`git credential`、`git credential-cache`、`git credential-cache--daemon`、`git credential-osxkeychain`、`git credential-store`、`git daemon`、`git diagnose`、`git diff-pairs`、`git difftool`、`git fast-export`、`git fast-import`、`git fetch`、`git fetch-pack`、`git filter-branch`、`git fmt-merge-msg`、`git for-each-repo`、`git format-patch`、`git fsck-objects`、`git fsmonitor--daemon`、`git gc`、`git gui`、`git help`、`git history`、`git hook`、`git http-backend`、`git http-fetch`、`git http-push`、`git imap-send`、`git index-pack`、`git init`、`git init-db`、`git instaweb`、`git interpret-trailers`、`git last-modified`、`git ls-remote`、`git mailinfo`、`git mailsplit`、`git maintenance`、`git merge-file`、`git merge-index`、`git merge-octopus`、`git merge-one-file`、`git merge-ours`、`git merge-recursive`、`git merge-recursive-ours`、`git merge-recursive-theirs`、`git merge-resolve`、`git merge-subtree`、`git mergetool`、`git multi-pack-index`、`git notes`、`git p4`、`git pack-objects`、`git pack-redundant`、`git pack-refs`、`git patch-id`、`git pickaxe`、`git prune`、`git prune-packed`、`git pull`、`git push`、`git quiltimport`、`git receive-pack`、`git reflog`、`git refs`、`git remote`、`git remote-ext`、`git remote-fd`、`git remote-ftp`、`git remote-ftps`、`git remote-http`、`git remote-https`、`git repack`、`git replace`、`git replay`、`git repo`、`git request-pull`、`git send-email`、`git send-pack`、`git sh-i18n`、`git sh-setup`、`git shell`、`git show-index`、`git sparse-checkout`、`git stripspace`、`git submodule`、`git submodule--helper`、`git subtree`、`git symbolic-ref`、`git unpack-objects`、`git update-index`、`git update-ref`、`git update-server-info`、`git upload-archive`、`git upload-archive--writer`、`git upload-pack`、`git web--browse`、`git whatchanged`、`git worktree`。这些命令本质上是本机 GUI、邮件发送、凭据缓存、网络守护进程或 HTTP 后端入口；其中 HTTP 推送/拉取已由 Smart HTTP 服务完整提供，不需要再开放原始 `git daemon` 或 `git http-backend`。

## 2. Git 功能域逐项对标

| Git 功能项 | 状态 | 落地位置与验证方式 |
|---|---|---|
| 仓库初始化 `git init`（含 `--bare`、初始分支） | 实现 | 创建私有/公开/组织仓库自动初始化裸仓库并安装 hooks；本地 `vg git init` 原生一致 |
| 克隆 `git clone`（本地、HTTP(S)、SSH、递归子模块） | 实现 | Smart HTTP `/owner/repo.git`；`vg clone owner/repo`；SSH 使用 `bin/vg-ssh.js` 强制命令桥；子模块由原生 Git 处理 |
| 拉取 `git fetch`（refspec、prune、tags、多远端） | 实现 | 服务端 `git-upload-pack` 由系统 Git 原生提供；本地命令完全一致 |
| 拉取合并 `git pull`（merge / rebase / ff-only） | 实现 | 客户端原生 Git；Web/API 提供分支 Rebase、PR update-branch |
| 推送 `git push`（refspec、删除分支/标签、`--force-with-lease`） | 实现 | Smart HTTP `git-receive-pack`；受 `pre-receive` 权限与分支保护规则约束 |
| 浅克隆 `--depth` / `--shallow-since` / `--shallow-exclude` | 实现 | 原生 upload-pack 支持；E2E 实测 `--depth=1` 历史长度为 1 |
| 部分克隆 `--filter=blob:none` / `tree:0` | 实现 | 裸仓库开启 `uploadpack.allowFilter=true`；E2E 实测 blob:none |
| 远端管理 `git remote add/remove/rename/set-url/show/prune` | 实现 | `vg git remote ...` 原生执行；Fork 自动配置 `upstream` |
| 对象格式 blob/tree/commit/tag、松散对象与 pack/delta | 实现 | 直接复用系统 Git 对象库与 pack 协议，无自定义不兼容格式 |
| 索引 index、`update-index`、`read-tree`、`write-tree` | 实现 | 本地原生；本地 Vibe 检查点用独立临时 `GIT_INDEX_FILE`，不修改用户暂存区 |
| 分支创建/删除/重命名/跟踪/上游/合并 | 实现 | REST branches、Web 页面、`vg git branch` 与原生 checkout/switch |
| 标签轻量/附注/签名/删除与按标签归档 | 实现 | REST tags、Web、归档接口和原生 `git tag` |
| 提交、修订 `--amend`、签名 `git commit -S` | 实现 | 原生本地命令完全支持；服务端提交返回 GPG 验证状态并支持 AI Notes |
| 合并 merge（ff、no-ff、ort 策略）、squash、rebase 合并 | 实现 | PR API 支持 merge/squash/rebase，合并队列支持串行执行 |
| cherry-pick / revert / rebase / rerere | 实现 | 本地 `vg git` 完整原生语义；服务端隔离临时工作区 API 支持并可选推回 |
| 交互式 rebase `-i` / add `-p` / add `--interactive` | 实现（本地） | `vg git` 直接继承终端 TTY，交互体验与原生 Git 相同 |
| reset（soft/mixed/hard）、restore、clean、rm、mv | 实现 | 本地原生；`vg rewind` 额外自动创建可恢复安全分支 |
| stash push/save/list/show/pop/apply/branch/drop/clear | 实现 | `vg git stash ...` 原生支持 |
| worktree add/list/lock/move/prune/remove | 实现 | 原生支持；Vibe 多智能体自动创建独立分支和 worktree |
| submodule add/init/update/status/sync/foreach/deinit | 实现 | 原生 Git 完整支持（E2E 实测本地子模块添加与文件拉取） |
| sparse-checkout init/set/add/reapply/disable/list | 实现 | 原生支持（E2E 实测 cone 模式 set/disable） |
| reflog、ref 命名空间、notes、replace 对象替换 | 实现 | 原生 refs；服务端自定义 refs API 与 `refs/notes/vibe` 溯源笔记 |
| log/show/diff/diff-tree/shortlog/describe/name-rev/grep | 实现 | REST 提交/比较/搜索 API、Web 页面及原生 CLI |
| blame / annotate（行级与 porcelain 输出） | 实现 | 标准 Blame API + `blame-ai` 叠加 AI 会话、模型、提示词哈希溯源 |
| bisect start/bad/good/skip/run/reset/log/replay/terms | 实现 | 本地原生完整支持（E2E 实测 bisect 流程） |
| format-patch / apply / am / mailinfo / mailsplit | 实现 | 本地原生；服务端 git/exec 支持非交互执行，PR 提供 `.patch` 导出 |
| bundle create/verify/list-heads/unbundle | 实现 | 本地原生 + 服务端 Bundle 下载与导入接口（E2E 实测回流校验） |
| archive（tar/tar.gz/zip）与 codeload 下载 | 实现 | `/archive/tar.gz`、`/archive/zip`、`/archive/tar` 接口 |
| fast-export / fast-import | 实现 | 本地原生（E2E 实测导出再导入裸仓库） |
| fsck / gc / repack / prune / pack-refs / count-objects / commit-graph | 实现 | 本地原生 + 服务端维护命令执行 API |
| config 多级配置、alias、include、环境变量 GIT_* | 实现 | 本地 `vg git` 100% 继承原生 Git 环境；服务端禁止通过 `-c` 覆盖 hooksPath 等危险配置 |
| ignore / attributes（.gitignore、.gitattributes、check-ignore/check-attr） | 实现 | 由原生 Git 处理，LFS 与子模块 `.gitattributes` 可直接工作 |
| GPG 签名验证 `verify-commit` / `verify-tag`、SSH 密钥管理 | 实现 | 提交详情执行系统 Git 验签；用户 SSH/PGP 公钥 CRUD 入库 |
| Git hooks（pre-commit/commit-msg/pre-push 本地 hooks 与 pre-receive/post-receive 服务端 hooks） | 实现 | 服务端自动安装 pre/post-receive；本地 hooks 原生运行 |
| LFS 大文件存储（Batch API、上传/下载 SHA-256 校验、文件锁） | 实现 | 兼容 Git LFS HTTP Batch 协议与 locks 接口（E2E 实测） |
| 权限控制：公开/私有、组织、协作者、角色、Deploy Keys、访问令牌 | 实现 | 匿名/私有访问隔离；clone 读取与 push 写入分别鉴权 |
| 分支保护：禁强推、禁删除、必须 PR、审批人数、CI 状态、线性历史 | 实现 | 服务端 pre-receive hook + PR 合并前二次门禁校验 |
| 代码托管协作：Issues/Labels/Milestones/PR/Reviews/Fork/Watch/Star/Release/Wiki/Webhooks/Notifications/Search | 实现 | Web 与 REST API 全覆盖；Wiki 同步存储在独立 `.wiki.git` |

## 3. 全部 Git 子命令逐项矩阵

| # | 子命令 | 分类 | 本地原生直通 | 服务端 `git/exec` | 说明 |
|---:|---|---|---|---|---|
| 1 | `git add` | 暂存与工作区 | ✅ `vg git add` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 2 | `git add--interactive` | 其他底层命令 | ✅ `vg git add--interactive` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 3 | `git am` | 合并与变基 | ✅ `vg git am` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 4 | `git annotate` | 提交与历史 | ✅ `vg git annotate` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 5 | `git apply` | 合并与变基 | ✅ `vg git apply` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 6 | `git archive` | 归档与导出 | ✅ `vg git archive` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 7 | `git archive--remote` | 远程同步 | ✅ `vg git archive--remote` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 8 | `git backfill` | 其他底层命令 | ✅ `vg git backfill` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 9 | `git bisect` | 提交与历史 | ✅ `vg git bisect` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 10 | `git blame` | 提交与历史 | ✅ `vg git blame` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 11 | `git branch` | 分支与标签 | ✅ `vg git branch` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 12 | `git bugreport` | 配置与诊断 | ✅ `vg git bugreport` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 13 | `git bundle` | 远程同步 | ✅ `vg git bundle` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 14 | `git cat-file` | 对象与存储维护 | ✅ `vg git cat-file` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 15 | `git check-attr` | 配置与诊断 | ✅ `vg git check-attr` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 16 | `git check-ignore` | 配置与诊断 | ✅ `vg git check-ignore` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 17 | `git check-mailmap` | 配置与诊断 | ✅ `vg git check-mailmap` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 18 | `git check-ref-format` | 分支与标签 | ✅ `vg git check-ref-format` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 19 | `git checkout` | 分支与标签 | ✅ `vg git checkout` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 20 | `git checkout--worker` | 暂存与工作区 | ✅ `vg git checkout--worker` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 21 | `git checkout-index` | 暂存与工作区 | ✅ `vg git checkout-index` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 22 | `git cherry` | 提交与历史 | ✅ `vg git cherry` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 23 | `git cherry-pick` | 合并与变基 | ✅ `vg git cherry-pick` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 24 | `git citool` | 其他底层命令 | ✅ `vg git citool` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 25 | `git clean` | 暂存与工作区 | ✅ `vg git clean` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 26 | `git clone` | 远程同步 | ✅ `vg git clone` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 27 | `git column` | 配置与诊断 | ✅ `vg git column` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 28 | `git commit` | 提交与历史 | ✅ `vg git commit` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 29 | `git commit-graph` | 对象与存储维护 | ✅ `vg git commit-graph` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 30 | `git commit-tree` | 暂存与工作区 | ✅ `vg git commit-tree` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 31 | `git config` | 配置与诊断 | ✅ `vg git config` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 32 | `git count-objects` | 对象与存储维护 | ✅ `vg git count-objects` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 33 | `git credential` | 配置与诊断 | ✅ `vg git credential` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 34 | `git credential-cache` | 配置与诊断 | ✅ `vg git credential-cache` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 35 | `git credential-cache--daemon` | 其他底层命令 | ✅ `vg git credential-cache--daemon` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 36 | `git credential-osxkeychain` | 其他底层命令 | ✅ `vg git credential-osxkeychain` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 37 | `git credential-store` | 配置与诊断 | ✅ `vg git credential-store` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 38 | `git daemon` | 其他底层命令 | ✅ `vg git daemon` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 39 | `git describe` | 提交与历史 | ✅ `vg git describe` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 40 | `git diagnose` | 配置与诊断 | ✅ `vg git diagnose` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 41 | `git diff` | 提交与历史 | ✅ `vg git diff` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 42 | `git diff-files` | 提交与历史 | ✅ `vg git diff-files` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 43 | `git diff-index` | 提交与历史 | ✅ `vg git diff-index` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 44 | `git diff-pairs` | 提交与历史 | ✅ `vg git diff-pairs` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 45 | `git diff-tree` | 提交与历史 | ✅ `vg git diff-tree` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 46 | `git difftool` | 其他底层命令 | ✅ `vg git difftool` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 47 | `git fast-export` | 归档与导出 | ✅ `vg git fast-export` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 48 | `git fast-import` | 归档与导出 | ✅ `vg git fast-import` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 49 | `git fetch` | 远程同步 | ✅ `vg git fetch` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 50 | `git fetch-pack` | 远程同步 | ✅ `vg git fetch-pack` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 51 | `git filter-branch` | 合并与变基 | ✅ `vg git filter-branch` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 52 | `git fmt-merge-msg` | 合并与变基 | ✅ `vg git fmt-merge-msg` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 53 | `git for-each-ref` | 其他底层命令 | ✅ `vg git for-each-ref` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 54 | `git for-each-repo` | 对象与存储维护 | ✅ `vg git for-each-repo` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 55 | `git format-patch` | 提交与历史 | ✅ `vg git format-patch` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 56 | `git fsck` | 对象与存储维护 | ✅ `vg git fsck` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 57 | `git fsck-objects` | 对象与存储维护 | ✅ `vg git fsck-objects` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 58 | `git fsmonitor--daemon` | 其他底层命令 | ✅ `vg git fsmonitor--daemon` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 59 | `git gc` | 对象与存储维护 | ✅ `vg git gc` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 60 | `git get-tar-commit-id` | 补丁与邮件 | ✅ `vg git get-tar-commit-id` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 61 | `git grep` | 提交与历史 | ✅ `vg git grep` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 62 | `git gui` | 其他底层命令 | ✅ `vg git gui` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 63 | `git hash-object` | 对象与存储维护 | ✅ `vg git hash-object` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 64 | `git help` | 配置与诊断 | ✅ `vg git help` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 65 | `git history` | 其他底层命令 | ✅ `vg git history` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 66 | `git hook` | 配置与诊断 | ✅ `vg git hook` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 67 | `git http-backend` | 其他底层命令 | ✅ `vg git http-backend` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 68 | `git http-fetch` | 远程同步 | ✅ `vg git http-fetch` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 69 | `git http-push` | 远程同步 | ✅ `vg git http-push` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 70 | `git imap-send` | 其他底层命令 | ✅ `vg git imap-send` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 71 | `git index-pack` | 对象与存储维护 | ✅ `vg git index-pack` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 72 | `git init` | 对象与存储维护 | ✅ `vg git init` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 73 | `git init-db` | 对象与存储维护 | ✅ `vg git init-db` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 74 | `git instaweb` | 其他底层命令 | ✅ `vg git instaweb` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 75 | `git interpret-trailers` | 补丁与邮件 | ✅ `vg git interpret-trailers` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 76 | `git last-modified` | 其他底层命令 | ✅ `vg git last-modified` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 77 | `git log` | 提交与历史 | ✅ `vg git log` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 78 | `git ls-files` | 暂存与工作区 | ✅ `vg git ls-files` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 79 | `git ls-remote` | 远程同步 | ✅ `vg git ls-remote` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 80 | `git ls-tree` | 暂存与工作区 | ✅ `vg git ls-tree` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 81 | `git mailinfo` | 补丁与邮件 | ✅ `vg git mailinfo` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 82 | `git mailsplit` | 补丁与邮件 | ✅ `vg git mailsplit` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 83 | `git maintenance` | 对象与存储维护 | ✅ `vg git maintenance` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 84 | `git merge` | 合并与变基 | ✅ `vg git merge` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 85 | `git merge-base` | 提交与历史 | ✅ `vg git merge-base` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 86 | `git merge-file` | 合并与变基 | ✅ `vg git merge-file` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 87 | `git merge-index` | 其他底层命令 | ✅ `vg git merge-index` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 88 | `git merge-octopus` | 其他底层命令 | ✅ `vg git merge-octopus` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 89 | `git merge-one-file` | 配置与诊断 | ✅ `vg git merge-one-file` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 90 | `git merge-ours` | 其他底层命令 | ✅ `vg git merge-ours` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 91 | `git merge-recursive` | 其他底层命令 | ✅ `vg git merge-recursive` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 92 | `git merge-recursive-ours` | 其他底层命令 | ✅ `vg git merge-recursive-ours` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 93 | `git merge-recursive-theirs` | 其他底层命令 | ✅ `vg git merge-recursive-theirs` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 94 | `git merge-resolve` | 其他底层命令 | ✅ `vg git merge-resolve` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 95 | `git merge-subtree` | 其他底层命令 | ✅ `vg git merge-subtree` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 96 | `git merge-tree` | 合并与变基 | ✅ `vg git merge-tree` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 97 | `git mergetool` | 其他底层命令 | ✅ `vg git mergetool` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 98 | `git mktag` | 对象与存储维护 | ✅ `vg git mktag` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 99 | `git mktree` | 对象与存储维护 | ✅ `vg git mktree` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 100 | `git multi-pack-index` | 对象与存储维护 | ✅ `vg git multi-pack-index` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 101 | `git mv` | 暂存与工作区 | ✅ `vg git mv` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 102 | `git name-rev` | 提交与历史 | ✅ `vg git name-rev` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 103 | `git notes` | 提交与历史 | ✅ `vg git notes` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 104 | `git p4` | 其他底层命令 | ✅ `vg git p4` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 105 | `git pack-objects` | 对象与存储维护 | ✅ `vg git pack-objects` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 106 | `git pack-redundant` | 对象与存储维护 | ✅ `vg git pack-redundant` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 107 | `git pack-refs` | 对象与存储维护 | ✅ `vg git pack-refs` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 108 | `git patch-id` | 补丁与邮件 | ✅ `vg git patch-id` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 109 | `git pickaxe` | 其他底层命令 | ✅ `vg git pickaxe` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 110 | `git prune` | 对象与存储维护 | ✅ `vg git prune` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 111 | `git prune-packed` | 对象与存储维护 | ✅ `vg git prune-packed` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 112 | `git pull` | 远程同步 | ✅ `vg git pull` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 113 | `git push` | 远程同步 | ✅ `vg git push` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 114 | `git quiltimport` | 补丁与邮件 | ✅ `vg git quiltimport` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 115 | `git range-diff` | 提交与历史 | ✅ `vg git range-diff` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 116 | `git read-tree` | 暂存与工作区 | ✅ `vg git read-tree` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 117 | `git rebase` | 合并与变基 | ✅ `vg git rebase` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 118 | `git receive-pack` | 其他底层命令 | ✅ `vg git receive-pack` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 119 | `git reflog` | 提交与历史 | ✅ `vg git reflog` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 120 | `git refs` | 其他底层命令 | ✅ `vg git refs` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 121 | `git remote` | 远程同步 | ✅ `vg git remote` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 122 | `git remote-ext` | 其他底层命令 | ✅ `vg git remote-ext` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 123 | `git remote-fd` | 其他底层命令 | ✅ `vg git remote-fd` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 124 | `git remote-ftp` | 其他底层命令 | ✅ `vg git remote-ftp` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 125 | `git remote-ftps` | 其他底层命令 | ✅ `vg git remote-ftps` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 126 | `git remote-http` | 其他底层命令 | ✅ `vg git remote-http` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 127 | `git remote-https` | 其他底层命令 | ✅ `vg git remote-https` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 128 | `git repack` | 对象与存储维护 | ✅ `vg git repack` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 129 | `git replace` | 分支与标签 | ✅ `vg git replace` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 130 | `git replay` | 其他底层命令 | ✅ `vg git replay` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 131 | `git repo` | 其他底层命令 | ✅ `vg git repo` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 132 | `git request-pull` | 远程同步 | ✅ `vg git request-pull` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 133 | `git rerere` | 合并与变基 | ✅ `vg git rerere` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 134 | `git reset` | 暂存与工作区 | ✅ `vg git reset` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 135 | `git restore` | 暂存与工作区 | ✅ `vg git restore` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 136 | `git rev-list` | 提交与历史 | ✅ `vg git rev-list` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 137 | `git rev-parse` | 其他底层命令 | ✅ `vg git rev-parse` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 138 | `git revert` | 合并与变基 | ✅ `vg git revert` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 139 | `git rm` | 暂存与工作区 | ✅ `vg git rm` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 140 | `git send-email` | 补丁与邮件 | ✅ `vg git send-email` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 141 | `git send-pack` | 远程同步 | ✅ `vg git send-pack` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 142 | `git sh-i18n` | 其他底层命令 | ✅ `vg git sh-i18n` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 143 | `git sh-setup` | 其他底层命令 | ✅ `vg git sh-setup` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 144 | `git shell` | 其他底层命令 | ✅ `vg git shell` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 145 | `git shortlog` | 提交与历史 | ✅ `vg git shortlog` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 146 | `git show` | 提交与历史 | ✅ `vg git show` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 147 | `git show-branch` | 提交与历史 | ✅ `vg git show-branch` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 148 | `git show-index` | 提交与历史 | ✅ `vg git show-index` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 149 | `git show-ref` | 其他底层命令 | ✅ `vg git show-ref` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 150 | `git sparse-checkout` | 分支与标签 | ✅ `vg git sparse-checkout` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 151 | `git stage` | 暂存与工作区 | ✅ `vg git stage` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 152 | `git stash` | 暂存与工作区 | ✅ `vg git stash` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 153 | `git status` | 暂存与工作区 | ✅ `vg git status` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 154 | `git stripspace` | 补丁与邮件 | ✅ `vg git stripspace` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 155 | `git submodule` | 远程同步 | ✅ `vg git submodule` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 156 | `git submodule--helper` | 其他底层命令 | ✅ `vg git submodule--helper` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 157 | `git subtree` | 其他底层命令 | ✅ `vg git subtree` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 158 | `git switch` | 分支与标签 | ✅ `vg git switch` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 159 | `git symbolic-ref` | 分支与标签 | ✅ `vg git symbolic-ref` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 160 | `git tag` | 分支与标签 | ✅ `vg git tag` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 161 | `git unpack-file` | 其他底层命令 | ✅ `vg git unpack-file` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 162 | `git unpack-objects` | 对象与存储维护 | ✅ `vg git unpack-objects` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 163 | `git update-index` | 暂存与工作区 | ✅ `vg git update-index` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 164 | `git update-ref` | 其他底层命令 | ✅ `vg git update-ref` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 165 | `git update-server-info` | 对象与存储维护 | ✅ `vg git update-server-info` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 166 | `git upload-archive` | 归档与导出 | ✅ `vg git upload-archive` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 167 | `git upload-archive--writer` | 其他底层命令 | ✅ `vg git upload-archive--writer` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 168 | `git upload-pack` | 其他底层命令 | ✅ `vg git upload-pack` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 169 | `git var` | 配置与诊断 | ✅ `vg git var` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 170 | `git verify-commit` | 对象与存储维护 | ✅ `vg git verify-commit` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 171 | `git verify-pack` | 对象与存储维护 | ✅ `vg git verify-pack` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 172 | `git verify-tag` | 对象与存储维护 | ✅ `vg git verify-tag` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 173 | `git version` | 配置与诊断 | ✅ `vg git version` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
| 174 | `git web--browse` | 其他底层命令 | ✅ `vg git web--browse` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 175 | `git whatchanged` | 提交与历史 | ✅ `vg git whatchanged` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 176 | `git worktree` | 分支与标签 | ✅ `vg git worktree` | —（专用接口或本地运行） | 仅通过本地 vg git CLI 或专用 Git 服务接口运行 |
| 177 | `git write-tree` | 暂存与工作区 | ✅ `vg git write-tree` | ✅ | 通过 /git/exec 白名单受控执行（只读命令可在 bare 模式执行，写命令在临时工作区执行） |
