# 升级兼容与项目管理（第二批已实现）

## 1.0 M2 升级与回滚

先更新所有 CLI 和 Skill 入口，核对 `compatibility.target_projection` 为 `memory-1.0.0`。M1 与 M2 的 CLI 版本号相同。`CURRENT` 仍用 `sqlite:memory-0.6.0` 识别 SQLite 存储，实际布局由库内 `storage_format` 和当前修订的投影版本共同确定。旧版 `sqlite-v1` 支持读取和已提交请求的原样重试。准备或执行新写入前需授权迁移。新建库直接用 `sqlite-v2`。

早期 M2 的 `sqlite-v2` 整数组历史可直接读取。变更某条记录后，该记录的多版本历史改用有序摘要列表，未变更记录继续使用原引用。首次新提交或维护会在同一事务内扩展旧维护进度表，阻止旧清扫器按旧布局启动。版本号和 `target_projection` 不能区分两个 M2 构建，请同步更新所有入口。`compatibility.supported_history_refs` 表示本 CLI 能读取的历史引用形式，`array_checksum` 对应整数组摘要，`version_checksums` 对应有序版本摘要列表。它不检测本地数据是否已经采用列表。早期构建缺少该字段，需另核对提交号。`f61b09a` 不支持列表，`7c2c14c` 已支持。需要回到旧构建时，应在首次写入前另存完整备份，并保留及审阅之后的业务写入。

`upgrade-plan` 固定基础修订、目标修订和运行入口。`upgrade` 校验旧库并保留升级回执。SQLite 到 SQLite 的升级原样保留业务事件，重建并核对新投影，将格式切换、当前修订切换和维护缓存重置放进同一事务。提交前中断仍能读取旧库。提交后丢失响应可原样重试。旧文件库沿用分阶段建库、校验和原子切换流程。

旧 CLI 在新库上可能返回 `CORRUPT_STORE` 和 `Unsupported SQLite store format.`。先检查所用构建，禁止手改标记。旧 M1 的手动维护会绕过格式检查，因此 v2 预置带布局列的进度表，旧的定长插入在扫描前即失败。请勿混用两个版本。

无新增业务写入时，`rollback-upgrade` 核对前后事件、备份和当前修订后恢复旧格式，暂停自动升级。回到 v1 会清空 v2 的可重建视图并保留迁移事件链与回执，再次升级会重建这些视图。一旦写入新业务，直接回滚返回 `ROLLBACK_HAS_NEW_WRITES`，应保留新库并另行审阅后续变更。维护和压缩不缩短此窗口。

## 1.0 M1 兼容窗口（历史）

M1 保持 schema 0.3、SQLite 哨兵及 memory-0.6.0 投影。旧文件库仍需走现有 upgrade-plan 与授权升级。新 CLI 读取旧基线，缺少工作区身份证明且发现重绑定时返回 origin_unknown。首次写入带身份的 code_refs 之前自动追加 minimum_cli_version=1.0.0 的 compatibility_guard。旧版严格白名单入口会拒绝读取受保护的流。启用前更新所有入口，保留备份。不能删除保护事件强行降级。

升级后尚无新增业务写入时沿用原回滚检查。新增写入后拒绝会丢失业务事件的回滚，保留当前库和升级备份。恢复旧备份需要单独保存和审阅新增事件。自动维护保留备份两端、回执所需事件以及兼容目录，不执行 VACUUM。手动 compact-plan 的 --no-vacuum 必须与 compact 一致。逻辑清理成功后若收缩失败，先重新计划。日常维护授权不包含清理旧目录的权限。以下为历史方案。

产品 v0.2.2；支持读取/写入 Memory 0.1、0.2，Query 0.2/0.3 保持兼容。Memory 0.2 的编译规则版本为 `memory-0.2.1`，旧 memory-0.2.0 可只读并预览升级。产品版本、存储格式、查询格式分别演进。

## 升级与日常使用

整体替换 CLI、Skill、references，继续使用原 store 和稳定 project_id。两批改进与本轮优先修复均在 PR #1，尚未合并到 main。

先将 Agent/Skill 常用入口切到新版安装目录，在该路径核对 `--version` 为 0.2.2；同步检查其他 Agent。仅解压新包不表示入口已切换。

1. `compatibility --store DIR --project ID` 只读检查格式、编译规则、自动升级政策及暂停状态。
2. `upgrade-plan --store DIR --project ID` 在工具内部读取完整旧流并校验视图，返回有界预览：base_revision、target_revision、plan_id、事件数量、未知生效时间数量。不会打印历史正文。
3. `upgrade --store DIR --project ID --input FILE` 应用 `{base_revision, plan_id, authorization, entry_confirmation}`；授权 action 为 `upgrade_memory`。预览过期拒绝，不替调用方改 base。
4. 可用 `upgrade-policy --input FILE` 一次设置 `{automatic:true, authorization, entry_confirmation}`，action 为 `configure_upgrade`。政策保存到该项目，后续 Agent 每次先调用 `ensure-ready`；对已知转换自动校验、保留备份并升级。未授权自动升级时，0.1 可继续按旧契约使用，新增时态事件需先升级。
5. `ensure-ready` 是独立的可写预备步骤。`build`、`inspect`、`get-history` 自身只读，不调用迁移、不读取完整事件流。库调用方应采用 `ensureReady → snapshot/build`。直接只调用 build 不会升级，并会返回非阻塞 upgrade_required gap。升级改变修订后，需要重新获取候选和写入 base；不能自动刷新已有 selection 或冲突写入。

已是目标格式时无变更；重复启动预备步骤无副作用。upgrade 的同一请求在成功后可原样重试。未知格式或未知编译规则返回错误，保留现状；不会猜测未来格式。

新库第一次 append 含 recorded_at 时创建 0.2；全为 at 的旧请求仍创建 0.1。原 write/append、State、Decision、CodePointer 继续兼容。

## 数据不丢失与回滚

迁移固定当前修订并取得项目写锁，将旧事件数组作为**原样前缀保留**，更新 Stream 格式/编译规则元数据并追加 compatibility_guard 系统护栏，生成独立新修订。护栏没有业务时间，不创建业务事实；旧写入器无法校验它，不能把新库偷偷写回 0.1。CR ID、事实、来源 URI、需求替代关系和验收项归属不改写，不把格式升级包装成业务需求替代。

备份采用不可变旧修订加 `backups/upgrade-*.json` 校验封装，后者记录旧/新修订、预览标识和授权。旧修订本身就是完整事件、Manifest、Module、历史备份；不是额外的异地副本，整盘丢失仍需用户文件备份。本版本没有旧修订清理命令。

新修订所有文件写入、校验并落盘后才原子切换 CURRENT。故障注入在切换前中断时，旧修订继续可读；重试会检查孤立新修订，损坏时拒绝发布。实际进程被强制终止可能遗留锁：确认进程退出后人工恢复，程序不按时间猜测并抢锁。未声称已验证硬件断电可靠性。

`rollback-upgrade --input FILE` 输入 `{backup_id, base_revision, authorization}`，action 为 `rollback_upgrade`。只允许 CURRENT 仍等于该迁移产物，且业务事件前缀与旧版本完全一致、额外事件仅为该迁移的护栏；验证旧/新修订文件后恢复旧指针。后续业务写入或其他修订变化会返回 `ROLLBACK_HAS_NEW_WRITES`，不会丢弃新进度。回滚暂停自动升级，直到用户重新开启政策或显式升级。

写锁、授权、CAS、8 MiB 请求、32 MiB canonical 累计流、32 MiB + 64 KiB 文件上限继续生效。迁移元数据也计入累计容量；刚好满容量且无法容纳新元数据时明确拒绝、保留旧版本。大于 8 MiB 的存量可以迁移并小请求追加。

## 时间模型与未知项

| 字段 | 语义 |
|---|---|
| 新事件 recorded_at | 记录/导入时间；UTC Z，不允许未来时间 |
| Requirement.effective_at | 该需求版本真实生效时间，未知为 null |
| Requirement.effective_source_ref | 已知生效时间的来源；effective_at 非 null 时必需 |
| State/Verification.observed_at | 事实/测试真实观察时间，未知为 null |

新事件使用 recorded_at，不能同时含 at。日志数组位置确定提交顺序，业务时间和 recorded_at 都不用于重排已有事件。旧 at 事件按原契约校验并保留，包括原有时间排序要求。所有具体日期仍要求 UTC Z，小数秒省略或 1–3 位。

迁移不把旧 at 解释成 effective_at。旧 CR 当前视图增加 `effective_at:null`，已有测试日期、结果原样保留，并返回未知生效日期/需要复核的缺口，不能由此宣称通过。这是一项保守的验证语义变化，不表示旧测试被删掉或 CR 被替换。

新需求必须明确给出 effective_at（日期或 null）。观察时间不得晚于记录时间；已知生效时间时，关联 State 和验证不得早于该版本。明确绑定 requirement_id、criterion_id 及各自来源。需求替代仍用新 CR ID，旧结果不会继承。

对旧 CR，可追加 `record_requirement_time` 事件：`{id,type,recorded_at,source_ref,requirement_id,effective_at}`，仅能补充当前 CR 的未知生效日期，不能覆盖已有日期。原事件不动，新增来源进历史；若原测试早于后来确认的生效时间，Builder 会排除其当前验证资格。已知日期可以用 correct_requirement_time 追加更正依据或撤回为未知，保留旧日期/来源/原因，不替换 CR；批量使用 time-plan → time-prepare → append。

例如需求 9 月 20 日生效，10 月 3 日导入，可以在 10 月 3 日补录 9 月 21 日真实测试。缺少日期就保留 null；不要改成“现在减几秒”。来源结构被校验不代表来源真实或文件可达，这仍由调用方核验。

## 项目管理

`project-plan --input FILE` 支持下列 change，仅返回预览；`project-apply --input FILE` 接收 `{change,plan_id,authorization}`，action 为 `manage_project`。

| change | 行为 |
|---|---|
| `{operation:"rename",display_name:"新名字"}` | 只改展示名，稳定 ID 与所有历史引用不变 |
| `{operation:"rebind",workspace:"绝对路径"}` | 原项目重绑定工程；目标必须存在且不与 Memory 重叠 |
| `{operation:"unregister"}` | 暂停寻址和读写，保留完整 Memory；释放该工作区注册占用 |
| `{operation:"reregister"}` | 重新启用同一稳定 ID，目标被别的注册占用时拒绝 |
| `{operation:"rollback",backup_id:"binding-…"}` | 预览恢复指定绑定备份；绑定已被后续操作修改时拒绝 |

应用同时持有注册锁和项目写锁，校验预览所绑定的注册表、绑定及 Memory 修订。先保存绑定备份再原子替换绑定；故障保留原绑定。绑定版本用新标识，避免改回同名后旧预览重新生效。

自动寻址取最深的已注册祖先；显式 project 优先，显式 workspace 仍必须属于该项目。父/子项目可以分别注册，旁支不会匹配。同一路径多个活跃 ID 被拒绝。`list --include-unregistered` 可查暂停注册的项目。

重绑定预览在工具内部统计当前 CodePointer 在新目录的缺失情况，只返回最多三个缺失 ID；历史 source_ref 保留，来源是否真实/可达显示未验证。换工作区不会静默改写 URI。稳定项目 ID 迁移、批量来源 URI 映射、删除 Memory 仍未提供，不能通过手工改目录伪装成改名。

## 业务记录替代

- Requirement：replace_requirement，新 CR ID，旧关联记录进入历史。
- State：record_state.replaces 只替代指定 State，保持同一需求版本，其他独立进度保留。
- Decision：原 active → superseded/rejected 退役语义保留；内容调整另建 ID。
- CodePointer：0.2 的 record_code_pointer 可带 replaces，新 ID 替代同 Module 指针；retire_code_pointer 使用 pointer_id 独立退役。旧路径、符号及来源留在历史。

问题处理状态与验证结果仍是独立维度；本轮没有新增问题追踪模型。user_tested + failed 可继续记录实测失败。

## 降级限制

旧产品不理解 Memory 0.2，也不理解新版的解除注册、展示名和自动政策语义。回滚升级只恢复业务数据修订，不回退之后的项目管理操作。不要在新格式或新版注册管理状态上直接运行旧 CLI；即使已回滚数据，旧 CLI 的容量限制和项目管理语义也仍需单独核对。

入口确认与批量请求完整字段见 [CLI 契约](contracts.md)。日期预览显示新日期可能使多少观察失去适用性，不重写实测结果；来源真实性仍由调用方核对。


## v0.3 第一批兼容增量

第一批迁移目标为 Memory 0.3 / memory-0.3.0 / 最低 CLI 0.3.0；第二批当前目标见下节。入口确认使用实际 required_entry。旧 0.1、原版 0.2.1 与 0.2.2 Memory 均继续可读，build 给出升级缺口；新生命周期能力需执行既有升级流程。

只按明确替代链派生逻辑 key、版本序号、复核摘要；原事件、来源、日期、outcome 和 ID 不变。已有 compatibility_guard 保留原样，新投影最低版本提升；旧 0.2.1/0.2.2 CLI 因未知 Memory schema 拒绝。旧政策仅在路径保持一致、已有入口确认和授权有效时继续使用；换目录仍需真实核对入口。容量或校验失败保留原修订，备份/回滚规则不变。

预览返回身份映射总数/最多三个样例、复核数量；升级后用 inspect/reviews 按范围查看。迁移本身不生成新业务版本或重新批准历史验证。对已存在的需求替代，旧 State 和共同记录可能新增待复核提示；这是保留既有工作的可见性，不代表旧事实被改写或新版本自动通过。


## v0.3.1 待确认事项与概览索引迁移

Memory schema 仍为 0.3，明确更换投影至 memory-0.3.1，最低 CLI 为 0.3.1。旧 0.3.0 继续按原规则编译读取；升级重建 questions/overview 索引，不追加或改写业务事件。原 CR 身份、替代链、State 观察时间和来源保持。旧事项不存在则为空，不解析历史正文猜测事项。两份新索引均带 checksum，迁移重试验证内容，不接受损坏的中断产物；发布继续原子切换 CURRENT。

沿用原有效自动升级政策、入口确认、备份及回滚；入口目录改变需按真实配置重新确认。新业务写入后禁止直接回滚。固定原版 0.3.0 fixture 和原版 CLI 隔离验证升级及拒绝混用，早期 0.1/0.2.1/0.2.2 fixture 继续回归。单次 8 MiB、累计 32 MiB 不变；另限事项投影合计 8 MiB/2000 项，概览索引 8 MiB。超限保留原修订，不能要求用户另建库丢弃积累。


## v0.6.0 SQLite 存储投影迁移与无损回收

Memory schema 仍为 0.3，投影升级至 `memory-0.6.0`，最低 CLI `0.6.0`。迁移将原不可变事件流（保留既有护栏原文）、已提交审计回执（通过事件流前缀核验区分 `committed=1` 与切换前中断残留 `committed=0`）及升级备份导入 `projects/<id>/memory.db`；在 `CURRENT` 原子切换为 `sqlite:memory-0.6.0` 前，任何中断均保持旧修订可读，重试时完整校验已有 `memory.db`。

尚未发生新业务写入时，`compact` 默认保留 `revisions/<before_revision>` 与 `audits/*.json`；`rollback-upgrade` 切回旧 `CURRENT` 并删除 `memory.db` 前，会从 `memory.db` 完整校验并反向重建缺失的 `revisions/`（含旧回执关联修订）、`audits/*.json` 与 `backups/*.json`，原 `<=0.5.0` CLI 可无损接管且保留全部历史请求幂等/防复用回执。进程异常中断留下的 SQLite 回滚日志或未切换 `CURRENT` 的孤立 `memory.db` 由后续写命令或 `ensure-ready` 在写锁保护下自动恢复并校验。
