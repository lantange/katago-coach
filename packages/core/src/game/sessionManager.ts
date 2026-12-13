import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type {
  AgentChoice,
  BoardAnnotation,
  BoardMode,
  BoardSize,
  ChatMessage,
  GameResult,
  LocalRegion,
  MoveCoord,
  OpponentProfile,
  PositionEvalSummary,
  SavedGameFile,
  SavedGameMeta,
  SessionControlState,
  SessionStateSnapshot,
  StoneColor,
  UIPermissions,
  VariationCard
} from '@katago-coach/shared';
import { GameTree } from './gameTree.js';
import { listLegalMoves, opponentOf } from './rules.js';
import { gtpToPoint } from './coords.js';
import type { GameStorage } from '../storage/gameStorage.js';
import {
  buildBidirectionalAllowMoves,
  regionToCoords,
  type KataGoEngine
} from '../katago/types.js';
import {
  getHumanSamplingTemperature,
  sampleHumanMoveFromPolicy,
  scoreLeadToGameResult,
  toPositionEvalSummary
} from '../analyzer/featureExtractor.js';
import {
  inferLocalRegion,
  isCoordInRegion
} from '../analyzer/localRegion.js';

export type SessionErrorCode =
  | 'BOARD_LOCKED'
  | 'ILLEGAL_MOVE'
  | 'CANNOT_UNDO'
  | 'UNSAVED_CHANGES'
  | 'NOT_FOUND'
  | 'INTERNAL_ERROR';

export class SessionError extends Error {
  readonly code: SessionErrorCode;

  constructor(code: SessionErrorCode, message: string) {
    super(message);
    this.name = 'SessionError';
    this.code = code;
  }
}

export interface AiMoveContext {
  boardSize: BoardSize;
  moves: Array<{ player: StoneColor; coord: MoveCoord }>;
  nextPlayer: StoneColor;
  board: ReturnType<GameTree['getBoardClone']>;
  prevBoardHashBeforeOpponent: string | null;
  localRegion: LocalRegion | null;
}

export type AiMoveProvider = (ctx: AiMoveContext) => Promise<MoveCoord>;

export type ScoreProvider = (ctx: {
  boardSize: BoardSize;
  komi: number;
  board: ReturnType<GameTree['getBoardClone']>;
}) => Promise<GameResult>;

export interface GameSessionManagerOptions {
  storage: GameStorage;
  boardSize?: BoardSize;
  userColor?: StoneColor;
  opponentProfile?: OpponentProfile;
  hasHumanModel?: boolean;
  komi?: number;
  katagoEngine?: KataGoEngine;
  aiMoveProvider?: AiMoveProvider;
  scoreProvider?: ScoreProvider;
}

export interface NewGameOptions {
  boardSize: BoardSize;
  userColor: StoneColor;
  opponentProfile?: OpponentProfile;
  komi?: number;
  forceDiscardUnsaved?: boolean;
}

export interface ReleaseControlOptions {
  onPendingAiTurn?: 'let_ai_play' | 'undo_assisted_move';
}

function generateGameId(boardSize: BoardSize): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '_',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds())
  ].join('');
  const shortId = randomUUID().slice(0, 6);
  return `${stamp}_${boardSize}x${boardSize}_${shortId}`;
}

/**
 * Default deterministic legal move provider for M1 (before M2 wires KataGoEngine).
 * Picks the legal intersection closest to the center of the board (or 'pass' if none).
 */
export const defaultM1AiMoveProvider: AiMoveProvider = async (ctx) => {
  // If opponent just passed and board has >= 4 moves, mirror pass only if no moves left;
  // otherwise pick center-most legal intersection.
  const legal = listLegalMoves(ctx.board, ctx.nextPlayer, ctx.prevBoardHashBeforeOpponent);
  if (legal.length === 0) return 'pass';

  const center = (ctx.boardSize - 1) / 2;
  legal.sort((a, b) => {
    const pa = gtpToPoint(a, ctx.boardSize)!;
    const pb = gtpToPoint(b, ctx.boardSize)!;
    const da = (pa.row - center) ** 2 + (pa.col - center) ** 2;
    const db = (pb.row - center) ** 2 + (pb.col - center) ** 2;
    return da - db;
  });
  return legal[0];
};

/**
 * Default M1 double-pass score estimator (replaced by KataGo scoreLead in M2).
 */
export const defaultM1ScoreProvider: ScoreProvider = async ({ board, komi }) => {
  let blackStones = 0;
  let whiteStones = 0;
  for (const row of board) {
    for (const cell of row) {
      if (cell === 'B') blackStones++;
      else if (cell === 'W') whiteStones++;
    }
  }
  const scoreLead = Number((blackStones - whiteStones - komi).toFixed(1));
  const winner: StoneColor | 'Draw' =
    scoreLead > 0 ? 'B' : scoreLead < 0 ? 'W' : 'Draw';
  const summary =
    winner === 'Draw'
      ? '和棋'
      : `${winner === 'B' ? '黑胜' : '白胜'} ${Math.abs(scoreLead)} 目`;
  return {
    winner,
    scoreLead,
    reason: 'double_pass',
    summary
  };
};

export class GameSessionManager extends EventEmitter {
  private readonly storage: GameStorage;
  private readonly katagoEngine?: KataGoEngine;
  private readonly aiMoveProvider: AiMoveProvider;
  private readonly scoreProvider: ScoreProvider;

  private gameId: string;
  private createdAt: string;
  private tree: GameTree;
  private userColor: StoneColor;
  private opponentProfile: OpponentProfile;
  private readonly hasHumanModel: boolean;
  private komi: number;
  private controlState: SessionControlState;
  private boardMode: BoardMode = 'normal_play';
  private isViewingVariation = false;
  private hasUnsavedChanges = false;
  private gameResult: GameResult | null = null;
  private annotations: BoardAnnotation[] = [];
  private localRegion: LocalRegion | null = null;
  private localTrialBaseTurn: number | null = null;
  private evaluation: PositionEvalSummary | null = null;
  private cachedTurnEvals = new Map<number, PositionEvalSummary>();
  private chatMessages: ChatMessage[] = [];
  private generationId = 0;

  constructor(options: GameSessionManagerOptions) {
    super();
    this.storage = options.storage;
    this.katagoEngine = options.katagoEngine;
    this.aiMoveProvider =
      options.aiMoveProvider ??
      (this.katagoEngine
        ? (ctx) => this.selectMoveViaKataGo(ctx)
        : defaultM1AiMoveProvider);
    this.scoreProvider =
      options.scoreProvider ??
      (this.katagoEngine
        ? () => this.scoreViaKataGo()
        : defaultM1ScoreProvider);

    const boardSize = options.boardSize ?? 9;
    this.userColor = options.userColor ?? 'B';
    this.hasHumanModel = options.hasHumanModel ?? true;
    const requestedProfile = options.opponentProfile ?? 'superhuman';
    this.opponentProfile =
      requestedProfile !== 'superhuman' && !this.hasHumanModel ? 'superhuman' : requestedProfile;
    this.komi = options.komi ?? 7.5;
    this.gameId = generateGameId(boardSize);
    this.createdAt = new Date().toISOString();
    this.tree = new GameTree(boardSize);
    this.controlState = this.userColor === 'B' ? 'USER_PLAYING' : 'AI_THINKING';
  }

  /**
   * Call after constructing if userColor === 'W' so AI plays Move 1.
   */
  async startIfAiFirst(): Promise<void> {
    if (this.controlState === 'AI_THINKING' && this.tree.nextPlayer !== this.userColor) {
      await this.triggerAiTurn();
    }
  }

  getPermissions(): UIPermissions {
    const isUserTurn = this.tree.nextPlayer === this.userColor;
    let lockReason: string | undefined;

    if (this.controlState === 'GAME_OVER' || this.gameResult !== null) {
      lockReason = '对局已结束';
    } else if (this.controlState === 'AI_THINKING') {
      lockReason = 'AI 思考中';
    } else if (this.controlState === 'AGENT_CONVERSATION') {
      lockReason = '老师对话中，请先结束话题交还控制权';
    } else if (this.controlState === 'REGION_SELECTING') {
      lockReason = '请在棋盘上框选局部区域';
    } else if (this.isViewingVariation) {
      lockReason = '正在预览变化图（只读）';
    } else if (!isUserTurn) {
      lockReason = '等待对手落子';
    }

    const canPlayMove =
      this.controlState === 'USER_PLAYING' &&
      isUserTurn &&
      !this.isViewingVariation &&
      this.gameResult === null;

    const moves = this.tree.moves;
    const aiColor = opponentOf(this.userColor);
    const minUndoTurn = this.localTrialBaseTurn ?? 0;
    const hasCompletedUserTurnPair =
      moves.length >= minUndoTurn + 2 &&
      moves[moves.length - 2].player === this.userColor &&
      moves[moves.length - 1].player === aiColor;

    return {
      canPlayMove,
      canPass: canPlayMove,
      canUndo: canPlayMove && hasCompletedUserTurnPair,
      canSelectRegion: this.controlState === 'REGION_SELECTING',
      lockReason
    };
  }

  getSnapshot(): SessionStateSnapshot {
    return {
      gameId: this.gameId,
      boardSize: this.tree.boardSize,
      userColor: this.userColor,
      opponentProfile: this.opponentProfile,
      hasHumanModel: this.hasHumanModel,
      komi: this.komi,
      rules: 'chinese',
      controlState: this.controlState,
      boardMode: this.boardMode,
      turn: this.tree.turn,
      nextPlayer: this.tree.nextPlayer,
      board: this.tree.getBoardClone(),
      lastMove: this.tree.current.move ? { ...this.tree.current.move } : null,
      koPoint: this.tree.current.koPoint,
      captures: { ...this.tree.current.captures },
      hasUnsavedChanges: this.hasUnsavedChanges,
      gameResult: this.gameResult ? { ...this.gameResult } : null,
      annotations: this.annotations.map((a) => ({ ...a })),
      localRegion: this.localRegion ? { ...this.localRegion } : null,
      localTrialBaseTurn: this.localTrialBaseTurn,
      evaluation: this.evaluation ? { ...this.evaluation, topMoves: this.evaluation.topMoves.map((m) => ({ ...m, pv: [...m.pv] })) } : null,
      permissions: this.getPermissions(),
      chatMessages: this.chatMessages.map((m) => ({ ...m }))
    };
  }

  setOpponentProfile(profile: OpponentProfile): SessionStateSnapshot {
    if (this.controlState === 'AI_THINKING') {
      throw new SessionError('BOARD_LOCKED', 'AI 正在落子思考中，请等这一手落完再切换对手级别');
    }
    if (profile !== 'superhuman' && !this.hasHumanModel) {
      throw new SessionError(
        'INTERNAL_ERROR',
        '当前未加载 Human SL 人类模型，无法切换人类段位，请在 config/coach.config.json 配置 katago.humanModelPath'
      );
    }
    this.opponentProfile = profile;
    if (this.tree.turn > 0 || this.chatMessages.length > 0) {
      this.hasUnsavedChanges = true;
    }
    this.emitState();
    return this.getSnapshot();
  }

  private async selectMoveViaKataGo(ctx: AiMoveContext): Promise<MoveCoord> {
    if (!this.katagoEngine) return defaultM1AiMoveProvider(ctx);
    const allowMoves = ctx.localRegion
      ? buildBidirectionalAllowMoves(ctx.boardSize, ctx.localRegion, 12)
      : undefined;
    const useHumanSl = this.opponentProfile !== 'superhuman' && this.hasHumanModel;

    const result = await this.katagoEngine.analyze({
      id: `ai_${this.gameId}_t${this.tree.turn}_${Date.now()}`,
      boardXSize: ctx.boardSize,
      boardYSize: ctx.boardSize,
      rules: 'chinese',
      komi: this.komi,
      moves: ctx.moves.map((m) => [m.player, m.coord]),
      maxVisits: useHumanSl ? 80 : 200,
      includePolicy: useHumanSl ? true : undefined,
      overrideSettings: useHumanSl ? { humanSLProfile: this.opponentProfile } : undefined,
      allowMoves
    });

    this.evaluation = toPositionEvalSummary(result);
    const topMove = result.response.moveInfos[0]?.move;
    if (!topMove || topMove.toLowerCase() === 'pass') return 'pass';

    if (useHumanSl && result.response.humanPolicy) {
      let legal = listLegalMoves(ctx.board, ctx.nextPlayer, ctx.prevBoardHashBeforeOpponent);
      if (ctx.localRegion) {
        const regionSet = new Set(regionToCoords(ctx.boardSize, ctx.localRegion));
        legal = legal.filter((c) => regionSet.has(c));
      }
      const sampled = sampleHumanMoveFromPolicy(
        ctx.boardSize,
        result.response.humanPolicy,
        legal,
        { temperature: getHumanSamplingTemperature(this.opponentProfile) }
      );
      if (sampled) {
        return sampled;
      }
    }

    return topMove.toUpperCase();
  }

  private async scoreViaKataGo(): Promise<GameResult> {
    if (!this.katagoEngine) {
      return defaultM1ScoreProvider({
        boardSize: this.tree.boardSize,
        komi: this.komi,
        board: this.tree.getBoardClone()
      });
    }
    const result = await this.katagoEngine.analyze({
      id: `score_${this.gameId}_t${this.tree.turn}_${Date.now()}`,
      boardXSize: this.tree.boardSize,
      boardYSize: this.tree.boardSize,
      rules: 'chinese',
      komi: this.komi,
      moves: this.tree.moves.map((m) => [m.player, m.coord]),
      maxVisits: 200
    });
    this.evaluation = toPositionEvalSummary(result);
    return scoreLeadToGameResult(result.response.rootInfo.scoreLead);
  }

  private emitState(): void {
    this.emit('stateChange', this.getSnapshot());
  }

  private assertCanUserOperateBoard(): void {
    const perms = this.getPermissions();
    if (!perms.canPlayMove) {
      throw new SessionError('BOARD_LOCKED', perms.lockReason ?? '当前棋盘已锁定，无法操作');
    }
  }

  async userPlayMove(coord: string): Promise<SessionStateSnapshot> {
    this.assertCanUserOperateBoard();

    if (
      this.boardMode === 'local_trial' &&
      this.localRegion &&
      !isCoordInRegion(coord, this.tree.boardSize, this.localRegion)
    ) {
      throw new SessionError('ILLEGAL_MOVE', '局部试炼模式下只能在高亮框内落子');
    }

    const outcome = this.tree.playMove(coord);
    if (!outcome.ok) {
      throw new SessionError('ILLEGAL_MOVE', outcome.message);
    }

    this.annotations = [];
    this.hasUnsavedChanges = true;
    this.controlState = 'AI_THINKING';
    this.emitState();

    await this.triggerAiTurn();
    return this.getSnapshot();
  }

  async userPass(): Promise<SessionStateSnapshot> {
    this.assertCanUserOperateBoard();

    const outcome = this.tree.playMove('pass');
    if (!outcome.ok) {
      throw new SessionError('ILLEGAL_MOVE', outcome.message);
    }

    this.annotations = [];
    this.hasUnsavedChanges = true;

    if (this.tree.isDoublePass()) {
      await this.finishByDoublePass();
      return this.getSnapshot();
    }

    this.controlState = 'AI_THINKING';
    this.emitState();

    await this.triggerAiTurn();
    return this.getSnapshot();
  }

  userUndo(): SessionStateSnapshot {
    const perms = this.getPermissions();
    if (!perms.canPlayMove) {
      throw new SessionError('BOARD_LOCKED', perms.lockReason ?? '当前棋盘已锁定，无法悔棋');
    }
    if (!perms.canUndo) {
      throw new SessionError('CANNOT_UNDO', '当前还没有可悔的己方着法');
    }

    const ok = this.tree.rollback(2);
    if (!ok) {
      throw new SessionError('CANNOT_UNDO', '悔棋失败');
    }

    this.annotations = [];
    this.hasUnsavedChanges = true;
    this.emitState();
    return this.getSnapshot();
  }

  private async triggerAiTurn(): Promise<void> {
    const myGen = this.generationId;
    const aiColor = opponentOf(this.userColor);

    if (this.tree.nextPlayer !== aiColor) {
      this.controlState = this.gameResult ? 'GAME_OVER' : 'USER_PLAYING';
      this.emitState();
      return;
    }

    let aiCoord: MoveCoord;
    try {
      aiCoord = await this.aiMoveProvider({
        boardSize: this.tree.boardSize,
        moves: this.tree.moves.map((m) => ({ player: m.player, coord: m.coord })),
        nextPlayer: aiColor,
        board: this.tree.getBoardClone(),
        prevBoardHashBeforeOpponent: this.tree.getPrevBoardHashBeforeOpponent(),
        localRegion: this.boardMode === 'local_trial' ? this.localRegion : null
      });
    } catch (err) {
      if (myGen !== this.generationId) return;
      throw err;
    }

    // Discard stale AI response if a new game or load game occurred while thinking
    if (myGen !== this.generationId) {
      return;
    }

    const outcome = this.tree.playMove(aiCoord);
    if (!outcome.ok) {
      // Fallback to pass if provider ever produced an illegal move
      this.tree.playMove('pass');
    }

    if (this.tree.isDoublePass()) {
      await this.finishByDoublePass();
      return;
    }

    this.controlState = 'USER_PLAYING';
    this.emitState();
  }

  private async finishByDoublePass(): Promise<void> {
    const myGen = this.generationId;
    const result = await this.scoreProvider({
      boardSize: this.tree.boardSize,
      komi: this.komi,
      board: this.tree.getBoardClone()
    });
    if (myGen !== this.generationId) return;

    this.gameResult = result;
    this.controlState = 'GAME_OVER';
    this.emitState();
  }

  // =========================================================================
  // Save / New Game / Load Game Lifecycle
  // =========================================================================

  async saveGame(): Promise<SavedGameFile> {
    const now = new Date().toISOString();
    const meta: SavedGameMeta = {
      gameId: this.gameId,
      createdAt: this.createdAt,
      updatedAt: now,
      boardSize: this.tree.boardSize,
      userColor: this.userColor,
      opponentProfile: this.opponentProfile,
      komi: this.komi,
      rules: 'chinese',
      moveCount: this.tree.turn,
      status: this.gameResult ? 'finished' : 'playing',
      resultSummary: this.gameResult?.summary
    };

    const file: SavedGameFile = {
      version: 1,
      meta,
      moves: this.tree.moves,
      chatMessages: this.chatMessages
    };

    const saved = await this.storage.save(file);
    this.hasUnsavedChanges = false;
    this.emitState();
    return saved;
  }

  async listSavedGames(): Promise<SavedGameMeta[]> {
    return this.storage.list();
  }

  async newGame(options: NewGameOptions): Promise<SessionStateSnapshot> {
    if (this.hasUnsavedChanges && !options.forceDiscardUnsaved) {
      throw new SessionError('UNSAVED_CHANGES', '当前对局有未保存的改动，请先选择是否保存');
    }

    this.generationId++;
    this.gameId = generateGameId(options.boardSize);
    this.createdAt = new Date().toISOString();
    this.userColor = options.userColor;
    if (options.opponentProfile !== undefined) {
      if (options.opponentProfile !== 'superhuman' && !this.hasHumanModel) {
        this.opponentProfile = 'superhuman';
      } else {
        this.opponentProfile = options.opponentProfile;
      }
    }
    this.komi = options.komi ?? 7.5;
    this.tree = new GameTree(options.boardSize);
    this.boardMode = 'normal_play';
    this.isViewingVariation = false;
    this.gameResult = null;
    this.annotations = [];
    this.localRegion = null;
    this.localTrialBaseTurn = null;
    this.evaluation = null;
    this.cachedTurnEvals.clear();
    this.chatMessages = [];
    this.hasUnsavedChanges = false;
    this.controlState = this.userColor === 'B' ? 'USER_PLAYING' : 'AI_THINKING';
    this.emitState();

    if (this.controlState === 'AI_THINKING') {
      await this.triggerAiTurn();
    }
    return this.getSnapshot();
  }

  async loadGame(gameId: string, forceDiscardUnsaved = false): Promise<SessionStateSnapshot> {
    if (this.hasUnsavedChanges && !forceDiscardUnsaved) {
      throw new SessionError('UNSAVED_CHANGES', '当前对局有未保存的改动，请先选择是否保存');
    }

    const saved = await this.storage.load(gameId);
    if (!saved) {
      throw new SessionError('NOT_FOUND', `找不到存档：${gameId}`);
    }

    this.generationId++;
    this.gameId = saved.meta.gameId;
    this.createdAt = saved.meta.createdAt;
    this.userColor = saved.meta.userColor;
    const savedProfile = saved.meta.opponentProfile ?? 'superhuman';
    this.opponentProfile =
      savedProfile !== 'superhuman' && !this.hasHumanModel ? 'superhuman' : savedProfile;
    this.komi = saved.meta.komi;
    this.tree = GameTree.fromMoves(saved.meta.boardSize, saved.moves);
    this.chatMessages = saved.chatMessages.map((m) => ({ ...m }));
    this.boardMode = 'normal_play';
    this.isViewingVariation = false;
    this.annotations = [];
    this.localRegion = null;
    this.localTrialBaseTurn = null;
    this.evaluation = null;
    this.cachedTurnEvals.clear();
    this.hasUnsavedChanges = false;

    if (saved.meta.status === 'finished' || this.tree.isDoublePass()) {
      this.gameResult = {
        winner: 'Draw',
        reason: 'double_pass',
        summary: saved.meta.resultSummary ?? '对局已结束'
      };
      this.controlState = 'GAME_OVER';
      this.emitState();
      return this.getSnapshot();
    }

    this.gameResult = null;
    if (this.tree.nextPlayer === this.userColor) {
      this.controlState = 'USER_PLAYING';
      this.emitState();
    } else {
      this.controlState = 'AI_THINKING';
      this.emitState();
      await this.triggerAiTurn();
    }
    return this.getSnapshot();
  }

  // =========================================================================
  // Agent Conversation Locking & Safe Control Release (Single-Control-Ownership)
  // =========================================================================

  enterAgentConversation(userText: string): ChatMessage {
    if (this.controlState === 'AI_THINKING') {
      throw new SessionError('BOARD_LOCKED', 'AI 正在落子思考中，请稍候再提问');
    }

    this.controlState = 'AGENT_CONVERSATION';
    const msg: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      content: userText,
      timestamp: new Date().toISOString()
    };
    this.chatMessages.push(msg);
    this.hasUnsavedChanges = true;
    this.emitState();
    return msg;
  }

  appendAssistantMessage(
    content: string,
    extras?: { choices?: AgentChoice[]; variations?: VariationCard[] }
  ): ChatMessage {
    const msg: ChatMessage = {
      id: randomUUID(),
      role: 'assistant',
      content,
      timestamp: new Date().toISOString(),
      choices: extras?.choices,
      variations: extras?.variations
    };
    this.chatMessages.push(msg);
    this.hasUnsavedChanges = true;
    // Stay strictly in AGENT_CONVERSATION until explicit releaseBoardControl
    this.emitState();
    return msg;
  }

  /**
   * Teacher plays a move on behalf of the user while keeping the board locked in AGENT_CONVERSATION
   * so the user can inspect the move and ask "why?" before letting AI opponent respond.
   */
  assistPlayMoveForUser(coord: string): SessionStateSnapshot {
    if (this.controlState !== 'AGENT_CONVERSATION') {
      throw new SessionError('BOARD_LOCKED', '仅在老师对话态下允许代走');
    }
    if (this.tree.nextPlayer !== this.userColor) {
      throw new SessionError('ILLEGAL_MOVE', '当前并非用户回合，无法代走');
    }
    const outcome = this.tree.playMove(coord);
    if (!outcome.ok) {
      throw new SessionError('ILLEGAL_MOVE', outcome.message);
    }
    this.annotations = [{ coord, kind: 'circle', color: 'green' }];
    this.hasUnsavedChanges = true;
    this.emitState();
    return this.getSnapshot();
  }

  enterRegionSelecting(): void {
    if (this.controlState !== 'AGENT_CONVERSATION') {
      throw new SessionError('BOARD_LOCKED', '仅在老师对话态下允许进入区域框选');
    }
    this.controlState = 'REGION_SELECTING';
    this.emitState();
  }

  submitSelectedRegion(region: LocalRegion): void {
    if (this.controlState !== 'REGION_SELECTING') {
      throw new SessionError('BOARD_LOCKED', '当前未处于区域框选状态');
    }
    this.localRegion = region;
    this.controlState = 'AGENT_CONVERSATION';
    this.emitState();
  }

  setAnnotations(annotations: BoardAnnotation[]): void {
    this.annotations = annotations.map((a) => ({ ...a }));
    this.emitState();
  }

  setPreviewLocalRegion(region: LocalRegion | null): void {
    this.localRegion = region ? { ...region } : null;
    this.emitState();
  }

  getMovesHistory() {
    return this.tree.moves;
  }

  getPrevBoardHashBeforeOpponent(): string | null {
    return this.tree.getPrevBoardHashBeforeOpponent();
  }

  cacheTurnEvaluation(turn: number, evalSummary: PositionEvalSummary): void {
    this.cachedTurnEvals.set(turn, evalSummary);
    this.evaluation = evalSummary;
  }

  getCachedTurnEvaluation(turn: number): PositionEvalSummary | null {
    return this.cachedTurnEvals.get(turn) ?? null;
  }

  setViewingVariation(viewing: boolean): void {
    this.isViewingVariation = viewing;
    this.boardMode = viewing ? 'sandbox_variation' : this.localRegion ? 'local_trial' : 'normal_play';
    this.emitState();
  }

  /**
   * Enter local trial sandbox mode with bidirectional allowMoves.
   * Preserves mainline turn in `localTrialBaseTurn` so exiting restores mainline losslessly.
   */
  enterLocalTrial(region?: LocalRegion): SessionStateSnapshot {
    if (this.controlState === 'AI_THINKING' || this.gameResult !== null) {
      throw new SessionError('BOARD_LOCKED', '当前状态无法进入局部试炼');
    }
    if (this.tree.nextPlayer !== this.userColor) {
      throw new SessionError('BOARD_LOCKED', '请先等待对手落子后再进入局部试炼');
    }

    if (this.localTrialBaseTurn === null) {
      this.localTrialBaseTurn = this.tree.turn;
    }

    const lastNonPass = [...this.tree.moves]
      .reverse()
      .find((m) => m.coord !== 'pass');
    const resolvedRegion =
      region ??
      inferLocalRegion(this.tree.boardSize, this.tree.getBoardClone(), {
        anchorCoord: lastNonPass?.coord
      });

    this.localRegion = resolvedRegion;
    this.boardMode = 'local_trial';
    this.isViewingVariation = false;
    this.controlState = 'USER_PLAYING';
    this.emitState();
    return this.getSnapshot();
  }

  /**
   * Exit local trial sandbox and restore the exact mainline position before entering.
   */
  exitLocalTrial(): SessionStateSnapshot {
    if (this.boardMode !== 'local_trial' || this.localTrialBaseTurn === null) {
      return this.getSnapshot();
    }

    this.generationId++;
    const delta = this.tree.turn - this.localTrialBaseTurn;
    if (delta > 0) {
      this.tree.rollback(delta);
    }

    this.localRegion = null;
    this.localTrialBaseTurn = null;
    this.boardMode = 'normal_play';
    this.gameResult = null;
    this.annotations = [];
    this.controlState = 'USER_PLAYING';
    this.emitState();
    return this.getSnapshot();
  }

  /**
   * Explicit, integrity-checked exit from AGENT_CONVERSATION back to USER_PLAYING (or GAME_OVER).
   * Prevents releasing control while the board is in an invalid half-turn (nextPlayer !== userColor).
   */
  async releaseBoardControl(options?: ReleaseControlOptions): Promise<SessionStateSnapshot> {
    if (this.gameResult !== null) {
      this.controlState = 'GAME_OVER';
      this.emitState();
      return this.getSnapshot();
    }

    if (this.tree.nextPlayer !== this.userColor) {
      if (options?.onPendingAiTurn === 'undo_assisted_move') {
        this.tree.rollback(1);
        this.annotations = [];
        this.controlState = 'USER_PLAYING';
        this.emitState();
        return this.getSnapshot();
      }
      if (options?.onPendingAiTurn === 'let_ai_play') {
        this.controlState = 'AI_THINKING';
        this.emitState();
        await this.triggerAiTurn();
        return this.getSnapshot();
      }
      throw new SessionError(
        'BOARD_LOCKED',
        '当前轮到对手落子，必须先让对手应对或撤回代走，不能直接解锁棋盘'
      );
    }

    this.controlState = 'USER_PLAYING';
    this.emitState();
    return this.getSnapshot();
  }
}
