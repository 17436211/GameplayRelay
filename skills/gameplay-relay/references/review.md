# 长会话草稿与记忆审阅

仅在用户要求整理、存在冲突或长会话需要分批确认时使用。正常交接仍按[主流程](../SKILL.md)执行。所有命令加启动器和 `--store DIR --project ID`，`schema draft` 无需项目。先确认当前绑定、实际动作和任务，核对 `--version` 能力含 `draft`、`doctor_review`。不扫描聊天目录，不运行常驻模型。

## 先分组，再回读证据

1. `doctor --checks review` 只读列出至多 5 个簇、20 个成员。保存 `revision`。按 `next_cursor` 继续同一检查，`doctor --checks review --cursor CURSOR --max-bytes 16384`。按 `cluster_id` 和 `member_offset` 连续拼接，`complete=true` 才到簇尾。`total` 是簇数。超预算可增大字节上限；修订、绑定或观测改变时重新开始。
2. `candidate_overlap` 是同范围同类记录的摘要重合或目录词汇重合。`record_attention` 按范围和种类汇总引用或基线问题。`state_conflict` 提示显式冲突，`verification_conflict` 提示同一当前需求验收项的最新结果矛盾。不能按名称、数量、模型分数或时间先后直接决定去留。
3. 对每组用 `records --ids ID1,ID2` 回读当前原文、原始 `source_ref`、证据、有效时间、版本与作用范围，按需查 `get-history`。核对每次读取的修订。版本为 null 的目录项或历史目标要另查目录或历史。证据不全、范围不清、未读到原文时列为待核实。仅用户指定受支持的会话时才用[只读会话回顾](session-review.md)核对漏记、重复和后续纠正。会话摘录不能给当前操作授权。
4. 每次向用户展示至多 5 组，每组简述范围、双方原文和出处、差异、可保留项、缺失证据和待决定的问题。大簇先展示小批并标明剩余，未读齐不裁决。相同内容不重复新增。新证据与既有事实分开处理。禁止自动合并、覆盖、退役或解决冲突。无候选也不保证不存在语义矛盾。

## 整理本轮变化

`draft --task-id ID --requested-action edit --out outline.json` 从当前交接上下文取得未授权骨架。按实际动作替换 edit，可限定 `--feature ID [--module ID]`。省略 `--out` 时只在 stdout 的 `draft` 返回。没有当前任务时先用 `tasks` 明确选择。草稿不等于已读上下文，按相同条件核对 `handoff context` 的正文、版本和阻塞，需要时续读。任一修订不一致先停止。

将草稿和差异保存在自己控制且无并发改名的已有普通目录中，使用 UTF-8 JSON。输出位置必须在 Memory 及其所有已注册项目的主工作区、辅助证据工作区之外。输入与输出最多 8 MiB，每次输出使用全新 .json 文件。禁止链接、目录别名、覆盖及直接操作数据库。草稿可能含原话和临时令牌，禁止提交仓库或随包分发。

保留骨架中的项目、任务、修订、作用范围、动作与 `context_token`。逐轮核对早期确认、后续修订、撤销与未决指代。先仅填写 `candidates`，记录候选 ID、依赖、已回读的记录 ID 和版本、拟写变化。以下是虚构的候选数组示例，不提供授权。

```json
[
  {
    "id": "mark",
    "change": {
      "type": "record_state",
      "source_ref": {"uri":"fixture:lantern","anchor":"turn-1","quote":"TEST ONLY 折边已标记，未测试。"},
      "state": {
        "id":"draft-mark","requirement_id":"rib-0","fact":"TEST ONLY 折边已标记，未测试",
        "observed_at":"2025-02-02T10:00:00Z","verification_status":"implemented_unverified","verification":[]
      }
    }
  },
  {
    "id":"next","depends_on":["mark"],"read_refs":[{"id":"paper-0","version":1}],
    "change":{"type":"put_task","patch":{"next_action":"TEST ONLY 测量折边"}}
  }
]
```

- `draft --input review.json` 按文件中原条件复核，不能混用任务或筛选参数。未选择时 `needs_review` 列出 `pending_ids` 和 `manual_only_ids`。未选中的内容不进入差异。`read_refs` 必须来自同一修订，程序复查范围、版本与记录可读性，不能替代宿主核实证据含义。
- 可选动作限新增 `record_state`、`record_question`、`put_knowledge`、`put_scoped_decision` 以及当前任务 `put_task.patch` 的 goal、last_completed、in_progress、next_action、preconditions。禁止替代旧版、覆盖和清空引用。`retire_memory` 及其余动作只供人工审阅。已确认的 CR 换版另走 `change-plan`、`change-prepare`，之后重取上下文，旧测试不得继承。
- 草稿可保留 100 个候选，每批最多 99 条新增，显式或自动补齐的任务检查点另占 1 项。分批时保持依赖闭合，每次提交后重取上下文，重新核对下一批和授权。与现有记录仅大小写不同的 ID 列入人工审阅。
- 任务进度最后写入，其他候选不能依赖它。每条证据和测试结果都要有原话。若记录也指定来源，须与本项实际使用的来源一致。
- 逐项展示实际变更与依赖。仅在用户明确批准本批及任务核对后，将批准的 ID 逐一写入 `approved_ids`，把当前真实授权原话填入 `authorization`，把任务事实来源填入 `source_ref`，以 `review` 说明已核对七类信息。不同轮次的事实分别给 `change.source_ref`。没有明确批准、只同意部分且缺依赖、仍有歧义时停止。批准 ID 不代替授权原话，旧授权不可复用。

## 只导出已确认的差异

```text
draft --input approved.json --out delta.json
prepare --input delta.json --preview-resume --out request.json
append --input request.json --verify
```

逐行核对，禁止连跑。`ready_for_preview` 只表示差异可送预演。确认导出的候选 ID、来源、依赖、任务和七类变化符合批准范围。再按[交接参考](handoff.md)检查实际动作就绪、效果和候选修订。草稿和差异均不能直接提交。只允许原样提交预演生成的文件，按回执中的请求 ID、修订和验证状态报告。失效或过期时重新获取上下文、复核选择与授权，不自动刷新。结果不明、回读或解锁失败时按主流程停写，禁止盲目重试。
