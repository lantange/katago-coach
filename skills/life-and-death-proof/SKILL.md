---
name: life-and-death-proof
description: 确认或证明局部死活（净活/净死/双活/打劫），编排 Benson、局部封闭性诊断、KataGo 分析、预置求解脚本与人工边界协商
---

# 局部死活确认与证明方法论

## 核心思路：分层验证 + 边界协商 + 诚实兜底

不要把单一算法写死，严格按成本从低到高、前提从宽到严逐层推进：

### 1. 零成本静态摸底（随时先做）
- 调用 `inspect_board(features: ["groups", "benson", "region_topology", "ko_status"], ...)`（如果用户已在左盘提供 `BoardSelection`，直接复用其 `targetGroupCoords`、`allowedPoints` 和 `patchStones`）。
- **过 Benson 直接结案**：若目标棋块 `bensonUnconditionallyAlive === true`，直接用 `board_overlay` 高亮其 `vitalRegionCoords` 真眼证据并给出 100% 确定性活棋结论！
- 若为 `false`，切记它**只代表尚未物理劈出两眼**，继续下一步。

### 2. 划定边界与前提协商（HITL 核心节点）
- 若用户尚未在左盘选好局部范围，或 `region_topology` 显示 `openBoundaryPoints` 非空（静态漏风口）、外围围合棋块安全性存疑：
  1. 先调用 `board_overlay` 在左盘标出初步建议的空点、漏风口或拟补子（`ghostStones`）；
  2. 调用 `ask_human(question, options, expectBoardInput: "selection")` 停下来与用户确认：
     - 外围哪几块敌子可视为绝对安全、不会被打穿？
     - 允许落子的空点范围是否需要用户在左盘微调增减？
     - 静态漏风口（如 D10）是否要临时补子堵死再算？

### 3. 前置条件预检脚本（零幻觉门控）
- 计划跑严格求解或 Tsumego Frame 前，可调用 `run_skill_script(skillName: "life-and-death-proof", scriptName: "check_preconditions.mjs", input: { maxEmptyPoints: 12 })` 校验封闭性、空点数预算与安全外墙前提（也可按需用 `tsumego_frame.mjs` 单独预览死活题外框构造）。
- 若返回 `PRECONDITION_NOT_MET`，直接把具体缺口（如空点超限、存在漏风口）反馈给用户商量，或降级为启发式分析。

### 4. 引擎摸底与漏风协商（`katago_analyze` + Tsumego Frame）
- 调用 `katago_analyze(allowedPoints, targetCoords, patchStones, useTsumegoFrame: true)` 快速摸底查看 `targetGroupOwnership`、主变化 PV 与结构化漏风诊断 `boundaryLeak`：
  - 若 `boundaryLeak.detected === true`（例如 PV 第 3 手试图从 D10 往外跑），立刻用 `board_overlay(ghostStones: [{ player: ..., coord: "D10" }])` 在左盘标出拟补子，再调用 `ask_human` 询问用户：“要不要在 D10 补一颗子堵死再重跑一遍？”
  - 若 KataGo 走到直四/大眼就停了（`targetGroupOwnership` 极高但未过 Benson），调用 `ask_human` 让用户拍板收尾方式：
    1. 直接采信 KataGo 概率结果；
    2. 调用 `local_rollout` 锁死局部逼双方下到物理成两眼或终局；
    3. 调用精确求解脚本 `run_skill_script(skillName: "life-and-death-proof", scriptName: "local_exact_solve.mjs")` 出完整严格证明树。

### 5. 严格证明与诚实兜底
- 满足封闭边界且空点数 ≤ 12 时，调用 `run_skill_script(skillName: "life-and-death-proof", scriptName: "local_exact_solve.mjs", input: { allowedPoints, targetCoords, patchStones, assumedSafeGroupIds, timeLimitMs: 2500 })`：
  - 返回 `PROVED_ALIVE` / `PROVED_DEAD` / `PROVED_KO` 时，用 `demonstrate_variation` 推送其 `proofLine` 让用户步进验证，并明确附带前提假设（`assumptions`）；
  - 返回 `PRECONDITION_NOT_MET` / `TIMEOUT` / `DEPTH_LIMIT_REACHED` 时，坦诚摊开瓶颈，绝不编造确定性死活证明。
