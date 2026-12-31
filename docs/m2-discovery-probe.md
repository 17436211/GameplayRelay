# M2 discovery 存储对照与验收

使用 Node.js 24 或更新版本，在本仓库根目录运行。分别使用当前构建和 v0.6.1（`d5c405a`）的 dist。源码有变动时先执行 `npm ci` 和 `npm run build`。脚本只创建独立的 TEST ONLY 临时库，不传入已有 Memory。

## PowerShell

```powershell
$base = Join-Path ([System.IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
git worktree add --detach "$base" d5c405a
$env:RELAY_BASELINE_CLI = Join-Path $base 'dist/cli.js'
node scripts/discovery-probe.mjs
```

## Bash

```bash
base="$(mktemp -d)"
git worktree add --detach "$base" d5c405a
export RELAY_BASELINE_CLI="$base/dist/cli.js"
node scripts/discovery-probe.mjs
```

完成后可用 `git worktree remove "$base"` 移除本次基线工作树。脚本从 RELAY_BASELINE_CLI 同目录加载 0.6.1 的 Store，缺少基线或误用当前版本均会失败。

## 产品存储格式

每个修订的 `derived_map_json.discovery` 指向独立的 `discovery-v1` 根。根包含项目、索引版本、行数和 16 个分组的摘要。记录 ID 的规范 JSON 经 SHA-256 计算后，首个十六进制位决定分组。各组按 ID 顺序保存行摘要，行内容相同即可跨修订复用。只改一行时，通常新增一行、一个分组和一个根。

读取时仍支持旧版单块索引。新格式重建时检查项目、摘要、分组、顺序、行数和记录字段，并按原索引顺序返回。单个新对象最多 8 MiB，每份索引最多 200,000 行，全部行的 JSON 合计最多 256 MiB。历史清理按保留修订的根和分组枚举引用，无须加载各行正文，也无须沿用前一修订的索引。

## 产品库验证

同一批虚构事件分别写入两个版本的产品数据库。每组从 128 条知识、24 个 CR、两个任务和一个观察开始，追加 20 次。short 切换正文长度，addState 控制每轮是否在更新任务之外增加一条状态。脚本逐修订从各自的 `derived_map_json.discovery` 读取并校验对象，将两版完整索引按相同顺序逐字段比较。成功时输出四行 JSON。任一断言失败，进程返回非零。

`product.baseline` 和 `product.m2` 分别统计两个产品库中 discovery 的实际新增逻辑字节。初始修订的对象不计入增长，跨修订复用的同一对象只算一次。未启用自动维护，避免回收改变观察窗口。

| 字段 | 口径 |
|---|---|
| payloadBytes | 本轮新增的 discovery 根、分组和行对象的 UTF-8 JSON 字节总数 |
| keyBytes | 对应新增对象的主键文本字节数 |
| pointerBytes | 每个新增修订持有的 discovery 根摘要字节数 |
| totalBytes | 以上三项之和，不含 SQLite 页、内部索引及其他投影 |
| objects | 新增 discovery 对象数 |

每组均要求 `product.payloadDrop` 和 `product.storageDrop` 至少为 90%，分别对应 payloadBytes 和 totalBytes 的相对降幅。输出百分数保留两位小数，断言使用原始整数。完整产品数据库文件的净增长另列为 `baselineDbGrowth` 和 `m2DbGrowth`。它们受其他投影、事件、审计、空闲页和 SQLite 页分配影响。不能将 discovery 降幅套用于整库。`moduleBytes` 是去重后的模块新增 JSON 载荷字节数，两版须相等。

## 模块是否继续拆分

M2 保留按模块去重的存储。脚本的 `modules` 字段在内存中模拟将每个模块的顶层数组改为有序的记录摘要列表，并核对每个模块能按原顺序还原。两种布局均计入新增对象的 JSON 和主键字节，排除相同的修订映射开销及 SQLite 页分配。

仅更新任务时，两种布局均新增 0 B。连续向同一模块添加状态时，比较 `wholeBytes` 与 `splitBytes` 可以观察拆分的收益和新增对象数。拆分后读取单个模块也要解析多条记录。常规交接可以直接复用原模块，当前决定暂缓引入另一套对象图、清理和迁移逻辑。若单一大模块的高频状态写入成为主要负载，应复测此场景的实际文件增长、读取延迟和清理成本。

## 布局对照

脚本另用三个独立 SQLite 文件保留启动阶段的对照实验。每个文件只有 blobs 表，修订根指针留在内存中。

- `whole` 保存整份 discovery，`split` 复用独立行并保存有序摘要表，`buckets` 按记录 ID 的摘要首位分成 16 组并复用未变的组。
- `payloadGrowth` 为初始修订之后新增的 JSON 字节，`blobFileGrowth` 为独立 SQLite 文件的增长。三种布局都校验每个修订能完整重建。行去重方案还核对新增行数符合实际变化。
- `bucketFileDrop` 仅比较两种独立实验文件。产品验收使用上面的 product 字段。迁移、历史回收及读取耗时需要单独回归。
