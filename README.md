# KataGo-Coach

AI 围棋教练 Agent —— **KataGo 算事实，确定性代码提特征，LLM Agent 控节奏与讲人话。**

采用**双模型分工架构**：
- **前台陪练（Human SL）**：按所选人类段位（`20k`–`9d` / `职业`）拟人化落子，支持对弈过程中随时动态调整级别；也支持切换为**超人类（KataGo 主干）**全力对弈。
- **后台教棋（超人类主干 + Gemini Agent）**：教练点评、推荐招法、假设变化推演与变化图卡片（PV）始终由超人类主干模型给出真实数据，由官方 `@google/genai` SDK 驱动的 Gemini Agent 转化为通俗讲解并联动左侧棋盘标注。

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

1. **超人类主干模型（必需，用于教练分析、变化图与超人类对弈）**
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
    "gamesDir": "./data/games"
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
- `llm.apiKey`：填入在 Google AI Studio 申请的 Gemini API Key（默认模型 `gemini-3.8-flash`）。
- `llm.proxy`：需要代理时填写本地代理地址（如 `"http://127.0.0.1:7897"`）；**不需要代理时留空 `""` 或删掉该字段即直连**。

### 6. 使用 Google Colab GPU 后端（可选，无本地显卡推荐）
若本机没有独立显卡，可通过 Google Colab 免费 T4 GPU + Cloudflare Tunnel 运行 KataGo 双模型（主干 `b18c384nbt` + 人类拟人模型 `b18c384nbt-humanv0`）：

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
   - **网页端**：启动 `pnpm dev` 后点击顶部「**引擎**」按钮，在「Google Colab GPU 后端」选项卡中完成环境检查并点击「部署并启用 Colab 后端」（服务处于 `colab` 模式时会自动每 4 分钟发送心跳保活，并提供浏览器查看 Colab 实例链接）。
4. **用完释放资源**：
   ```bash
   colab stop -s katago-gpu
   ```

### 7. 启动与退出服务
```bash
pnpm dev
```
- 浏览器访问前端地址：**`http://localhost:5173`**（后端 API/WebSocket 监听在 `http://127.0.0.1:3001`，由 Vite 自动代理，无需手动访问）。
- **按需拉起与自动回收**：在 `real` 模式下，首次落子或向教练提问时会自动拉起单个 `katago analysis` 子进程（双模型冷启动约 2–3 秒，之后热态复用于整场会话）；在终端按 **`Ctrl + C`** 退出 `pnpm dev` 时，前后端与 KataGo 进程会一并自动退出，不会常驻占显存。

---

## 二、功能说明

### 1. 双模型分级对弈（9×9 / 13×13 / 19×19）
- 支持中国规则（默认贴目 `7.5`）、自动提子、自杀禁着拦截与简单打劫（Simple Ko）禁着点标记。
- 支持 **12 档对手级别**：`超人类 (KataGo 主干)`、`20k`、`15k`、`10k`、`5k`、`1k`、`1d`、`3d`、`5d`、`7d`、`9d`、`职业 (2020)`。
- **盘中热切换**：同一个 KataGo 进程常驻双模型，对局中途切换段位无需重启引擎、无需重新开局，从对手下一手起立即生效。

### 2. AI 教练教学与零幻觉工具链
- 教练通过工具调用获取真实 KataGo 数据（胜率、目差、Top 3 推荐手、PV 变化图与气数信息），严禁凭空编造坐标。
- 回复支持完整 **Markdown 排版**（标题、加粗、列表、表格、分隔线）。
- **棋盘圆圈标注含义**：教练讲解时会在左侧棋盘打点标注：
  - **绿圈**：首选 / 正解推荐点
  - **蓝圈**：次选 / 备选参考点
  - **红圈**：失误手 / 恶手 / 风险点
  - **黄圈**：一般提示或局部要点
- **可点击变化图卡片**：教练推送的变化图会在右侧显示为 `▶ 变化图标题` 卡片，点击后在左侧棋盘**只读步进演示**（带手数编号），绝不污染实战主线。

### 3. 局部试炼场（“不服就练”沙盒）
- 在对局任意时刻可圈定局部矩形区域进入试炼模式：框外暗化锁定，后台向 KataGo 注入**黑白双向 `allowMoves`**，迫使 AI 在局部范围内陪练对杀。
- 试炼运行在独立沙盒分支上，随时点击「退出试炼，回到实战」可无损还原进入试炼前的实战盘面。

### 4. 单控制权状态机（防误触锁定）
- 左侧棋盘与右侧教练对话严格互斥：一旦向教练提问，左侧棋盘自动锁定（顶部显示锁定原因），防止边聊边误落子。
- 教练回复下方会提供快捷操作按钮（如「明白了，回到棋盘继续下」「为什么要下这里？」「不满意，撤回这一步」「明白了，让对手继续」），也可无视选项继续追问，直到明确交还控制权后才解锁左盘。

### 5. 本地存档与自然语言控盘
- 支持保存/列出/打开本地对局（存储在 `data/games/<gameId>.json`，完整保存棋盘历史、对手级别与右侧对话记录）。
- 自动追踪未保存改动（顶部显示「未保存」徽标），点击「重新开局」或「打开棋局」前会弹窗确认是否先保存，防止误丢棋谱。
- 所有对局操作同时支持界面按钮和自然语言指令触发。

---

## 三、操作指南

### 1. 界面布局一览
- **左侧主区（棋盘工作台）**：
  - **顶栏**：显示棋盘路数、当前模式（实战对弈 / 局部试炼）、**对手级别下拉框**、当前手数与轮次、提子数、实时黑方胜率/目差评估、「未保存」提示，以及「保存」「打开棋局」「重新开局」按钮。
  - **中间棋盘**：支持悬停虚影预览、最后落子标记、打劫禁着标记、教练圆圈标注与局部试炼高亮框；预览变化图时顶部出现步进控制条（`上一步` / `下一步` / `退出变化图`）。
  - **底栏**：提供「悔棋」「停着 (Pass)」「局部试炼 / 退出试炼，回到实战」按钮。
- **右侧栏（AI 围棋教练）**：对话记录、变化图卡片、快捷追问选项、顶部工具执行状态提示、3 个常用快捷指令按钮与自由输入框。

### 2. 基础对弈与快捷键
- **防误触二次确认落子**：
  1. 鼠标移到合法空白交叉点 → 显示半透明虚影；
  2. **第 1 次点击** → 放置带蓝色虚线环的“待确认棋子”（点其他空位可改选）；
  3. **第 2 次点击同一位置**，或按键盘 **`Enter` / `Space`** → 正式落子；按 **`Esc`** 取消待确认棋子。
- **悔棋**：点击底栏「悔棋」固定回退 2 手（撤回你的上一手和 AI 的回应，需处于你的回合且至少下满一个完整回合）。
- **切换对手级别**：
  - **开局时**：点击顶栏「重新开局」，在弹窗中选择棋盘大小、先手方及「对手级别」；
  - **下棋过程中**：直接点击顶栏的「对手」下拉框切换即可，下一手立即生效。

### 3. 典型教学场景操作
1. **“帮我下这一步” + 追问因果**：
   - 点击右侧快捷按钮「请你帮我下这一步」（或输入类似提问）→ 教练调用超人类主干模型替你落子并用绿圈标出（此时暂不让对手落子，方便看清）。
   - 随后可点击回复下方的快捷选项：
     - 「为什么要下这里？」→ 教练结合胜率、目差和变化图卡片讲解原因；
     - 「不满意，撤回这一步」→ 撤回代走并解锁棋盘由你重下；
     - 「明白了，让对手继续」→ 触发对手应对后解锁左盘。
2. **点评当前局面与假设推演**：
   - 点击「点评一下当前局面」查看形势判断、Top 3 选点对比、棋盘圆圈标注及参考变化图；
   - 可继续自由追问，例如：“如果我下在 D4 会怎样？”（教练会调用 `simulate_line` 实算假设分支）。
3. **局部范围厮杀**：
   - **方式 A（对话触发）**：点击「请在局部范围内与我厮杀」或说“在右上角跟我杀”，教练会先在左盘预览虚线框，可点「范围合适，开始局部厮杀」或「让我在棋盘上重新框选」（鼠标在左盘拖拽拉框确认）。
   - **方式 B（按钮触发）**：直接点击底栏「局部试炼」快速围绕最近落子点进入试炼。
   - 练完随时点击底栏「退出试炼，回到实战」无损回主线。
4. **常用自然语言指令示例**：
   - “把对手调弱到 10k” / “换成超人类跟我下”
   - “帮我悔一步” / “保存这盘棋”
   - “新开一盘 13 路棋，你先手” / “打开上次保存的棋局”
   - “明白了，交还控制权”

### 4. 终局结算与复盘
- **终局条件**：双方连续停着（Double Pass）。若上一手 AI 已 Pass，你点击「停着 (Pass)」时会弹出二次确认框。
- **终局反应**：系统自动调用 KataGo 主干模型按中国规则算目，在棋盘上方展示绿色终局结果横幅（如 `对局结束：黑胜 3.5 目`）并锁定棋盘；此时仍可在右侧向教练提问复盘、点击「保存」存档或「重新开局」。

---

## 四、开发与测试命令

```bash
# 同时启动前端（5173）与后端（3001）开发服务
pnpm dev

# 全量构建所有子包（shared / core / web / server）
pnpm build

# 全量 TypeScript 类型检查
pnpm typecheck

# 运行自动化单元测试与 WebSocket 集成测试
pnpm test
```
