---
name: local-endgame-rollout
description: 分析局部为何已定型/可以脱先，或推演局部至终局（净活/净死/双活/打劫）的得失对比
---

# 局部定型与终局推演方法论

## 适用场景
- 用户问“为什么 AI 在这里突然脱先了？”
- 用户想把某一局部推演到底，看清最终是净活、净死、双活还是必须打劫。

## 执行步骤
1. **确认局部范围**：
   - 若用户已在左盘通过 `BoardSelection` 指定了 `allowedPoints` 或目标棋块，直接采用；
   - 若范围不明确，先用 `board_overlay` 标出建议关注的局部区域，并调 `ask_human(expectBoardInput: "selection")` 确认范围（提醒用户尽量多包含 1~2 路外气以免撞墙假死）。
2. **先静态检查再引擎推演**：
   - 先用 `inspect_board(features: ["groups", "benson", "region_topology", "ko_status"])` 确认是否存在打劫或已无条件活棋；
   - 结合 `evaluate_position` / `simulate_line`（Stage 3 接入独立 `local_rollout` 后优先调用 `local_rollout`）推演局部定型变化。
3. **直观呈现证据**：
   - 用 `demonstrate_variation` 推送关键定型序列卡片，让用户在左盘逐步查看；
   - 明确指出是否涉及打劫（强调局部推演不考虑外部劫材）、以及局部目数/死活归属变化，讲清“为什么此刻可以脱先”。
