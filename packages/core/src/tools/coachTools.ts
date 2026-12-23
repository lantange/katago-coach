import { randomUUID } from 'node:crypto';
import { Type } from '@google/genai';
import { z } from 'zod';
import {
  BoardAnnotationSchema,
  BoardSizeSchema,
  CoordStringSchema,
  InitialStoneSchema,
  MoveCoordSchema,
  PatternCategorySchema,
  PatternRegionTypeSchema,
  StoneColorSchema
} from '@katago-coach/shared';
import {
  computeScoreDeltaForMover,
  toPositionEvalSummary
} from '../analyzer/featureExtractor.js';
import { analyzePvSequence } from '../analyzer/pvAnalyzer.js';
import { gtpToPoint } from '../game/coords.js';
import {
  boardToHash,
  cloneBoard,
  getGroupAndLiberties,
  opponentOf,
  tryApplyMove
} from '../game/rules.js';
import { buildPositionAnalysisEntry } from '../game/sessionManager.js';
import { buildBidirectionalAllowMoves } from '../katago/types.js';
import { parseSgf } from '../sgf/parser.js';
import { detectHasBranches } from '../sgf/replay.js';
import type { SgfNode } from '../sgf/types.js';
import { createInspectBoardTool } from './inspectBoard.js';
import { ToolRegistry } from './registry.js';

function getInitialKataGoFields(session: {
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

function summarizeSgfTreeForRead(root: SgfNode): {
  totalMainlineSteps: number;
  hasBranches: boolean;
  mainlinePreview: Array<{ step: number; player: 'B' | 'W'; coord: string; comment?: string }>;
  branchPoints: Array<{
    atStep: number;
    options: Array<{ index: number; player?: 'B' | 'W'; coord?: string; comment?: string }>;
  }>;
} {
  const mainlinePreview: Array<{
    step: number;
    player: 'B' | 'W';
    coord: string;
    comment?: string;
  }> = [];
  const branchPoints: Array<{
    atStep: number;
    options: Array<{ index: number; player?: 'B' | 'W'; coord?: string; comment?: string }>;
  }> = [];

  let cursor = root;
  let step = 0;
  while (cursor.children.length > 0) {
    if (cursor.children.length > 1 && branchPoints.length < 10) {
      branchPoints.push({
        atStep: step,
        options: cursor.children.slice(0, 6).map((child, idx) => ({
          index: idx,
          player: child.move?.player,
          coord: child.move?.coord,
          comment: child.comment
        }))
      });
    }
    cursor = cursor.children[0];
    step += 1;
    if (cursor.move && mainlinePreview.length < 30) {
      mainlinePreview.push({
        step,
        player: cursor.move.player,
        coord: cursor.move.coord,
        ...(cursor.comment ? { comment: cursor.comment } : {})
      });
    }
  }

  return {
    totalMainlineSteps: step,
    hasBranches: detectHasBranches(root),
    mainlinePreview,
    branchPoints
  };
}

const EditWhiteboardPatchSchema = z
  .object({
    operation: z.literal('patch'),
    addStones: z.array(InitialStoneSchema).max(60).optional(),
    removeCoords: z.array(CoordStringSchema).max(60).optional(),
    nextPlayer: StoneColorSchema.optional(),
    annotations: z.array(BoardAnnotationSchema).max(12).optional()
  })
  .strict();

const EditWhiteboardLoadPatternSchema = z
  .object({
    operation: z.literal('load_pattern'),
    patternId: z.string().min(1),
    includeMoves: z.boolean().optional()
  })
  .strict();

const EditWhiteboardSetupSchema = z
  .object({
    operation: z.literal('setup'),
    boardSize: BoardSizeSchema.optional(),
    initialStones: z.array(InitialStoneSchema).max(200),
    initialPlayer: StoneColorSchema.optional(),
    komi: z.number().optional(),
    annotations: z.array(BoardAnnotationSchema).max(12).optional()
  })
  .strict();

const EditWhiteboardSchema = z.discriminatedUnion('operation', [
  EditWhiteboardPatchSchema,
  EditWhiteboardLoadPatternSchema,
  EditWhiteboardSetupSchema
]);

export function createCoachToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();

  // 1. inspect_board (Stage 1: On-demand deterministic Go AST + Benson + region topology + move tactics)
  registry.register(createInspectBoardTool());

  // 2. evaluate_position (KataGo single-position analysis with cache; upgraded to sandbox katago_analyze in Stage 3)
  registry.register({
    name: 'evaluate_position',
    description:
      '调用 KataGo（带同盘面缓存）评估当前盘面，返回黑棋视角胜率、目差、Top 3 推荐着法与 PV 战术解码剧本（含逐手提子/打吃/气数/脱先与局部 ASCII 切片）、一选 vs 备选的领地/死活归因差值（moveOwnershipDiffs）、九宫格领地与判死孤棋摘要。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        maxVisits: { type: Type.INTEGER, description: '搜索访问次数，默认 200' }
      }
    },
    schema: z.object({
      maxVisits: z.number().int().min(10).max(1000).optional()
    }),
    execute: async (args, { session, katagoEngine }) => {
      const snap = session.getSnapshot();
      const requestedVisits = args.maxVisits ?? 200;

      let lastMoveLiberties: number | undefined;
      if (snap.lastMove && snap.lastMove.coord !== 'pass') {
        const pt = gtpToPoint(snap.lastMove.coord, snap.boardSize);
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
          snap.boardMode === 'local_trial' && snap.localRegion
            ? buildBidirectionalAllowMoves(snap.boardSize, snap.localRegion, 12)
            : undefined;
        const initFields = getInitialKataGoFields(session);
        const res = await katagoEngine.analyze({
          id: `eval_${snap.gameId}_t${snap.turn}_${Date.now()}`,
          boardXSize: snap.boardSize,
          boardYSize: snap.boardSize,
          rules: 'chinese',
          komi: snap.komi,
          ...initFields,
          moves,
          maxVisits: requestedVisits,
          includePolicy: useHumanContext ? true : undefined,
          includeOwnership: true,
          includeMovesOwnership: true,
          overrideSettings: useHumanContext ? { humanSLProfile: snap.opponentProfile } : undefined,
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

      return {
        ok: true,
        data: {
          level: 'HEURISTIC',
          fromCache,
          turn: snap.turn,
          nextPlayer: snap.nextPlayer,
          lastMove: snap.lastMove ? { player: snap.lastMove.player, coord: snap.lastMove.coord } : null,
          lastMoveLiberties,
          lastMoveScoreDelta,
          cachedPrevTurnTopMoves: prevTurnEval?.topMoves ?? null,
          evaluation: entry.summary,
          ownershipReport: entry.ownershipReport,
          moveOwnershipDiffs: entry.moveOwnershipDiffs,
          topPvAnalyses: entry.topPvAnalyses
        }
      };
    }
  });

  // 3. simulate_line (Hypothetical line rollout via KataGo; merged into sandbox katago_analyze in Stage 3)
  registry.register({
    name: 'simulate_line',
    description:
      '在后台沙盒推演假设着法序列（例如“如果我下在 D4 会怎样？”），严格校验合法性并调用 KataGo 返回目差对比与反击 PV，不改动前台棋盘。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        moves: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '从当前轮次开始的假设着法坐标序列，例如 ["D4"] 或 ["D4", "E5"]'
        }
      },
      required: ['moves']
    },
    schema: z.object({
      moves: z.array(MoveCoordSchema).min(1).max(6)
    }),
    execute: async (args, { session, katagoEngine }) => {
      const snap = session.getSnapshot();
      let board = cloneBoard(snap.board);
      let player = snap.nextPlayer;
      let prevHash2 = session.getPrevBoardHashBeforeOpponent();
      let prevHash1 = boardToHash(board);

      const simTuples: Array<['B' | 'W', string]> = [];
      for (const coord of args.moves) {
        const applied = tryApplyMove(board, player, coord, prevHash2);
        if (!applied.ok) {
          return {
            ok: false,
            errorCode: 'ILLEGAL_MOVE',
            errorMessage: `假设着法 ${coord} 不合法：${applied.message}`
          };
        }
        simTuples.push([player, coord]);
        board = applied.board;
        prevHash2 = prevHash1;
        prevHash1 = applied.boardHash;
        player = opponentOf(player);
      }

      const baseMoves = session.getMovesHistory().map((m) => [m.player, m.coord] as ['B' | 'W', string]);
      const initFields = getInitialKataGoFields(session);
      const baseRes = await katagoEngine.analyze({
        id: `sim_base_${Date.now()}`,
        boardXSize: snap.boardSize,
        boardYSize: snap.boardSize,
        rules: 'chinese',
        komi: snap.komi,
        ...initFields,
        moves: baseMoves,
        maxVisits: 120
      });
      const afterRes = await katagoEngine.analyze({
        id: `sim_after_${Date.now()}`,
        boardXSize: snap.boardSize,
        boardYSize: snap.boardSize,
        rules: 'chinese',
        komi: snap.komi,
        ...initFields,
        moves: [...baseMoves, ...simTuples],
        maxVisits: 160
      });

      const scoreDeltaForFirstMover = computeScoreDeltaForMover(
        snap.nextPlayer,
        baseRes.response.rootInfo.scoreLead,
        afterRes.response.rootInfo.scoreLead
      );
      const afterSummary = toPositionEvalSummary(afterRes);
      const refutationPv = afterSummary.topMoves[0]?.pv ?? [];
      const refutationAnalysis =
        refutationPv.length > 0
          ? analyzePvSequence(
              board,
              player,
              refutationPv.map((c) => (c.toLowerCase() === 'pass' ? 'pass' : c.toUpperCase())),
              {
                prevBoardHashBeforeOpponent: prevHash2,
                anchorCoord: args.moves[args.moves.length - 1],
                includeLocalCrops: true
              }
            )
          : null;

      return {
        ok: true,
        data: {
          level: 'HEURISTIC',
          simulatedMoves: simTuples,
          scoreDeltaForMover: scoreDeltaForFirstMover,
          afterEvaluation: afterSummary,
          refutationAnalysis
        }
      };
    }
  });

  // 4. demonstrate_variation (Dynamic variation / proof tree card — read-only on main board)
  registry.register({
    name: 'demonstrate_variation',
    description:
      '将合法变化图（PV 或证明分支）推送为右侧可点击变化图卡片，学生在左侧棋盘只读步进观看，绝不修改主棋谱。严禁编造非法坐标。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: { type: Type.STRING, description: '变化图标题，如“正解后续变化”或“若脱先的惩罚”' },
        moves: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '从当前盘面出发的合法着法坐标数组'
        },
        description: { type: Type.STRING, description: '简短说明' }
      },
      required: ['title', 'moves']
    },
    schema: z.object({
      title: z.string().min(1).max(60),
      moves: z.array(MoveCoordSchema).min(1).max(16),
      description: z.string().max(200).optional()
    }),
    execute: async (args, { session, collector }) => {
      const snap = session.getSnapshot();
      let board = cloneBoard(snap.board);
      let player = snap.nextPlayer;
      let prevHash2 = session.getPrevBoardHashBeforeOpponent();
      let prevHash1 = boardToHash(board);

      const validatedMoves: Array<{ player: 'B' | 'W'; coord: string; caption?: string }> = [];
      for (const coord of args.moves) {
        const applied = tryApplyMove(board, player, coord, prevHash2);
        if (!applied.ok) {
          return {
            ok: false,
            errorCode: 'ILLEGAL_MOVE',
            errorMessage: `变化图第 ${validatedMoves.length + 1} 手 ${coord} 非法：${applied.message}`
          };
        }
        validatedMoves.push({ player, coord });
        board = applied.board;
        prevHash2 = prevHash1;
        prevHash1 = applied.boardHash;
        player = opponentOf(player);
      }

      const pvDecoded = analyzePvSequence(snap.board, snap.nextPlayer, args.moves, {
        prevBoardHashBeforeOpponent: session.getPrevBoardHashBeforeOpponent(),
        anchorCoord: snap.lastMove?.coord ?? null,
        includeLocalCrops: false
      });
      validatedMoves.forEach((m, idx) => {
        if (pvDecoded.steps[idx]) {
          m.caption = pvDecoded.steps[idx].caption;
        }
      });

      const card = {
        variationId: randomUUID().slice(0, 8),
        title: args.title,
        baseTurn: snap.turn,
        baseBoard: cloneBoard(snap.board),
        moves: validatedMoves,
        description: args.description
      };
      collector.variations.push(card);

      return {
        ok: true,
        data: {
          variationId: card.variationId,
          moveCount: validatedMoves.length,
          stepCaptions: pvDecoded.steps.map((s) => s.caption)
        }
      };
    }
  });

  // 5. board_overlay (Stage 2: Unified static visual overlay & HITL proposal layer — never mutates main board)
  registry.register({
    name: 'board_overlay',
    description:
      '在左侧棋盘渲染临时视觉叠加层（绝不修改用户主棋谱）：支持绘制圆圈/三角/方块/文字标注（annotations）、高亮空点集（highlightedPoints）、高亮目标棋块（highlightedGroupCoords）、绘制半透明虚线拟补子（ghostStones，如提议在 D10 补白子），或设 clear=true 清除叠加层。适合讲解标点与在 ask_human 前先给用户看直观提议。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        clear: {
          type: Type.BOOLEAN,
          description: '设为 true 清空当前左盘临时叠加层'
        },
        annotations: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              coord: { type: Type.STRING },
              kind: { type: Type.STRING, enum: ['circle', 'triangle', 'square', 'label'] },
              color: { type: Type.STRING, enum: ['red', 'green', 'blue', 'amber'] },
              text: { type: Type.STRING }
            },
            required: ['coord', 'kind']
          }
        },
        highlightedPoints: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '需要高亮展示的空点或交叉点坐标列表（如建议的局部允许落点或漏风口）'
        },
        highlightedGroupCoords: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '需要高亮圈出的目标棋块或外围棋块坐标列表'
        },
        ghostStones: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              player: { type: Type.STRING, enum: ['B', 'W'] },
              coord: { type: Type.STRING }
            },
            required: ['player', 'coord']
          },
          description: '半透明虚线拟补子列表（不改主盘，用于向用户直观展示补子提议）'
        },
        caption: {
          type: Type.STRING,
          description: '叠加层简短说明（显示在左盘顶部）'
        }
      }
    },
    schema: z.object({
      clear: z.boolean().optional(),
      annotations: z.array(BoardAnnotationSchema).max(20).optional(),
      highlightedPoints: z.array(CoordStringSchema).max(120).optional(),
      highlightedGroupCoords: z.array(CoordStringSchema).max(120).optional(),
      ghostStones: z.array(InitialStoneSchema).max(24).optional(),
      caption: z.string().max(160).optional()
    }),
    execute: async (args, { session }) => {
      if (args.clear) {
        session.clearBoardOverlay();
        return { ok: true, data: { cleared: true } };
      }
      const snap = session.getSnapshot();
      const boardSize = snap.boardSize;

      const checkCoord = (coord: string): string | null => {
        const upper = coord.toUpperCase();
        return gtpToPoint(upper, boardSize) ? upper : null;
      };

      const annotations = [];
      for (const ann of args.annotations ?? []) {
        const upper = checkCoord(ann.coord);
        if (!upper) {
          return {
            ok: false,
            errorCode: 'ILLEGAL_MOVE',
            errorMessage: `标注坐标 ${ann.coord} 超出 ${boardSize}×${boardSize} 棋盘范围`
          };
        }
        annotations.push({ ...ann, coord: upper, color: ann.color ?? 'green' });
      }

      const highlightedPoints: string[] = [];
      for (const c of args.highlightedPoints ?? []) {
        const upper = checkCoord(c);
        if (!upper) {
          return {
            ok: false,
            errorCode: 'ILLEGAL_MOVE',
            errorMessage: `高亮空点坐标 ${c} 超出 ${boardSize}×${boardSize} 棋盘范围`
          };
        }
        highlightedPoints.push(upper);
      }

      const highlightedGroupCoords: string[] = [];
      for (const c of args.highlightedGroupCoords ?? []) {
        const upper = checkCoord(c);
        if (!upper) {
          return {
            ok: false,
            errorCode: 'ILLEGAL_MOVE',
            errorMessage: `高亮棋块坐标 ${c} 超出 ${boardSize}×${boardSize} 棋盘范围`
          };
        }
        highlightedGroupCoords.push(upper);
      }

      const ghostStones: Array<{ player: 'B' | 'W'; coord: string }> = [];
      for (const gs of args.ghostStones ?? []) {
        const upper = checkCoord(gs.coord);
        if (!upper) {
          return {
            ok: false,
            errorCode: 'ILLEGAL_MOVE',
            errorMessage: `拟补子坐标 ${gs.coord} 超出 ${boardSize}×${boardSize} 棋盘范围`
          };
        }
        ghostStones.push({ player: gs.player, coord: upper });
      }

      session.setBoardOverlay({
        annotations,
        highlightedPoints,
        highlightedGroupCoords,
        ghostStones,
        caption: args.caption
      });
      return {
        ok: true,
        data: {
          annotationsCount: annotations.length,
          highlightedPointsCount: highlightedPoints.length,
          highlightedGroupCoordsCount: highlightedGroupCoords.length,
          ghostStonesCount: ghostStones.length,
          caption: args.caption ?? null
        }
      };
    }
  });

  // 6. search_go_patterns (Read-only metadata search across 4,961 curated patterns)
  registry.register({
    name: 'search_go_patterns',
    description:
      '从内置围棋教学资产库（死活题、手筋、定式、职业名局与基础棋形）中只读检索棋谱元数据，不修改左盘。命中后应先调用 read_go_pattern 审阅内容，确认支撑当前问题后再用 edit_whiteboard(operation="load_pattern") 写入白板。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        keyword: {
          type: Type.STRING,
          description: '检索关键词（空格分隔多个词），如："星位 小飞挂"、"点眼"、"打劫"、"征子"'
        },
        category: {
          type: Type.STRING,
          enum: ['tsumego', 'tesuji', 'joseki', 'full_game', 'basic_shape'],
          description: '教学分类：tsumego(死活题)、tesuji(手筋/战斗)、joseki(定式)、full_game(职业名局)、basic_shape(基础棋形)'
        },
        difficulty: {
          type: Type.STRING,
          description: '难度要求，支持级段位或区间（如 "15k-10k"、"10k"、"3d"、"初级"、"职业名局"）'
        },
        regionType: {
          type: Type.STRING,
          enum: ['corner_only', 'side_only', 'center_only', 'full_board'],
          description: '棋形空间区域类型（角部/边路/中腹/全局）'
        },
        boardSize: { type: Type.INTEGER, description: '可选，限定棋盘路数（如 9、13 或 19）' },
        hasMarks: { type: Type.BOOLEAN, description: '可选，true 表示只检索带盘面字母/图形标注的棋谱' },
        random: { type: Type.BOOLEAN, description: '可选，true 表示在命中结果中随机抽题' },
        limit: { type: Type.INTEGER, description: '返回条数，默认 5，最大 10' }
      }
    },
    schema: z.object({
      keyword: z.string().optional(),
      category: PatternCategorySchema.optional(),
      difficulty: z.string().optional(),
      regionType: PatternRegionTypeSchema.optional(),
      boardSize: z.number().int().optional(),
      hasMarks: z.boolean().optional(),
      random: z.boolean().optional(),
      limit: z.number().int().min(1).max(10).optional()
    }),
    execute: async (args, { patternLibrary }) => {
      if (!patternLibrary || patternLibrary.size() === 0) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          errorMessage: '围棋教学资产库尚未加载或为空（data/patterns/patterns_index.json）'
        };
      }
      const res = patternLibrary.search({
        keyword: args.keyword,
        category: args.category,
        difficulty: args.difficulty,
        regionType: args.regionType,
        boardSize: args.boardSize,
        hasMarks: args.hasMarks,
        random: args.random,
        limit: args.limit ?? 5
      });
      return {
        ok: true,
        data: {
          totalMatched: res.total,
          returnedCount: res.items.length,
          items: res.items
        }
      };
    }
  });

  // 7. read_go_pattern (Stage 1 S1.3: Read-only inspection of a pattern's full parsed SGF content)
  registry.register({
    name: 'read_go_pattern',
    description:
      '只读审阅内置资产库中某条棋谱（patternId）的完整解析内容：路数、贴目、先手、初始黑白子、主线着法与节点评语、分支概览、原谱标注。绝不修改左盘！用于在写白板之前判断该素材是否真正支撑用户的问题。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        patternId: {
          type: Type.STRING,
          description: '由 search_go_patterns 返回的条目 ID'
        }
      },
      required: ['patternId']
    },
    schema: z.object({
      patternId: z.string().min(1)
    }),
    execute: async (args, { patternLibrary }) => {
      if (!patternLibrary) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          errorMessage: '围棋教学资产库尚未加载'
        };
      }
      const record = patternLibrary.getById(args.patternId);
      if (!record) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          errorMessage: `未找到题库条目：${args.patternId}`
        };
      }
      const summary = patternLibrary.getSummaryById(args.patternId)!;
      try {
        const doc = parseSgf(record.clean_sgf);
        const treeSummary = summarizeSgfTreeForRead(doc.root);
        const initialBlack = doc.root.setup?.addBlack ?? [];
        const initialWhite = doc.root.setup?.addWhite ?? [];
        return {
          ok: true,
          data: {
            pattern: summary,
            boardSize: doc.info.boardSize,
            komi: doc.info.komi,
            initialPlayer: doc.root.setup?.nextPlayer ?? doc.root.children[0]?.move?.player ?? record.initial_player,
            initialBlack,
            initialWhite,
            rootComment: doc.root.comment ?? null,
            rootAnnotations: doc.root.annotations ?? [],
            ...treeSummary
          }
        };
      } catch (err) {
        return {
          ok: false,
          errorCode: 'TOOL_ERROR',
          errorMessage: `解析条目 ${args.patternId} 的 SGF 失败：${err instanceof Error ? err.message : String(err)}`
        };
      }
    }
  });

  // 8. edit_whiteboard (Stage 1 S1.3: Unified single write primitive for the whiteboard)
  registry.register({
    name: 'edit_whiteboard',
    description:
      '唯一的白板编辑器写入工具（自动挂起原实战并切到临时白板，绝不改动实战主局）。通过 operation 控制操作：\n' +
      '- operation="patch"：在当前白板增量增删子或改先手（传 addStones / removeCoords / nextPlayer，最安全常用）；\n' +
      '- operation="load_pattern"：将经 read_go_pattern 审阅确认的 patternId 写入白板（可选 includeMoves=false 只摆题干不带解答步进）；\n' +
      '- operation="setup"：清空并按明确坐标从零摆盘（传 boardSize / initialStones / initialPlayer / komi；严禁凭空编造死活或定式）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        operation: {
          type: Type.STRING,
          enum: ['patch', 'load_pattern', 'setup'],
          description: '白板写入模式：patch（增量增删子）、load_pattern（载入已审阅题库条目）、setup（按坐标全新摆盘）'
        },
        addStones: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              player: { type: Type.STRING, enum: ['B', 'W'] },
              coord: { type: Type.STRING }
            },
            required: ['player', 'coord']
          },
          description: '[仅 patch] 要新增或覆盖的黑白子列表'
        },
        removeCoords: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '[仅 patch] 要移除棋子的坐标列表'
        },
        nextPlayer: {
          type: Type.STRING,
          enum: ['B', 'W'],
          description: '[仅 patch] 修改接下来轮到哪方走'
        },
        patternId: {
          type: Type.STRING,
          description: '[仅 load_pattern] 经 read_go_pattern 审阅确认的条目 ID'
        },
        includeMoves: {
          type: Type.BOOLEAN,
          description: '[仅 load_pattern] 是否连带 SGF 步进谱一起载入（默认 true；false 则只摆初始题干）'
        },
        boardSize: {
          type: Type.INTEGER,
          description: '[仅 setup] 棋盘路数（9、13 或 19）'
        },
        initialStones: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              player: { type: Type.STRING, enum: ['B', 'W'] },
              coord: { type: Type.STRING }
            },
            required: ['player', 'coord']
          },
          description: '[仅 setup] 要摆在白板上的全量黑白子坐标列表'
        },
        initialPlayer: {
          type: Type.STRING,
          enum: ['B', 'W'],
          description: '[仅 setup] 先手方，默认 B'
        },
        komi: {
          type: Type.NUMBER,
          description: '[仅 setup] 贴目，残局/局部演示可设 0，默认 7.5'
        },
        annotations: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              coord: { type: Type.STRING },
              kind: { type: Type.STRING, enum: ['circle', 'triangle', 'square', 'label'] },
              color: { type: Type.STRING, enum: ['red', 'green', 'blue', 'amber'] },
              text: { type: Type.STRING }
            },
            required: ['coord', 'kind']
          },
          description: '[仅 patch / setup] 可选同步设置的盘面标注'
        }
      },
      required: ['operation']
    },
    schema: EditWhiteboardSchema,
    execute: async (args, { session, patternLibrary }) => {
      if (args.operation === 'patch') {
        const snap = session.studyPatchPosition({
          addStones: args.addStones,
          removeCoords: args.removeCoords,
          nextPlayer: args.nextPlayer,
          annotations: args.annotations?.map((a) => ({ ...a, color: a.color ?? 'green' })),
          fromAgent: true
        });
        return {
          ok: true,
          data: {
            operation: 'patch',
            workspaceMode: snap.workspaceMode,
            boardSize: snap.boardSize,
            stoneCount: snap.initialStones.length,
            nextPlayer: snap.nextPlayer,
            suspendedMatch: snap.suspendedMatch
          }
        };
      }

      if (args.operation === 'load_pattern') {
        if (!patternLibrary) {
          return {
            ok: false,
            errorCode: 'NOT_FOUND',
            errorMessage: '围棋教学资产库尚未加载'
          };
        }
        const record = patternLibrary.getById(args.patternId);
        if (!record) {
          return {
            ok: false,
            errorCode: 'NOT_FOUND',
            errorMessage: `未找到题库条目：${args.patternId}`
          };
        }
        const { snapshot, meta, pattern } = session.studyLoadPattern(record, true, {
          includeMoves: args.includeMoves ?? true
        });
        return {
          ok: true,
          data: {
            operation: 'load_pattern',
            pattern,
            includeMoves: args.includeMoves ?? true,
            boardSize: snapshot.boardSize,
            initialPlayer: snapshot.initialPlayer,
            initialStonesCount: snapshot.initialStones.length,
            totalSteps: meta.totalSteps,
            hasBranches: meta.hasBranches,
            currentComment: meta.currentComment,
            suspendedMatch: snapshot.suspendedMatch
          }
        };
      }

      const snap = session.studySetupPosition({
        boardSize: args.boardSize,
        initialStones: args.initialStones,
        initialPlayer: args.initialPlayer ?? 'B',
        komi: args.komi ?? 7.5,
        annotations: args.annotations?.map((a) => ({ ...a, color: a.color ?? 'green' })),
        subMode: 'explore',
        fromAgent: true
      });
      return {
        ok: true,
        data: {
          operation: 'setup',
          workspaceMode: snap.workspaceMode,
          boardSize: snap.boardSize,
          stoneCount: snap.initialStones.length,
          nextPlayer: snap.nextPlayer,
          suspendedMatch: snap.suspendedMatch
        }
      };
    }
  });

  // 9. load_skill (Stage 2: Progressive disclosure of domain methodology & references)
  registry.register({
    name: 'load_skill',
    description:
      '按需加载指定 Skill 的方法论文档（SKILL.md）或其 references 目录下的参考资料。接到具体围棋任务或 UI 操作咨询时，先按目录加载对应 Skill 再行动。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: {
          type: Type.STRING,
          description: 'Skill 名称（如 life-and-death-proof、pattern-teaching、ui-guide）'
        },
        referenceFile: {
          type: Type.STRING,
          description: '可选：读取该 Skill 下 references/ 中的特定参考文件名（如 workspace_controls.md）'
        }
      },
      required: ['name']
    },
    schema: z.object({
      name: z.string().min(1),
      referenceFile: z.string().min(1).optional()
    }),
    execute: async (args, { skillManager }) => {
      if (!skillManager) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          errorMessage: 'Skill 系统尚未加载'
        };
      }
      return skillManager.loadSkill(args.name, args.referenceFile);
    }
  });

  // 10. run_skill_script (Stage 2: Whitelisted pre-tested script runner — NO open bash)
  registry.register({
    name: 'run_skill_script',
    description:
      '受控执行白名单内的 Skill 预置确定性脚本（仅限 skills/<skillName>/scripts/ 下已有脚本，系统自动通过 stdin 注入当前盘面与选区 JSON，并返回结构化 JSON 结果；超时自动返回 TIMEOUT 诚实信号）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        skillName: {
          type: Type.STRING,
          description: '所属 Skill 名称（如 life-and-death-proof）'
        },
        scriptName: {
          type: Type.STRING,
          description: '脚本文件名（如 check_preconditions.mjs）'
        },
        input: {
          type: Type.OBJECT,
          description: '可选：传给脚本的 JSON 参数对象'
        },
        timeoutMs: {
          type: Type.INTEGER,
          description: '可选：超时毫秒数（500–15000，默认 5000）'
        }
      },
      required: ['skillName', 'scriptName']
    },
    schema: z.object({
      skillName: z.string().min(1),
      scriptName: z.string().min(1),
      input: z.record(z.unknown()).optional(),
      timeoutMs: z.number().int().min(500).max(15_000).optional()
    }),
    execute: async (args, { session, skillManager }) => {
      if (!skillManager) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          errorMessage: 'Skill 系统尚未加载'
        };
      }
      const snap = session.getSnapshot();
      return skillManager.runSkillScript({
        skillName: args.skillName,
        scriptName: args.scriptName,
        input: args.input,
        timeoutMs: args.timeoutMs,
        boardContext: {
          boardSize: snap.boardSize,
          board: snap.board,
          nextPlayer: snap.nextPlayer,
          koPoint: snap.koPoint,
          boardHash: session.getActiveBoardHash(),
          boardSelection: snap.boardSelection
        }
      });
    }
  });

  // 11. ask_human (Stage 2: Universal HITL suspend-and-resume negotiation primitive)
  registry.register({
    name: 'ask_human',
    description:
      '通用人工介入（Human-in-the-Loop）提问原语：当遇到需求不明确、多候选需用户挑选、求解前置条件或边界拿不准、漏风补子需确认、或收尾方式需拍板时，调用本工具暂停推理并向用户发问。若需要先在左盘标出参考点/拟补子，可先调用 board_overlay 再调用 ask_human。用户回复或提交左盘选区后，系统会自动从断点续跑。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        question: {
          type: Type.STRING,
          description: '清晰、简洁地说明当前疑问或需用户拍板的事项'
        },
        options: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING },
              label: { type: Type.STRING },
              description: { type: Type.STRING }
            },
            required: ['id', 'label']
          },
          description: '可选：供用户快速点击的选项列表（用户始终也可以自由打字回复）'
        },
        multiSelect: {
          type: Type.BOOLEAN,
          description: '可选：是否允许多选，默认 false'
        },
        expectBoardInput: {
          type: Type.STRING,
          enum: ['none', 'selection'],
          description: '可选：none（默认，纯对话/选项回复）或 selection（提示用户在左盘微调并提交 BoardSelection 选区）'
        }
      },
      required: ['question']
    },
    schema: z.object({
      question: z.string().min(1).max(600),
      options: z
        .array(
          z.object({
            id: z.string().min(1).max(40),
            label: z.string().min(1).max(80),
            description: z.string().max(160).optional()
          })
        )
        .max(6)
        .optional(),
      multiSelect: z.boolean().optional(),
      expectBoardInput: z.enum(['none', 'selection']).optional()
    }),
    execute: async (args) => {
      return {
        ok: true,
        data: {
          awaitingHumanInput: true,
          question: args.question,
          optionsCount: args.options?.length ?? 0,
          expectBoardInput: args.expectBoardInput ?? 'none'
        }
      };
    }
  });

  return registry;
}
