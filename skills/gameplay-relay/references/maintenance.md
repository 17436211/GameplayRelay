# 1.0 M2 诊断与日常维护

以下命令都需指向已核对的 CLI，并传入 `--store DIR --project ID`。只使用所选项目的 Memory。检查工作区时沿用已登记的主目录和受信任取证目录。

## 只读诊断

```text
doctor
doctor --max-bytes 8192 --cursor CURSOR
doctor --input checks.json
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
