# 代码托管与 Vibe Coding 功能对标

## 1. 托管平台能力

| 模块 | 功能项 | 实现入口与保证 |
|---|---|---|
| 用户与认证 | scrypt 密码哈希、登录会话令牌（session）与 PAT 区分、Basic/Bearer、TTL 过期、改密与吊销旧会话、管理员重置密码 | `/api/v1/auth/*`、`/user/password`、`/user/tokens`；PAT 权限受 scopes 约束且不可再铸令牌 |
| 凭据与密钥 | SSH 公钥与指纹（全库去重）、GPG 公钥登记、读写/只读 Deploy Key、按 URL 隔离的 Git credential helper | `/user/keys`、`/deploy-keys`、`vg credential`、`vg auth setup-git`（不覆盖全局其他 helper） |
| 组织与权限 | 组织角色 owner/admin/member 规范化、协作者五级角色、末位组织 owner 防删/防降级、用户名与组织名跨表唯一 | `repoAccess` 在 HTTP 与 SSH 桥使用同一角色语义；组织私有仓库元数据不对非成员泄露 |
| 仓库生命周期 | 创建（空仓库或 README）、临时目录导入成功后原子落位、失败零残留、模板生成、删除进入 `deleting` 状态 | `/api/v1/user/repos`、`/orgs/:org/repos`、`/import_url`、`/generate`；默认禁止 `.wiki` 后缀避免 Wiki 目录冲突 |
| Fork 与同步 | 校验目标空间建仓权限与私有上游读权限、移除 mirror 标志和内部 refs、仅 heads/tags、分支快进同步 | `/fork`、`/sync-fork`；origin 指向 Fork 自身 URL 而不是源仓库裸目录 |
| 分支与标签 | 分支增删查、Rebase、原子 CAS 引用创建/更新、同名分支与 tag 隔离、默认分支不可删除 | `createBranch` 使用 `update-ref <ref> <sha> <zero>`；pre-receive 禁删默认分支与安全分支 |
| 代码与提交 | 递归树、文本/二进制/符号链接标识、Raw、单文件与批量原子提交、提交过滤、完整 patch/numstat、Compare、代码搜索、tar/tar.gz/zip 归档 | `/contents`、`/git/trees`、`/git/blob`、`/compare`、`/archive/*`；归档空前缀不误吞 ref |
| 文件写入安全 | 大小写 `.git` 段拒绝、目录与末段符号链接拒绝、原子临时文件替换、乐观锁 `expectedHead`、同分支锁 + 租约 CAS push | `safeTarget` + `commitFiles`；已检出在 worktree 的分支明确返回 409，不破坏 worktree 工作区 |
| Issues | 标签、负责人、里程碑、评论、锁定/解锁、关闭/重开、反应、事件时间线 | `/issues/*`、`/labels`、`/milestones`；匿名不能改关 Issue，锁定后评论受限，triage 门槛清晰 |
| Pull Request | 开放/草稿/关闭/合并、交叉比较、分支删除/强推同步 `head_sha` 与 `refs/pull`、文件/提交列表、`.diff`/`.patch` | `/pulls/*`；同步使用完整 `refs/heads/` 避免同名 tag 污染 |
| 评审与行级评论 | APPROVE / REQUEST_CHANGES / COMMENT、按当前 head 与非作者统计有效审批、指定评审人、Diff 行号解析与批量行级评论 | `/pulls/:n/reviews`；作者自审批不计入 required approvals，强推后旧审批自动失效 |
| PR 合并与队列 | Merge / Squash / Rebase、线性历史约束、草稿/冲突/审批/必需检查门禁、固定已审 headSha + CAS 防 TOCTOU、更新 Base、合并队列 | `PUT /pulls/:n/merge`、enqueue；内部合并密钥仅在服务端门禁通过后使用 |
| 分支保护 | 通配规则、禁强推、禁删除、必须 PR、审批人数、必需检查上下文、线性历史、管理员绕过开关 | `pre-receive` + `assertBranchMutationAllowed` + `mergeReadiness` 三层；API 直改 ref 与文件提交同样受限 |
| 状态检查 | Commit Status、Check Runs、每 context 取最新状态（合并两数据源按时间与记录顺序） | `/statuses`、`/check-runs`；`required_checks` 指定上下文时逐项检查 |
| CI 工作流 | YAML/JSON 工作流、`push/pull_request/workflow_dispatch`、实时日志、环境白名单、步骤超时进程组清理、持久队列、取消与重启恢复、本地 artifact 下载 | `src/yaml.js`、`src/workflows.js`；服务重启收敛中断任务并继续调度持久 `queued` 任务 |
| LFS | Batch upload/download、SHA-256 与大小校验、临时文件原子落盘、verify 严格检查、Locks 创建/冲突/verify/解锁/分页 | `/info/lfs/*`；所有错误均为 `application/vnd.git-lfs+json` |
| Release 与资产 | 草稿、Pre-release、Tag、说明、二进制上传/下载计数、下载权限校验 | `/releases`；私有仓库资产匿名下载拒绝，强制 octet-stream + attachment |
| Wiki | Unicode slug 规范化与冲突后缀、修订历史、页面删除同步 Git、排序侧栏、独立 `.wiki.git` | `/wiki`；先 Git 成功再写 DB，slug 规范化在 PUT/GET/DELETE 一致 |
| Webhook 与通知 | HMAC-SHA256 固定逻辑 delivery_id、持久 outbox、重试退避、租约恢复、所有者真实重放原始载荷、防跨仓读取/重投、参与者与 Watch 权限过滤 | `src/events.js`；重定向禁跳，拦截链路本地与云 metadata 地址 |
| 运维与合规 | 审计日志、在线一致性备份（写静默窗口 + `VACUUM INTO`）、离线备份、深度健康检查、限流、优雅停机 | `/admin/audit-logs`、`/admin/backup`、`npm run backup`、`/healthz` |

## 2. Vibe Coding 专属能力

| 能力 | 说明 |
|---|---|
| 会话与规范 | 记录 goal、spec、agent、model、基线与真实存在的工作分支（默认自动创建分支） |
| 事件流与回放 | prompt / plan / decision / tool_call / tool_result / commit / checkpoint / rewind / fork 按事务内 seq 顺序存储并稳定回放；事件内容上限 200KB |
| 本地脏快照 | 独立临时 `GIT_INDEX_FILE` 捕获暂存/未暂存/未忽略未跟踪文件，不改真实 index 与 HEAD |
| 跨机脏快照上传 | 本地快照经隐藏且外部只允许新建的 `refs/vibe-upload/...` 上传对象，服务端校验 ref 与 commit 匹配后生成 `refs/vibe/checkpoints/...` 持久锚点并清理暂存 ref；可恢复到新分支 |
| 服务端检查点 | 显式 parent 必须为真实祖先；root 提交以空树为基线做风险扫描；先做 Diff/扫描成功后再落 ref 与 DB，失败不留孤儿 ref/DB 行；同提交同会话去重 |
| 安全回滚 | `expected_sha` 乐观锁、目标分支 `update-ref` 旧值 CAS、自动生成 `vibe/safety/*` 安全分支且外部禁止推送修改/删除；受保护分支不能借回滚绕过规则，可用 `mode:new-branch` 安全检视 |
| 会话 Fork | 继承目标、spec、Agent 与事件上下文，在新分支探索替代方案，父会话可追溯 |
| AI 代码溯源 | `refs/notes/vibe` + `provenance` 表，按 repo 串行写 notes 防并发丢 note；note **只存 prompt_hash 不存 Prompt 明文**；`blame-ai` 排除 `agent=human` |
| 风险扫描 | 区分纯文本与 Diff 新增行扫描，密钥脱敏、严重度分级（0–100 分），Critical/High 标 `blocked`；依赖清单变更单独 info 提示 |
| 上下文包 | 默认读取会话工作分支；过滤 `.env`/私钥/`credentials` 等敏感路径并报告跳过项；使用 XML 风格标签包裹文件并转义闭合标签防 Prompt 结构注入，带 CJK 加权的 token 估算 |
| 多 Agent 工作区 | 每 Agent 独立分支和 worktree（强制 realpath 在受管目录内、拒软链替换与跨仓提交），子进程组隔离，关闭/删除不会留下孤儿进程；worktree 运行中默认拒绝半成品 sync |
| 合并队列 | DB 持久化、`expected_sha` 入队快照、条件认领与重入互斥、PR 执行前 `mergeReadiness` 复查、失败不阻断后续项、`onPrepared` 崩溃恢复对账、重启自动继续消费 |
| MCP 与 CLI | 16 个 MCP 工具；`vg` 支持原生透传、本地/远端检查点、安全回滚、AI notes 提交、PR/Issue/Agent/队列/工作流操作 |

## 3. 与原生 Git 的边界说明

- 本地 `vg git` 与系统 `git` 完全一致；包括交互式 rebase、patch add、GUI、签名、自定义 alias、本地 hooks、filter-branch、复杂子模块等。
- 服务端 `/git/exec` 只运行 64 个白名单非交互命令，不覆盖 `-c` / `--git-dir` / 全局配置，也不允许网络 `clone/fetch/push` 从服务端执行去拉本机其他裸仓（防本地路径窃私库与 SSRF）。
- SSH 传输由系统 `sshd` 承载，平台通过 `bin/vg-ssh.js` 强制命令桥提供仓库级权限、Deploy Key 与 hook 集成。
- 内置 CI Runner 面向可信仓库在宿主 `/bin/sh` 执行 `run` 步骤，虽然有环境变量白名单、工作区路径检查与进程组超时清理，仍不具备容器安全边界；不可信代码必须用外部容器 Runner。

## 4. 安全与一致性备份说明

不要再手工“先 checkpoint 再整拷 WAL 数据目录”——SQLite checkpoint 后仍会有新 WAL 写入，逐文件复制 DB 与裸仓也不在同一时点。

正确做法（均已实现）：

1. **在线备份**：管理员调用 `POST /api/v1/admin/backup`。服务置 `maintenanceMode`，拒绝新的非备份写请求并等待在途写请求结束，然后执行 `VACUUM INTO` 获得事务一致的数据库快照，并在写静默窗口内复制 `repos`、`lfs`、`release-assets`；完成后解除维护模式。备份目录由服务端 `VIBEGIT_BACKUP_DIR`（默认数据目录同级 `vibegit-backups/`）决定，接口忽略客户端任意路径参数。
2. **离线备份**：停止服务后执行 `npm run backup -- /path/to/new-backup-dir`。`src/backup.js` 禁止把目标放进源数据目录内部。
3. **恢复**：服务停止后，用备份目录中的 `vibegit.db` 替换 `data/vibegit.db`（注意备份中记录的仓库路径需保持一致，或用 `VIBEGIT_DATA_DIR` 指向恢复的数据目录），恢复 `repos/`、`lfs/` 与资产目录后再启动。启动恢复会自动收敛中断的 CI run、卡住的 `merging` 队列项、过期 Webhook `sending` 租约和未消费 `push_events`。
