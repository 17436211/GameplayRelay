# 第二批：Claude Code 会话来源接入

基线：PR #4 合入 PR #3 的提交 `f752cac`。本次只交付来源读取和续读；第二批完整验收以 [RV01–RV04](continuity-acceptance-plan.md) 为准。

## 本地调用

`node dist/cli.js session-source --store <Memory目录> --project <已登记项目ID> --input <请求JSON>`

请求示例：

```json
{
  "file": "C:/Users/example/.claude/projects/example/722510ec-171f-4a2e-9d14-c7afc715b81f.jsonl",
  "session_id": "722510ec-171f-4a2e-9d14-c7afc715b81f",
  "max_lines": 20
}
```

- 调用者只选择一个本地 JSONL 文件；Relay 不发现目录、不访问其他会话或云端、不写 Memory。文件名与会话 ID 必须对应。带完整身份的消息必须属于该会话，消息工作目录必须在已登记项目范围内；目录只作路径文本比较，不打开消息里提到的文件。
- 返回用户话语、Agent 消息和工具结果三种证据。每项有消息 ID、父消息 ID、原始字节区间、原始行和内容的 SHA-256。摘要、内部消息和侧链标记不会作为用户原话导出；工具输出即使在 user 信封内也不能当用户确认。文本只是预览，可能截断；输出不构成写入或执行授权。
- 一次最多扫描 256 KiB 的新内容及有界的检查点窗口，默认 20 行，最多 50 行。用返回的 `checkpoint` 继续同一文件；已读取的完整行不会再次返回。检查点核对文件身份、已读前缀起点和读取边界；它不是整段历史的完整性证明，无法发现所有中段改写。使用证据时仍需重读对应字节区间核对原始哈希。
- `end_of_snapshot` 只表示到达所选文件的当次快照末尾。它不表示旧消息没有被清理、覆盖了其他文件或恢复了最终会话分支。输出列出跳过行和部分内容计数；无换行末行、超限行、找不到文件时显示明确缺口。JSONL 保留原文件顺序和消息父引用，未做分支重建。

本地位置和消息约定参考 [Anthropic 的 Claude Code 会话读取示例](https://platform.claude.com/cookbook/claude-agent-sdk-05-building-a-session-browser)。当前测试使用合成 JSONL，覆盖 CRLF、中文路径和文本、角色隔离、增量续读、缺失和异常来源、会话/项目错配；尚未在用户本机验证 VS Code 插件的实际保留范围或格式。

手动回顾使用 `session-review`、`session-review-prepare` 和 `session-review-withdraw`，调用见 [参考](../skills/gameplay-relay/references/session-review.md)。回顾从源文件开头读取有界快照，跨页核对，不以首屏结果批准写入；来源内容或 Memory 修订变化会使批准的计划失效。按主题和文本比较，异义、同义以及隐含更正仍需人工核对。补录沿用既有决定、待确认、授权和原子 append，撤回保存追加事件，不迁移数据格式。

后台调度、个人偏好和 Skill 自修改不在第二批范围内。
