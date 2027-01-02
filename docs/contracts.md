# 数据与 CLI 契约

## 1.0 M3-B 输入与提交结果

### B2 按需草稿与审阅

`draft` 和 `doctor_review` 由 `--version` 的 `capabilities` 标识。下面的接口不改动存储格式，不加入普通四调用路径。`schema draft` 无需项目，实操见[草稿与整理](../skills/gameplay-relay/references/review.md)。

| 输入 | 输出与边界 |
|---|---|
| `draft [--task-id ID] [--requested-action ACTION] [--feature ID [--module ID]] [--out NEW.json]` | 仅对已选任务生成 `draft_version="1"` 的未授权骨架。返回 `status=draft`。无文件时响应含 `draft`，否则只给文件位置和摘要 |
| `draft --input FILE [--out NEW.json]` | 不混用筛选项。核对原项目、修订、任务、动作、作用范围和原令牌。空选择只列 `pending_ids` 与 `manual_only_ids`，`status=needs_review`，不能导出。非空选择要求现行授权、带原话的来源与七类 review |
| `doctor --checks review [--cursor C] [--max-bytes N]` | 单独运行，也可用 `--input` 提供同名下划线参数和 `checks:["review"]`。只读分簇，不返回写入授权，不替代深检 |

草稿最多保留 100 个候选。每项使用唯一 `id`、`change`，可加 `depends_on` 和同修订 `read_refs:[{id,version}]`。`approved_ids` 必须逐项显式选择。按依赖排序，重复、未知、缺项、循环或包含手动动作均不导出，错误指向原候选下标。记录 ID 与已有记录仅大小写不同也视为碰撞，在待审时即列入 `manual_only_ids`。单批最多复查 100 个不同记录。未批准项不参与输出。程序不能自行判定批准原话的语义或确认宿主已阅读原文。

每批最多导出 99 条非任务新增，另留一个任务检查点，展开后最多 100 项。无论显式选择还是自动补齐，检查点固定排在最后，不能作为其他候选的前置依赖。选满 100 条非任务新增时，`INVALID_DATA` 指向 `approved_ids`。按依赖闭合的批次分别确认，每次提交后重新取上下文。

重复记录 ID、过期验证和无效引用按原草稿下标定位，例如 `candidates[2].change.state.verification[0].observed_at`。知识证据、测试结果的独立来源均需提供原话。记录与所属变化同时标注来源时必须一致。

已批准的差异仍经现有验证器核对。`ready_for_preview` 表示可交给 `prepare`，不表示用户授权由 CLI 生成、动作就绪或已提交。导出文件含原授权与 `require_preview:true`，不含事件流或追加回执。原件必须使用 `prepare --preview-resume`，禁止修改预演动作。审核预演后，`append --verify` 只接受准备好的追加请求。

草稿读写限 Memory 外的普通 JSON 文件，每份最多 8 MiB。父目录必须已存在，输出独占新建。`draft --out` 生成骨架或导出差异时，禁止写入当前 Memory 中任何已注册项目的主工作区、辅助证据工作区及其子目录。创建前和写入前沿目录向上核对设备和文件身份，拒绝链接和目录别名。已有的工作区草稿仍可用 `--input` 读取，建议移至外部自管目录保管。

审阅检查按完整归一化标签、范围、记录种类和显式冲突信息先分组再取页。Discovery 摘要不足 500 个 Unicode 码点时直接使用。达到 500 个码点时，`review` 与 `overlap` 均从同一修订回读完整摘要，再做 NFKC 归一化、去首尾空白和转小写。仅展示标签时截取前 120 个码点。

对当前需求同一验收项的最新矛盾结果使用与 overview 一致的有效性规则。`items` 每页最多 5 簇、20 个成员。`counts` 统计各类原始线索，`total` 是簇数。按 `cluster_id`、`member_offset`、`member_count`、`complete` 还原大簇。游标绑定修订、项目、目录绑定及相关观测，变化后从头读取。预算为 512 至 65,536 B，默认 16,384 B。完整读取、人工核实和明确授权分别进行，不自动消除冲突。

### B1 输入与提交

授权原话 `authorization.source_ref.quote` 缺失、null、空串或纯空白时，CLI 指向该字段并给出 `retry_policy=stop`。即使传入 `user_text` 也不能替代缺失的来源原话。`authorization.source_ref.uri`、`authorization.source_ref.anchor` 和显式提供的 `authorization.user_text` 无效时同样定位到具体字段并停止。只有省略 `user_text` 才沿用授权原话。

`handoff context` 的游标绑定 `max_bytes`。预算不足时增大预算，去掉游标，保留其余条件，从第一页重读。`set_status.status_id` 报 `UNKNOWN_CR_STATUS` 时，`allowed` 给出当前 Feature 生效的状态 ID。对照 `status_sets` 确认状态含义后再修正。

解锁故障与提交结果独立。`write` 或 `append` 已取得回执但解锁失败时，CLI 非零退出，返回 `COMMITTED_UNLOCK_FAILED`。`error.details` 保留 `commit_state=committed`、`committed_revision`、`unlock_error={lock,code}` 和 `verification.status`。追加另保留 `request_id` 与 `replayed`，旧回执指向原修订。未要求核验时标记 `not_requested`，`append --verify` 仍定点回读。若同时回读失败，保持 `COMMITTED_VERIFY_FAILED` 并另列解锁错误。遇到 `unlock_error` 一律停止写入，不自行清锁或重试。仅凭锁释放失败不能推断提交成功，前置失败或 `COMMIT_UNKNOWN` 保留原错误。由操作者确认锁归属、进程和原回执后，必要时才用原追加文件核验。

全量 `write` 内容无变化且解锁失败时，返回 `LOCK_RELEASE_FAILED`、`commit_state=not_committed`、`changed=false`、原 `revision` 和 `unlock_error`。没有新增提交或审计，不返回 `committed_revision`，仍须停止并人工检查锁。`append` 原件重放沿用已提交的原回执。

普通 `prepare` 收到换版补丁时，先按 `change-plan` 核对影响，再以同一 `change`、`plan_id`、`base_revision` 和明确授权执行 `change-prepare`，最后用原文件 `append --verify`。继续保留完整旧式底层事件兼容。纠错字段指向简写或原数组下标。限定范围拒绝变更外部引用时，`error.details.field` 仍表示受保护对象，`error.field` 标明输入位置。

## 1.0 M3-A 完整性诊断

`doctor --checks space` 在空闲页达到 16 MiB 且占库文件至少 25% 时报告 `reusable_free_pages`，附带字节数、整百分比及 `compact-plan` 入口。页可供后续写入复用，检查不会执行压缩，也不改变 `auto_vacuum`。仅在确需向系统归还空间时审阅压缩计划和授权。

`doctor --checks integrity` 或 `doctor --input FILE` 中的 `{"checks":["integrity"]}` 对当前 SQLite 修订执行显式深检。`--input` 与 `--checks`、`--cursor`、`--max-bytes` 互斥。快速检查可以用逗号分隔，默认仍只选 baselines、references、overlap、space。深检单独运行，不接受 cursor。输出预算 `max_bytes` 为 512～65,536，默认 16,384，按紧凑 JSON 的 UTF-8 字节计，不含行尾。

同一只读事务中，先验证当前流的摘要、长度、事件数及与当前修订相连的原始增量和 checkpoint，再从头编译一次。事件损坏返回非零及 `error.code=CORRUPT_STORE`。通过事件检查后分别核对 manifest、五类派生索引、模块、记录和有序历史。仅投影失配时退出 1，仍在标准输出返回诊断报告。成功须同时满足退出 0、`status=ok`、`integrity_passed=true`、`complete=true` 和 `truncated=false`。

`events_intact=true` 只描述已验证的事件，不能推导投影正确。`total` 是已发现的问题数，最多返回 20 个 `items`。`omitted_count` 精确记录未显示的已知问题。`unchecked_components` 标记因读取故障未能完整比较的组件，实际损坏数量可能更高。`complete` 在有省略或未完成比较时为 false。摘要也无法装下时返回 `BUDGET_TOO_SMALL` 与截断信息。

健康多版本库在小预算下可省略长说明，但保留 `requires_version_checksums` 警告及核验状态。祖先修订的退役标记与残留投影不一致时，在原始事件核验通过后报告 `revision_metadata / inconsistent_retirement`。普通 SQLite 锁争用返回 `WRITE_LOCKED`，待恢复热日志返回 `WRITE_RECOVERY_REQUIRED`，均不据此判定数据损坏。

写入沿用逐版历史引用时，在原有遍历内核对列表长度。单一摘要也可能是早期 M2 的整数组，不能把它认作仅一版。原始事件和旧投影之间的语义差异须用深检识别。此项不改变持久格式或旧回执的优先级。见[诊断与维护](../skills/gameplay-relay/references/maintenance.md)。

深检逐个核对历史对象的规范 JSON 字节。即使解析结果相同且摘要匹配，额外空格、非规范转义或键序也会产生 `component=history`、`reason=noncanonical_history_leaf`、`events_intact=true` 的失配项。以 `record_id` 和 `leaf_checksum` 定位对象，逐版列表另带从 1 开始的 `version_ordinal`。旧整数组以整个对象核验，不推断单版序号。

单写、混合追加及完整写入在重算某条记录的历史时，逐字节核对复用叶，并核验将被替换的父历史对象。非规范对象使事务以 `CORRUPT_STORE` 回滚，不借普通写入修复。合法旧整数组可在该记录有变化时转换成逐版列表。未涉及的记录直接继承原引用并批量核验物理存在性和摘要，不对其正文重新编码。若外部改动同时更换未涉及的指针与对应摘要，仍需深检判断内容和编码是否一致。发现问题后停止写入并保留原库和备份。

## 1.0 M2 契约

新库为 schema `0.3`、投影 `memory-1.0.0`、格式 `sqlite-v2`。`compatibility` 给出本地 `projection_version` 和 `target_projection`。旧库的只读查询和原请求回执仍可用，旧 SQLite 新写入报 `UPGRADE_REQUIRED`。先按 [升级流程](upgrade-design.md) 核对计划和授权。写入以本次固定修订为准，不重放跨会话差异。

| 项目 | M2 上限 |
|---|---|
| 普通单次请求 | 8 MiB，细分命令可有更低限制 |
| 完整 write | 32 MiB + 64 KiB，含授权和封装 |
| 规范事件流 | 128 MiB，100,000 事件，单次 append 至多 50,000 个 |
| discovery | 200,000 行，各对象至多 8 MiB，行的 JSON 合计至多 256 MiB |
| 单个 ID 的历史 | 按还原后的规范 JSON 数组计算，最多 128 MiB + 64 KiB |
| 连续性记录 | 50,000 条，记录按 ID 独立存储 |
| 生命周期、问题、overview、CR 状态 | 各自 128 MiB，保留关系、问题及复核键数量限制 |

`REQUEST_TOO_LARGE`、`STREAM_TOO_LARGE` 和各投影容量错误均不推进修订。超过完整 write 限额后仍可分批 append 到累计上限。旧投影沿用原编译限制。`handoff context` 遇到超长引用列表时，按 `task.record_refs_offset` 拼接至 `total.record_refs`。`resume` 提示 `recovery.layered` 时按 [交接参考](../skills/gameplay-relay/references/handoff.md) 续读。

新提交在事务中校验 Discovery 复用对象、保留投影的相关引用，以及沿用的当前记录和历史版本。缺失或被改写时返回 `CORRUPT_STORE`，原修订、事件和回执保持不变。只有业务已提交后回读失败才返回 `COMMITTED_VERIFY_FAILED`。历史查询维持原有的有序版本输出。

`doctor` 和 `maintain` 均需要 `--store DIR --project ID`。`doctor` 只读，支持 `--input FILE` 或 `--cursor C --max-bytes N`，按 `baselines`、`references`、`overlap`、`space` 输出复核项和下一页。`maintain` 默认只读，返回 `base_revision`、`plan_id`、`policy_state`、`budget` 和 `space`。`maintain --run` 在已启用策略下执行一个批次，未配置策略时需 `--input FILE` 提供计划标识、基础修订和 `manage_project` 授权。暂停或撤销返回 `MAINTENANCE_DISABLED`，过期计划或修订分别返回 `STALE_PLAN` 或 `STALE_REVISION`，失效缓存返回 `STALE_MAINTENANCE`。执行结果包含 `maintenance`、`space_after` 与 `business_written=false`。见 [诊断与维护](../skills/gameplay-relay/references/maintenance.md)。

## 1.0 M1 增量契约

完整输入输出与错误处理见随 CLI 交付的 `references/handoff.md`。`handoff context` 默认项目内只读。令牌只绑定一致性条件。写入仍要求显式 authorization。准备阶段从固定修订派生 expected_version、问题状态、CR 版本及任务指针校验。`prepared.json` 沿用 request_id、base_revision、authorization、events，新增 handoff 子对象保存 context_token、scope、binding、candidate_revision、preconditions 和 baselines。验证目标直接从事件派生，无需宿主生成清单。旧 append 格式继续可用。

`handoff context` 将 requirement_keys 与任务 CR 引用按键合并，保留 task.record_refs 中可见的紧凑版本引用。超长元素由 segment 和 next_cursor 续读。`resume --layered` 的 shared 仅在单页有效，实时链每页统一取时，历史链固定首批 as_of。问题换版后 `transition_question` 必须显式确认 current_version_id。`append --verify` 同时核对五类派生索引，已提交后读回不一致返回 COMMITTED_VERIFY_FAILED。

限定 `scope` 时，任务的 `record_refs` 与 `requirement_refs` 都按完整数组替换。`prepare` 与写锁内的 `append` 从同一 `base_revision` 取得原任务，按标识和版本比较范围外引用集合。允许原样保留或重排，新增、遗漏、解绑和改版均返回 `INVALID_SCOPE`，不推进修订。需要调整外部关联时先去掉 `scope` 重新获取完整上下文，再按授权准备新请求。已成功请求的原样重试仍优先返回原回执。

临时和持久 CR 都按各自的 Feature、Module 和稳定键核对直接问题与上级问题。临时键只影响本次查询。持久任务的预演和两种恢复共用必读选择。`handoff context` 与 `resume --layered` 在筛选前双向核对 discovery 与 questions 的问题集合、状态、换版标记和归属。任一方向不一致即返回 `CORRUPT_STORE`。受限任务正文和分段仅输出可见引用，隐藏依赖仍阻止就绪。

CodeBaseline 的可选 workspace_alias 由调用方显式指定。新身份由 CLI 生成 workspace_id，按身份与相对路径去重。失去可信来源标为 origin_unknown。任务 capture 持久化 requirements、states、decisions、questions、knowledge、pointers、cr_statuses 七类。`review` 仅适合完成全部核对且可共用原因的情况。不同原因、未完成项和不适用项使用 capture_groups。重复证据完整比对，独立 State ID 不推断为同一观察。

源码仓库的运行时类型定义见 `src/model.ts`；便携包的自包含字段参考见 `references/cli.md`，不要求源码文件存在。所有 JSON 以 UTF-8 编码。未知事实保留为未知，空字符串不能充当来源。

## 来源与命名

SourceRef 包含 `uri`、`anchor`，可附 `quote`。本地资料用完整路径及 `L行号`，会话可用稳定会话标识及消息锚点。CLI 保存来源，不自动证明文件内容真实、当前有效或经用户批准。

Project ID、Feature ID、Module ID、Requirement ID 和事件 ID 是稳定标识。需求被替代后使用新 ID；模块定位由 Feature 与 Module 共同确定。

## Query 0.2 / 0.3

必需字段：

| 字段 | 含义 |
|---|---|
| schema_version | `0.2` 或 `0.3`；旧 0.2 输入继续支持 |
| raw_task | 用户本轮原始任务；保留原话 |
| conversation_scope | `{text, source_ref}[]`，有来源的会话范围 |
| task_type | bug / continue_development / new_requirement / requirement_change / design_adjustment / unknown |
| requested_action | analyze / propose / edit / verify / unknown |
| project_hint | 明确项目 ID 或 null |
| feature_hints / module_hints / anchors | `{value, origin, quote?}[]`；origin 为 raw_task 或 inferred |
| explicit_history_request | null 或 `{quote, ids}`；quote 必须对应用户明确历史请求 |
| active_requirement_ref | 可选 `{id, source_ref}`，不能让失效引用复活 |

可运行样例见 `examples/query-layout.json`、`query-drag.json`、`query-ambiguous.json` 和 `query-short-followup.json`。

## 兼容事件流 0.1 与写入请求

Stream 是 `{schema_version: "0.1", project_id, events}`。每个事件包含 `id`、`at`、`source_ref` 及下列一种负载：

| type | 负载与效果 |
|---|---|
| define_catalog | features；定义 Feature、Module、terms、entities 和来源 |
| record_requirement | requirement；增加当前需求 |
| replace_requirement | replaces + requirement；替代一个当前需求，建立历史引用 |
| record_state | state，可选 replaces；独立记录事实与验收结果 |
| record_decision | decision；保存摘要和独立正文 |
| record_code_pointer | pointer；关联路径、符号和需求 |

WriteRequest 包含 `base_revision: string | null`、`authorization`、`stream`。首次写入使用 null；后续提交使用实际当前修订，并保留既有事件前缀。前缀按 canonical 内容一致性比较，对象字段排序与参数配置空白不影响一致性；数组顺序仍有意义。Authorization 输入为 `{action: "write_memory", project_id, user_text?, source_ref}`，user_text 可省略并由 source_ref.quote 原样补齐；只能记录真实且范围匹配的授权，完整存储格式仍保留两者。

`examples/synthetic-write.json` 含显式 TEST ONLY 授权，专供隔离的 `synthetic-orbit` 存储。它不是任何真实项目的授权范例，不能复制其中 user_text 冒充用户批准。

## Requirement 与 Verification

Requirement 包含作用域、statement、acceptance、authority、source_ref、concept_groups 和 min_groups。authority.kind 为 user_confirmed 或 approved_document，须引用真实的批准来源。

acceptance 条目为：

```json
{
  "id": "day-five-size",
  "precondition": "进入第 3 关",
  "action": "读取采样器规格",
  "expected": "48Hz",
  "method": "automated",
  "source_ref": { "uri": "document:path", "anchor": "acceptance-1" }
}
```

method 可为 automated / manual / inspection。State 的 verification_status 可为 user_tested / code_verified / implemented_unverified / needs_recheck / unknown；它与逐条 verification 的 passed / failed / not_run / blocked 不是同一个字段。代码已核对不代表全部验收已通过。

State 使用 observed_at，必要时使用 valid_until；verification 分别记录 criterion_id、outcome、source_ref、observed_at。证据只适用于其 requirement_id，不能因 criterion_id 名字相同跨版本继承。

## Context 与 Trace

build 返回 `{context, trace}`。Context.status 为 ready / ambiguous / incomplete / conflict；这些都是可解释的业务结果，CLI 不因它们返回进程错误。ready 只表示本轮所需上下文达到构建要求，不等于产品需求整体已验收。

Context 包含 scope、candidates、task_constraints、current_requirements、current_state、decision_refs、code_pointers、gaps。Gap 包含 code、message、blocking 和可选来源。State 与需求冲突时不得静默覆盖。

Trace 包含 rules_version、revision、query_hash、entries、reads 和 budget。SQLite 投影的 reads 仅列真实物理文件（binding.json、CURRENT、memory.db）；可选 logical_reads 记录实际逻辑读取，如 manifest、module:<feature>/<module>、index:<name>、record:<id>，不是文件路径。文件投影保持原 reads 语义。返回 reads 的 SQLite 查询同样采用该约定；resume 的 reads 仍相对 read_root，逻辑读取不受路径转换影响。entries 的 decision 为 included / excluded / candidate；reason 是实际规则依据。budget.limit_bytes 与 used_bytes 是 UTF-8 字节，token_count 当前为 null。

## 候选与审核

候选包包含 schema_version、project_id、features、candidates。每项候选包含 temp_id、classification、作用域、statement、acceptance、concept_groups、min_groups、source_ref、boundaries、uncertainties。

classification 为 requirement / suggestion / background / conflict。分类为 requirement 只表示“待审需求候选”，并不表示已批准。boundaries 保留适用范围，uncertainties 非空时先解决争议，再审核提升。

review 包含 schema_version、candidate_digest、user_text、source_ref、approvals、authorization。candidate_digest 是规范化候选文档的 SHA-256 指纹，从最新 review-import 返回值或审阅文档复制；promote 必须与实际候选文件核对一致。approvals 为 `{temp_id, requirement_id}[]`。review.source_ref.quote 必须逐字等于 review.user_text；authorization.user_text 可省略；若提供，authorization.source_ref.quote 必须逐字等于它。空白审核记录不是授权；不要由 Agent 自动填入赞同文本。review-import 只生成 requirements-review.md 与 cr-candidates.json，审核记录由调用方单独准备。

候选内容改变后，必须重新生成审阅材料与 digest，并重新核对批准范围；禁止只更新旧 review 的 digest 来冒充用户已审阅新内容。

本仓库和便携发布包仅提供合成示例。真实项目候选需由使用方独立整理、审核及授权，不随产品分发。

## CLI 约定

以下示例中的 `<relay>` 必须替换为产品根的绝对路径，`<store>`、`<project>` 等替换为当前环境的路径或 ID。便携版产品根即 SKILL.md、runtime 与 dist 的共同父目录；源码 Skill 从 skills/gameplay-relay 向上两级定位。示例在 PowerShell 中使用 relay.cmd，不依赖 PATH 中的 node/npm。

```powershell
& "<relay>\relay.cmd" register --store "<store>" --project <project> --workspace "<workspace>"
& "<relay>\relay.cmd" list --store "<store>"
& "<relay>\relay.cmd" build --store "<store>" --project <project> --query "<query.json>" --budget-bytes 24000
& "<relay>\relay.cmd" build --store "<store>" --project <project> --query "<query.json>" --context-only
& "<relay>\relay.cmd" write --store "<store>" --project <project> --input "<write-request.json>"
& "<relay>\relay.cmd" get-history --store "<store>" --project <project> --input "<history-request.json>"
& "<relay>\relay.cmd" review-import --input "<candidates.json>" --out "<review-directory>"
& "<relay>\relay.cmd" promote --store "<store>" --project <project> --input "<candidates.json>" --review "<review.json>" --out "<write-request.json>"
```

便携版也可直接调用 `& "<relay>\runtime\node.exe" "<relay>\dist\cli.js" --help`。包完整性检查入口为 `& "<relay>\runtime\node.exe" "<relay>\scripts\verify-package.mjs"`。relay.ps1 提供同一入口；脚本受执行策略限制时使用 relay.cmd 或包内 Node，不更改执行策略。Windows 10/11 x64 是当前支持的便携平台，无需 PowerShell 7；其他系统或架构需要另备对应运行时，尚未实现。

除 review-import 外，命令需通过 --store 或 GAMEPLAY_RELAY_HOME 指定存储。除 --help 的文本说明外，stdout 是 JSON；校验或执行失败返回非零退出码及 `{error: {code, message, details?}}`。error.code 保持实际返回的大小写，调用方不应擅自归一化。业务状态通过 context.status 与 gaps 判断，不能只看退出码。

产品目录可以整体移动；Memory 目录与工程目录仍须显式设置且互不包含。既有 Memory 的 workspace 绑定和 source_ref 保留原值，移动目录或换机不会自动重映射。复用旧库前先核对项目身份和历史来源；本版本支持有授权与预览的升级、重绑定；继续使用原 store 和稳定 ID，不另建库替代既有 Memory。

CLI 输入需为普通 JSON 文件。单次 append/Query/候选/审核/inspect/history 请求文件上限 8 MiB；完整 write 文件上限 32 MiB + 64 KiB（包含授权与 JSON 参数配置）。M2 累计事件流按 canonical JSON 限制 128 MiB、最多 100,000 事件。单个持久化 JSON 的通用上限为 128 MiB + 64 KiB（包含 envelope 与换行），读写使用相同约束。超限不切换 CURRENT；大存量可用小 append 继续追加到累计上限。JSON 空格仍计入请求文件容量，不计入 canonical 事件容量。review-import 不覆盖已有的两个输出文件；promote 的输出文件也必须不存在。promote 可加 --base-revision 校验当前修订，首次空存储对应字符串 null。build 可用 --workspace 定位已注册项目；同时给出 --project 时，workspace 必须处于其绑定目录内。命令不会扫描源码来推断项目事实。

build 不保存文件；若需保留诊断，由调用方将 stdout 保存到独立诊断位置。--context-only 只改变 stdout 内容。

定点历史输入为 `{raw_task, quote, ids, max_bytes?}`。quote 必须是当前 raw_task 的精确子串，明确请求历史并包含每个 ID；每次最多 3 个 ID，max_bytes 为 512～65536，默认 16000。调用方仍须核对请求是否真实来自用户，不能自造一句“查询历史”满足程序校验。


## 时间与来源说明

当前 0.1 时间格式要求 UTC Z，可省略小数秒或使用 1～3 位；例如 2026-10-02T12:00:00Z、2026-10-02T12:00:00.1Z。Node 使用 new Date().toISOString()；PowerShell 使用 [DateTime]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ")。不要通过调整真实观察时间绕过需求版本校验。第二批 Memory 0.2 的独立时间字段见后文。

SourceRef 可用 `{uri:"conversation:codex/session-123",anchor:"message-17",quote:"用户原话"}` 或 `{uri:"conversation:claude/session-456",anchor:"message-8",quote:"用户原话"}`。会话标识/锚点必须来自实际可追溯记录；示例 URI 不表示真实性已校验。project_hint 是字符串或 null，feature_hints/module_hints/anchors 是对象数组。

PowerShell 单元素数组不会必然损坏。构造 events、verification 等字段时显式使用 @(...), 再将整个请求对象通过 ConvertTo-Json -InputObject $request -Depth 60 转换；避免把数组直接送入会展开元素的管道并遗漏层级。以最终 JSON 数组结构为准。

## 增量写入与恢复

优先使用 append，输入只包含本次新增事件：

```json
{
  "request_id": "unique-batch-id",
  "base_revision": "从 inspect 取得的当前 SHA-256",
  "authorization": {
    "action": "write_memory", "project_id": "明确项目 ID",
    "user_text": "真实且范围匹配的授权原话",
    "source_ref": { "uri": "真实会话 URI", "anchor": "消息锚点", "quote": "真实且范围匹配的授权原话" }
  },
  "events": []
}
```

以上为字段示意；实际 events 必须非空，负载与现有 write 相同。初次空库 base_revision=null；已注册项目内可追加 define_catalog、Requirement、State、Decision、CodePointer 事件。examples/append-progress.json 展示合成 State/Decision/CodePointer；使用真实数据时不能复制其 TEST ONLY 授权。0.1 新事件按真实记录时间生成 at；0.2 新事件使用 recorded_at，不能为通过校验改写观察时间或重新排序旧事件。

工具在同一写锁内读取旧流、检查修订、追加、校验并发布，旧流不返回给调用方。旧 write 保留；前缀 canonical 内容不得变化。相同 request_id 与完全相同规范化请求（包括 base_revision 和授权）重试，返回 changed=false、当前 revision 和原 committed_revision；后续另有提交也能识别。相同 ID 的不同请求被拒绝。中断前准备的 audit 不等于已提交，程序核对当前事件前缀后才报告重试成功。

STALE_REVISION 的 details.current_revision 是冲突时观测到的值，不是重试授权。运行 inspect 查询相关当前记录，确认需求是否被替代、状态是否变化，再准备新 request_id 和实际 base_revision。检查期间仍可能出现新提交，工具再次校验。禁止只换修订自动重试。

```powershell
& "<relay>\relay.cmd" inspect --store "<store>" --project <project>
& "<relay>\relay.cmd" inspect --store "<store>" --project <project> --input "<inspect.json>"
& "<relay>\relay.cmd" append --store "<store>" --project <project> --input "<append.json>"
& "<relay>\relay.cmd" export --store "<store>" --project <project> --out "<new-export.json>"
```

inspect 默认只返回项目、修订与兼容性。可提供 `{feature_id,module_id,ids,max_bytes?}`，每次最多三个 ID、一个 Module，预算 512～65536 bytes，默认 16000。只返回当前记录，Decision 没有正文；失效或跨范围 ID 列在 missing，不能据此判断全库不存在；超预算明确拒绝，不返回残缺记录。inspect 不读取 events/history，不写 Memory。

export 仅用于明确请求的全量诊断或备份；--out 必需，输出文件不得已存在。文件包含 `{revision,stream}`，stdout 只有路径、修订和事件数量；它不是 WriteRequest，不能直接作为 write 输入。导出、构造全量请求应在工具或本地程序内进行，不把整个导出文件放入 Agent 上下文。

## Query 0.3 明确选择与翻页

selection 可选，格式：

```json
{
  "project_id": "明确项目 ID",
  "revision": "来自候选页或 inspect 的当前 SHA-256",
  "feature_id": "可选 Feature ID",
  "module_id": "可选 Module ID",
  "requirement_id": "可选当前 CR ID",
  "source_ref": { "uri": "实际会话 URI", "anchor": "本轮选择消息", "quote": "用户选择的真实原话" }
}
```

至少选择 Feature 或 CR；Module 选择需 Feature 或 CR 提供作用域。CR 可独立指定，工具从 active 索引确定 Feature/Module。任意同时指定的作用域必须一致。source_ref.quote 必需，selection 上限 2048 serialized UTF-8 bytes；来源真实性仍由 Skill/调用方核对，不能把推断填为明确选择。

selection 与旧 active_requirement_ref 独立；本轮明确选择优先，旧引用不会复活失效 CR。项目错误、失效 CR、不存在的范围、过期修订会返回缺口；明确的关键词范围矛盾返回 conflict，不强制覆盖。Feature/Module 在有歧义的候选中可缩小范围；CR 在同分候选中按确切 ID 构建，无概念命中也可按 ID 恢复。当实际概念命中其他 CR 而不包括所选 CR 时，返回范围冲突，需核对原话或词表。

Query 0.3 ambiguous Context 带 candidate_page `{type,total,revision,next_cursor}`。每页最多三个候选，名称最多 160 Unicode 字符；排序只用于翻页，不打破同分。继续翻页时保持原 Query 所有字段，只新增/替换 candidate_cursor 为 next_cursor；预算仍作用于最终 Context。游标绑定查询、项目、阶段、作用域、修订，不是授权凭证。修订变化、查询变化、选中后继续带旧游标或游标无效，返回 invalid_cursor；从第一页重新查询。

用户选择后移除 candidate_cursor，保留真实任务和选择来源，加入 selection 再 build。修改 revision 后不能默默沿用旧选择：先核对用户原选择是否仍适用于当前候选。范围冲突时集中澄清。单字/重叠词警告是诊断，实际命中与评分见独立 Trace，不能据此擅自排除候选或默认加载多个 Module 正文。

## 第二批：Memory 0.2、升级与项目操作

Stream 0.2 为 `{schema_version:"0.2", projection_version:"memory-0.2.1", project_id, events}`。旧事件数组作为原样前缀保留，升级可追加系统兼容护栏；不要在普通 write 中改 schema/projection，须用 upgrade。新业务事件公共字段是 `{id,type,recorded_at,source_ref}`，不可同时有 at。0.1 事件的 at 继续按旧规则校验。

新 record_requirement / replace_requirement 的 requirement 必需 `effective_at:string|null`；日期已知时必需 `effective_source_ref:SourceRef`。迁移旧 CR 的 effective_at 在当前视图为 null，不把 at 当作生效日期。State 与每项 Verification 的 observed_at 可为 null；未知日期或未知版本生效时间不能证明通过，返回 gaps。已知观察不得晚于记录时间，已知生效时间时不能早于该版本；数组位置是提交顺序，不重新按业务日期排序。

新增/扩展事件（均使用 recorded_at）：

| type | 负载 |
|---|---|
| record_requirement_time | requirement_id + effective_at；source_ref 说明该日期来源，仅补充当前 CR 未知日期 |
| record_code_pointer | pointer + 可选 replaces；新指针 ID 替代同 Module 的旧指针 |
| retire_code_pointer | pointer_id；保留指针历史，停止默认恢复 |

State.replaces 要求同 Module、同 requirement_id。更新需求仍用新 CR ID；不要把旧测试重新关联新版本来制造通过。promote 在已升级 Memory 内生成 recorded_at 事件，未给定可靠日期的需求 effective_at 为 null。

管理授权沿用 `{action,project_id,user_text?,source_ref}`，user_text 可省略并由 source_ref.quote 原样补齐；显式提供时必须相等，action 按操作分别指定。命令只核验结构，调用方必须保存真实用户授权。以下尖括号是待替换值，不是可直接复制的授权。

```text
compatibility --store <store> --project <id>
upgrade-plan --store <store> --project <id>
upgrade --store <store> --project <id> --input <upgrade.json>
upgrade-policy --store <store> --project <id> --input <policy.json>
ensure-ready --store <store> --project <id>
rollback-upgrade --store <store> --project <id> --input <rollback.json>
project-plan --store <store> --project <id> --input <change.json>
project-apply --store <store> --project <id> --input <apply.json>
list --store <store> --include-unregistered
```

每次任务先 ensure-ready，再 inspect/build；ensure-ready 在已授权 automatic 政策下独立升级，build 本身永远只读。没有自动政策时兼容旧版，并返回 upgrade_required；有新格式需求则准备预览与授权。直接只调用 build 不触发迁移。升级改变 revision 后重新查询候选和核对待写内容，不静默替换已有请求的 base_revision。

| 文件 | 内容（authorization 必须附真实 source_ref） |
|---|---|
| upgrade.json | `{base_revision,plan_id,authorization:{action:"upgrade_memory",project_id,user_text,source_ref}}` |
| policy.json | `{automatic:true,authorization:{action:"configure_upgrade",project_id,user_text,source_ref}}`；false 关闭 |
| rollback.json | `{backup_id,base_revision,authorization:{action:"rollback_upgrade",project_id,user_text,source_ref}}` |
| change.json | 下列任一 change |
| apply.json | `{change,plan_id,authorization:{action:"manage_project",project_id,user_text,source_ref}}` |

upgrade 的 base_revision/plan_id 取 upgrade-plan，project-apply 的 plan_id 取 project-plan。备份标识由成功操作返回。预览失效重新检查，禁止猜 hash 或手改 CURRENT。自动政策只适用于该项目的已知确定性转换，不授权业务事件；已有政策有效时不重复请求许可。

change 支持：

```json
{"operation":"rename","display_name":"新的展示名称"}
```
```json
{"operation":"rebind","workspace":"D:\\MovedUEProject"}
```
```json
{"operation":"unregister"}
```
```json
{"operation":"reregister"}
```
```json
{"operation":"rollback","backup_id":"<binding backup ID>"}
```

重绑定前核对项目身份、目标目录、预览中缺失 CodePointer；程序不改写历史来源，也不宣称来源已验证。Memory 继续用原 store/ID。解除注册保留数据并暂停正常寻址/读写，使用 reregister 恢复；不能拿 register 创建同 ID 覆盖。ID 迁移、删除 Memory、来源批量映射未提供。

自动项目解析选最深已注册祖先；显式 --project 优先，但同时给的 --workspace 必须在其范围内。同一工作区不可有多个活跃 ID。绑定回滚要求绑定仍是该备份的应用结果；后续改动会拦截旧备份。

迁移备份引用保留的完整不可变旧修订，非异地副本。只有迁移后没有新业务写入才可 rollback-upgrade；有新写入返回 ROLLBACK_HAS_NEW_WRITES。回滚会暂停自动升级，显式重新升级或重新开启政策后恢复。升级过程损坏、未知格式、未知编译规则均拒绝覆盖。真正进程终止遗留的锁需确认进程退出后人工恢复，不自动抢锁。

## v0.2.2：入口确认、护栏与日期批量纠错

第一步是更新 Agent/Skill 的常用入口，随后在该安装目录执行 `--version`，必须看到 0.2.2。不要只解压新包后仍调用旧目录。`upgrade-plan.required_entry` 给出本次 CLI 的实际 cli_path 和 cli_version，并明确要求检查其他 Agent 的入口。

手动 upgrade 和开启 upgrade-policy 必须附加：

```json
{
  "entry_confirmation": {
    "cli_version": "0.2.2",
    "cli_path": "D:\\gameplay-relay\\dist\\cli.js",
    "source_ref": {
      "uri": "<实际核对常用入口的配置或会话来源>",
      "anchor": "<实际位置>",
      "quote": "<实际核对记录>"
    }
  }
}
```

使用当前 `upgrade-plan` 返回的实际路径，不能从旧示例抄路径。cli_path/版本须匹配正在执行的产品，来源 quote 必须非空；CLI 不能代替调用方证明外部配置已切换。已有有效政策在同一入口后续自动升级无需重复授权；旧政策未包含确认、或产品路径改变时，先实际核对入口再补政策。关闭 automatic 不要求确认。

build 始终只读；对旧格式、旧投影或缺少护栏返回非阻塞 `upgrade_required` gap，不再默默表现为已升级。`ready` 仍只是当前任务材料可用，不代表产品升级或验收通过。

当前投影为 memory-0.2.1，Memory 格式仍为 0.2；旧 memory-0.2.0 可只读恢复并提示升级。升级保留旧事件前缀，追加无业务时间的 `compatibility_guard` 系统元数据事件，记录最低 CLI 0.2.2，来源为系统兼容操作。它不创建/替换 CR、State 或验证结果，不解释业务时间。原 v0.1 写入器无法校验此事件，也不能丢弃前缀后写回 0.1；旧 v0.2.1 会拒绝新投影。护栏不是单纯新增一个旧程序会忽略的版本文件。

回滚只允许没有后续业务写入，并核对迁移增加的护栏 ID；其余事件必须等于旧前缀。成功回滚可撤回这条系统护栏；它不被算作丢失业务进度。旧修订仍完整保留。

### 批量日期流程

1. 准备 `{changes:[...],max_bytes?}`，每条包含当前 requirement_id、真实 effective_at（或纠错撤回为 null）、source_ref；已知日期的纠错还必须有 reason。
2. `time-plan --store <store> --project <id> --input <changes.json>` 返回有界预览：修订、plan_id、前后日期、当前日期证据事件 ID、作用域、来源定位、可能早于新日期的 State/验证数量。不会返回历史正文或自动改写测试结果。
3. 按有效 write_memory 授权准备 `{changes,request_id,base_revision,plan_id,authorization,max_bytes?}`。运行 `time-prepare --input <prepare.json> --out <append.json>`，仅生成新文件，不写 Memory。
4. 核对后 `append --input <append.json>` 原子提交整个批次。结果未知时重试已生成文件，不重新生成同 request_id 的另一个请求；冲突时重新核查并用新 request_id 准备。

最多 100 个当前 CR／批次；预览默认 20000 bytes，可设 512～65536，超限明确要求减小批次或调整预算，不静默省略待审核项。批次可包含多个显式 ID/Module，这是管理预览，不放宽一次 build 最多展开一个 Module 的边界。来源只返回 URI/锚点，原 quote 完整保留到新事件。不能统一拿导入时间替所有需求生效时间；未知事实不自动补齐。

```json
{
  "changes": [
    {
      "requirement_id": "<仍未知日期的 CR>",
      "effective_at": "2026-09-20T00:00:00Z",
      "source_ref": {"uri":"<真实来源>","anchor":"<实际日期位置>"}
    },
    {
      "requirement_id": "<已填错日期的 CR>",
      "effective_at": "2026-09-21T00:00:00Z",
      "reason": "<根据真实来源说明更正原因>",
      "source_ref": {"uri":"<更正依据>","anchor":"<实际位置>"}
    }
  ]
}
```

time-prepare 对未知日期生成 record_requirement_time；对已有日期生成 correct_requirement_time。后者字段为 `{id,type,recorded_at,source_ref,requirement_id,replaces_time_event_id,expected_effective_at,effective_at,reason}`。须指向当前日期证据和精确旧值，过期证据拒绝。纠错追加原有 CR 的时间证据，不换 CR ID；旧日期、来源和更正原因在历史保留。纠错可撤回为 null，随后再有依据补录。

未修改原 State、observed_at、逐项 outcome 或 user_tested 标签。当前 Builder 会按更正日期重新判断证据适用性；旧 passed 只有满足版本/时间及其他验证约束时才恢复资格，失败不会变成通过。

## v0.3 第一批：需求版本、引用及既有实现

第一批 CLI 0.3.0 使用 Memory 0.3 / `memory-0.3.0`；当前版本见末尾 v0.5.0 章节。0.1、0.2 的旧投影保持只读兼容；使用新能力先走既有升级流程。上述 v0.2.2 入口确认示例的 cli_version 应替换为实际 `upgrade-plan.required_entry`，不可继续填旧版本号。新格式根据明确替代链派生 `requirement_key`（链首版本 ID）和 `version_number`；原始业务事件不变。升级预览提供映射数量、最多三个样例与复核数量；完整映射在工具内部校验，迁移后按 Module 用 inspect/reviews 查看当前身份与影响。没有明确替代链的需求不会按文本相似度合并。

Query 0.4 返回 Context 0.2，可在 selection 中使用 `requirement_key`，与 `requirement_id` 二选一。其他项目、修订、来源和范围校验不变。`requirement_id` 永远是精确版本，不自动跟随替代。旧 Query 0.2/0.3 仍返回 Context 0.1，不增加身份和 lifecycle 字段；有复核事项时以 lifecycle_review gap 提醒使用新查询。

```json
{
  "project_id": "synthetic-orbit",
  "revision": "REPLACE_WITH_CURRENT_REVISION",
  "requirement_key": "layout-v1",
  "source_ref": {"uri":"fixture:lifecycle-example","anchor":"selection","quote":"选择 layout-v1"}
}
```

这是 selection 对象示意，嵌入完整 Query 0.4；revision 必须是真实 SHA-256。示例来源均为合成数据，不表示已验证真实用户授权。

Context 0.2 的可选 `lifecycle` 为 `{items,total,shown,pending,query}`。items 最多三个且继续受 Context 总字节预算约束；prior_work 仅内联最近被替调整配置本的实现摘要。更早记录计入 total/pending，通过 query 给出的范围调用 reviews。摘要使用独立 kind（prior_work / association / relation / text_reference）和 status（needs_review / confirmed_applicable / needs_changes / not_applicable），包含原记录及版本 ID、来源定位、最多 240 Unicode 字符的 excerpt 与 excerpt_truncated，可能含旧验证 outcome 集合，但不含逐项旧验证或历史决策正文。total 是全部相关项数，pending 仅统计 needs_review；needs_changes 仍需处理，不可将 pending=0 理解为全部完成。

既有实现不会混入 current_state；confirmed_applicable 只确认实现适用性，不生成 State 或新测试。旧 failed 仍保留，新版通过必须有针对当前版本、当前验收项和真实时间的新证据。Decision/Pointer 同时关联 A/B，A 替换后 B 也能看到共同记录摘要，整条联合约束默认需要复核；确认某一关联后仅对该目标恢复引用。确认绑定当时所有共同目标版本，任何一端再次变化均失效。已退役记录不复活。

### change-plan → change-prepare → append

`change-plan --store DIR --project ID --input change.json` 只读预览，输入 `{change,cursor?,max_bytes?}`。返回 base_revision、plan_id、operation、change_summary、new_version_id、default_policy、verification_inherited、total、pending、items、removed_items、next_cursor。change_summary 显示目标身份、变更字段和来源定位；removed_items 给出退出当前复核视图的总数及最多三个 ID 样例。total/items 是本次改变的复核摘要，包含跨 Module 关系影响但不展开目标正文。每页最多 20 条，默认 16384 bytes，可指定 512–65536 bytes；不足容纳一条时明确拒绝。cursor 绑定完整变更、项目、修订；不能按第一页条数推断全部影响。预览绑定的具体变更在输入文件中可审阅，摘要不回显全部需求正文。

路由词修正使用：

```json
{
  "change": {
    "operation":"amend_routing",
    "requirement_key":"layout-v1",
    "expected_version_id":"layout-v2",
    "patch":{"concept_groups":[["采样配置尺寸"]],"min_groups":1},
    "reason":"TEST ONLY：去掉过宽单字词",
    "source_ref":{"uri":"fixture:lifecycle-example","anchor":"routing-review"}
  }
}
```

仅允许 concept_groups、min_groups；不会改变业务版本、日期、State 或验收。新增 amend_requirement_routing 事件还校验 expected_routing_digest（工具自动生成）。写入仍改变 Store revision，因此旧 selection、计划和游标必须重新核对。

业务修订用 `operation:"revise_requirement"`，同样给出 key、expected_version_id、reason、source_ref。patch 必须含 statement、完整 acceptance、authority、source_ref、effective_at；可含 concept_groups、min_groups 和 effective_source_ref。不含 id、范围或派生身份字段，版本 ID 由工具分配。有效日期未知填 null，已知日期必须附真实 effective_source_ref。未提供路由字段时保留原值。正文哪怕只改标点也产生新业务版本；reason 写入替代历史。

`change-prepare --input prepare.json --out append.json` 输入为 `{change,request_id,base_revision,plan_id,authorization}`，authorization 沿用 write_memory。它只输出新增事件文件及路径/事件数摘要，不写 Memory，不覆盖现有文件。核对计划和已有授权后用 append 原子提交。结果未知时原文件重试；过期计划或 CAS 冲突必须重新核对，禁止仅刷新 revision。直接 append 仍由编译器派生相同影响，不能绕过复核规则。多个已确认处置事件可组成一个 append 原子批次；change-prepare 每次生成一个操作。

### 结构化关系与复核操作

以下 change 的 operation 与对应事件 type 同名，另有 source_ref；prepare 自动生成 id、recorded_at。也可直接按公共字段构造 append 事件：

| operation | 负载字段 |
|---|---|
| record_requirement_relation | relation：id、project_id、from_version_id、to_requirement_key、to_version_id、kind、source_ref |
| review_requirement_relation | relation_id、expected_from_version_id、expected_to_version_id、from_version_id、to_version_id、reason |
| retire_requirement_relation | relation_id、reason |
| review_prior_work | state_id、target_version_id、outcome、reason |
| review_association | record_id、target_version_id、expected_requirement_ids、outcome、reason |

关系 kind 仅 depends_on / related_to；两端必须是本项目当前需求，允许跨 Module。关系保存已确认的精确版本；源或目标替换后摘要 needs_review。review 同时指定旧已确认两端与新当前两端，不允许变更逻辑身份。显式退役不可恢复。depends_on 环返回 cycle=true，工具不会递归加载其他 Module 或推断执行顺序。

review_prior_work 只允许同 key 旧版本仍有效的 State；review_association 只允许该 Module 中尚未退役的 Decision/Pointer，并要求原 requirement_ids 数组（含顺序）匹配。outcome 为 confirmed_applicable / needs_changes / not_applicable，必须有 reason 和来源。复核不是业务测试。

文本诊断仅识别正文和验收中精确、已知、失效版本 ID；不推断自然语言关系，不改正文，也不声称没有提示就没有依赖。

### reviews 与容量

`reviews --store DIR --project ID --input reviews.json` 输入 `{feature_id,module_id,requirement_key?,kind?,cursor?,max_bytes?}`。返回 revision、作用域、total、pending、items、next_cursor、reads；只读取一个当前 Module，不读 events 或历史正文。kind 支持上述四种摘要；游标绑定项目、修订、范围和过滤器。预算与 change-plan 相同；翻页可以调整预算，不能改变过滤条件。Query 0.4 内联列表被裁剪时仍保留总数及此入口。

M2 衍生身份与生命周期索引共用 128 MiB 预算，项目最多 2000 条关系（包括退役记录）、10000 个 State/关联目标复核键。重复复核同一键不增加键数，但仍计入历史事件。超限保留原 CURRENT，不能另建旁路存储规避限制。relation/review ID 与其他历史记录 ID 不得冲突。

第二批 OpenQuestion 与跨 Module overview 尚未实现；reviews 仅是第一批的单 Module 复核列表。

## v0.3.1 第二批：待确认事项与整体盘点

此节对应 CLI 0.3.1；Memory schema 仍为 0.3，投影升级至 `memory-0.3.1`，最低 CLI 0.3.1。旧 `memory-0.3.0` 可继续 build，但提示 upgrade_required；使用下述入口前，通过现有 upgrade-plan / upgrade 或有效政策下 ensure-ready 升级。保留原 store、项目 ID、事件、CR/State ID、来源及替代链。不从 State 正文自动生成事项，不推断历史未定项已解决。旧 0.3.0 CLI 拒绝新投影，不能继续混用入口。

### 总览与交接

```powershell
& "<relay>\relay.cmd" overview --store "<store>" --project <project>
& "<relay>\relay.cmd" overview --store "<store>" --project <project> --feature <feature>
& "<relay>\relay.cmd" overview --store "<store>" --project <project> --feature <feature> --module <module> --max-bytes 16384
```

也可用 `--input overview.json`，内容为 `{feature_id?,module_id?,as_of?,cursor?,max_bytes?}`；文件和上述查询 flags 不混用。项目层列 Feature，Feature 层列 Module，Module 层列当前 CR 短摘要。只读 manifest 与当前 overview 索引，不展开任何 Module 文件或历史正文。短摘要有 excerpt_truncated，不能当作完整需求。未生成自由文本“交接快照”；不要创建假 Module/CR 承载进度。

返回 `project_id,revision,as_of,counts,counting_note,reads,total,items,next_cursor`。默认 16 KiB、最多 20 行；max_bytes 512～65536，连一行和元数据也放不下时明确 BUDGET_TOO_SMALL。游标绑定项目、修订、范围与 as_of；后续页沿用游标中的判定时间。as_of 是对当前修订证据的时间评估，**不是还原历史修订**。数据变化后重启分页；不要把过期页当作实时进度。

| 计数 | 含义 |
|---|---|
| current_requirements | 当前有效 CR 数 |
| with_current_state / current_state_records | 有当前版本适用事实的 CR 数 / 记录数；不等于已实现数。Module 级无 CR 的 State 不计入这两个数 |
| verified_requirements / unverified_requirements | 所有当前验收项有可靠通过证据且无冲突、未知观察日期的 CR 数 / 其余 CR 数；仍须看问题和复核项 |
| verification_failed / conflicted_requirements | 当前有效证据中有失败 / 冲突的 CR 数；不会算作通过 |
| unverified_criteria | 尚无可靠通过证据的验收项数 |
| pending_reviews / needs_changes / invalid_associations / prior_work | 待复核 / 确认需改 / 需复核的关系及共同关联 / 既有实现摘要数量 |
| open_questions / questions_needing_recheck | 未关闭事项 / 关联需求调整配置后需重新核对的事项数 |
| last_observed_at | 当前适用事实中最后已知观察时间；无可靠日期为 null |

计数维度重叠；项目、玩法范围的事项会出现在子范围，所以子范围事项数不能直接相加。验证统计与 build 共用证据判定，包括有效时间未知、观察日期、valid_until、最新验收结果及冲突。只读取当前 CR 的事实，prior_work 不算当前验收。没有完成百分比，不把 context.ready 等同业务完成。

需求行的 `selection` 含项目、修订、范围和稳定 key，但没有来源。用户或已有真实任务范围明确选择后，补上本轮真实 `source_ref`，嵌入完整 Query 0.5 再 build；不能把机器产生的行伪装为用户已选择。build 仍最多读取一个 Module。

### 待确认事项查询

`questions --store DIR --project ID [--input questions.json]`；无输入默认查询全项目 open 事项。输入：`{feature_id?,module_id?,requirement_key?,status?,cursor?,max_bytes?}`。module_id 必须同时提供 feature_id；key 必须在当前项目与给定范围内。范围查询包含适用的上级事项，key 查询还包括该 CR 的事项。

status 为 `open`（默认）、`resolved`、`dismissed`、`all` 或 `attention`（open 或版本待复核）。返回有界摘要、创建版本/当前版本、status、version_changed、来源定位、结论短摘要、总数和游标。分页/预算同 overview；游标另绑定过滤条件。全文通过用户明确的 get-history 定点请求读取，不在盘点中加载历史。

### 新增、关闭与重开

复用 `change-plan` → `change-prepare --out append.json` → `append --input append.json`，与原生命周期操作相同。系统生成记录时间、事件 ID；调用方只提供本次变更和真实授权。以下是 `change` 对象示例（示例来源不证明任何真实确认或授权）：

```json
{
  "operation": "record_question",
  "source_ref": {"uri": "session:example", "anchor": "message:12"},
  "question": {
    "id": "q-drag-boundary",
    "project_id": "example-project",
    "feature_id": "observatory",
    "module_id": "layout",
    "requirement_key": "layout-v1",
    "requirement_version_id": "layout-v2",
    "text": "拖出界面后是否取消重连，尚待用户确认。",
    "blocks_actions": ["edit"],
    "source_ref": {"uri": "session:example", "anchor": "message:12"}
  }
}
```

所有 question 字段必填；项目级 feature_id/module_id 均 null，Feature 级 module_id 为 null。未关联 CR 时 requirement_key/requirement_version_id 均 null；关联时必须是同一范围下的当前版本和 key。blocks_actions 可空，只接受 edit / verify，不默认阻塞分析。text 最多 4000 字符。

关闭示例：

```json
{
  "operation": "transition_question",
  "question_id": "q-drag-boundary",
  "expected_status": "open",
  "status": "resolved",
  "current_version_id": "layout-v2",
  "reason": "用户在消息 18 确认拖出界面取消重连。",
  "source_ref": {"uri": "session:example", "anchor": "message:18"}
}
```

open 可转 resolved/dismissed；已关闭可转 open（重开）。每次转移都必须有 reason、source_ref 和 expected_status，关联时 current_version_id 必须是当前版本，无关联时为 null。内容修订后仍保留提出时版本及来源，version_changed 表示当前版本不同于最后处理时核对的版本；已关闭的事项不会偷偷重开，但会作为待复核结论显示。复核需要按实际情况重开、再关闭，不能静默更新日期。状态转移不修改 CR、不产生通过结论；如结论改变需求，先准备内容修订，两类事件可以在同一 append 事务中提交，按事件顺序校验。

底层新增事件 `record_question` 含 question；`transition_question` 含 question_id、expected_status、status、current_version_id、reason。均有 `id,type,recorded_at,source_ref`，复用授权、锁、CAS、前缀保护和整批校验。每项目最多 2000 个事项（含已关闭），M2 事项及各范围投影共用 128 MiB 预算。overview 和 CR 状态索引各有 128 MiB 上限。容量错误不发布部分修订。

### Query 与 Context

Query 0.5 返回 Context 0.3，支持全部 0.4 selection 语义，增加 `questions:{items,total,shown,blocking,query}`。内联最多 3 项，预算不足可裁剪，但阻塞计数基于全部相关事项；用返回 query 调用 questions 有界续查。仅 open 事项阻塞其明确 blocks_actions；已关闭且调整配置的事项给出重新核对提示。旧 Query 0.2/0.3/0.4 不增加该字段，但仍有 pending_questions / question_version_changed gap，指定动作的阻塞继续有效，不能通过换旧查询绕过。

## v0.4.2 当前授权与跨会话契约

CLI 0.4.2 沿用 Memory schema `0.3` 和投影 `memory-0.4.1`，最低 CLI 为 `0.4.1`。本节说明该版本的授权与兼容契约；使用 CR 状态需升级到 v0.5.0 的投影。

### 统一授权输入

所有接受 `authorization` 的入口允许省略其中的 `user_text`：write、append、prepare、change-prepare、time-prepare、upgrade、upgrade-policy、rollback-upgrade、project-apply、promote 的 review.authorization，以及 session-review-prepare / session-review-withdraw。action、project_id 和带真实 quote 的 source_ref 仍必须提供。

```json
{
  "action": "write_memory",
  "project_id": "实际项目ID",
  "source_ref": {
    "uri": "实际当前会话来源",
    "anchor": "实际用户授权消息位置",
    "quote": "当前用户的真实授权原话"
  }
}
```

工具只在 user_text 缺省时逐字复制 source_ref.quote，不 trim、不摘要、不改标点或换行。显式提供时必须与 quote 完全一致；null、空字符串、缺少引文、错误项目或 action 均拒绝。规范化后的请求文件、授权审计、政策与升级回执仍包含完整 user_text；存储格式没有删字段。相同 append 请求用短写或完整授权重试，使用相同规范化摘要，不产生第二次提交；结果未知时仍重试原文件，不重新 prepare。

| 使用位置 | action |
|---|---|
| write / append / 各类业务写入准备 / promote | `write_memory` |
| upgrade | `upgrade_memory` |
| upgrade-policy；已授权政策下 ensure-ready 的内部迁移 | `configure_upgrade` |
| rollback-upgrade | `rollback_upgrade` |
| project-apply | `manage_project` |

省略重复字段不构成新增授权；CLI 校验结构，调用方仍须核对当前真实授权及范围。promote 的顶层 `review.user_text` 是候选审阅批准，仍必填且逐字等于 `review.source_ref.quote`，不能与嵌套授权混为一项。历史会话引文也不能授权自己的补录，即使采用短写格式。

### 当前知识、决定与任务入口

以下命令均显式指定 `--store DIR --project ID`；输入放 UTF-8 JSON，通过 `--input FILE` 传入，准备命令另需 `--out NEW_FILE`。

| 命令 | 输入要点 | 输出与边界 |
|---|---|---|
| discover | `{query,kinds?,scopes?,cursor?,max_bytes?}` | 项目内自然语言候选、来源与 detail_query；scopes 仅排序提示，不授权修改 |
| records | `{ids,cursor?,max_bytes?}` | 精确当前正文、版本、生命周期及 missing；不自动读取历史 |
| tasks | `{status?,cursor?,max_bytes?}` | status 为 active/paused/completed/all，缺省列未完成；包含持久当前任务指针 |
| resume | `{task_id?,requested_action?,max_bytes?,as_of?}` | 默认恢复持久当前任务，action 默认 analyze；显式 task_id 只读恢复，不切换任务 |
| prepare | `{request_id,base_revision,authorization,changes,capture_code_baselines?}` | 校验整批，生成可直接 append 的请求；不提交 Memory |
| session-source | `{file,session_id,...}` | 有界读取指定本地 Claude Code JSONL 的用户来源；分页字段见手动回顾参考 |
| session-review | `{file,session_id,selections?}` | 对指定来源比较漏记、重复及冲突，返回 gaps 和候选，不写入 |
| session-review-prepare | `{source,review_id,candidate_id,request_id,authorization}` | 仅准备当前批准、无缺口的 missing 项，再显式 append |
| session-review-withdraw | `{record_id,expected_version,base_revision,reason,request_id,authorization}` | 仅准备撤回未被后续编辑的补录，再显式 append；保留原来源及历史 |

查询默认 discover/records 为 20,000 UTF-8 字节，tasks 为 16,384，每页最多 20 项，按返回游标续查。resume 未填 max_bytes 时从 20,000 开始，必要上下文放不下则同次调用自动扩到最多 65,536；`budget.auto_expanded_from` 标记自动扩展。显式 max_bytes 是 512–65,536 的硬上限；超过上限仍返回 incomplete、omitted 和 recovery，不静默丢必要记录。最多 100 个必要记录，超出须拆任务。

无当前任务时，resume 返回 no_task 或 task_selection_required，可附 `recent_completed`（最多三项最近完成交接及 records 入口）。这不是自动选中、重开或执行许可，execution_authority 和 ready_for_requested_action 仍为 false。根据真实本轮任务读取正文、核对下一步；持久选择须经有授权的 select_task。完整共享字段、六类 capture 与紧凑恢复包的解码见当前知识与任务参考。

### 决定替代与文件基线

put_scoped_decision 的顶层 `supersedes` 可以指向当前 active 的旧 record_decision 或新 scoped_decision，必须使用新记录 ID。一次提交保留原正文、理由、来源和全部旧事件，旧决定变为 superseded 并记录 replaced_by。旧任务仍引用旧版本时提示 record_changed，不能自动刷新引用冒充复核。

默认 code_refs 每项为 `{path,symbol,sha256,observed_at}`，symbol 必须是非空文本；null、空白或漏填均无效。prepare 接受明确文件级输入：

```json
{"path":"src/router.cpp","scope":"file","sha256":null,"observed_at":null}
```

工具去掉 scope，保存 `symbol:"@file"`，明确表示整个文件；也允许显式 @file，但不能同时给 scope=file 和具体函数名。直接 append 使用规范化后的字段，不能携带 scope。未提供 scope 时不自动猜测文件级引用。capture_code_baselines=true 仍要求输入 hash/time 均 null，实际读取已登记工作区中的相对路径并计算 SHA-256；拒绝越界、链接及超限文件。哈希相同只表示文件相同，不是实测通过。

### 校验错误定位

CLI 错误退出 1，输出 `{error:{code,message,details?}}`。code_refs 校验同时在 message 前缀及 details.field 中给出位置，并在可识别时附 details.record_id。例如 prepare 的第二条变更：

```json
{
  "error": {
    "code": "INVALID_DATA",
    "message": "changes[1].decision.code_refs[0].symbol: Expected a nonempty symbol (at most 1000 characters); for a whole file, use scope=\"file\" and omit symbol in prepare.",
    "details": {
      "field": "changes[1].decision.code_refs[0].symbol",
      "record_id": "实际记录ID"
    }
  }
}
```

数组下标从 0 开始。直接 write / append 的同类错误路径为 `events[N].decision.code_refs[0].symbol`，N 是完整事件流中的绝对下标（含已有前缀），不是 append 增量中的局部下标；knowledge/task 使用对应负载名。路径、sha256、observed_at 与 scope 校验也定位到具体字段。授权引文不一致只返回字段、长度及首个 UTF-16 差异位置，不回显授权全文。失败 prepare 不创建请求输出、不提交部分 Memory；CLI 退出 0 的 incomplete 等业务状态仍须读取 gaps，不能当作验收通过。

详细负载见 [当前知识与任务参考](../skills/gameplay-relay/references/continuity.md)，来源与回顾分页见 [手动回顾参考](../skills/gameplay-relay/references/session-review.md)。

## v0.5.0 CR 状态

CR 状态由 `set_cr_status` 事件保存，绑定精确的当前版本 ID。已有 `record_state` 事件继续记录实现事实及逐项验证。CR 状态本身不参与验证统计或 `resume` 的完成判定。CR 调整配置后，新版本等待单独记录。状态变更和显式迁移可在旧版本历史中追溯。

产品默认状态集使用模板版本 1。玩法可以追加状态、改显示名或以 `configure_cr_status_set` 完全替换状态集。完全替换时只有显式映射的当前 CR 保留状态。状态集和已有 CR 映射一起发布。可在注册新项目时通过 `register --input` 初始化玩法目录和状态配置。

`overview` 的状态筛选读取按玩法和状态 ID 建立的当前索引。返回稳定需求 ID、当前版本、状态原因、已记录的缺口与分页游标。原盘点输入维持现有输出。`status_mode: "unfinished"` 按玩法声明的 `unfinished` 属性匹配，并返回状态未设置数量。状态写入和配置的完整字段见随 Skill 提供的 `references/cr-status.md`。

新功能使用 schema `0.3`、投影 `memory-0.5.0` 和最低 CLI `0.5.0`。迁移保留现有事件并重新构建索引。现有命令仍可读写 `memory-0.4.1`。需要 CR 状态时用 `ensure-ready --cr-statuses`，或先 `upgrade-plan` 再授权执行 `upgrade`。已有 CR 没有结构化状态时返回 `cr_status: null`。

## v0.6.0 SQLite 内容寻址存储与无损回收

CLI `0.6.0` 引入投影 `memory-0.6.0`（最低 CLI `0.6.0`），基于 Node.js 24 内置 `node:sqlite` 将每个项目的修订图谱、内容寻址对象池（`blobs`）、审计日志与升级备份存储在 `projects/<id>/memory.db`（`CURRENT` 写入哨兵 `sqlite:memory-0.6.0` 以阻止旧版 CLI 误读写）。

- 每个修订记录 `parent_revision`、增量事件分片与全维度视图 `checksum`（`manifest`、派生索引、`modules`、`records`、`history`），支持回滚后分叉还原与并发只读修订钉住，只读操作不在磁盘创建伴生文件。
- `compact-plan` 与 `compact`（需 `manage_project` 授权）对承诺保留的修订（当前修订、升级备份、全部审计回执关联修订）执行无损回收与 `VACUUM`，并在旧版回滚窗口未关闭前默认保留 `revisions/<before_revision>` 与 `audits/*.json`；`rollback-upgrade` 在删除 `memory.db` 前完整校验并反向补齐 `revisions/`、`audits/` 与 `backups/`，保证旧请求幂等与防复用回执不丢失；写入中断留下的 SQLite 回滚日志或空库孤立 `memory.db` 由后续 `append`/`write`/`ensure-ready` 在写锁内自动恢复校验。
- `prepare` 支持 `record_state.state.summary` 自动归一化为规范字段 `state.fact`，并允许 `record_question.question` 省略 `project_id`。
