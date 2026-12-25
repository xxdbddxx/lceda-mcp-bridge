# PCB 模型与受控改线 1.0.0

使用 Node.js 24.14。`--mode` 优先于 `LCEDA_MCP_MODE`。

| 启动方式 | 工具范围 |
|---|---|
| `node src/mcp.mjs --mode cli` | 13 个核心工具，新增 `pcb_model_physics`、`pcb_silkscreen_plan` 和 `pcb_silkscreen_apply`。`source: "bridge"` 返回 `BRIDGE_DISABLED_IN_CLI_MODE` |
| `node src/mcp.mjs --mode all`（默认） | 41 个工具，含核心工具、26 个旧桥接工具和 2 个旧版审查工具 |

## 快速验证

在项目根目录安装依赖后，使用专业版桌面客户端打开一块允许读取的样板并选中 PCB 页。CLI 路径默认来自 PATH 的 lceda-pro，国际版或自定义安装请将环境变量 LCEDA_CLI 设为可信的可执行文件绝对路径。CLI 通道无需安装本项目的 .eext。

```powershell
node src/inspect.mjs doctor
node src/inspect.mjs sessions
# 把下面的值替换为本次查询所得，避免误选其他窗口。
$sid = 'SESSION_ID'
node src/inspect.mjs document $sid
$pcb = 'PCB_UUID'
node src/inspect.mjs summary $sid $pcb
node src/verify-live.mjs $sid $pcb
```

预期 doctor 返回 connected、versionMatch、resultChannel 三项 true。sessions 省略路径、标题和已关闭会话。document 为 null 时未选中图页，PCB 的 documentType 为 3。summary 返回分项数量、铜层数和工程声明中未见的网络。verify-live 会直接读一次，再通过独立 MCP 进程读一次并逐页比较，执行期间请暂停编辑。两次读数使用相同适配器和模型，验证范围是传输及分页一致性。

```powershell
# 可选。快照含工程数据，保存到忽略目录并妥善保管。
New-Item -ItemType Directory -Force work | Out-Null
node src/inspect.mjs snapshot $sid $pcb > work/raw.json
node src/inspect.mjs offline work/raw.json
node src/inspect.mjs analyze work/raw.json
node src/inspect.mjs analyze $sid $pcb
node src/inspect.mjs drc $sid $pcb
node src/inspect.mjs model $sid $pcb > work/model.json
```

offline 接受 snapshot 输出的采集包。model 输出归一化模型。旧 review-cli.mjs 比较采集包内的 board 字段，两种完整文件均不能直接传给它。快照只用于分析，恢复工程仍需完整原生备份。

`analyze SNAPSHOT.json` 离线分析采集包，`analyze SID UUID` 读取当前 PCB 后分析。两者都输出拓扑和规则结果。`drc SID UUID` 单独调用原生 DRC。只有状态为 `passed` 或 `failed` 且 `failedItems === 0` 才接受结果。`failedItems !== 0` 时拒绝并报 `DRC_INCOMPLETE`。检查执行完整仍可能有违规。

## MCP 调用顺序

1. 官方通道用 eda_cli_status 选择 sessionId，eda_cli_document 确认 uuid。扩展通道用 eda_status 和 eda_document，须先导入并连接扩展。
2. 调用 pcb_model_capture。官方通道传 {"source":"cli","sessionId":"SESSION_ID","documentUuid":"PCB_UUID"}。扩展通道传 {"source":"bridge","documentUuid":"PCB_UUID"}。两者不自动切换。
3. 向 pcb_model_page 传 {"handle":"CAPTURE_HANDLE","documentUuid":"PCB_UUID","section":"pads","limit":20,"offset":0}。按 next 继续读取直到 null。limit 范围 1 至 100。
4. 每个 MCP 进程仅保留最近一次成功采集。请串行采集。再次成功采集后旧句柄失效，重启会清空。读取页只返回当时的数据。不要将模型句柄传给 pcb_review_compare。

按以下顺序使用，前两步都传入采集所得的 `handle` 和 `documentUuid`。

1. `pcb_model_topology` 分页查看各网络的连通状态和覆盖缺口。
2. `pcb_model_rules` 分页查看规则命中与豁免。检查 `coverage.complete`，若为 false，按 `unknownReasons` 核对未覆盖项。零命中不能排除这些问题。
3. `pcb_edit_plan_create` 传入基线句柄、文档 UUID、`allowedNets` 和备份信息，保存返回的 `planHandle`。新计划替换旧计划。要比较原生 DRC，创建时传 `includeNativeDrc: true` 和 `sessionId`。
4. 改版后重新调用 `pcb_model_capture`，再向 `pcb_edit_plan_verify` 传入 `planHandle`、新句柄 `afterHandle` 和 `documentUuid`。复查原生 DRC 时传 `runNativeDrc: true` 和 `sessionId`。验证只报告判定和回滚路径。

## 本地工程目录备份与回滚

在编辑和同步暂停时使用 `src/core/backup.mjs`。MCP 计划仅记录备份信息，文件操作由本地调用方执行。

1. `createBackupCopy(sourceDir, backupDir)` 在工程外创建独立的新目录，复制前后分别计算源和副本摘要，核对一致后将返回的 `backupPath`、`backupSha256` 传给 `createEditPlan` 或创建计划的 MCP 工具。
2. `hashDirectory` 按使用 `/` 分隔的相对路径排序，对普通文件的 `{path, bytes, sha256}` 数组做 JSON 序列化并计算 SHA-256。摘要不含根路径、时间戳、权限或空目录。`verifyBackupCopy(backupPath, backupSha256)` 重新计算摘要并返回 `ok`。
3. 判定为 `ROLLBACK_REQUIRED` 时，`rollbackTarget` 指向备份。调用 `restoreBackupCopy(result.rollbackTarget, targetDir, plan.backup.sha256)`，第二个参数须为已有的待恢复工程目录。两目录不得重叠，遍历遇到符号链接即拒绝。备份摘要不符时在清理前报 `BACKUP_INTEGRITY_FAILED`。

恢复会清空目标目录内容、复制备份并重新校验摘要。此过程非原子操作，中断时目标可能只恢复了一部分。

## 数据约定

| 字段 | 内容 |
|---|---|
| schema、documentUuid、copperLayers | lceda.board/v1、活动文档 UUID、铜层数 |
| copperLayerIds | 官方 CLI 从 `eda.pcb_Layer.getAllLayers()` 中选取 `layerStatus !== 0` 且类型为 `SIGNAL` 或 `PLANE` 的层，正整数 ID 去重升序排列。有可用记录时写入 |
| components | 器件 ID、位号、中心坐标、角度、层、锁定状态、padIds |
| pads | 以板级焊盘为准，每个 ID 一条。componentId 为空时未匹配器件。number 保留字符串 |
| lines | 直线段，保留原层号、网络、锁定、宽度及起止点。未按铜层过滤 |
| vias | 通孔等 via 图元，含外径、孔径、viaType 和盲孔规则名。无网孔不自动归类为信号过孔 |
| nets、undeclaredNets | 声明及观察到的非空网名并集，后者列出仅在图元中发现的名字 |
| stackup、designRules | 物理叠层、默认净距与孔径、网络规则和盲埋孔跨度等，按来源提供 |
| silkscreen | 原生属性 ID、所属器件、文字、可见性、锁定状态和文字几何 |
| rawMil | arcs、polylines、pours、fills、regions 的原生记录。页接口直接按这五个名称查询 |

长度默认 mm，旋转单位为度，保留原坐标轴。1 mil = 0.0254 mm。shapeRawMil、holeRawMil 和 rawMil 中的几何沿用原生 mil，分页时以 sectionUnits 为准。模型保留 ID 并排序，重复 ID、悬空焊盘引用、缺失集合及不支持的输入会报错。采集是多次查询，不能检测同一文档内所有并发修改。旧快照可能缺少叠层、规则或属性。异形焊盘和封装障碍的覆盖范围仍需复核。

官方 CLI 通过 `PCB_Layer.getStackup`、`PCB_Drc.getCurrentRuleConfiguration`、`getNetRules` 和 `getNetByNetRules` 采集原生叠层与板级规则。在线采集与离线 `.epcb2` 记录统一归一化到毫米模型。盲埋孔按 `designRules.blindViaSpans` 和物理层序精确连接起止层及中间铜层，跨度未知时报告覆盖缺口。

## 物理核查与丝印

`pcb_model_physics` 接受采集句柄和文档 UUID，可传 `differentialPairs: [{posNet:"D+",negNet:"D-",targetOhms:90}]` 指定边缘耦合差分对。命令行使用默认参数。

~~~sh
node src/inspect.mjs physics SESSION_ID PCB_UUID
node src/inspect.mjs physics SNAPSHOT.json
~~~

- 按网络、层估算微带和带状线单端阻抗，匹配平行重叠线段估算差分阻抗。按最窄线宽和铜厚做 IPC-2221 保守载流估算，默认温升 10 °C。叠层不全时返回 `STACKUP_INCOMPLETE`，单端、差分和载流结果均为空。闭式工程估算不能替代电磁场仿真或制程实测。
- 按信号线与相邻参考层实心覆铜边界的解析交点计算最长无覆盖段，默认超过 1 mm 报跨分割。换层处检查 2.5 mm 内的参考网回流孔。缺少参考铜数据时，零命中不能证明回流连续。
- 对至少四个焊盘的器件，按供电和参考网匹配本地两脚电容。以供电脚到电容、跨电容和返回地脚的几何距离之和筛查去耦回路，默认上限 8 mm。可用 `powerNets` 指定待查电源网。

`pcb_silkscreen_plan` 核查全板可见 `Designator` 的压焊盘、压钻孔、文字重叠、越板框和归属歧义。重排优先紧邻所属器件，避让障碍，锁定、无归属或无安全位置的属性保留。将返回的 `planHandle` 和 `documentUuid` 交给 `pcb_silkscreen_apply` 预览。写入需 `apply: true` 和 `sessionId`，可开启原生 DRC 和复验后保存，回读不符时默认尝试撤销。

核心工具对器件本体布局（Component placement）只读，不自动移动器件坐标，不依赖仅私有化构建可用的 `PCB_Dfm`。

## 兼容性与诊断

- 官方文档给出的最低 CLI 版本为 4.1.70。本次实测桌面版 4.1.128，使用其 open、session list、invoke 接口。其他版本先以本机 --help 和 doc api 为准。
- CLI_NOT_FOUND 检查可执行文件。CLI_NOT_READY 检查桌面服务和版本。SESSION_NOT_ALIVE 或 STALE_OR_MISMATCHED_MODEL 时重新查询会话及文档。CLI_FAILURE 先查看客户端状态，避免盲目重试。
- 不接受来自 MCP 的任意代码、脚本路径或启动参数。内置脚本与参数分开传递。invoke 预算 30 秒，子进程上限 35 秒、单路输出上限 32 MiB。超时不保证编辑器内代码立即停止。
- 扩展使用旧版 RPC，器件按 20 个一页采集。原生 CLI 与扩展在不同客户端版本上的可用性需分别验证。

参考 [官方 CLI](https://github.com/easyeda/easyeda-client-cli)、[文件夹工程说明](https://github.com/easyeda/easyeda-eprj3-format)。

## 物理拓扑与规则

铜层圆弧走线（`arcs`）、圆角矩形（`RECT` roundness）、正多边形（`NGON`）与复杂多边形（`POLYGON`）焊盘均参与接触计算。`pouredMil[].fills[]` 中的热风焊盘开口十字辐条按有宽度的开放路径处理（`fill: false, lineWidth > 0`）。官方覆铜样板实测 `coverage.complete: true`，覆盖结论限于采集到的几何。

拓扑按网名、铜层与几何接触划分连通分量。直线按实际线宽形成胶囊。仅有铺铜轮廓时不能推断连通。模型用 `pouredMil[].pourPrimitiveId` 关联原铺铜，按 `nonzero` 绕数处理实心填充环。反向内环可挖空，同向重叠保留铜，分离的填充岛单独参与接触计算。缺失重建数据或遇到不支持的曲线等情况时报告 `UNPARSED_POURS`。同网拓扑不能排除异网短路。

`pcb_model_rules` 可按 `ruleId` 或 `category` 筛选。以下为 v2 检查集，结果 schema 仍为 `lceda.rules/v1`。长度单位为 mm，默认值仅供筛查。

| 规则 | 判据与参数 |
|---|---|
| LONG_DIAGONAL_TRUNK | 斜向段超过 `maxChamferMm=0.4` |
| SHORT_SEGMENT_STAIRCASE | 连续短段形成阶梯，`staircaseMinSegments=3`、`staircaseMaxSegmentMm=0.4` |
| REDUNDANT_DETOUR | 绕行超长阈值 `detourMinExcessMm=0.2` |
| SAME_NET_REDUNDANT_LOOP | 同网线段图中的环路，需复核并联用途 |
| VIA_IN_SMD_PAD | 检查过孔与表贴焊盘的关系，结合证据和豁免复核 |
| CLOSE_DRILL_HOLES | 孔边距 `minDrillClearanceMm=0.25`，同网 `sameNetMinDrillClearanceMm=0.2` |
| NET_CLEARANCE_VIOLATION | `minClearanceMm=0.15`，按 `netClearancesMm` 提高指定网要求，取两侧较严值 |
| EXCESSIVE_NECKDOWN_LENGTH | `maxNeckdownLengthMm=1.5`，默认以最宽线和 `neckdownRatio=1.8` 判断；`minNetWidthsMm` 可按网指定宽度或含 `minWidthMm`、可选 `maxNeckdownMm` 的对象 |

## 受控局部改线

规划器可选 `relocateViaInPad: true` 外移普通盘中孔并补接原线路，或 `allowLayerJump: true` 在双层板单层受阻时换层绕障，优先复用同网通孔。两项默认关闭。含 `deleteViaIds` 或 `addVias` 实际变更的补丁须在 `pcb_edit_plan_create` 显式设置 `allowViaChanges: true`，线与通孔在同一命令组原子提交。过孔影响跨层，启用重建时应将两面铜层都纳入授权范围。

1. `pcb_repair_plan` 对长斜线、阶梯与绕行生成 `combinedPatch`，默认在保持连通的前提下择优剪除 `SAME_NET_REDUNDANT_LOOP` 冗余边。仍需复核功率并联用途。可选 `repairNeckdowns: true` 对 `EXCESSIVE_NECKDOWN_LENGTH` 尝试原位加宽，仅接受通过全板净距校验的候选。未指定净距参数时优先采用板级默认净距，缺失时回退到 0.2，默认切角 0.3。简单候选受阻时尝试单调 Z 和受界正交 A*，再检查 45° 切角。规则查询参数不会自动传递给后续工具。
2. 将补丁作为 `patch`，连同 `planHandle` 和 `documentUuid` 传给 `pcb_track_edit_apply`。默认 `apply=false` 仅预览。写入须指定 `apply=true` 与 `sessionId`。执行器校验网络、层、锁定状态和基线指纹。需要原生 DRC 时先建立 DRC 基线，执行时指定 `runNativeDrc=true`。
3. `pcb_track_edit_apply` 默认不重建覆铜。启用 `rebuildPours: true` 时，在 `beginCommandGroup` 与提交之间调用 `eda.pcb_PrimitivePour.rebuildCopperRegionsByLayer`，按改线涉及的层重建。复验通过 `allowPouredLayers` 限定允许变化的填充层。只有 `save=true` 且验证为 `PASS` 或 `NO_OP` 才保存。
4. 复验判为 `ROLLBACK_REQUIRED` 时，默认 `autoRollback=true`，在同一会话调用 `undoLastCommandGroup` 原子撤销改线。原生覆铜重建不进入撤销历史，因此撤销后还要重建相同层。缺少原生撤销接口时，仅未重建覆铜的改线可尝试逆补丁。重新采集后文档和指纹均匹配才报告 `ROLLED_BACK`。撤销或回读校验失败报告 `DISK_RESTORE_REQUIRED`，停止编辑并按上文核验和恢复备份。关闭自动撤销时保留 `ROLLBACK_REQUIRED`。调用异常或超时须另行核查现场。

## 多文件离线解析

```sh
node src/inspect.mjs eprj3-list PROJECT_DIR
node src/inspect.mjs eprj3 PROJECT_DIR PCB_UUID
node src/inspect.mjs eprj3 sample/project.eprj3 PCB_UUID
```

两种命令都接受目录或文件夹工程的 `.eprj3` 清单路径。加载器合并 PCB、封装等多份日志。`eprj3-list` 列出清单声明与实际 PCB 文档，多板时用文档 UUID 选择目标。`eprj3` 输出工程信息、模型摘要、拓扑和规则。单板可省略 UUID。

运行 `node src/inspect.mjs epcb2 <FILE.epcb2>`。解析器 `src/core/eprj3-parser.mjs` 按文档 UUID 隔离记录，优先保留较大 ticket，同票按 client 排序归并，处理记录删除与文档删除。对器件明确引用的 FOOTPRINT，将封装焊盘实例化到板上坐标。

## 公开量化评测

~~~sh
node src/benchmark-matrix.mjs
node src/benchmark-matrix.mjs --markdown
~~~

两条命令分别输出 JSON 和 Markdown。七个合成场景共用本地文件模拟器，无需启动 EDA。`raw-cli` 和 `diff-only` 使用预编写补丁，后者另做事后线段 ID 差异比对。`pcbilot-guarded` 自动规划合法修复。三种模式均修好 3/3，受控模式另拦截 2/2、恢复 2/2，四项失败场景最终摘要均与初始一致。断网通过丢失线段模拟，DRC 增量 +2 由回调注入。报告中的 `after` 取自恢复前。

`denseBoard` 使用双层合成板，三个受阻网络经 A* 穿过 0.5 mm 间距旋转焊盘阵列。规划器还自动修复阶梯、绕行并剪除三角环路的冗余边。初始 4 条长斜线含闭合边，其余七条规则各命中一次。修复后风格项为零，保留四项制造问题。将洞内焊盘在副本中改标为 GND，验证其仍与实心铜隔离。

`v1Capabilities` 独立验证三组场景。`viaAndLayerJump` 合并执行盘中孔外移和双层绕障，分别核对孔数、连通和风格。`physicsAudit` 在四层板上检查微带、带状线、90 Ω 差分对、GND 分割缝和远距去耦。`silkscreenAdjacency` 对 2×3 阻容阵列应用位号补丁并复查。

规模测试每器件两焊盘、一网三段线，每两网一孔，每百网一处长斜线。100、300、1000 器件的模型 JSON 实测分别为 88,787、270,449、909,249 字节。模型达到 32 MiB 时建议分块，此估算不含 CLI 封装。离线计时从建模到修复规划，规则评估复用拓扑结果，规划器包含自身复核。耗时与堆用量差值随运行环境和垃圾回收变化，未测峰值内存。

### 真机闭环评测

`npm run benchmark` 只输出离线 Markdown。宿主机运行 `npm run benchmark:live` 追加真机表格，或用 `node src/benchmark-matrix.mjs --live` 输出含 `live` 的 JSON。命令优先使用 `LCEDA_CLI`，默认调用 `lceda-pro`。

评测校验 `work/phase1/official` 下 `eprj3-example.eprj3` 与 `pcb/PCB1.epcb2` 的固定 SHA-256，仅打开位于 `os.tmpdir()` 下的独立目录副本。新建的 headless 会话须激活 PCB `31fcc6617aca97ff`。结束时仅关闭本次会话并清理副本。四个场景分别计时。

| 场景 | 验证内容 |
|---|---|
| baseline | 叠层有效，默认净距和丝印记录数均大于零。全板拓扑覆盖完整，无未知原因，覆铜和辐条计数均大于零。记录快照耗时、原生 DRC 总数及耗时 |
| repairAndRebuild | 植入开放 U 形绕弯并保存，自动修直并重建顶层。要求 PASS、已保存、DRC 增量不大于零、目标网风格项清零且覆盖完整 |
| viaAndSilkscreen | 在 (500, 500) mil 新增一颗 GND 12/24 mil 通孔，重建层 1、2 并保存。首个可见未锁定 Designator 沿 X 偏移 1 mil，回读后撤销并核对。两次事务均要求 PASS 且原生 DRC 增量不大于零 |
| drcRollback | 越界补丁使原生 DRC 增加。要求 ROLLED_BACK、指纹复验通过、未保存且工程目录 SHA-256 不变 |

真机计时包含 CLI 通信。各场景的 DRC 增量以该次事务前的原生 DRC 为基准。
