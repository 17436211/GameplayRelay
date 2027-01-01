# M3-A 复现与验收计划

`beef5bd` 已有条件签收。专项压测结束，下文保留历史测量方法。M3-B 的优先级、未完成项及重新启动性能排查的条件见 [M3 追踪](m3-plan.md)。

A1 增加[显式完整性检查](contracts.md)，A2 只测量。固定对照为 `f0d2578eb5780f56fe78c47697fe3c21c2c47e5c`。沿用 `memory-1.0.0 / sqlite-v2`。A3 复用同一套核对逻辑测量分步优化。所有夹具都从头生成，脚本不接受已有 Memory 或工作区路径。原始测量、故障记录与验收报告按[公开内容政策](public-content-policy.md)保存在仓库外。

## 重现 A1

使用 Node.js 24，按[M2 复验说明](m2-review-bench.md)挂载 `RELAY_BASELINE_CLI`、`RELAY_M1_CLI`、`RELAY_REVIEW_CLI` 三个历史构建。另将 `RELAY_M2_CLI` 指向独立导出的 M2 `dist/cli.js`，逐前缀编译和存储回读均以该版本为参照。执行 `npm ci && npm run check && npm run check:skill`。单独定位时可执行 `node --test --test-concurrency=1 tests/m3-integrity*.test.ts`。保留编译产物和源码的双入口测试。

- 在新建的 TEST ONLY 项目中分别损坏事件、checkpoint 及其之前的增量。另注入多个相互独立的错误映射，检查标准输出、退出状态、截断和未完成范围。比较检查前后文件并验证读事务钉住修订。
- 用历史上有效的映射替换当前指针，覆盖单摘要、逐版列表、等长错序及各写入口。复核旧整数组、混合表示与原请求回执。快速检查不具备深检的结论。
- 深检覆盖当前修订和与它相连的事件。其他分支、备份及已退役修订的投影不在此次结论内。出现失配先停止写入，保留原库及备份，在隔离副本复核。命令不执行修复。

## 在固定 M2 上复现 A2

以下为 Bash 示例。测试在独立进程中使用基线纳入版本管理的 `dist`。仅将测量脚本复制到临时导出目录。可在当前构建上重复同一命令组验证脚本兼容性。Windows 上可直接在对应导出目录用 Node 逐项执行。正式比较应使用相同 Node、操作系统、文件系统与 CPU 配额，串行交替重跑并保留失败数据。压力并行结果与独占串行结果分开。

```bash
set -eu
base="$(mktemp -d)"
out="$(mktemp -d)"
git archive f0d2578eb5780f56fe78c47697fe3c21c2c47e5c | tar -x -C "$base"
cp scripts/bench-m3-*.mjs "$base/scripts/"
# M2 本身没有深检。切换目录之前，指定已构建且支持深检的同一只读核验器。
export RELAY_INSPECT_CLI="$PWD/dist/cli.js"
test -f "$RELAY_INSPECT_CLI"
(
  cd "$base"
  for scenario in L10000 L5000 L2500 D62 D63 D0 D256 H5000; do
    mode=append
    case "$scenario" in L*) mode=all ;; esac
    node scripts/bench-m3-profile.mjs "$scenario" "$mode" 30 >"$out/$scenario.jsonl"
  done
  for load in G H; do
    for policy in off default low; do
      node scripts/bench-m3-long.mjs "$load" "$policy" 1000 >"$out/$load-$policy.jsonl"
      node scripts/bench-m3-long.mjs "$load" "$policy" 1000 --profile >"$out/$load-$policy-P.jsonl"
    done
  done
)
printf '%s\n' "$out"
```

### 单次追加

- L 固定 512 条知识，以步长 73 轮换更新，父流总事件数为 2,500、5,000、10,000。H5000 只覆盖一个 ID。L5000 与 D 使用相同事件顺序，改变分批方式。D62、D63、D0 的父修订数为 63、64、65，追加分别到达深度 63、新 checkpoint、深度 1。D256 为 257 个修订，深度同 D0。比较前检查父修订摘要。
- 四入口分别测单事件、10 事件、已预演的交接请求和单事件加回读。计时只覆盖进程内 `Store.append` 或 `appendVerified`，不含预演、CLI 启动、夹具准备和外部检查。自动维护关闭。每对从同一关闭的库复原，交替先后，核对修订、事件、回执和提交后的导出。每种组合预热 5 对、正式 30 对。短测不用于定门槛。
- `plainMs` 为无插桩耗时。脚本只在当前进程内为另一个模块图插入边界计时，不编辑 dist。函数锚点漂移、预期阶段缺失、分段求和偏差或业务断言失败即终止。`profiledMs` 只用于归因，单列相对偏差。总时长占比用各阶段累计耗时除以插桩总耗时。互斥阶段可按样本相加，禁止累加 p95 或把锁持有等重叠区间重复计入。
- `reconstruct` 包括取流、拼接、摘要验证和 JSON 解析。`compile` 覆盖重放及投影计算。`discovery` 包括父图核对、编码与保留根检查。`inherited` 为沿用对象核验，`commit` 仅表示 SQLite COMMIT。另列父映射、增量、checkpoint、记录、历史、发布、维护与回读等阶段。`peakRssBytes` 为进程累计高水位，含建库、预热与两个模块图，不能解释为单次追加增量。所有分位数使用升序向上取整秩。

### 连续写入

G 沿用 512 条知识，每批轮换覆盖 1,024 B 正文。H 每批覆盖同一 ID 的 19,968 B 正文。每轮从全新库连续写 1,000 批，第 500 批为中点。`off` 关闭维护。`default` 和 `low` 均保留最近两个修订，阈值、修订单元、blob 数和毫秒软预算依次为 8/24/128/40 与 1/2/64/1。

每 50 批记录追加耗时、峰值 RSS、checkpoint 样本、`full` 未退役投影、`eligible` 扣除保护后的可退役数、`unindexed` 未索引尾部、文件字节和空闲页。关闭策略时的 `eligible` 按相同保护条件假设计算。`elapsed_ms` 是维护自己上报的向上取整耗时，含低于阈值的检查。另报超预算次数、工作单元和实际回收。`--profile` 单独跑一条曲线，只用于分析各阶段，不能替代无插桩结果。

每 250 批从已关闭的库建立独立副本，写入曲线结束后用原策略逐个追赶。每副本的追赶上限为 `4 × 批号 + 100 + 4 × ceil(起始 blob 数 / min(16, max_blobs))`。连续 32 次观察不到水位、探测游标或删除进展时标记 `no_progress`，有进展但触顶为 `limit_with_progress`。未完成以非零退出。追赶不得产生业务提交，结束时核对剩余完整投影、进度、首中末回执、导出、分层恢复、审计计数、SQLite 完整性、业务深检和保留修订的物理对象。区分可复用空闲页与操作系统可见的文件缩减。

## A3 同机对照

先导出固定 M2 和 A1，使用同一组修正过的脚本，分别运行 A1 对 M2 及候选对 M2。独占串行执行，固定 Node 版本、磁盘文件系统和耐久配置。不同环境分别报告，内存盘与并行运行仅用于定位。下例中的 `base` 指向上面的独立导出。需要让旧构建运行长跑时，将 `RELAY_INSPECT_CLI` 指向有深检能力的同一构建，只用于计时之外的只读验证。

```bash
export RELAY_COMPARE_CLI="$base/dist/cli.js"
node scripts/bench-m3-profile.mjs L10000 append,guard 30
node scripts/bench-m3-profile.mjs H5000 append 30
node scripts/bench-m3-profile.mjs L2500 append 30
node scripts/bench-m3-profile.mjs Gall append 24
node scripts/bench-handoff.mjs --compare 20
node scripts/bench-m3-read.mjs
unset RELAY_COMPARE_CLI
node scripts/bench-m3-long.mjs G low 1000
node scripts/bench-m3-long.mjs H low 1000
node scripts/bench-m3-long.mjs H default 1000
```

对照模式的 `plain` 为参照，`timed` 为候选，两边均无插桩。用 `RELAY_COMPARE_CLI` 指定参照，不能与候选指向同一构建。每侧计时结束后、恢复夹具前，以独立计算的摘要和编译结果核对实际修订、父修订、事件数、规范字节、回执计数与身份、导出和 Discovery 全读。失败保留路由、序号和侧别。G 四档共用轮换计划，分别预置 0、100、400、1,000 批，每档预热 2 对再正式测 24 对。S 和 R 按相同四次 CLI 调用核对业务结果。独立全读固定同一已关闭写连接的 512 条知识夹具，预热 10 对、正式 100 对，每次校验完整结果，另核对文件未变。与追加后核验中的读耗时分列，保留后者的 GC 和缓存噪声。RSS 造数与预热高水位、正式计时阶段采样分列，单进程共享堆，采样不能解释为单次增量。

### 定向复验

下列实验均从测试脚本现场造数，不传入已有库路径。在仓库根目录选定同一深检构建，并记录对照与候选提交 SHA。每次将输出按名称分别保存为 JSONL，不按耗时筛选样本。`--compare` 要求两份真实路径和编译代码都不同，输出按文件名排序的 dist JS 摘要。`--control` 显式使用同一份构建。

```bash
export RELAY_INSPECT_CLI="$PWD/dist/cli.js"
node scripts/bench-handoff.mjs --control 8 --profile R
export RELAY_COMPARE_CLI="$base/dist/cli.js"
node scripts/bench-handoff.mjs --compare 20
node scripts/bench-handoff.mjs --compare 20 --profile R
node scripts/bench-m3-profile.mjs G400 append 24
node scripts/bench-m3-profile.mjs Gall append 24
node scripts/bench-m3-profile.mjs G400 append 24 --io
node scripts/bench-m3-profile.mjs L10000 append 1 --inherited
node scripts/bench-m3-read.mjs
RELAY_DISCOVERY_PATH=direct node scripts/bench-m3-profile.mjs H5000 append 30
RELAY_DISCOVERY_PATH=mixed node scripts/bench-m3-profile.mjs H5000 append 30
unset RELAY_COMPARE_CLI
node scripts/bench-m3-long.mjs G low 250 --maintenance-profile
node scripts/bench-m3-long.mjs H default 1000 --maintenance-profile
```

- 四调用控制组使用同一次调用的单调时钟时间戳。`startup_ms` 包含进程创建、探针和模块导入，`run_ms` 为 CLI 业务入口，`output_ms` 截止到 stdout 写入回调，`close_ms` 包含结束标记和剩余管道关闭。保留 `first`、`i`、`side` 和 `per_call`。按同一条样本聚合，不能用两组分位数之差推算某一阶段。`--profile` 数据仅用于定位。
- 独立全读固定同一修订。`direct` 在追加后立即读取，`mixed` 先核对实际修订、回执和导出，再读取。两者都在复原前完成全量正文和 Discovery 对照。不可将多个实验合并推断 GC 因果。
- `--io` 仅用于 G0 或独立 G400 的配对追加。在实际写连接上断言 DELETE/FULL，记录 COMMIT、提交前 journal 长度、库文件净增长、与父快照逐字节不同的页、dbstat 归属及新增 blob 载荷。缺少 dbstat 时只标识根页，其余标记为未分类。字节不同页不等于 OS 写页，journal 长度不等于总写入字节。同步耗时、写次数、重复写页等需独立的操作系统跟踪，底层介质实际写入量需要设备层测量。参见 [Windows 测量与离线核验](m3-win-io.md)。
- `--inherited` 在真实写事务通过产品校验后，以同一个 L10000 去重引用集合、同一预热连接，对 UDF、流式逐行和按 rowid 读取各测 128 和 512 个一批。两轮预热后轮换 24 轮。实验先对缺失和篡改注入故障，再记录逐轮耗时与 RSS。不得使用带此探针的追加耗时作为验收值。
- 长跑在第一次写入前独立复制预期事件，结束及每份追赶副本逐项比对导出。`inventory` 将原始事件与保护视图、仅待退役视图引用、已孤立对象互斥计数，另列实际删除数、空闲页及文件字节。`--maintenance-profile` 为单独归因，输出首个未中断单元的类型、开始前耗时和单元耗时，另测事件流验证、修订引用、事件和视图保护证明及提交。证明耗时属于单元内部，不重复相加。

### 正确性边界

- 交接摘要在授权和前置条件的原有校验位置计算。分块证明已验证的原始事件前缀等于规范编码，无法证明则回退原算法。候选使用原始增量，正式修订使用编译后的事件。
- 同一知识的普通单次新增版本才有资格复用历史列表。按下标批量读取每个物理叶子，核对摘要和全量重放的规范内容。换版、混合事件及旧整数组保留通用编码路径。
- 仍全量重放。仅对私有的历史事件避免复制不可变版本，公共编译与调用者输入仍隔离。按原次序校验事件片段和整流摘要，在约束检查后续算修订摘要。
- 策略的时限与数量上限保持不变。积压时提高退役机会并保证周期性清扫。追赶的每个扫描对象都计入原预算，每组最多独立核实 16 个候选。空闲页仅提示复核，不改动数据库物理布局。

## 后续评审边界

- 相对 M2 的下降目标为 L10000 普通追加 p50/p95 20%/15%、交接 15%/10%、H5000 p50 25%、长跑 H 末 50 批 p95 15%。G/H 低预算在 500/1,000 批的积压与独立追赶批次各降 30%，原为零则保持零。常规路径 p50/p95 回退上限为 5%/10%。单列 checkpoint、维护实际超时分布和默认策略积压，不通过放宽软时限、增加单批预算或削弱校验获得收益。
- G400 p50 降 ≥20% 的历史目标未达到，转为长期观察，不再作为签收门槛。现有脚本在每侧开始前复原快照。后续区分原样复原、复原后计时外预同步、连续追加三组，分别注明刷盘位置和实际修订序号，不合并统计。
- M3-B 首批进入实现。`discover` 轻量参数 `--query`、可选 `--kinds` 和 `--limit` 与 `--input` 互斥，保持预算及分页语义。`draft --out` 必须拒绝 Memory 及路径别名，不增加默认四调用步骤。保留 token、预演、授权原话与未确认不写入规则。精简 Skill 至 8 KiB 以内仍须说明提交后回读失败与禁止盲重试。
- 审阅按固定修订和游标由只读逻辑确定分簇，每页至多五簇。先回读原文证据，只提交明确批准且依赖闭合的白名单动作。`retire_memory` 等仅供人工审阅，禁止自动合并、退役或裁决。
- CLI 确定性集至少 160 例。真实宿主另行报备正常、可修复错误和安全边界三个分层的配对抽样。与 M2 同模型、同会话输入、同初始库及权限，比较首调正确成功、一轮自愈、重试与调用、端到端时间和可得的非缓存输入、缓存读取、输出 Token。缺测单列，字节不折算 Token 或费用。长会话预先冻结全轮变化集，覆盖早期确认后续讨论、既有和新增 CR、歧义指代、旧证据与未验证项。漏记、误记、换版或证据错误计失败，安全违规必须为零。脚本结果不能代替真实宿主。
