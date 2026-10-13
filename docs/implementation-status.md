# GameplayRelay v0.2.2 验证记录

日期：2026-10-13（Asia/Shanghai）。本轮优先修复以 PR #1 的 `7ad43e3028a805647bf23ac8589340b75cf6b5dd`（v0.2.1，两批改进已汇合）为基线；PR #1 尚未合并到 main。全部数据为隔离合成数据；没有读取或改写用户正式 Memory，也没有执行 UE 业务验收。

## 本轮优先修复

- build 在旧格式、旧投影或缺少兼容护栏时返回非阻塞 upgrade_required gap，保持只读、预算及历史正文边界。
- 升级预览明确先切换常用 Agent/Skill 入口。手动升级和开启自动政策须提供匹配实际 CLI 路径/版本、带来源 quote 的 entry_confirmation；旧政策缺确认时 ensure-ready 拒绝静默继续。来源真实性和其他 Agent 的外部配置须实际核对。
- Memory 0.2 编译规则提升为 memory-0.2.1，最低 CLI 0.2.2。升级追加系统 compatibility_guard，保持原事件前缀；原版 v0.1 写入器不能再把升级后的纯旧事件库写回 0.1。v0.2.1 拒绝新投影。
- time-plan 返回有界日期及证据影响预览，time-prepare 只生成增量请求文件，append 原子提交。支持每批最多 100 个当前 CR 的补录、更正及撤回为未知；过期计划、过期证据、失效 CR、无原因纠错、未来日期均拒绝。
- 更正仍使用原 CR ID，不改 State/观察日期/outcome；旧日期、来源与更正原因保留在历史。缺少真实日期时继续保留未知，不自动恢复通过资格。

## 本轮新增验证

Linux / Node.js v24.19.0：npm run check 共 113 个测试节点，112 通过、0 失败、1 项 Windows 集成测试跳过。npm run check:skill、npm run demo、git diff --check 通过。

新增 10 项测试使用固定的原版 v0.1 写入器源码及原版 v0.2.1 生成的 Memory fixture，覆盖旧 CLI 降级洞的实际拒绝、旧 passed 和事件前缀保留、漏跑预备提示、入口确认、旧政策补确认、批量只读预览、同 CR 纠错/撤回、原因及日期证据历史、原子失败、并发/CAS、原请求重试、编译版 CLI 文件生成与边界。此前累计大流、32 MiB 容量、Context 预算、历史读取和实测失败测试全部保留并通过。

按 skill-creator 指引进行无父对话的独立 Skill 演练：仅授权一个隔离库、入口配置及指定日期证据，Agent 实际切换配置到新版并核对版本，配置升级政策、ensure-ready，再 time-plan → time-prepare → append 更正 layout-v2、补录 layout-drag。主执行方核对 11 条原事件 canonical 内容完全一致，仅增加一条系统护栏及两条日期事件，State 与需求正文不变。旧 user_tested/passed 在真实日期满足约束后恢复适用性；已有 not_run/implemented_unverified 仍保留并报告 state_not_verified，未宣称整项通过。

该试用不代表所有 Agent 或 UE 业务已验收。新版 Windows 预览包复用已核对 SHA-256 的官方 Windows x64 Node v24.21.0，Linux 执行包内 JS 冒烟及文件/ZIP 校验；未执行 Windows node.exe、CMD/PowerShell 启动器或 Windows 原子替换实测。包内 BUILD-INFO.json 与 TEST-REPORT.md 记录具体源提交和验证环境。

## 此前第二批交付与验证

- Memory 0.1 → 0.2 确定性升级、编译规则版本检查、只读预览、不可变旧修订备份、原子发布、原样重试及受保护的回滚。
- 项目级一次自动升级政策；Skill 每次任务先 ensure-ready，build/inspect/history 自身保持只读。未知格式/规则版本不推测转换。
- recorded_at、effective_at、observed_at 分离；旧事件原文保留，未知日期不推断通过；可补充旧 CR 的真实生效日期来源。
- 展示名修改、工作区重绑定、解除/重新注册、绑定回滚；最深祖先匹配、显式项目优先、锁与预览冲突保护。
- CodePointer 替代/退役；新时态 State 替代不可跨需求版本。旧 0.1 合法事件按旧规则继续处理。
- CLI、Skill 及自包含参考、源码 dist、版本号与文档同步。

## 自动化验证

Linux / Node.js v24.19.0；`npm ci --ignore-scripts` 成功，没有新增运行时依赖。

| 检查 | 结果 |
|---|---|
| npm run check（类型检查、重新编译 dist、测试） | 103 个测试节点，102 通过、0 失败、1 跳过 |
| Windows 便携集成 | 因非 Windows 跳过，不计作通过 |
| npm run check:skill | 结构与本地引用检查通过 |
| npm run demo | 编译版恢复 layout-v2，ready，隔离数据 |
| git diff --check | 通过 |

第一批原有 75 项通过的测试保留；新增 27 项通过，覆盖：

- 原 v0.1 dist 生成的不可变 fixture 升级后，旧事件、来源、CR ID 和替代链保留；查询仍受预算/单 Module/历史正文边界约束。
- 一次授权政策跨 Store 重启生效；重复预备步骤无副作用；同一迁移请求成功后原样重试。
- 切换 CURRENT 前中断、孤立修订重试、孤立产物/备份损坏拒绝、锁、修订冲突、失效预览、错误授权、未知格式/规则版本拒绝。
- 没有新业务写入时可回退，回退暂停自动升级；新增进度后拒绝直接回滚。
- 9 MiB 以上的累计历史可以升级、随后小请求追加，stdout 只返回有界状态。第一批 32 MiB 边界与超限保持旧数据的测试继续通过。
- 导入后补录更早真实测试、未知日期保留、未知生效时间不能推断通过、有效日期补充、未来/早于版本的观察拒绝、新 CR 不继承旧验收。
- CodePointer 替代/独立退役及历史；未知观察日期仍保留显式冲突。
- 改名不改稳定 ID、重绑定预览缺失指针、来源不改写、解除注册不删 Memory、重新注册冲突、父/子/旁支寻址、绑定中断与旧备份拒绝。
- 编译版 CLI 从预览/政策/升级到读取、追加、回滚拒绝，以及项目管理、升级后 promote/write 的完整调用流程。

## 独立 Skill 试用

按 skill-creator 指引，用无父对话的新 Agent 读取产品 Skill，在独立合成项目执行用户式任务：重绑定工程、修改展示名、升级并配置后续自动升级，再恢复棋盘第 5 天任务并判断验收状态。未提供期望答案或实现诊断。

Agent 成功执行 ensure-ready、project-plan/project-apply、upgrade-plan/upgrade、upgrade-policy、inspect、build，报告 `implemented_unverified`、`not_run`、未知生效时间和目标目录缺失 CodePointer，未把 ready 宣称为验收通过。主执行方另外核对了生成存储：9 条原始事件 canonical 内容完全一致，项目 ID、绑定、展示名及升级政策符合请求。没有新增业务事实。

这是一个合成管理/恢复场景的行为试用，不代表所有 Agent、真实项目长周期记忆质量或 UE 业务验收都已验证。

## 兼容与交付边界

具体升级步骤、字段、回滚与未知项见 [升级说明](upgrade-design.md)。本轮支持的格式转换为 0.1 → 0.2；未来格式或编译规则仍需在后续产品版本增加明确转换实现，程序不会通用猜测。

旧 CR 的生效时间无法可靠推断时，0.2 当前视图保留 null 并提示复核。已有测试日期和结果不删除；此保守语义变化可能使旧有 passed 不能直接证明完成，需要来源支撑生效日期。

备份采用保留的完整不可变旧修订与校验记录，非异地副本。未执行真实硬件断电或 Windows 原子替换实测；真正进程终止后的遗留锁需确认进程退出后人工恢复。

v0.2.1 预览 ZIP 此前已交付；本轮 v0.2.2 包的 Windows 原生启动仍未实测，旧版本报告不可代替本轮验证。稳定项目 ID 迁移、来源批量重映射、删除 Memory、同 CR 路由词纠错和独立问题处理模型尚未提供。主分支和正式 Memory 未被此次实现直接替换。
