import { Type } from '@google/genai';
import { z } from 'zod';
import {
  CoordStringSchema,
  StoneColorSchema,
  type BoardSize,
  type CellState,
  type MoveCoord,
  type StoneColor
} from '@katago-coach/shared';
import { computeBensonAll } from '../analyzer/benson.js';
import { analyzePvSequence } from '../analyzer/pvAnalyzer.js';
import { applyTsumegoFrame } from '../analyzer/tsumegoFrame.js';
import { gtpToPoint, pointToFlatIndex } from '../game/coords.js';
import {
  boardToHash,
  boardToInitialStones,
  cloneBoard,
  opponentOf,
  tryApplyMove
} from '../game/rules.js';
import { buildBidirectionalAllowMovesFromCoords } from '../katago/types.js';
import type { ToolDefinition } from './registry.js';

const PatchStoneSchema = z.object({
  coord: CoordStringSchema,
  player: StoneColorSchema.optional(),
  remove: z.boolean().optional()
});

const LocalRolloutArgsSchema = z.object({
  allowedPoints: z.array(CoordStringSchema).min(1).max(120).optional(),
  targetCoords: z.array(CoordStringSchema).max(20).optional(),
  patchStones: z.array(PatchStoneSchema).max(40).optional(),
  useTsumegoFrame: z.boolean().optional(),
  maxPlies: z.number().int().min(2).max(36).optional(),
  visitsPerMove: z.number().int().min(20).max(300).optional()
});

export type LocalRolloutArgs = z.infer<typeof LocalRolloutArgsSchema>;

export type LocalRolloutStopReason =
  | 'BENSON_PROVED_ALIVE'
  | 'DOUBLE_PASS'
  | 'KO_NO_LOCAL_THREAT'
  | 'KO_REPETITION'
  | 'OWNERSHIP_CONVERGED'
  | 'MAX_PLIES_REACHED';

export type LocalRolloutOutcome =
  | 'UNCONDITIONALLY_ALIVE'
  | 'SETTLED_ALIVE'
  | 'SETTLED_DEAD'
  | 'SEKI'
  | 'KO'
  | 'SETTLED'
  | 'UNDECIDED';

function localRegionHash(
  board: CellState[][],
  boardSize: BoardSize,
  allowedPoints: string[],
  nextPlayer: StoneColor
): string {
  const cells = allowedPoints.map((c) => {
    const pt = gtpToPoint(c, boardSize);
    if (!pt) return '.';
    return board[pt.row][pt.col] ?? '.';
  });
  return `${nextPlayer}:${cells.join('')}`;
}

function sumLocalOwnershipBlack(
  ownership: number[] | undefined,
  boardSize: BoardSize,
  allowedPoints: string[]
): number | null {
  if (!ownership || ownership.length !== boardSize * boardSize) return null;
  let sum = 0;
  for (const c of allowedPoints) {
    const pt = gtpToPoint(c, boardSize);
    if (!pt) continue;
    sum += ownership[pointToFlatIndex(pt, boardSize)] ?? 0;
  }
  return sum;
}

function checkOwnershipConvergedSignature(
  ownership: number[] | undefined,
  boardSize: BoardSize,
  allowedPoints: string[]
): string | null {
  if (!ownership || ownership.length !== boardSize * boardSize) return null;
  const signs: string[] = [];
  for (const c of allowedPoints) {
    const pt = gtpToPoint(c, boardSize);
    if (!pt) continue;
    const v = ownership[pointToFlatIndex(pt, boardSize)] ?? 0;
    if (Math.abs(v) < 0.9) return null;
    signs.push(v > 0 ? 'B' : 'W');
  }
  return signs.join('');
}

export function createLocalRolloutTool(): ToolDefinition<LocalRolloutArgs> {
  return {
    name: 'local_rollout',
    description:
      '后台沙盒局部限区连续自对弈推演原语（不修改前台棋盘）：让 KataGo 严格在 allowedPoints 内黑白交替推演至局部终局。内置五重终止条件：每步过 Benson（一旦目标棋块物理成两眼立刻结案）、局部双 pass、提劫后对方无本身劫停着（立即定格打劫防误判）、局部状态循环打劫、框内 ownership 连续收敛，以及步数上限诚实兜底。返回完整可步进推演着法序列（可直接喂给 demonstrate_variation）与局部目数得失。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        allowedPoints: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '允许落子的局部点集坐标（省略时自动读取用户左盘 BoardSelection.allowedPoints）'
        },
        targetCoords: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '可选：关注的目标棋块坐标（用于检测 Benson 成活与最终存亡判定）'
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
          description: '可选：推演前临时补/删的沙盒棋子'
        },
        useTsumegoFrame: {
          type: Type.BOOLEAN,
          description: '可选：是否套用外部 Tsumego Frame（默认 false）'
        },
        maxPlies: {
          type: Type.INTEGER,
          description: '最大推演手数（2–36，默认 20）'
        },
        visitsPerMove: {
          type: Type.INTEGER,
          description: '每步搜索 visits（20–300，默认 80）'
        }
      }
    },
    schema: LocalRolloutArgsSchema,
    execute: async (args, { session, katagoEngine }) => {
      const snap = session.getSnapshot();
      const boardSize = snap.boardSize as BoardSize;

      const rawAllowed =
        args.allowedPoints && args.allowedPoints.length > 0
          ? args.allowedPoints
          : snap.boardSelection?.allowedPoints ?? [];

      const allowedPoints = [...new Set(rawAllowed.map((c) => c.toUpperCase()))].filter((c) =>
        Boolean(gtpToPoint(c, boardSize))
      );

      if (allowedPoints.length === 0) {
        return {
          ok: true,
          data: {
            level: 'PRECONDITION_NOT_MET',
            status: 'PRECONDITION_NOT_MET',
            message:
              '尚未提供允许落子的局部范围（allowedPoints），且用户左盘当前无选区。请先与用户确认局部范围再执行 local_rollout。'
          }
        };
      }

      const allowedSet = new Set(allowedPoints);
      const targetCoords = (
        args.targetCoords && args.targetCoords.length > 0
          ? args.targetCoords
          : snap.boardSelection?.targetGroupCoords ?? []
      ).map((c) => c.toUpperCase());

      const maxPlies = args.maxPlies ?? 20;
      const visitsPerMove = args.visitsPerMove ?? 80;
      const useTsumegoFrame = Boolean(args.useTsumegoFrame);

      // Build initial sandbox board + optional patchStones
      let board: CellState[][] = cloneBoard(snap.board);
      let nextPlayer: StoneColor = snap.nextPlayer;
      let prevHash2: string | null = session.getPrevBoardHashBeforeOpponent();
      let prevHash1: string = boardToHash(board);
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
          board[pt.row][pt.col] = null;
          appliedPatchStones.push({ coord, action: 'remove' });
        } else {
          if (!patch.player) {
            return {
              ok: false,
              errorCode: 'INVALID_ARGS',
              errorMessage: `临时补子 ${coord} 缺少 player（B/W）或 remove=true`
            };
          }
          board[pt.row][pt.col] = patch.player;
          appliedPatchStones.push({ coord, action: patch.player });
        }
      }
      if (appliedPatchStones.length > 0) {
        prevHash2 = null;
        prevHash1 = boardToHash(board);
        koPoint = null;
      }

      // Identify initial target color (if targetCoords provided)
      let targetColor: StoneColor | null = null;
      for (const tc of targetCoords) {
        const pt = gtpToPoint(tc, boardSize);
        if (pt && board[pt.row][pt.col]) {
          targetColor = board[pt.row][pt.col];
          break;
        }
      }

      const startBoardSnapshot = cloneBoard(board);
      const startPlayer = nextPlayer;
      const startPrevHash2 = prevHash2;

      // Apply optional Tsumego Frame once to the outer region
      let frameStones: Array<{ player: StoneColor; coord: string }> = [];
      if (useTsumegoFrame) {
        const framed = applyTsumegoFrame(board, {
          allowedPoints,
          targetCoords,
          defenderColor: targetColor ?? nextPlayer
        });
        board = framed.board;
        frameStones = framed.addedFrameStones;
      }

      const allowMoves = buildBidirectionalAllowMovesFromCoords(allowedPoints, 20);
      const rolloutMoves: Array<{
        ply: number;
        player: StoneColor;
        coord: MoveCoord;
        captured: string[];
        koPoint: string | null;
      }> = [];

      const seenLocalHashes = new Set<string>([
        localRegionHash(board, boardSize, allowedPoints, nextPlayer)
      ]);
      const koRecaptureCount = new Map<string, number>();

      let initialLocalOwnershipSum: number | null = null;
      let latestOwnership: number[] | undefined;
      let prevConvergedSig: string | null = null;
      let consecutiveConverged = 0;

      let stopReason: LocalRolloutStopReason = 'MAX_PLIES_REACHED';
      let provedVitalRegions: string[][] | undefined;

      for (let ply = 1; ply <= maxPlies; ply++) {
        const initStonesTuple = boardToInitialStones(board).map(
          (s) => [s.player, s.coord] as ['B' | 'W', string]
        );
        const res = await katagoEngine.analyze({
          id: `rollout_${ply}_${Date.now()}`,
          boardXSize: boardSize,
          boardYSize: boardSize,
          rules: 'chinese',
          komi: useTsumegoFrame ? 0 : snap.komi,
          initialStones: initStonesTuple.length > 0 ? initStonesTuple : undefined,
          initialPlayer: nextPlayer,
          moves: [],
          maxVisits: visitsPerMove,
          includeOwnership: true,
          allowMoves
        });

        latestOwnership = res.response.ownership;
        if (ply === 1) {
          initialLocalOwnershipSum = sumLocalOwnershipBlack(
            latestOwnership,
            boardSize,
            allowedPoints
          );
        }

        // Pick top legal candidate strictly inside allowedPoints (or pass)
        let chosen: MoveCoord = 'pass';
        for (const info of res.response.moveInfos) {
          const rawMove = info.move;
          if (!rawMove || rawMove.toLowerCase() === 'pass') {
            chosen = 'pass';
            break;
          }
          const upper = rawMove.toUpperCase();
          if (!allowedSet.has(upper)) continue;
          const check = tryApplyMove(board, nextPlayer, upper, prevHash2);
          if (check.ok) {
            chosen = upper;
            break;
          }
        }

        // Stop Condition 1 (Ko Trap Guard):
        // Right after opponent captured a single-stone ko, current side passes (no local ko threat!)
        // -> Freeze immediately and report KO instead of letting opponent connect the ko!
        if (koPoint !== null && chosen === 'pass') {
          stopReason = 'KO_NO_LOCAL_THREAT';
          break;
        }

        const applied = tryApplyMove(board, nextPlayer, chosen, prevHash2);
        const finalMove: MoveCoord = applied.ok ? chosen : 'pass';
        const finalApplied = applied.ok
          ? applied
          : tryApplyMove(board, nextPlayer, 'pass', prevHash2);

        if (!finalApplied.ok) {
          break;
        }

        rolloutMoves.push({
          ply,
          player: nextPlayer,
          coord: finalMove,
          captured: finalApplied.captured,
          koPoint: finalApplied.koPoint
        });

        board = finalApplied.board;
        prevHash2 = prevHash1;
        prevHash1 = finalApplied.boardHash;
        koPoint = finalApplied.koPoint;
        nextPlayer = opponentOf(nextPlayer);

        // Stop Condition 2: Consecutive double pass
        if (
          rolloutMoves.length >= 2 &&
          rolloutMoves[rolloutMoves.length - 1].coord === 'pass' &&
          rolloutMoves[rolloutMoves.length - 2].coord === 'pass'
        ) {
          stopReason = 'DOUBLE_PASS';
          break;
        }

        // Stop Condition 3: Benson early proof for target group(s)!
        if (targetCoords.length > 0 && targetColor) {
          const survivingTargetCoords = targetCoords.filter((tc) => {
            const pt = gtpToPoint(tc, boardSize);
            return pt !== null && board[pt.row][pt.col] === targetColor;
          });
          if (survivingTargetCoords.length > 0) {
            const benson = computeBensonAll(board);
            const colorRes = targetColor === 'B' ? benson.B : benson.W;
            const aliveSet = new Set(colorRes.aliveCoords);
            if (survivingTargetCoords.every((tc) => aliveSet.has(tc))) {
              stopReason = 'BENSON_PROVED_ALIVE';
              provedVitalRegions = colorRes.aliveGroupIds.flatMap(
                (gid) => colorRes.vitalRegionsByGroup[gid] ?? []
              );
              break;
            }
          }
        }

        // Stop Condition 4: Local ko repetition / state cycle
        if (koPoint) {
          const count = (koRecaptureCount.get(koPoint) ?? 0) + 1;
          koRecaptureCount.set(koPoint, count);
          if (count >= 2) {
            stopReason = 'KO_REPETITION';
            break;
          }
        }
        const locHash = localRegionHash(board, boardSize, allowedPoints, nextPlayer);
        if (seenLocalHashes.has(locHash)) {
          stopReason = 'KO_REPETITION';
          break;
        }
        seenLocalHashes.add(locHash);

        // Stop Condition 5: Ownership convergence across allowedPoints (2 consecutive plies, no active ko)
        if (koPoint === null && ply >= 2) {
          const sig = checkOwnershipConvergedSignature(latestOwnership, boardSize, allowedPoints);
          if (sig !== null && sig === prevConvergedSig) {
            consecutiveConverged += 1;
            if (consecutiveConverged >= 1) {
              stopReason = 'OWNERSHIP_CONVERGED';
              break;
            }
          } else {
            prevConvergedSig = sig;
            consecutiveConverged = 0;
          }
        } else {
          prevConvergedSig = null;
          consecutiveConverged = 0;
        }
      }

      // Final local ownership evaluation (if needed for accurate final delta)
      const finalLocalOwnershipSum = sumLocalOwnershipBlack(
        latestOwnership,
        boardSize,
        allowedPoints
      );
      const localScoreDeltaBlack =
        initialLocalOwnershipSum !== null && finalLocalOwnershipSum !== null
          ? Number((finalLocalOwnershipSum - initialLocalOwnershipSum).toFixed(1))
          : null;

      // Classify outcome & confidence level honestly
      let localOutcome: LocalRolloutOutcome = 'UNDECIDED';
      let level: 'PROVED' | 'HEURISTIC' | 'INCONCLUSIVE' = 'HEURISTIC';

      if (stopReason === 'BENSON_PROVED_ALIVE') {
        localOutcome = 'UNCONDITIONALLY_ALIVE';
        level = 'PROVED';
      } else if (stopReason === 'KO_NO_LOCAL_THREAT' || stopReason === 'KO_REPETITION') {
        localOutcome = 'KO';
        level = 'HEURISTIC';
      } else if (stopReason === 'MAX_PLIES_REACHED') {
        localOutcome = 'UNDECIDED';
        level = 'INCONCLUSIVE';
      } else {
        // DOUBLE_PASS or OWNERSHIP_CONVERGED
        if (targetCoords.length > 0 && targetColor) {
          const surviving = targetCoords.filter((tc) => {
            const pt = gtpToPoint(tc, boardSize);
            return pt !== null && board[pt.row][pt.col] === targetColor;
          });
          if (surviving.length === 0) {
            localOutcome = 'SETTLED_DEAD';
          } else if (latestOwnership && latestOwnership.length === boardSize * boardSize) {
            const avgSurv =
              surviving.reduce((acc, tc) => {
                const pt = gtpToPoint(tc, boardSize)!;
                const raw = latestOwnership![pointToFlatIndex(pt, boardSize)] ?? 0;
                return acc + (targetColor === 'B' ? raw : -raw);
              }, 0) / surviving.length;
            if (avgSurv >= 0.7) localOutcome = 'SETTLED_ALIVE';
            else if (avgSurv <= -0.7) localOutcome = 'SETTLED_DEAD';
            else localOutcome = stopReason === 'DOUBLE_PASS' ? 'SEKI' : 'SETTLED';
          } else {
            localOutcome = 'SETTLED';
          }
        } else {
          localOutcome = 'SETTLED';
        }
      }

      // Attach deterministic tactical captions so Agent can push directly to demonstrate_variation
      const moveCoords = rolloutMoves.map((m) => m.coord);
      const decoded =
        moveCoords.length > 0
          ? analyzePvSequence(startBoardSnapshot, startPlayer, moveCoords, {
              prevBoardHashBeforeOpponent: startPrevHash2,
              includeLocalCrops: false
            })
          : null;

      return {
        ok: true,
        data: {
          level,
          stopReason,
          localOutcome,
          pliesExecuted: rolloutMoves.length,
          localScoreDeltaBlack,
          ...(provedVitalRegions ? { vitalRegionCoords: provedVitalRegions } : {}),
          assumptions: {
            allowedPointCount: allowedPoints.length,
            appliedPatchStones,
            useTsumegoFrame,
            frameStonesAdded: frameStones.length,
            maxPlies,
            visitsPerMove,
            ignoresExternalKoThreats: true
          },
          moves: rolloutMoves.map((m, idx) => ({
            ...m,
            caption: decoded?.steps[idx]?.caption
          })),
          moveCoordSequence: moveCoords
        }
      };
    }
  };
}
