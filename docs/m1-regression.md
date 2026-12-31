# M1 交接回归与性能复测

只使用本公开仓库和独立生成的 TEST ONLY 临时目录。两版 CLI 分别构建，基线固定为本仓库 `d5c405a`。不得把 Memory、会话、机器日志或验证记录提交到仓库。脚本只在系统临时目录初始化纸灯示例，结束后移除该次试验的目录。

## 本地构建和自动对照

以下示例使用 Bash，从目标分支工作树根目录执行。需要 Node.js 24 或更新版本。基线也可以使用已经独立核验的同一提交构建产物。

```sh
base="$(mktemp -d)"
git archive d5c405a | tar -x -C "$base"
(cd "$base" && npm ci && npm run build)
export RELAY_BASELINE_CLI="$base/dist/cli.js"
npm ci
npm run check
npm run check:skill
node scripts/bench-handoff.mjs 20
```

- S 有一个 CR、一个独立观察和一个当前任务。R 有两个 Feature，每个含两个 Module，另有 24 个 CR、128 条知识与两个任务。目标任务关联三个 CR。两种场景均保存独立观察并更新下一步。R 还写入状态和新问题。
- 每次重新注册并建库，建库不计时。两版顺序交替。基线按 ensure-ready、resume、records、两次 overview、questions、prepare、append、records、必要的 CR 回读、resume 进行。M1 按 ensure-ready、handoff context、prepare --preview-resume --out、append --verify 进行。只有输出通过状态与修订检查才计数，剔除 CLI 生成的时间和事件 ID 后要求两版有序事件深度相同。
- 报告 p50、p95、最大值、首次 CLI 总耗时、超参考时间次数、净持久化字节与每 2 ms 采样的临时空间峰值。短命文件可能被漏采。单列 UTF-8 输入 JSON、输出、内部准备文件和规范化参数字节。`elapsed_ms` 仅代表脚本路径，不能替代交互宿主。
- 回归套件另测跨页交付与长期清理。指定 RELAY_BASELINE_CLI 后，还会执行旧 CLI 对受保护流的实际拒读检查。Windows x64 的便携包构建和迁移测试需在相应环境单独执行。

## 宿主配对

```sh
node scripts/bench-handoff.mjs --host S 0.6.1
node scripts/bench-handoff.mjs --host S M1
node scripts/bench-handoff.mjs --host R 0.6.1
node scripts/bench-handoff.mjs --host R M1
```

每次命令等待宿主依据实际 revision 或 context_token 给出一行 prepare JSON。两侧均采用固定 CLI 编排，宿主自行生成输入，禁止用自动压测的生成函数代填。比较有序业务载荷的 payload_sha256，逐次保留 CLI 耗时、端到端耗时、输入、输出及内部文件字节。宿主自行生成量只计算给 prepare 的 JSON，旧版适配器固定生成的查询 JSON 在 input_bytes 内，需另外扣除。使用相同目标与事实。

1. 使用 fixture:lantern 的 seed 锚点和测试来源，写入 `probe-b`，归属 `rib-0`，事实为 `Edge closed`，观察时间为 `2025-02-01T00:00:00Z`，已实现未验证，不替换既有 State。
2. R 在其后写 `rib-0` 的 implemented 状态并以该事实为原因，随后在 `rib-1` 新建 `check-dye` 问题 `Which pigment?`，不阻塞操作。
3. 更新 `lamp` 的下一步为 `Measure the shade`，七类原因均为 `TEST ONLY reviewed`。

每场景运行 3 至 5 组，交替先后顺序。主要判断以两版端到端中位数的相对降幅至少 50%、常规调用至多 4 次及 AI 自写入参至少减少 70% 为准。另报逐对降幅中位数，20 秒和 60 秒作为参考。真实场景遇到失败和额外调用须如实计入，不能用脚本成功时间覆盖重试。
