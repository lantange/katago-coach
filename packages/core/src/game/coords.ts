import type { BoardSize, GridPoint } from '@katago-coach/shared';

/**
 * Standard GTP column letters (skipping 'I').
 * Matches KataGo analysis protocol exactly.
 */
export const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

export function isValidPoint(point: GridPoint, boardSize: BoardSize): boolean {
  return (
    Number.isInteger(point.row) &&
    Number.isInteger(point.col) &&
    point.row >= 0 &&
    point.row < boardSize &&
    point.col >= 0 &&
    point.col < boardSize
  );
}

/**
 * Convert GTP coordinate (e.g. "D4", "Q16") to 0-based GridPoint (row 0 = top).
 */
export function gtpToPoint(coord: string, boardSize: BoardSize): GridPoint | null {
  const upper = coord.trim().toUpperCase();
  if (upper.length < 2 || upper.length > 3) return null;

  const colChar = upper[0];
  const col = GTP_COLS.indexOf(colChar);
  if (col === -1 || col >= boardSize) return null;

  const rowNum = Number.parseInt(upper.slice(1), 10);
  if (!Number.isInteger(rowNum) || rowNum < 1 || rowNum > boardSize) return null;

  const row = boardSize - rowNum;
  return { row, col };
}

/**
 * Convert 0-based GridPoint (row 0 = top) to GTP coordinate string.
 */
export function pointToGtp(point: GridPoint, boardSize: BoardSize): string {
  if (!isValidPoint(point, boardSize)) {
    throw new Error(`Point (${point.row}, ${point.col}) out of bounds for ${boardSize}x${boardSize}`);
  }
  const colChar = GTP_COLS[point.col];
  const rowNum = boardSize - point.row;
  return `${colChar}${rowNum}`;
}

/**
 * Flat index matching KataGo's ownership / policy 1D array ordering:
 * row 0 (top, GTP N) left-to-right, down to row N-1 (bottom, GTP 1).
 */
export function pointToFlatIndex(point: GridPoint, boardSize: BoardSize): number {
  return point.row * boardSize + point.col;
}

export function flatIndexToPoint(index: number, boardSize: BoardSize): GridPoint {
  return {
    row: Math.floor(index / boardSize),
    col: index % boardSize
  };
}
