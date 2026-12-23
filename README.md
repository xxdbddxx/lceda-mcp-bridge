# LCEDA MCP Bridge 0.8.0

用于嘉立创 EDA 专业版的本机 MCP stdio 服务。可读取 PCB、分析网络与走线、预览局部改线，并在授权后执行和复核。

## 选择运行模式

| 模式 | 启动命令 | 工具范围 |
|---|---|---|
| 推荐给 JLCEDA Pro 4.1.70+ | `node src/mcp.mjs --mode cli` | 10 个官方 CLI、毫米模型与受控改线工具，无需安装扩展 |
| 默认兼容模式 | `node src/mcp.mjs --mode all` | 38 个工具，含上述 10 个、26 个 3.2.x WebSocket 桥接工具及 2 个旧版审查工具 |

也支持 `--mode=cli`。命令行优先于环境变量 `LCEDA_MCP_MODE`，未设置时使用 `all`。非法值报 `INVALID_MCP_MODE` 并以状态码 1 退出。更改模式后重启 MCP 进程。

## 能力与范围

- 两个数据源共用 `lceda.board/v1` 毫米模型。拓扑分析按实际线宽计算胶囊形铜线接触，支持旋转焊盘、通孔和已重建实心覆铜的 `nonzero` 挖空与孤岛。
- 8 条规则检查长斜线、阶梯、绕行、同网冗余环路、SMD 焊盘内孔、近钻孔、分级净距和长缩颈。
- 对开放线链先尝试直连、L 形和单调 Z 形，再按需进行受界正交 A* 搜索和 45° 切角。环路需另行判断删边。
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
node src/inspect.mjs eprj3-list sample/project.eprj3
node src/inspect.mjs eprj3 sample/project.eprj3 PCB_UUID
npm test
npm run benchmark
```

在线分析前先确认会话和当前 PCB。离线命令及评测无需连接 EDA。评测中的 DRC 由回调模拟。详见[模型、规则参数与恢复流程](docs/board-model.md)。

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
