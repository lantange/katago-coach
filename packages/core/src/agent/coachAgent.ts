import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type {
  AgentChoice,
  AgentTraceStep,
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
   - inspect_board（含 Benson、气数、选区漏风口、战术解码）与通过前置门控的精确求解脚本属于确定性结论（DETERMINISTIC / PROVED）；注意 bensonUnconditionallyAlive=false 仅代表尚未物理形成两只不可破的真眼，绝不代表死棋！
   - katago_analyze / local_rollout（KataGo）属于启发式概率评估（HEURISTIC；仅当 local_rollout 在推演中触发 Benson 物理成两眼时升级为 PROVED），遇复杂劫争、开放边界、漏风信号（boundaryLeak）或脚本返回 TIMEOUT/PRECONDITION_NOT_MET 时要坦诚告知瓶颈。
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

function summarizeToolArgs(toolName: string, rawArgs: unknown): string | undefined {
  if (!rawArgs || typeof rawArgs !== 'object') return undefined;
  const a = rawArgs as Record<string, unknown>;
  switch (toolName) {
    case 'load_skill':
      return a.referenceFile ? `${a.name} / ${a.referenceFile}` : String(a.name ?? '');
    case 'run_skill_script':
      return `${a.skillName}/${a.scriptName}`;
    case 'inspect_board': {
      const feats = Array.isArray(a.features) ? a.features.join(', ') : '';
      const extras: string[] = [];
      if (Array.isArray(a.moves) && a.moves.length > 0) extras.push(`moves=${a.moves.join('→')}`);
      if (Array.isArray(a.allowedPoints) && a.allowedPoints.length > 0)
        extras.push(`points=${a.allowedPoints.length}`);
      if (Array.isArray(a.patchStones) && a.patchStones.length > 0)
        extras.push(`patch=${a.patchStones.length}`);
      return [feats ? `features=[${feats}]` : '', ...extras].filter(Boolean).join(' · ');
    }
    case 'katago_analyze': {
      const parts: string[] = [];
      if (Array.isArray(a.moves) && a.moves.length > 0) parts.push(`推演 ${a.moves.join('→')}`);
      if (Array.isArray(a.patchStones) && a.patchStones.length > 0)
        parts.push(`补子 ${a.patchStones.length}`);
      if (Array.isArray(a.allowedPoints) && a.allowedPoints.length > 0)
        parts.push(`限区 ${a.allowedPoints.length} 点`);
      if (a.useTsumegoFrame) parts.push('Tsumego Frame');
      if (a.maxVisits) parts.push(`visits=${a.maxVisits}`);
      return parts.join(' · ') || '当前盘面';
    }
    case 'local_rollout': {
      const parts: string[] = [];
      if (Array.isArray(a.allowedPoints) && a.allowedPoints.length > 0)
        parts.push(`限区 ${a.allowedPoints.length} 点`);
      if (a.useTsumegoFrame) parts.push('Tsumego Frame');
      if (a.maxPlies) parts.push(`最多 ${a.maxPlies} 手`);
      return parts.join(' · ') || '按当前选区局部终局推演';
    }
    case 'board_overlay': {
      if (a.clear) return '清空叠加层';
      const parts: string[] = [];
      if (typeof a.caption === 'string' && a.caption) parts.push(a.caption);
      if (Array.isArray(a.annotations) && a.annotations.length > 0)
        parts.push(`标注 ${a.annotations.length}`);
      if (Array.isArray(a.highlightedPoints) && a.highlightedPoints.length > 0)
        parts.push(`高亮空点 ${a.highlightedPoints.length}`);
      if (Array.isArray(a.ghostStones) && a.ghostStones.length > 0)
        parts.push(`拟补子 ${a.ghostStones.length}`);
      return parts.join(' · ') || undefined;
    }
    case 'demonstrate_variation':
      return typeof a.title === 'string' ? `「${a.title}」` : undefined;
    case 'search_go_patterns': {
      const parts = [a.category, a.keyword, a.difficulty].filter(Boolean).map(String);
      return parts.join(' / ') || '全部';
    }
    case 'read_go_pattern':
      return a.patternId ? String(a.patternId) : undefined;
    case 'edit_whiteboard':
      return a.operation ? `operation=${a.operation}${a.patternId ? ` (${a.patternId})` : ''}` : undefined;
    default: {
      const keys = Object.keys(a);
      return keys.length > 0 ? keys.slice(0, 4).join(', ') : undefined;
    }
  }
}

function summarizeToolResult(
  toolName: string,
  res: { ok: boolean; data?: Record<string, unknown>; errorMessage?: string }
): string {
  if (!res.ok) {
    return `失败：${res.errorMessage ?? '未知错误'}`;
  }
  const d = res.data ?? {};
  switch (toolName) {
    case 'load_skill':
      return `已加载方法论${d.referenceFile ? `（${d.referenceFile}）` : ''}`;
    case 'run_skill_script':
      return d.status ? `status=${d.status}` : '脚本执行完成';
    case 'inspect_board': {
      const bits: string[] = [];
      if (d.benson && typeof d.benson === 'object') {
        const b = d.benson as { blackAliveGroups?: unknown[]; whiteAliveGroups?: unknown[] };
        bits.push(
          `Benson 活块 黑${b.blackAliveGroups?.length ?? 0}/白${b.whiteAliveGroups?.length ?? 0}`
        );
      }
      if (d.regionTopology && typeof d.regionTopology === 'object') {
        const rt = d.regionTopology as {
          emptyPointCount?: number;
          openBoundaryPoints?: string[];
          isStaticallyClosed?: boolean;
        };
        if (typeof rt.emptyPointCount === 'number') {
          bits.push(
            `空点 ${rt.emptyPointCount} · ${
              rt.isStaticallyClosed
                ? '静态封闭'
                : `漏风口 ${rt.openBoundaryPoints?.join(',') || ''}`
            }`
          );
        }
      }
      if (Array.isArray(d.groups)) bits.push(`棋块 ${d.groups.length}`);
      return bits.join(' | ') || '确定性检查完成';
    }
    case 'katago_analyze': {
      const ev = d.evaluation as
        | { blackWinrate?: number; blackScoreLead?: number; topMoves?: Array<{ move: string }> }
        | undefined;
      const bits: string[] = [];
      if (ev && typeof ev.blackWinrate === 'number') {
        const top1 = ev.topMoves?.[0]?.move;
        bits.push(
          `黑胜率 ${(ev.blackWinrate * 100).toFixed(1)}%${top1 ? ` · 一选 ${top1}` : ''}${
            d.fromCache ? '（缓存）' : ''
          }`
        );
      }
      const leak = d.boundaryLeak as
        | { detected?: boolean; leakedAt?: { ply?: number; coord?: string } }
        | undefined;
      if (leak?.detected) {
        bits.push(
          `⚠ 漏风${leak.leakedAt?.coord ? `(${leak.leakedAt.coord})` : ''}`
        );
      }
      const targetOwn = d.targetGroupOwnership as
        | { verdict?: string; meanSurvivalScore?: number }
        | undefined;
      if (targetOwn && typeof targetOwn.meanSurvivalScore === 'number') {
        bits.push(`目标存活度 ${targetOwn.meanSurvivalScore}`);
      }
      return bits.join(' | ') || 'KataGo 沙盒分析完成';
    }
    case 'local_rollout': {
      const reason = typeof d.stopReason === 'string' ? d.stopReason : '';
      const outcome = typeof d.localOutcome === 'string' ? d.localOutcome : '';
      const plies = typeof d.pliesExecuted === 'number' ? `${d.pliesExecuted} 手` : '';
      return [outcome, reason, plies].filter(Boolean).join(' · ') || '局部终局推演完成';
    }
    case 'search_go_patterns':
      return `命中 ${d.totalMatched ?? 0} 条，返回 ${d.returnedCount ?? 0} 条`;
    case 'read_go_pattern':
      return `已审阅（${d.boardSize ?? '?'}路，共 ${d.totalMainlineSteps ?? 0} 手）`;
    case 'edit_whiteboard':
      return `已写入白板（${d.operation ?? ''}）`;
    case 'board_overlay':
      return d.cleared ? '已清空叠加层' : '已推送左盘叠加层';
    case 'demonstrate_variation':
      return `已生成 ${d.moveCount ?? 0} 手变化图卡片`;
    default:
      return '完成';
  }
}

export class CoachAgent extends EventEmitter {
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
    super();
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
          { source: 'system', choices: buildPostTurnChoices(snap, []) }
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

  private emitTrace(steps: AgentTraceStep[]): void {
    this.emit(
      'traceUpdate',
      steps.map((s) => ({ ...s }))
    );
  }

  private async runAgentLoop(contents: LlmMessage[], maxRounds: number): Promise<void> {
    if (!this.llmClient) return;

    const collector: ToolTurnCollector = { variations: [], choices: [] };
    const declarations = this.registry.toGeminiFunctionDeclarations();
    const systemInstruction = this.buildSystemInstruction();
    const traceSteps: AgentTraceStep[] = [];
    let finalText = '';

    try {
      for (let round = 0; round < maxRounds; round++) {
        const thinkStart = Date.now();
        const thinkStep: AgentTraceStep = {
          id: randomUUID().slice(0, 8),
          kind: 'thinking',
          status: 'running',
          title: `Agent 思考中（第 ${round + 1} 轮）`,
          timestamp: new Date().toISOString()
        };
        traceSteps.push(thinkStep);
        this.emitTrace(traceSteps);

        const res = await this.llmClient.generate({
          systemInstruction,
          contents,
          tools: declarations
        });

        thinkStep.status = 'done';
        thinkStep.durationMs = Math.max(0, Date.now() - thinkStart);
        thinkStep.title = `Agent 思考（第 ${round + 1} 轮）`;
        thinkStep.resultSummary =
          res.functionCalls.length > 0
            ? `决定调用 ${res.functionCalls.map((c) => c.name).join('、')}`
            : '生成最终回复';
        this.emitTrace(traceSteps);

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
          const toolStart = Date.now();
          const toolStep: AgentTraceStep = {
            id: randomUUID().slice(0, 8),
            kind: 'tool_call',
            status: 'running',
            title: call.name,
            detail: summarizeToolArgs(call.name, call.args),
            timestamp: new Date().toISOString()
          };
          traceSteps.push(toolStep);
          this.emitTrace(traceSteps);

          const toolResult = await this.scheduler.schedule(call.name, call.args, {
            session: this.session,
            katagoEngine: this.katagoEngine,
            patternLibrary: this.patternLibrary,
            skillManager: this.skillManager,
            collector
          });

          toolStep.status = toolResult.ok ? 'done' : 'error';
          toolStep.durationMs = Math.max(0, Date.now() - toolStart);
          toolStep.resultSummary = summarizeToolResult(call.name, toolResult);
          this.emitTrace(traceSteps);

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
            traceSteps.push({
              id: randomUUID().slice(0, 8),
              kind: 'tool_call',
              status: 'error',
              title: 'ask_human',
              resultSummary: errMsg,
              timestamp: new Date().toISOString()
            });
            this.emitTrace(traceSteps);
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

          traceSteps.push({
            id: randomUUID().slice(0, 8),
            kind: 'hitl_pause',
            status: 'done',
            title: 'ask_human（暂停等待人工确认）',
            detail:
              validated.expectBoardInput === 'selection'
                ? '等待用户确认选项并可微调左盘选区'
                : validated.options && validated.options.length > 0
                  ? `提供 ${validated.options.length} 个选项供拍板`
                  : '等待用户回复',
            timestamp: new Date().toISOString()
          });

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
            variations: collector.variations.length > 0 ? collector.variations : undefined,
            trace: traceSteps
          });
          this.emitTrace([]);
          return;
        }

        contents.push({ role: 'user', parts: responseParts });
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const runningStep = traceSteps[traceSteps.length - 1];
      if (runningStep && runningStep.status === 'running') {
        runningStep.status = 'error';
        runningStep.resultSummary = errMsg;
      }
      const afterErrSnap = this.session.getSnapshot();
      this.session.appendAssistantMessage(
        `调用 Gemini 教练接口时出错：${errMsg}。你可以重试提问，或直接在左侧棋盘继续操作。`,
        {
          source: 'system',
          trace: traceSteps,
          choices: buildPostTurnChoices(afterErrSnap, collector.choices)
        }
      );
      this.emitTrace([]);
      return;
    }

    const afterSnap = this.session.getSnapshot();
    const replyText = finalText || '已完成分析，请查看左侧棋盘。';
    this.session.appendAssistantMessage(replyText, {
      source: 'agent',
      trace: traceSteps,
      variations: collector.variations.length > 0 ? collector.variations : undefined,
      choices: buildPostTurnChoices(afterSnap, collector.choices)
    });
    this.emitTrace([]);
  }
}
