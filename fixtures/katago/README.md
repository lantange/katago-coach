# KataGo 黄金测试数据集（Golden Fixtures）与离线开发边界说明

本目录保存了在已部署 **KataGo v1.18.2 + 双模型（超人类主干 + Human SL）** 的本机环境下录制的真实 `katago analysis` 请求与响应数据（总计约 **1.0 MB**）。

核心目标：让你在**未安装 KataGo 或无 GPU 的开发机**上，能够离线完成协议解析、特征提取、Agent 编排调试与前端工作台 UI 联调，并作为后续 CI 自动化单测的基准样本。

---

## 一、录制环境与全局约定

> 机器可读索引见 [`manifest.json`](./manifest.json)。

| 项目 | 值 |
| :--- | :--- |
| 引擎版本 | KataGo `v1.18.2` |
| 计算后端 | Native Metal (`MPSGraph GPU-only`, Apple M3 Max) |
| 超人类主干权重 | `kata1-b18c384nbt-s9996604416-d4316597426.bin.gz` |
| 人类模拟权重（Human SL） | `b18c384nbt-humanv0.bin.gz` |
| 围棋规则 | **仅中国规则（`chinese`）**，常规贴目 `7.5`（残局题 `0.0`） |
| 胜率/目差/领地视角 | `reportAnalysisWinratesAs = BLACK`（统一以**黑棋视角**输出） |
| 引擎基准性能参考 | 19×19 `b18c384nbt`：`numSearchThreads = 8` 约 **237.8 visits/s**；热态双模型 300 visits 约 **1.68s** |

---

## 二、数据集文件索引与核心验证点

| 文件 | 大小 | 场景说明 | 关键实测验证数据 |
| :--- | :---: | :--- | :--- |
| [`01_board_sizes.json`](./01_board_sizes.json) | 80.8 KB | $9\times9$ / $13\times13$ / $19\times19$ 三种尺寸基础双模型评估 | 验证 `ownership` 长度 `81/169/361`、`policy` 与 `humanPolicy` 长度 `82/170/362` |
| [`02_move_diagnosis.json`](./02_move_diagnosis.json) | 81.2 KB | 同一 $9\times9$ 扭十字激战局面的**落子前 + 三类落子后**成对诊断 | 黑棋 `rank_10k` 视角：<br>• `good_move` (`D3`)：`humanPrior=0.1167`, `scoreDelta=+0.02`<br>• `common_vulgar_move` (`D7`)：`humanPrior=0.2017 (>0.15)`, `scoreDelta=-2.96 (<-2.5)`<br>• `blunder` (`A1`)：`humanPrior=0.0000 (<=0.15)`, `scoreDelta=-22.78` |
| [`03_dead_group_ownership.json`](./03_dead_group_ownership.json) | 34.7 KB | $19\times19$ 中盘，左下角白棋外势内含 4 颗明确判死黑子 | 棋盘黑子 `B2/C2/C3/D2` 的 `ownership` 分别为 `-0.8787 / -0.8837 / -0.8671 / -0.8534`（全部 `< -0.8`），直接用于验证死子自动识别与热力图渲染 |
| [`04_local_trial_allow_moves.json`](./04_local_trial_allow_moves.json) | 152.3 KB | 承接 `03` 局面的**双向 `allowMoves`（`A1–G6`）局部试炼剧本** | • 根评估 + 黑白双向局部约束<br>• 框内过滤重归一化后的 Top 3 人类诱着反证：`E2 (29.3%)`、`B3 (15.6%)`、`A3 (13.8%)`<br>• 2 回合互动打服分支：`B E2 → W G6 → B B3 → W A3` |
| [`05_human_ranks_comparison.json`](./05_human_ranks_comparison.json) | 105.3 KB | 同一 $19\times19$ 局面下 4 个 `humanSLProfile` 梯度对比 | `rank_15k` (`D2 23.3%`) → `rank_5k` (`D2 45.6%`) → `rank_3d` (`K4 28.1%`) → `proyear_2020` (`C17 47.7%` 点三三)，直观体现段位风格差异 |
| [`06_full_game_analyze_turns.json`](./06_full_game_analyze_turns.json) | 545.9 KB | 一盘真实生成的 46 手 $9\times9$ 人类风格对局（黑 10k vs 白 5k）的 `analyzeTurns` 全盘批量复盘 | 单次请求返回 47 个 turn（`0..46`）的逐手评估与 `ownership`，含真实大幅波动转折点（如第 37 手 `-53.39` 目、第 38 手 `+51.55` 目），适合测胜率曲线与复盘教案生成 |
| [`07_edge_and_error_cases.json`](./07_edge_and_error_cases.json) | 34.7 KB | 特殊场景与 KataGo 真实报错结构 | • `initialStones` + `initialPlayer` 摆 $9\times9$ 死活残局<br>• `moves` 中含合法 `pass`<br>• 3 类真实报错：`Z99` 非法坐标、`Q16` 重复落子、`rank_99k` 非法段位配置 |

---

## 三、本机实测确认的 KataGo 协议关键细节（开发避坑指南）

以下均为本次录制过程中在真实引擎上验证确认的底层行为，离线写解析与业务逻辑时请严格遵循：

1. **视角符号约定（`reportAnalysisWinratesAs = BLACK`）**
   - `rootInfo.scoreLead`、`rootInfo.winrate`、`ownership[i]` 均固定为**黑棋视角**：正值利好黑棋，负值利好白棋。
   - 计算当前落子方的单手目差变化时，**白棋落子必须取反**：
     ```text
     scoreDeltaForMover = (mover === 'B' ? +1 : -1) * (after.scoreLead - before.scoreLead)
     ```
   - 死子判定同理：黑子所在点 `ownership < -0.8` 判死，白子所在点 `ownership > +0.8` 判死。

2. **一维数组坐标映射**
   - `ownership` 长度为 $N \times N$，`policy` / `humanPolicy` 长度为 $N \times N + 1$（最后一位索引 $N^2$ 为 `pass`）。
   - 行序为**从棋盘顶部往下**（`row = N` 到 `1`），列序为**从左到右**（`A..T`，**跳过字母 `I`**）：
     ```text
     idx = (boardSize - row) * boardSize + colIndex   // colIndex in "ABCDEFGHJKLMNOPQRST"
     ```

3. **`allowMoves` 的双向约束与实测行为**
   - `allowMoves` 生效在 MCTS 搜索层，对主干模型和 Human SL 模型均有效。
   - **必须同时约束 `"B"` 和 `"W"` 双方**：如果只约束一方，未受限的一方会在 `pv` 或对练中直接脱先抢大场。
   - 当某块孤棋已经彻底死透时，即便双向限制在框内，AI 在框内仍可能先走框边缘的加固手（如 `04` 中的 `W G6`），只有当学生继续进攻做眼时才精准点杀——这是正常现象，不必误判为异常。

4. **`allowMoves` 不会裁剪 `humanPolicy` 与 `humanPrior`**
   - 实测确认：`humanPolicy` 是神经网络的原始全盘概率输出，即使传了 `allowMoves`，框外大场依然占很高概率。
   - 因此，凡是“提取框内前 3~4 个诱着”或“在局部按人类概率采样落子”的逻辑，**必须在业务代码中先用 `allowMoves` 坐标集过滤 `humanPolicy`（排除已有棋子点），再对剩余概率重新归一化**。

5. **真实错误响应结构**
   - 非法请求不会令 KataGo 进程退出，而是正常返回一行 JSON，结构为：
     ```json
     { "id": "...", "field": "moves | overrideSettings | ...", "error": "..." }
     ```
   - 通信层解析响应时，必须先判断是否存在 `"error"` 字段再走正常结果分支。

---

## 四、离线开发使用建议

在没有安装 KataGo 的开发机上，建议围绕本目录构建两层测试能力：

1. **单元测试（Direct Fixtures）**：直接读取 `01`–`07` 的 JSON，对 Zod Schema 校验、`FeatureExtractor`、`BoardGeometry`、`analyzeTurns` 转折点提取、错误处理逻辑编写确定性单测。
2. **交互式开发 Mock（Replay + Fallback 引擎）**：
   - 将 `KataGoEngine` 抽象为统一接口，开发机注入 `MockKataGoEngine`；
   - **一级命中（Exact Replay）**：按 `(boardSize, initialStones, moves, allowMoves, humanSLProfile)` 匹配本目录录制好的真实响应，可用于固定剧本演示（含完整 `02` 俗手诊断、`03+04` 死活与局部试炼、`06` 整局复盘）；
   - **二级兜底（Fallback Generator）**：当开发者在前端棋盘自由点击未录制过的点位时，自动返回合法随机落子 + 符合 Schema 的伪 `scoreLead`/`ownership`，保证前端交互和 Agent 流程不中断。

---

## 五、天然覆盖不到的边界与局限性（重要）

静态录制的测试数据虽然能覆盖 **80%–90%** 的日常功能开发与单测，但以下 **6 类边界天然无法由离线数据覆盖**，必须在规划和验收阶段心中有数：

### 1. 开放式自由落子与任意分支推演（状态空间爆炸）
- **边界**：围棋合法局面呈指数级增长，静态夹具只能覆盖预录好的有限节点和浅分支树。在未装 KataGo 的机器上，无法验证“学生随便点棋盘任意位置 -> AI 给出真实高水平应对”或“盘中随机问任意假设变化（`simulate_hypothetical_line`）”的真实棋理正确性。
- **缓解与验收**：
  - 开发期用 Replay + Fallback 引擎跑通交互闭环；
  - 若开发机虽无 GPU 但能运行普通 CPU，可临时安装轻量 CPU 版 KataGo + 超小权重（如 `b6c96`，约 3 MB）做自由落子冒烟测试；
  - 最终棋理质量需回到装有双模型的机器（或局域网远端调用本机）验收。

### 2. 长回合动态“不服就练”局部博弈
- **边界**：`04_local_trial_allow_moves.json` 仅录了 3 个诱着反证和 1 条 2 回合互动分支。如果学生在真实局部试炼中走出意料之外的次序，甚至真的奇迹做活（导致 `ownership` 从 `< -0.8` 翻正），需要真引擎实时重算才能验证“做活判定结束试炼”的动态闭环。
- **缓解与验收**：单测阶段可通过构造 `ownership` 翻正的模拟状态测试结束条件；真实打服手感需真机验收。

### 3. 子进程生命周期、I/O 粘包与异常恢复
- **边界**：静态 JSON 无法模拟 `child_process.spawn` 的真实操作系统行为，包括：
  - 双模型冷启动约 3–5 秒的就绪等待期（startup readiness）；
  - `stdout` 单条超长 JSON（如 `19×19` 含 `ownership` + `policy` + `humanPolicy`）跨多个 chunk 分片传输时的按行拼接；
  - 引擎进程被系统 OOM / SIGKILL / 路径配置错误导致异常退出时的超时回收、队列清理与自动重启。
- **缓解与验收**：在离线机上可写一个轻量 Fake CLI 子进程脚本（通过 `stdin/stdout` 逐行回放本目录 JSON，并可注入延迟、分片输出和模拟崩溃）来专项测试进程管理层；最终再在真机对接真 `katago` 验证。

### 4. 并发调度、乱序回包与队列背压
- **边界**：`katago analysis` 启用多线程（`numAnalysisThreads > 1`）或 `analyzeTurns` 批量分析时，**回包顺序不保证与发送顺序一致**，多个查询会共享 GPU 批处理资源并产生真实排队延迟。静态数据无法暴露竞态条件、高并发取消（`terminate` / `terminate_all`）和前端快速连续落子时的请求去重/取消问题。
- **缓解与验收**：单元测试中通过人工打乱回包顺序、并发 Promise 竞态测试验证 `pendingQueries` 映射逻辑；真实并发延迟与取消能力需在真机压测。

### 5. 跨硬件性能、显存与后端差异
- **边界**：本数据集是在 Apple M3 Max + Metal 环境下录制的。离线数据无法反映：
  - 不同机器（如普通 M1/M2、NVIDIA CUDA/TensorRT、纯 CPU Eigen）上的真实 `visits/s`；
  - `numAnalysisThreads` 与 `numSearchThreadsPerAnalysisThread` 的最优配比；
  - 长时间运行后的内存/显存占用曲线与 `nnCache` 缓存命中表现。
- **缓解与验收**：在目标运行设备上单独执行 `katago benchmark` 并据此调整 `config/analysis.cfg`。

### 6. 极端围棋规则边界与引擎版本演进
- **边界**：本数据集聚焦中国规则常规对弈，未穷举所有极端围棋规则边界（如**劫争打劫禁着点 / 提劫立回**、**三劫循环 / 全局同形再现 Superko**、**自杀着法**、**终局双方连续 pass 后的死活清算**），且固定绑定 KataGo `v1.18.2` 的 JSON 字段。
- **缓解与验收**：确定性游戏树（`GameTree`）层的打劫/禁入点校验应编写独立的纯逻辑规则单测，不完全依赖 KataGo 报错兜底；若未来升级 KataGo 主版本，应在本机重新运行录制脚本刷新夹具并比对 Schema 变更。
