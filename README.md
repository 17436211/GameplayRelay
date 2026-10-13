# GameplayRelay v0.2.2（升级流程修正）

为持续开发中的 Gameplay 任务恢复当前有效事实，生成有界 Task Context，并通过 Context Trace 解释信息选择。部署形式为 CLI + Skill。`ready` 表示资料足以开始当前任务；实际完成条件由 Requirement 的 Verification Contract 定义。

## Windows 便携安装

v0.2.2 源码与 dist 已更新；预览包以对应 PR 提供的下载文件为准，Windows 启动器实测状态见包内报告。旧 v0.1 发布包不包含新命令。

现有 v0.1 可从 [Releases](https://github.com/17436211/GameplayRelay/releases) 下载 `GameplayRelay-0.1.0-win-x64.zip` 并解压。Windows 10/11 x64 包自带 Node.js，无需安装 Node、npm 或 Python。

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

初次尚无记忆时返回 `incomplete / missing_memory`。Query 0.2 继续兼容；明确选择和翻页使用 Query 0.3。Query 参考 `examples/query-layout.json`，逐字保留当前用户任务。build 默认输出 `{context, trace}`，只将 context 注入任务；默认上限为 20000 UTF-8 bytes。

命令包括 register、list、build、append、inspect、export、write、get-history、review-import、promote。优先用 append 提交新增事件；append/write 需要真实授权和版本检查。inspect 返回有界当前记录；export 必须输出到新文件，不打印完整历史。review-import 与 promote 不写正式 Memory。Skill/调用方负责核对当前会话的真实授权。详细字段见 [数据契约](docs/contracts.md) 和 [Skill](skills/gameplay-relay/SKILL.md)。

## 已有 Memory 升级

先切换 Agent/Skill 常用入口并核对版本 0.2.2，再确认升级入口。支持旧 0.1 及旧 0.2 投影继续读取，并在 build 中明确提示待升级；使用新时间模型时迁移为 0.2，旧 CR ID、原事件、来源和替代关系保留。`upgrade-plan` 提供预览；可一次授权 `upgrade-policy`，由 Skill 每次先 `ensure-ready` 自动处理已知升级。build 本身仍只读。迁移后有新业务写入时禁止直接回退丢失进度。

`time-plan / time-prepare` 提供有界批量日期预览与新请求文件；通过 append 原子补录或纠错，不换 CR ID、不改实测结果。

`project-plan / project-apply` 支持展示名修改、工作区重绑定、解除/重新注册及绑定回滚。自动项目定位采用最深已注册祖先。详情与请求格式见 [升级说明](docs/upgrade-design.md)。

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

