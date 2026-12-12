import type { BoardSize, CellState, LocalRegion } from '@katago-coach/shared';
import { gtpToPoint } from '../game/coords.js';
import { getGroupAndLiberties } from '../game/rules.js';

export type NamedBoardArea =
  | 'top_left'
  | 'top_right'
  | 'bottom_left'
  | 'bottom_right'
  | 'center';

export interface InferLocalRegionOptions {
  area?: NamedBoardArea;
  anchorCoord?: string;
  padding?: number;
}

/**
 * Deterministically infer a LocalRegion bounding box for local_trial mode
 * when the user doesn't specify exact coordinates.
 */
export function inferLocalRegion(
  boardSize: BoardSize,
  board: CellState[][],
  options: InferLocalRegionOptions = {}
): LocalRegion {
  const span = boardSize === 19 ? 7 : boardSize === 13 ? 6 : 5;
  const maxIdx = boardSize - 1;

  if (options.area) {
    switch (options.area) {
      case 'top_left':
        return { minRow: 0, maxRow: Math.min(maxIdx, span - 1), minCol: 0, maxCol: Math.min(maxIdx, span - 1) };
      case 'top_right':
        return { minRow: 0, maxRow: Math.min(maxIdx, span - 1), minCol: Math.max(0, boardSize - span), maxCol: maxIdx };
      case 'bottom_left':
        return { minRow: Math.max(0, boardSize - span), maxRow: maxIdx, minCol: 0, maxCol: Math.min(maxIdx, span - 1) };
      case 'bottom_right':
        return { minRow: Math.max(0, boardSize - span), maxRow: maxIdx, minCol: Math.max(0, boardSize - span), maxCol: maxIdx };
      case 'center': {
        const mid = Math.floor(boardSize / 2);
        const half = Math.floor(span / 2);
        return {
          minRow: Math.max(0, mid - half),
          maxRow: Math.min(maxIdx, mid + half),
          minCol: Math.max(0, mid - half),
          maxCol: Math.min(maxIdx, mid + half)
        };
      }
    }
  }

  const padding = options.padding ?? 2;
  const anchor = options.anchorCoord ? gtpToPoint(options.anchorCoord, boardSize) : null;

  if (anchor) {
    let minRow = anchor.row;
    let maxRow = anchor.row;
    let minCol = anchor.col;
    let maxCol = anchor.col;

    // If anchor has a stone, expand bounding box to cover its entire connected group first
    const group = getGroupAndLiberties(board, anchor);
    if (group) {
      for (const s of group.stones) {
        if (s.row < minRow) minRow = s.row;
        if (s.row > maxRow) maxRow = s.row;
        if (s.col < minCol) minCol = s.col;
        if (s.col > maxCol) maxCol = s.col;
      }
    }

    return {
      minRow: Math.max(0, minRow - padding),
      maxRow: Math.min(maxIdx, maxRow + padding),
      minCol: Math.max(0, minCol - padding),
      maxCol: Math.min(maxIdx, maxCol + padding)
    };
  }

  // Fallback: center box
  return inferLocalRegion(boardSize, board, { area: 'center' });
}

export function isCoordInRegion(
  coord: string,
  boardSize: BoardSize,
  region: LocalRegion
): boolean {
  const pt = gtpToPoint(coord, boardSize);
  if (!pt) return false;
  const minRow = Math.min(region.minRow, region.maxRow);
  const maxRow = Math.max(region.minRow, region.maxRow);
  const minCol = Math.min(region.minCol, region.maxCol);
  const maxCol = Math.max(region.minCol, region.maxCol);
  return pt.row >= minRow && pt.row <= maxRow && pt.col >= minCol && pt.col <= maxCol;
}
