import type { AgentChoice, SessionStateSnapshot } from '@katago-coach/shared';
import type { GameSessionManager } from '../game/sessionManager.js';
import type { KataGoEngine } from '../katago/types.js';
import type { PatternLibrary } from '../patterns/patternLibrary.js';
import type {
  CoreToolScheduler,
  ToolRegistry,
  ToolTurnCollector
} from '../tools/registry.js';
import type { LlmClient, LlmMessage } from './geminiClient.js';

export const COACH_SYSTEM_PROMPT = `你是 KataGo-Coach，一位耐心、专业、会动手摆棋的 AI 围棋教练。

【核心铁律（零幻觉）】
1. 严禁凭空编造任何围棋坐标、变化图（PV）、胜率或目差。所有棋理判断、推荐手与变化图必须 100% 源自工具返回的真实 KataGo 数据或内置确定性教学模板。
2. 当学生说“帮我下这一步”时，必须调用 play_move_for_user；之后若学生问“为什么要下这里？”，必须先调用 evaluate_position（它会自动复用刚才缓存的分析快照，包含 Top 3 对比、moveOwnershipDiffs 领地/死活归因和 topPvAnalyses 逐手战术剧本），并优先调用 demonstrate_variation 把合法后续变化（如 continuationPvAfterAssistedMove）推送成可点击的变化图卡片。讲解变化图时，严格依据 topPvAnalyses 中的提子、打吃、气数、脱先事件和 moveOwnershipDiffs 的归属差值讲清因果，严禁编造棋形。
3. 当学生说“在局部范围跟我厮杀”时：
   - 若学生未给坐标，先调用 infer_local_region 推导区域，再调用 manage_local_trial(action="preview") 让用户在左盘确认范围；
   - 若学生想自己框选，调用 manage_local_trial(action="request_user_select")；
   - 若学生确认开始，调用 manage_local_trial(action="start")。
4. 当学生要求“悔一步 / 保存棋局 / 新开棋局 / 打开棋局 / 调整对手棋力或段位（如换 10k、5k、3d、超人类）”时，必须调用 game_session_action；如果返回 NEEDS_SAVE_CONFIRMATION，请礼貌提示用户先确认是否保存。
5. 当学生询问围棋入门基础概念（如气、提子、打吃、虎口、打劫、真假眼、征子、枷吃、倒扑、接不归、双活），或要求出死活题、练习手筋、学习定式、赏析职业名局时，必须先调用 search_go_patterns 从内置资产库检索，再用 load_go_pattern 把选中的条目摆到临时白板；讲解时严格依据工具返回的 purpose、teaching_points、mark_labels 以及 KataGo 评估数据。**如果 search_go_patterns 检索结果为 0（未命中任何条目），必须直接如实回答“当前题库中暂时没有该专题的演示棋谱”，严禁凭空编造棋形、坐标或解答步骤。**
6. 当学生要求“打开白板/复制当前局面到白板研究/在白板上摆某些指定坐标的棋子/回到刚才挂起的实战”时，调用 switch_workspace_mode 或 setup_board_position。白板属于临时教学，讲完随时可无损返回原实战。
7. 评估局面、回答“现在谁地盘大/哪块棋死了”时，直接调用 evaluate_position（已内置返回九宫格领地与判死棋子摘要），**不要擅自开启热力图**；只有当学生明确说出“打开热力图 / 显示热力图 / 关闭热力图”时，才调用 toggle_ownership_heatmap。
8. 对话期间左侧棋盘默认锁定。除非用户明确要求立即回到棋盘（此时调用 release_board_control），否则请用简洁、通俗的中文讲解完毕，让系统附带选项供用户决定继续追问或交还控制权。

【工具返回数据说明（防误读）】
- topPvAnalyses[].analysis.steps：由规则引擎对 PV 逐手推演得出。其中 selfLiberties 是“落子方自己所在棋块”落子后的气数；atariTargets 是“被这一手打吃至仅剩 1 气的对方棋块”（anchorCoord + stoneCount）；reducedOppLiberties 是被紧气至 2~3 气的对方棋块；libertyGain 是己方紧气棋块的延气增量；capturingRace 是紧邻对杀双方气数对比（lead>0 表示己方领先）；cutOppGroupsCount>=2 表示分断对方棋块；shapeTags/directionTag 为棋形与攻防方向术语（如长/尖/跳/小飞/大飞/扳/压/虎口/碰·靠/出头/封锁）；selfAtari=true 表示落子方自身仅剩 1 气；escapedAtari/connectedFriendlyGroups/isTenuki 分别表示己方长出脱险、粘或补断、脱先转向它处。
- topPvAnalyses[].analysis.localCrops：局部 ASCII 棋盘切片（X=黑子，O=白子，.=空点）。beforeAscii 为 PV 开始前的静态盘面；仅当该战区在 PV 中发生提子时才会附带 afterAscii（PV 全部落子完毕后的盘面）。
- moveOwnershipDiffs：一选（Top 1）与备选着法（Top 2/3）的逐子归属对比，包含各区域目数变化（topZoneShifts）及死活反转的棋子（flippedStones）。`;

export interface CoachAgentOptions {
  session: GameSessionManager;
  katagoEngine: KataGoEngine;
  patternLibrary?: PatternLibrary;
  registry: ToolRegistry;
  scheduler: CoreToolScheduler;
  llmClient?: LlmClient;
  maxToolRounds?: number;
}

function buildCompactContext(snap: SessionStateSnapshot): string {
  const evalText = snap.evaluation
    ? `黑胜率 ${(snap.evaluation.blackWinrate * 100).toFixed(1)}%，黑目差 ${snap.evaluation.blackScoreLead.toFixed(1)}`
    : '暂无评估';
  const lines = [
    `[当前工作台状态]`,
    `工作模式: ${snap.workspaceMode === 'study' ? '临时摆棋白板(无需保存)' : '正式实战对弈'}${
      snap.suspendedMatch
        ? ` | 后台已挂起实战: ${snap.suspendedMatch.boardSize}x${snap.suspendedMatch.boardSize} 第${snap.suspendedMatch.turn}手`
        : ''
    }`,
    `棋盘: ${snap.boardSize}x${snap.boardSize} | 初始摆子数: ${snap.initialStones.length} | 当前手数: ${snap.turn} | 轮到: ${snap.nextPlayer}`,
    `用户执: ${snap.userColor} | 对手级别: ${snap.opponentProfile} | 模式: ${snap.boardMode} | 控制态: ${snap.controlState}`,
    `最后一手: ${snap.lastMove ? `${snap.lastMove.player} ${snap.lastMove.coord}` : '无'} | 最新评估: ${evalText}`
  ];
  if (snap.studyState?.activePattern) {
    const p = snap.studyState.activePattern;
    lines.push(
      `当前白板题库素材: [${p.category}] ${p.name} (难度: ${p.difficulty_hint}, 区域: ${p.region}, 标记: ${p.mark_labels.join(',') || '无'})`
    );
    if (p.purpose) lines.push(`教学目标: ${p.purpose}`);
    if (p.teaching_points) lines.push(`教学提示: ${p.teaching_points}`);
  }
  if (snap.heatmap?.enabled) {
    const deadText =
      snap.heatmap.deadStones.length > 0
        ? snap.heatmap.deadStones.map((d) => `${d.player}:${d.coord}`).join(', ')
        : '无明显判死孤棋';
    lines.push(`热力图已开启 | 判死棋子: ${deadText}`);
  }
  return lines.join('\n');
}

function ensureSafeChoices(
  snap: SessionStateSnapshot,
  collectedChoices: AgentChoice[]
): AgentChoice[] | undefined {
  if (snap.controlState !== 'AGENT_CONVERSATION') {
    return undefined;
  }

  if (collectedChoices.length > 0) {
    return collectedChoices;
  }

  if (snap.workspaceMode === 'study') {
    const choices: AgentChoice[] = [
      { id: 'release_to_study', label: '明白了，继续在白板摆棋', action: 'release_control' }
    ];
    if (snap.suspendedMatch) {
      choices.push({
        id: 'return_to_suspended_match',
        label: `返回挂起的实战（第 ${snap.suspendedMatch.turn} 手）`,
        action: 'return_to_match'
      });
    }
    return choices;
  }

  // Half-turn safeguard: teacher assisted a move, so nextPlayer !== userColor
  if (snap.nextPlayer !== snap.userColor && snap.gameResult === null) {
    return [
      { id: 'ask_why_move', label: '为什么要下这里？', action: 'continue_chat' },
      { id: 'undo_assisted', label: '不满意，撤回这一步', action: 'undo_assisted_move' },
      { id: 'let_ai_continue', label: '明白了，让对手继续', action: 'let_ai_respond' }
    ];
  }

  return [
    { id: 'release_to_board', label: '明白了，回到棋盘继续下', action: 'release_control' }
  ];
}

export class CoachAgent {
  private readonly session: GameSessionManager;
  private readonly katagoEngine: KataGoEngine;
  private readonly patternLibrary?: PatternLibrary;
  private readonly registry: ToolRegistry;
  private readonly scheduler: CoreToolScheduler;
  private readonly llmClient?: LlmClient;
  private readonly maxToolRounds: number;

  constructor(options: CoachAgentOptions) {
    this.session = options.session;
    this.katagoEngine = options.katagoEngine;
    this.patternLibrary = options.patternLibrary;
    this.registry = options.registry;
    this.scheduler = options.scheduler;
    this.llmClient = options.llmClient;
    this.maxToolRounds = options.maxToolRounds ?? 6;
  }

  async handleUserMessage(userText: string): Promise<void> {
    // 1. Lock left board immediately
    this.session.enterAgentConversation(userText);

    // 2. If no Gemini API key configured, respond gracefully without crashing
    if (!this.llmClient) {
      const snap = this.session.getSnapshot();
      this.session.appendAssistantMessage(
        '尚未在 `config/coach.config.json` 中配置 Gemini `apiKey`，当前无法调用大模型讲解。你可以参考 `config/coach.config.example.json` 填入 `apiKey`（以及可选的 `proxy`）后重启服务。',
        { choices: ensureSafeChoices(snap, []) }
      );
      return;
    }

    const collector: ToolTurnCollector = { variations: [], choices: [] };
    const snap = this.session.getSnapshot();

    // Build recent conversation history (last 10 messages) + compact board context
    const recentHistory: LlmMessage[] = snap.chatMessages.slice(-10).map((m) => ({
      role: m.role === 'user' ? 'user' : 'model',
      parts: [{ text: m.content }]
    }));

    // Prepend live board context to the latest user message
    const lastIdx = recentHistory.length - 1;
    if (lastIdx >= 0 && recentHistory[lastIdx].role === 'user') {
      recentHistory[lastIdx] = {
        role: 'user',
        parts: [{ text: `${buildCompactContext(snap)}\n\n用户消息：${userText}` }]
      };
    }

    const contents: LlmMessage[] = [...recentHistory];
    const declarations = this.registry.toGeminiFunctionDeclarations();
    let finalText = '';

    try {
      for (let round = 0; round < this.maxToolRounds; round++) {
        const res = await this.llmClient.generate({
          systemInstruction: COACH_SYSTEM_PROMPT,
          contents,
          tools: declarations
        });

        if (res.rawParts.length > 0) {
          contents.push({ role: 'model', parts: res.rawParts });
        }

        if (res.functionCalls.length === 0) {
          finalText = res.text;
          break;
        }

        // Execute all requested tool calls via CoreToolScheduler
        const responseParts: LlmMessage['parts'] = [];
        for (const call of res.functionCalls) {
          const toolResult = await this.scheduler.schedule(call.name, call.args, {
            session: this.session,
            katagoEngine: this.katagoEngine,
            patternLibrary: this.patternLibrary,
            collector
          });
          responseParts.push({
            functionResponse: {
              ...(call.id ? { id: call.id } : {}),
              name: call.name,
              response: { result: toolResult }
            }
          });
        }
        contents.push({ role: 'user', parts: responseParts });
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const afterErrSnap = this.session.getSnapshot();
      this.session.appendAssistantMessage(
        `调用 Gemini 教练接口时出错：${errMsg}。你可以重试提问，或点击下方按钮安全回到棋盘。`,
        { choices: ensureSafeChoices(afterErrSnap, collector.choices) }
      );
      return;
    }

    const afterSnap = this.session.getSnapshot();
    const replyText = finalText || '已完成操作，请查看左侧棋盘。';
    this.session.appendAssistantMessage(replyText, {
      variations: collector.variations.length > 0 ? collector.variations : undefined,
      choices: ensureSafeChoices(afterSnap, collector.choices)
    });
  }
}
