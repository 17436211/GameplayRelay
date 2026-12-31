# GameplayRelay 便携版 · CLI + Skill

本包是 **GameplayRelay 1.0.0 · Windows x64**（内置 Node.js 24 原生 `node:sqlite` 内容寻址单文件存储）。交接、预演、分层恢复及维护策略见 [交接命令](references/handoff.md)。玩法级 CR 状态配置及筛选见 [CR 状态参考](references/cr-status.md)。

这个目录是完整的 **Windows x64** 产品包。已经包含 Node.js、编译后的 CLI、PowerShell/CMD 启动器和配套 Skill；目标电脑不需要安装 Node、npm、Python、TypeScript 或下载依赖。

解压后保留整个 `gameplay-relay` 文件夹。可以放到有空格、中文的路径，启动器不会改变当前工作目录。

## 开始使用

从实际开发中用过的旧版本升级时，先按 [真实项目试用手册](docs/trial-runbook.md) 用隔离副本验收。手册包含升级前后对账和新会话接续步骤。

在解压目录中打开终端：

```powershell
.\relay.cmd --version
.\relay.cmd --help
```

PowerShell 允许运行本地脚本时，也可使用 `.\relay.ps1`。若 PowerShell 的脚本策略不允许执行，使用 `.cmd` 入口或直接调用包内 Node；产品不会更改执行策略。

```powershell
.\runtime\node.exe .\dist\cli.js --version
```

支持 Windows 10/11 x64；Node 24 官方列出的 Windows x64 基线为 Windows 10 / Server 2016。macOS、Linux、Windows ARM64 需要各自对应的运行时包，本包不作这些平台的兼容承诺。[Node 官方平台说明](https://github.com/nodejs/node/blob/v24.x/BUILDING.md#supported-platforms)

## 和 Agent 一起使用

包根的 `SKILL.md` 是配套 Skill，`references/cli.md` 是其完整使用参考。

- **便携使用**：告诉 Agent 本目录中 `SKILL.md` 的实际位置，并指定 Memory 目录及项目 ID。
- **安装为 Skill**：把整个 `gameplay-relay` 文件夹复制到 Agent 支持的 Skill 目录。不要只复制 `SKILL.md` 或 `references/`，因为它们需要旁边的 `runtime/` 和 `dist/`。
- 搬移目录后，Skill 根据自身位置找到启动器；没有硬编码原机器的开发路径。
- Skill 不包含项目记忆，也不能替用户授权写入。正式项目需要自己的需求审核和 Memory 写入授权。

本包不会自动安装 Skill、修改 PATH、设置环境变量或连接任何在线服务。

## 注册项目并读取 Context

以下路径仅作示例，请换成新机器的真实目录。Memory 和代码工作区必须分开，不能互相包含。

```powershell
.\relay.cmd register --store "E:\RelayMemory" --project my-game --workspace "E:\MyGame"
.\relay.cmd list --store "E:\RelayMemory"
.\relay.cmd build --store "E:\RelayMemory" --project my-game --query "E:\TaskInput\query.json"
```

尚未写入资料时返回 `incomplete / missing_memory`。Query 结构可参考 `examples/query-layout.json`，但 `raw_task` 必须使用本轮用户原话，project_hint 必须与项目一致。

build 默认输出 `{context, trace}`，不写 Memory。Agent 只注入 `context`，Trace 用于诊断。`ready` 表示资料足以开始任务，不表示需求已通过验收。未执行、过期或失败的验证不能报告为通过。

v0.2 新增 append（仅提交新事件）、inspect（有界当前记录）、export --out（全量输出到新文件），以及 Query 0.3 的明确选择和候选翻页。v0.2.2 支持旧 Memory 0.1，并增加有授权政策的 ensure-ready/upgrade 与 project-plan/project-apply 重绑定。未知格式拒绝。build 自身仍只读。产品升级应整体替换 CLI、Skill 与 references，保留原 --store 和项目绑定。

候选审核、需求新增与替代、状态更新、定点历史查询的完整契约见 `references/cli.md` 和 `docs/contracts.md`。输入是 UTF-8 JSON 文件，日常使用不需要源码编译。

## 包含什么

```text
gameplay-relay/
  relay.cmd             无需 PowerShell 脚本权限的启动入口
  relay.ps1             PowerShell 启动入口
  SKILL.md              随产品交付的 Skill
  references/           Skill 所需参考
  runtime/node.exe      已固定版本的 Windows x64 Node
  runtime/LICENSE       Node 及随附组件许可
  runtime/provenance.json 运行时版本与来源校验信息
  dist/                 可直接运行的 JS CLI
  examples/             仅合成输入与 Query 样例
  docs/                 数据契约与设计
  src/model.ts          数据类型参考，无需执行或编译
  scripts/verify-package.mjs
  manifest.json         文件大小与 SHA-256 清单
```

实际文件以 `manifest.json` 为准。发布包不含原机器的真实候选资料、UE 文件、测试 Memory、缓存、npm 或开发依赖。

## 校验完整性

ZIP 旁提供 `.sha256` 校验文件。解压后的文件可用包内 Node 检查：

```powershell
.\runtime\node.exe .\scripts\verify-package.mjs
```

这是文件完整性核对，不代替可信下载来源或签名认证。修改产品文件后清单会不匹配，应重新构建发布包。不要把自己的 Memory 放进产品目录；清单检查也可能报告额外文件。

## 搬移产品与搬移已有 Memory 的区别

**产品目录可以直接搬移。** 新机器无需安装开发环境，在新位置按上面的步骤注册项目即可。

已有 Memory 还绑定原工程路径，其 source_ref 也可能引用原机器的文件路径。当前版本不自动改写这些身份或历史来源。迁移已有真实 Memory 使用升级预览和 project-plan/project-apply，先核对新旧工程身份与来源路径；不要手工改绑定文件、伪造来源或把“软件能启动”当作“旧项目记忆已完成迁移”。

## 当前边界

- 只有合成样例，没有预装真实项目知识。示例授权标为 TEST ONLY，不能复制到真实项目。
- 软件需要目标系统允许执行本地程序；不会绕过组织的应用控制或文件权限。
- 自带运行时解决 Node 缺失问题，不能代替目标系统与 CPU 架构要求。
- 长期 Gameplay 使用效果、UE 实际交互及打包验收仍需在项目中验证。


## 试用新版入口前的核对

在试用会话中使用本目录的 CLI 与 Skill，用 relay.cmd --version 核对 1.0.0，再用 compatibility 确认 target_projection 为 memory-1.0.0。旧文件库及 0.6.x、M1 的 SQLite 库先执行 ensure-ready（0.4.1 加 --cr-statuses），或用 upgrade-plan 预览迁移至 memory-1.0.0（sqlite-v2 单文件 memory.db），之后可用 compact-plan / compact 无损回收旧散落目录空间。upgrade-plan.required_entry 显示实际 CLI 路径。升级或开启自动政策要附有来源的 entry_confirmation。批量日期补录与纠错用 time-plan、time-prepare、append。升级后先用 doctor 只读诊断，maintain 查看计划，按授权执行 maintain --run。格式与来源要求见 references/cli.md 和 references/maintenance.md。

本试用包包含稳定需求 key、需求修订与复核、待确认事项和跨模块概览。跨会话继续用 resume；项目知识候选用 discover，当前正文用 records，完整更新用 prepare/append。指定 Claude Code 会话的手动回顾见 references/session-review.md。
