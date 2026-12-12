# KataGo-Coach MVP (v0.1) 产品与技术规格说明书

> 本文档基于 [katago_coach_prd.md](./katago_coach_prd.md) 裁剪与细化而成，明确 MVP 阶段的交互细节、状态机铁律与最小可行技术方案。

---

## 1. MVP 核心目标与范围边界

### 核心验证目标
以最小工程复杂度跑通核心闭环：**用户落子 / 提问 → KataGo 算事实 → 确定性特征提炼 → LLM Agent 控盘、讲人话、摆变化图**，验证“会动手教棋的 AI 老师”相比传统冷冰冰胜率工具的真实体验价值。

### 功能范围划分

| 类别 | MVP (v0.1) 包含 | 暂缓至 v0.2 / v0.3 |
| :--- | :--- | :--- |
| **基础对弈** | 9×9 / 13×13 / 19×19、二次点击确认落子、自动提子、简单打劫、悔棋、Pass 自动终局、本地存档与续盘 | 复杂规则自定义（日本点目、手动点死子）、让子棋 |
| **AI 引擎** | `KataGoEngine` 统一接口：默认 `MockKataGoEngine`（基于 `fixtures/katago` 回放 + 兜底），预留 `RealKataGoEngine` | 双模型 `Human SL` 拟人陪练与俗手分级 |
| **教学能力** | 帮我下这一步 + 追问原因、局部厮杀试炼（`allowMoves`）、变化图卡片步进演示、圆圈标注、自然语言控盘 | `ownership` 热力图与死子虚线、盘中自动刹车弹窗 |
| **存储与复盘** | 本地 `data/games/*.json`（同时存棋局与完整对话） | SQLite 错题本、`analyzeTurns` 整局并发复盘、预设题库 |

---

## 2. 架构铁律：单控制权状态机与左盘锁定

为了彻底杜绝并发竞态与误操作，系统采用**单控制权模型**：任意时刻，左侧棋盘与右侧对话严格互斥；**只有处于合法的正常对弈状态，用户才能操作左侧棋盘**。

### 2.1 后端五态状态机（唯一真相源）

```mermaid
stateDiagram-v2
    [*] --> USER_PLAYING : 开局(用户先手) / 读档(轮到用户)
    [*] --> AI_THINKING : 开局(AI先手)

    USER_PLAYING --> AI_THINKING : 用户落子 / Pass
    AI_THINKING --> USER_PLAYING : AI落子完成
    AI_THINKING --> GAME_OVER : 连续双Pass

    USER_PLAYING --> AGENT_CONVERSATION : 用户发消息给老师
    AGENT_CONVERSATION --> AGENT_CONVERSATION : 用户点追问选项 / 自由追加提问
    AGENT_CONVERSATION --> REGION_SELECTING : 局部试炼需鼠标拉框
    REGION_SELECTING --> AGENT_CONVERSATION : 框选完成或取消

    AGENT_CONVERSATION --> AI_THINKING : 老师代走后用户选"让对手继续"
    AGENT_CONVERSATION --> USER_PLAYING : 明确交还控制权(通过合法性校验)

    GAME_OVER --> AGENT_CONVERSATION : 终局提问复盘
    AGENT_CONVERSATION --> GAME_OVER : 终局对话结束
```

* **`USER_PLAYING`**：唯一允许用户操作左侧棋盘的状态（且必须同时满足：对局未结束 + 轮到用户 + 未在变化图预览中）。
* **`AI_THINKING`**：KataGo 正在计算对手回应，左盘锁定。
* **`AGENT_CONVERSATION`**：与 AI 老师交互中，左盘锁定（允许**只读**播放老师推送的变化图步进，绝不修改实战主线）。
* **`REGION_SELECTING`**：局部试炼选框态，左盘仅开放鼠标拖拽框选，禁止落子/悔棋/Pass。
* **`GAME_OVER`**：终局态，禁止落子/Pass/悔棋，仅允许保存、新开、打开棋局或复盘对话。

### 2.2 双重硬防线与解锁规则
1. **后端强拦截**：服务端收到任何变更棋盘的请求（`USER_PLAY_MOVE` / `USER_PASS` / `USER_UNDO`）时，首先校验 `state === 'USER_PLAYING' && isUserTurn && !isViewingVariation`，不满足直接拒绝。
2. **前端只认显式权限位**：每次状态同步由后端下发 `permissions` 对象，前端不做推断：
   ```ts
   interface UIPermissions {
     canPlayMove: boolean;
     canUndo: boolean;
     canPass: boolean;
     canSelectRegion: boolean;
     lockReason?: string; // 如 "老师对话中" / "AI 思考中" / "变化图预览中"
   }
   ```
3. **唯一解锁出口与完整性校验**：
   * 在 `AGENT_CONVERSATION` 中，用户可忽略选项自由追加提问，期间左盘**始终保持锁定**。
   * 仅当用户点击带“交还控制权”语义的选项、或明确表达结束对话由 Agent 调用 `release_board_control`、或触发 `new_game` / `load_game` 时，才允许退出对话态。
   * **防半截局面**：交还控制权前后端必须校验当前是否真的轮到用户（例如老师刚替黑方落子，此时实为白方回合，后端绝不允许直接解锁，必须先让 AI 走完白棋或撤销黑棋后再切回 `USER_PLAYING`）。
   * **异常兜底**：LLM 接口超时或报错时，提供重试及安全恢复按钮，防止界面死锁。

---

## 3. 基础对弈与存档交互规格

### 3.1 落子（防误触二次确认）
* 鼠标悬停合法空白交叉点 → 显示半透明虚影。
* **第 1 次点击**：放置“待确认棋子”（高亮环）。若此时点击其他空白处，重新按规则校验并移动待确认棋子。
* **第 2 次点击同一交叉点**（或按 `Enter`/`Space`）：正式落子。
* **非法点拦截**：点击已有棋子、自杀点或打劫禁着点时，不放置待确认棋子并给出轻提示。

### 3.2 自动提子与自杀判定
* 确认落子后由确定性规则引擎自动执行，**无需用户手动点子**：
  1. 临时放子；
  2. 检查上下左右 4 个相邻的**对方棋块**，若气数为 `0` 则整块移除并累计提子数；
  3. 提完对方死子后，再检查刚落下己方棋块的气数，若仍为 `0` 则判定为自杀禁着并回滚。

### 3.3 简单打劫（Simple Ko）
* 操作与普通落子无异。
* 判定规则：模拟落子 + 自动提子后，若新盘面与“两手前（对手上一手落子前）”完全一致，则该点为本手禁着点（`koPoint`）。
* 界面对 `koPoint` 做淡淡的禁着标记并在点击时提示“打劫禁着”；只要别处落子或 Pass，下一手自动解除。

### 3.4 悔棋（严格边界处理）
* **可用条件（`canUndo`）**：处于 `USER_PLAYING` + 轮到用户 + **用户至少已下过 1 手**（即历史记录末尾 2 手为“用户上一手 + AI 回应”）。
  * 用户执黑先手：至少满 2 手才可悔棋，悔后回到空盘（第 0 手）。
  * AI 执黑先手：开局 AI 下完黑 1 时**不可悔棋**；至少满 3 手才可悔棋，悔后保留 AI 黑 1，回到第 1 手轮到白方重下。
* **执行动作**：固定回退 2 手，同步恢复两手前的棋盘、提子数与 `koPoint`。

### 3.5 Pass（停着）与终局结算
* Pass 作为普通一手记录在 `GameTree` 中（`coord: 'pass'`），清空 `koPoint` 并轮换回合。
* 若上一手 AI 已 Pass，用户点击 Pass 时弹二次确认（避免误结束）。
* **连续双 Pass** → 进入 `GAME_OVER`，直接调用 KataGo 当前盘面 `scoreLead` 自动结算胜负（免手动点死子），展示结果与 `重新开局` / `让教练点评` 按钮。

### 3.6 本地存档、重新开局与打开现有棋局
* **存档路径与内容**：后端保存至本地 `data/games/<gameId>.json`，单份存档包含：
  * 对局元信息（创建时间、更新时间、棋盘尺寸、先手方、贴目、当前手数、对局状态）；
  * 完整着法历史 `GameTree`（读档后可无损续下、继续悔棋）；
  * 完整右侧对话记录、变化图卡片及 LLM 会话上下文。
* **脏状态追踪（`hasUnsavedChanges`）**：
  * 空盘且无对话、或刚保存完 → `false`；任何落子/Pass/悔棋/新对话 → `true`。
  * 同一盘棋重复点击「保存」覆盖原文件。
* **点击「重新开局」流程**：
  1. 若 `hasUnsavedChanges === false` → 直接弹出「新建对局」配置框；
  2. 若 `hasUnsavedChanges === true` → **先弹出「是否保存当前对局？」**（`保存` / `不保存` / `取消`），处理完后再弹出「新建对局」配置框；
  3. 「新建对局」配置框选择：棋盘大小（`9×9` / `13×13` / `19×19`）、谁先手（`我执黑先手` / `AI 执黑先手`）；
  4. 确认后：中断旧 KataGo 任务，重置棋盘，**清空右侧聊天框与 LLM 上下文**；若 AI 先手则自动落黑 1。
* **点击「打开现有棋局」流程**：
  * 同样先校验 `hasUnsavedChanges`；再从 `data/games/` 列表选择历史存档，恢复棋盘、完整历史与聊天记录，直接继续对弈或复盘。

---

## 4. AI 教练核心教学场景

### 场景一：「帮我下这一步」→ 追问「为什么要下这里？」
1. 用户输入“帮我下这一步” → 进入 `AGENT_CONVERSATION`，左盘锁定。
2. Agent 调用 KataGo 获取当前最优手、次优手对比与 `pv`，将分析快照缓存到该手节点上。
3. Agent 替用户落子并高亮标出（此时**先不让对手落子**，方便学生看清），在右侧给出提示性选项：
   * `[为什么要下这里？]`（读取缓存快照讲解因果 + 推送可点击变化图卡片）
   * `[不满意，撤回这一步]`（撤销代走，交还控制权）
   * `[明白了，让对手继续]`（触发 AI 对手落子，随后解锁左盘交还控制权）
4. 学生也可不点选项，直接追问“如果我下在 D4 会怎样？”，左盘保持锁定直到明确交还控制权。

### 场景二：「局部范围厮杀」（`local_trial`）
1. **指定范围的三种方式**：
   * 用户未指定范围（如“就在刚才这里跟我杀” / “右上角跟我练”）→ Agent 调用确定性工具 `infer_local_region`，按方位或以最后一手/附近未安定棋块为中心外扩 2–3 路自动框选；
   * 用户口头指定坐标或调整（如“往左再扩两路”）；
   * 用户选择手动框选 → 切入 `REGION_SELECTING`，在左盘鼠标拖拽框选。
2. 框选确认后，给出选项 `[范围合适，开始局部厮杀]` / `[调整范围]` / `[取消回到实战]`。
3. 进入局部试炼：
   * 左盘框外暗化锁定，**自动记录切入前的实战主线节点，试炼走沙盒分支**；
   * 后台向 KataGo 注入 `allowMoves`（限定框内坐标，`untilDepth` 深度约束），强制 AI 在局部奉陪到底；
   * 解锁框内区域进入 `USER_PLAYING` 开始对杀；随时可点击「退出局部试炼，回到实战」无损还原主线。

### 场景三：自然语言控制软件
* **GUI 按钮与 Agent 工具共用同一套底层 `GameService` 校验逻辑**。
* 支持通过对话触发：悔棋（“悔一步”）、保存（“保存棋局”）、新开（“新开一盘 9 路你先手”）、打开棋局（“打开上次那盘棋”）。
* 涉及覆盖/清空未保存棋局时，工具返回 `NEEDS_SAVE_CONFIRMATION`，由 Agent 在对话中给出确认选项，绝不静默丢数据。

---

## 5. MVP 精简技术设计与工具清单

### 5.1 架构风格与 Monorepo 结构（参照 Gemini CLI 单仓库多包架构）
采用 **TypeScript + Node.js + pnpm workspaces**，参照 Gemini CLI 的 **Core 与 UI 彻底解耦** 及 **`ToolRegistry` + `CoreToolScheduler`** 调度模式（将终端 Ink UI 替换为本地 Server + React Web 工作台），MVP 暂不引入 SQLite：

```text
katago-coach/
├── package.json                  # Workspace 根脚本（dev / build / test / typecheck）
├── pnpm-workspace.yaml           # Monorepo 包声明
├── tsconfig.base.json            # 共享 TypeScript 配置
├── config/
│   └── coach.config.json         # 引擎模式（mock/real）、Gemini API 配置
├── data/
│   └── games/                    # 本地对局存档（棋局 + 完整对话 JSON）
└── packages/
    ├── shared/                   # [@katago-coach/shared] 共享类型、WS 协议与 Zod Schema
    ├── core/                     # [@katago-coach/core] 无 UI 依赖的核心大脑（对标 gemini-cli/packages/core）
    │   └── src/
    │       ├── katago/           # KataGoEngine 接口、MockKataGoEngine（默认）与 RealKataGoEngine
    │       ├── game/             # GameTree（主线+沙盒）、提子/打劫/气数引擎、SessionStateMachine
    │       ├── analyzer/         # 确定性特征提取（scoreDelta、Top 3 PV、局部气数与区域推导）
    │       ├── tools/            # ToolRegistry + CoreToolScheduler（统一校验、执行与事件派发）
    │       ├── agent/            # GeminiClient（@google/genai）、ReAct 循环、System Prompt
    │       └── storage/          # data/games/*.json 存档读写
    ├── server/                   # [@katago-coach/server] Fastify HTTP + 单条双向 WebSocket 桥接层
    └── web/                      # [@katago-coach/web] React + Vite + Zustand 前端工作台（替代 Ink CLI）
```

### 5.2 引擎与模型约定

#### 1. KataGo 离线测试与协议铁律（对齐 `fixtures/katago/README.md`）
* **开发期以测试/Mock 代替真机部署**：默认运行 `MockKataGoEngine`（一级命中 `fixtures/katago/01`–`07` 真实录制数据，二级对任意自由落子返回合法兜底着法与符合 Schema 的评估数据），并用自动化单测覆盖协议解析与错误处理。
* **协议实测铁律**：
  * **规则与贴目**：中国规则（`chinese`），常规贴目 `7.5`（残局题 `0.0`）。
  * **视角统一为黑棋**（`reportAnalysisWinratesAs = BLACK`）：`scoreLead`、`winrate`、`ownership` 均为黑棋视角；计算白棋单手目差变化时必须取反：`scoreDeltaForMover = (mover === 'B' ? +1 : -1) * (after.scoreLead - before.scoreLead)`。
  * **一维坐标映射**：行从顶到底（`N..1`），列从左到右（`ABCDEFGHJKLMNOPQRST`，跳过 `I`）；`policy` / `humanPolicy` 长度为 $N^2 + 1$，末尾索引 $N^2$ 为 `pass`。
  * **`allowMoves` 必须双向约束**：局部试炼时必须同时约束 `"B"` 和 `"W"` 双方，防止未受限一方脱先；若使用 `humanPolicy` 取局部诱着，必须在业务代码中先按框内合法点过滤再重归一化。
  * **错误响应优先判断**：KataGo 报错不会退出进程，而是返回 `{ "id", "field", "error" }`，解析层必须先判 `"error"` 再走正常分支。

#### 2. LLM API 配置
* 统一接入 **Gemini API**（官方 SDK `@google/genai`），支持 Function Calling / Tool-Use 与流式输出。
* **默认模型**：**Gemini 3.8 Flash**（通过配置文件或环境变量 `GEMINI_MODEL` 可覆盖，API Key 通过 `GEMINI_API_KEY` 注入）。

### 5.3 MVP Agent 工具集（精简至 9 个核心工具）

| 工具名称 | 类型 | 职责 |
| :--- | :--- | :--- |
| `evaluate_position` | 计算 | 调用 KataGo 评估当前/指定局面，返回胜率、目差、Top 3 着法与 `pv` |
| `simulate_line` | 计算 | 推演用户提出的假设着法（“如果我下 D4 呢”），返回合法性与后续 `pv` |
| `infer_local_region` | 计算 | 根据方位或最后一手/棋块自动推导局部试炼坐标框 |
| `play_move_for_user` | 控盘 | 替用户在主线落子并缓存分析快照（暂不触发对手落子） |
| `demonstrate_variation` | UI | 推送合法 `pv` 生成可点击变化图卡片，联动左盘只读步进 |
| `annotate_board` | UI | 在左盘指定坐标绘制圆圈/文字标注 |
| `manage_local_trial` | 控盘 | 预览/调整局部框、进入局部试炼（注入 `allowMoves`）或退出回主线 |
| `game_session_action` | 会话 | 统一执行悔棋、保存、列出/打开存档、新开棋局（带脏状态校验） |
| `release_board_control` | 状态 | 校验盘面完整性（必要时补齐对手落子），结束对话并解锁左盘 |

---

## 6. MVP 落地里程碑建议

1. **M1（基础对弈 + 状态机底座）**：搭建 Monorepo、规则引擎（落子/提子/打劫/悔棋/Pass）、单控制权状态机、`data/games/` 存档读写、SVG 棋盘与基础 UI。
2. **M2（MockKataGoEngine + 协议单测 + 人机对弈）**：基于 `fixtures/katago` 实现 `MockKataGoEngine`（回放 + 兜底）与协议/特征提取单测（预留 `RealKataGoEngine`），跑通人机对弈、终局自动算目、局部试炼双向 `allowMoves` 沙盒。
3. **M3（Gemini Agent 教学闭环）**：接入 Gemini API（默认 Gemini 3.8 Flash）与 9 个核心工具，完成左侧锁定 + 右侧提示性选项 + 变化图卡片联动，完整打通三大教学场景。
