# 当前知识与任务恢复

1.0 M1 的差异输入、按页续读、可选 --out 和代码基线身份见 [交接命令](handoff.md)。以下为旧版完整输入流程。

## 入口、查询与预算

仍用已核对的 CLI 绝对路径，加 `--store DIR --project ID`。JSON 输入放 UTF-8 文件，`--input FILE`；写入准备还需 `--out NEW_FILE`。执行失败输出 error，成功执行但语义不完整仍退出 0，必须读 status/gaps/omitted。

| 命令 | 输入 | 作用 |
|---|---|---|
| discover | `{ "query": "观测站第三关换采样配置", "kinds": ["knowledge", "scoped_decision"] }` | 不带 kinds 搜所有类型；可选 scopes 仅排序提示。返回有界候选、来源、匹配词、详情 ID，不授权执行 |
| records | `{ "ids": ["input-router", "input-decision"] }` | 当前正文、版本与生命周期，不读取历史；missing 明确缺失 |
| tasks | `{}` 或 `{ "status": "paused" }` | 当前任务指针及有界任务列表；status 可 active/paused/completed/all，默认未完成 |
| resume | `{}` 或 `{ "task_id": "layout-task", "requested_action": "edit" }` | 默认选持久当前任务；无选择时不猜。action 默认 analyze，可 propose/edit/verify |
| prepare | 下节完整请求 | 校验全部变更并生成原子 append 请求，不修改 Memory |
| append | prepare 输出文件原样 | 并发 CAS、幂等请求、一次提交 |

前三个列表支持 cursor、max_bytes，默认 discover/records 为 20,000、tasks 为 16,384 UTF-8 字节，每页最多 20 条。恢复未指定 max_bytes 时优先使用 20,000；必要记录放不下则在同次调用内自动扩大，最高 65,536，并在 budget.auto_expanded_from 标明。显式 max_bytes 仍为硬上限，范围 512–65,536。写入后所有查询游标重新开始。resume 的 mandatory_context 遗漏不允许靠忽略 gaps 继续；按 recovery 扩预算或缩小任务依赖。超出 100 个必要记录须拆分任务。

resume 使用紧凑表示：外层 scope_ref / requirement_refs_ref / source_ref_id 分别是 shared.scopes / shared.requirements / shared.sources 的数组索引，正文不重复这些对象。来源 quote_ref 对应同一响应 source_quotes 的完整引文。data 中与外层 envelope 重复的 id/summary/source_ref/scopes/requirement_refs 不重复出现；statement/fact/text 与外层 summary 相同；code_baseline_refs 指向同一响应 code_baselines 数组。Question.created_at 缺省时等于 updated_at，审计用 latest_event_id 及非 incomplete 的 task.capture.reason 通过 records 查看（incomplete 原因始终保留），metadata_details 会明确标注。更新记录前用 records 取完整负载，不直接把紧凑 data 原样回写。reads 是相对 read_root 的实际读取路径。仅诊断路径列表装不下时可省略 reads/read_root，并在 omitted.read_path_trace 明示数量；业务必需记录仍完整保留，扩大预算仅用于复查路径。unchanged 基线的 current_sha256 等于 sha256，不重复输出；verification.criteria.gaps 保留判定代码和 blocking，实际依据在对应 State 正文。

恢复仅读取派生目录及所需当前正文，不扫原始事件、历史或全部模块。knowledge_candidates 是补充候选，使用前 records 读正文核对适用性。verification.completion_supported 只是记录证据是否支持完成，不能替代真实运行；没有相关代码基线时不声称代码未变。当前代码核对后的事实仍需真实写入授权才能存。

## 完整写入协议

prepare 输入：

```json
{
  "request_id": "session-handoff-unique",
  "base_revision": "从最近查询取得的完整修订 SHA256",
  "authorization": {
    "action": "write_memory",
    "project_id": "项目ID",
    "user_text": "用户实际授权原话",
    "source_ref": {"uri": "真实会话来源", "anchor": "真实消息位置", "quote": "用户实际授权原话"}
  },
  "capture_code_baselines": false,
  "changes": []
}
```

每条 changes 必须有 `type`（注意：**`prepare` 使用 `"type"`，不要混用 `change-plan` 的 `"operation"`**）和真实 `source_ref`；不要提供顶层事件 `id`、`at`、`recorded_at`，由工具生成。现有 `record_requirement` / `record_state` / `record_decision` / `record_code_pointer` / `record_question` / `transition_question` / `set_cr_status` 等可与下述连续性记录放在同一 `prepare` 批次原子提交。业务需求改版（`revise_requirement` / `amend_routing`）仍先用 `change-plan` → `change-prepare` 生成版本提交，再基于新修订保存交接。初始空项目可在首批中放 `define_catalog`；`base_revision=null`。

### 在 `prepare` 中写 State 与待确认问题（高频易错点）

1. **`record_state`（`fact` vs `summary`）**：
   - `resume` 返回紧凑包时会将与外层 `summary` 相同的 `Requirement.statement`、`State.fact`、`Question.text` 折叠省去。
   - `record_state` 的规范字段名为 **`state.fact`**（`prepare` 兼容传入 `state.summary` 并自动归一化为 `state.fact`；底层直接 `append/write` 仅接受 `fact`）：
   ```json
   {
     "type": "record_state",
     "replaces": "old-state-id-optional",
     "source_ref": {"uri": "真实来源", "anchor": "位置"},
     "state": {
       "id": "new-state-id",
       "feature_id": "observatory",
       "module_id": "layout",
       "requirement_id": "layout-v2",
       "fact": "已实现焦点回退并核对代码逻辑。",
       "source_ref": {"uri": "真实来源", "anchor": "位置"},
       "observed_at": "2026-12-05T10:00:00Z",
       "verification_status": "code_verified",
       "verification": []
     }
   }
   ```

2. **新增问题 `record_question` vs 更新已有问题 `transition_question`**：
   - **`record_question` 只能创建全新问题 ID**（`project_id` 可省略，由 `--project` 自动补齐；项目级设 `feature_id: null, module_id: null`，未绑定需求设 `requirement_key: null, requirement_version_id: null`）：
   ```json
   {
     "type": "record_question",
     "source_ref": {"uri": "真实来源", "anchor": "位置"},
     "question": {
       "id": "q-new-id",
       "feature_id": "observatory",
       "module_id": "layout",
       "requirement_key": "layout-v1",
       "requirement_version_id": "layout-v2",
       "text": "拖出边界后是否立即断开重连？",
       "blocks_actions": ["edit"],
       "source_ref": {"uri": "真实来源", "anchor": "位置"}
     }
   }
   ```
   - **对已有问题 ID 再次调用 `record_question` 会报 `DUPLICATE_ID`！** 关闭（`resolved`）、撤回（`dismissed`）或重开（`open`）已有问题，必须在 `changes` 中使用 **`transition_question`**（问题正文不支持原地改写；若问题口径本身变化，先将旧 ID `dismissed`，再用新 ID `record_question`）：
   ```json
   {
     "type": "transition_question",
     "question_id": "q-new-id",
     "expected_status": "open",
     "status": "resolved",
     "current_version_id": "layout-v2",
     "reason": "用户已确认拖出边界立即取消重连。",
     "source_ref": {"uri": "真实来源", "anchor": "位置"}
   }
   ```

新知识、独立决定与任务都有共享字段：

```json
{
  "id": "portable-id",
  "summary": "一句可理解的含义",
  "scopes": [],
  "requirement_refs": [],
  "source_ref": {"uri": "真实来源", "anchor": "位置"},
  "code_refs": []
}
```

scopes 空数组表示项目级；否则 `[{"feature_id":"f","module_id":null}]` 表 Feature，指定 module_id 表模块，可有多个。requirement_refs 是 `[{"key":"稳定需求key","version_id":"精确当前版本"}]`，未知关联不要猜。code_refs 是 `[{"path":"src/router.cpp","symbol":"InputRouter","sha256":null,"observed_at":null}]`。只记录已知项目相对路径。capture_code_baselines=true 会真实读取给定文件，填哈希和观察时间；要求输入哈希/时间均 null，拒绝链接和越界路径，每文件最多 8 MiB。默认不读代码、不自动修改任何旧证据。

### 知识

`{"type":"put_knowledge","expected_version":null,"source_ref":来源,"knowledge":{共享字段,...}}`

knowledge 额外必需字段：kind = capability/architecture/solution/constraint，body 正文，applies_when 字符串数组，not_for 字符串数组，aliases 字符串数组，evidence = `{ "kind":"user_confirmed", "source_ref":来源, "observed_at":null }`。

evidence.kind 可 user_confirmed / code_inspected / tested / hypothesis。检查/实测必须有真实 observed_at，不能用写入时间代替。假设必须标 hypothesis；不能为提高检索权重变成已确认。aliases 仅实际同义名称，不复制将来测试问题来刷命中。

### 独立决定

`{"type":"put_scoped_decision","expected_version":null,"source_ref":来源,"decision":{共享字段,...}}`

decision 额外必需字段：status = accepted/proposed/rejected，rationale 理由，alternatives 字符串数组。否定备选方案及否定原因保留 alternatives；未经用户确定的建议用 proposed。替代旧决定使用新 ID，并在事件顶层加 `"supersedes":"old-id"`；旧决定自动标 superseded 并保留历史。更新同一条记录用准确 expected_version。

### 任务交接与选择

`{"type":"put_task","expected_version":null,"source_ref":来源,"task":{共享字段,...}}`

task 额外必需字段：status = active/paused/completed，goal，last_completed 字符串数组，in_progress，next_action，preconditions 字符串数组，record_refs=`[{"id":"knowledge-id","version":1}]`，capture 核对表。新记录 version=1，每次更新递增。record_refs 引用准确当前版本且不能引用另一任务。

capture 必须包含 requirements/states/decisions/questions/knowledge/pointers 六个键，各值为 `{ "status":"unchanged", "reason":"本次没有新增需求" }`。0.5.0 的更新流程在当前投影还填写 cr_statuses，旧任务记录可以省略该键。status 为 changed/unchanged/not_applicable/incomplete。changed 须在同一批有对应事件。cr_statuses 不完整时，resume 会提示缺口，执行许可与验收仍按各自证据判定。[CR 状态参考](cr-status.md)

全部输入严格检查未知字段。第一次可使用空 record_refs，但任务依赖的知识、决定、反馈及入口应显式关联。先写被引用记录，后写 task。纯更新任务位置时，依据本轮核对填写其他 capture 项。

选择持久任务：`{"type":"select_task","task_id":"task-id","expected_task_id":null,"source_ref":来源}`。后续切换 expected_task_id 必须等于查询中的当前选择；null 可清空选择。修改另一个任务不会自动切换。完成当前任务会清空选择。

退役记录：`{"type":"retire_memory","record_id":"id","expected_version":1,"reason":"真实原因","source_ref":来源}`。退役/替代后不能原地复活；保留历史。

## 冲突与回执

prepare 自动生成 ID/记录时间；结果未知时重试原 append 文件，不重新 prepare 生成不同时间。STALE_REVISION 时读取当前相关记录，合并后以新 request_id 重新准备。expected_version 不能只自增绕过冲突。prepare 回执列出 counts 和 task_capture；append 成功证明整批提交。调用方仍需核对本轮事实是否完整入库。

当前版本使用 schema 0.3 和单文件 SQLite 投影 `memory-0.6.0`（最低 CLI 0.6.0）。`memory-0.5.0` / `0.4.1` 旧文件型存储可通过 `ensure-ready`（配合有效自动政策）或 `upgrade-plan` → `upgrade` 平滑迁入 `memory.db`，随后可用 `compact-plan` → `compact` 无损回收旧散落目录空间。迁移及授权见 [CLI 参考](cli.md)。

## 0.4.1 / 0.4.2 写入与接续

- put_scoped_decision.supersedes 可以指向当前 active 的旧 decision 或新 scoped_decision；必须使用新 ID。旧正文、理由、来源与全部旧事件保留，退役历史记录 replaced_by。旧任务若仍钉住旧版本会提示 record_changed 并带出替代记录，不能自动当作已复核。
- 0.4.2 所有授权入口均允许省略 authorization.user_text，由当前 source_ref.quote 原样填充，包括直接 write/append、升级、项目管理、promote 与会话回顾准备；action/project_id/真实来源仍必填。同时填写时仍逐字比较，规范化后的请求与审计保留完整字段。promote 顶层 review.user_text 仍必填，属于独立的候选审阅批准。不一致错误只给字段、长度和首个 UTF-16 差异位置，不输出授权全文。
- 文件级引用在 prepare 输入使用 `{path,scope:"file",sha256:null,observed_at:null}`；工具去除 scope、保存 `symbol:"@file"`，表示整个文件，不是假造函数名。capture_code_baselines=true 时仍实际读取文件并计算哈希。
- no_task / task_selection_required 可附 recent_completed（最多三项），仅包含已完成交接摘要和 records 入口；ready_for_requested_action 与 execution_authority 仍为 false，当前任务指针不变。

0.4.2 的 code_refs 报错包含 details.field / record_id，并在 message 前标路径，如 `changes[1].decision.code_refs[0].symbol`。未填 scope 的 symbol 仍须非空；直接 append 的 events[N] 使用完整流绝对下标。完整错误样例及各入口 action 见 [CLI 参考](cli.md#v042-当前授权与跨会话契约)。CLI 0.4.2 沿用 memory-0.4.1，不需为本次修复再次迁移。
