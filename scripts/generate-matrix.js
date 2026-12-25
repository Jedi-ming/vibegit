'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { ALL_GIT_COMMANDS, capabilityList } = require('../src/git-commands');

const root = path.resolve(__dirname, '..');
const items = capabilityList();
const serverCount = items.filter((x) => x.server_api).length;
const localOnly = items.filter((x) => !x.server_api).map((x) => `\`git ${x.command}\``).join('、');

const transportRows = [
  ['仓库初始化 `git init`（含 `--bare`、初始分支）', '实现', '创建私有/公开/组织仓库自动初始化裸仓库并安装 hooks；本地 `vg git init` 原生一致'],
  ['克隆 `git clone`（本地、HTTP(S)、SSH、递归子模块）', '实现', 'Smart HTTP `/owner/repo.git`；`vg clone owner/repo`；SSH 使用 `bin/vg-ssh.js` 强制命令桥；子模块由原生 Git 处理'],
  ['拉取 `git fetch`（refspec、prune、tags、多远端）', '实现', '服务端 `git-upload-pack` 由系统 Git 原生提供；本地命令完全一致'],
  ['拉取合并 `git pull`（merge / rebase / ff-only）', '实现', '客户端原生 Git；Web/API 提供分支 Rebase、PR update-branch'],
  ['推送 `git push`（refspec、删除分支/标签、`--force-with-lease`）', '实现', 'Smart HTTP `git-receive-pack`；受 `pre-receive` 权限与分支保护规则约束'],
  ['浅克隆 `--depth` / `--shallow-since` / `--shallow-exclude`', '实现', '原生 upload-pack 支持；E2E 实测 `--depth=1` 历史长度为 1'],
  ['部分克隆 `--filter=blob:none` / `tree:0`', '实现', '裸仓库开启 `uploadpack.allowFilter=true`；E2E 实测 blob:none'],
  ['远端管理 `git remote add/remove/rename/set-url/show/prune`', '实现', '`vg git remote ...` 原生执行；Fork 自动配置 `upstream`'],
  ['对象格式 blob/tree/commit/tag、松散对象与 pack/delta', '实现', '直接复用系统 Git 对象库与 pack 协议，无自定义不兼容格式'],
  ['索引 index、`update-index`、`read-tree`、`write-tree`', '实现', '本地原生；本地 Vibe 检查点用独立临时 `GIT_INDEX_FILE`，不修改用户暂存区'],
  ['分支创建/删除/重命名/跟踪/上游/合并', '实现', 'REST branches、Web 页面、`vg git branch` 与原生 checkout/switch'],
  ['标签轻量/附注/签名/删除与按标签归档', '实现', 'REST tags、Web、归档接口和原生 `git tag`'],
  ['提交、修订 `--amend`、签名 `git commit -S`', '实现', '原生本地命令完全支持；服务端提交返回 GPG 验证状态并支持 AI Notes'],
  ['合并 merge（ff、no-ff、ort 策略）、squash、rebase 合并', '实现', 'PR API 支持 merge/squash/rebase，合并队列支持串行执行'],
  ['cherry-pick / revert / rebase / rerere', '实现', '本地 `vg git` 完整原生语义；服务端隔离临时工作区 API 支持并可选推回'],
  ['交互式 rebase `-i` / add `-p` / add `--interactive`', '实现（本地）', '`vg git` 直接继承终端 TTY，交互体验与原生 Git 相同'],
  ['reset（soft/mixed/hard）、restore、clean、rm、mv', '实现', '本地原生；`vg rewind` 额外自动创建可恢复安全分支'],
  ['stash push/save/list/show/pop/apply/branch/drop/clear', '实现', '`vg git stash ...` 原生支持'],
  ['worktree add/list/lock/move/prune/remove', '实现', '原生支持；Vibe 多智能体自动创建独立分支和 worktree'],
  ['submodule add/init/update/status/sync/foreach/deinit', '实现', '原生 Git 完整支持（E2E 实测本地子模块添加与文件拉取）'],
  ['sparse-checkout init/set/add/reapply/disable/list', '实现', '原生支持（E2E 实测 cone 模式 set/disable）'],
  ['reflog、ref 命名空间、notes、replace 对象替换', '实现', '原生 refs；服务端自定义 refs API 与 `refs/notes/vibe` 溯源笔记'],
  ['log/show/diff/diff-tree/shortlog/describe/name-rev/grep', '实现', 'REST 提交/比较/搜索 API、Web 页面及原生 CLI'],
  ['blame / annotate（行级与 porcelain 输出）', '实现', '标准 Blame API + `blame-ai` 叠加 AI 会话、模型、提示词哈希溯源'],
  ['bisect start/bad/good/skip/run/reset/log/replay/terms', '实现', '本地原生完整支持（E2E 实测 bisect 流程）'],
  ['format-patch / apply / am / mailinfo / mailsplit', '实现', '本地原生；服务端 git/exec 支持非交互执行，PR 提供 `.patch` 导出'],
  ['bundle create/verify/list-heads/unbundle', '实现', '本地原生 + 服务端 Bundle 下载与导入接口（E2E 实测回流校验）'],
  ['archive（tar/tar.gz/zip）与 codeload 下载', '实现', '`/archive/tar.gz`、`/archive/zip`、`/archive/tar` 接口'],
  ['fast-export / fast-import', '实现', '本地原生（E2E 实测导出再导入裸仓库）'],
  ['fsck / gc / repack / prune / pack-refs / count-objects / commit-graph', '实现', '本地原生 + 服务端维护命令执行 API'],
  ['config 多级配置、alias、include、环境变量 GIT_*', '实现', '本地 `vg git` 100% 继承原生 Git 环境；服务端禁止通过 `-c` 覆盖 hooksPath 等危险配置'],
  ['ignore / attributes（.gitignore、.gitattributes、check-ignore/check-attr）', '实现', '由原生 Git 处理，LFS 与子模块 `.gitattributes` 可直接工作'],
  ['GPG 签名验证 `verify-commit` / `verify-tag`、SSH 密钥管理', '实现', '提交详情执行系统 Git 验签；用户 SSH/PGP 公钥 CRUD 入库'],
  ['Git hooks（pre-commit/commit-msg/pre-push 本地 hooks 与 pre-receive/post-receive 服务端 hooks）', '实现', '服务端自动安装 pre/post-receive；本地 hooks 原生运行'],
  ['LFS 大文件存储（Batch API、上传/下载 SHA-256 校验、文件锁）', '实现', '兼容 Git LFS HTTP Batch 协议与 locks 接口（E2E 实测）'],
  ['权限控制：公开/私有、组织、协作者、角色、Deploy Keys、访问令牌', '实现', '匿名/私有访问隔离；clone 读取与 push 写入分别鉴权'],
  ['分支保护：禁强推、禁删除、必须 PR、审批人数、CI 状态、线性历史', '实现', '服务端 pre-receive hook + PR 合并前二次门禁校验'],
  ['代码托管协作：Issues/Labels/Milestones/PR/Reviews/Fork/Watch/Star/Release/Wiki/Webhooks/Notifications/Search', '实现', 'Web 与 REST API 全覆盖；Wiki 同步存储在独立 `.wiki.git`']
];

const lines = [];
lines.push('# Git 功能逐项对标清单', '', `> 自动生成于项目代码。共收录 **${ALL_GIT_COMMANDS.length}** 个 Git 子命令，其中当前系统 Git 的 \`--list-cmds=builtins\` 100% 在列。`, '',
  '## 1. 为什么“对标每一项”不会重新发明一套不兼容 Git', '',
  'VibeGit 把系统 Git 作为唯一对象与协议内核：blob/tree/commit/tag、索引、delta、pack、reflog、ref、pack 协商全部来自真实 Git。因此用户直接执行 `git clone/fetch/pull/push` 就是原生 Git，而不会出现“自研对象格式导致第三方 Git 客户端不认”的问题。', '',
  '在此之上提供四层执行入口：', '',
  '| 入口 | 覆盖范围 | 语义保证 |', '|---|---|---|',
  '| `vg git <子命令> ...` 或 `vg <子命令> ...` | **全部** Git 子命令与参数（含交互式 TTY、GUI、alias、环境变量） | 直接 `spawnSync("git", args, { stdio: "inherit" })`，退出码与行为一致 |',
  '| Smart HTTP `/{owner}/{repo}.git` | clone / fetch / pull / push / ls-remote、协议 v0/v2、浅克隆、部分克隆、LFS | 调用 `git http-backend`，认证与私有库权限在服务端前置检查 |',
  '| SSH 强制命令桥 `bin/vg-ssh.js` | `git-upload-pack` / `git-receive-pack` | 配合系统 `sshd`、SSH 公钥和 authorized_keys，限制只能执行两个 Git 服务命令 |',
  `| 服务端 REST \`POST .../git/exec\` | ${serverCount} 个非交互子命令 | 在裸仓库或隔离临时 clone 中执行；写回分支需显式 \`push:true\`；拒绝 \`-c\` 覆盖配置 |`, '',
  `仅本地 CLI 执行（或经专用 HTTP 接口替代）的命令：${localOnly}。这些命令本质上是本机 GUI、邮件发送、凭据缓存、网络守护进程或 HTTP 后端入口；其中 HTTP 推送/拉取已由 Smart HTTP 服务完整提供，不需要再开放原始 \`git daemon\` 或 \`git http-backend\`。`, '',
  '## 2. Git 功能域逐项对标', '', '| Git 功能项 | 状态 | 落地位置与验证方式 |', '|---|---|---|',
  ...transportRows.map((r) => `| ${r[0]} | ${r[1]} | ${r[2]} |`), '',
  '## 3. 全部 Git 子命令逐项矩阵', '', '| # | 子命令 | 分类 | 本地原生直通 | 服务端 `git/exec` | 说明 |', '|---:|---|---|---|---|---|');
items.forEach((x, i) => lines.push(`| ${i + 1} | \`git ${x.command}\` | ${x.category} | ✅ \`vg git ${x.command}\` | ${x.server_api ? '✅' : '—（专用接口或本地运行）'} | ${x.notes} |`));

fs.writeFileSync(path.join(root, 'docs', 'Git功能逐项对标.md'), lines.join('\n') + '\n');
console.log(`已生成 docs/Git功能逐项对标.md：${items.length} 项`);
