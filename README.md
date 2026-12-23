# LCEDA MCP Bridge

在嘉立创 EDA 专业版中读取 PCB、预览修改、执行授权操作并回读检查。适用于支持 MCP stdio 的客户端。

本仓库从已有的本机桥接器 0.6.3 开始公开维护。首个提交导入通用源码与测试，未包含个人板卡、板级脚本和本机安装包。

## 0.7.0 只读模型

可通过官方桌面 CLI 或本机扩展读取当前 PCB。新增 4 个 MCP 工具，支持会话发现、文档确认、快照摘要与分页。官方 CLI 路径无需安装扩展。参见[使用步骤与数据约定](docs/board-model.md)。

## 本机运行

使用 Node.js 24 和 npm。在仓库根目录运行以下命令。

```sh
npm ci
npm test
npm run build
npm run status
```

1. 在 EDA 专业版扩展管理器导入 outputs/ 生成的 .eext，开启外部交互权限。扩展清单当前针对 3.2.x，其他版本需实测。
2. 打开 PCB，选择「MCP 桥接 → 连接本机服务（只读）」。服务默认监听 127.0.0.1:32179。
3. 将 MCP 客户端的启动程序设为 node，参数为本仓库 src/mcp.mjs 的绝对路径。在 Codex 中也可从项目根目录执行下列 PowerShell 命令。

```powershell
codex mcp add lceda -- node (Resolve-Path ./src/mcp.mjs).Path
```

4. 依次查询 eda_status、eda_document、pcb_components。将当前 PCB UUID 作为 documentUuid 传给板级工具。

## 限定改板范围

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

## 能力与限制

- 查询器件、网络、图层、走线、铺铜及规则区域，运行原生 DRC。
- 移动器件、调整板框、编辑铜线和过孔、管理铺铜与禁布区域。写入须在扩展菜单手动开启。支持 apply 的工具默认预览。保存与重建等操作请先核对工具说明。
- 修改前通过 pcb_project_backup 保存原生工程。导出受工程权限和 5 MiB 上限约束。修改后重新读取实际几何并复核 DRC、连通及制造要求。
- scripts/ 中提供局部路径搜索与过孔去重函数，需调用方提供边界、障碍和设计约束。
- 自动化测试使用本机网络与模拟 EDA API，未覆盖真实客户端的全部版本和画布行为。

**请勿分发本机构建包。** .local/config.json 和 .eext 含本机配对密钥。更换密钥后需要重新构建并导入扩展。仅连接可信的 MCP 客户端，向外部模型发送板级数据前确认项目授权。

[官方扩展 API](https://prodocs.lceda.cn/cn/api/) · [扩展 SDK](https://github.com/easyeda/pro-api-sdk)
