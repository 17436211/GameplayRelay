# 1.0 交接命令（开发版）

所有命令使用同一已核对的 CLI、绝对路径的 Memory 目录和项目 ID。全局参数可以放在命令前后。文件为 UTF-8 JSON。以下为命令顺序，省略启动器及每次都要传的 `--store DIR --project ID`。

```text
ensure-ready --cr-statuses
handoff context
prepare --input delta.json --preview-resume --out prepared.json
append --input prepared.json --verify
```

## 按实际动作判定就绪

`requested_action` 默认 `analyze`。准备编辑就用 `handoff context --requested-action edit`，准备验证就传 `verify`，走文件入口时把动作填在 JSON 中。令牌绑定读取时的动作。`prepare --preview-resume` 默认沿用该动作，检查 `preview.requested_action` 与本次目标相同，再检查 `preview.ready_for_requested_action`。不要把分析就绪当作编辑就绪。预演未就绪时检查阻塞和未读项，可以如实交接已获授权的未完成事实，不能据此执行受阻动作。

后续恢复用 `resume --layered --input resume.json`，例如 `{"requested_action":"edit"}`。续读保留动作和范围。只在最终页动作匹配、`ready_for_requested_action=true` 且权限已核实时执行相应工作。若换动作，从新动作的第一页重新检查。

## 读取和范围

对已初始化的 SQLite 项目，`handoff context [--input F]` 默认读取项目内选中的任务。可提供 `requirement_keys`、`task_id`、`scope:{feature_id,module_id?}`、`query`、`requested_action`（analyze / propose / edit / verify）、`max_bytes` 和 `cursor`。显式范围过滤记录，写入还要核对目标和被引用记录。限定范围时后续准备也传相同 scope。数据属于 --project。项目工作区和取证目录都不能授予写权限。

当任务尚未关联本轮 CR 时，传入 `{"requirement_keys":["rib-0","rib-1"],"requested_action":"edit"}`。以任务关联顺序为先，随后按请求顺序合并去重。requirements 给出各键的当前 version_id 与 assignment，status_sets 包含所属玩法的状态集。查询不会把临时选中的 CR 写回任务。对每个跨模块 CR，检查直接关联、该模块、所属 Feature 和项目级开放或待复核问题。其他 CR 专属问题不因同处一个模块自动成为依赖。持久化到任务后，预演和两种恢复沿用同一判定。即使不匹配任务的 CR 范围，明确记入 task.record_refs 的未结问题也要检查。scope_blocked、record_missing 或 requirement_unavailable 等 gaps 表示无法展示或核实，禁止将空列表当作已查清。

限定 `scope` 时，任务的 `record_refs` 和 `requirement_refs` 可能未完整展示。只改任务进度时省略两个数组。显式传入会替换整个数组，切勿用可见子集覆盖原值。准备和追加都要求范围外引用集合的标识与版本保持不变。需要解绑或改版时，先不带 `scope` 重取完整上下文，核对关联和写入授权。

`task.record_refs` 只含可见的 id 与 version，通常在任务头完整列出。若 `task.record_refs_paged` 为 true，按 `task.record_refs_offset` 从 0 起拼接每页的 record_refs，直至数量等于 `total.record_refs`。后续页的引用数组可以为空。切勿用单页覆盖完整引用。更新被引用的知识后，在本次 checkpoint.record_refs 中填入更新后的版本，保留其余有效引用。

任务身份、阻塞摘要及令牌留在首屏。若 `task.details_paged` 为 true，详细字段另行分段。按顺序将 next_cursor 作为下次 cursor，保持查询、任务、动作、范围和 max_bytes 一致，续读沿用原令牌与到期时间。遇到 `segment:{group,index,offset,total,part}` 时按 Unicode 码点连续拼接同一组和位置的 part，到 total 后 JSON.parse。group 为 task 时将详情合入任务头，为 record_refs 时按 index 放回任务引用，其他组按 index 放回原数组。令牌有效不代表读取完成。

小预算下，多项 requirement_changed 缺口可合并计数，逐键核对 requirements 中的 changed。若 reads_omitted 为 true，省略的是本机路径，logical_reads 仍列出逻辑读取项。

检查 status、task、requirements、status_sets、candidates、questions、gaps、blocking_count、base_revision、total 和 next_cursor。游标非空时保留其余查询条件补页。候选需核对正文，不可据排序决定替代。`task_selection_required` 需要明确任务，读指定任务不切换持久指针。`no_task` 没有活动目标。`missing_memory` 走常规首次建库流程。

`context_token` 是无状态的一致性检查，绑定 Memory 根目录、项目与工作区绑定、修订、任务版本、活动指针、动作及有效范围。有效期 30 分钟。无需保存 session 或手填版本数组。即使持有令牌，每次写入仍要求当前明确的 `write_memory` 授权。令牌失效后重新取上下文并审阅，禁止自动续期重交。

## 准备差异

下面的 TEST ONLY 纸灯数据独立虚构。令牌位置使用本次查询结果。`same_message` 只适用于同一消息同时包含授权与事实的情况。其他情况应提供独立且真实的事实来源。

```json
{
  "context_token": "<context_token>",
  "authorization": {
    "action": "write_memory",
    "project_id": "test-lantern",
    "source_ref": {
      "uri": "fixture:lantern",
      "anchor": "observation",
      "quote": "TEST ONLY Save the dry fold observation and measure the shade next."
    }
  },
  "source_ref": "same_message",
  "review": "TEST ONLY Checked all seven categories. Only the implementation observation changed.",
  "new_state": {
    "id": "probe-dry",
    "requirement_id": "rib-0",
    "fact": "Fold is dry",
    "observed_at": "2025-02-01T00:00:00Z",
    "verification_status": "implemented_unverified"
  },
  "checkpoint": {"next_action": "Measure the shade"}
}
```

- 简写按 `new_state`、`set_status`、`new_question`、`checkpoint` 顺序展开，每类至多一条。set_status 用 `requirement_version_id,status_id,reason,remaining_work?`。new_question 用全新 ID、正文 text、blocks_actions 与明确的 requirement_version_id，或完整问题字段。checkpoint 仅填本轮变化的任务字段。数组更新为整项替换。新 State 默认独立，只有精确版本可推导 Feature 和 Module。实现、测试、CR 状态分别记录。
- 复杂情况改用 `changes[]`，不与简写混用。每项沿用 prepare 的 type 和载荷。`put_task` 可用 `patch` 更新目标任务。`put_knowledge` 和 `put_scoped_decision` 可用 `id,patch` 更新已有对象。版本从固定修订派生，显式旧版本不匹配则拒绝。使用 `record_state` 的 `replaces` 明确指定同一模块和 CR 版本内的旧 State，并分配新 ID。不能依据候选数量推断替换。CR 业务修订继续使用 change-plan / change-prepare。问题换版出现 `version_changed:true` 时，先复核新版本，再在 transition_question 显式传入 current_version_id。缺失或过时返回 STALE_QUESTION。只有未换版时可自动补齐。
- 来源可逐项指定，或用 `sources:[{alias,source_ref}]` 配合 `{"source_alias":"别名"}`。已有来源用 `{alias,from:{id,version,slot}}`，slot 可选 `source_ref`、`evidence.source_ref` 或 `verification[0].source_ref` 等确切位置。历史证据不得用于授权。新观察必须提供对应证据与时间。
- 完成全部核对才可用 `review` 提供统一原因。CLI 根据实际事件记录 requirements、states、cr_statuses、decisions、questions、knowledge、pointers 七类的 changed / unchanged。若有不同原因、未完成或不适用，改用 `capture_groups:[{categories,reason,status}]` 覆盖每类恰好一次，允许 incomplete 和 not_applicable。七类结果随任务保存。新来源、验收项、日期、剩余工作或缺口均不能只因状态名未变而忽略。
- `prepare --preview-resume` 无 --out 时仅预测，不生成文件。带 --out 时同一候选编译一次并独占创建新文件。可用 `preview:{requested_action,max_bytes,as_of}` 指定预演。查看 noops、effects、candidate_revision 及 preview。status 为 noop 时 file 为空，不执行 append。只对本次输出的原文件提交。纯预演与另一次准备可能产生不同时间和修订。

### 跨轮 State 和真实需求换版

早期观察与本轮授权分开时，用 `changes[]` 逐项保留原话。下面的 TEST ONLY 跨轮示例中，已实现但未测试的完整 State 必须显式写 `"verification": []`。授权只覆盖本轮明确批准的内容。若更换来源或提交后继续工作，应基于相应的新上下文审阅。

```json
{
  "context_token": "<context_token>",
  "authorization": {
    "action": "write_memory",
    "project_id": "test-lantern",
    "source_ref": {"uri":"fixture:lantern","anchor":"later","quote":"TEST ONLY 记录早期纸灯观察，下一步检查灯罩。"}
  },
  "source_ref": "same_message",
  "review": "TEST ONLY 核对七类，仅实现观察有变化。",
  "changes": [
    {
      "type": "record_state",
      "source_ref": {"uri":"fixture:lantern","anchor":"earlier","quote":"TEST ONLY 折线已画好，尚未测试。"},
      "state": {
        "id": "line-marked",
        "requirement_id": "rib-0",
        "fact": "折线已画好，尚未测试。",
        "observed_at": null,
        "verification_status": "implemented_unverified",
        "verification": []
      }
    },
    {"type":"put_task","patch":{"next_action":"检查灯罩"}}
  ]
}
```

已确认的需求正文、行为或验收变更另走[需求修订](cli.md)。不要把 `revise_requirement` 放进普通 `prepare`。

1. 先核对旧版精确 ID。若有已授权且尚未记录的旧版测试，先在该版仍有效时按普通差异预演并提交核验，逐项标明验收项、观察时间和来源。
2. 基于最新修订用 `change-plan` 预览 `operation:"revise_requirement"`，读齐影响页，核对 `expected_version_id` 和新版本。确认后以同一份变更、计划 ID、基础修订及真实授权执行 `change-prepare --out FILE`。用 `append --input FILE --verify` 提交原文件，核对请求 ID、提交修订和回读状态。旧测试不能证明新版已通过。
3. 重新获取 `handoff context` 和令牌，复核任务引用后再交接。独立新需求用 `record_requirement`，按真实来源、独立 ID 和完整验收条件填写。明确反馈按证据绑定，指代不明的先列给用户，不猜版本。多事务分别报告已提交和待处理的变化。

## 恢复和提交

`resume --layered [--input F]` 接受 task_id、requested_action、scope、max_bytes、as_of 和 continuation。默认 65,536 B，按紧凑 JSON 计 UTF-8 字节，不含行尾。budget.by_section 分列核心、记录、证据、共享来源和封装开销。分段文本计入 records。预演的 first_page_bytes 是实际恢复页大小，full_required_bytes 是未分段必读数组大小，无法完整计量时为 null。预演不返回正文和未提交修订的游标。

首批指定 as_of 时全程固定该时间，后页可省略或重复相同值。首批省略 as_of 时按实时模式读，续读仍省略该参数，每页以同一个当页时刻复核统计和过期缺口。交接查询和分层恢复都会双向核对 discovery 与 questions。问题缺失、状态、换版标记或归属不一致，以及分层恢复时必读问题正文与索引不一致，均返回 CORRUPT_STORE。翻页间若修订、绑定或所用投影发生变化，丢弃旧链，从第一页重读。

完整记录只引用本页 shared。source_ref_id、scope_ref、requirement_refs_ref 分别指向 shared.sources、shared.scopes、shared.requirements，来源内 quote_ref 指向 shared.quotes。内层来源如 effective_source_ref_id 也查 shared.sources。summary_ref 与 data.body_ref 指向本页前一条完整记录的数组下标。data 与外层相同的 id、summary、source_ref、scopes、requirement_refs 只保留一份。按类型还原与摘要相同的 statement、fact 或 text。所有下标从 0 开始，禁止跨页使用。分段 part 是独立的记录 JSON，不依赖 shared。限定范围时，完整页和分段中的任务均只列出可见引用，隐藏依赖仍计入阻塞。

先看 core 的约束、阻塞、证据统计。小预算时 core 只保留部分摘要，阻塞总数见 blocking_count。按顺序消费 page，每批至多 100 项。遇到 part 时按 id、record_digest 和 Unicode 码点 offset 连续拼到 total，再解析 JSON。保持任务、动作、时间与范围，传回上一页的 continuation。可调整 max_bytes，禁止混用其他链的正文。未齐为 incomplete，禁止跳页。末页复核证据、阻塞与代码基线后直接给 ready 或 needs_review。无需另发确认。ready 不能证明测试通过，也不授权执行。旧 resume 保留原预算和上限。SQLite 项目返回 incomplete 且 recovery.layered 为 true 时，改用 `resume --layered`，将 recovery 中除 command 和 layered 以外的字段作为输入。

`append --verify` 检查 committed_revision，核对回执、增量事件、受影响记录以及 continuity、cr_statuses、questions、discovery、overview 与本次提交的预期内容。最新 revision 可能已前进。验证成功返回 verification.status=passed。历史视图已清理时从保留事件重建核验。退出 0 仍须检查业务状态。退出 1 读取 stdout 的 error.code / message / details。

| 情况 | 处理 |
|---|---|
| CONTEXT_EXPIRED、STALE_CONTEXT、STALE_REVISION、STALE_BINDING、BASELINE_CHANGED | 停止新写入，重取上下文并核实变更，不能仅替换令牌或修订 |
| STALE_CURSOR、INVALID_CURSOR | 丢弃旧链，重新读取第一页 |
| BUDGET_TOO_SMALL | 预算无法容纳最小元数据和内容，在上限内增加预算 |
| INVALID_SCOPE | 检查写入范围。若覆盖了范围外引用，去掉 scope，重取完整上下文核对后再准备 |
| CORRUPT_STORE | 停止交接，保留当前库，核查索引与正文一致性 |
| CAPTURE_MISMATCH、INVALID_REFERENCE | 检查核对类别和精确目标 |
| REQUEST_ID_REUSED | 同 ID 已绑定其他内容，查明原提交状态 |
| COMMIT_UNKNOWN、响应丢失 | 先查明原回执，只能使用原请求文件原样重试，不能重做 prepare |
| COMMITTED_UNLOCK_FAILED 或 details.unlock_error | 一律停写，禁止自行删锁或重试。仅 commit_state=committed 时报告已提交，保留 request_id 和 committed_revision，单列 unlock_error 和 verification。提交结果未知时保留原请求并核对回执 |
| 仅 COMMITTED_VERIFY_FAILED | 已提交，保留 committed_revision，查明原因后只用原文件重试验证 |

## 工作区与空间

管理操作由 `manage_project` 单独授权。通过 `project-plan` 预览 `{operation:"trust_workspace",workspace_alias,workspace}`，再用 `project-apply` 提交 `{change,plan_id,authorization}`。撤销用 `untrust_workspace` 和 workspace_alias。辅助目录不得与 Memory、本项目主工作区或本项目其他辅助根重叠。经授权可只读共享另一项目的主目录或辅助目录。登记不会更改对方归属或写入对方 Memory。新文件若落入当前取证根下另一活动项目的严格子目录，准备和提交都会拒绝。历史证据遇此变化会要求复核。新采集指定 `capture_code_baselines:true`，在 code_refs 里传 `{workspace_alias,path,scope:"file",sha256:null,observed_at:null}`，主目录可省略别名。包括旧格式 prepare 在内，新采集的主辅基线都由 CLI 固定 workspace_id，旧记录仍可兼容读取。不得用其他根目录替补基线。失去可信归属时 code_origin_unknown 要求重新核实。首次引入工作区身份会在事件前加 1.0.0 compatibility_guard，旧入口需先更新。

`maintenance-policy` 默认只读，未启用时不自动维护。写策略使用 `--input F`，包含 authorization、state 和可选预算。state 为 enabled、paused 或 revoked。恢复时用 enabled。默认 threshold_revisions=8、max_revisions=24、max_blobs=128、max_ms=40、retain_recent=2。维护按提交后的独立事务执行，分批建立引用计数，索引追上当前修订后才清除孤立对象。启用时 max_revisions 至少为 2，按实际保留条数保护最近修订。计时采用软预算，允许首个处理单元完成，其余单元可于截止时回滚。首单元及 SQLite 同步可能超过 max_ms。维护失败看 maintenance.status，业务提交仍然有效。自动维护只产生可复用空闲页。

积压时用 `maintenance-policy --run` 在现有策略下追赶一批。它只跳过触发阈值，仍遵循修订、blob 和耗时限制，不新增业务事件。不可与 --input 混用。策略缺失、暂停或撤销返回 MAINTENANCE_DISABLED。若旧策略设置了 max_revisions=1，使用有授权的 --input 将其调整到至少 2 后再启用。报告 budget_exhausted 表示本批达到预算，可继续追赶。

手动快清先 `compact-plan --no-vacuum`，再 `compact --no-vacuum --input F`，文件含 plan_id、base_revision 和单独授权。选项必须一致。需要收缩物理文件时另做默认整理计划。区分逻辑可回收字节、事件基线成本、空闲页与执行后的 actual_db_shrink_bytes。保护事件、回执关联修订、当前视图、升级备份和兼容期数据。

## 轻量读取与异常处理

本构建的 `--version` 在版本之外列出 `capabilities`。旧构建同样可以显示 1.0.0。优先使用已核对的入口和随附说明，缺少轻量参数时可用文件入口，不能因此改用不同的库或绕过写入核对。

- `handoff context --task-id ID --requirement-keys KEY1,KEY2 --requested-action edit` 中各参数可选。还支持 `--query TEXT`、`--max-bytes N`、`--cursor CURSOR`。限定范围仍用 `--input FILE`，禁止混用。临时 CR 列表不改变任务。
- `schema discover|records|tasks|handoff|prepare|append` 每次选择一个主题，无需 Memory。模板的 null 槽位需填写真实值。写入模板没有授权效力，不可直接执行。
- JSON 文件写为 UTF-8，可带 UTF-8 BOM。UTF-16 和损坏的 UTF-8 会被拒绝。PowerShell 5.1 从原对象执行 `ConvertTo-Json -InputObject $request -Depth 64 | Set-Content -LiteralPath $path -Encoding UTF8`。核对嵌套对象、授权原话和引号，不能把截断的字符串当作来源。
- 错误仍返回退出码 1 与 stdout 的 `error.code/message/details`。`field` 定位输入，`missing/unknown/allowed` 按适用场景提供，`next_step` 用于纠错。`retry_policy` 仅为提示。`correct_input` 修改原始输入，`review_context` 重新阅读并核对变化，`wait_then_review` 等待写者结束并检查回执，`same_request_only` 仅允许核实后使用完全相同的原请求，`stop` 需停止并处理原因。不得将任何提示当成自动重试或扩大授权的许可。
