# LCEDA MCP Bridge

在嘉立创 EDA 专业版中读取 PCB、预览修改、执行授权操作并回读检查。适用于支持 MCP stdio 的客户端。

本仓库从已有的本机桥接器 0.6.3 开始公开维护。首个提交导入通用源码与测试，未包含个人板卡、板级脚本和本机安装包。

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

## 能力与限制

- 查询器件、网络、图层、走线、铺铜及规则区域，运行原生 DRC。
- 移动器件、调整板框、编辑铜线和过孔、管理铺铜与禁布区域。写入须在扩展菜单手动开启。支持 apply 的工具默认预览。保存与重建等操作请先核对工具说明。
- 修改前通过 pcb_project_backup 保存原生工程。导出受工程权限和 5 MiB 上限约束。修改后重新读取实际几何并复核 DRC、连通及制造要求。
- scripts/ 中提供局部路径搜索与过孔去重函数，需调用方提供边界、障碍和设计约束。
- 自动化测试使用本机网络与模拟 EDA API，未覆盖真实客户端的全部版本和画布行为。

**请勿分发本机构建包。** .local/config.json 和 .eext 含本机配对密钥。更换密钥后需要重新构建并导入扩展。仅连接可信的 MCP 客户端，向外部模型发送板级数据前确认项目授权。

[官方扩展 API](https://prodocs.lceda.cn/cn/api/) · [扩展 SDK](https://github.com/easyeda/pro-api-sdk)
