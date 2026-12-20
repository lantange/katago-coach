import { randomUUID } from 'node:crypto';
import { Type } from '@google/genai';
import { z } from 'zod';
import {
  BoardAnnotationSchema,
  BoardSizeSchema,
  CoordStringSchema,
  getOpponentProfileLabel,
  InitialStoneSchema,
  LocalRegionSchema,
  MoveCoordSchema,
  OPPONENT_PROFILE_OPTIONS,
  OpponentProfileSchema,
  PatternCategorySchema,
  PatternRegionTypeSchema,
  StoneColorSchema
} from '@katago-coach/shared';
import {
  computeScoreDeltaForMover,
  toPositionEvalSummary
} from '../analyzer/featureExtractor.js';
import { analyzePvSequence } from '../analyzer/pvAnalyzer.js';
import {
  inferLocalRegion,
  type NamedBoardArea
} from '../analyzer/localRegion.js';
import { gtpToPoint } from '../game/coords.js';
import {
  boardToHash,
  cloneBoard,
  getGroupAndLiberties,
  opponentOf,
  tryApplyMove
} from '../game/rules.js';
import { buildPositionAnalysisEntry, SessionError } from '../game/sessionManager.js';
import { buildBidirectionalAllowMoves } from '../katago/types.js';
import { parseSgf } from '../sgf/parser.js';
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

export function createCoachToolRegistry(): ToolRegistry {
  const registry = new ToolRegistry();

  // 1. evaluate_position
  registry.register({
    name: 'evaluate_position',
    description:
      '调用 KataGo（带同盘面缓存与代走快照复用）评估当前盘面，返回黑棋视角胜率、目差、Top 3 推荐着法与 PV 战术解码剧本（含逐手提子/打吃/气数/脱先与局部 ASCII 切片）、一选 vs 备选的领地/死活归因差值（moveOwnershipDiffs）、九宫格领地与判死孤棋摘要（不会改变热力图开关）。',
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

      // Local liberty info around last move if non-pass
      let lastMoveLiberties: number | undefined;
      if (snap.lastMove && snap.lastMove.coord !== 'pass') {
        const pt = gtpToPoint(snap.lastMove.coord, snap.boardSize);
        if (pt) {
          lastMoveLiberties = getGroupAndLiberties(snap.board, pt)?.liberties.length;
        }
      }

      // Fast-path 1: Reuse turn-T snapshot when user just asked "为什么要下这里？" right after assisted Top-1 move
      const assistedCtx = session.getAssistedMoveContext();
      if (
        snap.workspaceMode === 'match' &&
        assistedCtx &&
        assistedCtx.wasTopMove &&
        snap.turn === assistedCtx.turnBefore + 1 &&
        snap.lastMove?.coord.toUpperCase() === assistedCtx.playedCoord.toUpperCase()
      ) {
        const before = assistedCtx.beforeAnalysis;
        const top1Pv = before.summary.topMoves[0]?.pv ?? [];
        const continuationPvAfterAssistedMove =
          top1Pv.length > 1 && top1Pv[0].toUpperCase() === assistedCtx.playedCoord.toUpperCase()
            ? top1Pv.slice(1)
            : [];
        return {
          ok: true,
          data: {
            fromCache: true,
            reusedAssistedTopMoveSnapshot: true,
            turn: snap.turn,
            nextPlayer: snap.nextPlayer,
            lastMove: snap.lastMove
              ? { player: snap.lastMove.player, coord: snap.lastMove.coord }
              : null,
            lastMoveLiberties,
            lastMoveScoreDelta: 0,
            cachedPrevTurnTopMoves: before.summary.topMoves,
            continuationPvAfterAssistedMove,
            evaluation: before.summary,
            ownershipReport: before.ownershipReport,
            moveOwnershipDiffs: before.moveOwnershipDiffs,
            topPvAnalyses: before.topPvAnalyses
          }
        };
      }

      const useHumanContext =
        snap.workspaceMode === 'match' &&
        snap.opponentProfile !== 'superhuman' &&
        snap.hasHumanModel;
      const profileKey = useHumanContext ? snap.opponentProfile : '';

      // Fast-path 2: Same-position boardHash cache hit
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

  // 2. simulate_line
  registry.register({
    name: 'simulate_line',
    description:
      '推演学生提出的假设着法序列（例如“如果我下在 D4 会怎样？”），严格校验合法性并调用 KataGo 返回目差对比与后续 PV。',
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
          simulatedMoves: simTuples,
          scoreDeltaForMover: scoreDeltaForFirstMover,
          afterEvaluation: afterSummary,
          refutationAnalysis
        }
      };
    }
  });

  // 3. infer_local_region
  registry.register({
    name: 'infer_local_region',
    description:
      '根据方位（top_left/top_right/bottom_left/bottom_right/center）或锚点坐标自动推导局部试炼矩形框。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        area: {
          type: Type.STRING,
          enum: ['top_left', 'top_right', 'bottom_left', 'bottom_right', 'center'],
          description: '棋盘方位名称'
        },
        anchorCoord: {
          type: Type.STRING,
          description: '中心锚点坐标（如 R14），不传则默认围绕最后一手'
        },
        padding: {
          type: Type.INTEGER,
          description: '外扩路数，默认 2'
        }
      }
    },
    schema: z.object({
      area: z.enum(['top_left', 'top_right', 'bottom_left', 'bottom_right', 'center']).optional(),
      anchorCoord: CoordStringSchema.optional(),
      padding: z.number().int().min(1).max(5).optional()
    }),
    execute: async (args, { session }) => {
      const snap = session.getSnapshot();
      const lastNonPass = [...session.getMovesHistory()]
        .reverse()
        .find((m) => m.coord !== 'pass');
      const region = inferLocalRegion(snap.boardSize, snap.board, {
        area: args.area as NamedBoardArea | undefined,
        anchorCoord: args.anchorCoord ?? lastNonPass?.coord,
        padding: args.padding
      });
      return {
        ok: true,
        data: { region, boardSize: snap.boardSize }
      };
    }
  });

  // 4. play_move_for_user
  registry.register({
    name: 'play_move_for_user',
    description:
      '替学生在当前主线落一步棋（若不指定坐标则自动用 KataGo 选最优手），缓存该手前后的分析快照，并保持左盘锁定以便学生追问原因。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        coord: {
          type: Type.STRING,
          description: '可选指定坐标；不传则自动使用 KataGo 最优手'
        }
      }
    },
    schema: z.object({
      coord: CoordStringSchema.optional()
    }),
    execute: async (args, { session, katagoEngine, collector }) => {
      const snap = session.getSnapshot();
      const useHumanContext =
        snap.workspaceMode === 'match' &&
        snap.opponentProfile !== 'superhuman' &&
        snap.hasHumanModel;
      const profileKey = useHumanContext ? snap.opponentProfile : '';

      let beforeAnalysis = session.getCachedPositionAnalysis({
        minVisits: 200,
        profile: profileKey
      });

      if (!beforeAnalysis) {
        const moves = session
          .getMovesHistory()
          .map((m) => [m.player, m.coord] as ['B' | 'W', string]);
        const initFields = getInitialKataGoFields(session);
        const evalRes = await katagoEngine.analyze({
          id: `assist_${snap.gameId}_t${snap.turn}_${Date.now()}`,
          boardXSize: snap.boardSize,
          boardYSize: snap.boardSize,
          rules: 'chinese',
          komi: snap.komi,
          ...initFields,
          moves,
          maxVisits: 200,
          includePolicy: useHumanContext ? true : undefined,
          includeOwnership: true,
          includeMovesOwnership: true,
          overrideSettings: useHumanContext ? { humanSLProfile: snap.opponentProfile } : undefined
        });

        beforeAnalysis = buildPositionAnalysisEntry({
          board: snap.board,
          boardHash: session.getActiveBoardHash(),
          nextPlayer: snap.nextPlayer,
          prevBoardHashBeforeOpponent: session.getPrevBoardHashBeforeOpponent(),
          lastMoveCoord: snap.lastMove?.coord ?? null,
          maxVisits: 200,
          katagoResult: evalRes
        });
        session.cachePositionAnalysis(beforeAnalysis, { profile: profileKey });
      }

      session.cacheTurnEvaluation(snap.turn, beforeAnalysis.summary);

      const top1Move = beforeAnalysis.summary.topMoves.find(
        (m) => m.move.toLowerCase() !== 'pass'
      )?.move;
      const chosen = args.coord?.toUpperCase() ?? top1Move?.toUpperCase();

      if (!chosen) {
        return {
          ok: false,
          errorCode: 'ILLEGAL_MOVE',
          errorMessage: '当前盘面没有可推荐的落子点'
        };
      }

      const wasTopMove = top1Move !== undefined && chosen === top1Move.toUpperCase();
      const afterSnap = session.assistPlayMoveForUser(chosen);
      session.setAssistedMoveContext({
        turnBefore: snap.turn,
        playedCoord: chosen,
        wasTopMove,
        beforeAnalysis
      });

      // Attach standard choices for Scenario 1
      collector.choices = [
        { id: 'ask_why_move', label: '为什么要下这里？', action: 'continue_chat' },
        { id: 'undo_assisted', label: '不满意，撤回这一步', action: 'undo_assisted_move' },
        { id: 'let_ai_continue', label: '明白了，让对手继续', action: 'let_ai_respond' }
      ];

      return {
        ok: true,
        data: {
          playedCoord: chosen,
          turn: afterSnap.turn,
          topMovesBefore: beforeAnalysis.summary.topMoves,
          moveOwnershipDiffs: beforeAnalysis.moveOwnershipDiffs
        }
      };
    }
  });

  // 5. demonstrate_variation
  registry.register({
    name: 'demonstrate_variation',
    description:
      '将 KataGo 返回的合法变化图（PV）推送为右侧可点击变化图卡片，学生在左侧棋盘只读步进观看。严禁编造非法坐标。',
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

      // Attach deterministic per-step tactical captions for left-board stepper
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

  // 6. annotate_board
  registry.register({
    name: 'annotate_board',
    description: '在左侧棋盘指定坐标上绘制圆圈或文字标注（例如红圈标失误、绿圈标正解）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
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
        }
      },
      required: ['annotations']
    },
    schema: z.object({
      annotations: z.array(BoardAnnotationSchema).max(12)
    }),
    execute: async (args, { session }) => {
      const snap = session.getSnapshot();
      for (const ann of args.annotations) {
        if (!gtpToPoint(ann.coord, snap.boardSize)) {
          return {
            ok: false,
            errorCode: 'ILLEGAL_MOVE',
            errorMessage: `标注坐标 ${ann.coord} 超出 ${snap.boardSize}×${snap.boardSize} 棋盘范围`
          };
        }
      }
      session.setAnnotations(
        args.annotations.map((a) => ({ ...a, color: a.color ?? 'green' }))
      );
      return { ok: true, data: { count: args.annotations.length } };
    }
  });

  // 7. manage_local_trial
  registry.register({
    name: 'manage_local_trial',
    description:
      '管理局部试炼场：preview（在棋盘预览范围并询问确认）、request_user_select（开放鼠标拉框）、start（正式开始局部厮杀并解锁框内棋盘）、exit（退出试炼无损回实战主线）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          enum: ['preview', 'request_user_select', 'start', 'exit']
        },
        region: {
          type: Type.OBJECT,
          properties: {
            minRow: { type: Type.INTEGER },
            maxRow: { type: Type.INTEGER },
            minCol: { type: Type.INTEGER },
            maxCol: { type: Type.INTEGER }
          }
        }
      },
      required: ['action']
    },
    schema: z.object({
      action: z.enum(['preview', 'request_user_select', 'start', 'exit']),
      region: LocalRegionSchema.optional()
    }),
    execute: async (args, { session, collector }) => {
      if (args.action === 'preview') {
        const snap = session.getSnapshot();
        const region =
          args.region ??
          inferLocalRegion(snap.boardSize, snap.board, {
            anchorCoord: snap.lastMove?.coord !== 'pass' ? snap.lastMove?.coord : undefined
          });
        session.setPreviewLocalRegion(region);
        collector.choices = [
          {
            id: 'start_local_trial_now',
            label: '范围合适，开始局部厮杀',
            action: 'start_local_trial',
            payload: { region }
          },
          {
            id: 'manual_select_region',
            label: '让我在棋盘上重新框选',
            action: 'select_region'
          },
          {
            id: 'cancel_local_trial',
            label: '算了，回到实战',
            action: 'release_control'
          }
        ];
        return { ok: true, data: { status: 'previewing', region } };
      }

      if (args.action === 'request_user_select') {
        session.enterRegionSelecting();
        return { ok: true, data: { status: 'waiting_for_user_drag_region' } };
      }

      if (args.action === 'start') {
        const snap = session.enterLocalTrial(args.region);
        return {
          ok: true,
          data: { status: 'started', localRegion: snap.localRegion, baseTurn: snap.localTrialBaseTurn }
        };
      }

      const restored = session.exitLocalTrial();
      return { ok: true, data: { status: 'exited', turn: restored.turn } };
    }
  });

  // 8. game_session_action
  registry.register({
    name: 'game_session_action',
    description:
      '统一执行对局级操作：undo（悔棋两手）、save（保存当前棋局与对话）、list_games（列出本地存档）、load_game（打开存档）、new_game（新开对局，若有未保存改动会返回 NEEDS_SAVE_CONFIRMATION 提示确认）、set_opponent_profile（盘中随时动态切换 AI 对手级别，如 superhuman / rank_15k / rank_5k / rank_3d / proyear_2020）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          enum: ['undo', 'save', 'list_games', 'load_game', 'new_game', 'set_opponent_profile']
        },
        boardSize: { type: Type.INTEGER, description: '棋盘路数，仅支持 9、13 或 19' },
        userColor: { type: Type.STRING, enum: ['B', 'W'] },
        opponentProfile: {
          type: Type.STRING,
          enum: OPPONENT_PROFILE_OPTIONS.map((o) => o.value),
          description: '对手级别（superhuman 超人类，或 rank_20k..rank_9d / proyear_2020 人类段位）'
        },
        gameId: { type: Type.STRING },
        forceDiscardUnsaved: { type: Type.BOOLEAN }
      },
      required: ['action']
    },
    schema: z.object({
      action: z.enum(['undo', 'save', 'list_games', 'load_game', 'new_game', 'set_opponent_profile']),
      boardSize: BoardSizeSchema.optional(),
      userColor: StoneColorSchema.optional(),
      opponentProfile: OpponentProfileSchema.optional(),
      gameId: z.string().optional(),
      forceDiscardUnsaved: z.boolean().optional()
    }),
    execute: async (args, { session, collector }) => {
      if (args.action === 'save') {
        const saved = await session.saveGame();
        return { ok: true, data: { savedGameId: saved.meta.gameId, updatedAt: saved.meta.updatedAt } };
      }

      if (args.action === 'list_games') {
        const games = await session.listSavedGames();
        return { ok: true, data: { games } };
      }

      if (args.action === 'undo') {
        // Temporarily check if undo is valid by checking moves history & user turn
        const snap = session.getSnapshot();
        if (snap.nextPlayer !== snap.userColor) {
          // If teacher just assisted a move, undo that single assisted move
          const after = await session.releaseBoardControl({ onPendingAiTurn: 'undo_assisted_move' });
          return { ok: true, data: { turn: after.turn, note: '已撤回刚才老师代走的这手棋' } };
        }
        // Release to perform validated undo cleanly
        await session.releaseBoardControl();
        const afterUndo = session.userUndo();
        return { ok: true, data: { turn: afterUndo.turn } };
      }

      if (args.action === 'set_opponent_profile') {
        if (!args.opponentProfile) {
          return { ok: false, errorCode: 'INVALID_ARGS', errorMessage: '缺少 opponentProfile' };
        }
        const next = session.setOpponentProfile(args.opponentProfile);
        return {
          ok: true,
          data: {
            opponentProfile: next.opponentProfile,
            label: getOpponentProfileLabel(next.opponentProfile),
            note: '已动态切换对手级别，从对手下一手开始生效'
          }
        };
      }

      if (args.action === 'new_game') {
        const snap = session.getSnapshot();
        const boardSize = args.boardSize ?? snap.boardSize;
        const userColor = args.userColor ?? snap.userColor;
        const opponentProfile = args.opponentProfile ?? snap.opponentProfile;
        try {
          const next = await session.newGame({
            boardSize,
            userColor,
            opponentProfile,
            forceDiscardUnsaved: args.forceDiscardUnsaved ?? false
          });
          return {
            ok: true,
            data: {
              status: 'started_new_game',
              gameId: next.gameId,
              boardSize,
              userColor,
              opponentProfile: next.opponentProfile
            }
          };
        } catch (err) {
          if (err instanceof SessionError && err.code === 'UNSAVED_CHANGES') {
            collector.choices = [
              {
                id: 'save_and_new',
                label: '保存当前棋局并开新局',
                action: 'save_and_new_game',
                payload: { boardSize, userColor }
              },
              {
                id: 'discard_and_new',
                label: '不保存，直接开新局',
                action: 'discard_and_new_game',
                payload: { boardSize, userColor }
              },
              {
                id: 'cancel_new',
                label: '取消，继续下这盘',
                action: 'release_control'
              }
            ];
            return {
              ok: false,
              errorCode: 'NEEDS_SAVE_CONFIRMATION',
              errorMessage: '当前对局有未保存改动，请向用户确认是否先保存再开新局。'
            };
          }
          throw err;
        }
      }

      if (args.action === 'load_game') {
        if (!args.gameId) {
          return { ok: false, errorCode: 'INVALID_ARGS', errorMessage: '缺少 gameId' };
        }
        const loaded = await session.loadGame(args.gameId, args.forceDiscardUnsaved ?? false);
        return { ok: true, data: { status: 'loaded', gameId: loaded.gameId, turn: loaded.turn } };
      }

      return { ok: false, errorCode: 'INVALID_ARGS', errorMessage: '未知操作' };
    }
  });

  // 9. release_board_control
  registry.register({
    name: 'release_board_control',
    description:
      '结束本次教学对话并将操作控制权交还给左侧棋盘。若刚替用户落子导致轮到对手，必须指定 onPendingAiTurn（let_ai_play 或 undo_assisted_move）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        onPendingAiTurn: {
          type: Type.STRING,
          enum: ['let_ai_play', 'undo_assisted_move']
        }
      }
    },
    schema: z.object({
      onPendingAiTurn: z.enum(['let_ai_play', 'undo_assisted_move']).optional()
    }),
    execute: async (args, { session }) => {
      const snap = await session.releaseBoardControl({
        onPendingAiTurn: args.onPendingAiTurn
      });
      return {
        ok: true,
        data: { controlState: snap.controlState, turn: snap.turn, canPlayMove: snap.permissions.canPlayMove }
      };
    }
  });

  // 10. switch_workspace_mode (M2.1: Scheme B suspend/restore)
  registry.register({
    name: 'switch_workspace_mode',
    description:
      '切换左侧棋盘工作模式：enter_study（挂起当前实战并进入临时摆棋白板，可选复制当前实战局面到白板研究）或 return_to_match（丢弃临时白板，无损返回后台挂起的实战对局）。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          enum: ['enter_study', 'return_to_match']
        },
        copyFromMatch: {
          type: Type.BOOLEAN,
          description: '进入白板时是否将当前实战盘面复制过去自由研究'
        },
        boardSize: {
          type: Type.INTEGER,
          description: '新白板棋盘路数（9、13 或 19），copyFromMatch=true 时忽略'
        }
      },
      required: ['action']
    },
    schema: z.object({
      action: z.enum(['enter_study', 'return_to_match']),
      copyFromMatch: z.boolean().optional(),
      boardSize: BoardSizeSchema.optional()
    }),
    execute: async (args, { session }) => {
      if (args.action === 'return_to_match') {
        const snap = session.returnToMatch();
        return {
          ok: true,
          data: {
            workspaceMode: snap.workspaceMode,
            turn: snap.turn,
            boardSize: snap.boardSize,
            note: '已丢弃临时白板，无损返回原实战对局'
          }
        };
      }
      const snap = session.enterStudyMode({
        copyFromMatch: args.copyFromMatch,
        boardSize: args.boardSize,
        fromAgent: true
      });
      return {
        ok: true,
        data: {
          workspaceMode: snap.workspaceMode,
          boardSize: snap.boardSize,
          initialStoneCount: snap.initialStones.length,
          suspendedMatch: snap.suspendedMatch
        }
      };
    }
  });

  // 11. setup_board_position (M2.1: Whiteboard arbitrary setup with deterministic validation)
  registry.register({
    name: 'setup_board_position',
    description:
      '在临时摆棋白板上摆出指定的静态棋子局面（自动挂起原实战并校验坐标合法性与无 0 气死子）。适合按用户明确给出的坐标摆棋演示。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        boardSize: { type: Type.INTEGER, description: '棋盘路数（9、13 或 19）' },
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
          description: '要摆在白板上的黑白子坐标列表'
        },
        initialPlayer: { type: Type.STRING, enum: ['B', 'W'], description: '接下来轮到哪方走，默认 B' },
        komi: { type: Type.NUMBER, description: '贴目，残局/局部演示可设 0，默认 7.5' },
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
        }
      },
      required: ['initialStones']
    },
    schema: z.object({
      boardSize: BoardSizeSchema.optional(),
      initialStones: z.array(InitialStoneSchema).max(200),
      initialPlayer: StoneColorSchema.optional(),
      komi: z.number().optional(),
      annotations: z.array(BoardAnnotationSchema).max(12).optional()
    }),
    execute: async (args, { session }) => {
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
          workspaceMode: snap.workspaceMode,
          boardSize: snap.boardSize,
          stoneCount: snap.initialStones.length,
          nextPlayer: snap.nextPlayer,
          suspendedMatch: snap.suspendedMatch
        }
      };
    }
  });

  // 12. toggle_ownership_heatmap (M2.1: Ownership territory & dead-stone overlay)
  registry.register({
    name: 'toggle_ownership_heatmap',
    description:
      '【仅限用户明确要求在界面上打开或关闭热力图时调用】切换左侧棋盘的领地与死子热力图图层。若只是需要评估局面、判断死活或分析地盘大小，请调用 evaluate_position（已自带 ownershipReport），切勿擅自开启热力图。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        enabled: {
          type: Type.BOOLEAN,
          description: 'true 开启热力图，false 关闭热力图'
        }
      },
      required: ['enabled']
    },
    schema: z.object({
      enabled: z.boolean()
    }),
    execute: async (args, { session }) => {
      const { snapshot, report } = await session.toggleHeatmap(args.enabled);
      return {
        ok: true,
        data: {
          enabled: args.enabled,
          workspaceMode: snapshot.workspaceMode,
          report
        }
      };
    }
  });

  // 14. import_sgf_content (M2.2: Import standard FF[4] SGF into study replay whiteboard)
  registry.register({
    name: 'import_sgf_content',
    description:
      '当用户在对话中直接粘贴 SGF 棋谱文本（以 "(;" 开头）时调用，解析 SGF 并挂起当前实战、切入临时白板打谱模式。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        sgfContent: {
          type: Type.STRING,
          description: '完整的 SGF 棋谱文本（以 "(;" 开头）'
        }
      },
      required: ['sgfContent']
    },
    schema: z.object({
      sgfContent: z.string().min(1)
    }),
    execute: async (args, { session }) => {
      try {
        const { snapshot, meta } = session.importSgfToStudy(args.sgfContent, true);
        return {
          ok: true,
          data: {
            boardSize: snapshot.boardSize,
            komi: snapshot.komi,
            initialStonesCount: snapshot.initialStones.length,
            meta,
            suspendedMatch: snapshot.suspendedMatch
          }
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }
  });

  // 15. search_go_patterns (Pattern Library search — returns metadata only, never raw SGF)
  registry.register({
    name: 'search_go_patterns',
    description:
      '从内置围棋教学资产库（4951 条已清洗打标的死活题、手筋、定式、职业名局与基础棋形）中检索棋谱元数据。当学生要求出死活题、学手筋、看定式或赏析名局时调用；仅返回结构化元数据与教学提示（不含原始 SGF），选中后再调用 load_go_pattern 摆盘。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        keyword: {
          type: Type.STRING,
          description: '检索关键词（空格分隔多个词），如："星位 小飞挂"、"点眼"、"打劫"、"赵治勋"、"AlphaGo"'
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
        boardSize: {
          type: Type.INTEGER,
          description: '可选，限定棋盘路数（如 13 或 19）'
        },
        hasMarks: {
          type: Type.BOOLEAN,
          description: '可选，true 表示只检索带盘面字母/图形标注的棋谱'
        },
        random: {
          type: Type.BOOLEAN,
          description: '可选，true 表示在命中结果中随机抽题（适合学生要求“随机出一道死活题”）'
        },
        limit: {
          type: Type.INTEGER,
          description: '返回条数，默认 5，最大 10'
        }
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

  // 16. load_go_pattern (Load a selected pattern from Pattern Library onto study whiteboard)
  registry.register({
    name: 'load_go_pattern',
    description:
      '按 patternId 从内置教学资产库加载指定棋谱/死活题/定式/名局到临时白板（自动挂起当前实战），返回该条目的教学要点、标记字母与打谱步数信息。严禁编造不存在的 patternId，必须先通过 search_go_patterns 获取。',
    parameters: {
      type: Type.OBJECT,
      properties: {
        patternId: {
          type: Type.STRING,
          description: '由 search_go_patterns 返回的条目 ID（如 sgf_2cfc68db24a5）'
        }
      },
      required: ['patternId']
    },
    schema: z.object({
      patternId: z.string().min(1)
    }),
    execute: async (args, { session, patternLibrary, collector }) => {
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
      const { snapshot, meta, pattern } = session.studyLoadPattern(record, true);

      // For short basic_shape teaching demos, also push mainline sequence as a clickable variation card
      let demoMoves: Array<{ player: 'B' | 'W'; coord: string; caption: string }> | undefined;
      if (record.category === 'basic_shape' && meta.totalSteps > 0 && meta.totalSteps <= 15) {
        try {
          const doc = parseSgf(record.clean_sgf);
          const mainlineCoords: string[] = [];
          let demoTitle = pattern.name;
          let cursor = doc.root;
          while (cursor.children.length > 0) {
            cursor = cursor.children[0];
            if (mainlineCoords.length === 0 && cursor.comment) {
              demoTitle = cursor.comment;
            }
            if (cursor.move) {
              mainlineCoords.push(cursor.move.coord);
            }
          }
          if (mainlineCoords.length > 0) {
            const pvDecoded = analyzePvSequence(snapshot.board, snapshot.nextPlayer, mainlineCoords, {
              includeLocalCrops: false
            });
            demoMoves = pvDecoded.steps.map((s) => ({
              player: s.player,
              coord: s.coord,
              caption: s.caption
            }));
            if (demoMoves.length > 0) {
              collector.variations.push({
                variationId: randomUUID().slice(0, 8),
                title: demoTitle,
                baseTurn: 0,
                baseBoard: cloneBoard(snapshot.board),
                moves: demoMoves,
                description: pattern.purpose
              });
            }
          }
        } catch {
          // Non-fatal: SGF replay bar still provides full step navigation
        }
      }

      return {
        ok: true,
        data: {
          pattern,
          boardSize: snapshot.boardSize,
          initialPlayer: snapshot.initialPlayer,
          initialStonesCount: snapshot.initialStones.length,
          totalSteps: meta.totalSteps,
          hasBranches: meta.hasBranches,
          currentComment: meta.currentComment,
          demoMoves,
          suspendedMatch: snapshot.suspendedMatch
        }
      };
    }
  });

  return registry;
}
