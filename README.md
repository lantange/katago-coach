# KataGo-Coach

基于 **“围棋编辑器 + 目标驱动 Agent + 人工介入（Human-in-the-Loop）”** 架构的 AI 围棋对弈、研究与教学工作台 —— **确定性算法查事实，KataGo 沙盒算变化，LLM Agent 编排工具、按需协商与讲人话。**

核心设计理念（类比 VS Code 编辑器与 Coding Agent）：
- **左侧是确定性围棋编辑器**：负责实战对弈、临时摆棋白板、SGF 打谱、内置 4,961 条题库、领地热力图、悬停走法预测、棋盘选区（`BoardSelection`）以及直接斜杠命令（`/next`、`/trial`、`/importsgf`）。所有 UI 操作归左盘，不占 LLM 工具位。
- **右侧是目标驱动 AI 教练 Agent**：仅保留 **11 个正交核心原语** + 按需加载的 **Skill 方法论与白名单脚本**。Agent 对**实战主局严格只读**，所有假设推演、临时补子、套 Tsumego Frame、局部自对弈均在后台沙盒副本上完成；遇到边界漏风、目标不明确或需拍板时，先用左盘叠加层画出提议，再停下来通过通用协商卡片（`ask_human`）与你商量；超出能力边界时诚实说明瓶颈，绝不编造坐标或死活证明。
- **双模型 KataGo 分工**：
  - **前台陪练（Human SL）**：按所选人类段位（`20k`–`9d` / `职业`）拟人化落子，支持盘中热切换，也可切为**超人类（KataGo 主干）**全力对弈。
  - **后台研究（超人类主干 + 确定性引擎）**：教练分析、变化图（PV）、局部终局推演由超人类主干模型驱动；气数、棋块拓扑、漏风口检测、David Benson 无条件活棋与小范围局部精确死活证明则由零幻觉确定性代码/脚本完成。

---

## 一、安装与部署步骤

### 1. 准备基础环境
- **Node.js 22+**（推荐 22 或 24 LTS）
- **Git**
- **pnpm 12.29.0**（与 `package.json` 保持一致）：
  ```bash
  npm install -g pnpm@12.29.0
  ```

### 2. 获取代码并安装依赖
```bash
git clone https://github.com/lantange/katago-coach.git
cd katago-coach
pnpm install
pnpm build
```

### 3. 安装 KataGo 后端
> **仅想离线体验界面？** 可跳过第 3–4 步，在配置文件中保持 `"mode": "mock"`，系统将自动使用 `fixtures/katago` 离线回放与兜底引擎运行。

- **macOS（Apple Silicon，推荐）**：
  ```bash
  brew install katago
  ```
  自动安装原生 Metal GPU 加速版 KataGo，并随包附带主干权重（位于 `/opt/homebrew/share/katago/`）。
- **Windows / Linux**：
  前往 [KataGo Releases](https://github.com/lightvector/KataGo/releases) 下载对应硬件的预编译包并解压：
  - NVIDIA 显卡：选 `cuda` 或 `tensorrt` 版（需已安装对应驱动/CUDA）
  - AMD 显卡 / 核显：选 `opencl` 版
  - 纯 CPU 环境：选 `eigen`（或 `eigenavx2`）版
  - 记下 `katago`（Windows 为 `katago.exe`）的绝对路径，或将其目录加入系统 `PATH`。

### 4. 下载 KataGo 权重文件（双模型）
建议统一存放在 `~/.katago/models/`（或项目根目录的 `models/`，已被 `.gitignore` 忽略）：

1. **超人类主干模型（必需，用于教练分析、变化图、局部推演与超人类对弈）**
   - macOS 使用 `brew install katago` 后已自带 `/opt/homebrew/share/katago/kata1-b18c384nbt-*.bin.gz`，可直接使用；
   - Windows / Linux 可从 [KataGo Networks](https://katagotraining.org/networks/) 下载 `b18c384nbt` 权重（约 100 MB，兼顾速度与强度；纯 CPU 机器可选更轻量的 `b6c96` / `b10c128`）。
2. **人类拟人模型 Human SL（可选，用于 `20k`–`9d` / `职业` 拟人陪练）**
   - 前往 [KataGo v1.15.0 Release](https://github.com/lightvector/KataGo/releases/tag/v1.15.0) 下载 **`b18c384nbt-humanv0.bin.gz`**（约 100 MB）。
   - 若暂不下载人类模型，将 `humanModelPath` 留空即可，系统仍可正常使用「超人类」对弈与完整教练功能。

### 5. 编写配置文件 `config/coach.config.json`
复制模板文件（`config/coach.config.json` 已被 `.gitignore` 忽略，不会泄露 API Key）：
```bash
cp config/coach.config.example.json config/coach.config.json
```

编辑 `config/coach.config.json`：
```json
{
  "katago": {
    "mode": "real",
    "fixturesDir": "./fixtures/katago",
    "binaryPath": "katago",
    "mainModelPath": "/你的路径/kata1-b18c384nbt-xxxx.bin.gz",
    "humanModelPath": "/你的路径/b18c384nbt-humanv0.bin.gz",
    "configPath": "./config/analysis.cfg",
    "remoteUrl": ""
  },
  "llm": {
    "provider": "gemini",
    "model": "gemini-3.8-flash",
    "apiKey": "填入你的 Gemini API Key",
    "proxy": ""
  },
  "storage": {
    "gamesDir": "./data/games",
    "patternsDir": "./data/patterns"
  },
  "server": {
    "port": 3001,
    "host": "127.0.0.1"
  }
}
```

关键字段说明：
- `katago.mode`：`"real"` 启用本机真实 KataGo；`"colab"` 连接 Google Colab GPU 远程 KataGo；`"mock"` 使用离线测试数据。
- `katago.remoteUrl`：`mode` 为 `"colab"` 时指向 Cloudflare Tunnel 地址（可通过 `pnpm colab:setup` 或网页端一键部署自动写入）。
- `katago.binaryPath`：`katago` 已在 `PATH` 中填 `"katago"`，否则填可执行文件绝对路径（如 `C:/katago/katago.exe`）。
- `katago.configPath`：默认使用项目内置的 [config/analysis.cfg](./config/analysis.cfg)（已强制配置 `reportAnalysisWinratesAs = BLACK` 以保证黑棋视角一致）。低配或纯 CPU 机器可适当调小其中的 `numSearchThreadsPerAnalysisThread`。
- `llm.apiKey`：填入在 Google AI Studio 申请的 Gemini API Key（暂不配置 Key 时，对弈、白板、热力图、悬停预测和 `/` 快捷命令仍可全部正常使用）。
- `llm.proxy`：需要代理时填写本地代理地址（如 `"http://127.0.0.1:7897"`）；**不需要代理时留空 `""` 或删掉该字段即直连**。

### 6. 使用 Google Colab GPU 后端（可选，无本地显卡推荐）
若本机没有独立显卡，可通过 Google Colab 免费 T4 GPU + Cloudflare Tunnel 运行 KataGo 双模型：

1. **安装 Python 依赖**（已记录在 [requirements-colab.txt](./requirements-colab.txt)）：
   ```bash
   pip install -r requirements-colab.txt
   ```
   *(无桌面 Linux 服务器若提示无法访问 OS Keyring，可配置 `~/.config/python_keyring/keyringrc.cfg` 使用 `default-keyring=keyrings.alt.file.PlaintextKeyring`。授权 Token 保存在 `~/.local/share/python_keyring/`，不会进入 Git 仓库。)*
2. **完成 Google 账号授权**：
   ```bash
   colab sessions
   ```
3. **检查环境并一键部署**（两种方式任选）：
   - **命令行**：运行 `pnpm colab:check` 检查环境，运行 `pnpm colab:setup` 自动申请 T4 GPU、部署双模型与 Cloudflare Tunnel、验证连通性并写入 `config/coach.config.json`。
   - **网页端**：启动 `pnpm dev` 后点击顶部「**引擎**」按钮，在「Google Colab GPU 后端」页签中完成环境检查并点击「部署并启用 Colab 后端」（服务处于 `colab` 模式时会自动每 4 分钟发送心跳保活，并提供浏览器查看 Colab 实例链接）。
4. **用完释放 GPU 实例（避免空跑算力）**：
   - **网页端（推荐）**：打开顶部「**引擎**」弹窗 →「Google Colab GPU 后端」→ 点击红色「**释放 Colab 实例**」按钮（自动停止保活并释放远端 VM，同时安全回退到本地或模拟引擎）；
   - **命令行**：执行 `colab stop -s katago-gpu`。

### 7. 启动与退出服务
```bash
pnpm dev
```
- 浏览器访问前端地址：**`http://localhost:5173`**（后端 API/WebSocket 监听在 `http://127.0.0.1:3001`，由 Vite 自动代理，无需手动访问）。
- **按需拉起与自动回收**：在 `real` 模式下，首次落子或分析时会自动拉起单个 `katago analysis` 子进程（冷启动约 2–3 秒，之后热态复用于整场会话）；在终端按 **`Ctrl + C`** 退出 `pnpm dev` 时，前后端与本地 KataGo 进程会一并自动退出。

---

## 二、核心功能一览

### 1. 双工作区：正式实战对弈 & 临时摆棋白板
- **正式实战对弈（9×9 / 13×13 / 19×19）**：
  - 中国规则（默认贴目 `7.5`）、自动提子、自杀禁着拦截、简单打劫（Simple Ko）禁着点标记、双停着自动算目终局。
  - **12 档对手级别**：`超人类 (KataGo 主干)`、`20k`–`9d`、`职业 (2020)`，支持盘中热切换。
  - **本地存档与防丢失**：存档位于 `data/games/<gameId>.json`，完整保存棋谱、对手级别与对话历史；未保存改动时自动弹窗防误丢。
  - **实战对 Agent 纯只读**：Agent 绝不修改实战主棋谱，所有演示与摆棋均自动挂起原实战并切到临时白板，随时可点击「`← 返回实战`」无损恢复。
- **临时摆棋白板（无需保存）**：
  - 支持「**摆子编辑**」（自由摆黑/摆白/擦除、切 9/13/19 路、清空、0 气棋子检查与一键清理）与「**自由试下**」（退回一手/前进一手/停着/回到基准盘面、随时切换黑先/白先、从当前局面开战）。
  - **内置 4,961 条围棋教学资产库**：点击顶部「**棋谱/题库**」按分类（死活题、手筋、定式、职业名局、基础棋形）和关键词检索载入。
  - **标准 SGF FF[4] 导入/导出与多分支打谱**：支持粘贴或上传 `.sgf` 文件，带步进控制条与多分支切换。
  - **同盘面分析缓存**：内置 64 局面哈希缓存（按路数、盘面哈希、轮次、贴目、试炼区、段位档位索引），悔棋或退回一手再看时直接秒命中、不重复计算。

### 2. 编辑器增强能力（热力图、悬停预测、选区工具）
- **领地热力图**：实时展示每点黑白领地归属强弱与判死孤棋标记。
- **悬停走法预测**：开启顶部「**走法预测**」并设置搜索次数（10–1000 visits）后，鼠标悬停在空白交叉点即可预览该着法的后续变化与落子后胜率/目差。
- **棋盘选区工具（`BoardSelection`）**：
  - 常用模式：**选空点范围**（拉框或单击逐点增减，既用于局部死活/推演范围，也直接作为 `/trial` 局部试炼区域）与**选目标棋块**（点选要研究死活的棋块）。
  - 折叠「**高级前提 ▸**」：可选标**安全外墙**（明确哪些外围棋块视为绝对安全）与**临时补黑/补白**（虚线拟补子，不改真盘面）。
  - 选区会随你的下一条提问自动附带给 Agent。

### 3. 聊天框快捷斜杠命令（零 LLM 开销 + 实时联想）
在右侧聊天输入框敲入 **`/`** 即可弹出命令联想浮窗（支持 `↑`/`↓` 切换、`Tab` 补全、`Enter` 执行或填入、`Esc` 关闭），这些命令在进入 LLM 之前直接由确定性拦截层执行，不锁盘、不花 Token、无 API Key 也能用：

| 命令 | 作用 |
| :--- | :--- |
| `/next` | 让 KataGo 基于当前盘面直接落下一步最优手（实战与白板通用） |
| `/trial` | 在实战中基于当前「空点范围」选区开启局部试炼（黑白双向限区对杀）；若尚未选区会提示先用「选区工具」圈好范围 |
| `/trial exit` | 退出局部试炼，无损还原试炼前的实战盘面 |
| `/importsgf <SGF文本>` | 直接解析 SGF 内容并载入临时白板打谱 |
| `/help` | 列出所有可用斜杠命令说明 |

### 4. 目标驱动 AI 教练 Agent（11 个正交原语 + HITL + Skills）
- **思考期自动锁、答完自动解**：Agent 正在思考或跑工具时短暂锁定左盘（`AGENT_RUNNING`），防止盘面状态冲突；回复完成立即自动解锁，无需再手动说“交还控制权”。
- **非破坏性视觉联动**：
  - `board_overlay`：在左盘叠加圆圈/三角/方块/文字标注（绿=首选/正解、蓝=次选、红=恶手/风险、黄=提示）、高亮空点/棋块、以及半透明虚线拟补子，随时可一键清除。
  - `demonstrate_variation`：推送右侧可点击 `▶ 变化图` 卡片，点击在左盘只读步进查看（带逐手战术解码字幕），绝不污染主棋谱。
- **通用人工介入（HITL 协商闭环）**：
  - 当 Agent 发现边界漏风（如 KataGo 推演第 3 手试图从某点往外跑）、目标棋块不明确、精确求解前置条件不满足、或收尾方式有多种选择时，会先用 `board_overlay` 在左盘画出提议，再通过 `ask_human` 暂停并弹出协商卡片（支持快捷选项、在左盘微调选区后提交，或直接打字回复）。
  - **防串台保护**：挂起协商期间左盘保持开放；如果你放弃协商直接在左盘落子或改盘，旧挂起任务和临时叠加层会自动作废，绝不串台。
- **死活分层验证与诚实兜底**：
  1. 零成本 `inspect_board`（棋块图、气数、静态漏风口、David Benson 1976 无条件活棋——过 Benson 立刻确定性结案）；
  2. 沙盒 `katago_analyze`（支持假设走法、临时补子、限区与 Tsumego Frame 背景框，并自动输出 `boundaryLeak` 漏风诊断）；
  3. 沙盒 `local_rollout`（限区 AI vs AI 推演至终局，内置 Benson 过关、双停着、提劫无本身劫定格防误判、循环劫、ownership 收敛五重终止条件）；
  4. 白名单预置精确求解脚本 `local_exact_solve.mjs`（严格前置门控 + Benson 剪枝 + 双界劫争求解，在封闭小局部内给出 `PROVED_ALIVE` / `PROVED_DEAD` / `PROVED_KO` 完整证明树；超限或超时诚实返回 `PRECONDITION_NOT_MET` / `TIMEOUT`）。

### 5. 类 Gemini CLI 活动过程时间线与消息来源徽章
右侧对话区清晰区分三类消息，一眼分辨哪些是确定性命令、哪些是 Agent 自主编排：
- `⚡ 快捷命令`：`/` 斜杠命令的确定性执行结果；
- `ℹ️ 系统提示`：对局/模式状态通知；
- `🤖 AI 教练 Agent`：思考期间实时滚动展示当前思考轮次与工具调用进度，回复完成后保存可折叠的「**⚙️ Agent 活动过程**」时间线（包含每轮思考、每个工具的参数摘要、结果摘要与毫秒耗时）。

---

## 三、操作指南

### 1. 界面布局一览
- **左侧主区（棋盘工作台）**：
  - **顶栏**：工作区切换（`实战对弈` / `摆棋白板`）、对手级别下拉框（实战）、手数与轮次、提子数、黑方实时胜率/目差、未保存徽标，以及「引擎」「领地热力图」「走法预测」「棋谱/题库」「选区工具」「导入/导出 SGF」「保存 / 打开棋局 / 重新开局」等工具按钮。
  - **中间棋盘**：支持悬停虚影、防误触二次确认落子、最后落子标记、打劫禁着标记、领地热力图、选区/叠加层渲染；预览变化图或打谱时顶部出现步进控制条。
  - **底栏**：实战提供「悔棋」「停着 (Pass)」及试炼退出按钮；白板提供「摆子编辑 / 自由试下」切换、落子/擦除/步进控件与黑先/白先切换。
- **右侧栏（AI 教练 Agent）**：消息列表（含来源徽章、活动时间线、变化图卡片、HITL 协商卡片）、常用快捷提问按钮与支持 `/` 联想的输入框。

### 2. 基础落子与快捷键
- **防误触二次确认落子**：
  1. 鼠标移到合法空白交叉点 → 显示半透明虚影；
  2. **第 1 次点击** → 放置带蓝色虚线环的“待确认棋子”（点其他空位可改选）；
  3. **第 2 次点击同一位置**，或按键盘 **`Enter` / `Space`** → 正式落子；按 **`Esc`** 取消。
- **悔棋**：实战底栏「悔棋」固定回退 2 手（你的上一手 + AI 回应）；白板自由试下支持单步「退回一手 / 前进一手」。
- **盘中换对手级别**：直接点实战顶栏「对手」下拉框切换，对手下一手立即生效。

### 3. 典型使用场景
1. **看下一步建议 / 复盘与假设推演**：
   - 直接问“下一步建议下在哪里？”或“如果我下在 D4 会怎样？”→ Agent 在沙盒调用 `katago_analyze`，用 `board_overlay` 在左盘标点，并推送 `demonstrate_variation` 变化图卡片；
   - 想让 KataGo 直接替你走一步，直接在聊天框输入 **`/next`** 即可。
2. **局部死活确认与人机边界协商**：
   - 点击顶部「**选区工具**」，框选局部空点范围并点选目标棋块（也可直接提问让 Agent 帮你画初步提议）；
   - 提问：“帮我确认角上这块黑棋是不是活棋，给个看得懂的证据”；
   - Agent 会依次检查 Benson、拓扑漏风口与 KataGo 沙盒分析；若发现漏风或外围墙存疑，会在左盘画虚线拟补子并暂停弹窗问你意见；你确认后继续调用 `local_rollout` 或精确求解脚本给出证明与变化图。
3. **局部范围试炼（“不服就练”）**：
   - 点「**选区工具**」→ 用「空点范围」框选并微调你想练的局部点集 → 在聊天框输入 **`/trial`** 即可进入黑白双向限区试炼；练完输入 **`/trial exit`** 或点底栏按钮无损回实战。
4. **找题 / 演示围棋概念**：
   - 问“帮我找一道 10k 死活题”或“帮我演示什么是倒扑”→ Agent 先检索并只读审阅内置 4,961 条题库，确认匹配后再写入白板演示（自动挂起原实战，练完可一键返回）。
5. **不会某个按钮操作**：
   - 直接问“怎么换对手级别？”或“怎么释放 Colab 实例？”→ Agent 自动加载 `ui-guide` Skill 给出准确界面指引。

### 4. 终局结算
- **终局条件**：双方连续停着（Double Pass）；若上一手 AI 已 Pass，点击「停着 (Pass)」会弹出二次确认框。
- **终局结算**：系统自动调用 KataGo 主干模型按中国规则算目，展示终局横幅（如 `对局结束：黑胜 3.5 目`）；此时仍可向 Agent 提问复盘、保存棋谱或重新开局。

---

## 四、架构与扩展说明

### 1. Agent 的 11 个正交核心原语
- **确定性检查与沙盒计算（3 个）**：`inspect_board`、`katago_analyze`、`local_rollout`
- **非破坏性呈现与白板写入（3 个）**：`board_overlay`、`demonstrate_variation`、`edit_whiteboard`（`patch` / `load_pattern` / `setup`）
- **教学资产库只读检索（2 个）**：`search_go_patterns`、`read_go_pattern`
- **Skill 与人工介入内核（3 个）**：`load_skill`、`run_skill_script`（严格白名单、无开放 bash）、`ask_human`

### 2. `skills/` 技能与预置脚本目录
- [skills/always-on.md](./skills/always-on.md)：常驻核心铁律（零幻觉、Benson 语义红线、读写边界、诚实契约）
- [skills/life-and-death-proof/](./skills/life-and-death-proof/SKILL.md)：局部死活确认与证明（含预置脚本 `check_preconditions.mjs`、`tsumego_frame.mjs`、`local_exact_solve.mjs`）
- [skills/local-endgame-rollout/](./skills/local-endgame-rollout/SKILL.md)：局部定型与终局推演
- [skills/move-and-position-review/](./skills/move-and-position-review/SKILL.md)：着法建议、形势判断与假设推演
- [skills/pattern-teaching/](./skills/pattern-teaching/SKILL.md)：题库检索审阅与概念摆盘教学
- [skills/ui-guide/](./skills/ui-guide/SKILL.md)：工作台操作与快捷命令指引（含 [workspace_controls.md](./skills/ui-guide/references/workspace_controls.md)）

### 3. 项目架构与演进文档
- 架构决策纪要：[agent_architecture_refactor_discussion.md](./agent_architecture_refactor_discussion.md)
- 滚动执行看板：[v03_refactor_tracker.md](./v03_refactor_tracker.md)

---

## 五、开发与测试命令

```bash
# 同时启动前端（5173）与后端（3001）开发服务
pnpm dev

# 全量构建所有子包（shared / core / web / server）
pnpm build

# 全量 TypeScript 类型检查
pnpm typecheck

# 运行自动化单元测试与 WebSocket 集成测试（当前 23 个测试文件 / 108 项测试）
pnpm test
```
