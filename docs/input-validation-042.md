# 0.4.2 授权输入与字段定位复验

本次只交付源码与文档修复，不构建 ZIP。CLI 为 0.4.2；投影与最低兼容入口保持 memory-0.4.1 / CLI 0.4.1，已有 0.4.1 Memory 无需再迁移。

## 修复与验收条件

| 范围 | 必须满足 | 回归依据 |
|---|---|---|
| 授权入口一致性 | 所有 authorization 入口可从真实 source_ref.quote 补齐缺省 user_text；准备文件、审计及管理回执保留完整字段 | authorization-input；session-review |
| 授权边界 | 显式不一致、错误 action/project、缺少引文仍拒绝；保留首尾空白、换行与 Unicode；调用者输入不被改写 | authorization-input |
| 幂等 | 同一 append 的短写/完整授权等价，不重复提交；升级回执可重试 | authorization-input |
| 独立审阅 | promote 顶层 review.user_text 仍必填；历史文本不能因省略重复字段而授权自己的补录 | authorization-input；session-review |
| 字段定位 | symbol 缺失/null/空白/非文本在知识、决定与任务的混合批次中定位到具体变更、引用下标和记录 ID | validation-paths：30 种组合 |
| 直接调用 | append 的路径使用完整流绝对事件下标；编译后 CLI 输出相同结构化字段，退出 1 | validation-paths |
| 其他基线错误 | scope 冲突、错误哈希/时间及不可读文件均定位字段；失败不提交有效前缀、不切换 CURRENT | validation-paths |
| 文档一致性 | cli.md / contracts.md 同步入口、授权、恢复预算、完成交接、跨格式替代、文件引用和错误示例；continuity/SKILL 无旧限制 | JSON 示例解析；check:skill；人工对照实现 |
| 原有能力 | 迁移、旧客户端防护、并发、容量、需求/实测证据和 A→B→C 接续回归继续通过 | npm run check |

## 已执行

- Linux / Node 24：`npm run check`，175 项中 174 通过、0 失败、1 跳过。跳过项是尚未构建便携包的安装验收，符合本次不打包要求。
- `npm run check:skill`：结构和引用检查通过。
- 新增授权测试最终合成数据版本：4/4 通过。
- cli.md 与 contracts.md 中全部 JSON 示例可解析。

Windows 的实际运行结果以对应 PR 的 Continuity acceptance 检查为准；PR 工作流默认不运行打包、包验收或上传包产物。今后需要打包时，手动运行该工作流并明确选择 package_portable。上述自动化均使用合成项目与临时存储，不替代真实 UE/PIE 验证，也不读写用户正式 Memory。
