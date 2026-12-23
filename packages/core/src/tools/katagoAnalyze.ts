import { Type } from '@google/genai';
import { z } from 'zod';
import {
  CoordStringSchema,
  MoveCoordSchema,
  StoneColorSchema,
  type BoardSize,
  type CellState,
  type StoneColor
} from '@katago-coach/shared';
import { buildBoardModel } from '../analyzer/boardModel.js';
import { computeScoreDeltaForMover } from '../analyzer/featureExtractor.js';
import { applyTsumegoFrame } from '../analyzer/tsumegoFrame.js';
import { gtpToPoint, pointToFlatIndex } from '../game/coords.js';
import {
  boardToHash,
  boardToInitialStones,
  cloneBoard,
  getGroupAndLiberties,
  opponentOf,
  tryApplyMove
} from '../game/rules.js';
import { buildPositionAnalysisEntry } from '../game/sessionManager.js';
import {
  buildBidirectionalAllowMoves,
  buildBidirectionalAllowMovesFromCoords
} from '../katago/types.js';
import type { ToolDefinition } from './registry.js';

const PatchStoneSchema = z.object({
  coord: CoordStringSchema,
  player: StoneColorSchema.optional(),
  remove: z.boolean().optional()
});

const KataGoAnalyzeArgsSchema = z.object({
  moves: z.array(MoveCoordSchema).max(12).optional(),
  patchStones: z.array(PatchStoneSchema).max(40).optional(),
  allowedPoints: z.array(CoordStringSchema).max(120).optional(),
  targetCoords: z.array(CoordStringSchema).max(20).optional(),
  useTsumegoFrame: z.boolean().optional(),
  maxVisits: z.number().int().min(10).max(1000).optional()
});

export type KataGoAnalyzeArgs = z.infer<typeof KataGoAnalyzeArgsSchema>;

function getSessionInitialKataGoFields(session: {
  getInitialStones: () => Array<{ player: 'B' | 'W'; coord: string }>;
  getInitialPlayer: () => 'B' | 'W';
}) {
  const initStones = session.getInitialStones();
  const initPlayer = session.getInitialPlayer();
  return {
    initialStones:
      initStones.length > 0
        ? initStones.map((s) => [s.player, s.coord] as ['B' | 'W', string])
        : undefined,
    initialPlayer: initStones.length > 0 || initPlayer === 'W' ? initPlayer : undefined
  };
}

export function createKataGoAnalyzeTool(): ToolDefinition<KataGoAnalyzeArgs> {
  return {
    name: 'katago_analyze',
    description:
      '沙盒化 KataGo 单局面分析与假设推演原语（绝不修改前台棋盘）。融合当前局面评估与假设着法推演，支持自由组合：moves（假设先走几手并算目差变化）、patchStones（临时补/删子，如在 D10 临时补白子堵漏）、allowedPoints（精确双向限区）、targetCoords（聚焦计算目标棋块存活归属度）、useTsumegoFrame（在外部自动套死活题背景框）、maxVisits。返回带诚实契约（level: HEURISTIC）、前置假设回显与结构化漏风诊断（boundaryLeak）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        moves: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '可选：从当前轮次开始的假设着法序列（如 ["D4"] 或 ["D4", "E5"]），会额外返回相对于当前局面的目差变化'
        },
        patchStones: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              coord: { type: Type.STRING },
              player: { type: Type.STRING, enum: ['B', 'W'] },
              remove: { type: Type.BOOLEAN }
            },
            required: ['coord']
          },
          description: '可选：分析前临时增删的沙盒棋子（不改动真实棋盘）'
        },
        allowedPoints: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '可选：精确限制双方落子的点集坐标（如局部死活空点范围）'
        },
        targetCoords: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '可选：重点关注的目标棋块坐标，用于输出专属存活归属度与不确定性诊断'
        },
        useTsumegoFrame: {
          type: Type.BOOLEAN,
          description: '可选：是否在受保护局部外围自动套用死活题背景框架（避免 KataGo 脱先去下别处）'
        },
        maxVisits: {
          type: Type.INTEGER,
          description: '搜索访问次数（10–1000），默认 200'
        }
      }
    },
    schema: KataGoAnalyzeArgsSchema,
    execute: async (args, { session, katagoEngine }) => {
      const snap = session.getSnapshot();
      const boardSize = snap.boardSize as BoardSize;
      const requestedVisits = args.maxVisits ?? 200;
      const useTsumegoFrame = Boolean(args.useTsumegoFrame);

      const hasMoves = Boolean(args.moves && args.moves.length > 0);
      const hasPatch = Boolean(args.patchStones && args.patchStones.length > 0);
      const hasExplicitAllowed = Boolean(args.allowedPoints && args.allowedPoints.length > 0);
      const isPureCurrentBoard = !hasMoves && !hasPatch && !hasExplicitAllowed && !useTsumegoFrame;

      const targetCoords = (args.targetCoords ?? []).map((c) => c.toUpperCase());

      // Determine effective allowedPoints
      const effectiveAllowedPoints = hasExplicitAllowed
        ? [...new Set(args.allowedPoints!.map((c) => c.toUpperCase()))]
        : snap.boardMode === 'local_trial' &&
            snap.localTrialAllowedPoints &&
            snap.localTrialAllowedPoints.length > 0
          ? [...snap.localTrialAllowedPoints]
          : undefined;

      // 1. Fast path: pure current board -> reuse session cache cleanly
      if (isPureCurrentBoard) {
        let lastMoveLiberties: number | undefined;
        if (snap.lastMove && snap.lastMove.coord !== 'pass') {
          const pt = gtpToPoint(snap.lastMove.coord, boardSize);
          if (pt) {
            lastMoveLiberties = getGroupAndLiberties(snap.board, pt)?.liberties.length;
          }
        }

        const useHumanContext =
          snap.workspaceMode === 'match' &&
          snap.opponentProfile !== 'superhuman' &&
          snap.hasHumanModel;
        const profileKey = useHumanContext ? snap.opponentProfile : '';

        let entry = session.getCachedPositionAnalysis({
          minVisits: requestedVisits,
          profile: profileKey
        });
        let fromCache = entry !== null;

        if (!entry) {
          const moves = session
            .getMovesHistory()
            .map((m) => [m.player, m.coord] as ['B' | 'W', string]);
          const allowMoves =
            snap.boardMode === 'local_trial'
              ? effectiveAllowedPoints
                ? buildBidirectionalAllowMovesFromCoords(effectiveAllowedPoints, 12)
                : snap.localRegion
                  ? buildBidirectionalAllowMoves(boardSize, snap.localRegion, 12)
                  : undefined
              : undefined;
          const initFields = getSessionInitialKataGoFields(session);
          const res = await katagoEngine.analyze({
            id: `eval_${snap.gameId}_t${snap.turn}_${Date.now()}`,
            boardXSize: boardSize,
            boardYSize: boardSize,
            rules: 'chinese',
            komi: snap.komi,
            ...initFields,
            moves,
            maxVisits: requestedVisits,
            includePolicy: useHumanContext ? true : undefined,
            includeOwnership: true,
            includeMovesOwnership: true,
            overrideSettings: useHumanContext
              ? { humanSLProfile: snap.opponentProfile }
              : undefined,
            allowMoves
          });

          entry = buildPositionAnalysisEntry({
            board: snap.board,
            boardHash: session.getActiveBoardHash(),
            nextPlayer: snap.nextPlayer,
            prevBoardHashBeforeOpponent: session.getPrevBoardHashBeforeOpponent(),
            lastMoveCoord: snap.lastMove?.coord ?? null,
            maxVisits: requestedVisits,
            katagoResult: res
          });
          session.cachePositionAnalysis(entry, { profile: profileKey });
          fromCache = false;
        }

        session.cacheTurnEvaluation(snap.turn, entry.summary);
        const prevTurnEval = snap.turn > 0 ? session.getCachedTurnEvaluation(snap.turn - 1) : null;
        const lastMoveScoreDelta =
          prevTurnEval && snap.lastMove
            ? computeScoreDeltaForMover(
                snap.lastMove.player,
                prevTurnEval.blackScoreLead,
                entry.summary.blackScoreLead
              )
            : undefined;

        const targetOwnership = computeTargetGroupOwnership(
          snap.board,
          boardSize,
          targetCoords,
          entry.ownership
        );

        return {
          ok: true,
          data: {
            level: 'HEURISTIC',
            fromCache,
            turn: snap.turn,
            nextPlayer: snap.nextPlayer,
            lastMove: snap.lastMove
              ? { player: snap.lastMove.player, coord: snap.lastMove.coord }
              : null,
            lastMoveLiberties,
            lastMoveScoreDelta,
            cachedPrevTurnTopMoves: prevTurnEval?.topMoves ?? null,
            assumptions: {
              appliedPatchStones: [],
              appliedMoves: [],
              allowedPointCount: effectiveAllowedPoints?.length ?? 0,
              useTsumegoFrame: false,
              maxVisits: requestedVisits,
              komi: snap.komi
            },
            evaluation: entry.summary,
            ownershipReport: entry.ownershipReport,
            moveOwnershipDiffs: entry.moveOwnershipDiffs,
            topPvAnalyses: entry.topPvAnalyses,
            ...(targetOwnership ? { targetGroupOwnership: targetOwnership } : {}),
            koDetected: snap.koPoint !== null
          }
        };
      }

      // 2. Sandbox path: clone board -> patchStones -> hypothetical moves -> optional Tsumego Frame
      let sandboxBoard: CellState[][] = cloneBoard(snap.board);
      let nextPlayer: StoneColor = snap.nextPlayer;
      let prevHash2: string | null = session.getPrevBoardHashBeforeOpponent();
      let prevHash1: string = boardToHash(sandboxBoard);
      let koPoint: string | null = snap.koPoint;

      const appliedPatchStones: Array<{ coord: string; action: 'B' | 'W' | 'remove' }> = [];
      for (const patch of args.patchStones ?? []) {
        const coord = patch.coord.toUpperCase();
        const pt = gtpToPoint(coord, boardSize);
        if (!pt) {
          return {
            ok: false,
            errorCode: 'ILLEGAL_MOVE',
            errorMessage: `临时补子坐标 ${patch.coord} 超出 ${boardSize}×${boardSize} 棋盘范围`
          };
        }
        if (patch.remove) {
          sandboxBoard[pt.row][pt.col] = null;
          appliedPatchStones.push({ coord, action: 'remove' });
        } else {
          if (!patch.player) {
            return {
              ok: false,
              errorCode: 'INVALID_ARGS',
              errorMessage: `临时补子 ${coord} 缺少 player（B/W）或 remove=true`
            };
          }
          sandboxBoard[pt.row][pt.col] = patch.player;
          appliedPatchStones.push({ coord, action: patch.player });
        }
      }
      if (appliedPatchStones.length > 0) {
        prevHash2 = null;
        prevHash1 = boardToHash(sandboxBoard);
        koPoint = null;
      }

      const preMovesBoard = cloneBoard(sandboxBoard);
      const preMovesPlayer = nextPlayer;

      const appliedMoves: Array<{ player: StoneColor; coord: string }> = [];
      for (let i = 0; i < (args.moves?.length ?? 0); i++) {
        const coord = args.moves![i];
        const res = tryApplyMove(sandboxBoard, nextPlayer, coord, prevHash2);
        if (!res.ok) {
          return {
            ok: false,
            errorCode: 'ILLEGAL_MOVE',
            errorMessage: `假设着法第 ${i + 1} 手 ${nextPlayer} ${coord} 不合法：${res.message}`
          };
        }
        appliedMoves.push({ player: nextPlayer, coord });
        sandboxBoard = res.board;
        prevHash2 = prevHash1;
        prevHash1 = res.boardHash;
        koPoint = res.koPoint;
        nextPlayer = opponentOf(nextPlayer);
      }

      // Compute static topology before framing (for open boundary leak detection)
      const frameScopePoints =
        effectiveAllowedPoints ?? snap.boardSelection?.allowedPoints ?? undefined;
      const preFrameModel = buildBoardModel(sandboxBoard, {
        allowedPoints: frameScopePoints,
        koPoint
      });

      // Infer defender color from targetCoords if available
      let defenderColor: StoneColor = preMovesPlayer;
      if (targetCoords.length > 0) {
        const pt = gtpToPoint(targetCoords[0], boardSize);
        const stone = pt ? sandboxBoard[pt.row][pt.col] : null;
        if (stone === 'B' || stone === 'W') {
          defenderColor = stone;
        }
      }

      let analysisBoard = sandboxBoard;
      let frameInfo: {
        applied: boolean;
        frameBlackCount: number;
        frameWhiteCount: number;
        note: string;
      } | null = null;

      if (useTsumegoFrame) {
        const framed = applyTsumegoFrame(sandboxBoard, {
          allowedPoints: frameScopePoints,
          targetCoords: targetCoords.length > 0 ? targetCoords : snap.boardSelection?.targetGroupCoords,
          defenderColor
        });
        analysisBoard = framed.board;
        frameInfo = {
          applied: framed.applied,
          frameBlackCount: framed.frameBlackCount,
          frameWhiteCount: framed.frameWhiteCount,
          note: framed.note
        };
      }

      const allowMoves =
        effectiveAllowedPoints && effectiveAllowedPoints.length > 0
          ? buildBidirectionalAllowMovesFromCoords(effectiveAllowedPoints, 12)
          : undefined;

      // Optional baseline score when hypothetical `moves` are provided (subsumes old simulate_line)
      let scoreDeltaForMover: number | undefined;
      if (appliedMoves.length > 0) {
        const baseInitStones = boardToInitialStones(preMovesBoard).map(
          (s) => [s.player, s.coord] as ['B' | 'W', string]
        );
        const baseRes = await katagoEngine.analyze({
          id: `sandbox_base_${Date.now()}`,
          boardXSize: boardSize,
          boardYSize: boardSize,
          rules: 'chinese',
          komi: useTsumegoFrame ? 0 : snap.komi,
          initialStones: baseInitStones.length > 0 ? baseInitStones : undefined,
          initialPlayer: preMovesPlayer,
          moves: [],
          maxVisits: Math.min(120, requestedVisits),
          allowMoves
        });

        const afterInitStones = boardToInitialStones(analysisBoard).map(
          (s) => [s.player, s.coord] as ['B' | 'W', string]
        );
        const afterRes = await katagoEngine.analyze({
          id: `sandbox_after_${Date.now()}`,
          boardXSize: boardSize,
          boardYSize: boardSize,
          rules: 'chinese',
          komi: useTsumegoFrame ? 0 : snap.komi,
          initialStones: afterInitStones.length > 0 ? afterInitStones : undefined,
          initialPlayer: nextPlayer,
          moves: [],
          maxVisits: requestedVisits,
          includeOwnership: true,
          includeMovesOwnership: true,
          allowMoves
        });

        scoreDeltaForMover = computeScoreDeltaForMover(
          preMovesPlayer,
          baseRes.response.rootInfo.scoreLead,
          afterRes.response.rootInfo.scoreLead
        );

        const entry = buildPositionAnalysisEntry({
          board: analysisBoard,
          boardHash: boardToHash(analysisBoard),
          nextPlayer,
          prevBoardHashBeforeOpponent: prevHash2,
          lastMoveCoord: appliedMoves[appliedMoves.length - 1]?.coord ?? null,
          maxVisits: requestedVisits,
          katagoResult: afterRes
        });

        const boundaryLeak = detectBoundaryLeak(
          entry.summary.topMoves[0]?.pv ?? [],
          nextPlayer,
          frameScopePoints,
          preFrameModel.regionTopology?.openBoundaryPoints ?? []
        );
        const targetOwnership = computeTargetGroupOwnership(
          sandboxBoard,
          boardSize,
          targetCoords,
          entry.ownership
        );

        return {
          ok: true,
          data: {
            level: 'HEURISTIC',
            fromCache: false,
            nextPlayerAfterSandbox: nextPlayer,
            scoreDeltaForMover,
            assumptions: {
              appliedPatchStones,
              appliedMoves: appliedMoves.map((m) => `${m.player} ${m.coord}`),
              allowedPointCount: effectiveAllowedPoints?.length ?? 0,
              useTsumegoFrame,
              frameInfo,
              maxVisits: requestedVisits,
              komi: useTsumegoFrame ? 0 : snap.komi
            },
            evaluation: entry.summary,
            ownershipReport: entry.ownershipReport,
            moveOwnershipDiffs: entry.moveOwnershipDiffs,
            topPvAnalyses: entry.topPvAnalyses,
            boundaryLeak,
            ...(targetOwnership ? { targetGroupOwnership: targetOwnership } : {}),
            koDetected: koPoint !== null
          }
        };
      }

      // Sandbox without hypothetical moves (e.g. patchStones / allowedPoints / useTsumegoFrame)
      const sandboxInitStones = boardToInitialStones(analysisBoard).map(
        (s) => [s.player, s.coord] as ['B' | 'W', string]
      );
      const res = await katagoEngine.analyze({
        id: `sandbox_eval_${Date.now()}`,
        boardXSize: boardSize,
        boardYSize: boardSize,
        rules: 'chinese',
        komi: useTsumegoFrame ? 0 : snap.komi,
        initialStones: sandboxInitStones.length > 0 ? sandboxInitStones : undefined,
        initialPlayer: nextPlayer,
        moves: [],
        maxVisits: requestedVisits,
        includeOwnership: true,
        includeMovesOwnership: true,
        allowMoves
      });

      const entry = buildPositionAnalysisEntry({
        board: analysisBoard,
        boardHash: boardToHash(analysisBoard),
        nextPlayer,
        prevBoardHashBeforeOpponent: prevHash2,
        lastMoveCoord: snap.lastMove?.coord ?? null,
        maxVisits: requestedVisits,
        katagoResult: res
      });

      const boundaryLeak = detectBoundaryLeak(
        entry.summary.topMoves[0]?.pv ?? [],
        nextPlayer,
        frameScopePoints,
        preFrameModel.regionTopology?.openBoundaryPoints ?? []
      );
      const targetOwnership = computeTargetGroupOwnership(
        sandboxBoard,
        boardSize,
        targetCoords,
        entry.ownership
      );

      return {
        ok: true,
        data: {
          level: 'HEURISTIC',
          fromCache: false,
          nextPlayerAfterSandbox: nextPlayer,
          assumptions: {
            appliedPatchStones,
            appliedMoves: [],
            allowedPointCount: effectiveAllowedPoints?.length ?? 0,
            useTsumegoFrame,
            frameInfo,
            maxVisits: requestedVisits,
            komi: useTsumegoFrame ? 0 : snap.komi
          },
          evaluation: entry.summary,
          ownershipReport: entry.ownershipReport,
          moveOwnershipDiffs: entry.moveOwnershipDiffs,
          topPvAnalyses: entry.topPvAnalyses,
          boundaryLeak,
          ...(targetOwnership ? { targetGroupOwnership: targetOwnership } : {}),
          koDetected: koPoint !== null
        }
      };
    }
  };
}

function detectBoundaryLeak(
  topPv: string[],
  startPlayer: StoneColor,
  scopePoints: string[] | undefined,
  openBoundaryPoints: string[]
): {
  detected: boolean;
  reason?: 'PV_ESCAPED_REGION' | 'PV_TOUCHED_OPEN_BOUNDARY';
  leakedAt?: { ply: number; player: StoneColor; coord: string };
  openBoundaryPoints: string[];
} {
  const scopeSet = scopePoints && scopePoints.length > 0
    ? new Set(scopePoints.map((c) => c.toUpperCase()))
    : null;
  const openSet = new Set(openBoundaryPoints.map((c) => c.toUpperCase()));

  let player = startPlayer;
  for (let i = 0; i < topPv.length; i++) {
    const raw = topPv[i];
    if (raw.toLowerCase() !== 'pass') {
      const upper = raw.toUpperCase();
      if (scopeSet && !scopeSet.has(upper)) {
        return {
          detected: true,
          reason: 'PV_ESCAPED_REGION',
          leakedAt: { ply: i + 1, player, coord: upper },
          openBoundaryPoints
        };
      }
      if (openSet.has(upper)) {
        return {
          detected: true,
          reason: 'PV_TOUCHED_OPEN_BOUNDARY',
          leakedAt: { ply: i + 1, player, coord: upper },
          openBoundaryPoints
        };
      }
    }
    player = opponentOf(player);
  }

  return {
    detected: false,
    openBoundaryPoints
  };
}

function computeTargetGroupOwnership(
  board: CellState[][],
  boardSize: BoardSize,
  targetCoords: string[],
  ownership?: number[]
): {
  targetCoords: string[];
  color: StoneColor | null;
  meanSurvivalScore: number;
  minSurvivalScore: number;
  verdict: 'LIKELY_ALIVE' | 'LIKELY_DEAD' | 'UNCERTAIN_OR_KO';
  ownershipUncertain: boolean;
} | null {
  if (!ownership || ownership.length !== boardSize * boardSize || targetCoords.length === 0) {
    return null;
  }

  const scores: number[] = [];
  let detectedColor: StoneColor | null = null;
  for (const c of targetCoords) {
    const pt = gtpToPoint(c, boardSize);
    if (!pt) continue;
    const cell = board[pt.row][pt.col];
    if (!cell) continue;
    if (!detectedColor) detectedColor = cell;
    const rawOwn = ownership[pointToFlatIndex(pt, boardSize)] ?? 0;
    // Convert Black-perspective ownership to target group's own survival perspective [+1 = alive, -1 = dead]
    const survival = cell === 'B' ? rawOwn : -rawOwn;
    scores.push(survival);
  }

  if (scores.length === 0) return null;
  const mean = Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(3));
  const min = Number(Math.min(...scores).toFixed(3));
  const verdict =
    mean >= 0.75 ? 'LIKELY_ALIVE' : mean <= -0.75 ? 'LIKELY_DEAD' : 'UNCERTAIN_OR_KO';

  return {
    targetCoords,
    color: detectedColor,
    meanSurvivalScore: mean,
    minSurvivalScore: min,
    verdict,
    ownershipUncertain: Math.abs(mean) < 0.75
  };
}
