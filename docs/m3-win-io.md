# Windows G400 事务写入归因

仅限独立的 TEST ONLY Windows 环境，使用同机 M2 与候选构建。先按[串行对照说明](m3-profiling.md)留存无探针样本。以下实验单独执行，保留 `DELETE` 和 `synchronous=FULL`。跟踪开销会改变测量结果，不能把本组时间混入正式验收。

## 隔离与采样

1. 使用单独的测试账户或虚拟机，关闭无关应用与其他 Node 进程。确认目录为本次全新创建、无真实项目和 Memory。安装或运行采集器需要本机授权。工具不可用时标明缺测，不从库文件大小倒推写入次数。
2. 在候选构建的仓库根目录用 PowerShell 设置本轮独立临时根目录。仅将 `RELAY_COMPARE_CLI` 指向已核对的固定 M2 `dist\cli.js`。使用两个不同的构建目录。

```powershell
$lab = Join-Path $env:TEMP ("relay-TEST-ONLY-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $lab
$env:TEMP = $lab
$env:TMP = $lab
$env:RELAY_COMPARE_CLI = "<M2>\dist\cli.js"
Remove-Item Env:RELAY_DISCOVERY_PATH -ErrorAction SilentlyContinue
Join-Path $lab "relay-test-only-profile-"
Get-Date -Format "yyyy-MM-dd zzz"
```

3. 采集前先停止 Process Monitor 抓取并清空旧视图。仅启用文件系统事件，开启丢弃过滤掉的事件（Drop Filtered Events）。预设以下交集。若本机不能在采集时限定范围，停止实验，不导出全机跟踪。

   - Process Name 等于 `node.exe`。
   - Path 以刚输出的完整临时根路径加 `\relay-test-only-profile-` 开头。
   - Operation 仅含 `WriteFile` 与 `FlushBuffersFile`。保留失败结果。

4. 切换到英文列标题，选中 `Time of Day`、`Duration`、`PID`、`Path`、`Operation`、`Result`、`Detail`。使用事件开始的本地时钟和以秒为单位的小数时长。确认一天内完成采集，期间不跨午夜、不切换时区或夏令时，不调整系统时钟。开启抓取，单独执行以下命令，结束后立即停止。使用 cmd 重定向让 Node 的 UTF-8 输出保持原样。

```powershell
cmd /d /c 'node scripts/bench-m3-profile.mjs G400 append 24 --io > "%TEMP%\g400.jsonl"'
if ($LASTEXITCODE -ne 0) { throw "Discard incomplete run" }
```

5. 查看 `g400.jsonl` 的 `type=io` 标记，在刚采集的独立测试视图中进一步限定对应的 PID 和两个确切绝对路径，即 `dbPath` 和 `dbPath` 加 `-journal`。确保显示行都在本次 TEST ONLY 目录中。只导出当前显示行到 `$lab\procmon.csv`。记录丢失事件数，丢失、分页遗漏或采集被中断都应重测。不要提交 PML、机器路径、原始日志或任意实际库。

## 离线分析

CSV 需要 UTF-8 编码，可带 BOM。用逗号分栏，每条记录占一行。其他编码应先按本机已知源编码无损转换。时钟支持 `18:00:00.1234567` 或 `6:00:00.1234567 PM`，要求 3～9 位小数。时长需要十进制秒数。写入详情应以 `Offset: 4,096, Length: 8,192` 这样的十进制字段开始。其他格式须复核后重新导出。

以下日期和 UTC 偏移仅为示例，应替换为采集时的本地日期和实际偏移。分析程序只读标记与 CSV，不打开其中的库路径。每次解析一个完整的 G400 或 G0 夹具，不拼接不同进程或多天文件。

```powershell
cmd /d /c 'node scripts/bench-m3-win-io.mjs "%TEMP%\g400.jsonl" "%TEMP%\procmon.csv" --utc-offset +08:00 --date 2027-01-01 > "%TEMP%\observed.jsonl"'
$LASTEXITCODE
```

每个 `win-io` 行对应一次提交。使用 `i` 和 `side` 与原始标记关联，负序号为预热。只接受相同 PID、合成数据库及 journal 路径、独立的追加时段。复原和造数使用相同文件名，必须排除计时窗外的操作。原标记在两侧留出间隔，分析器遇到距离追加时段边界 1 ms 以内的事件或跨边界事件即拒绝归因。若系统时钟粒度或对时误差超过该范围，需另行校准后再判读。

| 输出 | 解释 |
|---|---|
| `events` | 保留命中行号、操作、文件类别、开始时刻、时长、结果，以及成功写入的偏移与长度。不转发路径、命令行或无关详情 |
| `logicalGrowth` / `changedPageCount` | 库文件长度变化及字节内容不同的页数。同一次写回原值可能不改变页内容 |
| `newPayloadBytes` / `journalBeforeCommit` | 新增 blob 正文字节及 SQL COMMIT 调用前 journal 文件长度。索引和各映射归属另查对应标记的 `owners`、`dbstat` 与 `newPayloads` |
| `writeCalls` / `writeBytes` / `writeMs` | 成功写请求数、含重复的请求字节与累计耗时，分别按 db 和 journal 记录 |
| `uniqueBytes` / `repeatBytes` / `maxWriteEnd` | 写区间并集长度、重复写字节、最大偏移加长度。最高写入位置不能当作实际文件长度 |
| `uniquePageCount` | 写区间覆盖的不同页数，按库页大小分块。journal 包含头和校验字段，其块数不代表回滚的 SQLite 数据页数 |
| `flushCalls` / `flushMs` | 成功的 FlushBuffersFile 请求数和耗时合计。可能有重叠，不能等同于提交墙钟时间 |
| `commitMs` / `commitFlushMs` / `uncertainFlushMs` | 单调时钟测得的 SQL COMMIT、完整落在 COMMIT 内部的同步耗时，以及触及其边界或 1 ms 误差区的同步耗时。后者单列，不能硬分配给 COMMIT |

退出 1 表示格式、标记或时间归属不可信。退出 2 表示缺少任一文件的成功写入或同步、出现失败请求，或存在无对应写入的变化页，保留观测行和缺口。退出 0 仅表示这些必要检查通过。工具本身无法证明采集没有丢失，`captureLossVerified` 始终为 false。物理介质写入量保留为空。操作系统可能合并、缓存、拆分或延迟写入，仅凭此报告不能断言 Windows 同步已达物理极限。

同一序号内比较逻辑变化、有效载荷、数据库与 journal 的实际请求字节和同步耗时，按 M2、候选及执行顺序分层。请求字节除以新增有效载荷可提示写放大。保留每个慢样本，禁止相减独立分位数推导阶段耗时。需要物理层结论时，另请获授权的 Windows 评审环境提供同一测试卷的设备层证据。
