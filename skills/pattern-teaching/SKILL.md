---
name: pattern-teaching
description: 讲解围棋基础概念（气/打吃/打劫/真假眼/征子/枷吃/倒扑/接不归/双活）、出死活题、学定式或赏析职业名局
---

# 题库、概念、定式与名局教学方法论

## 严格三步法：搜（Search）→ 读审（Read）→ 再决定是否写白板（Edit）

1. **只读检索（`search_go_patterns`）**：
   - 按用户需求提取 `keyword`、`category`（`basic_shape` / `tsumego` / `tesuji` / `joseki` / `full_game`）、`difficulty`、`regionType` 等条件检索。
   - **零命中诚实兜底**：若 `totalMatched === 0`，直接如实回答“内置题库暂时没有该专题的演示棋谱”，严禁使用 `edit_whiteboard(operation: "setup")` 凭空编造死活题或定式。
2. **只读审阅内容（`read_go_pattern`）**：
   - 切勿盲目覆盖用户左盘！先对候选条目调用 `read_go_pattern(patternId)` 审阅其初始子、总步数、分支结构与节点评语，确认内容真正支撑用户的问题。
   - 若搜到多条不同难度或不同侧重点的候选题且用户意图宽泛，可先调用 `ask_human` 让用户挑一道。
3. **按需写入白板（`edit_whiteboard`）**：
   - 确认条目合适后，调用 `edit_whiteboard(operation: "load_pattern", patternId, includeMoves)`：
     - 用户要自己做死活题时，优先设 `includeMoves: false`（只摆题干，不剧透解答步进）；
     - 用户要看概念演示、定式或名局打谱时，设 `includeMoves: true`。
   - 如需在聊天区附带可步进的演示序列，结合 `read_go_pattern` 读出的合法主线着法，再显式调用 `demonstrate_variation`。
