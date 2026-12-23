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
import { analyzePvSequence } from '../analyzer/pvAnalyzer.js';
import { gtpToPoint } from '../game/coords.js';
import {
  boardToHash,
  cloneBoard,
  opponentOf,
  tryApplyMove
} from '../game/rules.js';
import type { ToolDefinition } from './registry.js';

export const InspectFeatureSchema = z.enum([
  'groups',
  'benson',
  'region_topology',
  'move_tactics',
  'ko_status'
]);
export type InspectFeature = z.infer<typeof InspectFeatureSchema>;

const PatchStoneSchema = z.object({
  coord: CoordStringSchema,
  player: StoneColorSchema.optional(),
  remove: z.boolean().optional()
});

const InspectBoardArgsSchema = z.object({
  features: z.array(InspectFeatureSchema).min(1).max(5),
  moves: z.array(MoveCoordSchema).max(16).optional(),
  patchStones: z.array(PatchStoneSchema).max(40).optional(),
  allowedPoints: z.array(CoordStringSchema).max(120).optional(),
  targetCoords: z.array(CoordStringSchema).max(20).optional()
});

export type InspectBoardArgs = z.infer<typeof InspectBoardArgsSchema>;

export function createInspectBoardTool(): ToolDefinition<InspectBoardArgs> {
  return {
    name: 'inspect_board',
    description:
      '零成本确定性围棋结构检查（后台沙盒副本运行，绝不修改前台棋盘）。按需在 features 中点选要查询的特征：groups（棋块气数/打吃/邻接）、benson（无条件物理活棋判定与真眼证据，false 不代表死棋）、region_topology（选区空点数/外围棋块/静态漏风口）、move_tactics（假设着法逐手提子/打吃/棋形战术解码）、ko_status（当前劫禁状态）。可选传入 patchStones（临时补/删子）与 moves（假设落子序列）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        features: {
          type: Type.ARRAY,
          items: {
            type: Type.STRING,
            enum: ['groups', 'benson', 'region_topology', 'move_tactics', 'ko_status']
          },
          description: '按需查询的确定性特征列表，可单选或多选'
        },
        moves: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '可选：在沙盒盘面上依次推演的假设着法坐标序列（如 ["D4", "E5"]）'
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
          description: '可选：在推演前临时增删的沙盒棋子（不改动真实棋盘）'
        },
        allowedPoints: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '可选：局部研究/求解的允许落子点集，用于 region_topology 封闭性与漏风口诊断'
        },
        targetCoords: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '可选：关注的目标棋块坐标，用于聚焦 groups / benson 返回'
        }
      },
      required: ['features']
    },
    schema: InspectBoardArgsSchema,
    execute: async (args, { session }) => {
      const snap = session.getSnapshot();
      const boardSize = snap.boardSize as BoardSize;
      let board: CellState[][] = cloneBoard(snap.board);
      let nextPlayer: StoneColor = snap.nextPlayer;
      let prevHash2: string | null = session.getPrevBoardHashBeforeOpponent();
      let prevHash1: string = boardToHash(board);
      let koPoint: string | null = snap.koPoint;

      // 1. Apply optional sandbox patchStones (without mutating live board)
      const appliedPatchStones: Array<{ coord: string; action: 'B' | 'W' | 'remove' }> = [];
      if (args.patchStones && args.patchStones.length > 0) {
        for (const patch of args.patchStones) {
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
        prevHash2 = null;
        prevHash1 = boardToHash(board);
        koPoint = null;
      }

      const preMovesBoard = cloneBoard(board);
      const preMovesPlayer = nextPlayer;
      const preMovesPrevHash2 = prevHash2;

      // 2. Apply optional hypothetical moves sequence
      const appliedMoves: Array<{ player: StoneColor; coord: string; captured: string[] }> = [];
      if (args.moves && args.moves.length > 0) {
        for (let i = 0; i < args.moves.length; i++) {
          const coord = args.moves[i];
          const res = tryApplyMove(board, nextPlayer, coord, prevHash2);
          if (!res.ok) {
            return {
              ok: false,
              errorCode: 'ILLEGAL_MOVE',
              errorMessage: `假设着法第 ${i + 1} 手 ${nextPlayer} ${coord} 不合法：${res.message}`
            };
          }
          appliedMoves.push({ player: nextPlayer, coord, captured: res.captured });
          board = res.board;
          prevHash2 = prevHash1;
          prevHash1 = res.boardHash;
          koPoint = res.koPoint;
          nextPlayer = opponentOf(nextPlayer);
        }
      }

      const allowedPoints = args.allowedPoints?.map((c) => c.toUpperCase());
      const targetCoords = args.targetCoords?.map((c) => c.toUpperCase());
      const model = buildBoardModel(board, { allowedPoints, koPoint });
      const featureSet = new Set<InspectFeature>(args.features);

      const data: Record<string, unknown> = {
        level: 'DETERMINISTIC',
        boardSize,
        nextPlayerAfterSandbox: nextPlayer,
        assumptions: {
          appliedPatchStones,
          appliedMoves: appliedMoves.map((m) => `${m.player} ${m.coord}`),
          allowedPointCount: allowedPoints?.length ?? 0,
          targetCoords: targetCoords ?? []
        }
      };

      if (featureSet.has('groups')) {
        let filtered = model.groups;
        if (targetCoords && targetCoords.length > 0) {
          const tSet = new Set(targetCoords);
          filtered = model.groups.filter((g) => g.stones.some((s) => tSet.has(s)));
        } else if (allowedPoints && allowedPoints.length > 0 && model.regionTopology) {
          const focusIds = new Set([
            ...model.regionTopology.containedGroupIds,
            ...model.regionTopology.boundaryGroups.map((b) => b.groupId)
          ]);
          filtered = model.groups.filter((g) => focusIds.has(g.id));
        }
        data.groups = filtered;
        data.totalGroupsOnBoard = model.groups.length;
      }

      if (featureSet.has('benson')) {
        const targetGroupStatuses: Array<{
          coord: string;
          groupId: string | null;
          color: StoneColor | null;
          bensonUnconditionallyAlive: boolean;
          vitalRegionCoords: string[][];
        }> = [];

        if (targetCoords && targetCoords.length > 0) {
          for (const tc of targetCoords) {
            const matched = model.groups.find((g) => g.stones.includes(tc));
            targetGroupStatuses.push({
              coord: tc,
              groupId: matched?.id ?? null,
              color: matched?.color ?? null,
              bensonUnconditionallyAlive: matched?.bensonUnconditionallyAlive ?? false,
              vitalRegionCoords: matched?.vitalRegionCoords ?? []
            });
          }
        }

        data.benson = {
          semanticNote:
            'bensonUnconditionallyAlive=true 表示 100% 确定性物理无条件活棋（零误报）；false 仅代表尚未物理劈出两只不可破的真眼（例如直四、双活或未定型），绝不代表死棋。',
          blackAliveGroups: model.benson.B.aliveGroupIds.map((gid) => ({
            groupId: gid,
            vitalRegionCoords: model.benson.B.vitalRegionsByGroup[gid] ?? []
          })),
          whiteAliveGroups: model.benson.W.aliveGroupIds.map((gid) => ({
            groupId: gid,
            vitalRegionCoords: model.benson.W.vitalRegionsByGroup[gid] ?? []
          })),
          ...(targetGroupStatuses.length > 0 ? { targetGroupStatuses } : {})
        };
      }

      if (featureSet.has('region_topology')) {
        data.regionTopology = model.regionTopology ?? {
          provided: false,
          note: '未传入 allowedPoints，请提供允许落子的点集坐标以诊断空点数、外围棋块与静态漏风口。'
        };
      }

      if (featureSet.has('move_tactics')) {
        if (args.moves && args.moves.length > 0) {
          data.moveTactics = analyzePvSequence(preMovesBoard, preMovesPlayer, args.moves, {
            prevBoardHashBeforeOpponent: preMovesPrevHash2,
            anchorCoord: args.moves[0] !== 'pass' ? args.moves[0] : null,
            includeLocalCrops: true
          });
        } else {
          data.moveTactics = {
            provided: false,
            note: '未传入 moves 序列，无法执行逐手战术解码。'
          };
        }
      }

      if (featureSet.has('ko_status')) {
        data.koStatus = {
          koPoint: model.koPoint,
          isKoActive: model.koPoint !== null
        };
      }

      return { ok: true, data };
    }
  };
}
