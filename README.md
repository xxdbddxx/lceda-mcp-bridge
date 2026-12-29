# PCBilot (`lceda-mcp-bridge`) 1.1.0

面向嘉立创 EDA 专业版（JLCEDA Pro）的本机 MCP stdio 服务与离线分析工具链，提供 `lceda.board/v1` 毫米统一模型、物理拓扑与规则审计、叠层阻抗/载流/回流与电路语义检查、受控原子局部改线/移孔/覆铜重建/丝印重排，以及零依赖多层 SVG 差异渲染。

## 与常见做法的机制对比

| 维度 | 裸 CLI 脚本调用 | 事后被动 Diff 工具 | PCBilot 受控原子事务闭环 |
|---|---|---|---|
| 写入前作用域锁死 | 无 | 无 | 核对文档 UUID、SHA-256 基线指纹、授权网络/层、锁定图元与 `allowViaChanges` |
| 覆铜几何覆盖 | 依赖原始轮廓 | 通常仅比对线段 ID | 支持 `pouredMil` `nonzero` 挖空、孤岛、热风焊盘开口十字辐条与铜层圆弧 |
| 复合事务与覆铜重建 | 分步调用无事务 | 不执行写入 | `CommandGroup` 内原子提交线+孔，支持 `rebuildPours: true` 同步重建并复验 |
| 回归自动回滚 | 无 | 仅提示差异 | 拓扑/规则/原生 DRC 退化时原子撤销并重建覆铜、复核基线指纹，失败退回目录备份 |
| 物理与电路语义审计 | 无 | 无 | 微带/带状线与差分阻抗、IPC-2221 载流、跨分割、去耦回路、RC 旁路与 Kelvin 采样 |

离线 7 场景合成矩阵中，`pcbilot-guarded` 合法修复、越界拦截、回滚与失败后完整性均为 `100%`；`raw-cli` 与 `diff-only` 的越界拦截、回滚与失败后完整性均为 `0%`。完整离线与 JLCEDA Pro `4.1.128` 无头真机数据见 [benchmarks.md](docs/benchmarks.md)。

## 4 层 120 器件公开参考板对比效果

以下两张对比图由 [generate-showcase-assets.mjs](scripts/generate-showcase-assets.mjs) 直接基于 MIT-NC 参考工程 `test/fixtures/reference-4layer-mcu/`（120 器件 / 300 焊盘 / 4 铜层）确定性生成。

### 走线与过孔自动修复（长斜线 / 阶梯 / U 绕弯 / 闭环剪枝 / VBUS 缩颈 / 双层换层）

![4-Layer Reference Board Routing Diff](./docs/assets/reference-4layer-routing-diff.svg)

### 全板丝印位号就近避障治理（16 处冲突与歧义 → 0）

![4-Layer Reference Board Silkscreen Diff](./docs/assets/reference-4layer-silkscreen-diff.svg)

## 运行模式

| 模式 | 启动命令 | 工具范围 |
|---|---|---|
| 推荐给 JLCEDA Pro 4.1.70+ | `node src/mcp.mjs --mode cli` | **14 个核心工具**，无需安装扩展 |
| 默认兼容模式 | `node src/mcp.mjs --mode all` | **42 个工具**（14 个核心 + 26 个 3.2.x WebSocket 桥接 + 2 个旧版审查） |

支持 `--mode=cli`。命令行优先于环境变量 `LCEDA_MCP_MODE`；非法值报 `INVALID_MCP_MODE` 并以状态码 1 退出。

### 14 个核心工具速览

| 分类 | 工具名 | 用途 |
|---|---|---|
| 会话诊断 | `eda_cli_status`, `eda_cli_document` | 检查本机官方 CLI 连通性、活动会话与当前文档 UUID（隐藏标题与路径） |
| 冻结采集 | `pcb_model_capture`, `pcb_model_page` | 按句柄冻结 `lceda.board/v1` 毫米模型并分页读取（含 `rawMil` 原生单位标注） |
| 拓扑与规则 | `pcb_model_topology`, `pcb_model_rules` | 网络连通性、覆铜覆盖缺口与 8 条走线/钻孔/净距/缩颈规则筛查 |
| 物理与电路 | `pcb_model_physics`, `pcb_model_circuit` | 阻抗、载流、跨分割、回流孔、去耦回路、RC 滤波旁路与 Kelvin 采样审计 |
| 受控改线事务 | `pcb_edit_plan_create`, `pcb_edit_plan_verify`, `pcb_repair_plan`, `pcb_track_edit_apply` | 建立作用域计划、规划自动修线/剪环/加宽/移孔/换层（可选 `rebuildPours`）、原子执行与自动撤销 |
| 丝印治理事务 | `pcb_silkscreen_plan`, `pcb_silkscreen_apply` | 5 项可见 `Designator` 审计、紧邻器件避障重排、回读验证与 DRC 回归回滚 |

## 快速使用

环境要求：Node.js `24.14`，零额外第三方运行时依赖。在仓库根目录运行 `npm ci`。

### MCP 配置

将路径替换为本机仓库绝对路径：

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

### 离线与在线 CLI（`src/inspect.mjs`）

```sh
node src/inspect.mjs doctor
node src/inspect.mjs sessions
node src/inspect.mjs document SESSION_ID
node src/inspect.mjs analyze SESSION_ID PCB_UUID
node src/inspect.mjs physics SESSION_ID PCB_UUID
node src/inspect.mjs physics SNAPSHOT.json
node src/inspect.mjs circuit SNAPSHOT_OR_EPRJ3 [PCB_UUID]
node src/inspect.mjs circuit SESSION_ID PCB_UUID
node src/inspect.mjs eprj3-list sample/project.eprj3
node src/inspect.mjs eprj3 sample/project.eprj3 [PCB_UUID]
node src/inspect.mjs svg SNAPSHOT_OR_EPRJ3 [OUT.svg]
node src/inspect.mjs svg-diff BEFORE.json AFTER.json [OUT.svg]
```

### 测试与基准复现

```sh
npm test                  # 271 项离线单元测试
npm run benchmark         # 离线对比矩阵、密集板、4 层参考板与规模基准
npm run benchmark:live    # 宿主机 JLCEDA Pro 4.1.128 5 场景真机无头闭环
```

详细数据约定、多文件 `.eprj3`/`.esch2` 解析规则与真机恢复步骤见 [board-model.md](docs/board-model.md)。

## 安全边界与工程限制

- **器件布局只读**：核心工具不自动移动器件本体坐标，也不依赖仅私有化构建可用的 `PCB_Dfm`。
- **闭式估算边界**：阻抗与载流采用闭式工程估算，叠层不全时返回 `STACKUP_INCOMPLETE`，不能替代电磁场仿真或制程实测。
- **离线工程路径隔离**：MCP `pcb_model_capture` 仅面向在线 `cli | bridge` 会话，不接受任意本地文件系统路径；离线 `.eprj3`/`.esch2` 工程读取限定于本地 CLI `inspect.mjs`。
- **默认预览与覆铜锁保护**：所有写入默认 `apply: false`；`planTrackRepairs` 默认将全部 `pouredMil` 作为硬障碍，仅显式传 `rebuildPours: true` 时跳过未锁定可重建覆铜。未重建或含不支持曲线的覆铜报告 `UNPARSED_POURS`。
- **密钥与样本隔离**：**禁止提交或分发含本机配对密钥的 `.eext` 和 `.local/config.json`。** 仅在授权工程或隔离副本上运行写入操作。

## 许可协议

本仓库（含源码、4 层参考工程夹具及 `docs/assets/` 生成资产）采用 **MIT Non-Commercial License (MIT-NC)**，详情见 [LICENSE](LICENSE)。允许非商业学习、学术研究、非商业技术评测与非商业开源协作；未经版权持有人书面授权严禁用于商业用途。
