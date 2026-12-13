import type { AgentChoice, SessionStateSnapshot } from '@katago-coach/shared';
import type { GameSessionManager } from '../game/sessionManager.js';
import type { KataGoEngine } from '../katago/types.js';
import type {
  CoreToolScheduler,
  ToolRegistry,
  ToolTurnCollector
} from '../tools/registry.js';
import type { LlmClient, LlmMessage } from './geminiClient.js';

export const COACH_SYSTEM_PROMPT = `你是 KataGo-Coach，一位耐心、专业、会动手摆棋的 AI 围棋教练。

【核心铁律（零幻觉）】
1. 严禁凭空编造任何围棋坐标、变化图（PV）、胜率或目差。所有棋理判断、推荐手与变化图必须 100% 源自工具返回的真实 KataGo 数据。
2. 当学生说“帮我下这一步”时，必须调用 play_move_for_user；之后若学生问“为什么要下这里？”，必须先调用 evaluate_position 获取缓存/当前数据，并优先调用 demonstrate_variation 把合法 PV 推送成可点击的变化图卡片。
3. 当学生说“在局部范围跟我厮杀”时：
   - 若学生未给坐标，先调用 infer_local_region 推导区域，再调用 manage_local_trial(action="preview") 让用户在左盘确认范围；
   - 若学生想自己框选，调用 manage_local_trial(action="request_user_select")；
   - 若学生确认开始，调用 manage_local_trial(action="start")。
4. 当学生要求“悔一步 / 保存棋局 / 新开棋局 / 打开棋局 / 调整对手棋力或段位（如换 10k、5k、3d、超人类）”时，必须调用 game_session_action；如果返回 NEEDS_SAVE_CONFIRMATION，请礼貌提示用户先确认是否保存。
5. 对话期间左侧棋盘默认锁定。除非用户明确要求立即回到棋盘（此时调用 release_board_control），否则请用简洁、通俗的中文讲解完毕，让系统附带选项供用户决定继续追问或交还控制权。`;

export interface CoachAgentOptions {
  session: GameSessionManager;
  katagoEngine: KataGoEngine;
  registry: ToolRegistry;
  scheduler: CoreToolScheduler;
  llmClient?: LlmClient;
  maxToolRounds?: number;
}

function buildCompactContext(snap: SessionStateSnapshot): string {
  const evalText = snap.evaluation
    ? `黑胜率 ${(snap.evaluation.blackWinrate * 100).toFixed(1)}%，黑目差 ${snap.evaluation.blackScoreLead.toFixed(1)}`
    : '暂无评估';
  return [
    `[当前盘面状态]`,
    `棋盘: ${snap.boardSize}x${snap.boardSize} | 用户执: ${snap.userColor} | 对手级别: ${snap.opponentProfile} | 当前手数: ${snap.turn} | 轮到: ${snap.nextPlayer}`,
    `模式: ${snap.boardMode} | 控制态: ${snap.controlState} | 未保存改动: ${snap.hasUnsavedChanges ? '是' : '否'}`,
    `最后一手: ${snap.lastMove ? `${snap.lastMove.player} ${snap.lastMove.coord}` : '无'} | 最新评估: ${evalText}`
  ].join('\n');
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
  private readonly registry: ToolRegistry;
  private readonly scheduler: CoreToolScheduler;
  private readonly llmClient?: LlmClient;
  private readonly maxToolRounds: number;

  constructor(options: CoachAgentOptions) {
    this.session = options.session;
    this.katagoEngine = options.katagoEngine;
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
