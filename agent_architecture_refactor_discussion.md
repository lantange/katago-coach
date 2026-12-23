# KataGo-Coach Agent 架构演进与重构讨论记录

> 创建日期：2026-12-22  
> 定稿日期：2026-12-23  
> 状态：✅ 架构方案已定稿，Stage 1–3 核心重构已实施并验收完成（详见 [v03_refactor_tracker.md](./v03_refactor_tracker.md)）

---

## 0. 核心设计灵感（第一性原理）

本次架构重构之所以能跳出“工具越来越多、规则越写越重”的泥潭，源自讨论中确立的**两个核心设计灵感**：

1. **思维范式之变：从“写死固定算法流水线”转向“目标驱动 Agent 编排 + 人工介入（HITL）+ 诚实兜底”**
   - 围棋局部死活与形势分析极度复杂，不需要强求单一算法包打天下，也不必把 Benson、KataGo + Tsumego Frame、df-pn / Alpha-Beta 强行焊死在一条流水线上；
   - 所有确定性算法和 AI 引擎都退回成**自带显式前置条件与失败信号的原子工具 / Skill 脚本**；
   - Agent 的核心职责不再是“自己算棋”，而是**查前置条件 → 动态调度工具 → 边界漏风或存在歧义时停下来与人商量（`ask_human`）→ 超出能力边界时坦诚摊开瓶颈**。原本拧巴的“算法选型死结”由此变成了一个干净的工程问题。
2. **产品边界之变：建立“类 VS Code 代码编辑器 + Coding Agent”的架构隐喻**
   - 明确切分**编辑器本体**与**Agent 核心工作区**：
     - **左侧是确定性围棋编辑器**：负责棋盘内部结构建模（棋块/气数/Benson AST）、一等公民选区（`BoardSelection`）、确定性快捷斜杠命令（`/next`、`/trial`、`/importsgf`）以及全部 UI 外壳控制（保存、新局、悔棋、换段位、热力图、引擎管理）；
     - **右侧是目标驱动 Agent**：只管真正需要推理的核心任务，收口为 11 个正交原语——计算全在**后台沙盒副本**上执行、视觉提议走非破坏性 `board_overlay`、实战主局严格只读、白板写入像 `edit_file` 一样统一为 `edit_whiteboard`、领域方法论与确定性求解下沉到按需加载的 **Skill + 白名单脚本**（不开放通用 `bash`）。

> **一句话锚点**：第 1 个灵感决定了 **Agent 怎么思考、何时求助与如何诚实兜底**；第 2 个灵感决定了 **人机与系统边界怎么划、架构为什么能越做越轻**。后续任何新功能接入，都应优先用这两条第一性原理来校验归属。

---

## 1. 背景与重构动机

当前项目已经具备较完备的棋盘工作台基础（实战对弈、双模型段位陪练、临时白板、SGF 导入导出与打谱、4951 条资产库、Colab GPU 后端、PV 战术解码等），但在 **Agent 设计范式** 上开始显现出瓶颈：

- 注册工具偏多且粒度不均（当前已有 15 个工具，原 `phase2_spec.md` 还计划继续新增 `load_puzzle` / `puzzle_action` / `load_joseki` / `joseki_action`）；
- `COACH_SYSTEM_PROMPT` 越来越像一份 `if-else` 路由表，硬编码了“用户说 A 就调工具 X”；
- 很多工具混合了“底层计算 + 固定工作流 + UI 按钮硬编码”，缺乏正交性；
- 缺少独立的沙盒分析能力与一等公民的 **Human-in-the-Loop（人工介入协商）** 机制。

### 目标范式：类 VS Code 的“围棋编辑器 + 目标驱动 Agent”架构

将整个应用类比为 **“简化版 VS Code（编辑器 + 语言服务/工具）+ Coding Agent”**，所有职责边界瞬间清晰：

| VS Code 体系 | KataGo-Coach 围棋工作台 | 归属与边界 |
| :--- | :--- | :--- |
| **文档 / 代码库** | 棋盘文档模型（`initialStones` + 多分支 `GameTree` + SGF 互转） | 编辑器核心数据 |
| **光标 / 代码选区（Selection）** | 左盘选区（框选区域、选中棋块、允许落子的空点集、当前焦点手） | 用户直接操作，作为一等上下文传给 Agent |
| **AST / LSP / 静态检查** | 围棋结构建模（棋块 ID、气数、邻接、边界封闭性、空点统计、Benson 检测） | 只读确定性建模层，消除 LLM 坐标幻觉 |
| **编译器 / 测试 / 形式化验证器** | KataGo（沙盒评估/Tsumego Frame）、df-pn / Alpha-Beta（局部精确求解） | 后台无副作用求解原语，带前置条件与失败诊断 |
| **编辑器外壳与视图样式**（主题/字体/保存/新建/面板） | 热力图开关、走法预测、引擎切换、保存/读档/新局、悔棋、换段位、切 Tab | **纯编辑器职责，Agent 不管**（由 UI / 斜杠命令处理 + `ui-guide` 指引） |
| **Diagnostics / Diff 预览** | 棋盘标注、半透明拟补子/拟定边界预览、变化图/证明树卡片 | **Agent 提议与展示层（不破坏主棋谱）** |
| **Write / Edit 代码** | 唯一白板写入口 `edit_whiteboard`（载入确认过的棋谱、增量补删子、自定义摆盘、挂分支）；**实战主局对 Agent 纯只读** | **Agent 受控写权限（明确边界）** |

在此之上，Agent 的协作运转遵循四层：
1. **原子工具层（Tools）**：确定性算法（Benson、规则/AST 诊断、未来的 df-pn / Alpha-Beta）与 AI 引擎（KataGo 沙盒）封装为无副作用、带显式前置条件与结构化失败信号的原子能力。
2. **方法论层（Skills）**：将围棋研究/教学 SOP 从硬编码工具与臃肿 System Prompt 抽离为按需加载的 Skill（含《工作台操作指南》`ui-guide`）。
3. **人工介入层（HITL）**：前置条件不满足、边界有歧义、漏风需补子或收尾方式需抉择时，暂停并带着棋盘可视化提议与人商量，确认后再继续。
4. **诚实兜底层**：超出能力边界时直接摊开瓶颈与不确定性，绝不硬凑答案。

---

## 2. 现状盘点：前端 UI 能力 vs. Agent 工具清单

> 盘点基准：`packages/core/src/tools/coachTools.ts`、`packages/shared/src/protocol/ws.ts`、`packages/web/src/App.tsx`、`packages/server/src/app.ts`

### 2.1 总体数量概览

- **前端 UI 交互入口**：共 **32 个 WebSocket 消息类型**（`ClientMessageSchema`）+ **HTTP API**（KataGo 本地/Colab 后端切换与部署、题库检索），覆盖左盘全部界面操作。
- **Agent 已注册工具**：共 **15 个工具**（其中 3 个工具内含多子动作，折合 **25 个具体能力动作**）。

### 2.2 现有 15 个 Agent 工具分类明细

#### A 类：纯 UI / 会话遥控型工具（5 个工具，均已有对应前端按钮或控件）

| # | 工具名 | 子动作 / 能力 | 前端是否已有直接操作入口 | 现状问题 / 备注 |
| :-: | :--- | :--- | :--- | :--- |
| 1 | `game_session_action` | `undo` / `save` / `list_games` / `load_game` / `new_game` / `set_opponent_profile`（6 动作） | **全部已有**：底部「悔棋」、顶部「保存」「打开棋局」「重新开局」「对手下拉框」 | 典型的“语音遥控器”；且 `new_game` 内部还硬编码了未保存确认的 3 个 `choices` |
| 2 | `switch_workspace_mode` | `enter_study` / `return_to_match`（2 动作） | **全部已有**：顶部模式切换 Tab、「复制到白板」、「← 返回实战」 | 当 Agent 要摆图/载题时，`setup_board_position` 和 `load_go_pattern` 内部本就会自动切白板，此工具主要服务于用户口头切页面 |
| 3 | `toggle_ownership_heatmap` | 开启 / 关闭热力图 | **已有**：顶部「领地热力图 / 关闭热力图」按钮 | Prompt 中甚至专门写禁令“不要擅自开启，只有用户明确说打开才调”，说明它纯属 UI 开关 |
| 4 | `import_sgf_content` | 解析对话中粘贴的 SGF 文本进白板 | **已有**：顶部「导入 SGF」弹窗（支持传文件和粘贴文本） | 唯一额外便利是用户可直接把 SGF 粘贴进右侧聊天框 |
| 5 | `release_board_control` | 结束对话并交还左盘控制权（及处理代走后让 AI 下或撤回） | **已有**：每条回答底部自动附带的按钮（`choices`） | 为配合现有“对话锁左盘”单控制权状态机而存在的协议工具 |

#### B 类：棋盘呈现与人机交互联动型工具（6 个工具，Agent 与左盘协作的媒介）

| # | 工具名 | 核心职责 | 与前端 UI 的关系 | 备注 |
| :-: | :--- | :--- | :--- | :--- |
| 6 | `annotate_board` | 在左盘画圆圈/三角/方块/文字标注 | **Agent 专属**（前端无手动标注按钮） | Agent 的“教鞭/粉笔”，讲解与协商必需 |
| 7 | `demonstrate_variation` | 推送可点击步进的变化图卡片 | **Agent 专属**（前端负责渲染与步进） | Agent 展示证据/变化图的核心媒介 |
| 8 | `setup_board_position` | 在白板按坐标批量摆静态盘面 | 前端有逐点手动摆子；Agent 需批量摆图 | 构造教学局面/反例时有用，但需区分“前台摆盘”与“后台沙盒推演” |
| 9 | `play_move_for_user` | 实战中替学生落一步棋 | **Agent 专属**（前端无此按钮） | 强耦合了缓存复用与固定三选一按钮 |
| 10 | `manage_local_trial` | `preview` / `request_user_select` / `start` / `exit`（4 动作） | 仅 `exit` 有前端按钮；进入与拉框目前只能靠 Agent 触发 | 本质上是当前唯一的半成品 HITL 区域确认流程，但写死在了“局部试炼”场景里 |
| 11 | `load_go_pattern` | 按 `patternId` 载入内置题库到白板 | 前端有「棋谱/题库」弹窗手动选；Agent 用于按口头需求出题 | 内部硬编码了 `basic_shape` 自动推送变化图卡片的逻辑 |

#### C 类：纯计算 / 分析 / 检索原语（4 个工具，无 UI 副作用）

| # | 工具名 | 核心职责 | 现状局限 |
| :-: | :--- | :--- | :--- |
| 12 | `evaluate_position` | 调 KataGo 分析当前盘面（含缓存、PV 解码、ownership 摘要与差值） | 过“胖”且绑定当前前台 `session`；不支持沙盒传 `patchStones`、`allowMoves`、`tsumegoFrame` |
| 13 | `simulate_line` | 推演 1~6 手假设着法，返回目差与反击 PV | 无副作用沙盒雏形，但仅支持落子序列，不支持局部限区/补子/求解 |
| 14 | `infer_local_region` | 按方位/锚点推导矩形局部框 | 纯规则几何辅助函数 |
| 15 | `search_go_patterns` | 检索 4951 条内置资产库元数据 | 纯只读检索，边界较干净 |

### 2.3 目前纯前端 UI 拥有、Agent 完全无法操作（也通常无需操作）的功能

- **引擎后端配置**：切换本地 KataGo / Google Colab GPU / 一键部署 Colab / 健康检查（HTTP API）
- **实时走法预测（Hover Prediction）**：开关预测、调整预测 `visits`（`USER_PREDICT_MOVE`）
- **白板手工编辑细节**：切摆子/试下子模式、选黑/白/擦除画笔、单击编辑单子、清理 0 气子、清空、改先手方、回基准盘面、白板一键 KataGo 分析、从白板开战（`USER_START_MATCH_FROM_STUDY`）、导出 SGF
- **打谱与步进手操**：SGF 首手/上一步/滑块/下一步/末手、切 SGF 分支、重做（`USER_REDO`）
- **常规手操落子**：用户点击落子（`USER_PLAY_MOVE`）、停着（`USER_PASS`）

---

## 3. 待讨论与决策议题清单

### 议题 1：纯 UI 操控型工具（A 类 5 个）如何处置？ 【✅ 已敲定】

**已确认原则**：
- **UI 归 UI，教学与围棋推理归 Agent**：不再把纯界面管理/遥控器塞进 Agent 工具表，减少 Schema 噪音与误触发。
- **操作指引兜底（系统说明书 Skill）**：为 Agent 配备一份轻量的《工作台操作指南》文档/Skill（如 `ui-guide`）。当用户口头问“怎么换 5k 对手 / 帮我悔一步 / 怎么保存”时，Agent 不直接遥控，而是准确指引用户在左盘对应按钮/控件操作。
- **思考加锁、答完自动解锁**：左盘仅在 Agent 正在思考/执行工具（`AGENT_RUNNING`）时自动加写锁防并发冲突；答完即自动解锁，通过盘面版本号（`boardHash`/手数）防状态串台。

**A 类 5 个工具逐项结论（全部移除出 Agent 工具表）**：
1. `game_session_action`（保存、开新局、读档、存档列表、悔棋、换段位）：✅ **移除**（前端 UI 按钮 + `ui-guide` 指引；未来可按需扩展斜杠命令）。
2. `switch_workspace_mode`（切白板 / 回实战）：✅ **移除**（摆图/载题工具内部自动切白板挂起实战；手动切模式走顶部按钮 + `ui-guide` 指引）。
3. `import_sgf_content`（粘贴 SGF 进白板）：✅ **移除**（引入聊天框斜杠命令层，如 `/importsgf <sgf>`，由入口直接拦截处理）。
4. `toggle_ownership_heatmap`（热力图开关）：✅ **移除**（选方案 1：纯编辑器视图样式，归前端按钮 / 可选斜杠命令 + `ui-guide`）。
5. `release_board_control`（解锁左盘）：✅ **移除**（改为 `AGENT_RUNNING` 自动加锁、答完自动解锁；代走半回合待决由实战回合状态 + 前端按钮处理；HITL 等待期由状态机 + 版本号管理）。

---

### 议题 1B：B 类 6 个“棋盘交互/呈现工具”去留与合并 【✅ 已敲定】

按 VS Code 类比分为三组：
- **B1. 呈现/提议层（不改主棋谱）**：
  1. `annotate_board` → ✅ **保留并升级为 `board_overlay`**（除圆圈/三角/方块/文字外，扩展支持高亮空点集、高亮目标棋块、半透明拟补子 Ghost Stone，供讲解与 HITL 提议共用）。
  2. `demonstrate_variation` → ✅ **保持独立保留**（承载变化图 / 未来证明树分支卡片，与静态 Overlay 正交，不硬合并）。
- **B2. 受控写权限层（改白板或主局）**：
  3. `load_go_pattern` + `setup_board_position` → ✅ **解耦“读内容”与“写白板”**：
     - 知识库侧新增只读 **`read_go_pattern(patternId)`**，让 Agent 先审阅条目完整内容（初始子、分支、评语、标注）再判断能否支撑问题，不先覆盖左盘；
     - 白板写侧合并为**唯一工具 `edit_whiteboard`**（类比 `edit_file`，用 `operation` 参数控制 + Zod 互斥校验：首批支持 `patch` 增量增删子、`load_pattern` 载入已审阅条目、`setup` 按坐标全新摆盘，便于后续扩展 `copy_from_match` / `append_branch` 等）。
  4. `play_move_for_user` → ✅ **移除（选方案 B）**：
     - **实战主局对 Agent 纯只读**；问“下一步怎么下”走分析 + `board_overlay` 标点 + `demonstrate_variation` 变化图，由用户自己落子；
     - 若想直接让引擎代走下一步，改为**斜杠命令 `/next`**（实战与白板通用，入口直连 KataGo 走当前最优一手，不经过 LLM）；
     - 顺带彻底消除旧“代走半回合待决”的特殊状态机复杂度。
- **B3. 旧工作流耦合工具**：
  5. `manage_local_trial` → ✅ **拆解并从 Agent 工具表移除**：
     - 前半段（区域预览、拉框确认）抽离升级为**通用编辑器选区（Selection）+ HITL `ask_human`**（死活证明、局部终局推演、局部厮杀共用）；
     - 后半段（开启/退出“框内人机局部厮杀”模式）回归左盘 UI 按钮，并可选提供斜杠命令 `/trial`（`/trial` 进入、`/trial exit` 退出，入口直接处理，不经过 LLM）+ `ui-guide` 指引。

> **阶段性瘦身成果**：原 A+B 类共 **11 个混杂工具** 已全部收敛为 **3 个正交的棋盘交互原语**：`board_overlay`（静态标注/HITL 视觉提议）、`demonstrate_variation`（动态变化/证明卡片）、`edit_whiteboard`（唯一白板写入口）；实战主局对 Agent 纯只读。

---

### 议题 2：围棋编辑器内部建模（Selection + Go AST） 【✅ 已敲定】

#### 2.1 编辑器选区模型（`BoardSelection` — 一期全量支持）
类比 VS Code 光标/代码选区，作为编辑器一等上下文自动随消息附带给 Agent（用户可在左盘主动选，Agent 也可经 HITL 提出草案供用户在左盘微调确认）：
1. **目标棋块（`targetGroupIds`）**：点击任意一子高亮整块连通棋子。
2. **允许落子的点集（`allowedPoints: Coord[]`）**：内部统一存精确点集；交互上支持“拉矩形框快速批量选点 + 单击逐点增减空点”。
3. **求解前提标注（不改主棋谱，仅挂载于当前研究上下文）**：
   - `assumedSafeGroupIds`：经人工确认视为“绝对安全、不会被打破”的外围棋块；
   - `patchStones`：经人工确认的临时堵漏补子（左盘半透明虚线展示）。

#### 2.2 棋盘内部结构建模（`BoardModel / Go AST`）
纯函数、零副作用、毫秒级构建 `buildBoardModel(board, selection?)`，供 Agent、Benson、KataGo 诊断及未来精确求解器共同消费：
1. **棋块图（Groups）**：扫描全盘连通块，使用自带锚点坐标的稳定 ID（如 `B_Q16`、`W_P15`），记录颜色、坐标、子数、气点、气数、打吃状态、紧邻敌/友块 ID。
2. **空点/单色围合域（Enclosed Regions）**：切分空点连通域与单色围合域（为 Benson 与眼位拓扑提供直接输入）。
3. **局部选区前置诊断（Region Diagnostics）**：零成本计算 `emptyPointCount`（空点数）、`boundaryGroups`（外围围合棋块及气数）、`openBoundaryPoints`（静态漏风口坐标列表）、`koPoint`。
4. **零成本静态 Linter（Benson 无条件活棋判定）**：
   - 基于“棋块集合 $X$ + 单色围合域集合 $R$”执行 Benson 不动点淘汰算法，输出 `bensonUnconditionallyAlive: boolean` 及支撑存活的 `vitalRegionCoords`；
   - 严格防误读语义：`true` = 100% 确定性无条件活棋（零误报）；`false` 仅表示“尚未物理成两只不可破的真眼”，绝不代表死棋。

#### 2.3 纵向多分支棋谱树（Variation Tree — 暂缓，记录为后续增强）
- 现状：`SgfReplayState` 已支持 SGF 原生多分支只读浏览；白板试下 `GameTree` 为单线。
- 决定：**一期暂不重构为可编辑多分支树**（不影响现有 SGF 正解/错解分支读取与浏览），先聚焦 `BoardSelection` + `BoardModel` + Agent/Skill/HITL 闭环；后续有需要时再将白板底层统一为可写多分支树。

---

### 议题 3（原议题 2）：产品定位与演进策略 【✅ 已敲定】

- **选定方案 A**：保留现有已建成的双栏工作台（实战对弈 + 摆棋白板 + SGF 导入导出与打谱 + 4,961 条资产库），**暂缓**原 `phase2_spec.md` 中 M2.3（独立死活题台 UI）/ M2.4（独立定式跟练台 UI）及专属工具扩张，直接转向落地本次 **v0.3 现代 Agent 架构重构**（详见第 5 节四阶段路线图）。
- 新架构落地后，死活、定式、局部终局与复盘研究均可在统一围棋编辑器上通过 Skill + 原子原语 + HITL 灵活完成。

---

### 议题 4（原议题 3）：分析与求解原子原语（沙盒化 + 诚实契约） 【✅ 已敲定】

所有 C 类原语均在**后台沙盒副本**运行（绝不修改前台主棋盘），统一遵循**诚实契约**（明确返回结论等级 `DETERMINISTIC / PROVED / HEURISTIC / INCONCLUSIVE / PRECONDITION_NOT_MET`、前置假设回显、以及结构化失败/诊断信号）：

1. **`search_go_patterns` + `read_go_pattern`**（✅ 已定）：只读检索与审阅内置资产库内容。
2. **`inspect_board`**（✅ 已定 — 合并替代旧 `infer_local_region` + 规则推演 + 独立 `check_benson`）：
   - 支持传入可选沙盒参数 `moves` / `patchStones` / `allowedPoints` / `targetCoords`；
   - **按需点菜式特征查询（`features: FeatureName[]`）**，可一次查 1 个特征（极省 Token），也可一次查多个特征，未来加新确定性围棋特征只需扩展枚举、不增加工具数：
     - `"groups"`：棋块图（ID、子数、气数、打吃、邻接块，可按选区过滤）
     - `"benson"`：Benson 无条件活棋特征（`bensonUnconditionallyAlive` + `vitalRegionCoords` 证据）
     - `"region_topology"`：局部选区前置诊断（`emptyPointCount`、`boundaryGroups`、静态漏风口 `openBoundaryPoints`）
     - `"move_tactics"`：对 `moves` 序列做逐手合法性校验与战术解码（复用现有 `pvAnalyzer`）
     - `"ko_status"`：当前劫禁与打劫特征
3. **`katago_analyze`**（✅ 已定 — 融合旧 `evaluate_position` + `simulate_line`）：
   - 单局面沙盒化 KataGo 引擎，支持 `moves` / `patchStones` / `allowedPoints` / `useTsumegoFrame` / `maxVisits`；
   - 输出 `level: 'HEURISTIC'`、前置假设回显、逃逸漏风诊断 `boundaryLeak`、`koDetected`、目标棋块 `ownership`、PV 与局部归属差值。
4. **`local_rollout`**（✅ 已定 — 选方案 B，独立高频原语）：
   - 专门负责局部限区多步连续自对弈推演（承接 `local_endgame_detection_design.md`）；
   - 支持四重+Benson 终止条件：局部双 pass、提劫无本身劫/劫点循环、框内 ownership 收敛、每步顺带过 Benson 一旦物理成两眼立刻结案、最大步数上限；输出完整可步进推演序列与局部终局分类（净活/净死/双活/打劫/未决）。
5. **`local_exact_solve`**（✅ 已定 — 选方案 A，并在议题 5 确认**下沉为 Skill 预置脚本**）：
   - 不占用全局工具表，而是作为 `skills/life-and-death-proof/scripts/` 下的可插拔预置脚本，由 `run_skill_script` 受控调用；
   - 一期定死统一输入/输出契约与前置门控（封闭性、外墙安全确认、空点数上限），先配一个**极简纯 TS/JS 轻量局部 Alpha-Beta**（限 ≤10~12 空点、限时 ~2s）跑通“确定性证明 / 前置不满足 / 超时坦诚”的端到端闭环；
   - 二期直接把脚本替换成 df-pn / Python / GoTools 封装，主程序与上层 Agent 零改动。

---

### 议题 5（原议题 4）：Skill 体系如何落地 【✅ 已敲定】

#### 5.1 Skill 能力边界与分层
- **常驻 Skill（Always-on）**：直接注入精简 System Prompt 的底层铁律（零幻觉铁律、诚实放弃契约、围棋坐标与术语规范、工具使用总则）。
- **按需 Skill（On-demand 目录包）**：
  ```text
  skills/<skill-name>/
  ├── SKILL.md        # Frontmatter（name + 触发条件）+ 方法论、前置条件、HITL 协商节点、脚本调用说明
  ├── scripts/        # 预置且经过测试的可执行脚本（JS/TS/Python/求解器封装），标准 JSON 进、JSON 出
  └── references/     # 可选参考资料（操作手册、围棋专题参考）
  ```
- **安全与执行原则（不开放通用 `bash`）**：
  - 围棋确定性算法不能靠 LLM 现场写脚本；**不暴露 bash 工具**；
  - 仅提供两个内核原语：**`load_skill`**（读 `SKILL.md` 或 `references/`）与白名单制的 **`run_skill_script(skillName, scriptName, inputJson)`**（仅执行 `skills/*/scripts/` 预置脚本，自动注入当前盘面与 `BoardSelection` JSON，内置超时保护并返回结构化 `TIMEOUT`）。
- **核心 Tool vs Skill 脚本分界线**：
  - 需操作内存/UI 或复用常驻 KataGo 进程的高频能力 → 全局核心 Tool（`board_overlay` / `demonstrate_variation` / `edit_whiteboard` / `search_go_patterns` / `read_go_pattern` / `inspect_board` / `katago_analyze` / `local_rollout` + 内核 `load_skill` / `run_skill_script` / `ask_human`）；
  - 专项/低频/可插拔算法（如 `local_exact_solve` 轻量 Alpha-Beta / 未来 df-pn / GoTools、Tsumego Frame 构造、官子价值计算、整局扫描）→ 挂在对应 Skill 的 `scripts/` 下，平时零 Token 占用。

#### 5.2 首批按需 Skill 清单（✅ 已敲定）
1. `life-and-death-proof`（含 `scripts/`：Tsumego Frame 构造 + 一期轻量局部 Alpha-Beta 精确求解脚本）
2. `local-endgame-rollout`（承接 `local_endgame_detection_design.md`）
3. `move-and-position-review`（着法建议、形势判断、复盘与假设推演）
4. `pattern-teaching`（题库/概念/定式/名局检索审阅与白板教学）
5. `ui-guide`（含 `references/`：工作台按钮位置与 `/importsgf`、`/next`、`/trial` 斜杠命令操作指引）

---

### 议题 6（原议题 5）：一等公民 HITL 协议与 Agent Loop 改造 【✅ 已敲定】

#### 6.1 彻底通用的 `ask_human` 原语（零围棋业务耦合）
与 `board_overlay`（负责画给用户看）和 `BoardSelection`（负责用户在左盘选）完全正交，`ask_human` 只保留 3 个通用参数：
1. `question: string`：任意需要人拍板、澄清或补充信息的提问；
2. `options?: Array<{ id, label, description? }>`（可选，支持单选/多选；始终同时允许用户直接打字补充自由意见）；
3. `expectBoardInput?: 'none' | 'selection'`（默认 `'none'`；设为 `'selection'` 时提示用户在左盘确认/微调通用 `BoardSelection` 并一并提交）。
- 视觉提案与提问组合使用：Agent 需要“指给用户看再商量”时，先调 `board_overlay` 再调 `ask_human`。

#### 6.2 跨轮挂起/续跑的 Agent Loop + 盘面版本防串台
- **任务上下文（`ActiveAgentTask`）**：单个目标未结案前，后端内存保留本任务的完整 `functionCall -> functionResponse` 轨迹与起始盘面版本号 `boardHash`（不再每轮只拼纯文本导致失忆）。
- **挂起与续跑**：调 `ask_human` 时原地挂起循环、释放 `AGENT_RUNNING` 写锁进入 `AWAITING_HUMAN_INPUT`；用户回复/点选项/提交选区后填回 `ask_human` 的 `functionResponse` 并重新加锁无缝续跑。
- **版本防串台（Stale Guard）**：等待期间若用户未回复而直接在左盘落子/改盘/切谱导致 `boardHash` 变更，自动作废旧挂起任务并清除临时叠加层。
- **结案**：Agent 输出最终结论或诚实放弃报告且不再调 `ask_human` 时，自动清理任务态并解锁左盘。

---

## 4. 已达成决策日志

> 随着讨论推进，每敲定一个议题在此记录最终决定与理由。

| 日期 | 议题 | 决定 | 备注 |
| :--- | :--- | :--- | :--- |
| 2026-12-22 | 议题 1（部分） | 移除 `game_session_action`（保存/开新局/读档/存档列表/悔棋/换段位）；增加《工作台操作指南》文档或 Skill（`ui-guide`）供 Agent 指引用户手动操作 | 暂不改代码，待全部议题确认完后统一实施 |
| 2026-12-22 | 议题 1（部分） | 移除 `switch_workspace_mode` | 摆盘/载题工具内部自动切白板挂起实战；手动切页面走 UI + `ui-guide` |
| 2026-12-22 | 议题 1（部分） | 移除 `import_sgf_content`，引入**聊天框斜杠命令机制**（首批如 `/importsgf`） | 前端/服务端入口直接拦截处理，零 LLM 开销，后续可扩展其他快捷命令 |
| 2026-12-22 | 议题 1（部分） | 移除 `toggle_ownership_heatmap`（选方案 1） | 归类为编辑器视图样式，由 UI 按钮 / 可选斜杠命令 + `ui-guide` 处理 |
| 2026-12-22 | 议题 1（收尾） | 移除 `release_board_control`；改用 `AGENT_RUNNING` 思考期自动加锁、回复完毕自动解锁 + 盘面版本号防串台 | **议题 1（A 类 5 个纯 UI 工具）全部敲定移除**，代走半回合由回合规则与前端确认按钮处理 |
| 2026-12-22 | 顶层心智模型 | 确立 **“类 VS Code 围棋编辑器 + Agent”** 分层模型 | 先立清编辑器核心文档与棋盘结构建模（Go AST + 选区），再严格划定 Agent 的读 / 提议 / 写边界 |
| 2026-12-22 | 议题 1B（B1） | `annotate_board` 升级为统一 `board_overlay`（支持标注/空点高亮/目标棋块/半透明拟补子）；`demonstrate_variation` 保持独立保留 | 二者正交（静态提议叠加层 vs 动态变化/证明序列），均不修改用户主棋谱 |
| 2026-12-22 | 议题 1B（B2） | 解耦“读题库”与“写白板”：新增只读 `read_go_pattern`；旧 `load_go_pattern` + `setup_board_position` 合并为唯一白板写入口 `edit_whiteboard`（`operation`: `patch` / `load_pattern` / `setup`） | 类比 `edit_file`，统一入口易扩展，通过 Zod 互斥校验防歧义 |
| 2026-12-22 | 议题 1B（B2） | 移除 `play_move_for_user`（选方案 B），引入斜杠命令 `/next`（实战与白板通用，直连 KataGo 落一步，不经 LLM） | **实战主局对 Agent 纯只读**，并彻底消除“代走半回合待决”的特殊状态机负担 |
| 2026-12-22 | 议题 1B（B3） | 拆解并移除 `manage_local_trial`：选区/确认归通用编辑器 Selection + HITL `ask_human`，开/退局部厮杀归 UI 按钮与可选 `/trial` 斜杠命令 | **议题 1B（B 类 6 工具）全部收官**；A+B 共 11 工具收敛为 3 个正交原语（`board_overlay` / `demonstrate_variation` / `edit_whiteboard`） |
| 2026-12-22 | 议题 2 | 敲定编辑器内部建模：`BoardSelection`（一期做全：目标棋块 + 精确空点集/拉框微调 + 安全外墙与临时补子标注）与 `BoardModel`（棋块图 + 围合域 + 局部/漏风口诊断 + Benson 静态标签） | Benson 字段明确命名为 `bensonUnconditionallyAlive`，避免把 `false` 误读成死棋 |
| 2026-12-22 | 议题 2（补充） | 可编辑多分支棋谱树暂不做（记入后续增强） | 保持现有 SGF 只读多分支浏览不变，避免一期战线拉太长 |
| 2026-12-22 | 议题 4（部分） | `inspect_board` 采用按需特征点选 `features[]`（首批含 `groups` / `benson` / `region_topology` / `move_tactics` / `ko_status`），不再单独拆分 `check_benson` | 零工具膨胀、省 Token，未来加新确定性围棋特征（如征子/眼形）只需加枚举项 |
| 2026-12-22 | 议题 4（部分） | `local_exact_solve` 选方案 A：一期定死契约与前置门控 + 极简纯 TS 轻量局部 Alpha-Beta（≤10~12 空点，限时 ~2s）跑通闭环，二期再换 df-pn/外部求解器 | 上层 Agent 与 Skill 接口稳定，后续换引擎无痛升级 |
| 2026-12-22 | 议题 4（收尾） | 局部连续多步推演拆为独立原语 `local_rollout`（选方案 B），与单局面 `katago_analyze` 解耦 | **议题 4（C 类原语）全部敲定**；全量业务工具定格为 9 个极致正交原语（另加后续内核 `load_skill` + `ask_human`） |
| 2026-12-23 | 议题 5（机制） | 确立 Skill 分层与形态：常驻 Skill（Always-on）+ 按需目录包（`SKILL.md` + `references/` + 预置 `scripts/`）；**不开放通用 bash**，改用白名单 `run_skill_script`（JSON 进/出 + 超时控制） | `local_exact_solve`（一期轻量 Alpha-Beta / 二期 df-pn & GoTools）及 Tsumego Frame 构造下沉为 `life-and-death-proof` Skill 预置脚本，不占全局工具表 |
| 2026-12-23 | 议题 6 | 敲定彻底通用的 `ask_human`（`question` / `options` / `expectBoardInput`），与 `board_overlay`、`BoardSelection` 正交解耦；改造 Agent Loop 支持 `ActiveAgentTask` 跨轮挂起/续跑与 `boardHash` 防串台 | 覆盖选题、复盘选点、边界协商、补子确认等全部人工介入场景，彻底取代分散的 `collector.choices` |
| 2026-12-23 | 议题 3 & 议题 5（收尾） | 选定方案 A（暂缓原 M2.3/M2.4 传统重 UI，直接转向 v0.3 现代 Agent 架构重构），确认首批 5 个按需 Skill 清单与四阶段分步实施路线 | **全部议题正式收官定稿** |

---

## 5. 终版架构全景与四阶段实施路线图

### 5.1 终版核心原语全景（共 11 个，零冗余）

| 类别 | 工具名 | 职责 |
| :--- | :--- | :--- |
| **棋盘呈现与写入（3）** | `board_overlay` | 左盘静态叠加层（标注、空点高亮、目标棋块、半透明拟补子），不改主棋谱 |
| | `demonstrate_variation` | 推送可点击步进的变化图 / 证明树分支卡片，不改主棋谱 |
| | `edit_whiteboard` | 唯一白板写入口（`operation`: `patch` / `load_pattern` / `setup`，易扩展）；**实战主局对 Agent 纯只读** |
| **知识检索（2）** | `search_go_patterns` | 只读检索 4,961 条内置资产库元数据 |
| | `read_go_pattern` | 只读审阅单条棋谱完整内容（初始子、分支、评语、标注），确认匹配后再写白板 |
| **沙盒分析与引擎（3）** | `inspect_board` | 零成本按需特征查询（`features[]`: `groups` / `benson` / `region_topology` / `move_tactics` / `ko_status`） |
| | `katago_analyze` | 单局面沙盒 KataGo（支持 `moves` / `patchStones` / `allowedPoints` / Tsumego Frame / `boundaryLeak` 诊断） |
| | `local_rollout` | 局部限区多步连续推演至终局（双 pass / 提劫无本身劫 / ownership 收敛 / 每步过 Benson / 步数上限） |
| **Skill 与 HITL 内核（3）** | `load_skill` | 按需读取 `skills/<name>/SKILL.md` 与 `references/` |
| | `run_skill_script` | 白名单受控执行 `skills/<name>/scripts/` 预置脚本（JSON 进/出 + 超时返回 `TIMEOUT`，**无通用 bash**） |
| | `ask_human` | 彻底通用的 HITL 暂停提问通道（`question` / `options` / `expectBoardInput`） |

- **聊天框斜杠命令层（零 LLM 开销）**：首批 `/importsgf`、`/next`（实战与白板通用直连 KataGo 落一手）、可选 `/trial`（局部试炼场）。
- **常驻 + 首批 5 个按需 Skill**：常驻铁律 + `life-and-death-proof`（含 Tsumego Frame 与一期轻量 Alpha-Beta 预置脚本）、`local-endgame-rollout`、`move-and-position-review`、`pattern-teaching`、`ui-guide`。

### 5.2 四阶段实施路线图

- **Stage 1 — 编辑器 AST 底座 + 工具瘦身 + 斜杠命令**
  - 实现 `BoardModel`（棋块图、空点/单色围合域、选区拓扑/漏风口诊断、Benson 无条件活棋算法）与 `inspect_board(features[])`；
  - 移除 A 类 5 工具 + `play_move_for_user` + `manage_local_trial`，上线 `/importsgf`、`/next`（及可选 `/trial`），改造锁盘为“思考期自动加锁、答完自动解锁”（清理旧代走半回合逻辑）；
  - 上线 `read_go_pattern` 与唯一白板写入口 `edit_whiteboard`。
- **Stage 2 — 全量 `BoardSelection` + 升级 `board_overlay` + 通用 HITL + Skill 内核**
  - 前后端实现全量 `BoardSelection`（点选棋块 + 拉框并逐点增减空点 + 安全外墙/临时补子标注）与升级版 `board_overlay`；
  - 改造 `CoachAgent` Loop：`ActiveAgentTask` 跨轮挂起/续跑 + `boardHash` 防串台 + 通用 `ask_human`；
  - 实现 `skills/` 加载器（常驻 Skill + `load_skill` + 白名单 `run_skill_script`）并落地首批 5 个 Skill。
- **Stage 3 — 沙盒计算原语 + 标杆场景端到端验收**
  - 实现沙盒版 `katago_analyze`（支持 `moves`/`patchStones`/`allowedPoints`/Tsumego Frame/`boundaryLeak` 诊断）与 `local_rollout`；
  - 在 `skills/life-and-death-proof/scripts/` 落地 Tsumego Frame 构造脚本 + 一期轻量局部 Alpha-Beta 求解脚本（≤10~12 空点，~2s 超时诚实返回）；
  - 端到端验收完整死活 HITL 协作场景（Benson → 边界协商 → 漏风补子 → 推演/精确证明/诚实放弃）。
- **Stage 4 — 后续按需演进**
  - `life-and-death-proof` 脚本无痛替换为强力 df-pn / GoTools 求解器；
  - 按需将白板 `GameTree` 升级为可编辑多分支棋谱树；
  - 持续扩充更多围棋专项 Skill（官子、全盘复盘等）。
