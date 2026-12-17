import type { BoardSize, GridPoint, MoveCoord } from '@katago-coach/shared';
import { gtpToPoint, isValidPoint, pointToGtp } from '../game/coords.js';

const CHAR_CODE_A = 'a'.charCodeAt(0);

/**
 * Convert an SGF 2-letter coordinate (e.g. "pd", including 'i') to a 0-based GridPoint (row 0 = top).
 * Returns null for pass ("", or "tt" on 19x19) or out-of-bounds coordinates.
 */
export function sgfToPoint(sgfCoord: string, boardSize: BoardSize): GridPoint | null {
  const trimmed = sgfCoord.trim();
  if (trimmed === '' || (boardSize === 19 && trimmed === 'tt')) {
    return null;
  }
  if (trimmed.length !== 2) {
    return null;
  }
  const col = trimmed.charCodeAt(0) - CHAR_CODE_A;
  const row = trimmed.charCodeAt(1) - CHAR_CODE_A;
  const pt: GridPoint = { row, col };
  return isValidPoint(pt, boardSize) ? pt : null;
}

/**
 * Convert a 0-based GridPoint (row 0 = top) to SGF 2-letter coordinate.
 */
export function pointToSgf(point: GridPoint, boardSize: BoardSize): string {
  if (!isValidPoint(point, boardSize)) {
    throw new Error(`Point (${point.row}, ${point.col}) out of bounds for ${boardSize}x${boardSize}`);
  }
  return String.fromCharCode(CHAR_CODE_A + point.col, CHAR_CODE_A + point.row);
}

/**
 * Convert an SGF move coordinate to GTP MoveCoord ('pass' or e.g. 'Q16').
 * Returns null if the coordinate is invalid for the board size.
 */
export function sgfToGtp(sgfCoord: string, boardSize: BoardSize): MoveCoord | null {
  const trimmed = sgfCoord.trim();
  if (trimmed === '' || (boardSize === 19 && trimmed === 'tt')) {
    return 'pass';
  }
  const pt = sgfToPoint(trimmed, boardSize);
  if (!pt) return null;
  return pointToGtp(pt, boardSize);
}

/**
 * Convert a GTP MoveCoord ('pass' or e.g. 'Q16') to SGF coordinate ("" for pass).
 */
export function gtpToSgf(coord: MoveCoord, boardSize: BoardSize): string {
  if (coord.toLowerCase() === 'pass') {
    return '';
  }
  const pt = gtpToPoint(coord, boardSize);
  if (!pt) {
    throw new Error(`Invalid GTP coordinate "${coord}" for ${boardSize}x${boardSize}`);
  }
  return pointToSgf(pt, boardSize);
}

/**
 * Expand an SGF point or compressed rectangle (e.g. "aa" or "aa:ac") into GTP coordinates.
 */
export function expandSgfPointList(value: string, boardSize: BoardSize): string[] {
  const trimmed = value.trim();
  if (!trimmed) return [];

  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) {
    const pt = sgfToPoint(trimmed, boardSize);
    return pt ? [pointToGtp(pt, boardSize)] : [];
  }

  const startStr = trimmed.slice(0, colonIdx);
  const endStr = trimmed.slice(colonIdx + 1);
  const p1 = sgfToPoint(startStr, boardSize);
  const p2 = sgfToPoint(endStr, boardSize);
  if (!p1 || !p2) return [];

  const minCol = Math.min(p1.col, p2.col);
  const maxCol = Math.max(p1.col, p2.col);
  const minRow = Math.min(p1.row, p2.row);
  const maxRow = Math.max(p1.row, p2.row);

  const result: string[] = [];
  for (let r = minRow; r <= maxRow; r++) {
    for (let c = minCol; c <= maxCol; c++) {
      result.push(pointToGtp({ row: r, col: c }, boardSize));
    }
  }
  return result;
}
