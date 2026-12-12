import type {
  BoardSize,
  CellState,
  GameResult,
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
