# KataGo-Coach v0.3 架构重构滚动执行看板（Rolling Tracker）

> 创建日期：2026-12-23  
> 配套目标文档：[agent_architecture_refactor_discussion.md](./agent_architecture_refactor_discussion.md)（架构目标与全部决策依据）  
> 工作方式：**滚动细化（Rolling Wave）**——仅将当前活跃阶段细化到代码任务与单测验收；后续阶段保持高层占位，待当前阶段验收后结合实战反馈再细化。

---

## 新会话接手指南（给未来的 Agent）

1. 先阅读 [agent_architecture_refactor_discussion.md](./agent_architecture_refactor_discussion.md)（了解北极星目标、11 个核心原语边界与红线）以及本文件第 1、2、5 节；
2. 严守**不可动摇边界**：
   - 实战主局对 Agent **纯只读**；
   - **不开放通用 `bash` 工具**，只允许白名单 `run_skill_script`；
   - 工具遵循诚实契约，严禁编造坐标/棋形/证明结论；
   - 下方“冻结不动清单”中的模块保持原样，不得误伤；
3. 按第 1 节“当前指针”推进下一个未勾选任务；每完成一个子任务或阶段，**务必回写本文件勾选项、Commit SHA，以及第 5 节的边做边改记录**。

---

## 1. 总进度看板

**当前指针**：`Stage 1`–`Stage 3` ✅ 全部完成（核心架构重构收官）；`Stage 4` ⏳ 远期按需演进

| 阶段 | 主题 | 状态 | 关键 Commit | 细化状态 |
| :--- | :--- | :---: | :--- | :--- |
| **Stage 1** | 编辑器 Go AST / Benson + `inspect_board` + 工具瘦身 + 思考自动锁 + 斜杠命令（+ 联想 + Colab 释放） | ✅ 已完成 | `868f153` | ✅ 已细化并执行完毕 |
| **Stage 2** | 全量 `BoardSelection` + `board_overlay` + 通用 `ask_human` / 跨轮续跑 + Skill 内核与首批 5 个 Skill（+ `/trial` 合一 + 活动过程时间线） | ✅ 已完成 | `868f153` + 待提交 | ✅ 已细化并执行完毕 |
| **Stage 3** | 沙盒 `katago_analyze` + `local_rollout` + Tsumego Frame / 轻量 Alpha-Beta 脚本 + 死活闭环验收 | ✅ 已完成 | 待提交 | ✅ 已细化并执行完毕 |
| **Stage 4** | df-pn / GoTools 升级 + 可选可编辑多分支树 + 专项 Skill 扩充 | ⏳ 远期 | — | 远期按需 |

### 冻结 / 保持不动清单（重构期间勿破坏）
- KataGo 本地与 Google Colab GPU 后端切换、健康检查、保活与一键部署（`packages/server/src/katagoBackend.ts`、`/api/katago/*`、`KataGoBackendModal`）
- 内置 4,961 条围棋资产库索引与检索逻辑（`data/patterns/patterns_index.json`、`packages/core/src/patterns/patternLibrary.ts`）
- 标准 SGF FF[4] 解析、序列化、导出与白板只读多分支打谱（`packages/core/src/sgf/*`）
- 悬停走法预测（`USER_PREDICT_MOVE`）与领地热力图前端渲染

---

## 2. 当前活跃阶段：Stage 1 细化执行清单

> 目标：立起围棋编辑器内部 AST/Benson 底座，完成 Agent 工具表大瘦身与读写边界收口，落地斜杠命令层，全量单测与类型检查全绿。

### S1.1 棋盘结构建模（`BoardModel`）与 Benson 无条件活棋算法
- [x] 在 `packages/core/src/analyzer/` 新增 `benson.ts`：
  - 实现 David Benson 1976 不动点淘汰算法（输入棋盘 `CellState[][]` 与目标方 `'B' | 'W'`）；
  - 输出每个无条件存活棋块及支撑存活的 `vitalRegionCoords`；
  - 字段显式命名为 `bensonUnconditionallyAlive: boolean`（明确语义：`false` 仅代表尚未物理成两眼，不代表死棋）。
- [x] 在 `packages/core/src/analyzer/` 新增 `boardModel.ts`：
  - `buildBoardModel(board, options?: { allowedPoints?: Coord[]; targetCoords?: Coord[]; koPoint?: string | null })`；
  - 输出四块结构：① 棋块图 `groups`（自带锚点坐标 ID 如 `B_Q16`、子数、气点、气数、打吃、邻接块）；② 空点与单色围合域 `emptyRegions`；③ 选区拓扑诊断 `regionTopology`（`emptyPointCount`、`boundaryGroups`、静态漏风口 `openBoundaryPoints`）；④ Benson 标签与真眼证据。
- [x] 补齐单元测试 `benson.test.ts` 与 `boardModel.test.ts`（覆盖：双活/直四/假眼均返回 `bensonUnconditionallyAlive: false`；标准两真眼/带死子真眼返回 `true`；不规则点集的空点数与漏风口坐标精准识别）。

### S1.2 按需特征查询原语 `inspect_board`
- [x] 在 `packages/core/src/tools/` 实现 `inspect_board` 工具：
  - 沙盒入参（不改前台棋盘）：可选 `moves?: Coord[]`、`patchStones?: Array<{ player, coord } | { coord, remove: true }>`、`allowedPoints?: Coord[]`、`targetCoords?: Coord[]`；
  - 必填/按需特征数组 `features: Array<'groups' | 'benson' | 'region_topology' | 'move_tactics' | 'ko_status'>`；
  - 返回遵循诚实契约：`level: 'DETERMINISTIC'` + 仅包含本次请求的 feature 数据（省 Token），`move_tactics` 复用 `packages/core/src/analyzer/pvAnalyzer.ts`。
- [x] 补齐 `inspect_board` 单元测试（单查 `["benson"]`、组合查 `["groups", "region_topology", "benson"]`、带 `moves`/`patchStones` 沙盒推演不污染原盘面）。

### S1.3 解耦知识库读与白板写：`read_go_pattern` + `edit_whiteboard`
- [x] 新增只读工具 `read_go_pattern(patternId)`（在 `packages/core/src/tools/coachTools.ts`）：
  - 只读解析该条目的 `clean_sgf`（复用 `packages/core/src/sgf/parser.ts`），返回初始黑白子、先手、总步数、分支概览、关键节点评语 `C[...]` 与标注；**绝不修改左盘**。
- [x] 合并旧 `load_go_pattern` + `setup_board_position` 为唯一白板写工具 `edit_whiteboard`：
  - 使用 `operation` 互斥联合（Zod `discriminatedUnion`）：
    - `operation: 'patch'`（`addStones`, `removeCoords`, `nextPlayer` 增量修改，内部复用/扩展 `GameSessionManager` 白板编辑方法并做 0 气校验）；
    - `operation: 'load_pattern'`（`patternId`, `includeMoves?: boolean`；去掉旧硬编码的 `basic_shape` 自动推变化图逻辑）；
    - `operation: 'setup'`（`boardSize`, `initialStones`, `initialPlayer`, `komi`）；
  - 内部自动挂起当前实战并切入白板。
- [x] 补齐 `read_go_pattern` 与 `edit_whiteboard`（三种 `operation` + 互斥参数报错）单测。

### S1.4 工具大瘦身 + 实战只读 + 思考期自动锁/答完自动解
- [x] 从 `packages/core/src/tools/coachTools.ts` 移除 7 个旧工具（连同被 `inspect_board` 取代的 `infer_local_region` 共移除 8 个旧工具）：
  - A 类 5 个：`game_session_action`、`switch_workspace_mode`、`import_sgf_content`、`toggle_ownership_heatmap`、`release_board_control`；
  - B 类 2 个：`play_move_for_user`、`manage_local_trial`（另移除 `infer_local_region`，旧 `load_go_pattern` + `setup_board_position` 已合并为 `edit_whiteboard`）；
  - （注：原 `evaluate_position` / `simulate_line` / `annotate_board` / `demonstrate_variation` / `search_go_patterns` 暂保留至 Stage 2/3 依次平滑替换为升级版，Stage 1 结束时共 8 个干净工具。）
- [x] 改造 `packages/core/src/game/sessionManager.ts` 与 `packages/core/src/agent/coachAgent.ts`：
  - 锁盘机制改为：**Agent 思考/执行工具期间自动加锁（`AGENT_RUNNING`），本轮回复结束在 `finally` 自动解锁**；
  - 清理旧“代走半回合待决”专属状态与补丁（`assistedMoveContext`、`assistPlayMoveForUser`、`onPendingAiTurn`、`undo_assisted_move`、`let_ai_respond` 等），确保实战主局对 Agent 纯只读；
  - 精简 `COACH_SYSTEM_PROMPT`，移除已删工具的路由规则，更新为“分析建议 + 标注/变化图，不直接替用户落子或遥控 UI”。
- [x] 同步更新 `packages/shared/src/types/session.ts`、`packages/server/src/app.ts`、`packages/web/src/` 中与旧 `AGENT_CONVERSATION` / 代走按钮相关的 UI 状态判断，以及现有单元测试（`coachAgent.test.ts`、`sessionManager.test.ts`、`studyAndHeatmap.test.ts`、`app.test.ts`、`patternLibrary.test.ts`、`pvAnalyzer.test.ts`）。

### S1.5 聊天框斜杠命令拦截层（零 LLM 开销）
- [x] 在 `packages/core/src/commands/slashCommands.ts` 实现斜杠命令入口拦截（并在 `CoachAgent.handleUserMessage` 最前端拦截，零 LLM 开销、不锁盘、无 API Key 也可用）：
  - `/importsgf <sgf文本>`（及 `/import-sgf` 别名）：解析并载入白板打谱；
  - `/next`：实战或白板通用，直连当前 KataGo 后端为当前轮次走一步最优手；
  - `/trial` / `/trial exit`：进入局部试炼框选 / 退出局部试炼回到实战；
  - `/help`：列出当前可用斜杠命令说明。
- [x] 前端 `ChatPanel.tsx` 与 `packages/shared/src/commands.ts` 实现 `/` 斜杠命令实时联想浮窗（`↑↓` 选择、`Tab` 补全、`Enter`/点击执行或填入参数、`Esc` 关闭，前后端共用单一命令定义源）。
- [x] 补齐斜杠命令单元测试（`slashCommands.test.ts`）与 WebSocket 集成测试（`app.test.ts`）。

### Stage 1 验收标准
- [x] `pnpm typecheck` 通过（4/4 packages）
- [x] `pnpm test` 全部通过（18 个测试文件，88/88 项全绿）
- [x] `pnpm build` 构建通过（4/4 packages）
- [ ] 手工冒烟（可选，留给用户在浏览器里亲手体验确认）

---

## 3. 后续阶段高层占位（滚动细化）

### Stage 2：全量 `BoardSelection` + `board_overlay` + 通用 HITL + Skill 内核 【✅ 已完成】

#### S2.1 共享协议与会话模型（`BoardSelection`、`BoardOverlay`、`PendingHumanQuestion`）
- [x] 在 `packages/shared/src/types/session.ts` 扩展 `AWAITING_HUMAN_INPUT`、`BoardSelection`（目标棋块 + 精确点集 + 安全外墙 + 临时补子）、`BoardOverlay`（标注 + 高亮空点 + 高亮棋块 + 半透明拟补子 + 标题）与通用 `PendingHumanQuestion`（`question` / `options` / `multiSelect` / `expectBoardInput`）。
- [x] 在 `packages/shared/src/protocol/ws.ts` 新增 `USER_UPDATE_SELECTION`、`USER_CLEAR_OVERLAY`、`USER_RESPOND_HUMAN_QUESTION`。
- [x] 在 `packages/core/src/game/sessionManager.ts` 管理 `boardSelection`、`boardOverlay`、`pendingHumanQuestion`（自动按 `buildBoardModel` 归一棋块 ID），并在 `emitState()` 中实现统一 `boardHash` 防串台（盘面变化自动失效旧挂起提问并广播 `boardMutated`）。

#### S2.2 `board_overlay` 原语 + 左盘选区与叠加层交互 UI
- [x] 在 `packages/core/src/tools/coachTools.ts` 将 `annotate_board` 升级替换为 `board_overlay`（支持标注、高亮空点集、高亮棋块、半透明拟补子、清空叠加层）。
- [x] 在 `packages/web/src/components/GoBoard.tsx`、`App.tsx`、`useGameStore.ts`、`styles.css` 实现：
  - 左盘「选区工具」模式（框选/单击增减允许落子空点、点选目标棋块、标安全外墙、临时虚线补黑/补白、清空选区）；
  - SVG 分层渲染 `boardSelection` 与 Agent 的 `boardOverlay`（含半透明虚线拟补子与清除按钮）。

#### S2.3 通用 HITL `ask_human` + 跨轮挂起/续跑 `CoachAgent` Loop
- [x] 在 `packages/core/src/tools/coachTools.ts` 注册通用 `ask_human(question, options?, multiSelect?, expectBoardInput?)`。
- [x] 改造 `packages/core/src/agent/coachAgent.ts`：引入 `ActiveAgentTask` 保留完整 `functionCall -> functionResponse` 轨迹，支持同轮并行工具（如 `board_overlay` + `ask_human`）先执行再挂起；实现 `resumeHumanQuestion` 无缝续跑、普通打字自动续接、以及监听 `boardMutated` 自动作废旧任务；自动将当前 `BoardSelection` 注入上下文。
- [x] 在 `packages/server/src/app.ts` 与 `packages/web/src/components/ChatPanel.tsx` 接入 `USER_RESPOND_HUMAN_QUESTION` 与通用 HITL 协商卡片（选项单/多选、左盘选区提交按钮、自由文字回复、取消）。

#### S2.4 Skill 内核（常驻 + 按需加载 + 白名单 `run_skill_script`）与首批 5 个 Skill
- [x] 新增 `packages/core/src/skills/skillManager.ts`：扫描 `skills/` 目录、加载 `skills/always-on.md` 与各 Skill Frontmatter 索引；实现 `loadSkill(name, referenceFile?)` 与白名单 `runSkillScript(skillName, scriptName, inputJson)`（`shell: false`、路径穿越防护、自动注入盘面与选区 JSON、超时返回 `TIMEOUT` 诚实信号，无通用 bash）。
- [x] 注册 `load_skill` 与 `run_skill_script` 内核工具，精简 `COACH_SYSTEM_PROMPT` 自动注入常驻规则 + Skill 目录。
- [x] 落地 `skills/always-on.md` 及首批 5 个按需 Skill：`life-and-death-proof`（含预置 `scripts/check_preconditions.mjs` 验证脚本）、`local-endgame-rollout`、`move-and-position-review`、`pattern-teaching`、`ui-guide`（含 `references/workspace_controls.md`）。

#### S2.5 Stage 2 验收与测试
- [x] 补齐单测：`skillManager.test.ts`（加载/越权拦截/脚本 JSON 进出/超时 `TIMEOUT`）、`coachAgent.test.ts`（`board_overlay` + `ask_human` 挂起续跑 + `boardHash` 变更防串台 + `BoardSelection` 上下文注入）、`app.test.ts`（WS 选区同步与棋块 ID 归一）。
- [x] `pnpm build && pnpm typecheck && pnpm test` 全绿（19 个测试文件，93/93 项通过），回写本看板。

### Stage 3：沙盒计算原语 + 精确求解脚本 + 死活标杆验收 【✅ 已完成】

#### S3.1 确定性 Tsumego Frame 构造器与预置脚本
- [x] 在 `packages/core/src/analyzer/tsumegoFrame.ts` 实现确定性 `applyTsumegoFrame(board, options)`：在保护局部问题框（含安全边距）的前提下，于外部棋盘生成黑白大致均衡且自带两眼活棋框架的外围盘面，严格通过 `findZeroLibertyCoords` 无 0 气校验。
- [x] 同步在 `skills/life-and-death-proof/scripts/tsumego_frame.mjs` 提供可独立调用的预置脚本版本。

#### S3.2 沙盒化 `katago_analyze` 原语（融合替换旧 `evaluate_position` + `simulate_line`）
- [x] 新增 `packages/core/src/tools/katagoAnalyze.ts`：
  - 支持 `moves`（假设着法 + 自动算 `scoreDeltaForMover`）、`patchStones`（临时补/删子）、`allowedPoints`（精确双向限区）、`targetCoords`（目标棋块归属度与存亡初判）、`useTsumegoFrame`、`maxVisits`；
  - 无沙盒覆盖时自动复用同盘面缓存；
  - 诚实契约与结构化诊断：`level: 'HEURISTIC'`、前置假设回显、**逃逸漏风检测 `boundaryLeak`**（检测 PV 是否跑出选区或踩中静态漏风口）、`koDetected`、`ownershipUncertain`。
- [x] 在 `packages/core/src/tools/coachTools.ts` 用 `katago_analyze` 正式替换旧 `evaluate_position` + `simulate_line`（全量核心原语精准对齐终版 **11 个**）。

#### S3.3 独立高频原语 `local_rollout`
- [x] 新增 `packages/core/src/tools/localRollout.ts`：
  - 基于精确 `allowedPoints`（支持自动读取 `boardSelection.allowedPoints`）执行后台沙盒 AI vs AI 局部连续推演；
  - 实现五重终止条件：① `BENSON_PROVED_ALIVE`（每步过 Benson，一旦目标块物理成两眼立刻结案并给真眼证据）；② `DOUBLE_PASS`；③ `KO_NO_LOCAL_THREAT`（提劫后对方无本身劫停着时立即定格打劫）；④ `KO_REPETITION`（局部哈希循环）；⑤ `OWNERSHIP_CONVERGED`（连续两手框内 `|ownership| >= 0.90` 且归属不变）；⑥ `MAX_PLIES_REACHED`（诚实兜底 `INCONCLUSIVE`）；
  - 输出完整可步进推演序列（带战术字幕，可直接喂给 `demonstrate_variation`）与框内局部目数得失。

#### S3.4 一期轻量局部 Alpha-Beta 精确求解脚本 + Skill 文档同步
- [x] 新增 `skills/life-and-death-proof/scripts/local_exact_solve.mjs`（零依赖 Node ESM，经 `run_skill_script` 白名单调用）：
  - 严格前置门控（封闭性、目标棋块外部气检查 `TARGET_HAS_EXTERNAL_LIBERTIES`、空点上限 `maxEmptyPoints` 默认 12）→ 不满足秒退 `PRECONDITION_NOT_MET`；
  - 纯规则局部 Alpha-Beta + 置换表 + 完整 David Benson (1976) 活棋剪枝 + `assumedSafeGroupIds` 绝对外墙 + 双界劫争求解（`koOwner=attacker` / `koOwner=defender` 精准区分净活/净死/打劫）+ 时间预算超时诚实返回 `TIMEOUT`；
  - 成功时输出 `level: 'PROVED'`、`status: 'PROVED_ALIVE' | 'PROVED_DEAD' | 'PROVED_KO'`、`bestFirstMove`、`proofLine` 及前置假设。
- [x] 更新 `skills/always-on.md` 及 `life-and-death-proof`、`local-endgame-rollout`、`move-and-position-review` 全部指向终版 11 个原语与新预置脚本；更新 `coachAgent.ts` 轨迹摘要支持 `katago_analyze` 与 `local_rollout`。

#### S3.5 Stage 3 单测、标杆死活 HITL 端到端验收与看板收官
- [x] 补齐 `tsumegoFrame.test.ts`、`katagoAnalyze.test.ts`、`localRollout.test.ts`、`localExactSolve.test.ts` 以及 `coachAgent.test.ts` 完整标杆死活 HITL 端到端集成测试（`load_skill` → `inspect_board` → `katago_analyze` 漏风检出 → `board_overlay` + `ask_human` 补子确认 → `local_exact_solve.mjs` `PROVED_ALIVE` → `demonstrate_variation` 证明卡片）。
- [x] `pnpm build && pnpm typecheck && pnpm test` 全绿（23 个测试文件，108/108 项通过），回写本看板。

### Stage 4：后续按需演进
- `life-and-death-proof` 脚本无痛升级为强力 df-pn / 外部 GoTools 求解器；
- 按需将白板 `GameTree` 升级为可编辑多分支棋谱树；
- 持续扩充官子、全盘复盘等围棋专项 Skill。

---

## 4. 常用验证命令速查

```bash
pnpm typecheck
pnpm test
pnpm build
```

---

## 5. 边做边改记录（Rolling Notes / Deviations）

> 实施过程中遇到接口微调、踩坑或超出原讨论的临时决定，随时记在这里，避免后续会话重复踩坑。

| 日期 | 阶段 | 变更 / 发现 | 处理方式 |
| :--- | :--- | :--- | :--- |
| 2026-12-23 | Stage 1 | `SessionControlState` 中旧态 `AGENT_CONVERSATION` 语义已改变 | 统一更名为 `AGENT_RUNNING`（仅思考/执行工具期间锁左盘，`finally` 自动解锁） |
| 2026-12-23 | Stage 1 | `studyPatchPosition` 在 `fromAgent=true` 时需允许 `AGENT_RUNNING` 态修改白板 | 调用 `assertInStudy(!options.fromAgent)`，人类手动编辑仍严格要求 `FREE_STUDY` |
| 2026-12-23 | Stage 1 | 斜杠命令拦截放在 `CoachAgent.handleUserMessage` 最前端（在加锁与 LLM 校验之前） | 兼顾 WebSocket 与单测调用，无 API Key 时 `/importsgf`、`/next`、`/trial`、`/help` 也可正常使用 |
| 2026-12-23 | Stage 2 | `AWAITING_HUMAN_INPUT` 态下保持左盘开放落子/编辑，由 `sessionManager.emitState()` 集中检查 `boardHash` 变更并广播 `boardMutated` | 用户可随时放弃协商直接下棋，旧挂起任务与叠加层 100% 自动作废、绝不串台 |
| 2026-12-23 | Stage 2 | `CoachAgent` 在同一轮 LLM 输出中若并行调用 `board_overlay` + `ask_human`，先执行其他工具再原地挂起并暂存 `deferredResponseParts` | 完美支持“先在左盘画拟补子/空点提议，再停下来问用户”的一步式流畅体验 |
| 2026-12-23 | Stage 2（收尾优化） | 彻底移除旧 `REGION_SELECTING` 拉框状态机，将 `/trial` 与 `BoardSelection.allowedPoints` 合一（无选区时提示先用「选区工具」选空点范围，有选区直接按精确点集开局部试炼）；选区栏默认折叠「高级前提 ▸」并附动态操作提示 | 消除“空点范围”与“局部试炼”的概念重叠，不增额外冗余按钮 |
| 2026-12-23 | Stage 2（收尾优化） | 新增类 Gemini CLI 实时与历史可折叠 Agent 活动时间线（`AGENT_TRACE_UPDATE`）以及消息来源徽章（`⚡ 快捷命令` / `ℹ️ 系统提示` / `🤖 AI 教练 Agent`） | 用户可直观分辨确定性快捷命令、系统通知与 LLM Agent 的思考及工具调用链路 |
| 2026-12-23 | Stage 3 | `local_exact_solve.mjs` 采用经典双界劫争求解（`koOwner=Attacker` + `koOwner=Defender`）并额外检查目标棋块选区外未封堵的气（`TARGET_HAS_EXTERNAL_LIBERTIES`），Benson 剪枝严格要求区域所有邻接防守棋块均在 `aliveBlocks` 内 | 彻底杜绝假眼/劫眼误判成活，以及漏算外部气导致的假活证明 |
