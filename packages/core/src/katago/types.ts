import type {
  BoardSize,
  KataGoAllowMoveSpec,
  KataGoAnalysisRequest,
  KataGoAnalysisResponse,
  LocalRegion
} from '@katago-coach/shared';
import { pointToGtp } from '../game/coords.js';

export type EvalSource = 'fixture_replay' | 'mock_fallback' | 'katago_real';

export interface KataGoAnalyzeResult {
  response: KataGoAnalysisResponse;
  source: EvalSource;
}

export class KataGoEngineError extends Error {
  readonly queryId?: string;
  readonly field?: string;

  constructor(message: string, opts?: { queryId?: string; field?: string }) {
    super(message);
    this.name = 'KataGoEngineError';
    this.queryId = opts?.queryId;
    this.field = opts?.field;
  }
}

export interface KataGoEngine {
  analyze(request: KataGoAnalysisRequest): Promise<KataGoAnalyzeResult>;
  close(): Promise<void>;
}

/**
 * Expand a LocalRegion rectangle into sorted GTP coordinates.
 */
export function regionToCoords(boardSize: BoardSize, region: LocalRegion): string[] {
  const minRow = Math.max(0, Math.min(region.minRow, region.maxRow));
  const maxRow = Math.min(boardSize - 1, Math.max(region.minRow, region.maxRow));
  const minCol = Math.max(0, Math.min(region.minCol, region.maxCol));
  const maxCol = Math.min(boardSize - 1, Math.max(region.minCol, region.maxCol));

  const coords: string[] = [];
  for (let row = minRow; row <= maxRow; row++) {
    for (let col = minCol; col <= maxCol; col++) {
      coords.push(pointToGtp({ row, col }, boardSize));
    }
  }
  return coords;
}

/**
 * Protocol invariant (verified in fixtures/katago/README.md):
 * Local trial allowMoves MUST constrain BOTH 'B' and 'W' so neither side tenukis outside the box.
 */
export function buildBidirectionalAllowMovesFromCoords(
  coords: string[],
  untilDepth = 12
): KataGoAllowMoveSpec[] {
  const normalized = [...new Set(coords.map((c) => c.toUpperCase()))];
  return [
    { player: 'B', moves: [...normalized], untilDepth },
    { player: 'W', moves: [...normalized], untilDepth }
  ];
}

export function buildBidirectionalAllowMoves(
  boardSize: BoardSize,
  region: LocalRegion,
  untilDepth = 12
): KataGoAllowMoveSpec[] {
  return buildBidirectionalAllowMovesFromCoords(regionToCoords(boardSize, region), untilDepth);
}
