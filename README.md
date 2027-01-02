# GameplayRelay 1.0（开发分支）

为持续开发中的 Gameplay 任务恢复当前有效事实，生成有界 Task Context，并通过 Context Trace 解释信息选择。部署形式为 CLI + Skill。`ready` 表示资料足以开始当前任务；实际完成条件由 Requirement 的 Verification Contract 定义。

已初始化 SQLite 项目的常规交接使用 `ensure-ready --cr-statuses` → `handoff context` → `prepare --preview-resume --out` → `append --verify`。只读预演省略 `--out`。恢复大任务用 `resume --layered`，未读齐时保持未就绪。详见 [交接与恢复](skills/gameplay-relay/references/handoff.md)。

M2 按记录保存检索索引，未变化的行跨修订复用。用 `doctor` 检查基线漂移、引用、候选重叠和空间，用 `maintain` 查看只读维护计划。只有执行 `maintain --run` 才会按授权处理一批历史投影和孤立对象。详见 [诊断与维护](skills/gameplay-relay/references/maintenance.md)。

需要整理长会话或审阅冲突时，`doctor --checks review` 每页列出至多五组线索，`draft` 可在 Memory 和已注册的主、辅助工作区之外生成未授权草稿。核对原文和证据、取得明确批准后，再按[草稿与整理](skills/gameplay-relay/references/review.md)生成待预演差异。常规交接无需这些步骤。

此分支尚未发布 1.0。首次记录新工作区身份后，原有入口必须升级到支持该格式的 CLI。

每个玩法可使用产品默认 CR 状态、扩充一份自定义状态集，或完全自定义。说「更新 Relay」时，Agent 会检查受影响的 CR，记录有依据的状态变化。查询由 CLI 从当前版本索引返回。命令和写入示例见 [CR 状态参考](skills/gameplay-relay/references/cr-status.md)。

## Windows 便携安装

当前版本提供源码、可运行的 dist 和 Skill。便携包以 [Releases](https://github.com/17436211/GameplayRelay/releases) 中实际可用的版本为准。

Windows x64 包自带 Node.js，无需安装 Node、npm 或 Python。旧 Releases 中的包不包含本轮能力，安装新包后仍须核对实际 Agent 入口和 Memory 投影。

在解压后的 `gameplay-relay` 目录打开终端：

```powershell
.\relay.cmd --version
.\relay.cmd --help
```

CLI 与 Skill 位于同一个目录。可将整个 `gameplay-relay` 放到 Agent 支持的 Skill 目录，保留 `runtime`、`dist` 和 `references`；不要只复制 `SKILL.md`。也可让 Agent 直接读取该目录的 `SKILL.md`。详见 [便携说明](docs/portable-README.md)。

## 项目接入

Memory 和工程工作区必须互不包含。以下路径仅为示例：

```powershell
.\relay.cmd register --store "D:\RelayMemory" --project my-game --workspace "D:\UEProject\MyGame"
.\relay.cmd list --store "D:\RelayMemory"
.\relay.cmd build --store "D:\RelayMemory" --project my-game --query "D:\TaskInput\query.json"
```

初次尚无记忆时返回 `incomplete / missing_memory`。Query 0.2 继续兼容；明确选择和翻页支持 Query 0.3；稳定需求身份和复核摘要支持 Query 0.4 / Context 0.2；待确认事项使用 Query 0.5 / Context 0.3。Query 参考 `examples/query-layout.json`，逐字保留当前用户任务。build 默认输出 `{context, trace}`，只将 context 注入任务；默认上限为 20000 UTF-8 bytes。

命令包括 register、list、build、append、inspect、export、write、get-history、review-import、promote。优先用 append 提交新增事件；append/write 需要真实授权和版本检查。inspect 返回有界当前记录；export 必须输出到新文件，不打印完整历史。review-import 与 promote 不写正式 Memory。Skill/调用方负责核对当前会话的真实授权。详细字段见 [数据契约](docs/contracts.md) 和 [Skill](skills/gameplay-relay/SKILL.md)。

## 已有 Memory 升级

从文件快照库、0.6.x 或 M1 SQLite 库升级前，先将所有入口切换到当前分支构建的 CLI。M1 也使用版本号 1.0.0，请通过 `compatibility` 核对 `target_projection` 为 `memory-1.0.0`，再用 `upgrade-plan` 预览。Memory schema 仍为 0.3，原 CR ID、事件、来源和替代关系保留，已有 CR 的状态保持不变（旧库未设置状态从「未设置」开始）。0.4.1 投影上的原有命令可继续使用。升级后的库需要支持 `sqlite-v2` 的 CLI。已有有效的 `upgrade-policy` 时，`ensure-ready`（在 0.4.1 上加 `--cr-statuses`）可按授权执行迁移。迁移完成后可用 `compact-plan` / `compact` 无损清理历史散落 `revisions/` 目录释放磁盘空间。迁移后若已有新业务写入，直接回滚会被拒绝。

`time-plan / time-prepare` 提供有界批量日期预览与新请求文件；通过 append 原子补录或纠错，不换 CR ID、不改实测结果。

`project-plan / project-apply` 支持展示名修改、工作区重绑定、解除/重新注册及绑定回滚。自动项目定位采用最深已注册祖先。详情与请求格式见 [升级说明](docs/upgrade-design.md)。

## 需求持续修订

稳定 requirement_key 跟踪同一逻辑需求，原 CR id 保留为版本 ID。change-plan → change-prepare --out → append 支持路由词修正、业务修订、结构化引用及实现/关联复核。reviews 返回一个 Module 的有界摘要。旧版的实现、CR 状态和验证证据可按历史追溯，新版状态待重新核对。详见 [契约](docs/contracts.md) 与 [实施方案](docs/requirement-lifecycle-plan.md)。

## 按 CR 状态盘点

```powershell
node dist/cli.js overview --store "<store>" --project my-game --feature alchemy --status-mode unfinished
node dist/cli.js overview --store "<store>" --project my-game --feature alchemy --status-mode definitions
```

`unfinished` 按玩法状态集的配置筛选，结果包含稳定 CR ID、当前版本、状态原因和已记录的缺口。另用 `unset` 查尚无状态记录的 CR。

## 文档与边界

- [升级兼容与项目管理](docs/upgrade-design.md)
- [设计](docs/design.md)
- [数据契约](docs/contracts.md)
- [便携使用说明](docs/portable-README.md)
- [验证记录](docs/implementation-status.md)
- [便携验证报告](docs/portable-validation.md)

本仓库仅包含合成示例，不携带真实 目标工程资料或正式 Memory。已有 Memory 的工程绑定和来源路径迁移需另行核对。当前便携包支持 Windows x64；Attempt / Failure 专用事件、Notion、MCP、GUI 和其他平台运行时尚未提供。



整体进度用 `overview --store DIR --project ID [--feature ID] [--module ID]`，不需要造假需求或读取 Module 文件。待确认事项用 `questions --store DIR --project ID [--input query.json]`，通过 change-plan / change-prepare / append 新增、解决、撤回或重开。查询有预算、总数与分页；当前 State、验证、复核和未定项分别统计，不输出完成百分比。完整例子见 [CLI 契约](docs/contracts.md#v031-第二批待确认事项与整体盘点)。

v0.3.0 Memory 需要显式迁移投影到 memory-0.3.1，保留原数据，旧 CLI 拒绝新投影。未发布新 ZIP；源码分支可审查不代表本机入口已升级。

## v0.4 跨会话连续性

新增项目知识与独立决定、任务交接、项目级候选发现和通用原子写入准备。`resume` 恢复当前任务，`discover` 查候选，`records` 取当前正文，`tasks` 列出任务，`prepare` 自动生成事件元数据后交给 `append`。详见 [接口与例子](skills/gameplay-relay/references/continuity.md)。

跨会话能力可通过隔离虚构数据验证。
