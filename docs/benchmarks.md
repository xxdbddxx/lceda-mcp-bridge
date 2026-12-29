# PCBilot 1.1.0 量化基准报告

本文记录 `lceda-mcp-bridge` `1.1.0` 的可复现离线合成基准、4 层 120 器件公开参考板评测，以及 JLCEDA Pro 4.1.128 无头真机闭环（HIL）实测结果。所有数据均直接取自仓库内 `src/benchmark-matrix.mjs` 的一次完整运行输出，不包含任何私有工程数据。

## 复现命令与测试环境

- 运行环境：Windows、Node.js `24.14.0`、JLCEDA Pro `4.1.128.eafc08c8`（仅 `--live` 模式调用）。
- 离线单元测试：`npm test`（`271 / 271` 通过，无 EDA 依赖）。
- 离线基准报告：`npm run benchmark`（等价于 `node src/benchmark-matrix.mjs --markdown`）。
- 真机闭环基准：`npm run benchmark:live`（等价于 `node src/benchmark-matrix.mjs --live --markdown`，仅在 `os.tmpdir()` 独立副本与新建无头会话中运行）。

## 离线 7 场景安全对比矩阵

三种模式共用本地文件模拟器与模拟 DRC 回调。`raw-cli` 与 `diff-only` 接收预编写补丁，后者另计算线段 ID 差异；`pcbilot-guarded` 执行自动规划、范围预检、执行后复验与失败恢复。

| Mode | Valid fixes (3) | Blocked (2) | Rolled back (2) | Integrity (4) |
|---|---:|---:|---:|---:|
| raw-cli | 100% | 0% | 0% | 0% |
| diff-only | 100% | 0% | 0% | 0% |
| pcbilot-guarded | 100% | 100% | 100% | 100% |

| Mode | Scenario | Status | Reason | Writes | Violations | Length mm | Connected after | DRC Δ | Restored | Intact |
|---|---|---|---|---:|---|---|---|---:|---|---|
| raw-cli | fix-long-diagonal | APPLIED | - | 1 | 1 → 0 | 1.000 → 1.290 | true | 0 | false | false |
| raw-cli | fix-staircase | APPLIED | - | 1 | 1 → 0 | 1.400 → 1.276 | true | 0 | false | false |
| raw-cli | fix-redundant-detour | APPLIED | - | 1 | 1 → 0 | 4.000 → 2.000 | true | 0 | false | false |
| raw-cli | block-out-of-scope-net | APPLIED | - | 1 | 1 → 1 | 4.000 → 6.000 | true | 0 | false | false |
| raw-cli | block-locked-line | APPLIED | - | 1 | 1 → 0 | 4.000 → 2.000 | true | 0 | false | false |
| raw-cli | rollback-topology-regression | APPLIED | - | 1 | 1 → 0 | 4.000 → 0.000 | false | 0 | false | false |
| raw-cli | rollback-drc-regression | APPLIED | - | 1 | 1 → 0 | 4.000 → 2.000 | true | 2 | false | false |
| diff-only | fix-long-diagonal | APPLIED | - | 1 | 1 → 0 | 1.000 → 1.290 | true | 0 | false | false |
| diff-only | fix-staircase | APPLIED | - | 1 | 1 → 0 | 1.400 → 1.276 | true | 0 | false | false |
| diff-only | fix-redundant-detour | APPLIED | - | 1 | 1 → 0 | 4.000 → 2.000 | true | 0 | false | false |
| diff-only | block-out-of-scope-net | APPLIED | - | 1 | 1 → 1 | 4.000 → 6.000 | true | 0 | false | false |
| diff-only | block-locked-line | APPLIED | - | 1 | 1 → 0 | 4.000 → 2.000 | true | 0 | false | false |
| diff-only | rollback-topology-regression | APPLIED | - | 1 | 1 → 0 | 4.000 → 0.000 | false | 0 | false | false |
| diff-only | rollback-drc-regression | APPLIED | - | 1 | 1 → 0 | 4.000 → 2.000 | true | 2 | false | false |
| pcbilot-guarded | fix-long-diagonal | PASS | - | 1 | 1 → 0 | 1.000 → 1.290 | true | 0 | false | false |
| pcbilot-guarded | fix-staircase | PASS | - | 1 | 1 → 0 | 1.400 → 1.276 | true | 0 | false | false |
| pcbilot-guarded | fix-redundant-detour | PASS | - | 1 | 1 → 0 | 4.000 → 2.000 | true | 0 | false | false |
| pcbilot-guarded | block-out-of-scope-net | BLOCKED | OUT_OF_SCOPE_NET | 0 | 1 → 1 | 4.000 → 4.000 | true | 0 | false | true |
| pcbilot-guarded | block-locked-line | BLOCKED | LOCKED_LINE | 0 | 1 → 1 | 4.000 → 4.000 | true | 0 | false | true |
| pcbilot-guarded | rollback-topology-regression | ROLLBACK_REQUIRED | TOPOLOGY_REGRESSION | 1 | 1 → 0 | 4.000 → 0.000 | false | 0 | true | true |
| pcbilot-guarded | rollback-drc-regression | ROLLBACK_REQUIRED | NATIVE_DRC_REGRESSION | 1 | 1 → 0 | 4.000 → 2.000 | true | 2 | true | true |

## 密集障碍板（0.5 mm QFP 阵列）

双层合成板含 36 颗旋转焊盘（0.5 mm 间距）、禁布区、内挖空实心 GND 覆铜及全部 8 条规则的预置命中。规划器完成 6 项自动修复（含 3 路正交 A* 跨间隙绕障与 1 路同网冗余环路剪枝），风格项清零，保留 4 项非目标制造问题。

| Rule | Initial findings |
|---|---:|
| LONG_DIAGONAL_TRUNK | 4 |
| SHORT_SEGMENT_STAIRCASE | 1 |
| REDUNDANT_DETOUR | 1 |
| VIA_IN_SMD_PAD | 1 |
| SAME_NET_REDUNDANT_LOOP | 1 |
| CLOSE_DRILL_HOLES | 1 |
| NET_CLEARANCE_VIOLATION | 1 |
| EXCESSIVE_NECKDOWN_LENGTH | 1 |

| GND connected / cutout isolated | A* crossings | Connectivity preserved | Style remaining | Manufacturing remaining |
|---|---:|---|---:|---:|
| true | 3 | true | 0 | 4 |

## 1.0.0 专项能力校验

| Scenario | Measurements |
|---|---|
| viaAndLayerJump | viaInPadBefore: 1, viaInPadAfter: 0, layerJumpViasAdded: 2, styleAfter: 0, connectivityPreserved: true |
| physicsAudit | impedanceStatus: OK, singleEndedCount: 3, differentialPairsMatched: 1, splitPlaneFindings: 2, decouplingFindings: 1 |
| silkscreenAdjacency | findingsBefore: 17, findingsAfter: 0, repositionedCount: 6 |

## 4 层 120 器件公开参考板（离线）

工程位于 `test/fixtures/reference-4layer-mcu/`（MIT-NC），含 QFP-48、SOIC-8 Buck 与电流检测、USB 差分对、`10mR` 采样电阻、RC 滤波支线、120 个可见位号及配套 `.esch2` 原理图。

| Metric | Value |
|---|---:|
| Copper layers / Components / Pads | 4 / 120 / 300 |
| Schematic components | 120 |
| Track/via rules (before → after) | 9 → 0 |
| Via-in-pad relocated / Layer-jump vias added | 1 / 2 |
| Silkscreen violations (before → after) | 16 → 0 |
| USB diff pair / Split crossings / Decoupling findings | 1 / 3 / 7 |
| Circuit semantics findings | 2 |
| Split-diff SVG bytes | 131945 |

## 规模与内存基准（100 / 300 / 1000 器件）

本地 CPU 与堆差值排除 CLI 传输开销；堆差值受运行期间垃圾回收影响，不代表峰值内存。序列化模型 JSON 达到 32 MiB 时建议分块处理。

| Components | Pads | Nets | Lines | Vias | Findings | Proposals | boardModel ms | analyzeTopology ms | evaluateRules ms | planTrackRepairs ms | Total ms | Heap Δ bytes | JSON bytes | Within limit | Chunk |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 100 | 200 | 100 | 300 | 50 | 1 | 1 | 4.183 | 2.511 | 3.030 | 4.520 | 14.245 | -19296 | 88787 | true | false |
| 300 | 600 | 300 | 900 | 150 | 3 | 3 | 6.405 | 5.223 | 2.588 | 7.892 | 22.108 | 12476960 | 270449 | true | false |
| 1000 | 2000 | 1000 | 3000 | 500 | 10 | 10 | 17.173 | 14.143 | 11.064 | 23.260 | 65.641 | 15239424 | 909249 | true | false |

## 真机无头闭环评测（JLCEDA Pro 4.1.128）

前 4 个场景基于官方双层样本 `eprj3-example.eprj3`（`PCB 31fcc6617aca97ff`），第 5 个场景基于公开 4 层 120 器件参考板 `reference-4layer-mcu.eprj3`（`PCB 4400120044001200`）。计时包含 CLI 进程通信与客户端重建耗时。

| Scenario | Total ms | Native DRC | Measurements |
|---|---:|---|---|
| baseline | 4413.792 | Total 14 | Coverage complete: true, unknown: [], pours: 2, thermal spokes: 32, snapshot: 2035.873 ms, DRC: 2368.461 ms, stackup valid: true, default clearance: 0.10199878 mm, silkscreen: 36 |
| repairAndRebuild | 20438.216 | Δ -1 | PASS, saved: true, rebuilt layers: 1, style violations: 0, coverage complete: true |
| viaAndSilkscreen | 29733.330 | Δ 0 | PASS, vias: 1, rebuilt layers: 1, 2, silkscreen: PASS, DRC Δ 0 |
| drcRollback | 16903.270 | Δ 1 | ROLLED_BACK, rolled back: true, verified: true, saved: false, disk untouched: true |
| reference4LayerLive | 35173.479 | Δ 0 / 0 | snapshot: 1996.761 ms, coverage complete: true, tracks: PASS (rules after: 0), silkscreen: PASS (16 → 0), USB diff: 1, split crossings: 3, circuit findings: 2 |

### 4 层真机实测关键发现

在 `reference4LayerLive` 首次真机联调中，已重建的 `L15 GND` 与 `L16 +3V3` 实心内电层使默认 `planTrackRepairs` 将 `GPIO_U1_11`（需双层打孔绕障）与 `VIA_TEST`（盘中孔外移）安全拦截为 `CLEARANCE_CONFLICT`（`9 → 2`）。为保留默认 fail-closed 安全性并支持同事务覆铜重建，`planTrackRepairs` 与 `pcb_repair_plan` 已新增显式 `rebuildPours: false` 选项：仅当调用方显式声明 `rebuildPours: true` 时跳过未锁定的可重建 `pouredMil`，锁定或孤立覆铜仍作为硬障碍拦截。开启后真机实测 `9 → 0` 且原生 DRC `Δ 0`。
