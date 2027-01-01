# 安装、升级与特殊写入

常规更新遵循 [1.0 交接命令](handoff.md)。本页用于首次接入、迁移、历史操作与指定类型的兼容写入。任何路径都必须核对当次授权。禁止借旧格式跳过令牌、预演或版本检查。

## 安装与绑定

以本 SKILL.md 的实际所在目录定位产品，不使用当前工作目录猜测安装位置。

- **便携版** 同级存在 `dist/cli.js` 与 `runtime/node.exe` 时，该目录就是产品根。使用其绝对路径下的 `relay.cmd`，或用包内 `runtime/node.exe` 调用同目录 `dist/cli.js`。不要求 PATH 中有 node 或 npm。
- **源码仓库版** 本文件位于 `skills/gameplay-relay/` 且同级没有上述文件时，相对本目录向上两级定位产品根，核对 `dist/cli.js` 后使用其启动器。仅此开发场景可复用已有 Node.js 24+。缺少已编译 CLI 时先报告构建缺口。

便携版支持 Windows 10/11 x64，整个 `gameplay-relay/` 目录（包括运行时与 CLI）可复制到支持 SKILL.md、且具备本地文件访问与命令执行能力的 Agent 技能目录。只复制本文件或 references 不构成可运行安装。不要自行进行全局安装。PowerShell 脚本受执行策略限制时，使用 `relay.cmd` 或直接调用包内 Node，不修改执行策略。无需 PowerShell 7。

项目 ID 和 Memory 目录仍由用户或已有有效配置明确指定，路径使用当前环境的实际绝对路径。Skill 不内置业务事实，不自动扫描目标工程或其他知识库，也不自动选择任意目录为 Memory。

移动产品目录不等于迁移 Memory。已有 Memory 保存项目工作区绑定与原始来源路径。重绑定使用 project-plan/project-apply，历史来源不会自动改写。使用复制来的旧 Memory 前先核对项目身份、绑定与来源是否仍有效，不能假定换机后仍能恢复相同工程。新项目可在独立存储中正常注册。

命令与 JSON 输入见 [cli.md](cli.md)。仅在需要输入格式或写入/历史流程时读取该参考。

## 产品升级与日期补录

先核对常用 Agent/Skill 入口确实已切换到新版产品根，在该路径执行 --version 并核对 upgrade-plan.required_entry。真实配置或会话记录进入 entry_confirmation.source_ref，不因为正在读新 Skill 就声称其他入口也已切换。继续使用原 store 和稳定 project_id。按 cli.md 执行 compatibility、upgrade-plan、upgrade 或一次设置 upgrade-policy。upgrade 与开启自动政策须附匹配实际 cli_path/版本的 entry_confirmation。旧政策缺确认或入口路径改变时先实际核对，不编造来源。已有有效授权不重复索要。build 的 upgrade_required gap 提醒尚未完成预备升级，不能当作业务验收失败。迁移授权与 write_memory 独立，真实授权有效时不重复询问。未知格式或规则版本停止并报告，不能让 LLM 猜测迁移。备份保留旧不可变修订，迁移后新增进度会阻止直接回滚。

工程移动先 project-plan 预览缺失指针与绑定，按有效 manage_project 授权执行 project-apply。展示名修改不改 ID。解除注册保留 Memory，reregister 恢复。来源 URI 原样保留，可达性须另核对。不要另建存储或手改 binding.json。

自 0.2 起，新事件用 recorded_at，Requirement 用 effective_at 与 effective_source_ref，State/Verification 用真实 observed_at，未知填 null。旧 at 不证明生效日期，迁移后出现未知日期/复核缺口时不能报告通过。有真实来源时用 record_requirement_time 补充旧 CR 的未知生效时间。批量补录/纠错使用 time-plan 预览真实日期及证据影响，再 time-prepare 输出新的增量请求，经有效写入授权 append。已知日期纠错要有来源和原因，不换 CR ID、不改 observed_at 或 outcome。结果未知时原生成文件重试。详情见参考，不把日期改成当前时间通过校验。

更新需求优先使用 [持续修订](routing.md) 中的 change-plan / revise_requirement，由工具生成内部版本。底层 replace_requirement 仍保留兼容。更新某项进度用新 State ID 与 record_state.replaces，同需求其他独立 State 保留。实测失败可记录 user_tested + failed，验收方式 inspection 不禁止失败。已知问题的处理状态与 verification_status 分开，不能编造不存在的字段。

CodePointer 路径变更时用新 ID 与 record_code_pointer.replaces。独立退役用 retire_code_pointer，不改写历史事件。

## 历史查询与审核

只有用户明确请求具体历史范围时，才用 get-history 定点读取。build 中带历史意图不等于已经读取历史。不要默默加载所有旧需求。当前决定正文用 records，旧版本正文才属于 get-history。

整理材料先输出待审候选。Requirement、建议、背景、冲突分别分类。保留来源、作用域、边界和未知项。文档写着“已完成”不能自动生成 passed，已有旧授权也不能扩大到新项目。

优先使用 append，只构造新增事件、request_id、base_revision 和授权，不读取或向 Agent 回交旧完整事件流。写入结果未知时原请求原样重试。发生 STALE_REVISION，先 inspect 当前修订与相关记录、核对需求替代，再生成新请求 ID。不能只刷新 base_revision 自动重试。export 只在用户明确请求全量备份/诊断时写入独立文件，默认不打开导出正文。完整 write 保持兼容。具体字段见 [CLI](cli.md)。

对真实 Memory，写入前核对用户已明确授权此项目、此类内容与本次变更。已有授权有效时不重复索要。缺少授权时先把候选/完整变更请求准备成可审阅结果再询问。不能把 Skill 调用、编写产品、修复代码或任意“继续”当成 Memory 写入授权。

审核记录绑定 candidate_digest，必须来自用户实际审阅的最新候选内容。候选修改后重新审阅，不能沿用旧批准或只换 digest。promote 只生成 WriteRequest 文件。核对来源与授权后显式 write。使用实际 base_revision，发生冲突先读取并对照当前修订，不强制覆盖。CLI 只能校验授权记录结构，真实授权必须由调用方从会话核对，禁止编造 user_text 或用户来源。

合成 TEST ONLY 授权只用于隔离示例。不得复制到真实项目。真实候选未被审核时，可做明确标注的隔离检索实验，但不得称正式 Memory 已落地或当前 UE 已通过。

## 完整写入与旧格式

将 `set_cr_status` 和本轮其他记忆一起 prepare / append。回执分别说明 CR 状态变化、仍缺的实现和验证结果。首次接入或从旧版文件库、0.6.x 和 M1 的 `memory-0.6.0` 库升级到 `memory-1.0.0` 时，用 `ensure-ready`（配合有效自动策略）或 `upgrade-plan` / `upgrade`。升级完成后若需回收历史散落修订目录的磁盘空间，先用 `compact-plan` 预览无损回收范围与回滚窗口影响，经 `manage_project` 授权后执行 `compact`。状态配置和完整写入格式见 [CR 状态](cr-status.md)。

所有授权入口均可省略 authorization.user_text，由工具按当前 source_ref.quote 逐字补齐（含直接 write/append、升级与项目管理）。action、project_id 和真实来源仍必填。promote 顶层 review.user_text 是独立的候选批准，仍须填写。不得改写授权原话，若显式填写两处仍须一致。字段校验错误先读 details.field / record_id 定位，不反复猜测整批输入。文件级 code_refs 在 prepare 中用 scope=file 且不填 symbol，工具保存为明确的 @file 标记，不冒充函数名。替代旧 record_decision 可用 put_scoped_decision.supersedes 指向旧 ID，一次提交退役旧决定并记录新决定。

仅在初始化或明确需要旧格式时，用通用 `prepare --out` 生成一次完整 append 请求，再按当前入口支持的方式核验并 append 原文件。prepare 自动填写事件 ID 和 recorded_at，可读取指定代码文件生成真实基线，不填造业务生效/观察/验证时间。注意输入字段差异。`prepare` 的 `changes[]` 统一用顶层 `"type"`（不用 `change-plan` 的 `"operation"`）。`record_state` 规范字段为 `state.fact`（`resume` 输出为省字节将相同的 `fact` 折叠到外层 `summary`，`prepare` 现已兼容把 `state.summary` 自动转为 `state.fact`）。新增待确认问题用 `type: "record_question"`（`question.project_id` 可省略自动补齐，但**必须使用全新问题 ID**）。**关闭（`resolved`）、撤回（`dismissed`）或重开（`open`）已有问题必须用 `type: "transition_question"`**（不能对已有 ID 再次调 `record_question`，若问题措辞改变应先 `transition_question` 置为 `dismissed` 再新建 ID）。一批内先保存被引用记录再存 task，第一次选择任务单独附 select_task。完整写法的任务与知识带从 records 得到的 expected_version。令牌差异写入由 CLI 补齐。用户不需要手写事件。写入回执汇报各类新增/更新、未完整项与当前任务。不把“已写入”表述成“所有未来问法都能命中”。仅在明确授权范围内写真实 Memory。

恢复、完整更新、新类型的准确字段与例子见 [continuity.md](continuity.md)。旧命令与迁移仍见 [cli.md](cli.md)。
