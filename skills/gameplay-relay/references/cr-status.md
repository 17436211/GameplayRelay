# CR 状态与筛选（v0.5.0）

一个当前 CR 版本可以记录一个状态。状态来自所属玩法（Feature）的当前状态集，State 中的实现事实和逐项验收结果照常记录。现有 CR、没有实现依据的 CR 和改版后尚未复核的 CR 可以显示为「未设置」。

## 默认和自定义

| 默认 ID | 显示名 | 算作未完成 |
| --- | --- | --- |
| `not_implemented` | 未实现 | 是 |
| `partially_implemented` | 部分实现 | 是 |
| `implemented` | 已实现 | 否 |
| `needs_review` | 待核对 | 否 |

玩法未配置时使用产品默认集。首次 `extend` 复制默认集后添加指定状态，生成此玩法的 `customstate`。继续 `extend` 会在此玩法的自定义集上添加。状态用稳定 ID 保存，`rename` 只改显示名。完全自定义用 `replace`。

`states` 每项必填 `id`、`label`，可选 `description` 和 `unfinished`。省略说明时沿用显示名，省略 `unfinished` 时为 false。标签和 ID 在玩法内唯一，最多 50 个状态。自定义状态的含义由用户定义，CLI 按 ID 和 `unfinished` 查询。

## 从索引查询

以下命令均需 `--store DIR --project ID`。便携版用实际 `relay.cmd` 路径。

```text
overview --feature alchemy --status-mode definitions
overview --feature alchemy --status awaiting_ui
overview --feature alchemy --module dialog --status-mode unfinished
overview --feature alchemy --status-mode unset
overview --requirement-key cr-005
overview --status-mode all
```

JSON 输入使用 `feature_id`、`module_id`、`status_id`、`status_mode`、`requirement_key`、`cursor`、`max_bytes`。直接筛状态 ID 需指定玩法，`status_id` 和 `status_mode` 二选一。查具体 CR 用稳定 `requirement_key`。玩法可以省略的查询会在项目下各玩法的状态集中查找。状态查询针对当前 Memory 修订，`as_of` 用于原有的验证盘点。

`unfinished` 返回当前状态定义标了 `unfinished: true` 的 CR，带 `unset_count`。若某玩法没有配置任何未完成状态，`features_without_unfinished_states` 给出总数和最多 3 个玩法样例。对「还有哪些没做」，汇报已记录的未完成项，说明还有多少条未设置，必要时用 `unset` 继续列出。待核对可用该玩法的对应状态 ID 查询。

每条 CR 结果包含 `requirement_key`（稳定 ID）、`id`（当前版本 ID）、`version_number`、需求摘要和 `cr_status`。已设状态有 ID、标签、原因、来源及可选的 `remaining_work`。未设置返回 `cr_status: null`，若因为需求改版或替换状态集待复核，`status_review` 带旧版本 ID 或旧状态 ID。读取旧记录用现有按 ID 的历史接口。查询按当前修订和筛选条件分页，写入后从第一页重新查询。

## 写状态与配置

在已授权的 `prepare` 请求中，把下列对象放入 `changes`。确认准备成功后用 `append` 提交原文件。配置与状态写入可在同一批提交，先配置后设状态。

```json
{
  "type": "set_cr_status",
  "requirement_version_id": "cr-005",
  "status_id": "partially_implemented",
  "reason": "已接通关闭弹窗后返回列表。",
  "remaining_work": "恢复手柄焦点到原物料条目。",
  "source_ref": {"uri": "fixture:example", "anchor": "implementation"}
}
```

`requirement_version_id` 使用当前查询行的 `id`，以查询返回的 `revision` 为 `base_revision`。用 `status_id: null` 可以显式清除，仍需真实原因和来源。切换到新 CR 版本后，按当前版本的实现事实重新记录。状态变化的来源和旧标签保留在该版本的历史。验收结果仍从 `record_state` 写入。

```json
{
  "type": "configure_cr_status_set",
  "feature_id": "alchemy",
  "mode": "extend",
  "states": [
    {"id": "awaiting_ui", "label": "等 UI 资源", "description": "实现仍依赖尚未接入的 UI 资源。", "unfinished": true}
  ],
  "source_ref": {"uri": "fixture:example", "anchor": "status-configuration"}
}
```

准备 `extend` 时工具会填充模板版本 `default_template: "1"`。直接写事件需要保留该字段。改显示名使用 `mode: "rename"`，`states` 只提供要改名的已有 ID 和新标签。

`replace` 的 `states` 给出完整新集合，可附 `mappings: [{"from_status_id":"awaiting_ui","to_status_id":"ready_to_integrate"}]`。同名 ID 也需要显式映射。缺少映射或目标为 null 的当前 CR 进入「未设置」，原状态保留在历史。预先通过 `overview --status-mode all --feature ID` 查看当前受影响的 CR，再准备替换。

## 注册时指定

`register --store DIR --project ID --workspace DIR --input FILE` 可在新项目注册时同时创建玩法目录和自定义状态集。输入结构为 `{features, status_sets, source_ref, authorization}`。 `features` 使用 `define_catalog` 的 Feature 定义。`authorization` 是绑定该项目的本轮 `write_memory` 授权。`status_sets` 每项是 `{feature_id, mode, states}`，mode 可为 `extend` 或 `replace`。未列出的玩法使用默认集。注册已存在的项目时，用 `prepare` 和 `append` 管理配置；原注册请求可以原样重试。

## 兼容

使用 CR 状态与单文件 SQLite 存储时，已有库通过 `upgrade-plan` / `upgrade` 或有效政策下的 `ensure-ready --cr-statuses` 升级到当前投影 `memory-1.0.0`（兼容读取 `memory-0.6.0` 与 `memory-0.5.0`）。常规 `ensure-ready` 在 0.4.1 投影仍可运行旧命令时会报告 `cr_status_upgrade_required: true`；在 0.5.0 和 0.6.0 投影上会提示升级至 `memory-1.0.0`。新投影保留原业务事件和既有验收，旧 CR 进入「未设置」。项目或玩法目录尚未登记时，先登记相应范围。
