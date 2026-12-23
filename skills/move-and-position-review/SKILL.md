---
name: move-and-position-review
description: 回答“下一步建议下在哪里”、形势判断、复盘单手失误归因，以及“如果我下在某处会怎样”的假设推演
---

# 着法建议、形势判断与假设推演方法论

## 执行原则
1. **实战主局纯只读**：绝不替用户修改实战棋谱；只给分析建议、视觉标注与变化图。若用户表示希望引擎直接替自己走一步，提醒在聊天框输入 `/next`。
2. **形势判断与下一步建议**：
   - 调用 `katago_analyze`（不传 `moves`/`patchStones` 时自动复用同盘面缓存）获取黑视角胜率、目差、Top 3 推荐手、逐手战术解码 `topPvAnalyses` 与归属对比 `moveOwnershipDiffs`。
   - 调用 `board_overlay` 在左盘用绿圈/数字标注推荐候选点（如 Top 1/2/3）。
   - 调用 `demonstrate_variation` 推送 1~2 条最具启发性的合法后续变化图卡片。
   - 讲解时严格依据 `topPvAnalyses`（提子、打吃、气数、对杀、棋形/方向）和 `moveOwnershipDiffs`（哪块地盘变了、哪几颗子死活反转）讲清因果，绝不编造棋形。
3. **假设推演（“如果我下 D4 会怎样？”）**：
   - 调用 `katago_analyze(moves: ["D4"])`（可组合 `patchStones`、`allowedPoints`）验证合法性并计算 `scoreDeltaForMover` 目差变化与对手反击 PV；
   - 将反击变化推成 `demonstrate_variation` 卡片供步进查看。
4. **多处问题时先商量**：若用户问“帮我复盘这盘棋”且范围宽泛，可先列出关键转折点，再调用 `ask_human` 让用户选先看哪一处。
