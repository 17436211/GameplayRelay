# M2 复验负载

本脚本只在系统临时目录创建独立的 TEST ONLY 纸灯工坊。没有读取既有 Memory 的参数。每次结束后删除本次临时库。标准输出为 JSON Lines，请将原始测量记录保留在仓库外。运行环境为 Node.js 24 或更高版本。

## 复现

在 GameplayRelay 仓库根目录运行。使用同一台机器、同一 Node 进程顺序测试，关闭并行编译和其他压测。旧版本读取对应 Git 提交已纳入版本控制的 dist，当前分支先执行构建。

### Bash

```bash
base="$(mktemp -d)"
prior="$(mktemp -d)"
review="$(mktemp -d)"
git worktree add --detach "$base" d5c405a
git worktree add --detach "$prior" fe830f1
git worktree add --detach "$review" f61b09ab00d365ff4d1b4ed1fa716babd553108e
export RELAY_BASELINE_CLI="$base/dist/cli.js"
export RELAY_M1_CLI="$prior/dist/cli.js"
export RELAY_REVIEW_CLI="$review/dist/cli.js"
npm ci && npm run check && npm run check:skill
node scripts/bench-m2-review.mjs
node scripts/bench-handoff.mjs 20
git worktree remove "$review"
git worktree remove "$prior"
git worktree remove "$base"
```

### PowerShell

```powershell
$base = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$prior = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
$review = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
git worktree add --detach "$base" d5c405a
git worktree add --detach "$prior" fe830f1
git worktree add --detach "$review" f61b09ab00d365ff4d1b4ed1fa716babd553108e
$env:RELAY_BASELINE_CLI = Join-Path $base 'dist/cli.js'
$env:RELAY_M1_CLI = Join-Path $prior 'dist/cli.js'
$env:RELAY_REVIEW_CLI = Join-Path $review 'dist/cli.js'
npm ci
npm run check
npm run check:skill
node scripts/bench-m2-review.mjs
node scripts/bench-handoff.mjs 20
git worktree remove "$review"
git worktree remove "$prior"
git worktree remove "$base"
```

可传入单独的 `G` 或 `hot` 参数。默认依次输出 G、无维护热覆盖、低预算自动维护热覆盖。断言未通过时进程返回非零。输出中的 `original` 为 0.6.1，`before` 为 f61b09a，`after` 为当前构建。S/R 配对由独立的 [交接回归脚本](m1-regression.md) 测量。

对比本轮提交前的延迟时，可在相同机器上为 `7c2c14c` 单独建立工作树。使用上述三个相同基线和 Node 版本，分别在两个工作树中串行运行两条压测命令。比较各自的 `after` 与 `m2`。保留未取整的分位数、失败与重试信息，避免用整库增长代替单项存储降幅。

## G 稀疏更新

以 512 条各含 1,024 B 正文的知识、24 个 CR、两个任务和一条状态为初始库。后续每批更新一个知识正文，按 `((批号 - 1) × 73) % 512` 选择，100 批修改 100 个不同 ID。三个版本使用相同的虚构业务输入，无自动维护。按完整事件数组和全部 101 个有序逻辑索引的规范 JSON 摘要核对跨版本一致性。

- `appendMs` 为 Store.append 的耗时，包含写锁与事务。每次成功后依次测量 `discoveryMs`、`handoffMs` 和 `layeredMs`，分别对应 SQLite 存储的 queryDerivedIndex('discovery')、Store.handoff 和 Store.layered。0.6.1 缺少后两项，输出 null。每项计 100 个样本。
- `discovery.payloadBytes` 按摘要去重，仅统计初始修订之后新增的 Discovery 根、分桶及行对象的 JSON 字节。`totalBytes` 还包含新增对象的主键以及每批的根指针。两个口径均要求相对 0.6.1 降低至少 90%，按原始整数断言。`growthBytes` 为 memory.db 实际大小减去初始库大小，包含其他投影、历史和 SQLite 页分配。
- G 与热覆盖使用产品库的进程内接口。计时包含产品方法自身读取及校验，独立内容比对、临时目录初始化与采样 SQL 均放在计时区间外。p50 和 p95 采用升序排列后向上取整的秩，单位为毫秒，保留三位小数。此处无 CLI 冷启动或宿主输入耗时。

## 同一知识持续覆盖

一个 ID 的初始版本及 100 个新版本各含 19,968 B 的独立正文。对 f61b09a 和当前构建分别运行两次。第一轮不启用维护，第二轮从首次更新前开启维护，阈值为 1 个修订，每批上限 2 个修订单元和 64 个 blob，时间软预算 1 ms，保护最近两个修订。每次 append 的计时包含实际触发的自动维护。

- `samples` 在第 25、50、75、100 次自动处理结束后采集。`dbBytes` 是数据库文件大小，包含可复用的 `freePages` 个空闲页，其总字节数为 `freeBytes`。`full` 是仍保有投影的修订数，`progress` 是维护进度。`autoPruned` 与 `autoRemoved` 分别统计累计退役投影数和实际删除对象数。`quarterRemoved` 与样本中的 `appendMs` 只计最近 25 次，场景顶层的 `appendMs` 覆盖全部 100 次。
- 每次写入后登记该修订的历史映射摘要及各 ID 的叶对象摘要。采样时按摘要去重，只计仍在 blobs 表中的 JSON 载荷，包含已经退役但尚未清扫的对象。`mapBytes` 是历史映射字节，`leafBytes` 是全部历史叶载荷，`hotLeafBytes` 是热 ID 占用的子集。`historyBytes` 等于映射与全部叶载荷之和，不含摘要主键、SQLite 页和独立事件链。不会把历史降幅当作整库降幅。
- 未启用策略时 `catchup` 为 null。启用时，前 3 个采样点仅对关闭连接后的临时副本测追赶，避免中途清理影响连续写入。最后一个采样点对原测试库追赶。每次调用 runMaintenance 仍使用相同的低预算。记录达到 `completed` 的批次数、删除数及追赶后占用，最多运行 2,048 批。未完成时保留 `completed=false` 及实际进度。完成时核对索引和退役位置以及剩余的完整投影数。自动维护和手动追赶的删除量单独列出。
- 各采样点及追赶后逐版本核对正文。最终对第 1、50、100 批的原始请求执行 appendVerified，检查回执定点回读且无重复提交，另核对导出事件、审计行数、分层恢复和 SQLite 完整性。无维护时要求历史载荷和整库占用均低于复验前。低预算运行要求连续写入期间已有实际删除，且修复版每个采样点都能完成追赶。
