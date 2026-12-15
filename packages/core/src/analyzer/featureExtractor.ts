import type {
  BoardSize,
  CellState,
  GameResult,
  OpponentProfile,
  PositionEvalSummary,
  StoneColor
} from '@katago-coach/shared';
import { gtpToPoint, pointToFlatIndex, pointToGtp } from '../game/coords.js';
import type { KataGoAnalyzeResult } from '../katago/types.js';

export type MoveClassification =
  | 'good_move'
  | 'inaccuracy'
  | 'common_vulgar_move'
  | 'blunder';

export interface DeadStoneEntry {
  coord: string;
  color: StoneColor;
  ownership: number;
}

export interface OwnershipZoneSummary {
  zone: string;
  meanOwnership: number; // Black perspective [-1, +1]
  owner: 'B' | 'W' | 'neutral';
}

export interface OwnershipReport {
  zones: OwnershipZoneSummary[];
  deadStones: DeadStoneEntry[];
  blackTerritoryCount: number;
  whiteTerritoryCount: number;
}

export interface LocalPolicyCandidate {
  coord: string;
  rawPrior: number;
  normalizedPrior: number;
}

/**
 * Compute single-move score change from the MOVER's perspective.
 * KataGo outputs scoreLead in BLACK perspective (reportAnalysisWinratesAs = BLACK),
 * so White's delta MUST be negated.
 */
export function computeScoreDeltaForMover(
  mover: StoneColor,
  beforeBlackScoreLead: number,
  afterBlackScoreLead: number
): number {
  const sign = mover === 'B' ? 1 : -1;
  return Number((sign * (afterBlackScoreLead - beforeBlackScoreLead)).toFixed(2));
}

export function classifyMoveQuality(
  scoreDeltaForMover: number,
  humanPrior?: number
): MoveClassification {
  if (scoreDeltaForMover < -2.5) {
    if (humanPrior !== undefined && humanPrior > 0.15) {
      return 'common_vulgar_move';
    }
    return 'blunder';
  }
  if (scoreDeltaForMover < -1.0) {
    return 'inaccuracy';
  }
  return 'good_move';
}

/**
 * Identify dead stones on the board from KataGo's BLACK-perspective ownership array:
 * - Black stone with ownership < -threshold (default -0.8) -> dead
 * - White stone with ownership > +threshold (default +0.8) -> dead
 */
export function extractDeadStones(
  board: CellState[][],
  ownership: number[],
  threshold = 0.8
): DeadStoneEntry[] {
  const boardSize = board.length as BoardSize;
  if (ownership.length !== boardSize * boardSize) {
    throw new Error(
      `Ownership length mismatch: expected ${boardSize * boardSize}, got ${ownership.length}`
    );
  }

  const dead: DeadStoneEntry[] = [];
  for (let row = 0; row < boardSize; row++) {
    for (let col = 0; col < boardSize; col++) {
      const stone = board[row][col];
      if (!stone) continue;
      const own = ownership[pointToFlatIndex({ row, col }, boardSize)];
      if ((stone === 'B' && own < -threshold) || (stone === 'W' && own > threshold)) {
        dead.push({
          coord: pointToGtp({ row, col }, boardSize),
          color: stone,
          ownership: own
        });
      }
    }
  }
  return dead;
}

const ZONE_NAMES = [
  ['左上角', '上边', '右上角'],
  ['左边', '中腹', '右边'],
  ['左下角', '下边', '右下角']
] as const;

/**
 * Aggregate full-board ownership (Black perspective [-1, +1]) into a compact
 * 9-zone territory summary + dead stones list suitable for LLM Agent context.
 */
export function summarizeOwnershipByZone(
  board: CellState[][],
  ownership: number[],
  deadThreshold = 0.8
): OwnershipReport {
  const boardSize = board.length as BoardSize;
  if (ownership.length !== boardSize * boardSize) {
    throw new Error(
      `Ownership length mismatch: expected ${boardSize * boardSize}, got ${ownership.length}`
    );
  }

  const deadStones = extractDeadStones(board, ownership, deadThreshold);
  const sums = Array.from({ length: 3 }, () => [0, 0, 0]);
  const counts = Array.from({ length: 3 }, () => [0, 0, 0]);
  let blackTerritoryCount = 0;
  let whiteTerritoryCount = 0;

  for (let row = 0; row < boardSize; row++) {
    const zr = Math.min(2, Math.floor((row * 3) / boardSize));
    for (let col = 0; col < boardSize; col++) {
      const zc = Math.min(2, Math.floor((col * 3) / boardSize));
      const v = ownership[pointToFlatIndex({ row, col }, boardSize)];
      sums[zr][zc] += v;
      counts[zr][zc] += 1;
      if (v >= 0.4) blackTerritoryCount++;
      else if (v <= -0.4) whiteTerritoryCount++;
    }
  }

  const zones: OwnershipZoneSummary[] = [];
  for (let zr = 0; zr < 3; zr++) {
    for (let zc = 0; zc < 3; zc++) {
      const mean = counts[zr][zc] > 0 ? sums[zr][zc] / counts[zr][zc] : 0;
      const rounded = Number(mean.toFixed(2));
      zones.push({
        zone: ZONE_NAMES[zr][zc],
        meanOwnership: rounded,
        owner: rounded >= 0.25 ? 'B' : rounded <= -0.25 ? 'W' : 'neutral'
      });
    }
  }

  return {
    zones,
    deadStones,
    blackTerritoryCount,
    whiteTerritoryCount
  };
}

/**
 * Protocol invariant (verified in fixtures/katago/README.md):
 * KataGo's humanPolicy is full-board raw neural net output and is NOT cropped by allowMoves.
 * We must filter to empty intersections inside allowedCoords and renormalize probabilities.
 */
export function filterAndRenormalizeLocalPolicy(
  boardSize: BoardSize,
  board: CellState[][],
  humanPolicy: number[],
  allowedCoords: string[]
): { totalRawPrior: number; candidates: LocalPolicyCandidate[] } {
  if (humanPolicy.length !== boardSize * boardSize + 1) {
    throw new Error(
      `humanPolicy length mismatch: expected ${boardSize * boardSize + 1}, got ${humanPolicy.length}`
    );
  }

  const rawEntries: Array<{ coord: string; rawPrior: number }> = [];
  let totalRawPrior = 0;

  for (const rawCoord of allowedCoords) {
    const coord = rawCoord.toUpperCase();
    const pt = gtpToPoint(coord, boardSize);
    if (!pt) continue;
    if (board[pt.row][pt.col] !== null) continue;

    const prior = humanPolicy[pointToFlatIndex(pt, boardSize)];
    if (prior > 0) {
      rawEntries.push({ coord, rawPrior: prior });
      totalRawPrior += prior;
    }
  }

  const candidates: LocalPolicyCandidate[] = rawEntries
    .map((e) => ({
      coord: e.coord,
      rawPrior: e.rawPrior,
      normalizedPrior: totalRawPrior > 0 ? e.rawPrior / totalRawPrior : 0
    }))
    .sort((a, b) => b.normalizedPrior - a.normalizedPrior);

  return { totalRawPrior, candidates };
}

export function getHumanSamplingTemperature(profile: OpponentProfile): number {
  if (profile === 'proyear_2020' || profile === 'rank_9d' || profile === 'rank_7d') {
    return 0.45;
  }
  if (profile === 'rank_5d' || profile === 'rank_3d' || profile === 'rank_1d') {
    return 0.65;
  }
  return 0.85;
}

/**
 * Sample a human-like legal move from KataGo's `humanPolicy` distribution.
 * Callers must pass pre-validated `legalCoords` (already checking suicide, simple ko,
 * and `allowMoves` bounds when in local_trial).
 */
export function sampleHumanMoveFromPolicy(
  boardSize: BoardSize,
  humanPolicy: number[],
  legalCoords: string[],
  options?: {
    temperature?: number;
    maxCandidates?: number;
    rng?: () => number;
  }
): string | null {
  if (humanPolicy.length !== boardSize * boardSize + 1 || legalCoords.length === 0) {
    return null;
  }

  const entries: Array<{ coord: string; prior: number }> = [];
  for (const rawCoord of legalCoords) {
    const coord = rawCoord.toUpperCase();
    const pt = gtpToPoint(coord, boardSize);
    if (!pt) continue;
    const prior = humanPolicy[pointToFlatIndex(pt, boardSize)];
    if (prior > 0) {
      entries.push({ coord, prior });
    }
  }

  if (entries.length === 0) {
    return null;
  }

  entries.sort((a, b) => b.prior - a.prior);
  const maxCandidates = options?.maxCandidates ?? 12;
  const topPrior = entries[0].prior;
  const filtered = entries
    .slice(0, maxCandidates)
    .filter((e) => e.prior >= topPrior * 0.03);

  const pool = filtered.length > 0 ? filtered : [entries[0]];
  const temperature = Math.max(0.05, options?.temperature ?? 0.8);
  const invTemp = 1 / temperature;

  const weights = pool.map((e) => Math.pow(e.prior, invTemp));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  if (totalWeight <= 0) {
    return pool[0].coord;
  }

  const rng = options?.rng ?? Math.random;
  let target = rng() * totalWeight;
  for (let i = 0; i < pool.length; i++) {
    target -= weights[i];
    if (target <= 0) {
      return pool[i].coord;
    }
  }
  return pool[pool.length - 1].coord;
}

export function toPositionEvalSummary(result: KataGoAnalyzeResult): PositionEvalSummary {
  const { response, source } = result;
  return {
    blackWinrate: response.rootInfo.winrate,
    blackScoreLead: response.rootInfo.scoreLead,
    visits: response.rootInfo.visits,
    topMoves: response.moveInfos.slice(0, 3).map((m) => ({
      move: m.move,
      blackWinrate: m.winrate,
      blackScoreLead: m.scoreLead,
      prior: m.prior,
      humanPrior: m.humanPrior,
      pv: m.pv.slice(0, 8)
    })),
    source
  };
}

export function scoreLeadToGameResult(blackScoreLead: number): GameResult {
  const rounded = Number(blackScoreLead.toFixed(1));
  const winner: StoneColor | 'Draw' =
    rounded > 0 ? 'B' : rounded < 0 ? 'W' : 'Draw';
  const summary =
    winner === 'Draw'
      ? '和棋'
      : `${winner === 'B' ? '黑胜' : '白胜'} ${Math.abs(rounded)} 目`;
  return {
    winner,
    scoreLead: rounded,
    reason: 'double_pass',
    summary
  };
}
