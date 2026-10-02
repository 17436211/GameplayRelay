# 数据与 CLI 契约

源码仓库的运行时类型定义见 `src/model.ts`；便携包的自包含字段参考见 `references/cli.md`，不要求源码文件存在。所有 JSON 以 UTF-8 编码。未知事实保留为未知，空字符串不能充当来源。

## 来源与命名

SourceRef 包含 `uri`、`anchor`，可附 `quote`。本地资料用完整路径及 `L行号`，会话可用稳定会话标识及消息锚点。CLI 保存来源，不自动证明文件内容真实、当前有效或经用户批准。

Project ID、Feature ID、Module ID、Requirement ID 和事件 ID 是稳定标识。需求被替代后使用新 ID；模块定位由 Feature 与 Module 共同确定。

## Query 0.2

必需字段：

| 字段 | 含义 |
|---|---|
| schema_version | 固定 `0.2` |
| raw_task | 用户本轮原始任务；保留原话 |
| conversation_scope | `{text, source_ref}[]`，有来源的会话范围 |
| task_type | bug / continue_development / new_requirement / requirement_change / design_adjustment / unknown |
| requested_action | analyze / propose / edit / verify / unknown |
| project_hint | 明确项目 ID 或 null |
| feature_hints / module_hints / anchors | `{value, origin, quote?}[]`；origin 为 raw_task 或 inferred |
| explicit_history_request | null 或 `{quote, ids}`；quote 必须对应用户明确历史请求 |
| active_requirement_ref | 可选 `{id, source_ref}`，不能让失效引用复活 |

可运行样例见 `examples/query-layout.json`、`query-drag.json`、`query-ambiguous.json` 和 `query-short-followup.json`。

## 事件流 0.1 与写入请求

Stream 是 `{schema_version: "0.1", project_id, events}`。每个事件包含 `id`、`at`、`source_ref` 及下列一种负载：

| type | 负载与效果 |
|---|---|
| define_catalog | features；定义 Feature、Module、terms、entities 和来源 |
| record_requirement | requirement；增加当前需求 |
| replace_requirement | replaces + requirement；替代一个当前需求，建立历史引用 |
| record_state | state，可选 replaces；独立记录事实与验收结果 |
| record_decision | decision；保存摘要和独立正文 |
| record_code_pointer | pointer；关联路径、符号和需求 |

WriteRequest 包含 `base_revision: string | null`、`authorization`、`stream`。首次写入使用 null；后续提交使用实际当前修订，并保留既有事件前缀。Authorization 为 `{action: "write_memory", project_id, user_text, source_ref}`，只能记录真实且范围匹配的授权。

`examples/synthetic-write.json` 含显式 TEST ONLY 授权，专供隔离的 `synthetic-news` 存储。它不是任何真实项目的授权范例，不能复制其中 user_text 冒充用户批准。

## Requirement 与 Verification

Requirement 包含作用域、statement、acceptance、authority、source_ref、concept_groups 和 min_groups。authority.kind 为 user_confirmed 或 approved_document，须引用真实的批准来源。

acceptance 条目为：

```json
{
  "id": "day-five-size",
  "precondition": "进入第 5 天",
  "action": "读取棋盘规格",
  "expected": "5×7",
  "method": "automated",
  "source_ref": { "uri": "document:path", "anchor": "acceptance-1" }
}
```

method 可为 automated / manual / inspection。State 的 verification_status 可为 user_tested / code_verified / implemented_unverified / needs_recheck / unknown；它与逐条 verification 的 passed / failed / not_run / blocked 不是同一个字段。代码已核对不代表全部验收已通过。

State 使用 observed_at，必要时使用 valid_until；verification 分别记录 criterion_id、outcome、source_ref、observed_at。证据只适用于其 requirement_id，不能因 criterion_id 名字相同跨版本继承。

## Context 与 Trace

build 返回 `{context, trace}`。Context.status 为 ready / ambiguous / incomplete / conflict；这些都是可解释的业务结果，CLI 不因它们返回进程错误。ready 只表示本轮所需上下文达到构建要求，不等于产品需求整体已验收。

Context 包含 scope、candidates、task_constraints、current_requirements、current_state、decision_refs、code_pointers、gaps。Gap 包含 code、message、blocking 和可选来源。State 与需求冲突时不得静默覆盖。

Trace 包含 rules_version、revision、query_hash、entries、reads 和 budget。entries 的 decision 为 included / excluded / candidate；reason 是实际规则依据。budget.limit_bytes 与 used_bytes 是 UTF-8 字节，token_count 当前为 null。

## 候选与审核

候选包包含 schema_version、project_id、features、candidates。每项候选包含 temp_id、classification、作用域、statement、acceptance、concept_groups、min_groups、source_ref、boundaries、uncertainties。

classification 为 requirement / suggestion / background / conflict。分类为 requirement 只表示“待审需求候选”，并不表示已批准。boundaries 保留适用范围，uncertainties 非空时先解决争议，再审核提升。

review 包含 schema_version、candidate_digest、user_text、source_ref、approvals、authorization。candidate_digest 是规范化候选文档的 SHA-256 指纹，从最新 review-import 返回值或审阅文档复制；promote 必须与实际候选文件核对一致。approvals 为 `{temp_id, requirement_id}[]`。review.source_ref.quote 必须逐字等于 review.user_text；authorization.source_ref.quote 必须逐字等于 authorization.user_text。空白审核记录不是授权；不要由 Agent 自动填入赞同文本。review-import 只生成 requirements-review.md 与 cr-candidates.json，审核记录由调用方单独准备。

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

除 review-import 外，命令需通过 --store 或 GAMEPLAY_RELAY_HOME 指定存储。除 --help 的文本说明外，stdout 是 JSON；校验或执行失败返回非零退出码及 `{error: {code, message}}`。error.code 保持实际返回的大小写，调用方不应擅自归一化。业务状态通过 context.status 与 gaps 判断，不能只看退出码。

产品目录可以整体移动；Memory 目录与工程目录仍须显式设置且互不包含。既有 Memory 的 workspace 绑定和 source_ref 保留原值，移动目录或换机不会自动重映射。复用旧库前先核对项目身份和历史来源；本版本不提供自动重绑定或迁移。新工程可使用独立存储重新注册，不能把这一点当作已有 Memory 已完成迁移。

CLI 输入需为普通 JSON 文件且不超过 8 MiB。review-import 不覆盖已有的两个输出文件；promote 的输出文件也必须不存在。promote 可加 --base-revision 校验当前修订，首次空存储对应字符串 null。build 可用 --workspace 定位已注册项目；同时给出 --project 时，workspace 必须处于其绑定目录内。命令不会扫描源码来推断项目事实。

build 不保存文件；若需保留诊断，由调用方将 stdout 保存到独立诊断位置。--context-only 只改变 stdout 内容。

定点历史输入为 `{raw_task, quote, ids, max_bytes?}`。quote 必须是当前 raw_task 的精确子串，明确请求历史并包含每个 ID；每次最多 3 个 ID，max_bytes 为 512～65536，默认 16000。调用方仍须核对请求是否真实来自用户，不能自造一句“查询历史”满足程序校验。
