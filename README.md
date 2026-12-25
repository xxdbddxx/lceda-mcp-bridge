# LCEDA MCP Bridge 1.0.0

用于嘉立创 EDA 专业版的本机 MCP stdio 服务。可读取 PCB、分析网络与走线、预览局部改线，并在授权后执行和复核。

## 选择运行模式

| 模式 | 启动命令 | 工具范围 |
|---|---|---|
| 推荐给 JLCEDA Pro 4.1.70+ | `node src/mcp.mjs --mode cli` | 13 个核心工具，含物理核查和丝印规划、应用，无需安装扩展 |
| 默认兼容模式 | `node src/mcp.mjs --mode all` | 41 个工具，含上述 13 个、26 个 3.2.x WebSocket 桥接工具及 2 个旧版审查工具 |

也支持 `--mode=cli`。命令行优先于环境变量 `LCEDA_MCP_MODE`，未设置时使用 `all`。非法值报 `INVALID_MCP_MODE` 并以状态码 1 退出。更改模式后重启 MCP 进程。

## 能力与范围

- 官方 CLI 通过 `PCB_Layer.getStackup` 和 `PCB_Drc.getCurrentRuleConfiguration`、`getNetRules`、`getNetByNetRules` 读取叠层与板级规则，与离线 `.epcb2` 统一归一化。盲埋孔按已解析的起止层精确计算连通，跨度未知时报告覆盖缺口。
- 在编辑计划中显式授权 `allowViaChanges: true` 才能原子提交线段和通孔增删。规划可分别开启 `relocateViaInPad: true` 外移普通盘中孔、`allowLayerJump: true` 双层换层绕障。
- `pcb_model_physics` 和 `inspect.mjs physics` 提供微带、带状线单端阻抗及 IPC-2221 保守载流估算。通过 MCP 指定差分对可估算边缘耦合差分阻抗。叠层不全返回 `STACKUP_INCOMPLETE`，不输出电气估算。另按走线与参考铜边界的解析交点检查跨分割，核查换层回流孔和本地去耦回路长度。
- `pcb_silkscreen_plan` 检查全板可见 `Designator` 的压焊盘、压孔、文字重叠、越板框及归属歧义，优先紧邻所属器件避障重排。`pcb_silkscreen_apply` 默认预览，授权后写入并回读属性。

核心工具对器件本体布局（Component placement）只读，不自动移动器件坐标，也不依赖仅私有化构建可用的 `PCB_Dfm`。阻抗和载流采用闭式工程估算，不能替代电磁场仿真或制程实测。

### 拓扑、规则与事务

- 两个数据源共用 `lceda.board/v1` 毫米模型。拓扑分析支持直线、铜层圆弧（`arcs`）、通孔、旋转焊盘、圆角矩形（`RECT` roundness）、正多边形（`NGON`）和复杂多边形（`POLYGON`）焊盘。
- 已重建的 `pouredMil` 支持实心铜的 `nonzero` 挖空、孤岛和热风焊盘开口十字辐条（`fill: false, lineWidth > 0`）。官方覆铜样板实测 `coverage.complete: true`。
- 8 条规则检查长斜线、阶梯、绕行、同网冗余环路、SMD 焊盘内孔、近钻孔、分级净距和长缩颈。
- 开放线链先尝试直连、L 形和单调 Z 形，再按需进行受界正交 A* 搜索和 45° 切角。规划器默认在保持连通的前提下择优剪除同网冗余环路（`SAME_NET_REDUNDANT_LOOP`）。启用 `repairNeckdowns: true` 后，可对通过全板净距校验的长缩颈（`EXCESSIVE_NECKDOWN_LENGTH`）原位加宽。
- `pcb_track_edit_apply` 可选 `rebuildPours: true`，在 `beginCommandGroup` 开启的事务内调用 `eda.pcb_PrimitivePour.rebuildCopperRegionsByLayer`。复验用 `allowPouredLayers` 限定覆铜变化范围。回退时用 `undoLastCommandGroup` 原子撤销改线，再重建受影响层并核对指纹。
- 受控改线核对文档、基线指纹、网络和层。支持原生 `CommandGroup` 会话内自动撤销、复验后按需保存，以及独立目录的 SHA-256 备份与恢复。撤销耗时取决于客户端和工程规模。
- 可离线合并文件夹工程的多份日志。公开合成评测覆盖修改范围、故障恢复、密集障碍与模型规模。

## 快速使用

使用 Node.js 24.14 和 npm，在仓库根目录运行 `npm ci`。将以下配置中的路径改为本机绝对路径。

```json
{
  "mcpServers": {
    "lceda": {
      "command": "node",
      "args": ["/absolute/path/lceda-mcp-bridge/src/mcp.mjs", "--mode", "cli"]
    }
  }
}
```

```sh
node src/inspect.mjs doctor
node src/inspect.mjs sessions
node src/inspect.mjs document SESSION_ID
node src/inspect.mjs analyze SESSION_ID PCB_UUID
node src/inspect.mjs physics SESSION_ID PCB_UUID
node src/inspect.mjs physics SNAPSHOT.json
node src/inspect.mjs eprj3-list sample/project.eprj3
node src/inspect.mjs eprj3 sample/project.eprj3 PCB_UUID
npm test
npm run benchmark
```

在线分析前先确认会话和当前 PCB。`npm test` 与 `npm run benchmark` 纯离线，合成评测用回调模拟 DRC。`v1Capabilities` 覆盖盘中孔外移与换层、四层板物理核查和 2×3 阻容阵列位号重排。

仅在宿主机显式运行 `npm run benchmark:live`（`--live`）时追加真机评测。它校验固定官方样本，在 `os.tmpdir()` 独立副本中新建无界面会话，检查叠层、净距规则、丝印与覆铜基线，验证自动修线、GND 通孔双层重建保存、位号偏移与撤销，以及原生 DRC 退化后的回滚和磁盘完整性。详见[样本路径、规则参数与恢复流程](docs/board-model.md)。

## 安全边界

- 局部改线默认预览。写入前暂停并发编辑，备份完整工程并核对授权范围。超时后先回读，避免重复写入。
- 未重建或包含不支持曲线的覆铜会报告 `UNPARSED_POURS`。改线后复核原生重建结果、DRC、回流及工艺要求。规则零命中不能证明可投产。
- 仅在使用旧桥接时，运行 `npm run build`，在 3.2.x 扩展管理器导入本机构建的扩展，允许外部交互并选择「MCP 桥接 → 连接本机服务（只读）」。默认地址为 `127.0.0.1:32179`。写入须在扩展菜单另行开启。
- **禁止提交或分发含本机配对密钥的 `.eext` 和 `.local/config.json`。** 仅连接可信客户端，未经授权不得外发工程或快照。

## 兼容模式的变更审查


要检查一次 LED 改线有没有影响其他网络，可以在同一个 MCP 进程中执行以下步骤。

1. 调用 pcb_review_capture，传入当前 documentUuid 和 allowedNets 数组，例如 ["LED"]。默认没有任何可变更网络。保留返回的 handle。
2. 在 EDA 中完成修改。工具不自动执行写入。
3. 调用 pcb_review_compare，传入原 documentUuid 和 handle。比较使用记录时的网络范围。新建记录会替换旧记录，重启进程后记录失效。

BLOCK 表示发现范围外改动、锁定组几何变化或铜层数量变化。IN_SCOPE 仅表示本次所检查的几何变化在允许范围内。结果不会阻止写入，也不能用于还原文件。请先保存原生工程备份。

### 离线复核

将 pcb_board_geometry 的两次结果分别保存为原始 JSON，单位为 mil。离线使用时自行确认两份数据来自同一块板。

```sh
node src/review-cli.mjs before.json after.json LED
node --test test/review.test.mjs test/review-session.test.mjs
```

命令行比较退出码为 0（符合范围）、2（发现越界）或 1（输入或运行错误）。测试无需登录 EDA。

| 可复现测试 | 预期结果 |
|---|---|
| 反向并拆分水平、垂直及精确 45° 线段 | 无变化 |
| 仅允许 SIG 缩短 50 mil | IN_SCOPE，长度减少 1.27 mm |
| 无授权时等长平移、改线宽、过孔移动 | BLOCK |
| 已允许的网络中删除锁定线，或变更铜层数 | BLOCK |
| 在其他文档使用原有记录 | 报错，拒绝比较 |

按网络、锁定状态分组，直线以层、线宽、方向和端点事件比较。sampleMil 列出部分变化事件，坐标单位为 mil。其他角度按整段比较，浮点舍入或重新分段可能产生额外差异。报告不覆盖弧线、折线对象、元件、焊盘、铜皮、阻焊及电气连通。允许某网络意味着该网络全部未锁定直线和过孔都在范围内。读数来自多次 API 查询，请勿在采集期间并发编辑。
