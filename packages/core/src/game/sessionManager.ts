import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  getOpponentProfileLabel,
  type AgentChoice,
  type AgentTraceStep,
  type BoardAnnotation,
  type BoardOverlay,
  type BoardSelection,
  BoardMode,
  BoardSize,
  CellState,
  ChatMessage,
  type ChatMessageSource,
  DeadStoneInfo,
  GameResult,
  HeatmapData,
  InitialStone,
  LocalRegion,
  MoveCoord,
  MovePredictionResult,
  OpponentProfile,
  type PatternRecord,
  type PatternSummary,
  type PendingHumanQuestion,
  PositionEvalSummary,
  PredictedMove,
  SavedGameFile,
  SavedGameMeta,
  SessionControlState,
  SessionStateSnapshot,
  SgfReplayMeta,
  StoneColor,
  StudyBrush,
  StudyState,
  StudySubMode,
  SuspendedMatchBanner,
  UIPermissions,
  VariationCard,
  WorkspaceMode
} from '@katago-coach/shared';
import { GameTree } from './gameTree.js';
import {
  boardToInitialStones,
  findZeroLibertyCoords,
  listLegalMoves,
  opponentOf,
  validateInitialBoard
} from './rules.js';
import { gtpToPoint } from './coords.js';
import { buildBoardModel } from '../analyzer/boardModel.js';
import type { GameStorage } from '../storage/gameStorage.js';
import {
  buildBidirectionalAllowMoves,
  buildBidirectionalAllowMovesFromCoords,
  regionToCoords,
  type KataGoEngine
} from '../katago/types.js';
import {
  compareMoveOwnerships,
  extractDeadStones,
  getHumanSamplingTemperature,
  sampleHumanMoveFromPolicy,
  scoreLeadToGameResult,
  summarizeOwnershipByZone,
  toPositionEvalSummary,
  type MoveOwnershipDiff,
  type OwnershipReport
} from '../analyzer/featureExtractor.js';
import {
  analyzePvSequence,
  type PvAnalysisResult
} from '../analyzer/pvAnalyzer.js';
import {
  inferLocalRegion,
  isCoordInRegion
} from '../analyzer/localRegion.js';
import { toPatternSummary } from '../patterns/patternLibrary.js';
import {
  buildGameTreeFromSgfPath,
  buildSgfReplayMeta,
  buildSgfReplayState,
  getNodeAtPath,
  parseSgf,
  serializeGameToSgf,
  serializeSgfDocument,
  SgfParseError,
  type SgfReplayState
} from '../sgf/index.js';

export type SessionErrorCode =
  | 'BOARD_LOCKED'
  | 'ILLEGAL_MOVE'
  | 'CANNOT_UNDO'
  | 'CANNOT_REDO'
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
  initialStones: InitialStone[];
  initialPlayer: StoneColor;
  moves: Array<{ player: StoneColor; coord: MoveCoord }>;
  nextPlayer: StoneColor;
  board: ReturnType<GameTree['getBoardClone']>;
  prevBoardHashBeforeOpponent: string | null;
  localRegion: LocalRegion | null;
  localAllowedPoints?: string[] | null;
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
  initialStones?: InitialStone[];
  initialPlayer?: StoneColor;
  katagoEngine?: KataGoEngine;
  aiMoveProvider?: AiMoveProvider;
  scoreProvider?: ScoreProvider;
}

export interface NewGameOptions {
  boardSize: BoardSize;
  userColor: StoneColor;
  opponentProfile?: OpponentProfile;
  komi?: number;
  initialStones?: InitialStone[];
  initialPlayer?: StoneColor;
  forceDiscardUnsaved?: boolean;
}

export interface EnterStudyOptions {
  copyFromMatch?: boolean;
  boardSize?: BoardSize;
  initialStones?: InitialStone[];
  initialPlayer?: StoneColor;
  komi?: number;
  subMode?: StudySubMode;
  annotations?: BoardAnnotation[];
  fromAgent?: boolean;
}

export interface StartMatchFromStudyOptions {
  userColor: StoneColor;
  opponentProfile?: OpponentProfile;
  komi?: number;
  forceDiscardUnsaved?: boolean;
}

interface EphemeralStudyContext {
  tree: GameTree;
  komi: number;
  subMode: StudySubMode;
  brush: StudyBrush;
  controlState: 'FREE_STUDY' | 'AGENT_RUNNING' | 'AWAITING_HUMAN_INPUT';
  annotations: BoardAnnotation[];
  boardSelection: BoardSelection | null;
  boardOverlay: BoardOverlay | null;
  pendingHumanQuestion: PendingHumanQuestion | null;
  evaluation: PositionEvalSummary | null;
  cachedTurnEvals: Map<number, PositionEvalSummary>;
  chatMessages: ChatMessage[];
  heatmapEnabled: boolean;
  activePattern?: PatternSummary;
  sgfReplay?: SgfReplayState;
  redoMoves: Array<{ coord: MoveCoord; timestamp: string; sgfBranchIndex?: number }>;
}

interface CachedHeatmapEntry {
  ownership: number[];
  deadStones: DeadStoneInfo[];
}

export interface PositionAnalysisCacheEntry {
  boardHash: string;
  maxVisits: number;
  summary: PositionEvalSummary;
  ownership?: number[];
  ownershipReport: OwnershipReport | null;
  moveOwnershipDiffs: MoveOwnershipDiff[];
  topPvAnalyses: Array<{ move: string; analysis: PvAnalysisResult }>;
}

export function buildPositionAnalysisEntry(options: {
  board: CellState[][];
  boardHash: string;
  nextPlayer: StoneColor;
  prevBoardHashBeforeOpponent: string | null;
  lastMoveCoord: string | null;
  maxVisits: number;
  katagoResult: Awaited<ReturnType<KataGoEngine['analyze']>>;
}): PositionAnalysisCacheEntry {
  const { board, boardHash, nextPlayer, prevBoardHashBeforeOpponent, lastMoveCoord, maxVisits, katagoResult } =
    options;
  const boardSize = board.length;
  const summary = toPositionEvalSummary(katagoResult);

  const ownershipReport =
    katagoResult.response.ownership &&
    katagoResult.response.ownership.length === boardSize * boardSize
      ? summarizeOwnershipByZone(board, katagoResult.response.ownership)
      : null;

  // Compare Top 1 vs Top 2 / Top 3 per-move ownership when includeMovesOwnership is available
  const moveOwnershipDiffs: MoveOwnershipDiff[] = [];
  const infos = katagoResult.response.moveInfos;
  const bestInfo = infos[0];
  if (bestInfo?.ownership && bestInfo.ownership.length === boardSize * boardSize) {
    for (const altInfo of infos.slice(1, 3)) {
      if (!altInfo?.ownership || altInfo.ownership.length !== boardSize * boardSize) continue;
      const diff = compareMoveOwnerships(
        board,
        nextPlayer,
        { move: bestInfo.move, scoreLead: bestInfo.scoreLead, ownership: bestInfo.ownership },
        { move: altInfo.move, scoreLead: altInfo.scoreLead, ownership: altInfo.ownership }
      );
      if (diff) {
        moveOwnershipDiffs.push(diff);
      }
    }
  }

  // Decode Top 2 PVs deterministically (Top 1 includes bounded local ASCII crops; Top 2 events only for compactness)
  const topPvAnalyses: Array<{ move: string; analysis: PvAnalysisResult }> = [];
  for (let i = 0; i < Math.min(2, summary.topMoves.length); i++) {
    const m = summary.topMoves[i];
    if (!m.pv || m.pv.length === 0) continue;
    const pvCoords = m.pv.slice(0, 8).map((c) => (c.toLowerCase() === 'pass' ? 'pass' : c.toUpperCase()));
    const analysis = analyzePvSequence(board, nextPlayer, pvCoords, {
      prevBoardHashBeforeOpponent,
      anchorCoord: lastMoveCoord,
      includeLocalCrops: i === 0
    });
    topPvAnalyses.push({ move: m.move, analysis });
  }

  return {
    boardHash,
    maxVisits,
    summary,
    ownership: katagoResult.response.ownership,
    ownershipReport,
    moveOwnershipDiffs,
    topPvAnalyses
  };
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

  // Scheme B dual-slot workspace: persistent match slot + ephemeral study slot
  private workspaceMode: WorkspaceMode = 'match';
  private studyCtx: EphemeralStudyContext | null = null;
  private hadUnsavedBeforeLastUserChat = false;

  // Heatmap state (scoped per workspace context; defaults to false)
  private matchHeatmapEnabled = false;
  private heatmapLoading = false;
  private heatmapCache = new Map<string, CachedHeatmapEntry>();

  // M2.1.5: Position-level KataGo evaluation cache (boardHash-keyed)
  private analysisCache = new Map<string, PositionAnalysisCacheEntry>();
  private predictionCache = new Map<string, Omit<MovePredictionResult, 'requestId' | 'cached'>>();

  // Persistent Match Slot
  private gameId: string;
  private createdAt: string;
  private tree: GameTree;
  private userColor: StoneColor;
  private opponentProfile: OpponentProfile;
  private hasHumanModel: boolean;
  private komi: number;
  private controlState: SessionControlState;
  private boardMode: BoardMode = 'normal_play';
  private isViewingVariation = false;
  private hasUnsavedChanges = false;
  private gameResult: GameResult | null = null;
  private annotations: BoardAnnotation[] = [];
  private boardSelection: BoardSelection | null = null;
  private boardOverlay: BoardOverlay | null = null;
  private pendingHumanQuestion: PendingHumanQuestion | null = null;
  private lastEmittedBoardSignature = '';
  private localRegion: LocalRegion | null = null;
  private localTrialAllowedPoints: string[] | null = null;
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
    this.tree = new GameTree(boardSize, {
      initialStones: options.initialStones,
      initialPlayer: options.initialPlayer
    });
    this.controlState = this.tree.nextPlayer === this.userColor ? 'USER_PLAYING' : 'AI_THINKING';
  }

  /**
   * Call after constructing if AI moves first.
   */
  async startIfAiFirst(): Promise<void> {
    if (
      this.workspaceMode === 'match' &&
      this.controlState === 'AI_THINKING' &&
      this.tree.nextPlayer !== this.userColor
    ) {
      await this.triggerAiTurn();
    }
  }

  private getActiveTree(): GameTree {
    return this.workspaceMode === 'study' && this.studyCtx ? this.studyCtx.tree : this.tree;
  }

  private getActiveKomi(): number {
    return this.workspaceMode === 'study' && this.studyCtx ? this.studyCtx.komi : this.komi;
  }

  private getHeatmapCacheKey(tree: GameTree, komi: number): string {
    return `${tree.boardSize}:${tree.current.boardHash}:${tree.nextPlayer}:${komi}`;
  }

  private getAnalysisCacheKey(extra?: { localRegion?: LocalRegion | null; profile?: string }): string {
    const activeTree = this.getActiveTree();
    const activeKomi = this.getActiveKomi();
    const region =
      extra?.localRegion !== undefined
        ? extra.localRegion
        : this.workspaceMode === 'match' && this.boardMode === 'local_trial'
          ? this.localRegion
          : null;
    const regionKey = region
      ? `${region.minRow},${region.maxRow},${region.minCol},${region.maxCol}`
      : 'full';
    const profileKey = extra?.profile ?? '';
    return `${activeTree.boardSize}:${activeTree.current.boardHash}:${activeTree.nextPlayer}:${activeKomi}:${regionKey}:${profileKey}`;
  }

  getActiveBoardHash(): string {
    return this.getActiveTree().current.boardHash;
  }

  getCachedPositionAnalysis(options?: {
    minVisits?: number;
    localRegion?: LocalRegion | null;
    profile?: string;
  }): PositionAnalysisCacheEntry | null {
    const key = this.getAnalysisCacheKey({
      localRegion: options?.localRegion,
      profile: options?.profile
    });
    const entry = this.analysisCache.get(key);
    if (!entry) return null;
    if (options?.minVisits !== undefined && entry.maxVisits < options.minVisits) {
      return null;
    }
    return entry;
  }

  cachePositionAnalysis(
    entry: PositionAnalysisCacheEntry,
    options?: { localRegion?: LocalRegion | null; profile?: string }
  ): void {
    const key = this.getAnalysisCacheKey({
      localRegion: options?.localRegion,
      profile: options?.profile
    });
    if (this.analysisCache.size >= 64) {
      const oldestKey = this.analysisCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.analysisCache.delete(oldestKey);
      }
    }
    this.analysisCache.set(key, entry);
  }

  private isActiveHeatmapEnabled(): boolean {
    return this.workspaceMode === 'study' && this.studyCtx
      ? this.studyCtx.heatmapEnabled
      : this.matchHeatmapEnabled;
  }

  private setActiveHeatmapEnabled(enabled: boolean): void {
    if (this.workspaceMode === 'study' && this.studyCtx) {
      this.studyCtx.heatmapEnabled = enabled;
    } else {
      this.matchHeatmapEnabled = enabled;
    }
  }

  private buildHeatmapSnapshot(): HeatmapData | null {
    if (!this.isActiveHeatmapEnabled()) return null;
    const activeTree = this.getActiveTree();
    const key = this.getHeatmapCacheKey(activeTree, this.getActiveKomi());
    const cached = this.heatmapCache.get(key);
    return {
      enabled: true,
      loading: this.heatmapLoading && !cached,
      ownership: cached ? [...cached.ownership] : [],
      deadStones: cached ? cached.deadStones.map((d) => ({ ...d })) : []
    };
  }

  getPermissions(): UIPermissions {
    if (this.workspaceMode === 'study' && this.studyCtx) {
      const study = this.studyCtx;
      let lockReason: string | undefined;
      if (study.controlState === 'AGENT_RUNNING') {
        lockReason = '教练正在思考与分析中...';
      } else if (this.isViewingVariation) {
        lockReason = '正在预览变化图（只读）';
      }
      const isFree =
        (study.controlState === 'FREE_STUDY' || study.controlState === 'AWAITING_HUMAN_INPUT') &&
        !this.isViewingVariation;
      return {
        canPlayMove: isFree && study.subMode === 'explore',
        canPass: isFree && study.subMode === 'explore',
        canUndo: isFree && study.subMode === 'explore' && study.tree.turn > 0,
        canRedo: isFree && study.subMode === 'explore' && study.redoMoves.length > 0,
        canEditBoard: isFree && study.subMode === 'setup',
        lockReason
      };
    }

    const isUserTurn = this.tree.nextPlayer === this.userColor;
    let lockReason: string | undefined;

    if (this.controlState === 'GAME_OVER' || this.gameResult !== null) {
      lockReason = '对局已结束';
    } else if (this.controlState === 'AI_THINKING') {
      lockReason = 'AI 思考中';
    } else if (this.controlState === 'AGENT_RUNNING') {
      lockReason = '教练正在思考与分析中...';
    } else if (this.isViewingVariation) {
      lockReason = '正在预览变化图（只读）';
    } else if (!isUserTurn) {
      lockReason = '等待对手落子';
    }

    const canPlayMove =
      (this.controlState === 'USER_PLAYING' || this.controlState === 'AWAITING_HUMAN_INPUT') &&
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
      canRedo: false,
      canEditBoard: false,
      lockReason
    };
  }

  getSnapshot(): SessionStateSnapshot {
    if (this.workspaceMode === 'study' && this.studyCtx) {
      const study = this.studyCtx;
      const suspendedMatch: SuspendedMatchBanner = {
        gameId: this.gameId,
        boardSize: this.tree.boardSize,
        turn: this.tree.turn,
        hasUnsavedChanges: this.hasUnsavedChanges
      };
      const studyState: StudyState = {
        subMode: study.subMode,
        brush: study.brush,
        activePattern: study.activePattern,
        sgfMeta: study.sgfReplay ? buildSgfReplayMeta(study.sgfReplay) : undefined,
        zeroLibertyCoords: findZeroLibertyCoords(study.tree.current.board)
      };
      return {
        workspaceMode: 'study',
        suspendedMatch,
        gameId: 'ephemeral_study',
        boardSize: study.tree.boardSize,
        userColor: study.tree.nextPlayer,
        opponentProfile: this.opponentProfile,
        hasHumanModel: this.hasHumanModel,
        komi: study.komi,
        rules: 'chinese',
        controlState: study.controlState,
        boardMode: this.isViewingVariation ? 'sandbox_variation' : 'study_whiteboard',
        initialStones: study.tree.initialStones,
        initialPlayer: study.tree.initialPlayer,
        turn: study.tree.turn,
        nextPlayer: study.tree.nextPlayer,
        board: study.tree.getBoardClone(),
        lastMove: study.tree.current.move ? { ...study.tree.current.move } : null,
        koPoint: study.tree.current.koPoint,
        captures: { ...study.tree.current.captures },
        hasUnsavedChanges: false,
        gameResult: null,
        annotations: study.annotations.map((a) => ({ ...a })),
        boardSelection: study.boardSelection ? this.cloneBoardSelection(study.boardSelection) : null,
        boardOverlay: study.boardOverlay ? this.cloneBoardOverlay(study.boardOverlay) : null,
        pendingHumanQuestion: study.pendingHumanQuestion
          ? {
              ...study.pendingHumanQuestion,
              options: study.pendingHumanQuestion.options.map((o) => ({ ...o }))
            }
          : null,
        localRegion: null,
        localTrialAllowedPoints: null,
        localTrialBaseTurn: null,
        evaluation: study.evaluation
          ? {
              ...study.evaluation,
              topMoves: study.evaluation.topMoves.map((m) => ({ ...m, pv: [...m.pv] }))
            }
          : null,
        heatmap: this.buildHeatmapSnapshot(),
        studyState,
        permissions: this.getPermissions(),
        chatMessages: study.chatMessages.map((m) => ({ ...m }))
      };
    }

    return {
      workspaceMode: 'match',
      suspendedMatch: null,
      gameId: this.gameId,
      boardSize: this.tree.boardSize,
      userColor: this.userColor,
      opponentProfile: this.opponentProfile,
      hasHumanModel: this.hasHumanModel,
      komi: this.komi,
      rules: 'chinese',
      controlState: this.controlState,
      boardMode: this.boardMode,
      initialStones: this.tree.initialStones,
      initialPlayer: this.tree.initialPlayer,
      turn: this.tree.turn,
      nextPlayer: this.tree.nextPlayer,
      board: this.tree.getBoardClone(),
      lastMove: this.tree.current.move ? { ...this.tree.current.move } : null,
      koPoint: this.tree.current.koPoint,
      captures: { ...this.tree.current.captures },
      hasUnsavedChanges: this.hasUnsavedChanges,
      gameResult: this.gameResult ? { ...this.gameResult } : null,
      annotations: this.annotations.map((a) => ({ ...a })),
      boardSelection: this.boardSelection ? this.cloneBoardSelection(this.boardSelection) : null,
      boardOverlay: this.boardOverlay ? this.cloneBoardOverlay(this.boardOverlay) : null,
      pendingHumanQuestion: this.pendingHumanQuestion
        ? {
            ...this.pendingHumanQuestion,
            options: this.pendingHumanQuestion.options.map((o) => ({ ...o }))
          }
        : null,
      localRegion: this.localRegion ? { ...this.localRegion } : null,
      localTrialAllowedPoints: this.localTrialAllowedPoints
        ? [...this.localTrialAllowedPoints]
        : null,
      localTrialBaseTurn: this.localTrialBaseTurn,
      evaluation: this.evaluation
        ? {
            ...this.evaluation,
            topMoves: this.evaluation.topMoves.map((m) => ({ ...m, pv: [...m.pv] }))
          }
        : null,
      heatmap: this.buildHeatmapSnapshot(),
      studyState: null,
      permissions: this.getPermissions(),
      chatMessages: this.chatMessages.map((m) => ({ ...m }))
    };
  }

  setHasHumanModel(enabled: boolean): void {
    this.hasHumanModel = enabled;
    if (!enabled && this.opponentProfile !== 'superhuman') {
      this.opponentProfile = 'superhuman';
    }
    this.emitState();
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
    const allowMoves =
      ctx.localAllowedPoints && ctx.localAllowedPoints.length > 0
        ? buildBidirectionalAllowMovesFromCoords(ctx.localAllowedPoints, 12)
        : ctx.localRegion
          ? buildBidirectionalAllowMoves(ctx.boardSize, ctx.localRegion, 12)
          : undefined;
    const useHumanSl = this.opponentProfile !== 'superhuman' && this.hasHumanModel;

    const initialStonesTuple =
      ctx.initialStones.length > 0
        ? ctx.initialStones.map((s) => [s.player, s.coord] as ['B' | 'W', string])
        : undefined;
    const initialPlayerOpt =
      ctx.initialStones.length > 0 || ctx.initialPlayer === 'W'
        ? ctx.initialPlayer
        : undefined;

    const result = await this.katagoEngine.analyze({
      id: `ai_${this.gameId}_t${this.tree.turn}_${Date.now()}`,
      boardXSize: ctx.boardSize,
      boardYSize: ctx.boardSize,
      rules: 'chinese',
      komi: this.komi,
      initialStones: initialStonesTuple,
      initialPlayer: initialPlayerOpt,
      moves: ctx.moves.map((m) => [m.player, m.coord]),
      maxVisits: useHumanSl ? 80 : 200,
      includePolicy: useHumanSl ? true : undefined,
      includeOwnership: this.matchHeatmapEnabled ? true : undefined,
      overrideSettings: useHumanSl ? { humanSLProfile: this.opponentProfile } : undefined,
      allowMoves
    });

    this.evaluation = toPositionEvalSummary(result);
    if (result.response.ownership) {
      this.storeHeatmapOwnership(this.tree, this.komi, result.response.ownership);
    }

    const topMove = result.response.moveInfos[0]?.move;
    if (!topMove || topMove.toLowerCase() === 'pass') return 'pass';

    if (useHumanSl && result.response.humanPolicy) {
      let legal = listLegalMoves(ctx.board, ctx.nextPlayer, ctx.prevBoardHashBeforeOpponent);
      if (ctx.localAllowedPoints && ctx.localAllowedPoints.length > 0) {
        const allowedSet = new Set(ctx.localAllowedPoints);
        legal = legal.filter((c) => allowedSet.has(c));
      } else if (ctx.localRegion) {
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
    const initStones = this.tree.initialStones;
    const result = await this.katagoEngine.analyze({
      id: `score_${this.gameId}_t${this.tree.turn}_${Date.now()}`,
      boardXSize: this.tree.boardSize,
      boardYSize: this.tree.boardSize,
      rules: 'chinese',
      komi: this.komi,
      initialStones:
        initStones.length > 0
          ? initStones.map((s) => [s.player, s.coord] as ['B' | 'W', string])
          : undefined,
      initialPlayer:
        initStones.length > 0 || this.tree.initialPlayer === 'W'
          ? this.tree.initialPlayer
          : undefined,
      moves: this.tree.moves.map((m) => [m.player, m.coord]),
      maxVisits: 200,
      includeOwnership: this.matchHeatmapEnabled ? true : undefined
    });
    this.evaluation = toPositionEvalSummary(result);
    if (result.response.ownership) {
      this.storeHeatmapOwnership(this.tree, this.komi, result.response.ownership);
    }
    return scoreLeadToGameResult(result.response.rootInfo.scoreLead);
  }

  private storeHeatmapOwnership(tree: GameTree, komi: number, ownership: number[]): CachedHeatmapEntry {
    const board = tree.current.board;
    const dead = extractDeadStones(board, ownership).map((d) => ({
      coord: d.coord,
      player: d.color,
      ownership: d.ownership
    }));
    const entry: CachedHeatmapEntry = {
      ownership: [...ownership],
      deadStones: dead
    };
    this.heatmapCache.set(this.getHeatmapCacheKey(tree, komi), entry);
    return entry;
  }

  private scheduleHeatmapRefresh(): void {
    if (!this.isActiveHeatmapEnabled() || !this.katagoEngine) return;
    const activeTree = this.getActiveTree();
    const activeKomi = this.getActiveKomi();
    const key = this.getHeatmapCacheKey(activeTree, activeKomi);
    if (this.heatmapCache.has(key)) return;

    // Validate board before calling KataGo (avoid sending 0-liberty edit states)
    const validation = validateInitialBoard(
      activeTree.boardSize,
      boardToInitialStones(activeTree.current.board)
    );
    if (!validation.ok) return;

    const myGen = this.generationId;
    this.heatmapLoading = true;
    this.emitState();

    void this.fetchHeatmapForActiveBoard(myGen).catch(() => {
      if (myGen === this.generationId) {
        this.heatmapLoading = false;
        this.emitState();
      }
    });
  }

  private async fetchHeatmapForActiveBoard(expectedGen: number): Promise<OwnershipReport | null> {
    if (!this.katagoEngine) return null;
    const activeTree = this.getActiveTree();
    const activeKomi = this.getActiveKomi();
    const key = this.getHeatmapCacheKey(activeTree, activeKomi);
    const cached = this.heatmapCache.get(key);
    if (cached) {
      this.heatmapLoading = false;
      return summarizeOwnershipByZone(activeTree.current.board, cached.ownership);
    }

    const validation = validateInitialBoard(
      activeTree.boardSize,
      boardToInitialStones(activeTree.current.board)
    );
    if (!validation.ok) {
      throw new SessionError('ILLEGAL_MOVE', validation.message);
    }

    const initStones = activeTree.initialStones;
    const result = await this.katagoEngine.analyze({
      id: `heatmap_${this.workspaceMode}_t${activeTree.turn}_${Date.now()}`,
      boardXSize: activeTree.boardSize,
      boardYSize: activeTree.boardSize,
      rules: 'chinese',
      komi: activeKomi,
      initialStones:
        initStones.length > 0
          ? initStones.map((s) => [s.player, s.coord] as ['B' | 'W', string])
          : undefined,
      initialPlayer:
        initStones.length > 0 || activeTree.initialPlayer === 'W'
          ? activeTree.initialPlayer
          : undefined,
      moves: activeTree.moves.map((m) => [m.player, m.coord]),
      maxVisits: 120,
      includeOwnership: true
    });

    if (expectedGen !== this.generationId) {
      return null;
    }

    this.heatmapLoading = false;
    const ownership = result.response.ownership;
    if (!ownership || ownership.length !== activeTree.boardSize * activeTree.boardSize) {
      this.emitState();
      return null;
    }

    this.storeHeatmapOwnership(activeTree, activeKomi, ownership);
    this.emitState();
    return summarizeOwnershipByZone(activeTree.current.board, ownership);
  }

  async toggleHeatmap(
    enabled: boolean
  ): Promise<{ snapshot: SessionStateSnapshot; report: OwnershipReport | null }> {
    this.setActiveHeatmapEnabled(enabled);
    if (!enabled) {
      this.heatmapLoading = false;
      this.emitState();
      return { snapshot: this.getSnapshot(), report: null };
    }

    const activeTree = this.getActiveTree();
    const activeKomi = this.getActiveKomi();
    const cached = this.heatmapCache.get(this.getHeatmapCacheKey(activeTree, activeKomi));
    if (cached) {
      this.heatmapLoading = false;
      this.emitState();
      return {
        snapshot: this.getSnapshot(),
        report: summarizeOwnershipByZone(activeTree.current.board, cached.ownership)
      };
    }

    if (!this.katagoEngine) {
      this.heatmapLoading = false;
      this.emitState();
      return { snapshot: this.getSnapshot(), report: null };
    }

    const myGen = this.generationId;
    this.heatmapLoading = true;
    this.emitState();
    try {
      const report = await this.fetchHeatmapForActiveBoard(myGen);
      return { snapshot: this.getSnapshot(), report };
    } catch (err) {
      if (myGen === this.generationId) {
        this.heatmapLoading = false;
        this.setActiveHeatmapEnabled(false);
        this.emitState();
      }
      throw err;
    }
  }

  async predictMoveContinuation(options: {
    requestId: string;
    coord: string;
    maxVisits?: number;
    maxMoves?: number;
  }): Promise<MovePredictionResult> {
    const perms = this.getPermissions();
    if (!perms.canPlayMove) {
      throw new SessionError('BOARD_LOCKED', perms.lockReason ?? '当前状态不可进行走法预测');
    }
    if (this.workspaceMode === 'study' && this.studyCtx?.subMode !== 'explore') {
      throw new SessionError('BOARD_LOCKED', '请切换到自由试下后再使用走法预测');
    }
    if (!this.katagoEngine) {
      throw new SessionError('INTERNAL_ERROR', '当前未配置 KataGo 分析引擎');
    }

    const activeTree = this.getActiveTree();
    const activeKomi = this.getActiveKomi();
    const upperCoord = options.coord.toUpperCase();
    const activeRegion =
      this.workspaceMode === 'match' && this.boardMode === 'local_trial' ? this.localRegion : null;
    const activeAllowedPoints =
      this.workspaceMode === 'match' && this.boardMode === 'local_trial'
        ? this.localTrialAllowedPoints
        : null;

    if (activeAllowedPoints && !activeAllowedPoints.includes(upperCoord)) {
      throw new SessionError('ILLEGAL_MOVE', '局部试炼模式下只能预测选区内的着法');
    } else if (!activeAllowedPoints && activeRegion && !isCoordInRegion(upperCoord, activeTree.boardSize, activeRegion)) {
      throw new SessionError('ILLEGAL_MOVE', '局部试炼模式下只能预测高亮框内的着法');
    }

    const visits = Math.max(10, Math.min(1000, Math.round(options.maxVisits ?? 50)));
    const maxMoves = Math.max(2, Math.min(16, Math.round(options.maxMoves ?? 8)));
    const boardHash = activeTree.current.boardHash;
    const firstPlayer = activeTree.nextPlayer;
    const regionKey = activeRegion
      ? `${activeRegion.minRow},${activeRegion.maxRow},${activeRegion.minCol},${activeRegion.maxCol}`
      : 'full';
    const cacheKey = `${activeTree.boardSize}:${boardHash}:${firstPlayer}:${activeKomi}:${regionKey}:${upperCoord}:${visits}:${maxMoves}`;

    const cached = this.predictionCache.get(cacheKey);
    if (cached) {
      return {
        requestId: options.requestId,
        ...cached,
        moves: cached.moves.map((m) => ({ ...m })),
        cached: true
      };
    }

    // Simulate playing the hovered move on a cloned tree without mutating live/study state
    const simTree = activeTree.clone();
    const applied = simTree.playMove(upperCoord);
    if (!applied.ok) {
      throw new SessionError('ILLEGAL_MOVE', applied.message);
    }

    const initStones = simTree.initialStones;
    const allowMoves =
      activeAllowedPoints && activeAllowedPoints.length > 0
        ? buildBidirectionalAllowMovesFromCoords(activeAllowedPoints, 12)
        : activeRegion
          ? buildBidirectionalAllowMoves(simTree.boardSize, activeRegion, 12)
          : undefined;

    const result = await this.katagoEngine.analyze({
      id: `predict_${this.workspaceMode}_t${activeTree.turn}_${upperCoord}_${Date.now()}`,
      boardXSize: simTree.boardSize,
      boardYSize: simTree.boardSize,
      rules: 'chinese',
      komi: activeKomi,
      initialStones:
        initStones.length > 0
          ? initStones.map((s) => [s.player, s.coord] as ['B' | 'W', string])
          : undefined,
      initialPlayer:
        initStones.length > 0 || simTree.initialPlayer === 'W'
          ? simTree.initialPlayer
          : undefined,
      moves: simTree.moves.map((m) => [m.player, m.coord]),
      maxVisits: visits,
      allowMoves
    });

    const predictedMoves: PredictedMove[] = [{ player: firstPlayer, coord: upperCoord }];
    const topPv = result.response.moveInfos[0]?.pv ?? [];
    for (const rawCoord of topPv) {
      if (predictedMoves.length >= maxMoves) break;
      const lower = rawCoord.toLowerCase();
      if (lower === 'pass') break;
      const normalized = rawCoord.toUpperCase();
      const nextColor = simTree.nextPlayer;
      const stepOutcome = simTree.playMove(normalized);
      if (!stepOutcome.ok) break;
      predictedMoves.push({ player: nextColor, coord: normalized });
    }

    const payload: Omit<MovePredictionResult, 'requestId' | 'cached'> = {
      coord: upperCoord,
      boardHash,
      nextPlayer: firstPlayer,
      visits,
      moves: predictedMoves,
      blackWinrate: result.response.rootInfo.winrate,
      blackScoreLead: result.response.rootInfo.scoreLead
    };

    this.predictionCache.set(cacheKey, payload);
    if (this.predictionCache.size > 200) {
      const oldestKey = this.predictionCache.keys().next().value;
      if (oldestKey) this.predictionCache.delete(oldestKey);
    }

    return {
      requestId: options.requestId,
      ...payload,
      moves: payload.moves.map((m) => ({ ...m })),
      cached: false
    };
  }

  private cloneBoardSelection(sel: BoardSelection): BoardSelection {
    return {
      targetGroupCoords: [...sel.targetGroupCoords],
      targetGroupIds: [...sel.targetGroupIds],
      allowedPoints: [...sel.allowedPoints],
      assumedSafeGroupIds: [...sel.assumedSafeGroupIds],
      assumedSafeCoords: [...sel.assumedSafeCoords],
      patchStones: sel.patchStones.map((s) => ({ ...s }))
    };
  }

  private cloneBoardOverlay(overlay: BoardOverlay): BoardOverlay {
    return {
      annotations: overlay.annotations.map((a) => ({ ...a })),
      highlightedPoints: [...overlay.highlightedPoints],
      highlightedGroupCoords: [...overlay.highlightedGroupCoords],
      ghostStones: overlay.ghostStones.map((s) => ({ ...s })),
      ...(overlay.caption ? { caption: overlay.caption } : {})
    };
  }

  private normalizeBoardSelection(raw: BoardSelection | null): BoardSelection | null {
    if (!raw) return null;
    const tree = this.getActiveTree();
    const boardSize = tree.boardSize;
    const model = buildBoardModel(tree.current.board);

    const resolveGroupCoordsAndIds = (
      inputCoords: string[],
      inputIds: string[]
    ): { coords: string[]; ids: string[] } => {
      const matchedGroups = new Map<string, string[]>();
      for (const rawId of inputIds) {
        const g = model.groups.find((grp) => grp.id === rawId);
        if (g) matchedGroups.set(g.id, g.stones);
      }
      for (const rawCoord of inputCoords) {
        const upper = rawCoord.toUpperCase();
        if (!gtpToPoint(upper, boardSize)) continue;
        const g = model.groups.find((grp) => grp.stones.includes(upper));
        if (g) matchedGroups.set(g.id, g.stones);
      }
      const ids = [...matchedGroups.keys()].sort();
      const coordSet = new Set<string>();
      for (const stones of matchedGroups.values()) {
        for (const c of stones) coordSet.add(c);
      }
      return { coords: [...coordSet].sort(), ids };
    };

    const target = resolveGroupCoordsAndIds(raw.targetGroupCoords ?? [], raw.targetGroupIds ?? []);
    const safe = resolveGroupCoordsAndIds(
      raw.assumedSafeCoords ?? [],
      raw.assumedSafeGroupIds ?? []
    );

    const allowedSet = new Set<string>();
    for (const c of raw.allowedPoints ?? []) {
      const upper = c.toUpperCase();
      if (gtpToPoint(upper, boardSize)) allowedSet.add(upper);
    }

    const patchMap = new Map<string, StoneColor>();
    for (const ps of raw.patchStones ?? []) {
      const upper = ps.coord.toUpperCase();
      if (gtpToPoint(upper, boardSize)) {
        patchMap.set(upper, ps.player);
      }
    }
    const patchStones: InitialStone[] = [...patchMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([coord, player]) => ({ player, coord }));

    const isEmpty =
      target.coords.length === 0 &&
      allowedSet.size === 0 &&
      safe.coords.length === 0 &&
      patchStones.length === 0;
    if (isEmpty) return null;

    return {
      targetGroupCoords: target.coords,
      targetGroupIds: target.ids,
      allowedPoints: [...allowedSet].sort(),
      assumedSafeGroupIds: safe.ids,
      assumedSafeCoords: safe.coords,
      patchStones
    };
  }

  private emitState(): void {
    const activeHash = this.getActiveBoardHash();
    const currentSig = `${this.workspaceMode}:${activeHash}`;
    if (this.lastEmittedBoardSignature && currentSig !== this.lastEmittedBoardSignature) {
      // Stale guard: board stones or workspace changed -> invalidate any pending HITL question & stale overlay
      if (this.workspaceMode === 'study' && this.studyCtx) {
        if (
          this.studyCtx.pendingHumanQuestion &&
          this.studyCtx.pendingHumanQuestion.boardHash !== activeHash
        ) {
          this.studyCtx.pendingHumanQuestion = null;
          if (this.studyCtx.controlState === 'AWAITING_HUMAN_INPUT') {
            this.studyCtx.controlState = 'FREE_STUDY';
          }
          this.studyCtx.boardOverlay = null;
        }
        if (this.studyCtx.boardSelection) {
          this.studyCtx.boardSelection = this.normalizeBoardSelection(this.studyCtx.boardSelection);
        }
      } else {
        if (this.pendingHumanQuestion && this.pendingHumanQuestion.boardHash !== activeHash) {
          this.pendingHumanQuestion = null;
          if (this.controlState === 'AWAITING_HUMAN_INPUT') {
            this.controlState = this.gameResult !== null ? 'GAME_OVER' : 'USER_PLAYING';
          }
          this.boardOverlay = null;
        }
        if (this.boardSelection) {
          this.boardSelection = this.normalizeBoardSelection(this.boardSelection);
        }
      }
      this.emit('boardMutated', {
        workspaceMode: this.workspaceMode,
        boardHash: activeHash
      });
    }
    this.lastEmittedBoardSignature = currentSig;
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

    if (this.workspaceMode === 'study' && this.studyCtx) {
      const outcome = this.studyCtx.tree.playMove(coord);
      if (!outcome.ok) {
        throw new SessionError('ILLEGAL_MOVE', outcome.message);
      }
      const nextRedo = this.studyCtx.redoMoves[this.studyCtx.redoMoves.length - 1];
      if (nextRedo && nextRedo.coord.toUpperCase() === coord.toUpperCase()) {
        this.studyCtx.redoMoves.pop();
      } else {
        this.studyCtx.redoMoves = [];
      }
      if (this.studyCtx.sgfReplay) {
        const currNode = getNodeAtPath(
          this.studyCtx.sgfReplay.doc.root,
          this.studyCtx.sgfReplay.path
        );
        const playedPlayer = outcome.node.move?.player;
        const matchIdx = currNode.children.findIndex(
          (c) =>
            c.move &&
            c.move.player === playedPlayer &&
            c.move.coord.toUpperCase() === coord.toUpperCase()
        );
        if (matchIdx >= 0) {
          this.studyCtx.sgfReplay.path.push(matchIdx);
          const nextNode = currNode.children[matchIdx];
          this.studyCtx.annotations = nextNode.annotations
            ? nextNode.annotations.map((a) => ({ ...a }))
            : [];
        } else {
          this.studyCtx.sgfReplay = undefined;
          this.studyCtx.annotations = [];
        }
      } else {
        this.studyCtx.annotations = [];
      }
      this.studyCtx.evaluation = null;
      this.emitState();
      this.scheduleHeatmapRefresh();
      return this.getSnapshot();
    }

    if (this.boardMode === 'local_trial') {
      const upperCoord = coord.toUpperCase();
      if (this.localTrialAllowedPoints && !this.localTrialAllowedPoints.includes(upperCoord)) {
        throw new SessionError('ILLEGAL_MOVE', '局部试炼模式下只能在所选空点范围内落子');
      } else if (
        !this.localTrialAllowedPoints &&
        this.localRegion &&
        !isCoordInRegion(upperCoord, this.tree.boardSize, this.localRegion)
      ) {
        throw new SessionError('ILLEGAL_MOVE', '局部试炼模式下只能在高亮框内落子');
      }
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

    if (this.workspaceMode === 'study' && this.studyCtx) {
      const outcome = this.studyCtx.tree.playMove('pass');
      if (!outcome.ok) {
        throw new SessionError('ILLEGAL_MOVE', outcome.message);
      }
      const nextRedo = this.studyCtx.redoMoves[this.studyCtx.redoMoves.length - 1];
      if (nextRedo && nextRedo.coord === 'pass') {
        this.studyCtx.redoMoves.pop();
      } else {
        this.studyCtx.redoMoves = [];
      }
      this.studyCtx.annotations = [];
      this.studyCtx.evaluation = null;
      this.emitState();
      this.scheduleHeatmapRefresh();
      return this.getSnapshot();
    }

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

    if (this.workspaceMode === 'study' && this.studyCtx) {
      const undoneMove = this.studyCtx.tree.current.move;
      const ok = this.studyCtx.tree.rollback(1);
      if (!ok) {
        throw new SessionError('CANNOT_UNDO', '回退失败');
      }
      let poppedBranchIdx: number | undefined;
      if (this.studyCtx.sgfReplay && this.studyCtx.sgfReplay.path.length > 0) {
        poppedBranchIdx = this.studyCtx.sgfReplay.path.pop();
        const currNode = getNodeAtPath(
          this.studyCtx.sgfReplay.doc.root,
          this.studyCtx.sgfReplay.path
        );
        this.studyCtx.annotations = currNode.annotations
          ? currNode.annotations.map((a) => ({ ...a }))
          : [];
      } else {
        this.studyCtx.annotations = [];
      }
      if (undoneMove) {
        this.studyCtx.redoMoves.push({
          coord: undoneMove.coord,
          timestamp: undoneMove.timestamp,
          sgfBranchIndex: poppedBranchIdx
        });
      }
      this.studyCtx.evaluation = null;
      this.emitState();
      this.scheduleHeatmapRefresh();
      return this.getSnapshot();
    }

    const ok = this.tree.rollback(2);
    if (!ok) {
      throw new SessionError('CANNOT_UNDO', '悔棋失败');
    }

    this.annotations = [];
    this.hasUnsavedChanges = true;
    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  userRedo(): SessionStateSnapshot {
    const perms = this.getPermissions();
    if (!perms.canPlayMove) {
      throw new SessionError('BOARD_LOCKED', perms.lockReason ?? '当前棋盘已锁定，无法前进一手');
    }
    if (this.workspaceMode !== 'study' || !this.studyCtx || !perms.canRedo) {
      throw new SessionError('CANNOT_REDO', '当前没有可前进的着法');
    }

    const study = this.studyCtx;
    const entry = study.redoMoves.pop();
    if (!entry) {
      throw new SessionError('CANNOT_REDO', '当前没有可前进的着法');
    }

    const outcome = study.tree.playMove(entry.coord, entry.timestamp);
    if (!outcome.ok) {
      study.redoMoves = [];
      throw new SessionError('ILLEGAL_MOVE', outcome.message);
    }

    if (study.sgfReplay) {
      const currNode = getNodeAtPath(study.sgfReplay.doc.root, study.sgfReplay.path);
      const playedPlayer = outcome.node.move?.player;
      let matchIdx = -1;
      if (
        typeof entry.sgfBranchIndex === 'number' &&
        currNode.children[entry.sgfBranchIndex]?.move?.coord.toUpperCase() ===
          entry.coord.toUpperCase() &&
        currNode.children[entry.sgfBranchIndex]?.move?.player === playedPlayer
      ) {
        matchIdx = entry.sgfBranchIndex;
      } else {
        matchIdx = currNode.children.findIndex(
          (c) =>
            c.move &&
            c.move.player === playedPlayer &&
            c.move.coord.toUpperCase() === entry.coord.toUpperCase()
        );
      }
      if (matchIdx >= 0) {
        study.sgfReplay.path.push(matchIdx);
        const nextNode = currNode.children[matchIdx];
        study.annotations = nextNode.annotations
          ? nextNode.annotations.map((a) => ({ ...a }))
          : [];
      } else {
        study.sgfReplay = undefined;
        study.annotations = [];
      }
    } else {
      study.annotations = [];
    }

    study.evaluation = null;
    this.emitState();
    this.scheduleHeatmapRefresh();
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
        initialStones: this.tree.initialStones,
        initialPlayer: this.tree.initialPlayer,
        moves: this.tree.moves.map((m) => ({ player: m.player, coord: m.coord })),
        nextPlayer: aiColor,
        board: this.tree.getBoardClone(),
        prevBoardHashBeforeOpponent: this.tree.getPrevBoardHashBeforeOpponent(),
        localRegion: this.boardMode === 'local_trial' ? this.localRegion : null,
        localAllowedPoints:
          this.boardMode === 'local_trial' ? this.localTrialAllowedPoints : null
      });
    } catch (err) {
      if (myGen !== this.generationId) return;
      throw err;
    }

    // Discard stale AI response if a new game, load game, or study switch occurred while thinking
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
    this.scheduleHeatmapRefresh();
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
  // Save / New Game / Load Game Lifecycle (Match Slot Only)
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

    const initStones = this.tree.initialStones;
    const file: SavedGameFile = {
      version: 1,
      meta,
      ...(initStones.length > 0 ? { initialStones: initStones } : {}),
      ...(initStones.length > 0 || this.tree.initialPlayer !== 'B'
        ? { initialPlayer: this.tree.initialPlayer }
        : {}),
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
    this.workspaceMode = 'match';
    this.studyCtx = null;
    this.matchHeatmapEnabled = false;
    this.heatmapLoading = false;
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
    this.tree = new GameTree(options.boardSize, {
      initialStones: options.initialStones,
      initialPlayer: options.initialPlayer
    });
    this.boardMode = 'normal_play';
    this.isViewingVariation = false;
    this.gameResult = null;
    this.annotations = [];
    this.boardSelection = null;
    this.boardOverlay = null;
    this.pendingHumanQuestion = null;
    this.localRegion = null;
    this.localTrialAllowedPoints = null;
    this.localTrialBaseTurn = null;
    this.evaluation = null;
    this.cachedTurnEvals.clear();
    this.chatMessages = [];
    this.hasUnsavedChanges = false;
    this.controlState = this.tree.nextPlayer === this.userColor ? 'USER_PLAYING' : 'AI_THINKING';
    this.emitState();

    if (this.controlState === 'AI_THINKING') {
      await this.triggerAiTurn();
    } else {
      this.scheduleHeatmapRefresh();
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
    this.workspaceMode = 'match';
    this.studyCtx = null;
    this.matchHeatmapEnabled = false;
    this.heatmapLoading = false;
    this.gameId = saved.meta.gameId;
    this.createdAt = saved.meta.createdAt;
    this.userColor = saved.meta.userColor;
    const savedProfile = saved.meta.opponentProfile ?? 'superhuman';
    this.opponentProfile =
      savedProfile !== 'superhuman' && !this.hasHumanModel ? 'superhuman' : savedProfile;
    this.komi = saved.meta.komi;
    this.tree = GameTree.fromMoves(saved.meta.boardSize, saved.moves, {
      initialStones: saved.initialStones,
      initialPlayer: saved.initialPlayer
    });
    this.chatMessages = saved.chatMessages.map((m) => ({ ...m }));
    this.boardSelection = null;
    this.boardOverlay = null;
    this.pendingHumanQuestion = null;
    this.boardMode = 'normal_play';
    this.isViewingVariation = false;
    this.annotations = [];
    this.boardSelection = null;
    this.boardOverlay = null;
    this.pendingHumanQuestion = null;
    this.localRegion = null;
    this.localTrialAllowedPoints = null;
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
      this.scheduleHeatmapRefresh();
      return this.getSnapshot();
    }

    this.gameResult = null;
    if (this.tree.nextPlayer === this.userColor) {
      this.controlState = 'USER_PLAYING';
      this.emitState();
      this.scheduleHeatmapRefresh();
    } else {
      this.controlState = 'AI_THINKING';
      this.emitState();
      await this.triggerAiTurn();
    }
    return this.getSnapshot();
  }

  // =========================================================================
  // Scheme B: Ephemeral Study Whiteboard & Suspended Match Lifecycle
  // =========================================================================

  enterStudyMode(options: EnterStudyOptions = {}): SessionStateSnapshot {
    if (this.workspaceMode === 'match' && this.controlState === 'AI_THINKING') {
      throw new SessionError('BOARD_LOCKED', 'AI 正在落子思考中，请稍候再切到白板');
    }

    this.generationId++;
    this.isViewingVariation = false;

    const carriedMessages: ChatMessage[] = [];
    if (this.workspaceMode === 'match') {
      // If triggered by Agent tool during match chat, migrate the latest user prompt
      // to ephemeral study chat so the suspended match chat stays completely clean.
      if (options.fromAgent && this.controlState === 'AGENT_RUNNING') {
        const last = this.chatMessages[this.chatMessages.length - 1];
        if (last && last.role === 'user') {
          carriedMessages.push(this.chatMessages.pop()!);
          this.hasUnsavedChanges = this.hadUnsavedBeforeLastUserChat;
        }
      }
      // Freeze suspended match in a clean resting state
      if (this.gameResult !== null) {
        this.controlState = 'GAME_OVER';
      } else if (this.tree.nextPlayer === this.userColor) {
        this.controlState = 'USER_PLAYING';
      }
    } else if (this.studyCtx && options.fromAgent) {
      carriedMessages.push(...this.studyCtx.chatMessages);
    }

    const boardSize: BoardSize = options.copyFromMatch
      ? this.tree.boardSize
      : (options.boardSize ?? this.studyCtx?.tree.boardSize ?? this.tree.boardSize);

    const initialStones: InitialStone[] = options.copyFromMatch
      ? boardToInitialStones(this.tree.current.board)
      : (options.initialStones ?? []);

    const initialPlayer: StoneColor = options.copyFromMatch
      ? this.tree.nextPlayer
      : (options.initialPlayer ?? 'B');

    const komi = options.copyFromMatch ? this.komi : (options.komi ?? 7.5);
    const subMode: StudySubMode =
      options.subMode ?? (options.copyFromMatch || initialStones.length > 0 ? 'explore' : 'setup');

    let studyTree: GameTree;
    if (options.copyFromMatch && subMode !== 'setup') {
      studyTree = this.tree.clone();
    } else {
      const allowZero = !options.initialStones || options.initialStones.length === 0;
      try {
        studyTree = new GameTree(boardSize, {
          initialStones,
          initialPlayer,
          allowZeroLibertySetup: allowZero
        });
      } catch (err) {
        throw new SessionError(
          'ILLEGAL_MOVE',
          err instanceof Error ? err.message : '初始摆子局面不合法'
        );
      }
    }

    this.studyCtx = {
      tree: studyTree,
      komi,
      subMode,
      brush: 'B',
      controlState: options.fromAgent ? 'AGENT_RUNNING' : 'FREE_STUDY',
      annotations: (options.annotations ?? []).map((a) => ({ ...a })),
      boardSelection: null,
      boardOverlay: null,
      pendingHumanQuestion: null,
      evaluation: null,
      cachedTurnEvals: new Map(),
      chatMessages: carriedMessages,
      heatmapEnabled: false,
      redoMoves: []
    };
    this.workspaceMode = 'study';
    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  returnToMatch(): SessionStateSnapshot {
    if (this.workspaceMode === 'match') {
      return this.getSnapshot();
    }
    this.generationId++;
    this.studyCtx = null;
    this.workspaceMode = 'match';
    this.isViewingVariation = false;
    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  private assertInStudy(requireFree = true): EphemeralStudyContext {
    if (this.workspaceMode !== 'study' || !this.studyCtx) {
      throw new SessionError('BOARD_LOCKED', '当前未处于摆棋白板模式');
    }
    if (
      requireFree &&
      this.studyCtx.controlState !== 'FREE_STUDY' &&
      this.studyCtx.controlState !== 'AWAITING_HUMAN_INPUT'
    ) {
      throw new SessionError('BOARD_LOCKED', '教练正在思考与分析中，请稍候再编辑');
    }
    return this.studyCtx;
  }

  studySetSubMode(subMode: StudySubMode): SessionStateSnapshot {
    const study = this.assertInStudy(true);
    if (subMode === study.subMode) return this.getSnapshot();

    if (subMode === 'explore') {
      const stones = boardToInitialStones(study.tree.current.board);
      const validated = validateInitialBoard(study.tree.boardSize, stones);
      if (!validated.ok) {
        throw new SessionError('ILLEGAL_MOVE', validated.message);
      }
    } else if (subMode === 'setup') {
      if (study.tree.turn > 0) {
        // Freeze explored moves into editable base stones
        const stones = boardToInitialStones(study.tree.current.board);
        study.tree = new GameTree(study.tree.boardSize, {
          initialStones: stones,
          initialPlayer: study.tree.nextPlayer,
          allowZeroLibertySetup: true
        });
        study.cachedTurnEvals.clear();
        study.sgfReplay = undefined;
      }
      study.redoMoves = [];
    }

    study.subMode = subMode;
    this.emitState();
    return this.getSnapshot();
  }

  /**
   * Remove all 0-liberty stones currently on the study whiteboard in a single pass.
   * Removing zero-liberty stones only increases liberties of remaining groups, so the
   * resulting board is guaranteed to satisfy `validateInitialBoard`.
   */
  studyRemoveZeroLibertyStones(options?: {
    switchToExplore?: boolean;
  }): SessionStateSnapshot {
    const study = this.assertInStudy(true);
    const deadCoords = findZeroLibertyCoords(study.tree.current.board);

    if (deadCoords.length > 0) {
      const board = study.tree.getBoardClone();
      for (const coord of deadCoords) {
        const pt = gtpToPoint(coord, study.tree.boardSize);
        if (pt) {
          board[pt.row][pt.col] = null;
        }
      }
      const nextStones = boardToInitialStones(board);
      study.tree = new GameTree(study.tree.boardSize, {
        initialStones: nextStones,
        initialPlayer: study.tree.nextPlayer,
        allowZeroLibertySetup: false
      });
      study.annotations = [];
      study.evaluation = null;
      study.cachedTurnEvals.clear();
      study.activePattern = undefined;
      study.sgfReplay = undefined;
      study.redoMoves = [];
    }

    if (options?.switchToExplore) {
      study.subMode = 'explore';
    }

    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  studySetBrush(brush: StudyBrush): SessionStateSnapshot {
    const study = this.assertInStudy(true);
    if (study.subMode !== 'setup' && study.tree.turn > 0) {
      const stones = boardToInitialStones(study.tree.current.board);
      study.tree = new GameTree(study.tree.boardSize, {
        initialStones: stones,
        initialPlayer: study.tree.nextPlayer,
        allowZeroLibertySetup: true
      });
      study.cachedTurnEvals.clear();
    }
    study.subMode = 'setup';
    study.brush = brush;
    study.sgfReplay = undefined;
    study.redoMoves = [];
    this.emitState();
    return this.getSnapshot();
  }

  studyEditStone(
    coord: string,
    action?: 'B' | 'W' | 'erase' | 'toggle'
  ): SessionStateSnapshot {
    const study = this.assertInStudy(true);
    const upper = coord.toUpperCase();
    const pt = gtpToPoint(upper, study.tree.boardSize);
    if (!pt) {
      throw new SessionError('ILLEGAL_MOVE', `无效坐标：${coord}`);
    }

    const board = study.tree.getBoardClone();
    const existing = board[pt.row][pt.col];
    const mode = action ?? study.brush;

    if (mode === 'erase') {
      board[pt.row][pt.col] = null;
    } else if (mode === 'toggle') {
      if (study.brush === 'erase') {
        board[pt.row][pt.col] = null;
      } else {
        board[pt.row][pt.col] = existing === study.brush ? null : study.brush;
      }
    } else {
      // Explicit 'B' or 'W': clicking same color toggles off for smooth whiteboard editing
      board[pt.row][pt.col] = existing === mode ? null : mode;
    }

    const nextStones = boardToInitialStones(board);
    study.tree = new GameTree(study.tree.boardSize, {
      initialStones: nextStones,
      initialPlayer: study.tree.nextPlayer,
      allowZeroLibertySetup: true
    });
    study.subMode = 'setup';
    study.annotations = [];
    study.evaluation = null;
    study.cachedTurnEvals.clear();
    study.activePattern = undefined;
    study.sgfReplay = undefined;
    study.redoMoves = [];
    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  studySetNextPlayer(player: StoneColor): SessionStateSnapshot {
    const study = this.assertInStudy(true);
    study.tree.setNextPlayer(player);
    study.redoMoves = [];
    study.evaluation = null;
    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  studyClear(boardSize?: BoardSize): SessionStateSnapshot {
    const study = this.assertInStudy(true);
    const size = boardSize ?? study.tree.boardSize;
    study.tree = new GameTree(size, { allowZeroLibertySetup: true });
    study.subMode = 'setup';
    study.annotations = [];
    study.evaluation = null;
    study.cachedTurnEvals.clear();
    study.activePattern = undefined;
    study.sgfReplay = undefined;
    study.redoMoves = [];
    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  studyResetToBase(): SessionStateSnapshot {
    const study = this.assertInStudy(true);
    if (study.sgfReplay) {
      study.sgfReplay.path = [];
      const rebuilt = buildGameTreeFromSgfPath(study.sgfReplay.doc, []);
      study.tree = rebuilt.tree;
      study.annotations = rebuilt.annotations;
      study.redoMoves = [];
    } else {
      const existingMoves = study.tree.moves;
      for (let i = existingMoves.length - 1; i >= 0; i--) {
        study.redoMoves.push({
          coord: existingMoves[i].coord,
          timestamp: existingMoves[i].timestamp
        });
      }
      study.tree.resetToBase();
      study.annotations = [];
    }
    study.evaluation = null;
    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  studySetupPosition(options: {
    boardSize?: BoardSize;
    initialStones: InitialStone[];
    initialPlayer?: StoneColor;
    komi?: number;
    annotations?: BoardAnnotation[];
    subMode?: StudySubMode;
    fromAgent?: boolean;
  }): SessionStateSnapshot {
    const boardSize = options.boardSize ?? this.getActiveTree().boardSize;
    const validated = validateInitialBoard(boardSize, options.initialStones);
    if (!validated.ok) {
      throw new SessionError('ILLEGAL_MOVE', validated.message);
    }

    return this.enterStudyMode({
      boardSize,
      initialStones: validated.normalizedStones,
      initialPlayer: options.initialPlayer ?? 'B',
      komi: options.komi ?? 7.5,
      annotations: options.annotations,
      subMode: options.subMode ?? 'explore',
      fromAgent: options.fromAgent
    });
  }

  /**
   * Incremental patch on the study whiteboard (adds/removes stones and/or changes nextPlayer)
   * without rewriting all stones from scratch. Automatically copies current match into study if needed.
   */
  studyPatchPosition(options: {
    addStones?: InitialStone[];
    removeCoords?: string[];
    nextPlayer?: StoneColor;
    annotations?: BoardAnnotation[];
    fromAgent?: boolean;
  }): SessionStateSnapshot {
    if (this.workspaceMode !== 'study' || !this.studyCtx) {
      this.enterStudyMode({
        copyFromMatch: true,
        subMode: 'explore',
        fromAgent: options.fromAgent
      });
    }
    const study = this.assertInStudy(!options.fromAgent);
    const boardSize = study.tree.boardSize;

    const stoneMap = new Map<string, StoneColor>();
    for (const s of boardToInitialStones(study.tree.current.board)) {
      stoneMap.set(s.coord.toUpperCase(), s.player);
    }

    for (const rawCoord of options.removeCoords ?? []) {
      const coord = rawCoord.toUpperCase();
      if (!gtpToPoint(coord, boardSize)) {
        throw new SessionError(
          'ILLEGAL_MOVE',
          `删除坐标 ${rawCoord} 超出 ${boardSize}×${boardSize} 棋盘范围`
        );
      }
      stoneMap.delete(coord);
    }

    for (const item of options.addStones ?? []) {
      const coord = item.coord.toUpperCase();
      if (!gtpToPoint(coord, boardSize)) {
        throw new SessionError(
          'ILLEGAL_MOVE',
          `添加棋子坐标 ${item.coord} 超出 ${boardSize}×${boardSize} 棋盘范围`
        );
      }
      stoneMap.set(coord, item.player);
    }

    const nextStones: InitialStone[] = [...stoneMap.entries()].map(([coord, player]) => ({
      player,
      coord
    }));
    const validated = validateInitialBoard(boardSize, nextStones);
    if (!validated.ok) {
      throw new SessionError('ILLEGAL_MOVE', validated.message);
    }

    const nextPlayer = options.nextPlayer ?? study.tree.nextPlayer;
    study.tree = new GameTree(boardSize, {
      initialStones: validated.normalizedStones,
      initialPlayer: nextPlayer
    });
    study.subMode = 'explore';
    study.sgfReplay = undefined;
    study.activePattern = undefined;
    study.redoMoves = [];
    study.evaluation = null;
    if (options.annotations) {
      study.annotations = options.annotations.map((a) => ({ ...a }));
    } else {
      study.annotations = [];
    }
    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  importSgfToStudy(
    sgfContent: string,
    fromAgent = false
  ): { snapshot: SessionStateSnapshot; meta: SgfReplayMeta } {
    let doc;
    try {
      doc = parseSgf(sgfContent);
    } catch (err) {
      if (err instanceof SgfParseError) {
        throw new SessionError('ILLEGAL_MOVE', err.message);
      }
      throw new SessionError('ILLEGAL_MOVE', err instanceof Error ? err.message : String(err));
    }

    const sgfReplay = buildSgfReplayState(doc);
    const rebuilt = buildGameTreeFromSgfPath(doc, []);

    this.enterStudyMode({
      boardSize: doc.info.boardSize,
      initialStones: rebuilt.tree.initialStones,
      initialPlayer: rebuilt.tree.initialPlayer,
      komi: doc.info.komi,
      annotations: rebuilt.annotations,
      subMode: 'explore',
      fromAgent
    });

    if (this.studyCtx) {
      this.studyCtx.tree = rebuilt.tree;
      this.studyCtx.sgfReplay = sgfReplay;
      this.studyCtx.annotations = rebuilt.annotations;
    }

    const snapshot = this.getSnapshot();
    return {
      snapshot,
      meta: buildSgfReplayMeta(sgfReplay)
    };
  }

  studyLoadPattern(
    pattern: PatternRecord,
    fromAgent = false,
    options?: { includeMoves?: boolean }
  ): { snapshot: SessionStateSnapshot; meta: SgfReplayMeta; pattern: PatternSummary } {
    const { meta } = this.importSgfToStudy(pattern.clean_sgf, fromAgent);
    const summary = toPatternSummary(pattern);
    if (this.studyCtx) {
      this.studyCtx.activePattern = summary;
      if (options?.includeMoves === false) {
        this.studyCtx.sgfReplay = undefined;
      }
    }
    this.emitState();
    return {
      snapshot: this.getSnapshot(),
      meta: options?.includeMoves === false
        ? { ...meta, hasBranches: false, totalSteps: 0, branches: [] }
        : meta,
      pattern: summary
    };
  }

  /**
   * Direct KataGo best-move execution for the `/next` slash command (bypasses LLM completely).
   * Works in both match mode (plays user's move then triggers AI reply) and study mode (plays 1 ply).
   */
  async playBestMoveViaKataGo(): Promise<{
    workspaceMode: WorkspaceMode;
    playedPlayer: StoneColor;
    playedCoord: MoveCoord;
    aiReplyCoord?: MoveCoord;
    turn: number;
  }> {
    if (this.workspaceMode === 'study' && this.studyCtx) {
      if (this.studyCtx.controlState !== 'FREE_STUDY') {
        throw new SessionError('BOARD_LOCKED', '当前白板正在忙碌，无法执行 /next');
      }
      if (this.studyCtx.subMode === 'setup') {
        this.studySetSubMode('explore');
      }
      const tree = this.studyCtx.tree;
      const playedPlayer = tree.nextPlayer;
      const coord = await this.selectBestMoveForCurrentBoard(tree, this.studyCtx.komi, null);
      const afterSnap =
        coord === 'pass' ? await this.userPass() : await this.userPlayMove(coord);
      return {
        workspaceMode: 'study',
        playedPlayer,
        playedCoord: coord,
        turn: afterSnap.turn
      };
    }

    this.assertCanUserOperateBoard();
    const playedPlayer = this.tree.nextPlayer;
    const turnBefore = this.tree.turn;
    const coord = await this.selectBestMoveForCurrentBoard(
      this.tree,
      this.komi,
      this.localRegion,
      this.localTrialAllowedPoints
    );
    const afterSnap =
      coord === 'pass' ? await this.userPass() : await this.userPlayMove(coord);
    const aiReplyCoord =
      afterSnap.turn >= turnBefore + 2 ? afterSnap.lastMove?.coord : undefined;
    return {
      workspaceMode: 'match',
      playedPlayer,
      playedCoord: coord,
      aiReplyCoord,
      turn: afterSnap.turn
    };
  }

  private async selectBestMoveForCurrentBoard(
    tree: GameTree,
    komi: number,
    localRegion: LocalRegion | null,
    localAllowedPoints: string[] | null = null
  ): Promise<MoveCoord> {
    const ctx: AiMoveContext = {
      boardSize: tree.boardSize,
      initialStones: tree.initialStones,
      initialPlayer: tree.initialPlayer,
      moves: tree.moves.map((m) => ({ player: m.player, coord: m.coord })),
      nextPlayer: tree.nextPlayer,
      board: tree.getBoardClone(),
      prevBoardHashBeforeOpponent: tree.getPrevBoardHashBeforeOpponent(),
      localRegion,
      localAllowedPoints
    };

    if (!this.katagoEngine) {
      return defaultM1AiMoveProvider(ctx);
    }

    const allowMoves =
      localAllowedPoints && localAllowedPoints.length > 0
        ? buildBidirectionalAllowMovesFromCoords(localAllowedPoints, 12)
        : localRegion
          ? buildBidirectionalAllowMoves(tree.boardSize, localRegion, 12)
          : undefined;
    const initialStonesTuple =
      ctx.initialStones.length > 0
        ? ctx.initialStones.map((s) => [s.player, s.coord] as ['B' | 'W', string])
        : undefined;
    const initialPlayerOpt =
      ctx.initialStones.length > 0 || ctx.initialPlayer === 'W'
        ? ctx.initialPlayer
        : undefined;

    const result = await this.katagoEngine.analyze({
      id: `slash_next_${this.gameId}_t${tree.turn}_${Date.now()}`,
      boardXSize: tree.boardSize,
      boardYSize: tree.boardSize,
      rules: 'chinese',
      komi,
      initialStones: initialStonesTuple,
      initialPlayer: initialPlayerOpt,
      moves: ctx.moves.map((m) => [m.player, m.coord]),
      maxVisits: 160,
      allowMoves
    });

    const topMove = result.response.moveInfos[0]?.move;
    if (!topMove || topMove.toLowerCase() === 'pass') return 'pass';
    return topMove.toUpperCase();
  }

  sgfStep(options: { step?: number; delta?: number }): SessionStateSnapshot {
    const study = this.assertInStudy(true);
    if (!study.sgfReplay) {
      throw new SessionError('NOT_FOUND', '当前白板未加载 SGF 棋谱');
    }

    const { doc, path } = study.sgfReplay;
    let targetStep = path.length;
    if (typeof options.step === 'number') {
      targetStep = Math.max(0, options.step);
    } else if (typeof options.delta === 'number') {
      targetStep = Math.max(0, path.length + options.delta);
    }

    let nextPath = [...path];
    if (targetStep < nextPath.length) {
      nextPath = nextPath.slice(0, targetStep);
    } else if (targetStep > nextPath.length) {
      let curr = getNodeAtPath(doc.root, nextPath);
      while (nextPath.length < targetStep && curr.children.length > 0) {
        nextPath.push(0);
        curr = curr.children[0];
      }
    }

    study.sgfReplay.path = nextPath;
    const rebuilt = buildGameTreeFromSgfPath(doc, nextPath);
    study.tree = rebuilt.tree;
    study.annotations = rebuilt.annotations;
    study.redoMoves = [];
    study.evaluation = null;
    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  sgfSelectBranch(branchIndex: number): SessionStateSnapshot {
    const study = this.assertInStudy(true);
    if (!study.sgfReplay) {
      throw new SessionError('NOT_FOUND', '当前白板未加载 SGF 棋谱');
    }

    const { doc, path } = study.sgfReplay;
    const curr = getNodeAtPath(doc.root, path);
    if (branchIndex < 0 || branchIndex >= curr.children.length) {
      throw new SessionError('NOT_FOUND', `分支 ${branchIndex} 不存在`);
    }

    const nextPath = [...path, branchIndex];
    study.sgfReplay.path = nextPath;
    const rebuilt = buildGameTreeFromSgfPath(doc, nextPath);
    study.tree = rebuilt.tree;
    study.annotations = rebuilt.annotations;
    study.redoMoves = [];
    study.evaluation = null;
    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  exportCurrentSgf(): { filename: string; sgfContent: string } {
    const dateStr = new Date().toISOString().slice(0, 10);
    if (this.workspaceMode === 'study' && this.studyCtx) {
      const study = this.studyCtx;
      if (study.sgfReplay) {
        const title = study.sgfReplay.doc.info.gameName || 'study_sgf';
        return {
          filename: `${title.replace(/[^\w\u4e00-\u9fa5-]+/g, '_')}.sgf`,
          sgfContent: serializeSgfDocument(study.sgfReplay.doc)
        };
      }
      const sgfContent = serializeGameToSgf({
        boardSize: study.tree.boardSize,
        komi: study.komi,
        initialStones: study.tree.initialStones,
        initialPlayer: study.tree.initialPlayer,
        moves: study.tree.moves,
        gameName: study.activePattern?.name || '白板研究',
        date: dateStr,
        rootAnnotations: study.annotations
      });
      return {
        filename: `katago_coach_study_${study.tree.boardSize}x${study.tree.boardSize}_${dateStr}.sgf`,
        sgfContent
      };
    }

    const userLabel = '学员';
    const rankLabel = getOpponentProfileLabel(this.opponentProfile);
    const aiLabel = `KataGo (${rankLabel})`;
    let resultStr: string | undefined;
    if (this.gameResult) {
      if (this.gameResult.winner === 'Draw') {
        resultStr = '0';
      } else if (this.gameResult.reason === 'resign') {
        resultStr = `${this.gameResult.winner}+R`;
      } else if (typeof this.gameResult.scoreLead === 'number') {
        resultStr = `${this.gameResult.winner}+${Math.abs(this.gameResult.scoreLead).toFixed(1)}`;
      } else {
        resultStr = `${this.gameResult.winner}+`;
      }
    }
    const sgfContent = serializeGameToSgf({
      boardSize: this.tree.boardSize,
      komi: this.komi,
      initialStones: this.tree.initialStones,
      initialPlayer: this.tree.initialPlayer,
      moves: this.tree.moves,
      gameName: `KataGo-Coach ${this.tree.boardSize}×${this.tree.boardSize}`,
      playerBlack: this.userColor === 'B' ? userLabel : aiLabel,
      playerWhite: this.userColor === 'W' ? userLabel : aiLabel,
      blackRank: this.userColor === 'B' ? undefined : rankLabel,
      whiteRank: this.userColor === 'W' ? undefined : rankLabel,
      result: resultStr,
      date: dateStr
    });
    return {
      filename: `${this.gameId}.sgf`,
      sgfContent
    };
  }

  async studyAnalyzePosition(): Promise<SessionStateSnapshot> {
    const study = this.assertInStudy(false);
    if (!this.katagoEngine) {
      throw new SessionError('INTERNAL_ERROR', '当前未配置 KataGo 分析引擎');
    }

    const stones = boardToInitialStones(study.tree.current.board);
    const validated = validateInitialBoard(study.tree.boardSize, stones);
    if (!validated.ok) {
      throw new SessionError('ILLEGAL_MOVE', validated.message);
    }

    let entry = this.getCachedPositionAnalysis({ minVisits: 200 });
    if (!entry) {
      const initStones = study.tree.initialStones;
      const result = await this.katagoEngine.analyze({
        id: `study_eval_t${study.tree.turn}_${Date.now()}`,
        boardXSize: study.tree.boardSize,
        boardYSize: study.tree.boardSize,
        rules: 'chinese',
        komi: study.komi,
        initialStones:
          initStones.length > 0
            ? initStones.map((s) => [s.player, s.coord] as ['B' | 'W', string])
            : undefined,
        initialPlayer:
          initStones.length > 0 || study.tree.initialPlayer === 'W'
            ? study.tree.initialPlayer
            : undefined,
        moves: study.tree.moves.map((m) => [m.player, m.coord]),
        maxVisits: 200,
        includeOwnership: true,
        includeMovesOwnership: true
      });

      entry = buildPositionAnalysisEntry({
        board: study.tree.current.board,
        boardHash: study.tree.current.boardHash,
        nextPlayer: study.tree.nextPlayer,
        prevBoardHashBeforeOpponent: study.tree.getPrevBoardHashBeforeOpponent(),
        lastMoveCoord: study.tree.current.move?.coord ?? null,
        maxVisits: 200,
        katagoResult: result
      });
      this.cachePositionAnalysis(entry);
      if (result.response.ownership) {
        this.storeHeatmapOwnership(study.tree, study.komi, result.response.ownership);
      }
    }

    study.evaluation = entry.summary;
    study.cachedTurnEvals.set(study.tree.turn, entry.summary);

    // Visualize Top 3 recommended moves directly on the whiteboard (1=green, 2=blue, 3=amber)
    const rankColors: Array<'green' | 'blue' | 'amber'> = ['green', 'blue', 'amber'];
    const topAnnotations: BoardAnnotation[] = [];
    entry.summary.topMoves.slice(0, 3).forEach((m, idx) => {
      if (m.move.toLowerCase() === 'pass') return;
      topAnnotations.push({
        coord: m.move.toUpperCase(),
        kind: 'label',
        color: rankColors[idx] ?? 'amber',
        text: String(idx + 1)
      });
    });
    study.annotations = topAnnotations;

    this.emitState();
    return this.getSnapshot();
  }

  async startMatchFromStudy(options: StartMatchFromStudyOptions): Promise<SessionStateSnapshot> {
    const study = this.assertInStudy(false);
    const stones = boardToInitialStones(study.tree.current.board);
    const validated = validateInitialBoard(study.tree.boardSize, stones);
    if (!validated.ok) {
      throw new SessionError('ILLEGAL_MOVE', validated.message);
    }

    if (this.hasUnsavedChanges && !options.forceDiscardUnsaved) {
      throw new SessionError(
        'UNSAVED_CHANGES',
        '后台挂起的原实战对局有未保存改动，请先选择是否保存'
      );
    }

    const boardSize = study.tree.boardSize;
    const initialPlayer = study.tree.nextPlayer;
    const komi = options.komi ?? study.komi;

    return this.newGame({
      boardSize,
      userColor: options.userColor,
      opponentProfile: options.opponentProfile,
      komi,
      initialStones: validated.normalizedStones,
      initialPlayer,
      forceDiscardUnsaved: true
    });
  }

  // =========================================================================
  // Agent Conversation Locking & Safe Control Release (Single-Control-Ownership)
  // =========================================================================

  enterAgentConversation(userText: string): ChatMessage {
    if (this.workspaceMode === 'match' && this.controlState === 'AI_THINKING') {
      throw new SessionError('BOARD_LOCKED', 'AI 正在落子思考中，请稍候再提问');
    }

    const msg: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      content: userText,
      timestamp: new Date().toISOString()
    };

    if (this.workspaceMode === 'study' && this.studyCtx) {
      this.studyCtx.controlState = 'AGENT_RUNNING';
      this.studyCtx.chatMessages.push(msg);
      this.emitState();
      return msg;
    }

    this.hadUnsavedBeforeLastUserChat = this.hasUnsavedChanges;
    this.controlState = 'AGENT_RUNNING';
    this.chatMessages.push(msg);
    this.hasUnsavedChanges = true;
    this.emitState();
    return msg;
  }

  /**
   * Append a user slash command and its deterministic system reply without locking the board
   * or invoking the LLM.
   */
  appendSlashCommandExchange(
    userText: string,
    replyText: string,
    extras?: { choices?: AgentChoice[] }
  ): void {
    const now = new Date().toISOString();
    const userMsg: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      content: userText,
      timestamp: now
    };
    const replyMsg: ChatMessage = {
      id: randomUUID(),
      role: 'assistant',
      source: 'slash_command',
      content: replyText,
      timestamp: now,
      choices: extras?.choices
    };
    if (this.workspaceMode === 'study' && this.studyCtx) {
      this.studyCtx.chatMessages.push(userMsg, replyMsg);
    } else {
      this.chatMessages.push(userMsg, replyMsg);
    }
    this.emitState();
  }

  appendAssistantMessage(
    content: string,
    extras?: {
      choices?: AgentChoice[];
      variations?: VariationCard[];
      source?: ChatMessageSource;
      trace?: AgentTraceStep[];
    }
  ): ChatMessage {
    const msg: ChatMessage = {
      id: randomUUID(),
      role: 'assistant',
      source: extras?.source ?? 'agent',
      content,
      timestamp: new Date().toISOString(),
      choices: extras?.choices,
      variations: extras?.variations,
      trace: extras?.trace && extras.trace.length > 0 ? extras.trace.map((s) => ({ ...s })) : undefined
    };

    if (this.workspaceMode === 'study' && this.studyCtx) {
      this.studyCtx.chatMessages.push(msg);
      this.emitState();
      return msg;
    }

    this.chatMessages.push(msg);
    this.hasUnsavedChanges = true;
    this.emitState();
    return msg;
  }

  setAnnotations(annotations: BoardAnnotation[]): void {
    const cloned = annotations.map((a) => ({ ...a }));
    if (this.workspaceMode === 'study' && this.studyCtx) {
      this.studyCtx.annotations = cloned;
    } else {
      this.annotations = cloned;
    }
    this.emitState();
  }

  setBoardSelection(selection: BoardSelection | null): SessionStateSnapshot {
    const normalized = this.normalizeBoardSelection(selection);
    if (this.workspaceMode === 'study' && this.studyCtx) {
      this.studyCtx.boardSelection = normalized;
    } else {
      this.boardSelection = normalized;
    }
    this.emitState();
    return this.getSnapshot();
  }

  getBoardSelection(): BoardSelection | null {
    const sel =
      this.workspaceMode === 'study' && this.studyCtx
        ? this.studyCtx.boardSelection
        : this.boardSelection;
    return sel ? this.cloneBoardSelection(sel) : null;
  }

  setBoardOverlay(overlay: BoardOverlay | null): SessionStateSnapshot {
    const cloned = overlay ? this.cloneBoardOverlay(overlay) : null;
    if (this.workspaceMode === 'study' && this.studyCtx) {
      this.studyCtx.boardOverlay = cloned;
      this.studyCtx.annotations = cloned ? cloned.annotations.map((a) => ({ ...a })) : [];
    } else {
      this.boardOverlay = cloned;
      this.annotations = cloned ? cloned.annotations.map((a) => ({ ...a })) : [];
    }
    this.emitState();
    return this.getSnapshot();
  }

  clearBoardOverlay(): SessionStateSnapshot {
    return this.setBoardOverlay(null);
  }

  enterAwaitingHumanInput(
    question: PendingHumanQuestion,
    extras?: { variations?: VariationCard[]; trace?: AgentTraceStep[] }
  ): SessionStateSnapshot {
    const cloned: PendingHumanQuestion = {
      ...question,
      options: question.options.map((o) => ({ ...o }))
    };
    const msg: ChatMessage = {
      id: randomUUID(),
      role: 'assistant',
      source: 'agent',
      content: cloned.question,
      timestamp: cloned.createdAt,
      variations: extras?.variations,
      trace: extras?.trace && extras.trace.length > 0 ? extras.trace.map((s) => ({ ...s })) : undefined
    };

    if (this.workspaceMode === 'study' && this.studyCtx) {
      this.studyCtx.pendingHumanQuestion = cloned;
      this.studyCtx.controlState = 'AWAITING_HUMAN_INPUT';
      this.studyCtx.chatMessages.push(msg);
    } else {
      this.pendingHumanQuestion = cloned;
      this.controlState = 'AWAITING_HUMAN_INPUT';
      this.chatMessages.push(msg);
      this.hasUnsavedChanges = true;
    }
    this.emitState();
    return this.getSnapshot();
  }

  resumeFromHumanInput(userReplyText: string): void {
    const msg: ChatMessage = {
      id: randomUUID(),
      role: 'user',
      content: userReplyText,
      timestamp: new Date().toISOString()
    };
    if (this.workspaceMode === 'study' && this.studyCtx) {
      this.studyCtx.pendingHumanQuestion = null;
      this.studyCtx.controlState = 'AGENT_RUNNING';
      this.studyCtx.chatMessages.push(msg);
    } else {
      this.pendingHumanQuestion = null;
      this.controlState = 'AGENT_RUNNING';
      this.chatMessages.push(msg);
      this.hasUnsavedChanges = true;
    }
    this.emitState();
  }

  cancelPendingHumanQuestion(noticeText?: string): SessionStateSnapshot {
    if (this.workspaceMode === 'study' && this.studyCtx) {
      this.studyCtx.pendingHumanQuestion = null;
      if (this.studyCtx.controlState === 'AWAITING_HUMAN_INPUT') {
        this.studyCtx.controlState = 'FREE_STUDY';
      }
      if (noticeText) {
        this.studyCtx.chatMessages.push({
          id: randomUUID(),
          role: 'assistant',
          source: 'system',
          content: noticeText,
          timestamp: new Date().toISOString()
        });
      }
    } else {
      this.pendingHumanQuestion = null;
      if (this.controlState === 'AWAITING_HUMAN_INPUT') {
        this.controlState = this.gameResult !== null ? 'GAME_OVER' : 'USER_PLAYING';
      }
      if (noticeText) {
        this.chatMessages.push({
          id: randomUUID(),
          role: 'assistant',
          source: 'system',
          content: noticeText,
          timestamp: new Date().toISOString()
        });
      }
    }
    this.emitState();
    return this.getSnapshot();
  }

  getMovesHistory() {
    return this.getActiveTree().moves;
  }

  getInitialStones(): InitialStone[] {
    return this.getActiveTree().initialStones;
  }

  getInitialPlayer(): StoneColor {
    return this.getActiveTree().initialPlayer;
  }

  getPrevBoardHashBeforeOpponent(): string | null {
    return this.getActiveTree().getPrevBoardHashBeforeOpponent();
  }

  cacheTurnEvaluation(turn: number, evalSummary: PositionEvalSummary): void {
    if (this.workspaceMode === 'study' && this.studyCtx) {
      this.studyCtx.cachedTurnEvals.set(turn, evalSummary);
      this.studyCtx.evaluation = evalSummary;
      return;
    }
    this.cachedTurnEvals.set(turn, evalSummary);
    this.evaluation = evalSummary;
  }

  getCachedTurnEvaluation(turn: number): PositionEvalSummary | null {
    if (this.workspaceMode === 'study' && this.studyCtx) {
      return this.studyCtx.cachedTurnEvals.get(turn) ?? null;
    }
    return this.cachedTurnEvals.get(turn) ?? null;
  }

  setViewingVariation(viewing: boolean): void {
    this.isViewingVariation = viewing;
    if (this.workspaceMode === 'match') {
      this.boardMode = viewing ? 'sandbox_variation' : this.localRegion ? 'local_trial' : 'normal_play';
    }
    this.emitState();
  }

  /**
   * Enter local trial sandbox mode with bidirectional allowMoves.
   * Accepts either an exact `allowedPoints` set (from BoardSelection) or a `LocalRegion` rectangle.
   * Preserves mainline turn in `localTrialBaseTurn` so exiting restores mainline losslessly.
   */
  enterLocalTrial(
    input?: LocalRegion | { region?: LocalRegion; allowedPoints?: string[] }
  ): SessionStateSnapshot {
    if (this.workspaceMode !== 'match') {
      throw new SessionError('BOARD_LOCKED', '局部试炼仅在实战对弈模式下可用');
    }
    if (this.controlState === 'AI_THINKING' || this.gameResult !== null) {
      throw new SessionError('BOARD_LOCKED', '当前状态无法进入局部试炼');
    }
    if (this.tree.nextPlayer !== this.userColor) {
      throw new SessionError('BOARD_LOCKED', '请先等待对手落子后再进入局部试炼');
    }

    if (this.localTrialBaseTurn === null) {
      this.localTrialBaseTurn = this.tree.turn;
    }

    const isOptsObj = input !== undefined && ('allowedPoints' in input || 'region' in input);
    const rawAllowed = isOptsObj ? input.allowedPoints : undefined;
    const rawRegion = isOptsObj ? input.region : (input as LocalRegion | undefined);

    if (rawAllowed && rawAllowed.length > 0) {
      const validPoints: Array<{ coord: string; row: number; col: number }> = [];
      const seen = new Set<string>();
      for (const raw of rawAllowed) {
        const upper = raw.toUpperCase();
        if (seen.has(upper)) continue;
        const pt = gtpToPoint(upper, this.tree.boardSize);
        if (!pt) continue;
        seen.add(upper);
        validPoints.push({ coord: upper, row: pt.row, col: pt.col });
      }
      if (validPoints.length === 0) {
        throw new SessionError('ILLEGAL_MOVE', '所选区域内没有有效棋盘坐标');
      }
      let minRow = validPoints[0].row;
      let maxRow = validPoints[0].row;
      let minCol = validPoints[0].col;
      let maxCol = validPoints[0].col;
      for (const p of validPoints) {
        if (p.row < minRow) minRow = p.row;
        if (p.row > maxRow) maxRow = p.row;
        if (p.col < minCol) minCol = p.col;
        if (p.col > maxCol) maxCol = p.col;
      }
      this.localRegion = { minRow, maxRow, minCol, maxCol };
      this.localTrialAllowedPoints = validPoints.map((p) => p.coord).sort();
    } else {
      const lastNonPass = [...this.tree.moves]
        .reverse()
        .find((m) => m.coord !== 'pass');
      const resolvedRegion =
        rawRegion ??
        inferLocalRegion(this.tree.boardSize, this.tree.getBoardClone(), {
          anchorCoord: lastNonPass?.coord
        });
      this.localRegion = resolvedRegion;
      this.localTrialAllowedPoints = regionToCoords(this.tree.boardSize, resolvedRegion);
    }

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
    if (this.workspaceMode !== 'match' || this.boardMode !== 'local_trial' || this.localTrialBaseTurn === null) {
      return this.getSnapshot();
    }

    this.generationId++;
    const delta = this.tree.turn - this.localTrialBaseTurn;
    if (delta > 0) {
      this.tree.rollback(delta);
    }

    this.localRegion = null;
    this.localTrialAllowedPoints = null;
    this.localTrialBaseTurn = null;
    this.boardMode = 'normal_play';
    this.gameResult = null;
    this.annotations = [];
    this.controlState = 'USER_PLAYING';
    this.emitState();
    this.scheduleHeatmapRefresh();
    return this.getSnapshot();
  }

  /**
   * Unlock board automatically after Agent finishes thinking/tool execution.
   */
  exitAgentConversation(): SessionStateSnapshot {
    if (this.workspaceMode === 'study' && this.studyCtx) {
      if (this.studyCtx.controlState === 'AGENT_RUNNING') {
        this.studyCtx.controlState = 'FREE_STUDY';
        this.emitState();
      }
      return this.getSnapshot();
    }

    if (this.controlState === 'AGENT_RUNNING') {
      this.controlState = this.gameResult !== null ? 'GAME_OVER' : 'USER_PLAYING';
      this.emitState();
    }
    return this.getSnapshot();
  }

  /**
   * Legacy compatibility alias for exiting AGENT_RUNNING back to resting state.
   */
  async releaseBoardControl(): Promise<SessionStateSnapshot> {
    return this.exitAgentConversation();
  }
}
