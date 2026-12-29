# PCB 模型与受控改线 1.1.0

使用 Node.js 24.14。`--mode` 优先于 `LCEDA_MCP_MODE`。

| 启动方式 | 工具范围 |
|---|---|
| `node src/mcp.mjs --mode cli` | 14 个核心工具（新增 `pcb_model_circuit`）。`source: "bridge"` 返回 `BRIDGE_DISABLED_IN_CLI_MODE` |
| `node src/mcp.mjs --mode all`（默认） | 42 个工具，含 14 个核心工具、26 个旧桥接工具和 2 个旧版审查工具 |

## 快速验证

在项目根目录安装依赖后，使用专业版桌面客户端打开一块允许读取的样板并选中 PCB 页。CLI 路径默认来自 PATH 的 `lceda-pro`，国际版或自定义安装请将环境变量 `LCEDA_CLI` 设为可信的可执行文件绝对路径。CLI 通道无需安装本项目的 `.eext`。

```powershell
node src/inspect.mjs doctor
node src/inspect.mjs sessions
$sid = 'SESSION_ID'
node src/inspect.mjs document $sid
$pcb = 'PCB_UUID'
node src/inspect.mjs summary $sid $pcb
node src/verify-live.mjs $sid $pcb
```

预期 `doctor` 返回 `connected`、`versionMatch`、`resultChannel` 三项 `true`。`sessions` 省略路径、标题和已关闭会话。`document` 为 `null` 时未选中图页，PCB 的 `documentType` 为 `3`。

```powershell
New-Item -ItemType Directory -Force work | Out-Null
node src/inspect.mjs snapshot $sid $pcb > work/raw.json
node src/inspect.mjs offline work/raw.json
node src/inspect.mjs analyze work/raw.json
node src/inspect.mjs analyze $sid $pcb
node src/inspect.mjs drc $sid $pcb
node src/inspect.mjs model $sid $pcb > work/model.json
node src/inspect.mjs svg work/raw.json work/board.svg
node src/inspect.mjs svg-diff work/before.json work/after.json work/diff.svg
```

`offline` 接受 `snapshot` 输出的采集包。`model` 输出归一化模型。`svg` 接受采集包、`.eprj3`、`.epcb2` 或归一化模型 JSON；`svg-diff` 生成前后共享物理视口的对比 SVG，输出均为字节级确定性 XML 且不含非有限坐标。

`drc SID UUID` 单独调用原生 DRC。只有状态为 `passed` 或 `failed` 且 `failedItems === 0` 才接受结果；否则报 `DRC_INCOMPLETE`。

## MCP 调用顺序

1. 官方通道用 `eda_cli_status` 选择 `sessionId`，`eda_cli_document` 确认 `uuid`。扩展通道用 `eda_status` 和 `eda_document`。
2. 调用 `pcb_model_capture`（`source: "cli"` 或 `"bridge"`）。为避免向 MCP stdio 暴露任意本地文件系统路径读取接口，`pcb_model_capture` 仅面向在线会话；离线 `.eprj3`/`.esch2` 工程读取保留在本地 CLI `src/inspect.mjs`。
3. 向 `pcb_model_page` 传 `handle`、`documentUuid`、`section`、`limit`（1–100）、`offset`，按 `next` 分页读取至 `null`。
4. 每个 MCP 进程仅保留最近一次成功采集与最近一次计划，重启后清空。

按以下顺序执行分析与改版验证：

1. `pcb_model_topology` 分页查看各网络连通状态和覆盖缺口。
2. `pcb_model_rules` 分页查看 8 条规则命中与豁免；检查 `coverage.complete`。
3. `pcb_model_physics` 与 `pcb_model_circuit` 执行物理与电路语义审计。
4. `pcb_edit_plan_create` 记录基线指纹、授权网络/层、`allowViaChanges`、备份信息及可选原生 DRC 基线。
5. `pcb_edit_plan_verify` 对照新采集句柄验证判定；需要复查原生 DRC 时传 `runNativeDrc: true` 与 `sessionId`。

## 本地工程目录备份与回滚

在编辑和同步暂停时使用 `src/core/backup.mjs`。

1. `createBackupCopy(sourceDir, backupDir)` 在工程外创建独立副本并校验前后 SHA-256 一致。
2. `hashDirectory` 对排序后的普通文件 `{path, bytes, sha256}` 清单计算 SHA-256，忽略时间戳与空目录。
3. `restoreBackupCopy(rollbackTarget, targetDir, sha256)` 先校验备份完整性再清空并恢复目标目录；拒绝路径重叠与符号链接。

## 数据约定

| 字段 | 内容 |
|---|---|
| `schema`, `documentUuid`, `copperLayers` | `lceda.board/v1`、活动文档 UUID、铜层数 |
| `copperLayerIds` | 启用的 `SIGNAL` 或 `PLANE` 正整数层 ID，升序去重 |
| `components`, `pads`, `lines`, `vias` | 毫米单位；旋转单位度；保留原坐标轴与图元 ID |
| `componentValues` | 从 PCB `Value` 属性提取的位号→阻容值映射（在线采集同时收集 `Designator` 与 `Value` 属性） |
| `nets`, `undeclaredNets` | 声明及观察到的非空网名并集，后者为未在网表声明的网络 |
| `stackup`, `designRules` | 物理叠层、默认净距与孔径、网络规则及盲埋孔跨度 |
| `silkscreen` | 原生属性 ID、所属器件、文字、可见性、锁定状态和文字几何 |
| `rawMil` | `arcs`, `polylines`, `pours`, `fills`, `regions` 原生 mil 记录 |

1 mil = 0.0254 mm。官方 CLI 采用 `batchSize = 32` 的分批 `Promise.all` 并发采集器件引脚，并在首尾核对活动标签页一致性。

## 物理核查、电路语义与丝印

### 物理核查（`pcb_model_physics` / `inspect.mjs physics`）

- 估算微带和带状线单端阻抗、指定差分对边缘耦合差分阻抗及 IPC-2221 保守载流（默认温升 10 °C）。叠层不全返回 `STACKUP_INCOMPLETE`。
- 按走线与参考层实心覆铜边界的解析交点检测跨分割（默认阈值 1 mm），换层处检查 2.5 mm 内参考网回流孔，并筛查去耦回路几何长度（默认上限 8 mm）。

### 电路语义（`pcb_model_circuit` / `inspect.mjs circuit`）

- `SERIES_PASSIVE_BYPASSED`：检查双端串联无源器件（如 RC 滤波）接收侧同网铜线图，若滤波电容挂在超过 `maxFilterStubMm`（默认 `1.5 mm`）的支线上则告警。
- `KELVIN_SENSE_SHARED_POWER_PATH`：识别毫欧级采样电阻（通过 `componentValues`、传入的 `schematic` 或显式 `kelvinShunts`），检查细采样线是否从焊盘独立引出；若从主功率宽线中途（超出焊盘内接半径 + `maxKelvinTapOffsetMm`，默认 `0.3 mm`）分叉则告警。
- 焊盘接触判定复用 `topology.mjs` 的 `padShape`，支持 `CIRCLE`、`RECT`（含圆角）、`OVAL`、`ELLIPSE`、`NGON` 与复杂 `POLYGON` 焊盘。

### 丝印审计与重排（`pcb_silkscreen_plan` / `pcb_silkscreen_apply`）

- 检查可见 `Designator` 的 5 类问题：压焊盘、压孔、文字重叠、越板框及归属歧义。
- `auditSilkscreen`、`planSilkscreenPlacement` 与 `executeSilkscreenEdit` 严格校验 `lceda.board/v1`、`lceda.silkscreen-plan/v1`、选项 schema 与回调类型（失败抛 `INVALID_BOARD_MODEL`、`INVALID_SILKSCREEN_OPTIONS`、`INVALID_SILKSCREEN_PLAN`、`INVALID_EDIT_CALLBACKS`）。
- `executeSilkscreenEdit` 在调用 `readDrc` 之前先执行 `BASELINE_DRIFT` 校验，且仅在 `status === 'PASS'` 且实际发生修改时触发 `saveDocument()`（`NO_OP` 不写盘）。

核心工具对器件本体布局只读，不自动移动器件坐标，不依赖私有构建的 `PCB_Dfm`。

## 物理拓扑、规则与受控改线

- 拓扑支持直线、铜层圆弧（`arcs`）、通孔、盲埋孔精确层跨度、全部常见/多边形焊盘、`pouredMil` `nonzero` 挖空与热风焊盘开口十字辐条（`fill: false, lineWidth > 0`）。
- 8 条规则：`LONG_DIAGONAL_TRUNK`、`SHORT_SEGMENT_STAIRCASE`、`REDUNDANT_DETOUR`、`SAME_NET_REDUNDANT_LOOP`、`VIA_IN_SMD_PAD`、`CLOSE_DRILL_HOLES`、`NET_CLEARANCE_VIOLATION`、`EXCESSIVE_NECKDOWN_LENGTH`。
- `pcb_repair_plan` 支持：
  - 默认剪除保持连通的同网冗余环路；
  - `repairNeckdowns: true` 原位加宽长缩颈；
  - `relocateViaInPad: true` 外移普通盘中孔，并自动为搭接在过孔铜环上的非孔心端接走线生成同层短引桥，受全板规则与拓扑双重校验；
  - `allowLayerJump: true` 双层板单层受阻时换层绕障；
  - `rebuildPours: true`（默认 `false`）：仅跳过未锁定的可重建 `pouredMil`，使内电层已铺铜的四层板可在后续同事务重建中安全布设新通孔；锁定或孤立覆铜仍作为硬障碍拦截。
- `pcb_track_edit_apply` 写入需 `apply: true` 与 `sessionId`；含过孔增删须在计划中显式设 `allowViaChanges: true`。启用 `rebuildPours: true` 时在 `CommandGroup` 内调用 `rebuildCopperRegionsByLayer`，撤销时在 `undoLastCommandGroup` 后重新重建对应层并核对指纹。

## 多文件 `.eprj3` / `.epcb2` / `.esch2` 离线解析

```sh
node src/inspect.mjs eprj3-list PROJECT_DIR
node src/inspect.mjs eprj3 PROJECT_DIR [PCB_UUID]
node src/inspect.mjs epcb2 FILE.epcb2
node src/inspect.mjs circuit PROJECT_DIR [PCB_UUID]
```

`src/core/eprj3-parser.mjs` 合并多份日志（按 `ticket`/`client` 归并），解析 `PCB`、`FOOTPRINT` 与多页原理图 `SCH_PAGE` / `SYMBOL` / `DEVICE`（`.esch2`）。存在 `.esch2` 时 `loadEprj3Project` 自动返回 `schematic`，缺失时返回 `null`。

## 公开量化评测与真机闭环

详见 [benchmarks.md](benchmarks.md)。`npm run benchmark` 输出离线 7 场景对比、密集 QFP 阵列、4 层 120 器件参考板与 100/300/1000 器件规模基准。宿主机运行 `npm run benchmark:live` 追加 5 个无头真机场景：

| 场景 | 目标工程 | 验证内容 |
|---|---|---|
| `baseline` | 双层官方样本 | 叠层、默认净距、丝印、覆铜与热风辐条覆盖完整性及耗时 |
| `repairAndRebuild` | 双层官方样本 | U 形绕弯自动修直、顶层覆铜重建、保存及原生 DRC Δ ≤ 0 |
| `viaAndSilkscreen` | 双层官方样本 | GND 通孔双层重建保存及首个可见 `Designator` 修改与撤销复验 |
| `drcRollback` | 双层官方样本 | DRC 退化自动撤销、指纹复验与磁盘目录 SHA-256 零变动 |
| `reference4LayerLive` | 4 层 120 器件参考板 | 4 层覆铜基线、并发采集耗时、复合改线+移孔+双层换层+覆铜重建（`9 → 0`）、120 位号重排（`16 → 0`）、USB 差分/跨分割/电路语义诊断 |
