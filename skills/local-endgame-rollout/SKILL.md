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
2. **先静态检查再局部终局推演**：
   - 先用 `inspect_board(features: ["groups", "benson", "region_topology", "ko_status"])` 确认是否存在打劫或已无条件活棋；
   - 优先调用 `local_rollout(allowedPoints, targetCoords, patchStones, useTsumegoFrame, maxPlies)` 在后台沙盒中让 KataGo 限区黑白交替推演至终局（自动触发 Benson 过关、双 pass、提劫无本身劫定格、循环劫、ownership 收敛或步数上限诚实兜底）；
   - 如需对比单手脱先 vs 局部补一手，可辅以 `katago_analyze(moves: [...])` 计算目差变化。
3. **直观呈现证据**：
   - 直接将 `local_rollout` 返回的 `moveCoordSequence` 喂给 `demonstrate_variation` 推送关键定型序列卡片，让用户在左盘逐步查看；
   - 明确报告 `stopReason`、`localOutcome` 与 `localScoreDeltaBlack`，指出是否涉及打劫（强调局部推演不考虑外部劫材），讲清“为什么此刻可以脱先”或“必须补哪一手”。
