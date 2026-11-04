# GameplayRelay v0.4.0：第一批实现与验收完成

2026-11-04。开发分支 `feat/continuity-knowledge`，基于 PR #3 的 v0.3.1。第一批代码、CLI、存储及产品 Skill 已完成；详细结论见 [验收结果](continuity-acceptance-results.md)。没有修改正式 Memory 或用户安装入口。

已经实现：项目知识、独立决定与替代、任务交接及显式选择、项目级候选发现、定点当前正文、固定恢复、原子批次准备、代码变化复核和必要上下文预算保护。旧投影迁移保留原事件；旧入口拒绝向新投影写入。新检索不要求用户给内部 ID，候选不决定执行范围。

Linux 自动化 151 通过、0 失败、1 项 Windows 跳过；30 条自然表达全部 top-5，10 条反例逐条核对。5 类接续场景各跑 2 次，另有 A→B→C 与 GameplayRelay 自身讨论恢复。独立测试发现两轮预算增长问题，保留失败并添加真实输入回归。两类任务包分别在默认预算下恢复全部 23 条和 24 条必要记录，明确记录可选省略与剩余风险。

D01 已通过 [Windows x64 原生验收](https://github.com/17436211/GameplayRelay/actions/runs/41775646435)。全量回归 151 通过、0 失败；实际便携包的 10 项集成检查全部通过。包内 Node、CMD、PowerShell 5.1 均完成升级、写入、检索和恢复。源码及验收记录已推到 [草稿 PR #4](https://github.com/17436211/GameplayRelay/pull/4)，[便携包](https://github.com/17436211/GameplayRelay/actions/runs/41775646435/artifacts/13296976664) 可用于隔离试用。后续会话回顾补漏暂未实施。

以下保留 v0.3.1 当时结果，不将它们混入 v0.4 新能力验收。

# GameplayRelay v0.3.1 第二批验证记录

日期：2026-10-22，Linux / Node.js v24.19.0。基于 PR #3 第一批源码（远端 357d02883c645b93c18f8bff5dc61eb135dffb1a，树 5a6362269cdec4ac47387da528be261c892b0058）。本批补齐正式待确认事项与跨模块概览。没有修改正式 Memory，没有执行 UE 业务验收，没有合并 PR #1 或发布 ZIP。

## 本批交付

- 独立事项支持项目、Feature、Module、稳定需求范围；提出、解决、撤回和重开均追加有来源的事件。需求替换后事项保留，关闭结论也会标记版本变化待复核。关闭不修改 CR 或生成验证通过。
- questions 返回有界摘要和分页；Query 0.5 / Context 0.3 内联最多 3 条相关事项，同时保留完整数量、阻塞数及续查入口。仅 open 且明确阻塞本轮 edit/verify 的事项影响可执行状态；分析仍可进行。旧查询也收到阻塞 gap。
- overview 按项目 → Feature → Module → 当前需求分层查询，默认 16 KiB / 最多 20 行，不读 Module 文件及历史正文。独立列出当前 State、验证失败/未验证、复核和待确认数量，不输出完成百分比。祖先事项作用于子范围，不能把子范围计数相加。
- Builder 与 overview 共用证据和时间判定；游标固定 revision、scope、as_of，写入后失效。as_of 只评估当前修订证据，不重建过去的 Memory。
- CLI 0.3.1 / memory-0.3.1；从原版 0.1、0.2.1、0.2.2、0.3.0 升级，保留原业务事件、ID、来源与日期。新增两份校验索引，沿用写锁、原子发布、备份、旧 CLI 拒绝和新写入后回滚保护。
- CLI、Skill、引用文档、dist 和升级说明已同步。用户一周使用反馈另存 usage-feedback-022.md；Decision 作用域、路由消歧、代码变更提示、通用写入助手、gap 降噪仍为后续范围。

## 自动化验证

`npm run check`：137 项，136 通过、0 失败、1 项 Windows 原生集成跳过。新增 12 项覆盖事项生命周期、原子失败、身份冲突、跨范围/越权拒绝、关闭结论换版复核、内联之外的阻塞、旧查询兼容、祖先事项计数、8 模块及 80 条新增合成 CR、分页预算、证据过期/冲突/失败、原版 0.3.0 升级与回滚、旧 CLI 拒绝、索引损坏/容量拒绝、编译 CLI 的 plan/prepare/append 流程。

`npm run check:skill`、skill-creator `quick_validate.py`、`npm run demo` 和 `git diff --check` 通过。固定旧版本 fixture 保留来源提交和 SHA-256；不把 Windows 跳过计作通过。

## 本批 Skill 独立操作

按 skill-creator 指引，仅给新 Agent 产品 Skill 与隔离 task.json。实际执行 20 次 CLI 操作，全部退出码 0，完成升级、玩法概览、提出事项、解决、重开及验证上下文恢复。最终 verify 为 incomplete，保留待确认阻塞、未知生效时间、旧实现复核和当前验收缺口，没有把 CLI 成功当作业务通过。

主执行方另行核对原 9 条事件 canonical 内容完全未变，仅追加系统兼容护栏及 3 条事项事件；未新增 State/验收结果。原始日志：docs/validation/questions-overview-skill-run.json。此合成演练不代替正式 Memory 副本试用或 Windows / UE 验收。

## 先前 v0.3.0 第一批验证记录

日期：2026-10-20，Linux / Node.js v24.19.0。基线为 PR #1 的 v0.2.2（3ef9a1458e2afc1c352ac176cb062156b17556ac），支线 feat/requirement-lifecycle-and-overview。本批覆盖原问题 3/4/5；待确认事项与跨 Module overview 留在第二批。没有修改正式 Memory，没有执行 UE 业务验收，也没有发布新版 ZIP。

## 已完成

- 保留 CR 版本 ID，以明确替代链派生 requirement_key / version_number。Query 0.4 / Context 0.2 支持稳定 key 选择和有界复核摘要，旧 Query 保持 0.1 输出并给出缺口。
- 路由白名单修正不产生业务版本；正文/验收修订由工具生成新版本，保留稳定 key、旧事实与替代历史。change-plan → change-prepare --out → append 提供影响预览、过期计划保护、授权、CAS 与原请求幂等重试。
- 结构化 CR 关系支持同项目跨 Module 引用、两端版本复核、退役与循环诊断；显式已知旧 ID 文本诊断不改正文。共同 Decision/Pointer 在一端替换后返回各目标的待复核摘要，确认绑定所有共同端点，退役不复活。
- 旧 State 以 prior_work 摘要保留，并支持适用性复核；不进入新版本 current_state，也不继承旧 passed。旧 failed 保留并提示。reviews 按单 Module 分页，保持总数、预算和旧版本待处理项。
- Memory 0.3 / memory-0.3.0 / CLI 0.3.0，旧业务事件前缀不变。旧格式继续读取，升级沿用原政策、预览、备份和受保护回滚。衍生索引额外限制 8 MiB，原 8 MiB 请求 / 32 MiB 累计事件限制不变。
- CLI、Skill、自包含参考、示例、dist 与文档同步。

## 自动化结果

`npm run check`：125 项，124 通过，0 失败，1 项 Windows 原生集成跳过。新增 12 项生命周期测试；原有回归保留，仅将迁移目标断言更新为 0.3，旧版本固定 fixture 未重生成或替换。新增原版 0.2.2 fixture 与 0.2.1/0.2.2 冻结写入器，附来源提交与 SHA-256。

覆盖：稳定身份/不可变前缀、路由白名单/过期摘要、连续替换/旧失败保留、不继承通过、共同记录确认失效/退役、双端关系/跨 Module/环/文本诊断、范围和版本错误、游标与 Context 预算、授权/原子失败/CAS/幂等、CLI 文件输出、固定 0.1/0.2.1/0.2.2 升级与旧 CLI 拒绝、损坏投影、2000 关系上限、衍生索引 8 MiB 边界、已有大于 8 MiB 数据追加与原累计 32 MiB 边界。迁移中断、回滚、时间纠错与项目管理回归仍通过。

`npm run check:skill`、skill-creator 的 `quick_validate.py`、`npm run demo`、`git diff --check` 均通过。Windows 原生启动器/原子替换未在本环境运行；测试不能代替 UE 玩法验收。

## Skill 独立操作

按 skill-creator 流程，在无父对话的新线程，仅提供 Skill 与隔离 task.json。Agent 实际运行 20 条 CLI 命令：核对入口、升级旧库、路由修正、正文修订、定点恢复及 reviews。全部命令退出码为 0；修改前先预览，再生成增量文件并提交，没有更改产品源码。

主执行方另行核对原版 0.2.2 fixture 的全部旧事件完全相同，仅新增 amend_requirement_routing 和 replace_requirement 两条事件。稳定 key 为 layout-v1，新业务版本号为 3，生效时间保留 null，验收项保留，current_state 未继承。五条原实现/共同关联保持待复核，Agent 明确报告没有新检查或测试，未把旧 passed 报告为新版本通过。原始任务、命令与结果保存在 [独立操作记录](validation/lifecycle-skill-run.json)。

## 兼容边界

旧 CR/State、来源、真实日期、验证结果及替代链保留。软件格式迁移不等于业务修订；迁移后可能新增此前不可见的待复核提示。只有明确替代链建立逻辑身份，不做语义合并。源码/dist 更新不代表用户本机入口已切换；升级仍需实际入口确认。新增业务写入后禁止直接回滚丢弃进度。

文本引用诊断只识别已知的精确版本 ID。needs_changes 不等于已完成；pending 计数只表示 needs_review，不能推断整体完成率。来源结构校验不证明来源真实性。第一批不含 OpenQuestion、项目 overview、需求拆合或跨 Module 身份迁移。

---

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
