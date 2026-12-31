# M2 discovery 存储原型复现

使用 Node.js 24 或更新版本，在本仓库根目录运行。当前分支和 v0.6.1（`d5c405a`）均已跟踪 dist。仅使用独立的 TEST ONLY 临时库，不传入已有 Memory。脚本只比较存储布局，不更改产品读写格式。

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

## 检查输出

成功时输出 4 行 JSON。每组从 128 条知识、24 个 CR、两个任务和一个观察开始，追加 20 次。short 切换正文长度，addState 控制每轮是否在更新任务之外增加一条状态。脚本验证两版投影一致、三种布局的每个修订均能完整重建，且新增行数符合实际变化。任何断言失败时进程返回非零。

- `whole` 保存整份 discovery，`split` 复用独立行并保存有序摘要表，`buckets` 按记录 ID 的摘要首位分成 16 组并复用未变的组。
- `payloadGrowth` 统计种子之后新增的 JSON 字节，`blobFileGrowth` 统计独立 SQLite 对象表文件的增长。修订根指针保留在内存中。
- `bucketFileDrop` 比较分组布局和整份布局的对象表文件增长。完整产品数据库的增长另见 `baselineDbGrowth` 与 `m1DbGrowth`。本实验不验证产品迁移、历史回收或读取耗时。
