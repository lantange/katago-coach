# KataGo-Coach 第二阶段（v0.2）产品需求与技术规格说明书

> 本文档承接 [katago_coach_prd.md](./katago_coach_prd.md) 与 [mvp_spec.md](./mvp_spec.md)，旨在将左侧棋盘从单一的“人机正式对弈棋盘”升级为 **“先是自由教学棋盘，再是有规则的对战棋盘”** 的多模式围棋学习工作台，并按 **M2.1 → M2.2 → M2.3 → M2.4** 四个独立里程碑分步推进。

---

## 1. 核心目标与架构原则

### 1.1 问题背景与产品定位升级
一期（v0.1）完成了人机对弈、双模型分级陪练、盘中提问与局部试炼闭环，但底层将**棋盘状态**与**正式人机对局**强耦合：
* 棋盘只能从空盘第 0 手开始严格黑白交替落子，不支持静态摆子（`initialStones`）；
* 每次落子必定触发 AI 自动应手，无法作为“磁性挂盘”自由摆棋或演示基础概念；
* 无法让 Agent 直接摆出定式教学，也无法载入死活残局进行专项训练。

第二阶段的核心理念升级为：**棋盘能力与对局模式彻底解耦**——底层先是一块通用、可自由摆子、支持任意初始局面与标准 SGF 树的围棋棋盘，上层再承载**实战对弈、自由白板、死活训练、定式学习**四种教学活动。

### 1.2 四条不可动摇的设计原则
1. **底座统一（Position + Tree 同构）**
   * 统一用 `initialStones + initialPlayer + komi + moves + localRegion` 表达所有场景（空盘对弈、让子棋、自由白板、死活残局、定式分支），与 KataGo Analysis API 及标准 SGF（FF[4]）原生同构。
2. **方案 B（主实战挂起）与临时性边界**
   * **只有正式实战对局（`match`）需要本地持久化存档**（`data/games/*.json`）与 `hasUnsavedChanges` 未保存保护。
   * **白板（`study`）、死活训练（`puzzle`）、定式学习（`joseki`）全部为临时性内存会话**：讲完/做完即释放，切出、换题、清空均**不弹未保存提示，不写入正式存档列表**。
   * 在实战中途切往任意临时教学模式时，原实战对局（棋盘、历史、对话、未保存状态）在后端内存中**完整挂起保留**，顶部常驻一键**「返回实战（第 N 手）」**无损还原。
3. **零幻觉铁律（Deterministic First）**
   * 严禁 LLM 凭记忆编造死活题坐标、定式坐标或对称变换后的坐标。
   * 所有死活题、定式变化、基础概念演示图形必须源自**内置结构化题库/定式库/模板库**或**外部导入的 SGF**，并通过确定性规则引擎校验（无越界、无重叠、无 0 气死子）与 KataGo 实时算力兜底。
4. **分步推进、逐段闭环**
   * 严格按 **M2.1 → M2.2 → M2.3 → M2.4** 顺序分阶段开发与验收，每一阶段都具备独立可用的用户价值与自动化单测，不并行堆叠复杂度。

---

## 2. 顶层工作区模型与状态机（方案 B）

### 2.1 双槽会话架构（`MatchContext` + `EphemeralContext`）

后端 `WorkspaceManager`（包裹并扩展一期 `GameSessionManager`）维护两个隔离的上下文槽位：

```text
WorkspaceSession
├── activeMode: 'match' | 'study' | 'puzzle' | 'joseki'
├── matchContext: MatchContext          // 唯一持久化主槽（一期正式实战，永不因临时教学丢失）
│   ├── gameId, tree, opponentProfile, localTrial...
│   ├── hasUnsavedChanges               // 仅实战有脏状态
│   └── chatMessages                    // 实战专属对话流（随 data/games/*.json 保存）
└── ephemeralContext: EphemeralContext | null   // 临时教学槽（纯内存，退出即弃）
    ├── mode: 'study' | 'puzzle' | 'joseki'
    ├── boardState / sgfTree / puzzleRuntime / josekiRuntime
    └── chatMessages                    // 临时教学对话流（不污染实战对话与存档）
```

### 2.2 模式切换与挂起流转图

```mermaid
stateDiagram-v2
    state "正式实战 (match)" as MATCH
    state "临时白板 (study)" as STUDY
    state "死活训练 (puzzle)" as PUZZLE
    state "定式学习 (joseki)" as JOSEKI

    [*] --> MATCH : 启动默认进入实战

    MATCH --> STUDY : 切到白板 / 复制当前局面到白板 / Agent演示概念
    MATCH --> PUZZLE : 进入死活训练 / 导入SGF死活题
    MATCH --> JOSEKI : 进入定式学习 / Agent摆定式

    STUDY --> MATCH : 一键"返回实战" (丢弃白板，无损还原)
    PUZZLE --> MATCH : 一键"返回实战" (丢弃当前题，无损还原)
    JOSEKI --> MATCH : 一键"返回实战" (丢弃定式，无损还原)

    STUDY --> PUZZLE : 以当前白板局面直接做死活练习
    STUDY --> JOSEKI : 切去定式学习 (直接丢弃临时白板)
    PUZZLE --> JOSEKI : 切去定式学习 (直接丢弃当前题)
    JOSEKI --> PUZZLE : 切去死活训练 (直接丢弃当前定式)

    STUDY --> MATCH : "从当前局面开战" (校验挂起实战是否未保存 -> 开启新实战)
```

### 2.3 关键边界规则
1. **实战挂起保护**：
   * 从 `match` 切入 `study` / `puzzle` / `joseki` 时：
     * 自动取消/忽略挂起实战中未完成的异步 KataGo 思考任务（递增 `generationId`）；
     * `matchContext` 完整冻结在内存，顶部 UI 始终显示**返回条**，例如：`← 返回实战（19×19 · 第 40 手 · 未保存）`。
   * 返回 `match` 时：释放 `ephemeralContext`，右侧立刻还原 `matchContext.chatMessages`，左盘还原挂起时的盘面与权限状态。
2. **对话流隔离与自然语言触发衔接**：
   * 若用户在 `match` 对话框说：“老师，给我摆个星位点三三定式”或“给我出个初级死活题”：
     * Agent 调用 `switch_workspace_mode` / `load_joseki` / `load_puzzle` 挂起实战并激活临时槽；
     * 该次用户消息与后续教学问答归入 `ephemeralContext.chatMessages`（并在消息顶部标注“已临时切换至定式教学 · 原实战已挂起”），原 `matchContext.chatMessages` 保持干净，绝不把做题或定式聊天混入实战存档。
3. **唯一触发“旧实战未保存”确认的场景**：
   * 在临时模式内部随便切题、清空、切回原实战，**均不弹窗**；
   * 只有当用户在白板点击**「从当前局面开战」**（或导入棋谱选择**「作为新实战开下」**）准备替换 `matchContext` 时，若挂起的 `matchContext.hasUnsavedChanges === true`，复用一期 `UnsavedConfirmModal` 提示先保存/不保存/取消。
4. **单控制权状态机兼容**：
   * `match` 模式：100% 沿用一期五态状态机（`USER_PLAYING` / `AI_THINKING` / `AGENT_CONVERSATION` / `REGION_SELECTING` / `GAME_OVER`）。
   * `study` 模式：新增 `FREE_STUDY` 控制态，左盘始终开放摆子/自由试下（无需等待 AI）；仅当主动向 Agent 提问（`AGENT_CONVERSATION`）或点击“拉框”（`REGION_SELECTING`）时短暂锁定左盘。
   * `puzzle` / `joseki` 模式：复用 `USER_PLAYING`（等待学生走下一手）、`AI_THINKING`（系统/KataGo 应手）、`AGENT_CONVERSATION`（教练讲解/提示）、`DRILL_FINISHED`（过关或失败结算，支持一键重做/查看正解/下一题）。

---

## 3. 核心功能模块详细规格

### 3.1 通用棋盘底座升级（M2.1）

#### 1. `InitialBoardSetup` 与 `GameTree` 升级
```ts
export interface InitialBoardSetup {
  boardSize: BoardSize;
  initialStones: Array<{ player: StoneColor; coord: string }>;
  initialPlayer: StoneColor; // 默认 'B'
  komi: number;              // 常规 7.5，残局/死活题默认 0.0
}
```
* `GameTree` 构造函数新增可选 `initialSetup` 参数，turn 0 节点直接渲染 `initialStones` 并设置 `nextPlayer = initialPlayer`。
* **确定性合法性校验（`validateInitialSetup`）**：
  * 校验所有坐标在 `boardSize` 合法范围内且无重复坐标；
  * 校验所有连通棋块的气数均 `>= 1`（禁止出现 0 气死子摆盘，防止传入 KataGo 报错）。
* **KataGo 协议自动透传**：所有调用 `katagoEngine.analyze` 的地方（评估、AI 落子、假设推演、局部试炼、热力图）统一从当前树读取 `initialStones` 与 `initialPlayer` 填入 `KataGoAnalysisRequest`。
* **存档向后兼容**：`SavedGameFile` 扩展可选字段 `initialStones?: Array<{ player: StoneColor; coord: string }>` 与 `initialPlayer?: StoneColor`，完全兼容一期已保存的 `data/games/*.json`（缺省即空盘黑先）。
* **手数显示**：`initialStones` 为静态题干子，不显示手数；`moves` 从第 1 手起顺序编号。

---

### 3.2 `ownership` 领地与死子热力图（M2.1）

复用 [fixtures/katago/README.md](./fixtures/katago/README.md) 中已验证的 KataGo 协议事实，作为跨模式通用教学图层（实战、白板、死活训练均支持开关）。

#### 1. 数据与特征提取（`FeatureExtractor` 扩展）
* 请求开关：`includeOwnership: true`（开启热力图时实时拉取并按当前 `boardHash` 缓存；实战中若关闭热力图，可不额外强制拉取以节省开销，或在常规评估时一并带回缓存）。
* **视角与死子判定铁律**（严格对齐 `reportAnalysisWinratesAs = BLACK`）：
  * `ownership` 长度为 $N \times N$，取值 `[-1, +1]`，正为黑地、负为白地；索引 `idx = row * boardSize + col`（`row = 0` 为棋盘顶部第 `N` 行）。
  * **判死孤棋自动识别（`extractDeadStones`）**：
    * 棋盘为黑子（`'B'`）且 `ownership[idx] < -0.8` → 标记为**判死黑子**；
    * 棋盘为白子（`'W'`）且 `ownership[idx] > +0.8` → 标记为**判死白子**。
  * **九宫格领地摘要（`summarizeOwnershipByZone`）**：将 361 维数组压缩为九宫格（四角、四边、中腹）的领地归属与死子坐标列表，控制在 ~150 Tokens 内提供给 Agent，让教练能准确说出“左下角那 4 颗黑子目前已被判定为死子”。
* **Mock 引擎支持**：`MockKataGoEngine` 命中 `01`/`03`/`06` 夹具时原样返回真实 `ownership`；兜底生成模式基于棋盘已有棋子距离衰减生成 `[-1, +1]` 合理数组，保障离线前端联调与自动化测试。

#### 2. 前端视觉渲染规格（`GoBoard`）
* **开关入口**：棋盘工具栏新增「领地热力图」切换按钮（快捷键可后续预留），状态同步显示加载中提示。
* **领地色块图层**：
  * `|v| < 0.15`：不绘制（保持未定型区域画面整洁）；
  * `v >= 0.15`（黑方领地）：绘制半透明深色/暖红方格或柔光点，透明度按 `Math.min(0.65, |v| * 0.65)` 映射；
  * `v <= -0.15`（白方领地）：绘制半透明浅蓝/白方格，透明度同上。
* **死子标注图层**：在被 `extractDeadStones` 判死的棋子上叠加醒目的半透明虚线框或 `×` 标记，悬停时提示“AI 判断此子已死（归属度 XX%）”。

---

### 3.3 自由摆棋白板模式（`study`，M2.1）

#### 1. 两种子工具态
* **摆子编辑态（`setup`）**：
  * 工具栏：`摆黑子 (B)` / `摆白子 (W)` / `橡皮擦` / `清空棋盘` / `切换路数 (9/13/19)` / `先手方 (黑先/白先)`。
  * **交互优化**：编辑态下**单击即落子/擦除**（不走实战的二次点击防误触确认），若点击已有同色子可直接擦除，点击异色子则替换，提升手动摆题与摆棋形效率。
  * 在 `setup` 态编辑时，直接修改基准盘面（若有此前试下的 `moves`，自动固化当前可见盘面为新的 `initialStones` 并清空试下手数）。
* **自由试下态（`explore`）**：
  * 遵守围棋规则（自动提子、禁自杀、简单打劫），支持用户**一人分饰黑白交替试下**，**不触发 AI 自动落子**。
  * 提供单步回退（悔 1 手）、回到白板基准盘面（第 0 手）、Pass、切换当前待落子颜色等操作。
  * 随时可点击**「KataGo 分析此局面」**获取当前胜率/目差/Top 3 推荐点与热力图，或在右侧向教练提问。

#### 2. 跨模式流转入口
* **实战 → 白板**：实战顶部工具栏提供**「复制到白板研究」**，将实战当前盘面作为 `initialStones` 与 `nextPlayer` 拷贝进临时白板（挂起原实战），自由推演不影响原对局。
* **白板 → 实战**：白板工具栏提供**「从当前局面开战」**：
  * 先运行 `validateInitialSetup`（若有 0 气死子给出明确标红提示，阻止开战）；
  * 若挂起实战有未保存改动，先弹 `UnsavedConfirmModal`；
  * 弹出轻量配置框选择：`我执黑 / 我执白`、`对手级别`、`贴目（默认 7.5，残局可改 0.0）`，确认后正式创建新实战对局并释放临时白板。

#### 3. Agent 教学白板能力（防幻觉）
* **内置基础概念教学模板库（`packages/core/src/teaching/conceptDemos.ts`）**：预置高频入门概念图形（气与提子、打吃与逃跑、虎口与禁入点、简单打劫、真眼与假眼、征子、枷吃、倒扑、接不归、双活），确保初学者问基础概念时 100% 坐标精准。
* **Agent 工具**：
  * `load_concept_demo`：一键切入临时白板，摆出指定基础概念图形 + 自动添加标注 + 推送演示变化卡片。
  * `setup_board_position`：允许 Agent 按用户明确给出的坐标在白板摆子/修改盘面（必须通过 `validateInitialSetup` 校验，若存在 0 气子或非法坐标，工具返回错误要求修正）。

---

### 3.4 标准 `.sgf`（FF[4]）导入与导出引擎（M2.2）

将标准 SGF 引擎放在死活与定式之前完成，使后续题库与定式库直接复用到同一套多分支树解析与渲染底座。

#### 1. SGF 核心能力（`packages/core/src/sgf/`）
* **支持标准属性集合**：
  * 根属性：`FF[4]`、`GM[1]`、`SZ[9|13|19]`、`KM`、`HA`、`GN`、`PB`、`PW`、`BR`、`WR`、`RE`、`DT`
  * 摆子与先手：`AB`（多值添加黑子）、`AW`（多值添加白子）、`AE`（清除子）、`PL[B|W]`
  * 着法：`B[xy]`、`W[xy]`（支持 `[]` 或 19 路 `tt` 识别为 `pass`）
  * 教学注释与标记：`C[...]`（节点评语）、`CR`（圆圈）、`TR`（三角）、`SQ`（方块）、`MA`（叉号）、`LB[xy:text]`（文字标注）
  * **完整多分支树（Variations）**：支持解析 `(;... (;分支A) (;分支B))` 任意层级嵌套，输出标准 `SgfNode` 树结构。
* **坐标双向转换**：
  * SGF 小写双字母（`a`..`s`，`a=0`，**包含 `i`**）↔ 内部 `GridPoint { row, col }` ↔ GTP 坐标（`A..T`，**跳过 `I`**），附完整边界单测。

#### 2. 导出功能
* **实战对局导出 `.sgf`**：工具栏新增「导出 SGF」，将当前实战（含 `initialStones`、`moves`、对局信息、胜负结果）序列化为标准 `.sgf` 文件触发浏览器下载。
* **白板局面导出 `.sgf`**：白板工具栏提供「导出 SGF」，把当前摆子与试下着法直接下载为 `.sgf`（纯快捷导出，不进本地存档）。

#### 3. 导入与智能场景路由
* **入口**：顶部菜单「导入 SGF」弹窗（支持拖拽/选择 `.sgf` 文件，或直接粘贴 SGF 文本），也支持在对话框里直接粘贴 SGF 文本由 Agent 调用 `import_sgf_content` 解析。
* **智能类型识别与入口选择**：
  * **对局谱（如野狐/弈城棋谱）** → 在临时白板**打谱模式**打开：提供步进条（首手 / 上一手 / 下一手 / 末手 / 进度滑块）、支持浏览 SGF 内自带分支与评语 `C[...]`、随时开热力图或问教练“这步棋怎么样”、以及「从当前手数开战」。
  * **残局/死活 SGF**（含 `AB`/`AW` 初始子）→ 默认在白板打开；M2.3 上线后可一键选择「作为死活题直接开练」。
  * **定式 SGF**（含多分支角部变化）→ M2.4 上线后支持一键进入「定式演示/跟练」。
* **安全与体量约束**：单文件大小上限 512 KB，仅接受 `SZ` 为 9 / 13 / 19 且 `GM[1]`（围棋），解析失败返回清晰中文报错行号/原因。

---

### 3.5 死活 / 吃子 / 手筋专项训练（`training: puzzle`，M2.3）

#### 1. 题目来源（三合一）
1. **内置分级基础题库（`data/puzzles/`）**：
   * 首批内置 24–30 道精选入门与初级题，按主题与难度分类：
     * **入门吃子（20k–15k）**：一线吃子、抱吃、门吃、征子、枷吃、扑与倒扑、接不归；
     * **基础死活（15k–10k）**：直三/曲三/丁四/刀把五/梅花六做活与点杀、破眼与做眼、双活基础；
     * **初级手筋（10k–5k）**：滚打包收、金鸡独立、乌龟不出头、连扳手筋。
   * 使用标准 SGF（含正解/常见错解分支及节点评语）+ 轻量索引 `manifest.json` 管理，零幻觉且极易扩充。
2. **外部导入 SGF 死活题**：用户上传或粘贴的带 `AB`/`AW` 死活题 SGF 直接进入训练场（支持单题与含多题的合集选择）。
3. **白板/实战一键转题**：用户在白板摆好局部残局（或从实战复制局面到白板），框选局部区域并选定目标（如“黑先做活”/“黑先杀白”/“局部自由练习”），立刻开练。

#### 2. 双引擎判题与应手机制（核心亮点）
| 情况 | 执行策略 | 教学反馈 |
| :--- | :--- | :--- |
| **命中题库 SGF 分支树**（Tier 1） | 沿预设树即时返回最强抵抗（正解线）或典型反击（错解线），响应 `< 100ms` | 读取节点评语并由 Agent 润色讲解；走到正解终点立即判**过关**，走到错解终点立即判**失败**并给出重做/看正解 |
| **走出题库外偏招 / 无分支自摆题**（Tier 2） | 自动无缝降级至 **KataGo 局部实时应手**：注入 `initialStones` + 双向 `allowMoves`（`localRegion`）+ **超人类主干权重** + `komi: 0.0` + `includeOwnership: true` | AI 在局部寸步不让打服；每手评估目标棋块 `targetCoords` 平均 `ownership` 或提子结果：达成目标判过关，彻底被杀/无棋可走判失败，并可随时生成惩罚变化图卡片 |

#### 3. 训练交互体验
* **局部聚焦**：默认高亮题目所在局部区域（`localRegion` 自动根据 `initialStones` 外扩 2–3 路推导，允许用户手动微调），框外暗化锁定。
* **分级提示（不直接剧透）**：
  * 第 1 次点「提示」：给出思路方向启发（如“注意敌棋外气紧，考虑先扑破眼”）+ 可选高亮候选小区域；
  * 第 2 次点「提示」：标出下一步第一手正解坐标（绿圈）。
* **快捷操作**：`重做本题`、`退回一步`、`查看正解（变化图步进）`、`开启死活热力图`、`下一题`、`换一类题目`。
* **临时性原则**：仅在当前内存会话内记录已刷过题号（避免“下一题”重复抽到），不写正式存档、切换退出无弹窗。

---

### 3.6 定式学习演示与互动跟练（`training: joseki`，M2.4）

#### 1. 内置精选定式库（`data/joseki/`）
* 同样采用**标准 SGF 多分支树 + `manifest.json` 索引**，彻底杜绝 LLM 编造定式坐标。
* 首批精选 **12–15 个高频入门与实战经典定式**，按开局角部归类：
  * **星位定式**：点三三基本型（含爬与立、挡方向选择）、小飞挂小飞应、小飞挂一间低夹、小飞挂大飞应/二间高夹基础；
  * **小目定式**：小飞挂小飞应、小飞挂一间高夹、高挂托退定式、高挂一间低夹基础、小飞守角；
  * **三三/目外入门型**：三三基本型、常见入门骗着与破解。
* **四角对称变换引擎（`packages/core/src/game/symmetry.ts`）**：
  * 所有定式统一以标准角（如右上角 `19×19`）存储，支持 8 种确定性几何变换（`top_right` / `top_left` / `bottom_right` / `bottom_left` × 镜像翻转）；
  * 用户说“把星位点三三摆在左下角”或“贴合我刚才实战右下角的方向”时，由代码做确定性坐标映射，Agent 零计算误差。

#### 2. 两种学习模式
1. **定式讲解演示模式（`demo`）**：
   * Agent 调用 `load_joseki` 切入临时定式台，摆出起始角部（或完整定式树）。
   * 左侧提供**步进演示播放器** + 关键手圆圈/文字标注，右侧展示**分支导航卡片**（例如：`[主变化：取角取地]`、`[变化 B：外势压迫]`、`[常见俗手陷阱]`）。
   * **随时打断追问**：演示停在任意一手，学生均可提问“第 4 手我不扳直接长行不行？”，Agent 调用 `simulate_line` 交给 KataGo 实时算目差与惩罚变化图，讲透棋理而不是死记硬背。
2. **定式互动跟练模式（`practice`）**：
   * 学生选择扮演黑方或白方，亲自一步步走出定式；
   * 走入定式库内合法分支 → 系统按定式树应对并简述本手意图，走完完整定式即过关；
   * 走出定式外偏招 → 立刻暂停并提示“这步脱离开了标准定式”，若命中预设“俗手陷阱”分支直接播放反击，否则调用 KataGo 实时计算目差损失与反击变化图，随后允许学生撤回重走或切换查看正解。

---

## 4. Agent 新增工具清单（分阶段接入）

所有工具沿用现有 `ToolRegistry` + Zod Schema 强校验，严格保持“工具算事实、代码控状态、LLM 讲人话”。

| 里程碑 | 工具名称 | 类型 | 职责说明 |
| :--- | :--- | :--- | :--- |
| **M2.1** | `switch_workspace_mode` | 工作区 | 切入临时白板（可选择空盘或复制当前实战盘面）或一键返回挂起的实战主局 |
| **M2.1** | `setup_board_position` | 控盘 | 在白板模式下按合法坐标批量摆子/清空/设先手（强校验无 0 气死子） |
| **M2.1** | `load_concept_demo` | 教学 | 加载内置基础围棋概念演示图（气、打吃、打劫、真眼、征子等）并自动标注 |
| **M2.1** | `toggle_ownership_heatmap` | 视觉/分析 | 开关领地/死子热力图，并返回九宫格领地摘要与判死棋子列表供讲解 |
| **M2.2** | `import_sgf_content` | 数据 | 解析用户粘贴的 SGF 文本，并按对局/残局路由载入临时白板或训练台 |
| **M2.3** | `load_puzzle` | 训练 | 按主题/难度/题号加载死活或吃子题（内置题库或当前白板转题） |
| **M2.3** | `puzzle_action` | 训练 | 执行分级提示（hint）、重做（reset）、展示正解（show_solution）或下一题（next） |
| **M2.4** | `load_joseki` | 训练 | 按名称与指定角部（自动对称变换）加载定式，进入演示或互动跟练模式 |
| **M2.4** | `joseki_action` | 训练 | 切换定式分支、切换演示/跟练模式、或对当前定式节点执行偏招假设验算 |

---

## 5. 前后端协议与 UI 扩展概要

### 5.1 `SessionStateSnapshot` 增量扩展（向后兼容一期）
```ts
export type WorkspaceMode = 'match' | 'study' | 'puzzle' | 'joseki';

export interface SuspendedMatchBanner {
  gameId: string;
  boardSize: BoardSize;
  turn: number;
  hasUnsavedChanges: boolean;
}

export interface StudyState {
  subMode: 'setup' | 'explore';
  brush: 'B' | 'W' | 'erase';
  sgfMeta?: { title?: string; hasBranches: boolean; totalMoves: number; currentComment?: string };
}

export interface HeatmapData {
  enabled: boolean;
  ownership: number[];            // length = boardSize^2, Black perspective [-1, +1]
  deadStones: Array<{ coord: string; player: StoneColor; confidence: number }>;
}
```
在 `SessionStateSnapshot` 中增量附加：
* `workspaceMode: WorkspaceMode`
* `suspendedMatch: SuspendedMatchBanner | null`（非 `match` 模式时存在，前端据此渲染醒目返回条）
* `initialStones: Array<{ player: StoneColor; coord: string }>`
* `heatmap: HeatmapData | null`
* `studyState?: StudyState`
* `puzzleState?: PuzzleRuntimeSnapshot`（M2.3）
* `josekiState?: JosekiRuntimeSnapshot`（M2.4）

### 5.2 前端工作台布局演进（保持极简、不拥挤）
* **左栏顶部模式栏**：
  * 模式切换胶囊：`[ 实战对弈 ]` `[ 摆棋白板 ]` `[ 死活训练 ]` `[ 定式学习 ]`（随里程碑逐步亮起/开放）。
  * 当处于临时模式且后台存在挂起实战时，紧贴顶部显示柔和醒目的提示条：
    > `当前为临时白板（无需保存） · 后台已挂起 19×19 实战第 40 手` &nbsp; `[ ← 返回实战 ]`
* **左栏棋盘动作条（按模式动态切换）**：
  * **通用按钮**：`领地热力图`、`导入 SGF`、`导出 SGF`。
  * **实战专属**：`悔棋`、`Pass`、`复制到白板`、`保存`、`打开棋局`、`重新开局`。
  * **白板专属**：`摆黑` / `摆白` / `擦除` / `试下` / `清空` / `黑先·白先` / `从当前局面开战` / `做死活练习`（M2.3）。
  * **死活/定式专属**：`提示`、`重做`、`查看正解/切换分支`、`下一题/换定式`。

---

## 6. 分步推进路线图与验收标准

严格按以下 4 个阶段串行推进，**上一阶段单测全绿且人工验证闭环后，再进入下一阶段**。

### Step 1 — M2.1：棋盘底座升级 + 自由摆棋白板 + 方案 B 挂起 + `ownership` 热力图
* **交付范围**：
  1. `GameTree` 支持 `initialStones` / `initialPlayer` / `komi` 及 `validateInitialSetup` 校验，透传至 `KataGoEngine`；
  2. `WorkspaceManager` 实现方案 B（`matchContext` 挂起与无损返回 + 临时槽对话隔离 + 仅实战持久化）；
  3. 自由白板 UI（`setup` 单击摆黑/白/擦除/清空/切路数/选先手 + `explore` 自由交替试下 + 「复制到白板」+「从当前局面开战」）；
  4. `ownership` 领地/死子热力图（`FeatureExtractor.extractDeadStones` + 九宫格摘要 + SVG 半透明领地与死子叉号图层 + `MockKataGoEngine` 兜底）；
  5. 内置基础概念教学模板库（10 个入门概念）+ 4 个 M2.1 Agent 工具。
* **验收标准**：
  * 实战下到第 10 手（未保存）→ 点「摆棋白板」或让 Agent “演示什么是征子” → 左侧进入白板摆出征子且不弹保存框 → 点「返回实战」完整恢复第 10 手与原聊天记录；
  * 在白板手动摆出一个让子/残局 → 点「从当前局面开战」→ 若原实战未保存会弹确认框，确认后以该局面正常与 KataGo 对弈；
  * 打开 `fixtures/katago/03_dead_group_ownership.json` 对应盘面或任意对局开启热力图，正确渲染领地渐变与死子标记，且 Agent 能准确播报判死棋子坐标。

### Step 2 — M2.2：标准 `.sgf`（FF[4]）导入 / 导出与白板打谱
* **交付范围**：
  1. `packages/core/src/sgf/` 实现标准 SGF FF[4] 词法/语法解析器（支持多分支树、`AB`/`AW`/`PL`/`C`/`LB`/`CR`/`TR`/`SQ`/`MA`）与序列化器；
  2. 实战对局与白板支持一键导出 `.sgf` 下载；
  3. 支持文件上传、粘贴文本及对话框粘贴导入 `.sgf`，在白板提供完整打谱控制器（进度滑块、步进、SGF 节点评语显示、分支切换、从任意手数开战）。
* **验收标准**：
  * 单元测试覆盖单线对局 SGF、多分支变招 SGF、含 `AB`/`AW` 残局 SGF、`pass`（`[]`/`tt`）、坐标往返一致性与畸形 SGF 错误提示；
  * 实战导出的 `.sgf` 可被标准围棋软件（如 Sabaki / KaTrain / Lizzie）无报错打开，重新导入本系统后盘面与着法 100% 一致；
  * 导入一份真实野狐对局 SGF 可流畅拖动步进浏览、开热力图并向教练提问任意一手。

### Step 3 — M2.3：死活 / 吃子 / 手筋专项训练（`training: puzzle`）
* **交付范围**：
  1. 内置 24–30 道入门/初级精选 SGF 题库（`data/puzzles/`）及题库浏览器（按主题与难度筛选）；
  2. 支持外部 SGF 死活题导入开练、以及白板局面一键转局部死活题；
  3. 双引擎判题与应手（Tier 1 题库分支树精确匹配 + Tier 2 KataGo 双向 `allowMoves` + `ownership` 实时兜底）；
  4. 分级提示（先思路后坐标）、重做、查看正解、热力图联动及 `load_puzzle` / `puzzle_action` 工具。
* **验收标准**：
  * 走正解分支判过关、走常见错解分支立即展示惩罚；走出题库外偏招时不卡死，由 KataGo 在框内严厉反击；
  * 在实战中让 Agent “给我出一道入门吃子题”，自动挂起实战进入题台，做完点「返回实战」无损续盘且 `data/games/` 不产生垃圾存档。

### Step 4 — M2.4：定式学习演示与互动跟练（`training: joseki`）
* **交付范围**：
  1. 内置 12–15 个高频入门与经典定式 SGF 库（`data/joseki/`）+ 四角对称变换引擎（`symmetry.ts`）；
  2. 定式演示模式（分步讲解、分支切换卡片、标注、随时打断用 KataGo 验算假设着法）；
  3. 定式互动跟练模式（选执黑/执白跟走、偏招即时拦截 + KataGo 反证惩罚变化图）；
  4. 支持外部 SGF 定式谱导入，接入 `load_joseki` / `joseki_action` 工具。
* **验收标准**：
  * 在实战中对 Agent 说“帮我把星位点三三定式摆在左下角演示一下”，Agent 自动挂起实战、用确定性对称变换在左下角准确摆出定式并步进讲解，无任何坐标幻觉；
  * 切到跟练模式走偏一手，系统能准确拦截并给出 KataGo 验证后的惩罚变化图，练完一键返回挂起的实战对局。

---

## 7. 当前推进进度与待办清单

> 每次完成一个里程碑或关键能力后同步更新本节。

### 7.1 总体状态总览

| 阶段 | 主题 | 当前状态 | 对应提交 |
| :--- | :--- | :---: | :--- |
| **Step 1 — M2.1** | 通用棋盘底座 + 自由白板 + 方案 B 挂起 + `ownership` 热力图 + 10 个基础概念模板 | ✅ 已完成 | `256c005` |
| **M2.1.5（增强）** | 同盘面评估缓存 + PV 战术解码器（含棋形/方向/对杀/ASCII 切片）+ `includeMovesOwnership` 差值 + 变化图字幕 + 白板 Top 3 标点 | ✅ 已完成 | `1f69350`、`233419c` |
| **工程基建（扩展）** | Google Colab GPU KataGo 后端接入、预检、保活与 Web UI 切换器 | ✅ 已完成 | `5bbb41f` |
| **Step 2 — M2.2** | 标准 `.sgf`（FF[4]）解析/序列化、导出、导入与白板打谱控制器 | ✅ 已完成 | — |
| **Step 3 — M2.3** | 死活 / 吃子 / 手筋专项训练（内置 SGF 题库 + 外部导题 + 白板转题 + 双引擎判题） | 🔜 下一步 | — |
| **Step 4 — M2.4** | 定式学习演示与互动跟练（内置定式 SGF 库 + 四角对称变换 `symmetry.ts`） | ⏳ 待开发 | — |

### 7.2 下一步计划（Step 2 — M2.2）
1. 在 `packages/core/src/sgf/` 实现标准 SGF FF[4] 多分支树词法/语法解析器与序列化器（支持 `AB`/`AW`/`PL`/`C`/`LB`/`CR`/`TR`/`SQ`/`MA`、`pass` 与坐标往返校验）；
2. 在实战对局与白板工具栏接入「导出 SGF」下载；
3. 新增「导入 SGF」弹窗与 `import_sgf_content` Agent 工具（支持文件上传与文本粘贴），并在白板提供打谱控制器（进度滑块、步进、节点评语显示、分支切换、从任意手数开战）。

### 7.3 暂缓/待定优化项
* **LLM 对话上下文瘦身**：在 `chatMessages` 发送策略上进一步精简历史对话，仅传当前问题与盘面状态以节省 Token（待后续按需开启）。
* **重度多分支分析子 Agent（`TacticalAnalystSubagent`）**：暂不引入，待 M2.3/M2.4 或整局并发复盘有需要时再接入。

