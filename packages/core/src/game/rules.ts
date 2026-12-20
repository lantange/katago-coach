import type {
  BoardSize,
  CellState,
  GridPoint,
  InitialStone,
  MoveCoord,
  StoneColor
} from '@katago-coach/shared';
import { gtpToPoint, pointToGtp } from './coords.js';

export type IllegalMoveReason =
  | 'INVALID_COORD'
  | 'OCCUPIED'
  | 'SUICIDE'
  | 'KO';

export interface GroupInfo {
  color: StoneColor;
  stones: GridPoint[];
  liberties: GridPoint[];
}

export type ApplyMoveResult =
  | {
      ok: true;
      board: CellState[][];
      boardHash: string;
      captured: string[];
      koPoint: string | null;
    }
  | {
      ok: false;
      reason: IllegalMoveReason;
      message: string;
    };

const DIRS: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1]
];

export function opponentOf(color: StoneColor): StoneColor {
  return color === 'B' ? 'W' : 'B';
}

export function createEmptyBoard(boardSize: BoardSize): CellState[][] {
  return Array.from({ length: boardSize }, () =>
    Array.from({ length: boardSize }, () => null)
  );
}

export function cloneBoard(board: CellState[][]): CellState[][] {
  return board.map((row) => [...row]);
}

export function boardToHash(board: CellState[][]): string {
  return board
    .map((row) => row.map((cell) => (cell === null ? '.' : cell)).join(''))
    .join('/');
}

export function getNeighbors(point: GridPoint, boardSize: number): GridPoint[] {
  const result: GridPoint[] = [];
  for (const [dr, dc] of DIRS) {
    const nr = point.row + dr;
    const nc = point.col + dc;
    if (nr >= 0 && nr < boardSize && nc >= 0 && nc < boardSize) {
      result.push({ row: nr, col: nc });
    }
  }
  return result;
}

/**
 * Flood-fill to find connected stones and unique liberties of the group at `start`.
 */
export function getGroupAndLiberties(board: CellState[][], start: GridPoint): GroupInfo | null {
  const boardSize = board.length;
  const color = board[start.row]?.[start.col];
  if (!color) return null;

  const visited = new Set<string>();
  const libertySet = new Set<string>();
  const stones: GridPoint[] = [];
  const liberties: GridPoint[] = [];
  const stack: GridPoint[] = [start];

  const key = (p: GridPoint) => `${p.row},${p.col}`;
  visited.add(key(start));

  while (stack.length > 0) {
    const curr = stack.pop()!;
    stones.push(curr);

    for (const n of getNeighbors(curr, boardSize)) {
      const nKey = key(n);
      const cell = board[n.row][n.col];
      if (cell === null) {
        if (!libertySet.has(nKey)) {
          libertySet.add(nKey);
          liberties.push(n);
        }
      } else if (cell === color && !visited.has(nKey)) {
        visited.add(nKey);
        stack.push(n);
      }
    }
  }

  return { color, stones, liberties };
}

/**
 * Deterministic Go move application:
 * 1. Pass -> board unchanged, ko cleared.
 * 2. Place stone -> capture zero-liberty adjacent opponent groups.
 * 3. Suicide check on placed stone's group (AFTER captures).
 * 4. Simple Ko check against `prevBoardHashBeforeOpponent` (board state 2 plies ago).
 */
export function tryApplyMove(
  board: CellState[][],
  player: StoneColor,
  coord: MoveCoord,
  prevBoardHashBeforeOpponent: string | null
): ApplyMoveResult {
  const boardSize = board.length as BoardSize;

  if (coord === 'pass') {
    const nextBoard = cloneBoard(board);
    return {
      ok: true,
      board: nextBoard,
      boardHash: boardToHash(nextBoard),
      captured: [],
      koPoint: null
    };
  }

  const point = gtpToPoint(coord, boardSize);
  if (!point) {
    return {
      ok: false,
      reason: 'INVALID_COORD',
      message: `无效坐标：${coord}`
    };
  }

  if (board[point.row][point.col] !== null) {
    return {
      ok: false,
      reason: 'OCCUPIED',
      message: `${coord} 已有棋子，不能重复落子`
    };
  }

  const nextBoard = cloneBoard(board);
  nextBoard[point.row][point.col] = player;

  const opponent = opponentOf(player);
  const capturedPoints: GridPoint[] = [];
  const capturedKeys = new Set<string>();

  // Step 2: Check adjacent opponent groups and automatically capture 0-liberty groups
  for (const neighbor of getNeighbors(point, boardSize)) {
    if (nextBoard[neighbor.row][neighbor.col] !== opponent) continue;
    const nKey = `${neighbor.row},${neighbor.col}`;
    if (capturedKeys.has(nKey)) continue;

    const group = getGroupAndLiberties(nextBoard, neighbor);
    if (group && group.liberties.length === 0) {
      for (const stone of group.stones) {
        const sKey = `${stone.row},${stone.col}`;
        if (!capturedKeys.has(sKey)) {
          capturedKeys.add(sKey);
          capturedPoints.push(stone);
        }
      }
    }
  }

  for (const cap of capturedPoints) {
    nextBoard[cap.row][cap.col] = null;
  }

  // Step 3: Suicide check AFTER opponent captures
  const ownGroup = getGroupAndLiberties(nextBoard, point);
  if (!ownGroup || ownGroup.liberties.length === 0) {
    return {
      ok: false,
      reason: 'SUICIDE',
      message: `${coord} 为自杀禁着点`
    };
  }

  // Step 4: Simple Ko check (board identical to 2 plies ago)
  const nextHash = boardToHash(nextBoard);
  if (prevBoardHashBeforeOpponent !== null && nextHash === prevBoardHashBeforeOpponent) {
    return {
      ok: false,
      reason: 'KO',
      message: `${coord} 为打劫禁着点，请先在别处寻劫材`
    };
  }

  // Compute UI hint for koPoint on the NEXT turn:
  // Simple ko occurs if exactly 1 stone was captured and the newly placed stone
  // is a single stone with exactly 1 liberty (which must be the captured intersection).
  let nextKoPoint: string | null = null;
  if (
    capturedPoints.length === 1 &&
    ownGroup.stones.length === 1 &&
    ownGroup.liberties.length === 1 &&
    ownGroup.liberties[0].row === capturedPoints[0].row &&
    ownGroup.liberties[0].col === capturedPoints[0].col
  ) {
    nextKoPoint = pointToGtp(capturedPoints[0], boardSize);
  }

  const captured = capturedPoints
    .map((p) => pointToGtp(p, boardSize))
    .sort();

  return {
    ok: true,
    board: nextBoard,
    boardHash: nextHash,
    captured,
    koPoint: nextKoPoint
  };
}

export function listLegalMoves(
  board: CellState[][],
  player: StoneColor,
  prevBoardHashBeforeOpponent: string | null
): string[] {
  const boardSize = board.length as BoardSize;
  const legal: string[] = [];
  for (let row = 0; row < boardSize; row++) {
    for (let col = 0; col < boardSize; col++) {
      if (board[row][col] !== null) continue;
      const coord = pointToGtp({ row, col }, boardSize);
      const res = tryApplyMove(board, player, coord, prevBoardHashBeforeOpponent);
      if (res.ok) {
        legal.push(coord);
      }
    }
  }
  return legal;
}

export function boardToInitialStones(board: CellState[][]): InitialStone[] {
  const boardSize = board.length as BoardSize;
  const stones: InitialStone[] = [];
  for (let row = 0; row < boardSize; row++) {
    for (let col = 0; col < boardSize; col++) {
      const cell = board[row][col];
      if (cell !== null) {
        stones.push({ player: cell, coord: pointToGtp({ row, col }, boardSize) });
      }
    }
  }
  return stones;
}

export type ValidateInitialBoardResult =
  | {
      ok: true;
      board: CellState[][];
      boardHash: string;
      normalizedStones: InitialStone[];
    }
  | {
      ok: false;
      reason: 'INVALID_COORD' | 'DUPLICATE_COORD' | 'ZERO_LIBERTY_GROUP';
      message: string;
      invalidCoords?: string[];
    };

/**
 * Find all GTP coordinates belonging to stone groups that currently have 0 liberties.
 */
export function findZeroLibertyCoords(board: CellState[][]): string[] {
  const boardSize = board.length as BoardSize;
  const checked = new Set<string>();
  const deadCoords: string[] = [];

  for (let row = 0; row < boardSize; row++) {
    for (let col = 0; col < boardSize; col++) {
      if (board[row][col] === null) continue;
      const key = `${row},${col}`;
      if (checked.has(key)) continue;
      const group = getGroupAndLiberties(board, { row, col });
      if (!group) continue;
      for (const s of group.stones) {
        checked.add(`${s.row},${s.col}`);
      }
      if (group.liberties.length === 0) {
        for (const s of group.stones) {
          deadCoords.push(pointToGtp(s, boardSize));
        }
      }
    }
  }

  deadCoords.sort();
  return deadCoords;
}

/**
 * Deterministic validation for arbitrary static stone setups (`initialStones`):
 * - All coordinates must be in bounds for `boardSize`
 * - No duplicate coordinates
 * - Every connected stone group must have at least 1 liberty (unless `allowZeroLiberty` is true)
 */
export function validateInitialBoard(
  boardSize: BoardSize,
  initialStones: InitialStone[],
  options?: { allowZeroLiberty?: boolean }
): ValidateInitialBoardResult {
  const board = createEmptyBoard(boardSize);
  const seen = new Set<string>();
  const normalizedStones: InitialStone[] = [];

  for (const item of initialStones) {
    const upper = item.coord.toUpperCase();
    const pt = gtpToPoint(upper, boardSize);
    if (!pt) {
      return {
        ok: false,
        reason: 'INVALID_COORD',
        message: `初始摆子坐标 ${item.coord} 超出 ${boardSize}×${boardSize} 棋盘范围`,
        invalidCoords: [item.coord]
      };
    }
    if (seen.has(upper)) {
      return {
        ok: false,
        reason: 'DUPLICATE_COORD',
        message: `初始摆子存在重复坐标：${upper}`,
        invalidCoords: [upper]
      };
    }
    seen.add(upper);
    board[pt.row][pt.col] = item.player;
    normalizedStones.push({ player: item.player, coord: upper });
  }

  if (!options?.allowZeroLiberty) {
    const deadCoords = findZeroLibertyCoords(board);
    if (deadCoords.length > 0) {
      return {
        ok: false,
        reason: 'ZERO_LIBERTY_GROUP',
        message: `盘面存在无气死子（${deadCoords.join('、')}），请先修正摆子再继续`,
        invalidCoords: deadCoords
      };
    }
  }

  return {
    ok: true,
    board,
    boardHash: boardToHash(board),
    normalizedStones
  };
}
