import type { BoardSize, CellState, InitialStone, StoneColor } from '@katago-coach/shared';
import { gtpToPoint, pointToGtp } from '../game/coords.js';
import { cloneBoard, findZeroLibertyCoords, opponentOf } from '../game/rules.js';

export interface TsumegoFrameOptions {
  /** Exact problem region coords (if omitted, inferred from all stones on board) */
  allowedPoints?: string[];
  /** Target group coordinates to guarantee inclusion inside the protected problem box */
  targetCoords?: string[];
  /** Side defending the local problem (defaults to 'B') */
  defenderColor?: StoneColor;
  /** Safety margin around problem bounding box so frame never steals problem liberties (default 2) */
  margin?: number;
}

export interface TsumegoFrameResult {
  applied: boolean;
  board: CellState[][];
  addedFrameStones: InitialStone[];
  protectedBounds: { minRow: number; maxRow: number; minCol: number; maxCol: number };
  frameBlackCount: number;
  frameWhiteCount: number;
  note: string;
}

/**
 * Deterministic Tsumego Frame generator:
 * Fills the area outside the protected local problem box with two roughly balanced,
 * eye-preserving solid Black and White territory blocks so KataGo focuses 100% of its
 * search inside the local life-and-death area instead of tenuki-ing to empty corners.
 *
 * Guarantees ZERO zero-liberty stones are introduced.
 */
export function applyTsumegoFrame(
  board: CellState[][],
  options: TsumegoFrameOptions = {}
): TsumegoFrameResult {
  const boardSize = board.length as BoardSize;
  const margin = Math.max(1, Math.min(3, options.margin ?? 2));
  const defender = options.defenderColor ?? 'B';
  const attacker = opponentOf(defender);

  // 1. Determine problem bounding box from allowedPoints + targetCoords (or all existing stones)
  let minRow: number = boardSize;
  let maxRow = -1;
  let minCol: number = boardSize;
  let maxCol = -1;

  const includeCoord = (coord: string) => {
    const pt = gtpToPoint(coord, boardSize);
    if (!pt) return;
    if (pt.row < minRow) minRow = pt.row;
    if (pt.row > maxRow) maxRow = pt.row;
    if (pt.col < minCol) minCol = pt.col;
    if (pt.col > maxCol) maxCol = pt.col;
  };

  for (const c of options.allowedPoints ?? []) includeCoord(c);
  for (const c of options.targetCoords ?? []) includeCoord(c);

  if (maxRow === -1) {
    for (let r = 0; r < boardSize; r++) {
      for (let c = 0; c < boardSize; c++) {
        if (board[r][c] !== null) {
          if (r < minRow) minRow = r;
          if (r > maxRow) maxRow = r;
          if (c < minCol) minCol = c;
          if (c > maxCol) maxCol = c;
        }
      }
    }
  }

  // Empty board or problem already spans the whole board -> cannot frame meaningfully
  if (maxRow === -1) {
    return {
      applied: false,
      board: cloneBoard(board),
      addedFrameStones: [],
      protectedBounds: { minRow: 0, maxRow: boardSize - 1, minCol: 0, maxCol: boardSize - 1 },
      frameBlackCount: 0,
      frameWhiteCount: 0,
      note: '棋盘为空且未指定局部范围，跳过 Tsumego Frame。'
    };
  }

  // Also expand to include any stone immediately adjacent to the initial problem box
  const initialMinR = Math.max(0, minRow - 1);
  const initialMaxR = Math.min(boardSize - 1, maxRow + 1);
  const initialMinC = Math.max(0, minCol - 1);
  const initialMaxC = Math.min(boardSize - 1, maxCol + 1);
  for (let r = initialMinR; r <= initialMaxR; r++) {
    for (let c = initialMinC; c <= initialMaxC; c++) {
      if (board[r][c] !== null) {
        if (r < minRow) minRow = r;
        if (r > maxRow) maxRow = r;
        if (c < minCol) minCol = c;
        if (c > maxCol) maxCol = c;
      }
    }
  }

  const protectedBounds = {
    minRow: Math.max(0, minRow - margin),
    maxRow: Math.min(boardSize - 1, maxRow + margin),
    minCol: Math.max(0, minCol - margin),
    maxCol: Math.min(boardSize - 1, maxCol + margin)
  };

  const isProtected = (r: number, c: number): boolean =>
    r >= protectedBounds.minRow &&
    r <= protectedBounds.maxRow &&
    c >= protectedBounds.minCol &&
    c <= protectedBounds.maxCol;

  // Collect all empty cells outside the protected box
  const outsideEmpty: Array<{ row: number; col: number }> = [];
  for (let r = 0; r < boardSize; r++) {
    for (let c = 0; c < boardSize; c++) {
      if (!isProtected(r, c) && board[r][c] === null) {
        outsideEmpty.push({ row: r, col: c });
      }
    }
  }

  if (outsideEmpty.length < 10) {
    return {
      applied: false,
      board: cloneBoard(board),
      addedFrameStones: [],
      protectedBounds,
      frameBlackCount: 0,
      frameWhiteCount: 0,
      note: '受保护局部框已覆盖绝大部分棋盘，外部无足够空间构造 Tsumego Frame。'
    };
  }

  // Partition outsideEmpty into two balanced halves along the longer outside span
  // using a checkerboard-eye pattern: leave breathing holes at (r % 3 === 1 && c % 3 === 1)
  // so every framed block automatically has abundant liberties and eyes (zero suicide/0-liberty!).
  const framed = cloneBoard(board);
  const halfCount = Math.floor(outsideEmpty.length / 2);

  // Order outside cells cleanly by row-major (or col-major) so Black and White form two contiguous halves
  const addedFrameStones: InitialStone[] = [];
  let frameBlackCount = 0;
  let frameWhiteCount = 0;

  for (let i = 0; i < outsideEmpty.length; i++) {
    const { row, col } = outsideEmpty[i];
    // Leave periodic internal breathing/eye points so neither frame block can ever be 0-liberty
    if (row % 3 === 1 && col % 3 === 1) continue;
    // Leave a 1-cell neutral buffer right around the midpoint split to keep the two blocks cleanly separated
    if (Math.abs(i - halfCount) <= 1) continue;

    // Assign first half to attacker (e.g. outer wall side), second half to defender
    const color: StoneColor = i < halfCount ? attacker : defender;
    framed[row][col] = color;
    addedFrameStones.push({ player: color, coord: pointToGtp({ row, col }, boardSize) });
    if (color === 'B') frameBlackCount += 1;
    else frameWhiteCount += 1;
  }

  // Safety pass: remove any frame stone that accidentally became 0-liberty (e.g., isolated corner cell)
  const zeroCoords = new Set(findZeroLibertyCoords(framed));
  if (zeroCoords.size > 0) {
    const addedSet = new Set(addedFrameStones.map((s) => s.coord));
    for (const zc of zeroCoords) {
      if (!addedSet.has(zc)) continue;
      const pt = gtpToPoint(zc, boardSize);
      if (pt) {
        const removedColor = framed[pt.row][pt.col];
        framed[pt.row][pt.col] = null;
        if (removedColor === 'B') frameBlackCount -= 1;
        else if (removedColor === 'W') frameWhiteCount -= 1;
      }
    }
  }

  const finalAdded = addedFrameStones.filter((s) => !zeroCoords.has(s.coord));

  return {
    applied: finalAdded.length > 0,
    board: framed,
    addedFrameStones: finalAdded,
    protectedBounds,
    frameBlackCount,
    frameWhiteCount,
    note: `已在受保护局部外围构造 Tsumego Frame（新增黑 ${frameBlackCount} 子、白 ${frameWhiteCount} 子，局部问题区完全保留）。`
  };
}
