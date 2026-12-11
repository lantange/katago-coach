# AI 围棋教练 Agent（KataGo-Coach）产品需求文档 (PRD) 与技术设计文档

---

## 第一部分：产品需求文档 (PRD)

### 1.1 产品定位与核心理念
* **产品形态**：本地优先（Local-First）的 Web 架构个人围棋教学软件。
* **核心理念**：**“KataGo 算事实，确定性代码提特征，LLM Agent 控节奏与讲人话。”**
  打破传统围棋 AI 工具（如 KaTrain、LizzieYzy）“只给冷冰冰的胜率和变化图、不会教人”的局限，将左侧棋盘升级为 Agent 拥有控制权的**交互式教学白板（试炼场）**，右侧提供全程陪同的 AI 教练对话窗口，还原“老师面对面摆棋手把手教学生”的真实体验。

### 1.2 核心用户痛点与解决策略

| 现有痛点 | 本产品解决策略 |
| :--- | :--- |
| 复盘软件只报“亏了 4 目”，新手看不懂为什么亏 | 引入**确定性特征提取层**，将 KataGo 的目差、领地矩阵和气数变化翻译为诊断报告，由 Agent 用通俗自然语言讲解因果 |
| 静态热力图判死某块棋，新手不服气也不理解 | 提供**“不服就练”局部试炼模式**（`allowMoves`），让新手直接上手做活，Agent 操控 KataGo 寸步不让将其打服，再配合多分支反证演示 |
| 传统弱化 AI 下棋不拟人（9 步神仙棋 + 1 步送死） | 采用**双模型架构**：前台用 `Human SL` 权重模拟真实人类段位陪练，后台用超人类主干权重做精准诊断与教学推演 |
| 大模型直接聊围棋会产生严重空间幻觉（编造坐标） | 严禁 LLM 自由生成棋步，所有变化图（`pv`）、死活判定与棋形标注必须 100% 源自确定性工具调用 |

---

### 1.3 界面布局与交互原型

采用经典**左右双栏工作台**布局（桌面浏览器全屏适配）：

* **左栏：交互式棋盘试炼场（约占 60%–65% 宽度）**
  * **顶部状态栏**：当前模式徽章（`实战对弈` / `沙盒演示` / `局部试炼`）、棋盘尺寸切换（$9 \times 9$ / $13 \times 13$ / $19 \times 19$）、当前手数、胜率与目差迷你指示条、**“一键回到实战主线”**按钮。
  * **核心棋盘画布**：
    * 支持基础落子、手数显示、提子动画。
    * **教学图层**：支持叠加半透明 `ownership` 领地/死活热力图（红/蓝渐变 + 死子虚线标记）、Agent 绘制的圆圈/箭头/文字标注（如“急所”、“断点”）、局部试炼时的**高亮包围框**（框外区域暗化锁定）。
  * **底部控制条**：悔棋、停着（Pass）、分支变化图步进播放器（上一步 / 下一步 / 自动播放）、热力图显隐开关。
* **右栏：Agent 教练对话窗口（约占 35%–40% 宽度）**
  * **流式对话流**：支持 Markdown 渲染、工具调用状态折叠提示（如 `正在调用 KataGo 深度推演局部变化...`）。
  * **富交互卡片/气泡组件**：
    * **可点击的变化图标签**：例如 `[变化A：直接做眼]`、`[变化B：强行冲断]`，点击后左侧棋盘自动切入沙盒分支并播放该变化图。
    * **一键行动按钮**：如 `[进入局部试炼：不服来战]`、`[退回失误前重走]`。
  * **底部输入区**：文本提问输入框 + 快捷教学指令（如“帮我看看这步棋怎么样”、“为什么这块棋死了？”、“给我出个局部死活题”）。

---

### 1.4 核心功能模块详述

#### 模块一：双模型分级对弈（$9 \times 9$ / $13 \times 13$ / $19 \times 19$）
* 支持选择棋盘尺寸（默认 $19 \times 19$，新手可切 $9 \times 9$ 或 $13 \times 13$）、贴目（Komi）与规则（中国/日本规则）。
* 支持设置陪练段位（20k – 9d），底层调用 `Human SL` 权重（配置 `humanSLProfile`）实现拟人化对弈。

#### 模块二：盘中实时诊断与“常见俗手”拦截
* 学生每次落子后，后台异步触发主干模型与 `Human SL` 模型联合评估。
* **自动刹车机制**（可开关）：当单手目差损失 $\Delta \text{Score} < -2.5$ 目时，触发诊断：
  * 若 `humanPrior > 0.15`：判定为**典型俗手**，Agent 主动共情安抚（“这步很多棋友都会下，但其实暗藏陷阱”），并给出引导提示。
  * 若 `humanPrior <= 0.15`：判定为**随手/盲点恶手**，Agent 提示检查局部气数或征子。

#### 模块三：热力图与“不服就练”局部试炼场
* 开启热力图后，系统自动识别 `ownership` 绝对值大于 `0.8` 但棋盘上仍有对方棋子的区域，标记为“判死孤棋”。
* **实操模式 1（互动打服）**：学生点击“不服，我要做活”后，Agent 框选孤棋外扩 2–3 路区域，切换至 `local_trial` 模式，向 KataGo 注入 `allowMoves`（`untilDepth: 12`）并切换至超人类主干权重，强迫 AI 在局部奉陪到底，直至学生无路可走或奇迹做活（`ownership` 翻正）。
* **实操模式 2（N 种走法反证演示）**：Agent 提取局部人类直觉概率最高的前 3–4 个诱着，批量向 KataGo 请求惩罚变化图（`pv`），在右侧生成多分支标签页供学生一键步进观看。

#### 模块四：盘中随时提问与假设推演
* 学生在任意时刻可暂停对局并提问（如“如果我刚才直接点三三会怎样？”）。
* Agent 调用假设推演工具校验合法性并获取 KataGo 的 `pv` 与目差对比，在左侧棋盘沙盒分支中演示结果，讲解完毕一键无损还原主线对局。

#### 模块五：整局复盘教案与个人错题本
* 对局结束后，调用 `katago analysis` 的 `analyzeTurns` 批量并发扫描全盘，提取目差波动最大的 3–5 个转折点生成结构化复盘清单。
* 典型失误自动归档至本地数据库（SQLite / JSON），记录错误类型、SGF 片段与教练评语，支持下次开局前以 `initialStones` 形式摆出残局复习。

---

### 1.5 非功能性需求与约束
* **零幻觉约束**：Agent 严禁脱离工具返回结果自行编造棋步坐标或死活结论。
* **响应性能**：普通对弈落子响应 < 1.5 秒；局部深度推演（300–500 visits）响应 < 3 秒；Agent 文本输出采用流式传输（Streaming）。
* **本地硬件兼容**：支持 NVIDIA GPU（CUDA/TensorRT）、Apple Silicon（Metal/CoreML）及纯 CPU（Eigen）后端，通过配置文件灵活指定本地 `katago` 可执行文件与权重路径。

---

## 第二部分：简要技术设计文档 (Technical Design)

### 2.1 架构风格与 Monorepo 目录结构

参照 **Gemini CLI 的 Monorepo（单仓库多包）架构**，采用 **TypeScript + Node.js + pnpm workspaces** 构建，将核心 Agent 引擎、KataGo 适配层、本地 HTTP/WebSocket 服务端与 React 前端彻底解耦（去除了 Ink 终端 UI，替换为 Web 前端）：

```text
katago-coach/
├── package.json                  # Workspace 根配置与统一脚本
├── pnpm-workspace.yaml           # Monorepo 包声明
├── tsconfig.base.json            # 共享 TypeScript 编译配置
├── config/
│   ├── analysis.cfg              # KataGo 分析引擎配置文件
│   └── coach.config.json         # 本地引擎路径、权重路径、LLM API 配置
└── packages/
    ├── shared/                   # [@katago-coach/shared] 前后端共享类型与协议
    │   └── src/
    │       ├── types/            # BoardState, GameTreeNode, Annotation, WSMessage
    │       └── schemas/          # Zod 校验 Schema (工具入参、API 契约)
    ├── core/                     # [@katago-coach/core] 核心引擎与 Agent 大脑（无 UI 依赖）
    │   └── src/
    │       ├── katago/           # KataGo 子进程管理、JSON Lines 异步队列、双模型调度
    │       ├── game/             # 确定性 SGF 游戏树、主线/沙盒分支管理、基础几何/气数计算
    │       ├── analyzer/         # 确定性特征提取器（将 ownership/scoreLead 翻译为诊断报告）
    │       ├── tools/            # 12 个 Agent Tool 定义与执行器注册表
    │       ├── agent/            # LLM 客户端封装、ReAct / Tool-Use 循环、System Prompt 管理
    │       └── storage/          # 本地 SQLite / JSON 错题本与棋谱持久化
    ├── server/                   # [@katago-coach/server] 本地 Node.js 服务层
    │   └── src/
    │       ├── index.ts          # Fastify HTTP 服务 + WebSocket Server 入口
    │       └── bridge/           # 将 core 的事件流（棋盘指令、LLM 流式文本）桥接到 WS
    └── web/                      # [@katago-coach/web] React 前端工作台（替代 Ink）
        └── src/
            ├── components/
            │   ├── GoBoard/      # 棋盘渲染（SVG/Canvas）、热力图图层、标注图层、局部框选
            │   └── ChatPanel/    # 右侧对话流、变化图可点击标签、工具执行状态条
            ├── store/            # Zustand 状态管理（同步后端下发的棋盘与分支状态）
            └── hooks/            # WebSocket 断线重连与指令分发 Hook
```

---

### 2.2 核心模块详细设计

#### 1. KataGo 异步进程通信层 (`packages/core/src/katago`)
* **进程管理**：使用 Node.js `child_process.spawn` 启动 `katago analysis -model <main.bin.gz> -human-model <human.bin.gz> -config analysis.cfg`（单进程同时加载主干权重与 Human SL 权重，显存占用 < 2 GB）。
* **并发请求调度**：
  * 使用 `readline.createInterface({ input: proc.stdout })` 按行监听 JSON 输出。
  * 维护 `pendingQueries: Map<string, { resolve, reject, onProgress }>`。
  * 每次调用生成唯一 `queryId`，写入 `proc.stdin.write(JSON.stringify(payload) + '\n')`，返回 `Promise<KataGoResponse>`，天然支持多线程并发分析（如同时算主线与 3 个假设分支）。

#### 2. 确定性游戏树与特征提取层 (`packages/core/src/game` & `analyzer`)
* **游戏树 (`GameTree`)**：维护 `mainLine`（实战主干）与 `sandboxBranch`（临时教学分支）。前端棋盘渲染严格以服务端下发的当前活跃节点为准，确保“一键回到实战”零状态漂移。
* **几何特征提取 (`BoardGeometry`)**：用纯 TypeScript 实现轻量的棋盘连通块（Flood-Fill）算法，计算任意棋块的**气数（Liberties）、眼位候选点、紧气状态**。
* **诊断翻译器 (`FeatureExtractor`)**：接收 KataGo 原始 JSON，输出精简的结构化报告（严格控制在 300–500 Tokens 内喂给 LLM）：
  * 计算 `scoreDelta = curr.scoreLead - prev.scoreLead`。
  * 结合 `humanPrior` 自动打标：`common_vulgar_move` / `blunder` / `good_move`。
  * 将 361 维 `ownership` 矩阵按九宫格区域（四角、四边、中腹）聚合，并提取所有“死子坐标列表”（棋盘有子但 `ownership` 符号相反且绝对值 > 0.8）。

#### 3. Agent 工具循环与工具集 (`packages/core/src/agent` & `tools`)
参考 Gemini CLI 的 `CoreToolScheduler` 模式，将 12 个工具按职责划分为两类执行路径：
* **纯数据/计算工具（直接返回结果给 LLM）**：
  * `evaluate_current_position`、`diagnose_last_move`、`simulate_hypothetical_line`、`extract_board_geometry`、`record_student_mistake`、`get_game_review_plan`
* **UI 副作用工具（通过 EventEmitter 推送给 `server` $\rightarrow$ WebSocket 下发给前端棋盘，同时返回执行回执给 LLM）**：
  * `set_board_mode`（切换 `normal_play` / `sandbox_demo` / `local_trial` 并同步锁定 KataGo `allowMoves`）
  * `demonstrate_variation`（推送合法 `pv` 变化图并在对话区注册可点击标签）
  * `annotate_board`（下发圆圈、箭头、文字标注）
  * `rollback_to_turn`、`play_ai_response`、`setup_custom_puzzle`

#### 4. 前后端通信协议 (`packages/shared` & `server`)
采用**单条双向 WebSocket 通道**（`ws://localhost:3001/ws`），消息统一采用 Discriminated Union 类型：
* **Client $\rightarrow$ Server**：
  * `USER_PLAY_MOVE`: `{ coord, turnNumber }`
  * `USER_CHAT_MESSAGE`: `{ text, contextMode }`
  * `USER_UI_ACTION`: `{ action: 'ENTER_LOCAL_TRIAL' | 'PLAY_VARIATION' | 'ROLLBACK_MAIN', payload }`
* **Server $\rightarrow$ Client**：
  * `BOARD_STATE_SYNC`: `{ board, mode, activeBranch, ownership?, annotations?, allowRegion? }`
  * `AGENT_STREAM_CHUNK`: `{ messageId, deltaText }`
  * `AGENT_TOOL_STATUS`: `{ toolName, status: 'running' | 'done', summary }`
  * `AGENT_VARIATION_CARD`: `{ variationId, title, moves, description }`

---

### 2.3 关键数据流示例（学生下出俗手 $\rightarrow$ 局部试炼）

1. **落子触发**：学生在左栏棋盘点击 `R14`，前端发送 `USER_PLAY_MOVE`。
2. **双模型诊断**：`server` 更新 `GameTree`，调用 `KataGoEngine` 获取新盘面评估；`FeatureExtractor` 发现 `scoreDelta = -4.2` 且 `humanPrior = 0.36`，生成 `common_vulgar_move` 诊断事件。
3. **Agent 决策**：`AgentLoop` 收到诊断报告，先调用 `annotate_board` 在 `R14` 画红圈、在正解 `Q13` 画绿圈；再调用 `demonstrate_variation` 推送 KataGo 返回的惩罚变化图 `pv`。
4. **前端同步与讲解**：前端左栏即时显示标注与变化图，右栏流式输出安抚与讲解，并附带 `[不服？进入局部试炼]` 按钮。
5. **局部试炼闭环**：学生点击按钮，前端发送 `ENTER_LOCAL_TRIAL`，后端锁定 `allowRegion` 并切换至超人类权重陪练，直到学生服气或成功做活。

---

### 2.4 MVP 迭代路线图

* **Phase 1：最小闭环（1–2 周）**
  * 搭建 pnpm Monorepo 骨架（`shared` / `core` / `server` / `web`）。
  * 跑通 `KataGoEngine` 的 `stdin/stdout` JSON 异步通信与双模型加载。
  * 实现基础左棋盘（SVG 渲染 + 落子 + 胜率条）与右聊天框，跑通 `evaluate_current_position`、`play_ai_response`、`demonstrate_variation` 三个核心工具。
* **Phase 2：教学试炼场（2–3 周）**
  * 实现 `ownership` 热力图图层、死子自动识别与 `annotate_board` 视觉标注。
  * 上线 `FeatureExtractor`（俗手识别 + 气数计算）与 `local_trial`（`allowMoves` 局部打服模式）。
* **Phase 3：复盘与个性化成长（1–2 周）**
  * 接入 `analyzeTurns` 整局并发复盘与本地 SQLite 错题本。
  * 增加 $9 \times 9$ / $13 \times 13$ 预设闯关题库（`setup_custom_puzzle`）。