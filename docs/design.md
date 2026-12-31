# GameplayRelay v0.2.1 设计

## 1.0 M1 的实现边界

固定视图由 `src/handoff.ts` 定义。SQLite 一次固定清单、状态、问题、检索索引与记录映射，记录按需读取。差异由 `src/prepare-delta.ts` 展开并走旧编译器，预演直接消费这次编译出的内存视图。`src/recovery-plan.ts` 共用任务依赖规则并限制单页读取量。分页游标固定清单、动作、时间、归属、范围、累计摘要和下一位置。令牌与游标均无持久会话，不替代授权，也无法证明宿主理解正文。

SQLite 写事务先匹配幂等回执，再对新提交校验修订、绑定和前置条件。验证从已提交修订读取受影响的记录、历史与投影。回执重试时即使当前修订已前进，仍验证原提交。自动维护在独立事务执行，失败不回滚已提交的业务。`src/maintenance.ts` 维护可重建的引用计数，未索引到高水位前禁删孤立对象。自动维护保留历史事件链及其回执，只退役可重建视图。完整整理会重置维护索引。

M2 再改 discovery 存储与容量限制，M3 再接入宿主无关的 draft。本阶段保留原事件流和整批编译。以下为历次设计。

GameplayRelay 为 Gameplay 开发恢复当前有效事实与最小必要上下文。事实来自有来源、经审核的事件；Agent 负责理解本轮任务与执行工作，CLI 负责可重复的数据校验、编译、路由与构建。

## 产品边界

产品使用 TypeScript 核心与编译后的 JavaScript CLI。Windows 10/11 x64 便携版将 Node.js、CMD / PowerShell 启动器与 Skill 放在同一个 gameplay-relay 目录中；日常运行无需安装 node/npm 或 PowerShell 7，也不依赖 Notion、云模型、向量库、数据库服务或 CodeGraph。源码开发仍可复用已有 Node.js。MCP、网页界面和其他系统/架构运行时不属于本次交付。

产品代码与项目 Memory 分离，存储目录由调用方显式指定。项目注册是寻址信息，不等于授权读取整个工程、扫描个人知识库或导入文档。

## 便携交付与 Skill 定位

便携目录根包含 SKILL.md、references、runtime/node.exe、runtime/LICENSE、dist/cli.js、relay.cmd、relay.ps1、manifest.json 与 scripts/verify-package.mjs。完整目录既可作为 CLI 产品目录，也可复制到支持 SKILL.md、具备本地文件访问与命令执行能力的 Agent 技能目录；不会在本轮自动安装到全局技能位置。发布只携带合成示例，不包含本机真实 UE 候选或 Memory。

Skill 以自身文件的实际目录定位：便携版直接使用同级 dist 与 runtime；源码仓库版在 skills/gameplay-relay 下，相对向上两级定位产品根。运行命令使用产品根的绝对路径，避免依赖用户当前工作目录或 PATH。PowerShell 执行策略限制脚本时，使用 relay.cmd 或直接调用包内 Node；启动器不修改执行策略。

便携性只覆盖产品运行依赖。Memory 中的项目 workspace 绑定、来源 uri 与历史证据可能包含旧机器绝对路径，程序不会因产品搬家而自动重绑定或改写它们。迁移已有 Memory 需要核对项目身份、存储绑定和来源的当前可达性；第二批提供带预览、授权与备份的升级/重绑定入口；详见升级说明。

## 数据分层与事实来源

- **事件流**：规范事实源，保存目录定义、Requirement 新增与替代、State、Decision 和 CodePointer。修改以新事件表达，既有事件不能被静默改写。
- **Current**：由事件流确定性编译出的当前视图。Requirement 替代后，旧版本不再参与当前路由；旧证据不能变成新需求的通过结论。
- **History**：旧需求与决策正文保留为独立的定点读取对象。默认 Context 只带引用或摘要。
- **Task Context**：面向一次任务的最小输出，不是新的长期事实源。
- **Context Trace**：记录选择过程，独立于任务 Context；不是业务 Memory，也不是自动推理出的事实。

Requirement 表达“应满足什么”，State 表达“观察到什么”。Decision 的生命周期与当时记录的状态分开。CodePointer 是定位线索，使用前仍需核对当前代码。

## 路由与读取约束

路由按 Project → Feature → Module → active CR 顺序进行。Manifest 可以提供目录、索引和候选依据；一次 build 最多展开一个 Module，不能为了描述排除原因而读取其他 Module 正文。含历史请求的 Query 也不会使 build 自动读取历史。

Query 保留用户原始任务和有来源的会话范围。Agent 提供的推断提示只能作为提示，不能凭空生成关键词证据。短续问缺少有效范围时应返回缺口或候选，而不是猜测继续上次任意任务。

CR 使用可复现的概念组匹配：每组是可替换的等价词，min_groups 声明所需组数。匹配范围与理由进入 Trace。歧义返回候选；没有证据返回缺口；遇到冲突保留双方来源，不任意挑一条事实。

## Context Trace

Trace 包含数据修订、Query 摘要哈希、规则版本、实际读取列表，以及候选的入选、排除、裁剪原因。只报告实际检查的对象，不假装评估了全库。

预算按最终 Context JSON 的 UTF-8 字节计算，不把独立 Trace 算进任务预算；token_count 在未接入真实 tokenizer 时为 null。字节数不是 token 数。裁剪必须留下缺口，不能静默删掉核心要求后仍表示“信息完整”。

build 输出 {context, trace}，不创建缓存、日志或目录。调用方可以将完整结果另存为诊断文件；Skill 默认只将 context 交给执行任务的 Agent。Trace 可以协助区分数据、路由和构建问题；不能单凭 Trace 判定 Agent 是唯一责任方。

## Verification Contract

每条 CR 有稳定的需求 ID 和逐项验收条件：前置条件、操作、预期结果、验证方式、来源。需求变更使用新的 Requirement ID，禁止沿用旧 ID 偷换验收语义。

State 的 verification 记录 criterion_id、结果、来源与观察时间，并关联具体 requirement_id。未执行、受阻、失败、证据过期都不是通过；仅“代码已修改”也不是通过。当前系统记录证据和缺口，不代替 UE、测试工具或用户执行验收。

本轮任务的停止条件由 requested_action 与用户范围决定。分析 Bug 的交付可以是带证据的定位和验证计划；“修复并验收”的交付需要满足相关验收条件。两种任务都不能将没有执行过的验证写成 passed。

## 写入与审核

CLI 能校验授权记录结构、项目一致性、来源、版本与事件一致性，不能从一段任意文本证明真实用户曾授权。调用方必须把授权追溯到本次或仍有效的用户指令。工程实现授权不等于向任意真实项目 Memory 写入。

候选导入分两步：先产生可审阅候选与说明文档；审核记录由调用方依据真实用户回复单独准备，以 candidate_digest 绑定所审内容，随后生成完整 WriteRequest，再显式提交。候选变更导致指纹不一致时拒绝提升，需要重新审阅。promote 只生成请求文件。suggestion、background、conflict 以及仍有 uncertainties 的条目不能作为批准需求提升。

调用方可以用 append 仅提交新事件；工具在写锁内检查 base_revision、读取旧流并追加，最终仍以完整修订提交：先校验，再编译候选版本，最后切换可见修订。base_revision 提供乐观并发检查。并发写入和提交故障不能让读取者看到一半的新版本；具体磁盘实现以源码与故障测试为准。

每个项目使用独立目录，binding.json 保存项目绑定，CURRENT 指向一个完整修订。revisions 下按内容哈希保存事件流、Manifest、Module 与定点 History；audits 保存授权记录。写入者用独占锁串行提交，生成并刷新完整修订后再通过重命名切换 CURRENT。读取者固定同一个修订，因此不会在一次构建中混合新旧 Module。

存储与注册工程目录不得互相包含，存储路径不接受符号链接或目录联接。遗留写锁不会被自动抢占；只有确认原写入进程已停止后，才由维护者恢复。首次发布不自动清理孤立修订。故障测试覆盖应用级中断与并发，不宣称网络文件系统或硬件断电可靠性已经验证；Windows 不支持的目录刷新操作也不能被描述成完整断电保证。

## 当前验证边界

随仓库提供合成资料，用于验证机制和故障处理。真实项目资料需要独立审核；检索实验不代替项目行为验收。

Attempt / Failure 完整模型、长期命中率与遗漏率、持续数周的旧需求误用率以及约 5K tokens 使用目标留待真实工作验证。已有失败说明先保留为有来源的候选背景，不建立永久“禁止尝试”规则。


## 明确选择与兼容

Query 0.3 的 selection 是本轮用户明确选择，校验修订、项目与 active 索引后按 ID 定点恢复；active_requirement_ref 保持旧续接语义。候选每页最多三个，游标绑定查询、阶段、作用域与修订。关键词冲突明确返回；单字与重叠词提供诊断，不擅自重排同分。完整规则见 contracts.md。

第一批保留 Memory 0.1；第二批增加 Memory 0.2，确定性迁移保留旧事件，时间语义、项目操作与回滚边界见 [升级说明](upgrade-design.md)。
