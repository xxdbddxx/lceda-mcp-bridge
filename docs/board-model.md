# 只读采集与 PCB 模型 v1

适用于 Node.js 24.14 或更新的 24.x。新工具只读取编辑器中的当前 PCB，不新建、打开、切换、保存或关闭工程。已有扩展写入工具的权限机制不变。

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

第二阶段的四个工具只读 PCB。按以下顺序使用，前两步都传入采集所得的 `handle` 和 `documentUuid`。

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
| rawMil | arcs、polylines、pours、fills、regions 的原生记录。页接口直接按这五个名称查询 |

长度默认 mm，旋转单位为度，保留原坐标轴。1 mil = 0.0254 mm。shapeRawMil、holeRawMil 和 rawMil 中的几何沿用原生 mil，分页时以 sectionUnits 为准。模型保留 ID 并排序，重复 ID、悬空焊盘引用、缺失集合及不支持的输入会报错。采集是多次查询，不能检测同一文档内所有并发修改。记录没有物理叠层、完整异形焊盘、封装障碍、重建铜皮等全部信息，不能据此直接判断连通、阻抗、载流或可制造性。

## 兼容性与诊断

- 官方文档给出的最低 CLI 版本为 4.1.70。本次实测桌面版 4.1.128，使用其 open、session list、invoke 接口。其他版本先以本机 --help 和 doc api 为准。
- CLI_NOT_FOUND 检查可执行文件。CLI_NOT_READY 检查桌面服务和版本。SESSION_NOT_ALIVE 或 STALE_OR_MISMATCHED_MODEL 时重新查询会话及文档。CLI_FAILURE 先查看客户端状态，避免盲目重试。
- 不接受来自 MCP 的任意代码、脚本路径或启动参数。内置只读脚本与参数分开传递。invoke 预算 30 秒，子进程上限 35 秒、单路输出上限 32 MiB。超时不保证编辑器内代码立即停止。
- 扩展使用旧版 RPC，器件按 20 个一页采集。原生 CLI 与扩展在不同客户端版本上的可用性需分别验证。

参考 [官方 CLI](https://github.com/easyeda/easyeda-client-cli)、[文件夹工程说明](https://github.com/easyeda/easyeda-eprj3-format)。

## 第三阶段补充

### 受控局部改线

当前 MCP 共注册 38 个工具。开篇的只读说明适用于采集工具。改线分两步进行。

- `pcb_repair_plan` 只读生成长斜线、短段阶梯和冗余绕行的修复建议及合并补丁。
- `pcb_track_edit_apply` 默认 `apply: false`，预览删增数量、影响范围和长度变化。显式设置 `apply: true` 后，执行器检查授权网络、铜层、锁定线段和基线指纹，通过后才写入并回读复验。`ROLLBACK_REQUIRED` 表示需要恢复，评测脚本会另行调用恢复函数并核对目录摘要。

### 离线解析

运行 `node src/inspect.mjs epcb2 <FILE.epcb2>`。解析器 `src/core/eprj3-parser.mjs` 按文档 UUID 隔离记录，优先保留较大 ticket，同票按 client 排序归并，处理记录删除与文档删除。对器件明确引用的 FOOTPRINT，将封装焊盘实例化到板上坐标。

### 公开量化评测

~~~sh
node src/benchmark-matrix.mjs
node src/benchmark-matrix.mjs --markdown
~~~

两条命令分别输出 JSON 和 Markdown。七个合成场景共用本地文件模拟器，无需启动 EDA。`raw-cli` 和 `diff-only` 使用预编写补丁，后者另做事后线段 ID 差异比对。`pcbilot-guarded` 自动规划合法修复。三种模式均修好 3/3，受控模式另拦截 2/2、恢复 2/2，四项失败场景最终摘要均与初始一致。断网通过丢失线段模拟，DRC 增量 +2 由回调注入。报告中的 `after` 取自恢复前。

规模测试每器件两焊盘、一网三段线，每两网一孔，每百网一处长斜线。100、300、1000 器件的模型 JSON 实测分别为 88,787、270,449、909,249 字节。模型达到 32 MiB 时建议分块，此估算不含 CLI 封装。计时从建模到修复规划，规则评估复用拓扑结果，规划器包含自身复核。耗时与堆用量差值随运行环境和垃圾回收变化，未测峰值内存或在线采集延迟。
