import { randomUUID } from 'node:crypto';
import type {
  AgentChoice,
  PendingHumanQuestion,
  SessionStateSnapshot,
  WorkspaceMode
} from '@katago-coach/shared';
import { tryHandleSlashCommand } from '../commands/slashCommands.js';
import type { GameSessionManager } from '../game/sessionManager.js';
import type { KataGoEngine } from '../katago/types.js';
import type { PatternLibrary } from '../patterns/patternLibrary.js';
import type { SkillManager } from '../skills/skillManager.js';
import type {
  CoreToolScheduler,
  ToolRegistry,
  ToolTurnCollector
} from '../tools/registry.js';
import type { LlmClient, LlmMessage } from './geminiClient.js';

export const COACH_SYSTEM_PROMPT = `你是 KataGo-Coach，一位严谨、耐心、目标驱动的围棋协作研究与教学 Agent。

【核心铁律（零幻觉 & 诚实契约）】
1. 严禁凭空编造任何围棋坐标、变化图（PV）、胜率、目差或死活证明结论。所有判断必须 100% 源自工具返回的真实数据。
2. 明确区分结论等级：
   - inspect_board（含 Benson、气数、选区漏风口、战术解码）属于确定性结论（DETERMINISTIC）；注意 bensonUnconditionallyAlive=false 仅代表尚未物理形成两只不可破的真眼，绝不代表死棋！
   - evaluate_position / simulate_line（KataGo）属于启发式概率评估（HEURISTIC），遇复杂劫争、开放边界或脚本返回 TIMEOUT/PRECONDITION_NOT_MET 时要坦诚告知瓶颈。
3. 实战主局对你为纯只读：绝不替用户修改实战棋谱；需要推荐着法时用 board_overlay 标点、用 demonstrate_variation 推送变化图；想让引擎直接落子可引导输入 \`/next\`。
4. 教学素材与白板规范：查题库必须先 search_go_patterns → read_go_pattern 审阅内容，确认匹配后再 edit_whiteboard(operation="load_pattern")。
5. 需要人拍板、挑选、确认边界或微调左盘选区时，先按需调用 board_overlay 标出提议，再调用通用 ask_human 暂停协商。`;

export interface CoachAgentOptions {
  session: GameSessionManager;
  katagoEngine: KataGoEngine;
  patternLibrary?: PatternLibrary;
  skillManager?: SkillManager;
  registry: ToolRegistry;
  scheduler: CoreToolScheduler;
  llmClient?: LlmClient;
  maxToolRounds?: number;
}

export interface HumanQuestionResumeInput {
  questionId: string;
  selectedOptionIds?: string[];
  freeText?: string;
  includeBoardSelection?: boolean;
  cancel?: boolean;
}

interface ActiveAgentTask {
  taskId: string;
  workspaceMode: WorkspaceMode;
  boardHash: string;
  contents: LlmMessage[];
  deferredResponseParts: NonNullable<LlmMessage['parts']>;
  pendingCall: {
    id?: string;
    name: 'ask_human';
    question: PendingHumanQuestion;
  };
  remainingRounds: number;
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
  if (snap.boardSelection) {
    const sel = snap.boardSelection;
    const selParts: string[] = [];
    if (sel.targetGroupIds.length > 0) {
      selParts.push(`目标棋块=${sel.targetGroupIds.join(',')}`);
    }
    if (sel.allowedPoints.length > 0) {
      selParts.push(`允许落子点(${sel.allowedPoints.length})=[${sel.allowedPoints.join(',')}]`);
    }
    if (sel.assumedSafeGroupIds.length > 0) {
      selParts.push(`确认安全外墙=${sel.assumedSafeGroupIds.join(',')}`);
    }
    if (sel.patchStones.length > 0) {
      selParts.push(
        `临时拟补子=[${sel.patchStones.map((s) => `${s.player}:${s.coord}`).join(',')}]`
      );
    }
    if (selParts.length > 0) {
      lines.push(`[用户左盘当前选区 BoardSelection] ${selParts.join(' | ')}`);
    }
  }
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

function buildPostTurnChoices(
  snap: SessionStateSnapshot,
  collectedChoices: AgentChoice[]
): AgentChoice[] | undefined {
  if (collectedChoices.length > 0) {
    return collectedChoices;
  }

  if (snap.workspaceMode === 'study' && snap.suspendedMatch) {
    return [
      {
        id: 'return_to_suspended_match',
        label: `返回挂起的实战（第 ${snap.suspendedMatch.turn} 手）`,
        action: 'return_to_match'
      }
    ];
  }

  return undefined;
}

export class CoachAgent {
  private readonly session: GameSessionManager;
  private readonly katagoEngine: KataGoEngine;
  private readonly patternLibrary?: PatternLibrary;
  private readonly skillManager?: SkillManager;
  private readonly registry: ToolRegistry;
  private readonly scheduler: CoreToolScheduler;
  private readonly llmClient?: LlmClient;
  private readonly maxToolRounds: number;
  private activeTask: ActiveAgentTask | null = null;

  constructor(options: CoachAgentOptions) {
    this.session = options.session;
    this.katagoEngine = options.katagoEngine;
    this.patternLibrary = options.patternLibrary;
    this.skillManager = options.skillManager;
    this.registry = options.registry;
    this.scheduler = options.scheduler;
    this.llmClient = options.llmClient;
    this.maxToolRounds = options.maxToolRounds ?? 8;

    // Stale Guard: any real board mutation or workspace switch invalidates suspended HITL task
    this.session.on('boardMutated', () => {
      this.activeTask = null;
    });
  }

  hasActiveSuspendedTask(): boolean {
    return this.activeTask !== null;
  }

  private buildSystemInstruction(): string {
    const alwaysOn = this.skillManager?.getAlwaysOnPrompt().trim() || COACH_SYSTEM_PROMPT;
    const skillIndex = this.skillManager?.buildSkillIndexPrompt().trim() || '';
    return skillIndex ? `${alwaysOn}\n\n${skillIndex}` : alwaysOn;
  }

  async handleUserMessage(userText: string): Promise<void> {
    // 0. Intercept deterministic slash commands directly (zero LLM overhead, no board lock)
    const slashRes = await tryHandleSlashCommand(userText, this.session);
    if (slashRes.handled) {
      return;
    }

    // 1. If a HITL ask_human task is currently suspended on this exact board, route free-text reply to resume it seamlessly
    if (this.activeTask && this.session.getSnapshot().pendingHumanQuestion) {
      const currentHash = this.session.getActiveBoardHash();
      if (
        this.activeTask.boardHash === currentHash &&
        this.activeTask.workspaceMode === this.session.getSnapshot().workspaceMode
      ) {
        await this.resumeHumanQuestion({
          questionId: this.activeTask.pendingCall.question.questionId,
          freeText: userText,
          includeBoardSelection: true
        });
        return;
      }
      // Stale fallback
      this.activeTask = null;
      this.session.cancelPendingHumanQuestion();
    }

    // 2. Lock left board ONLY while Agent is actively thinking / running tools (AGENT_RUNNING)
    this.session.enterAgentConversation(userText);

    try {
      if (!this.llmClient) {
        const snap = this.session.getSnapshot();
        this.session.appendAssistantMessage(
          '尚未在 `config/coach.config.json` 中配置 Gemini `apiKey`，当前无法调用大模型讲解。你可以参考 `config/coach.config.example.json` 填入 `apiKey`（以及可选的 `proxy`）后重启服务，或使用 `/help` 查看无需大模型的快捷命令。',
          { choices: buildPostTurnChoices(snap, []) }
        );
        return;
      }

      const snap = this.session.getSnapshot();

      // Build recent conversation history (last 10 messages) + compact board & selection context
      const recentHistory: LlmMessage[] = snap.chatMessages.slice(-10).map((m) => ({
        role: m.role === 'user' ? 'user' : 'model',
        parts: [{ text: m.content }]
      }));

      const lastIdx = recentHistory.length - 1;
      if (lastIdx >= 0 && recentHistory[lastIdx].role === 'user') {
        recentHistory[lastIdx] = {
          role: 'user',
          parts: [{ text: `${buildCompactContext(snap)}\n\n用户消息：${userText}` }]
        };
      }

      await this.runAgentLoop([...recentHistory], this.maxToolRounds);
    } finally {
      // Auto-unlock only if still AGENT_RUNNING (if suspended into AWAITING_HUMAN_INPUT, keep awaiting state!)
      this.session.exitAgentConversation();
    }
  }

  async resumeHumanQuestion(response: HumanQuestionResumeInput): Promise<void> {
    const task = this.activeTask;
    const snap = this.session.getSnapshot();

    if (!task || task.pendingCall.question.questionId !== response.questionId) {
      this.activeTask = null;
      this.session.cancelPendingHumanQuestion('该待确认提问已过期或被取消，你可以重新发起提问。');
      return;
    }

    if (response.cancel) {
      this.activeTask = null;
      this.session.cancelPendingHumanQuestion('已取消本次协商，左盘保持自由操作。');
      return;
    }

    const currentHash = this.session.getActiveBoardHash();
    if (task.boardHash !== currentHash || task.workspaceMode !== snap.workspaceMode) {
      this.activeTask = null;
      this.session.cancelPendingHumanQuestion(
        '检测到棋盘局面已发生变化，之前的协商上下文已自动作废。如需针对新局面分析，请重新提问。'
      );
      return;
    }

    const selectedIds = response.selectedOptionIds ?? [];
    const selectedLabels = selectedIds
      .map((id) => task.pendingCall.question.options.find((o) => o.id === id)?.label ?? id)
      .filter(Boolean);
    const freeText = response.freeText?.trim() ?? '';
    const latestSelection =
      response.includeBoardSelection || task.pendingCall.question.expectBoardInput === 'selection'
        ? this.session.getBoardSelection()
        : null;

    const displayParts: string[] = [];
    if (selectedLabels.length > 0) {
      displayParts.push(`选择：${selectedLabels.join('、')}`);
    }
    if (freeText) {
      displayParts.push(freeText);
    }
    if (latestSelection) {
      const selBits: string[] = [];
      if (latestSelection.targetGroupIds.length > 0) {
        selBits.push(`目标块 ${latestSelection.targetGroupIds.join(',')}`);
      }
      if (latestSelection.allowedPoints.length > 0) {
        selBits.push(`${latestSelection.allowedPoints.length} 个允许落点`);
      }
      if (latestSelection.assumedSafeGroupIds.length > 0) {
        selBits.push(`安全外墙 ${latestSelection.assumedSafeGroupIds.join(',')}`);
      }
      if (latestSelection.patchStones.length > 0) {
        selBits.push(`${latestSelection.patchStones.length} 颗拟补子`);
      }
      if (selBits.length > 0) {
        displayParts.push(`（附左盘选区：${selBits.join('，')}）`);
      }
    }

    const userSummary = displayParts.join(' ') || '已确认';

    // Consume activeTask before resuming loop
    this.activeTask = null;
    this.session.resumeFromHumanInput(userSummary);

    const askHumanResponsePart: NonNullable<LlmMessage['parts']>[number] = {
      functionResponse: {
        ...(task.pendingCall.id ? { id: task.pendingCall.id } : {}),
        name: 'ask_human',
        response: {
          result: {
            ok: true,
            data: {
              selectedOptionIds: selectedIds,
              selectedOptionLabels: selectedLabels,
              freeText: freeText || null,
              boardSelection: latestSelection
            }
          }
        }
      }
    };

    const nextContents: LlmMessage[] = [
      ...task.contents,
      {
        role: 'user',
        parts: [...task.deferredResponseParts, askHumanResponsePart]
      }
    ];

    try {
      await this.runAgentLoop(nextContents, Math.max(2, task.remainingRounds));
    } finally {
      this.session.exitAgentConversation();
    }
  }

  private async runAgentLoop(contents: LlmMessage[], maxRounds: number): Promise<void> {
    if (!this.llmClient) return;

    const collector: ToolTurnCollector = { variations: [], choices: [] };
    const declarations = this.registry.toGeminiFunctionDeclarations();
    const systemInstruction = this.buildSystemInstruction();
    let finalText = '';

    try {
      for (let round = 0; round < maxRounds; round++) {
        const res = await this.llmClient.generate({
          systemInstruction,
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

        // Split ask_human from other parallel tool calls (e.g. board_overlay + ask_human in the same turn)
        const askHumanCall = res.functionCalls.find((c) => c.name === 'ask_human');
        const otherCalls = res.functionCalls.filter((c) => c.name !== 'ask_human');

        const responseParts: NonNullable<LlmMessage['parts']> = [];
        for (const call of otherCalls) {
          const toolResult = await this.scheduler.schedule(call.name, call.args, {
            session: this.session,
            katagoEngine: this.katagoEngine,
            patternLibrary: this.patternLibrary,
            skillManager: this.skillManager,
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

        if (askHumanCall) {
          const toolDef = this.registry.get('ask_human');
          const parsed = toolDef?.schema.safeParse(askHumanCall.args ?? {});
          if (!parsed || !parsed.success) {
            const errMsg = parsed
              ? parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
              : 'ask_human 参数无效';
            responseParts.push({
              functionResponse: {
                ...(askHumanCall.id ? { id: askHumanCall.id } : {}),
                name: 'ask_human',
                response: {
                  result: { ok: false, errorCode: 'INVALID_ARGS', errorMessage: errMsg }
                }
              }
            });
            contents.push({ role: 'user', parts: responseParts });
            continue;
          }

          const validated = parsed.data as {
            question: string;
            options?: Array<{ id: string; label: string; description?: string }>;
            multiSelect?: boolean;
            expectBoardInput?: 'none' | 'selection';
          };

          const snapNow = this.session.getSnapshot();
          const boardHash = this.session.getActiveBoardHash();
          const pendingQuestion: PendingHumanQuestion = {
            questionId: `hq_${randomUUID().slice(0, 8)}`,
            question: validated.question,
            options: validated.options ?? [],
            multiSelect: validated.multiSelect ?? false,
            expectBoardInput: validated.expectBoardInput ?? 'none',
            boardHash,
            createdAt: new Date().toISOString()
          };

          this.activeTask = {
            taskId: randomUUID().slice(0, 8),
            workspaceMode: snapNow.workspaceMode,
            boardHash,
            contents,
            deferredResponseParts: responseParts,
            pendingCall: {
              id: askHumanCall.id,
              name: 'ask_human',
              question: pendingQuestion
            },
            remainingRounds: maxRounds - round
          };

          this.session.enterAwaitingHumanInput(pendingQuestion, {
            variations: collector.variations.length > 0 ? collector.variations : undefined
          });
          return;
        }

        contents.push({ role: 'user', parts: responseParts });
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const afterErrSnap = this.session.getSnapshot();
      this.session.appendAssistantMessage(
        `调用 Gemini 教练接口时出错：${errMsg}。你可以重试提问，或直接在左侧棋盘继续操作。`,
        { choices: buildPostTurnChoices(afterErrSnap, collector.choices) }
      );
      return;
    }

    const afterSnap = this.session.getSnapshot();
    const replyText = finalText || '已完成分析，请查看左侧棋盘。';
    this.session.appendAssistantMessage(replyText, {
      variations: collector.variations.length > 0 ? collector.variations : undefined,
      choices: buildPostTurnChoices(afterSnap, collector.choices)
    });
  }
}
