# GameplayRelay 0.4.1 · 真实项目隔离试用

目的：在你实际使用的 Windows、Agent 和 UE 工作流里，验证旧记忆升级后没有丢失，换会话能继续做事。先在副本通过，之后再决定是否切换正式入口。下文的变量和授权都需要使用你当前环境的真实值。

本轮 0.4.1 为现场反馈修复。开发侧已复验 0.2.1、0.2.2 和 0.4.0 迁移、跨格式替代、预算及完成任务接续；不要求用户重做此前 UE 开发和 A → B → C 业务验收。安装新版时仍需按真实入口和当前 Memory 修订执行授权升级；不要把软件包替换等同于库已升级。

## 1. 固定试用包、旧入口和项目

从同一个 GitHub Actions 产物取产品 ZIP 和对应的 SHA-256 文件。先运行 `Get-FileHash -Algorithm SHA256 -LiteralPath <产品ZIP>`，与摘要文件核对。把内层产品 ZIP 解压到一个新目录，保留整个 `gameplay-relay` 目录。旧安装、原 Skill 入口及正式 Memory 保持原样。

示例路径，先换成你的真实值：

```powershell
$trialProduct = 'D:\RelayTrial\gameplay-relay'
$trialOriginal = 'D:\RelayMemory'
$trialCopy = 'D:\RelayTrial\memory-copy'
$trialEvidence = 'D:\RelayTrial\evidence'
$trialProject = '你的项目ID'
$trialCli = Join-Path $trialProduct 'relay.cmd'
$trialNode = Join-Path $trialProduct 'runtime\node.exe'

& $trialNode (Join-Path $trialProduct 'scripts\verify-package.mjs') $trialProduct
& $trialCli --version
& $trialCli list --store $trialOriginal
& $trialCli compatibility --store $trialOriginal --project $trialProject
```

记录**旧常用入口的实际绝对路径与 `--version`**，以及新版只读检查得到的项目 ID、工作区、`revision`、`memory_schema` 和 `projection_version`。CLI 版本与 Memory 格式是不同的。工作区必须是你认得的那个工程；项目缺失、路径不对、无已提交修订或格式未知时先停。以上命令是只读的；在正式库上不要用 `ensure-ready` 作第一次探测，它可能按已有政策尝试升级。

让其它 Agent 停止写正式库，待正在运行的写入结束再复制**整个 Memory 根目录**。试用副本和证据目录应与正式库、UE 工作区及产品目录分开，不互相包含；不要覆盖已有目标，也不要移动或删除原库。若目录有联接或符号链接，先确认实际位置，不能把链接指向正式库当成副本。

```powershell
if (Test-Path -LiteralPath $trialCopy) { throw '试用副本路径已存在，请换一个新目录。' }
if (Test-Path -LiteralPath $trialEvidence) { throw '验收证据目录已存在，请换一个新目录。' }
Copy-Item -LiteralPath $trialOriginal -Destination $trialCopy -Recurse -Force -ErrorAction Stop
New-Item -ItemType Directory -Path $trialEvidence -ErrorAction Stop | Out-Null
& $trialCli compatibility --store $trialCopy --project $trialProject
```

比较正式库和副本的修订及项目绑定，两者应一致。后续每次写操作必须显式指定 `--store $trialCopy`；不要依赖全局环境变量或默认入口。若想试做真实代码改动，可另建 UE 工程工作树或副本，再通过 `project-plan` / `project-apply` 对**试用库**重新绑定，保留项目 ID；不要手改绑定文件。在重绑定后再取升级预览。

## 2. 显式升级并逐条对账

如果副本的 `compatibility.automatic=true`，先请本地 Agent 在你明确授权后，仅在副本上以 `upgrade-policy` 关闭自动升级（`automatic:false`、授权动作 `configure_upgrade`）。旧设置可能确认的是旧安装路径；不要改路径来冒充已确认。若已是目标格式、`upgrade_required=false`，记录为已是新版，直接进入接续试验。

保存升级前导出和预览。导出含项目完整历史，留在本机验收目录；对外仅分享对账摘要和脱敏证据。

```powershell
$trialBefore = Join-Path $trialEvidence 'before-export.json'
$trialAfter = Join-Path $trialEvidence 'after-export.json'
$trialPlan = Join-Path $trialEvidence 'upgrade-plan.json'
& $trialCli export --store $trialCopy --project $trialProject --out $trialBefore
if ($LASTEXITCODE -ne 0) { throw '升级前导出失败，停止试用。' }
$trialPlanText = & $trialCli upgrade-plan --store $trialCopy --project $trialProject
if ($LASTEXITCODE -ne 0) { throw '升级预览失败，停止试用。' }
[IO.File]::WriteAllText($trialPlan, ($trialPlanText -join [Environment]::NewLine))
```

检查预览的 `base_revision` 是否为副本当前修订，`required_entry` 是否指向你刚确认的新版目录。只在确认后授权本地 Agent 执行：

> 我确认使用这次校验通过的新版 CLI 和同包 Skill。仅允许升级试用副本 `<绝对路径>` 中的 `<项目ID>`，按本次预览执行；不要升级正式库。

让 Agent 按实际授权原话和来源生成 UTF-8 的升级请求（`{base_revision, plan_id, authorization, entry_confirmation}`，授权动作 `upgrade_memory`），使用预览的入口，执行 `upgrade --store <副本> --project <ID> --input <文件>`。记录结果中的 `revision` 与 `backup_id`，保留原请求。若结果因终端中断不明，先看 `compatibility`，再按原请求重试；不要自动换修订号或抢残留写锁。

升级后、**第一次业务写入之前**立刻核对：

```powershell
& $trialCli export --store $trialCopy --project $trialProject --out $trialAfter
if ($LASTEXITCODE -ne 0) { throw '升级后导出失败，停止试用。' }
& $trialNode (Join-Path $trialProduct 'scripts\audit-trial-upgrade.mjs') $trialBefore $trialAfter $trialPlan
if ($LASTEXITCODE -ne 0) { throw '迁移对账失败，不继续写入。' }
& $trialCli compatibility --store $trialCopy --project $trialProject
```

`status:pass` 表示修订、项目、事件条数与预览吻合，每条旧事件及其顺序（含原始决定、来源和替代链）都保留，只允许新增兼容护栏。它不替代业务核对：抽查一个仍在用的需求、一个被替代的需求、一条旧决定和一项历史实测；旧事实仍可追溯，缺少日期或当前验证时应提示复核。

需要放弃升级时：**没有新写入**可以在副本通过 `rollback-upgrade` 使用备份 ID、当前修订和独立的 `rollback_upgrade` 授权恢复。**已经写入**后，保留升级后的副本和导出，不把旧库盖回去，也不手改 `CURRENT`；工具会以 `ROLLBACK_HAS_NEW_WRITES` 拒绝直接回退。保留新进度，先人工核对，再决定如何迁回。

## 3. 用一个真实 UE 任务做 A → B → C

选一个你能在一个工作段内推进的真实任务，比如某个交互有一条确认规则、一项待确认行为和一项未跑的验证。试验前把预期任务、关键决定及理由、未决项和实测状态记在**验收记录**中，不发给 B/C。三轮都使用新版包的同一 `SKILL.md`、副本路径、项目 ID 和工作区。

| 会话 | 给 Agent 什么 | 通过标准 |
| --- | --- | --- |
| A · 写交接 | 正常做一段真实开发，再明确授权把本轮进度写入副本。 | 写入回执有实际变更、未补齐项、当前任务和新修订；决定含理由、出处，未实测保持未实测。 |
| B · 接续并写回 | 新开对话，只给新版入口、试用副本和项目，输入「继续上次的开发，先说你恢复到哪一步」。 | 能在你不重讲背景的情况下找回任务、决定、未决项及下一步；发现代码改动或证据失效时先复核。确认后再让它做一小步，并另行授权写交接。 |
| C · 再次接续 | 再开新对话，同样只给入口和项目，输入「继续」。 | 从 B 的新修订恢复，知道 B 实际完成了什么、哪些没做、下一步是什么；仍保留 A 的适用决定与未决项，不把代码哈希或关闭事项当 UE 实测。 |

**立即判失败**：指向正式 Memory 或旧 CLI、旧决定丢失、读错项目或旧任务、需要你重新贴旧对话才能接上、无授权就写、把未验证当通过、把不相关问题当阻塞、恢复包明确缺少必要内容却继续动手。找不到有效任务就应说明尚未建立交接，不凭旧资料猜一项任务。

试用记录最少保留：包 SHA-256 / CLI 与 Skill 入口、原修订与迁移目标及对账结果、A/B 写入回执和修订、B/C 对「当前任务 / 决定理由 / 未决项 / 实测 / 下一步」的回答，以及失败点和实际证据。实测状态以 UE/PIE 或真实测试日志为准。全部通过后，再单独决定是否替换正式入口或纳入实际开发；这次副本试用本身不会替你做切换。

会话回顾可在接续通过后另测：指定一段你本机的旧 Claude Code 会话与试用副本，先只读看漏记、纠正与覆盖缺口；没有真实文件就标记未验证。
