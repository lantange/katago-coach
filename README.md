# KataGo-Coach

AI 围棋教练 Agent（MVP v0.1）—— **KataGo 算事实，确定性代码提特征，LLM Agent 控节奏与讲人话。**

## 快速开始

1. **安装依赖**（需要 Node 22+ 与 pnpm）：
   ```bash
   pnpm install
   ```

2. **配置 Gemini API Key 与可选代理**：
   复制模板文件为 `config/coach.config.json`（已被 `.gitignore` 忽略，不会提交密钥）：
   ```bash
   cp config/coach.config.example.json config/coach.config.json
   ```
   在 `config/coach.config.json` 中填写 `llm.apiKey`（默认模型 `gemini-3.8-flash`）。
   - 需要代理时填写 `"proxy": "http://127.0.0.1:7890"`；
   - **不需要代理时留空 `""` 或删掉该字段，即直连**。

3. **启动开发服务**（离线默认使用 `MockKataGoEngine` + `fixtures/katago`，无需本机安装 KataGo）：
   ```bash
   pnpm dev
   ```
   浏览器访问 `http://127.0.0.1:5173`。

4. **运行构建、类型检查与自动化测试**：
   ```bash
   pnpm build && pnpm typecheck && pnpm test
   ```
