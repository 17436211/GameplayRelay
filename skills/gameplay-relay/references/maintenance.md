# 1.0 诊断与日常维护

以下命令都需指向已核对的 CLI，并传入 `--store DIR --project ID`。只使用所选项目的 Memory。检查工作区时沿用已登记的主目录和受信任取证目录。

## 只读诊断

`doctor --checks space` 在空闲页达到 16 MiB 且占库文件至少 25% 时报告 `reusable_free_pages`，附带字节数、整百分比及 `compact-plan` 入口。页可供后续写入复用，检查不会执行压缩，也不改变 `auto_vacuum`。仅在确需向系统归还空间时审阅压缩计划和授权。

```text
doctor
doctor --max-bytes 8192 --cursor CURSOR
doctor --input checks.json
doctor --checks references,space
```

默认检查全部四项。JSON 文件支持 `checks`、`max_bytes` 和 `cursor`，例如 `{"checks":["references","overlap"],"max_bytes":4096}`。使用 `--input` 时把分页参数写入同一文件。

| 检查 | 复核要点 |
|---|---|
| `baselines` | 对活动记录按工作区稳定身份及相对路径复核文件。区分 `code_changed`、`code_unknown`、`code_unavailable` 与 `code_origin_unknown`。取证别名失效时不得退回主目录。 |
| `references` | 查看任务引用的记录是否已改版、退役或缺失，当前 CR 版本是否仍匹配，已关闭的问题是否因 CR 换版需要复核。 |
| `overlap` | 复核相同的 Feature 或模块名称、术语、实体，以及相同范围内同类记录的重复摘要。匹配前规范化 Unicode、首尾空白和大小写。每组显示首个候选及其他候选，顺序不表示优先级。 |
| `space` | 读取数据库页占用、可复用空闲页、事件流容量和维护进度。只选此项可跳过发现索引和工作区文件。 |

`status` 为 `ok` 或 `needs_review`。按 `counts` 和 `total` 核对 `items`，有 `next_cursor` 时保留检查项继续取页。默认每页 16 KiB，最多 20 条，`max_bytes` 可取 512 到 65536。遇到 `BUDGET_TOO_SMALL` 提高预算。修订、工作区绑定、所选检查或相关文件观测已变化时丢弃旧游标并重查。诊断不会改写记录或授权下一步操作。重叠仅提供复核线索，需结合原始证据核实。

`space.db_bytes` 是 SQLite 数据库页总量，`freelist_bytes` 是其中可供复用的页。需要精确评估可回收的历史投影时再查 `compact-plan`。`remaining_stream_bytes` 低于单次请求上限时会提示 `low_stream_capacity`。清理历史投影不会减少业务事件流。

## 按需核实当前投影

`doctor --checks integrity` 等价于 `doctor --input FILE`，文件内容为 `{"checks":["integrity"]}`。文件入口与直参互斥。深检只接受单选 integrity 和可选的 `--max-bytes`。它在一个只读快照中重放当前逻辑事件流，并逐项对照投影。不会读取工作区证据、自动恢复热日志、迁移、写入、清理或修复。大库检查可能保持读锁较长时间，请避开写入高峰。

| 结果 | 如何处理 |
| --- | --- |
| 退出 0，`status=ok`、`integrity_passed=true`、`complete=true`、`truncated=false` | 仅所列修订通过。后续操作仍需检查当前修订、绑定及授权 |
| 退出 1，`status=failed`、`events_intact=true` | 事件通过核对但投影不一致。检查 `items[].component`、`reason`、可用的 `record_id`、`module_key`、数量差异和 `next_step` |
| 退出 1，`error.code=CORRUPT_STORE` | 事件或存储无法验证，不信任投影。保留原库、备份和已有回执，暂停写入 |
| 锁、热日志、`CLI_TOO_OLD`、预算或其他错误 | 未取得通过结论，按原因核对环境、入口或预算，不自动重试业务请求 |

每次最多返回 20 个问题。较小输出预算下优先返回失败状态及计数，可能省略说明和布局计数。`truncated`、`omitted_count` 表示未展示的已知问题，`unchecked_components` 表示因损坏不能完整判断的范围。`complete=true` 仅表示本次比较及展示都已完成，不能替代 `integrity_passed`。遇到 `preserve_and_review` 先停止写入并保留现场。核对所有入口的兼容性，在隔离副本中核实可用备份及备份后新增事件，另行审阅恢复方案。禁止直接改指针、以业务写入补回对象或把压缩当成修复。

`compatibility.supported_history_refs` 表示运行入口的能力。`history_compatibility.checked=false` 表示该命令不检查实际历史。深检 `history_refs` 分别统计当前历史映射中整数组摘要与逐版摘要列表的 ID 数。出现 `requires_version_checksums` 时确保所有入口能读列表。`f61b09a` 不支持列表，`7c2c14c` 已能读取但未提供能力字段。版本号相同不能证明兼容，缺字段也不证明损坏。深检不对所有旧修订、备份及审计作全库证明。

## 计划与执行

```text
maintain
maintain --run
maintain --run --input approval.json
```

先读 `maintain` 的只读计划，检查 `policy_state`、`budget`、`space` 和 `status`。有 `blocked` 时按 `next_step` 查看升级、快清或策略，停止当前批次。不要自动升级或启用策略。

- `enabled` 允许使用已有授权执行一次 `maintain --run`，沿用策略的批量和时间预算。显式追赶不等待日常触发阈值。
- `unset` 需要对本次计划取得明确的 `manage_project` 授权。把计划返回的 `base_revision`、`plan_id` 和与项目匹配的 `authorization` 写入输入文件，使用 `maintain --run --input approval.json`。一次授权不启用日常维护。遇到 `STALE_PLAN` 或 `STALE_REVISION`，先重新核对计划。
- `paused` 或 `revoked` 时停止。一次授权不能绕过暂停或撤销。查看策略用 `maintenance-policy`，经授权修改用 `maintenance-policy --input policy.json`。

执行只处理可重建的历史投影及孤立 blob，保留当前修订、业务事件、备份和回执，使用空闲页，不运行 `VACUUM`。核对 `business_written=false`、`space_after` 和 `maintenance`。其中 `units` 为修订单元数，`pruned` 为移除投影数，`inspected` 和 `removed` 为检查与移除的 blob 数。首个不可分割的单元允许完成，`elapsed_ms` 可能超过软时间预算。`completed` 表示本批完成，`budget_exhausted` 时可在此安全停止。需要继续时先查看新计划和有效授权。维护不会合并候选、修改 CR 或替用户解决冲突。

连续写入期间，维护会在建立索引和清扫之间轮换。清扫批次可以出现 `units=0` 且 `inspected>0`。扫描长队列时可能需要多批才能确认同一组对象可删除。检查 `removed`、索引位置和最终状态，不能把零删除量当成完成。

如遇 `STALE_MAINTENANCE`，停止清扫。先查看 `compact-plan --no-vacuum`，经单独授权后用匹配的 `compact --no-vacuum --input FILE` 重置维护缓存。若计划本身报 `CORRUPT_STORE`，保留原库与备份，停止写入并复核。自动维护失败时先核对业务回执，不要换请求 ID 重交。
