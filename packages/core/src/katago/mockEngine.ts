import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isKataGoErrorResponse,
  KataGoAnalysisRequestSchema,
  KataGoAnalysisResponseSchema,
  type BoardSize,
  type KataGoAllowMoveSpec,
  type KataGoAnalysisRequest,
  type KataGoAnalysisResponse,
  type KataGoErrorResponse,
  type KataGoMoveInfo,
  type StoneColor
} from '@katago-coach/shared';
import { gtpToPoint, pointToFlatIndex } from '../game/coords.js';
import {
  boardToHash,
  createEmptyBoard,
  listLegalMoves,
  opponentOf,
  tryApplyMove
} from '../game/rules.js';
import {
  KataGoEngineError,
  type KataGoAnalyzeResult,
  type KataGoEngine
} from './types.js';

type RecordedPair = {
  request: Record<string, unknown>;
  response: KataGoAnalysisResponse | KataGoErrorResponse;
};

function normalizeAllowMoves(allowMoves?: KataGoAllowMoveSpec[]): string {
  if (!allowMoves || allowMoves.length === 0) return '';
  return JSON.stringify(
    [...allowMoves]
      .map((spec) => ({
        player: spec.player,
        moves: [...spec.moves].map((m) => m.toUpperCase()).sort(),
        untilDepth: spec.untilDepth
      }))
      .sort((a, b) => a.player.localeCompare(b.player))
  );
}

function makeReplayKey(req: {
  boardXSize: number;
  boardYSize: number;
  initialStones?: Array<[string, string]>;
  initialPlayer?: string;
  moves?: Array<[string, string]>;
  allowMoves?: KataGoAllowMoveSpec[];
  overrideSettings?: Record<string, unknown>;
}): string {
  const initStones = (req.initialStones ?? [])
    .map(([p, c]) => `${p}:${c.toUpperCase()}`)
    .sort();
  const moves = (req.moves ?? []).map(([p, c]) => `${p}:${c.toUpperCase()}`);
  const humanProfile =
    typeof req.overrideSettings?.humanSLProfile === 'string'
      ? req.overrideSettings.humanSLProfile
      : '';
  return JSON.stringify({
    x: req.boardXSize,
    y: req.boardYSize,
    init: initStones,
    initPlayer: req.initialPlayer ?? '',
    moves,
    allow: normalizeAllowMoves(req.allowMoves),
    profile: humanProfile
  });
}

function extractRecordedPairs(data: Record<string, unknown>): RecordedPair[] {
  const pairs: RecordedPair[] = [];

  // Single { request, response }
  if (data.request && data.response && typeof data.request === 'object') {
    pairs.push({
      request: data.request as Record<string, unknown>,
      response: data.response as KataGoAnalysisResponse | KataGoErrorResponse
    });
  }

  // cases: [{ request, response }]
  if (Array.isArray(data.cases)) {
    for (const c of data.cases) {
      if (c && typeof c === 'object' && 'request' in c && 'response' in c) {
        pairs.push({
          request: (c as { request: Record<string, unknown> }).request,
          response: (c as { response: KataGoAnalysisResponse | KataGoErrorResponse }).response
        });
      }
    }
  }

  // 02_move_diagnosis: before + after.{good_move, common_vulgar_move, blunder}
  if (data.before && typeof data.before === 'object' && 'request' in data.before && 'response' in data.before) {
    pairs.push({
      request: (data.before as { request: Record<string, unknown> }).request,
      response: (data.before as { response: KataGoAnalysisResponse }).response
    });
  }
  if (data.after && typeof data.after === 'object') {
    for (const val of Object.values(data.after as Record<string, unknown>)) {
      if (val && typeof val === 'object' && 'request' in val && 'response' in val) {
        pairs.push({
          request: (val as { request: Record<string, unknown> }).request,
          response: (val as { response: KataGoAnalysisResponse }).response
        });
      }
    }
  }

  // 04_local_trial_allow_moves: root, temptationRefutations[], interactiveStep2
  if (data.root && typeof data.root === 'object' && 'request' in data.root && 'response' in data.root) {
    pairs.push({
      request: (data.root as { request: Record<string, unknown> }).request,
      response: (data.root as { response: KataGoAnalysisResponse }).response
    });
  }
  if (Array.isArray(data.temptationRefutations)) {
    for (const item of data.temptationRefutations) {
      if (item && typeof item === 'object' && 'request' in item && 'response' in item) {
        pairs.push({
          request: (item as { request: Record<string, unknown> }).request,
          response: (item as { response: KataGoAnalysisResponse }).response
        });
      }
    }
  }
  if (
    data.interactiveStep2 &&
    typeof data.interactiveStep2 === 'object' &&
    'request' in data.interactiveStep2 &&
    'response' in data.interactiveStep2
  ) {
    pairs.push({
      request: (data.interactiveStep2 as { request: Record<string, unknown> }).request,
      response: (data.interactiveStep2 as { response: KataGoAnalysisResponse }).response
    });
  }

  return pairs;
}

export interface MockKataGoEngineOptions {
  fixturesDir?: string;
}

/**
 * Offline two-tier Mock KataGo Engine:
 * - Tier 1 (Exact Replay): matches recorded requests from fixtures/katago/01..07.
 * - Tier 2 (Fallback Generator): deterministically simulates the board, enforces allowMoves,
 *   and produces schema-valid Black-perspective responses for any arbitrary position.
 */
export class MockKataGoEngine implements KataGoEngine {
  private readonly fixturesDir?: string;
  private readonly replayIndex = new Map<string, KataGoAnalysisResponse | KataGoErrorResponse>();
  private loaded = false;

  constructor(options: MockKataGoEngineOptions = {}) {
    this.fixturesDir = options.fixturesDir;
  }

  async loadFixtures(): Promise<number> {
    if (this.loaded) return this.replayIndex.size;
    this.loaded = true;

    if (!this.fixturesDir) return 0;

    let files: string[];
    try {
      files = await readdir(this.fixturesDir);
    } catch {
      return 0;
    }

    for (const file of files.filter((f) => /^\d\d_.*\.json$/.test(f)).sort()) {
      const raw = await readFile(path.join(this.fixturesDir, file), 'utf8');
      const data = JSON.parse(raw) as Record<string, unknown>;
      for (const pair of extractRecordedPairs(data)) {
        const req = pair.request;
        if (typeof req.boardXSize !== 'number' || typeof req.boardYSize !== 'number') continue;
        const key = makeReplayKey({
          boardXSize: req.boardXSize,
          boardYSize: req.boardYSize,
          initialStones: req.initialStones as Array<[string, string]> | undefined,
          initialPlayer: req.initialPlayer as string | undefined,
          moves: req.moves as Array<[string, string]> | undefined,
          allowMoves: req.allowMoves as KataGoAllowMoveSpec[] | undefined,
          overrideSettings: req.overrideSettings as Record<string, unknown> | undefined
        });
        this.replayIndex.set(key, pair.response);
        // Also index a profile-agnostic fallback key when fixture specifies a humanSLProfile
        // (only if no explicit superhuman fixture already occupies that key and response is not an error)
        if (
          req.overrideSettings &&
          typeof (req.overrideSettings as Record<string, unknown>).humanSLProfile === 'string' &&
          !isKataGoErrorResponse(pair.response)
        ) {
          const noProfileKey = makeReplayKey({
            boardXSize: req.boardXSize,
            boardYSize: req.boardYSize,
            initialStones: req.initialStones as Array<[string, string]> | undefined,
            initialPlayer: req.initialPlayer as string | undefined,
            moves: req.moves as Array<[string, string]> | undefined,
            allowMoves: req.allowMoves as KataGoAllowMoveSpec[] | undefined,
            overrideSettings: undefined
          });
          if (!this.replayIndex.has(noProfileKey)) {
            this.replayIndex.set(noProfileKey, pair.response);
          }
        }
      }
    }

    return this.replayIndex.size;
  }

  async analyze(request: KataGoAnalysisRequest): Promise<KataGoAnalyzeResult> {
    const req = KataGoAnalysisRequestSchema.parse(request);
    await this.loadFixtures();

    // Tier 1: Exact Replay (with profile match first, then profile-agnostic fallback)
    const exactKey = makeReplayKey(req);
    let recorded = this.replayIndex.get(exactKey);
    if (!recorded && req.overrideSettings?.humanSLProfile) {
      const noProfileKey = makeReplayKey({ ...req, overrideSettings: undefined });
      recorded = this.replayIndex.get(noProfileKey);
    }

    if (recorded) {
      if (isKataGoErrorResponse(recorded)) {
        throw new KataGoEngineError(recorded.error, {
          queryId: req.id,
          field: recorded.field
        });
      }
      const validated = KataGoAnalysisResponseSchema.parse({
        ...recorded,
        id: req.id
      });
      return { response: validated, source: 'fixture_replay' };
    }

    // Tier 2: Deterministic Fallback Generator
    return {
      response: this.generateFallbackResponse(req),
      source: 'mock_fallback'
    };
  }

  private generateFallbackResponse(req: KataGoAnalysisRequest): KataGoAnalysisResponse {
    const boardSize = req.boardXSize as BoardSize;
    let board = createEmptyBoard(boardSize);

    // Apply initialStones
    for (const [color, coord] of req.initialStones ?? []) {
      const pt = gtpToPoint(coord, boardSize);
      if (!pt) {
        throw new KataGoEngineError(`Could not parse board location: ${coord}`, {
          queryId: req.id,
          field: 'initialStones'
        });
      }
      board[pt.row][pt.col] = color;
    }

    let prevHashBeforeOpponent: string | null = null;
    let prevHash = boardToHash(board);

    for (const [color, rawCoord] of req.moves) {
      const coord = rawCoord.toLowerCase() === 'pass' ? 'pass' : rawCoord.toUpperCase();
      const applied = tryApplyMove(board, color, coord, prevHashBeforeOpponent);
      if (!applied.ok) {
        throw new KataGoEngineError(applied.message, {
          queryId: req.id,
          field: 'moves'
        });
      }
      prevHashBeforeOpponent = prevHash;
      prevHash = applied.boardHash;
      board = applied.board;
    }

    const currentPlayer: StoneColor =
      req.moves.length > 0
        ? opponentOf(req.moves[req.moves.length - 1][0])
        : (req.initialPlayer ?? 'B');

    let legal = listLegalMoves(board, currentPlayer, prevHashBeforeOpponent);

    // Strictly enforce allowMoves for currentPlayer if provided
    const allowSpec = req.allowMoves?.find((s) => s.player === currentPlayer);
    if (allowSpec) {
      const allowedSet = new Set(allowSpec.moves.map((m) => m.toUpperCase()));
      legal = legal.filter((m) => allowedSet.has(m.toUpperCase()));
    }

    // Rank legal moves deterministically (near last move if any, otherwise near center)
    const lastNonPass = [...req.moves]
      .reverse()
      .find(([, c]) => c.toLowerCase() !== 'pass');
    const anchor = lastNonPass
      ? gtpToPoint(lastNonPass[1], boardSize) ?? {
          row: (boardSize - 1) / 2,
          col: (boardSize - 1) / 2
        }
      : { row: (boardSize - 1) / 2, col: (boardSize - 1) / 2 };

    legal.sort((a, b) => {
      const pa = gtpToPoint(a, boardSize)!;
      const pb = gtpToPoint(b, boardSize)!;
      const da = Math.abs(pa.row - anchor.row) + Math.abs(pa.col - anchor.col);
      const db = Math.abs(pb.row - anchor.row) + Math.abs(pb.col - anchor.col);
      if (da !== db) return da - db;
      return a.localeCompare(b);
    });

    // Simple Black-perspective score heuristic
    let blackCount = 0;
    let whiteCount = 0;
    for (const row of board) {
      for (const cell of row) {
        if (cell === 'B') blackCount++;
        else if (cell === 'W') whiteCount++;
      }
    }
    const baseScoreLead = Number(((blackCount - whiteCount) * 0.6 - req.komi * 0.15).toFixed(2));
    const baseWinrate = Number((1 / (1 + Math.exp(-baseScoreLead / 6))).toFixed(4));
    const visits = req.maxVisits ?? 200;

    const topCandidates = legal.length > 0 ? legal.slice(0, 3) : ['pass'];
    const moveInfos: KataGoMoveInfo[] = topCandidates.map((move, idx) => {
      const delta = idx * -0.45 * (currentPlayer === 'B' ? 1 : -1);
      const scoreLead = Number((baseScoreLead + delta).toFixed(2));
      const winrate = Number((1 / (1 + Math.exp(-scoreLead / 6))).toFixed(4));
      const pv = this.buildMockPv(
        board,
        currentPlayer,
        move,
        prevHashBeforeOpponent,
        req.allowMoves,
        3
      );
      let moveOwnership: number[] | undefined;
      if (req.includeMovesOwnership) {
        const applied = tryApplyMove(board, currentPlayer, move, prevHashBeforeOpponent);
        moveOwnership = this.computeFallbackOwnership(applied.ok ? applied.board : board);
      }
      return {
        move,
        order: idx,
        visits: Math.max(1, Math.floor(visits / (idx + 2))),
        winrate,
        scoreLead,
        prior: Number((0.45 / (idx + 1)).toFixed(4)),
        humanPrior: Number((0.35 / (idx + 1)).toFixed(4)),
        pv,
        ...(moveOwnership ? { ownership: moveOwnership } : {})
      };
    });

    const response: KataGoAnalysisResponse = {
      id: req.id,
      turnNumber: req.moves.length,
      isDuringSearch: false,
      rootInfo: {
        currentPlayer,
        winrate: baseWinrate,
        scoreLead: baseScoreLead,
        visits
      },
      moveInfos
    };

    if (req.includeOwnership) {
      response.ownership = this.computeFallbackOwnership(board);
    }

    if (req.includePolicy) {
      const policy = new Array<number>(boardSize * boardSize + 1).fill(-1);
      const humanPolicy = new Array<number>(boardSize * boardSize + 1).fill(-1);
      const uniform = legal.length > 0 ? Number((0.95 / legal.length).toFixed(6)) : 0;
      for (const m of legal) {
        const pt = gtpToPoint(m, boardSize)!;
        const idx = pointToFlatIndex(pt, boardSize);
        policy[idx] = uniform;
        humanPolicy[idx] = uniform;
      }
      policy[boardSize * boardSize] = legal.length === 0 ? 1 : 0.05;
      humanPolicy[boardSize * boardSize] = legal.length === 0 ? 1 : 0.05;
      response.policy = policy;
      response.humanPolicy = humanPolicy;
    }

    return response;
  }

  private computeFallbackOwnership(board: ReturnType<typeof createEmptyBoard>): number[] {
    const boardSize = board.length as BoardSize;
    const ownership = new Array<number>(boardSize * boardSize).fill(0);
    const stones: Array<{ row: number; col: number; sign: number }> = [];
    for (let r = 0; r < boardSize; r++) {
      for (let c = 0; c < boardSize; c++) {
        const cell = board[r][c];
        if (cell === 'B') stones.push({ row: r, col: c, sign: 1 });
        else if (cell === 'W') stones.push({ row: r, col: c, sign: -1 });
      }
    }
    for (let r = 0; r < boardSize; r++) {
      for (let c = 0; c < boardSize; c++) {
        let influence = 0;
        for (const s of stones) {
          const dist = Math.abs(r - s.row) + Math.abs(c - s.col);
          if (dist <= 3) {
            influence += s.sign / (dist + 1);
          }
        }
        const clamped = Math.max(-0.95, Math.min(0.95, Math.tanh(influence * 0.9)));
        ownership[pointToFlatIndex({ row: r, col: c }, boardSize)] = Number(clamped.toFixed(4));
      }
    }
    return ownership;
  }

  private buildMockPv(
    startBoard: ReturnType<typeof createEmptyBoard>,
    startPlayer: StoneColor,
    firstMove: string,
    prevHashBeforeOpponent: string | null,
    allowMoves: KataGoAllowMoveSpec[] | undefined,
    maxPlies: number
  ): string[] {
    if (firstMove === 'pass') return ['pass'];
    const pv: string[] = [firstMove];
    let board = startBoard;
    let player = startPlayer;
    let prevHash2 = prevHashBeforeOpponent;
    let prevHash1 = boardToHash(board);

    const firstApplied = tryApplyMove(board, player, firstMove, prevHash2);
    if (!firstApplied.ok) return pv;
    board = firstApplied.board;
    prevHash2 = prevHash1;
    prevHash1 = firstApplied.boardHash;
    player = opponentOf(player);

    for (let step = 1; step < maxPlies; step++) {
      let legal = listLegalMoves(board, player, prevHash2);
      const spec = allowMoves?.find((s) => s.player === player);
      if (spec) {
        const set = new Set(spec.moves.map((m) => m.toUpperCase()));
        legal = legal.filter((m) => set.has(m.toUpperCase()));
      }
      if (legal.length === 0) break;
      const next = legal[0];
      const res = tryApplyMove(board, player, next, prevHash2);
      if (!res.ok) break;
      pv.push(next);
      board = res.board;
      prevHash2 = prevHash1;
      prevHash1 = res.boardHash;
      player = opponentOf(player);
    }

    return pv;
  }

  async close(): Promise<void> {
    // No child process to shut down in mock mode
  }
}
