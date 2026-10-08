# GameplayRelay v0.2 第一批验证记录

日期：2026-10-08（Asia/Shanghai）。基线：main 417d50e。隔离合成数据；没有读取或改写用户正式 Memory，也没有执行 UE 业务验收。

## 已实现

- append：只提交新增事件，写锁内合并旧流，CAS 修订检查、授权/事件校验、原子发布。请求 ID 与规范化请求摘要支持提交结果不确定时的原样重试；未提交 audit 不会被当作成功。
- inspect / export --out：有界当前记录与文件输出，完整流不默认进入 stdout/Agent。
- Query 0.3：本轮明确选择 Feature/Module/当前 CR；来源结构、项目、修订、作用域、active 索引校验；候选有界翻页；单字与重叠词命中诊断。Query 0.2 保持兼容。
- 请求/累计流/磁盘文件容量分别约束并统一错误说明；大于旧 CLI 8 MiB 的存量可追加，32 MiB canonical 边界可重新打开，超限保留旧 CURRENT。
- 自动兼容检查：Memory 0.1 直接使用，未知 schema 拒绝。原 CR ID、来源和替代关系保留，历史默认不加载。

## 本轮实际执行

环境：Linux，Node.js v24.19.0。

| 检查 | 结果 |
|---|---|
| npm ci --ignore-scripts | 通过，无运行时新增第三方依赖 |
| npm run check（类型检查、重新生成 dist、全部测试） | 76 个测试节点，75 通过、0 失败、1 跳过 |
| Windows 便携集成 | 父节点因非 Windows 跳过；未将子项计为通过 |
| npm run check:skill | 结构与本地引用检查通过；不是新增独立 Agent 行为评测 |
| npm run demo | 编译版在隔离数据上恢复 layout-v2，ready |
| 编译版 CLI 示例 | query-selected 与 append-progress 实际执行通过，failed 保留为 verification_failed |
| git diff --check | 通过 |

新增验证包括：State/Decision/CodePointer 新增、旧事件 canonical 前缀不变、锁/并发冲突、重复请求与请求 ID 复用拒绝、提交前中断与孤立 audit、明确选择消歧、过期修订/失效 CR/作用域冲突、Feature/Module/CR 翻页、游标绑定、8 MiB 以上完整流与小请求追加、32 MiB 边界、旧 v0.1 生成修订原样继续使用、失败证据及需求替代不继承旧证据。

旧格式回归 fixture 由修改前的 v0.1.0 dist 生成，保留合成事件、Manifest、Module、历史文件与来源；没有用本轮新版编译器重生成 fixture 来冒充升级测试。

## 交付边界

v0.2 dist 与打包脚本已同步；本轮未生成或实测 Windows v0.2 ZIP。v0.1 Windows 验证是历史记录，见 [原报告](portable-validation.md)，不能当作新版验证。

时间模型、项目重绑定/解除注册、格式迁移与回滚、CodePointer 独立退役等仅提供 [第二批设计](upgrade-design.md)，尚未实现。自动兼容检查不等于已提供自动迁移。真实任务路由命中率、持续数周的记忆准确率、硬件断电可靠性与 UE 验收未在本轮验证。
