# GameplayRelay v0.4.2（授权输入与校验定位修复）

为持续开发中的 Gameplay 任务恢复当前有效事实，生成有界 Task Context，并通过 Context Trace 解释信息选择。部署形式为 CLI + Skill。`ready` 表示资料足以开始当前任务；实际完成条件由 Requirement 的 Verification Contract 定义。

本次修复及验收范围见 [0.4.2 复验记录](docs/input-validation-042.md)，准确输入见 [数据契约](docs/contracts.md#v042-当前授权与跨会话契约)。

## Windows 便携安装

本次 0.4.2 仅修源码与文档，不生成试用 ZIP。已有 Windows x64 便携包仍为 0.4.1，不包含本次修复。[0.4.1 修复说明](docs/field-feedback-041.md)与[升级手册](docs/trial-runbook.md)包含预算、跨格式决定替代、入口核对和迁移边界。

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

先切换 Agent/Skill 常用入口并核对实际 CLI 版本，再确认升级入口。0.4.2 沿用 memory-0.4.1，已升级到该投影的 Memory 不需要再次迁移。支持旧 0.1 及旧 0.2 投影继续读取，并在 build 中明确提示待升级；使用本轮能力时迁移为 0.3，旧 CR ID、原事件、来源和替代关系保留。`upgrade-plan` 提供预览；可一次授权 `upgrade-policy`，由 Skill 每次先 `ensure-ready` 自动处理已知升级。build 本身仍只读。迁移后有新业务写入时禁止直接回退丢失进度。

`time-plan / time-prepare` 提供有界批量日期预览与新请求文件；通过 append 原子补录或纠错，不换 CR ID、不改实测结果。

`project-plan / project-apply` 支持展示名修改、工作区重绑定、解除/重新注册及绑定回滚。自动项目定位采用最深已注册祖先。详情与请求格式见 [升级说明](docs/upgrade-design.md)。

## 需求持续修订

稳定 requirement_key 跟踪同一逻辑需求，原 CR id 保留为版本 ID。change-plan → change-prepare --out → append 支持路由词修正、业务修订、结构化引用及实现/关联复核；reviews 返回一个 Module 的有界摘要。旧实现和失败记录保留，新版不自动继承旧验收。待确认事项与跨 Module overview 留在第二批。详见 [契约](docs/contracts.md) 与 [实施方案](docs/requirement-lifecycle-plan.md)。

## 开发与检查

源码开发需要 Node.js 24+；便携包使用者无需开发环境：

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run check
npm.cmd run check:skill
npm.cmd run demo
```

重新打包需 Windows x64、开发依赖，以及相邻包含完整 LICENSE 的 Node 发行目录：

```powershell
node scripts/package-portable.mjs --node "C:\NodeDistribution\node.exe"
npm.cmd run test:portable
```

源代码仓库保留可运行的 dist；Node 可使用现有安装或便携包的 runtime。运行时无第三方 npm 依赖。

## 文档与边界

- [升级兼容与项目管理](docs/upgrade-design.md)
- [设计](docs/design.md)
- [数据契约](docs/contracts.md)
- [便携使用说明](docs/portable-README.md)
- [验证记录](docs/implementation-status.md)
- [便携验证报告](docs/portable-validation.md)

本仓库仅包含合成示例，不携带真实 UE 工程资料或正式 Memory。已有 Memory 的工程绑定和来源路径迁移需另行核对。当前便携包支持 Windows x64；Attempt / Failure 专用事件、Notion、MCP、GUI 和其他平台运行时尚未提供。



整体进度用 `overview --store DIR --project ID [--feature ID] [--module ID]`，不需要造假需求或读取 Module 文件。待确认事项用 `questions --store DIR --project ID [--input query.json]`，通过 change-plan / change-prepare / append 新增、解决、撤回或重开。查询有预算、总数与分页；当前 State、验证、复核和未定项分别统计，不输出完成百分比。完整例子见 [CLI 契约](docs/contracts.md#v031-第二批待确认事项与整体盘点)。

v0.3.0 Memory 需要显式迁移投影到 memory-0.3.1，保留原数据，旧 CLI 拒绝新投影。未发布新 ZIP；源码分支可审查不代表本机入口已升级。后续使用反馈记录见 [0.2.2 使用反馈](docs/usage-feedback-022.md)。

## v0.4 跨会话连续性

新增项目知识与独立决定、任务交接、项目级候选发现和通用原子写入准备。`resume` 恢复当前任务，`discover` 查候选，`records` 取当前正文，`tasks` 列出任务，`prepare` 自动生成事件元数据后交给 `append`。详见 [接口与例子](skills/gameplay-relay/references/continuity.md)。

v0.4.0 验收结果见 [验收报告](docs/continuity-acceptance-results.md)。Windows x64 便携包可从 [通过验收的 Actions 产物](https://github.com/17436211/GameplayRelay/actions/runs/41775646435/artifacts/13296976664) 下载。
