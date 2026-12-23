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
- 如计划做严格局部证明，可先调用 `run_skill_script(skillName: "life-and-death-proof", scriptName: "check_preconditions.mjs", input: { maxEmptyPoints: 12 })` 校验封闭性、空点数预算与安全外墙前提。
- 若返回 `PRECONDITION_NOT_MET`，直接把具体缺口（如空点超限、存在漏风口）反馈给用户商量，或降级为启发式分析。

### 4. 引擎摸底与收尾抉择
- 调用 `evaluate_position` / `simulate_line`（后续 Stage 3 升级为沙盒 `katago_analyze` 与 `local_rollout`）查看 ownership 与主变化 PV。
- 若 KataGo 走到直四/大眼就停了（ownership 极高但未过 Benson），调用 `ask_human` 让用户选择：直接采信概率结果，还是继续局部多走几手劈出两眼 / 走严格求解。

### 5. 诚实兜底
- 遇到开放空间过大、劫争复杂、或求解脚本返回 `TIMEOUT` 时，明确报告当前瓶颈、依赖的前置假设与概率评估，绝不编造确定性死活证明。
