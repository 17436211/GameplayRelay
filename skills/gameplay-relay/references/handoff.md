# 1.0 M1 交接命令（开发版）

所有命令使用同一已核对的 CLI、绝对路径的 Memory 目录和项目 ID。全局参数可以放在命令前后。文件为 UTF-8 JSON。以下为命令顺序，省略启动器及每次都要传的 `--store DIR --project ID`。

```text
ensure-ready --cr-statuses
handoff context
prepare --input delta.json --preview-resume --out prepared.json
append --input prepared.json --verify
```

## 读取和范围

对已初始化的 SQLite 项目，`handoff context [--input F]` 默认读取项目内选中的任务。可提供 `task_id`、`scope:{feature_id,module_id?}`、`query`、`requested_action`（analyze / propose / edit / verify）、`max_bytes` 和 `cursor`。显式范围过滤记录，写入还要核对目标和被引用记录。限定范围时后续准备也传相同 scope。数据属于 --project。项目工作区和取证目录都不能授予写权限。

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
- 复杂情况改用 `changes[]`，不与简写混用。每项沿用 prepare 的 type 和载荷。`put_task` 可用 `patch` 更新目标任务。`put_knowledge` 和 `put_scoped_decision` 可用 `id,patch` 更新已有对象。版本从固定修订派生，显式旧版本不匹配则拒绝。使用 `record_state` 的 `replaces` 明确指定同一模块和 CR 版本内的旧 State，并分配新 ID。不能依据候选数量推断替换。CR 业务修订继续使用 change-plan / change-prepare。
- 来源可逐项指定，或用 `sources:[{alias,source_ref}]` 配合 `{"source_alias":"别名"}`。已有来源用 `{alias,from:{id,version,slot}}`，slot 可选 `source_ref`、`evidence.source_ref` 或 `verification[0].source_ref` 等确切位置。历史证据不得用于授权。新观察必须提供对应证据与时间。
- 完成全部核对才可用 `review` 提供统一原因。CLI 根据实际事件记录 requirements、states、cr_statuses、decisions、questions、knowledge、pointers 七类的 changed / unchanged。若有不同原因、未完成或不适用，改用 `capture_groups:[{categories,reason,status}]` 覆盖每类恰好一次，允许 incomplete 和 not_applicable。七类结果随任务保存。新来源、验收项、日期、剩余工作或缺口均不能只因状态名未变而忽略。
- `prepare --preview-resume` 无 --out 时仅预测，不生成文件。带 --out 时同一候选编译一次并独占创建新文件。可用 `preview:{requested_action,max_bytes,as_of}` 指定预演。查看 noops、effects、candidate_revision 及 preview。status 为 noop 时 file 为空，不执行 append。只对本次输出的原文件提交。纯预演与另一次准备可能产生不同时间和修订。

## 恢复和提交

`resume --layered [--input F]` 接受 task_id、requested_action、scope、max_bytes、as_of 和 continuation。默认 65,536 B，按紧凑 JSON 计 UTF-8 字节，不含行尾。budget.by_section 中 sources、evidence 统计各自值，嵌套在证据内的来源只计入证据，其他字段与分段文本归 records。预演的 first_page_bytes 是实际恢复页大小，full_required_bytes 是未分段必读数组大小，无法完整计量时为 null。预演不返回正文和未提交修订的游标。

先看 core 的约束、阻塞、证据统计。按顺序消费 page，每批至多 100 项。遇到 part 时按 id、record_digest 和 Unicode 码点 offset 连续拼到 total，再解析 JSON。保持任务、动作、时间与范围，传回上一页的 continuation。未齐为 incomplete，禁止跳页。末页复核证据、阻塞与代码基线后直接给 ready 或 needs_review。无需另发确认。ready 不能证明测试通过，也不授权执行。旧 resume 保留原预算和上限。

`append --verify` 检查 committed_revision，核对回执、增量事件、受影响记录及有关索引。最新 revision 可能已前进。验证成功返回 verification.status=passed。历史视图已清理时从保留事件重建核验。退出 0 仍须检查业务状态。退出 1 读取 stdout 的 error.code / message / details。

| 情况 | 处理 |
|---|---|
| CONTEXT_EXPIRED、STALE_CONTEXT、STALE_REVISION、STALE_BINDING、BASELINE_CHANGED | 停止新写入，重取上下文并核实变更，不能仅替换令牌或修订 |
| STALE_CURSOR、INVALID_CURSOR | 丢弃旧链，重新读取第一页 |
| BUDGET_TOO_SMALL | 预算无法容纳最小元数据和内容，在上限内增加预算 |
| CAPTURE_MISMATCH、INVALID_SCOPE、INVALID_REFERENCE | 检查核对类别、写入范围和精确目标 |
| REQUEST_ID_REUSED | 同 ID 已绑定其他内容，查明原提交状态 |
| COMMIT_UNKNOWN、响应丢失 | 使用原请求文件原样重试，不能重做 prepare |
| COMMITTED_VERIFY_FAILED | 已提交，保留 committed_revision，仍只用原文件重试验证 |

## 工作区与空间

管理操作由 `manage_project` 单独授权。通过 `project-plan` 预览 `{operation:"trust_workspace",workspace_alias,workspace}`，再用 `project-apply` 提交 `{change,plan_id,authorization}`。撤销用 `untrust_workspace` 和 workspace_alias。辅助目录必须独立于 Memory、主目录及其他登记目录，只用于证据。新采集指定 `capture_code_baselines:true`，在 code_refs 里传 `{workspace_alias,path,scope:"file",sha256:null,observed_at:null}`，主目录可省略别名。workspace_id 由 CLI 保存。不得用其他根目录替补基线。失去可信归属时 code_origin_unknown 要求重新核实。首次引入工作区身份会在事件前加 1.0.0 compatibility_guard，旧入口需先更新。

`maintenance-policy` 默认只读，未启用时不自动维护。写策略使用 `--input F`，包含 authorization、state 和可选预算。state 为 enabled、paused 或 revoked。恢复时用 enabled。默认 threshold_revisions=8、max_revisions=24、max_blobs=128、max_ms=40、retain_recent=2。维护按提交后的独立事务执行，分批建立引用计数，索引追上当前修订后才清除孤立对象。耗时在批次内协作检查，单次 SQLite 操作、锁和磁盘同步可能越过截止时间。维护失败看 maintenance.status，业务提交仍然有效。自动维护只产生可复用空闲页。

手动快清先 `compact-plan --no-vacuum`，再 `compact --no-vacuum --input F`，文件含 plan_id、base_revision 和单独授权。选项必须一致。需要收缩物理文件时另做默认整理计划。区分逻辑可回收字节、事件基线成本、空闲页与执行后的 actual_db_shrink_bytes。保护事件、回执关联修订、当前视图、升级备份和兼容期数据。
