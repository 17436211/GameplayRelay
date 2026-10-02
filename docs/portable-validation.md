# GameplayRelay v0.1 Windows 便携交付验证

日期：2026-10-02（Asia/Shanghai）。

## 交付结论

已提供 Windows x64 便携包，包含 Node.js v24.19.0、完整运行时许可、CLI、CMD/PowerShell 启动器及配套 Skill。目标机器无需另行安装 Node、npm、Python 或 TypeScript。解压后可通过 `relay.cmd` 使用；作为 Skill 安装时必须保留整个 `gameplay-relay/` 目录。

产物：`release/GameplayRelay-0.1.0-win-x64.zip`，34,740,628 bytes。已解压目录为 `release/gameplay-relay/`。

SHA-256：

```text
effb34ed6cbc93613eb8ae4d7673b0204b56115613f2decd90f69940b8a63796
```

同目录提供 `.zip.sha256` 文件。包内 `manifest.json` 记录 24 个内容文件的大小和 SHA-256，`scripts/verify-package.mjs` 可验证完整性；校验摘要本身不提供发布者身份认证。

## 已执行验证

| 检查 | 结果与边界 |
|---|---|
| TypeScript 类型检查、Skill 结构检查 | 本轮修改后通过 |
| 真实 ZIP 解压与搬移 | 将发布 ZIP 解压至新的临时目录，再改为含中文、空格的路径运行，通过 |
| 无系统运行时环境 | PATH 仅保留 Windows 系统目录，确认找不到 node、npm、python、python3；另将 Node 覆盖路径设为无效值，仍由包内 Node 成功运行 |
| CLI 与 CMD 启动器 | 版本、帮助、错误退出码及参数传递通过 |
| 完整业务流程 | 包内 Node 和 CMD 两个入口均通过 register → write → build → get-history；项目自动识别和中文、空格参数通过 |
| 只读边界 | build 与 get-history 前后 Memory 文件内容及修改时间不变 |
| Skill 搬移 | 包根 Skill 的本地引用均可解析到随包文件；可从自身位置找到 CLI 和 Node |
| 包完整性 | 24 个内容文件校验通过；修改文件被拒绝，恢复后再次通过 |
| 重复构建 | 再次构建成功，24 个内容文件摘要与前一构建一致；创建时间和 ZIP 容器摘要可随构建变化 |
| 便携测试统计 | 10 个测试节点，8 通过、0 失败、2 跳过；计数包含父测试节点 |
| PowerShell 5.1 | 两项 `.ps1` 测试因本机脚本执行策略明确跳过，未修改或绕过策略；CMD 入口已通过上述流程 |

以上为本机隔离 PATH 的验证，未在另一台全新机器或虚拟机上实测。核心实现此前通过 59/59 自动测试及 8/8 真实候选离线重放，详见 [初次实现报告](implementation-status.md)；不将此前结果表述为本轮重跑。

## 使用与迁移范围

在解压后的 `gameplay-relay` 目录运行：

```powershell
.\relay.cmd --version
.\relay.cmd --help
.\runtime\node.exe .\scripts\verify-package.mjs
```

完整用法和 Skill 安装方式见 [便携使用说明](portable-README.md)。当前随包运行时仅支持 Windows x64，尚未交付 Linux、macOS 或 Windows ARM64 原生运行时包。

产品目录可整体搬移。已有 Memory 的工作区绑定、来源路径及访问权限需要在新环境另外核对，不自动重写。Memory 位置仍需显式提供，且必须与项目代码工作区互不包含。

发布包仅携带合成示例，不含真实 UE 项目资料、真实 Memory 或开发依赖。本轮未安装全局 Skill、修改 PATH/执行策略，也未改动 UE 项目或正式 Memory。

## 文件变更

- 新增：`relay.cmd`、`scripts/package-portable.mjs`、`scripts/verify-package.mjs`、`tests/portable.test.ts`、`docs/portable-README.md`、`docs/portable-validation.md`。
- 修改：`relay.ps1`、`package.json`、`.gitignore`、`README.md`、`docs/implementation-status.md`、`docs/design.md`、`docs/contracts.md`、`skills/gameplay-relay/SKILL.md`、`skills/gameplay-relay/references/cli.md`。
- 生成：`release/gameplay-relay/`、发布 ZIP 及其 SHA-256 文件；构建时重新生成 `dist/`。`release/` 已加入 Git 忽略。

打包采用明确的文件清单；重复构建会先核对旧发布目录，若发现新增文件或修改则拒绝覆盖，避免删除用户放入的资料。
