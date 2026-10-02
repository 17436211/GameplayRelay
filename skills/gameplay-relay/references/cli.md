# GameplayRelay CLI 参考

从本 SKILL.md 的实际路径自定位：便携版同级有 dist/cli.js 与 runtime/node.exe，该目录即产品根；仓库版位于 skills/gameplay-relay 时向上两级定位产品根。不要用调用时的工作目录推断位置。以下 `<relay>` 必须替换为该产品根的绝对路径，其他占位符替换为当前环境的实际路径或 ID。

以下是 PowerShell 中的调用形式；relay.cmd 使用包内运行时，不要求 node/npm 已安装。

```powershell
& "<relay>\relay.cmd" list --store "<store>"
& "<relay>\relay.cmd" register --store "<store>" --project <project> --workspace "<workspace>"
& "<relay>\relay.cmd" build --store "<store>" --project <project> --query "<query.json>" --budget-bytes 24000
& "<relay>\relay.cmd" build --store "<store>" --project <project> --query "<query.json>" --context-only
& "<relay>\relay.cmd" get-history --store "<store>" --project <project> --input "<history.json>"
& "<relay>\relay.cmd" review-import --input "<candidates.json>" --out "<review-directory>"
& "<relay>\relay.cmd" promote --store "<store>" --project <project> --input "<candidates.json>" --review "<review.json>" --out "<write.json>"
& "<relay>\relay.cmd" write --store "<store>" --project <project> --input "<write.json>"
```

也可用包内运行时的绝对路径调用，例如 `& "<relay>\runtime\node.exe" "<relay>\dist\cli.js" --help`。relay.ps1 提供相同产品入口；若受执行策略限制，使用 relay.cmd 或包内 Node，不修改策略。便携版支持 Windows 10/11 x64，无需 PowerShell 7；relay.cmd 使用系统 CMD。其他系统或架构需要对应运行时，本版未交付。

检查便携包完整性时，运行 `& "<relay>\runtime\node.exe" "<relay>\scripts\verify-package.mjs"`。该检查不能替代项目数据审核或 UE 验收。

除 review-import 外，显式 --store 或 GAMEPLAY_RELAY_HOME 指定存储。build 默认返回 {context,trace}；--context-only 只输出 Context。保存诊断由调用方在 Memory 之外处理，不是 build 的副作用。

失败为非零退出码和 {error:{code,message}}；ambiguous/incomplete/conflict 是业务结果，不等于进程失败。不要忽略 gaps。

完整目录复制到支持 SKILL.md、具备本地文件访问与命令执行能力的 Agent 技能目录后，Skill 仍使用同级 CLI 和运行时；不要只复制 Skill 文本。包内不带真实工程候选或 Memory，仅提供合成样例。Memory 与工程目录需分离，二者不能互相包含。旧 Memory 中的 workspace 绑定和 source_ref 可能仍指向旧机器路径；程序不会自动迁移或改写它们。先核对项目身份和来源可达性，再决定迁移；新环境的新项目可以使用独立存储注册。

## Query

```json
{
  "schema_version": "0.2",
  "raw_task": "分析新闻社棋盘第 5 天尺寸切换问题",
  "conversation_scope": [],
  "task_type": "bug",
  "requested_action": "analyze",
  "project_hint": "your-project",
  "feature_hints": [],
  "module_hints": [],
  "anchors": [],
  "explicit_history_request": null
}
```

conversation_scope 是 {text,source_ref}[]。source_ref 为 {uri,anchor,quote?}。hint 为 {value,origin:"raw_task"|"inferred",quote?}。允许的 task_type 是 bug / continue_development / new_requirement / requirement_change / design_adjustment / unknown；requested_action 是 analyze / propose / edit / verify / unknown。

Query 的明确历史请求为 {quote,ids}；quote 来自用户原话，ids 是用户指定的具体引用。active_requirement_ref 可含 {id,source_ref}，仅用于有来源的有效需求引用。

get-history 输入为 {raw_task,quote,ids,max_bytes?}，quote 必须是当前 raw_task 的精确子串，明确请求历史且包含每个 ID。一次最多 3 个 ID，max_bytes 为 512～65536，默认 16000。不得自造请求来绕过用户范围。

## 候选审核

候选包：

```text
{schema_version:"0.1", project_id, features, candidates:[
  {temp_id, classification, feature_id, module_id, statement,
   acceptance, concept_groups, min_groups, source_ref, boundaries, uncertainties}
]}
```

classification 为 requirement / suggestion / background / conflict。requirement 仍是候选；uncertainties 非空时不能提升。验收项为 {id,precondition,action,expected,method,source_ref}，method 为 automated / manual / inspection。

review-import 生成 requirements-review.md 和 cr-candidates.json，供逐项审阅；它不生成或自动填充批准记录。审核记录需另行准备，结构为：

```text
{schema_version:"0.1", candidate_digest, user_text, source_ref,
 approvals:[{temp_id,requirement_id}],
 authorization:{action:"write_memory",project_id,user_text,source_ref}}
```

candidate_digest 从最新 review-import 的返回值或审阅文档复制，是所审候选文档的规范化 SHA-256 指纹。候选修改后必须重新审阅并生成新的 digest，不能沿用旧 review，也不能只替换 digest 冒充新批准。

用户确认候选后才填真实批准来源。review.source_ref.quote 必须逐字等于 review.user_text；authorization.source_ref.quote 必须逐字等于 authorization.user_text。promote 核对 digest 一致后输出请求文件，不提交；在已授权范围内核查后 write。

## 事件写入

WriteRequest 为 {base_revision,authorization,stream}。stream 为 {schema_version:"0.1",project_id,events}；每个事件含 id、at、source_ref、type 与对应负载。初次写入 base_revision=null，后续使用当前修订，保留既有事件前缀。

- define_catalog：features。
- record_requirement：requirement。
- replace_requirement：replaces 与新 requirement。
- record_state：state，可选 replaces。
- record_decision：decision，包含 summary 与 body；Context 只带引用摘要。
- record_code_pointer：pointer。

Requirement 是新版本的稳定 ID、作用域、statement、acceptance、authority、source_ref、concept_groups、min_groups。authority.kind 为 user_confirmed / approved_document，并提供来源。

State 关联具体 requirement_id，包含 fact、source_ref、observed_at、可选 valid_until、verification_status、verification。verification_status 为 user_tested / code_verified / implemented_unverified / needs_recheck / unknown；verification 每项为 {criterion_id,outcome,source_ref,observed_at}，outcome 为 passed / failed / not_run / blocked。

便携版不要求源码文件存在，事件负载的完整字段如下（问号表示可选）：

```text
SourceRef = {uri, anchor, quote?}
Feature = {id, name, terms: string[], modules: Module[], source_ref}
Module = {id, name, terms: string[], entities: string[], source_ref}
Requirement = {id, feature_id, module_id, statement, acceptance: Criterion[],
  authority: {kind, source_ref}, source_ref, concept_groups: string[][], min_groups}
Criterion = {id, precondition, action, expected, method, source_ref}
State = {id, feature_id, module_id, requirement_id: string|null, fact, source_ref,
  observed_at, valid_until?, verification_status, verification: Verification[], conflicts_with?: string[]}
Verification = {criterion_id, outcome, source_ref, observed_at}
Decision = {id, feature_id, module_id, requirement_ids: string[],
  lifecycle: "active"|"superseded"|"rejected", recorded_status, summary, body, source_ref}
CodePointer = {id, feature_id, module_id, requirement_ids: string[], path, symbol, source_ref}
```

define_catalog 负载为 features: Feature[]；record_requirement / replace_requirement 负载中的 requirement 使用 Requirement；record_state 的 state 使用 State；record_decision 的 decision 使用 Decision；record_code_pointer 的 pointer 使用 CodePointer。事件时间与观察时间使用 UTC ISO 格式。观察时间不能早于关联需求版本，不能晚于记录事件；替代已有需求后不能再向其记录新的 Current State。

包内 examples/synthetic-write.json 提供完整的合成请求。合成授权不可用于真实项目。不要直接编辑存储内部文件；事件变更由 CLI 校验并提交。
