import type { BoardSize, CellState, GridPoint, StoneColor } from '@katago-coach/shared';
import { pointToGtp } from '../game/coords.js';
import { getGroupAndLiberties, getNeighbors } from '../game/rules.js';

export interface BensonColorResult {
  color: StoneColor;
  aliveGroupIds: string[];
  vitalRegionsByGroup: Record<string, string[][]>;
  aliveCoords: string[];
}

export interface BensonGroupStatus {
  bensonUnconditionallyAlive: boolean;
  vitalRegionCoords: string[][];
}

export interface BensonBoardResult {
  B: BensonColorResult;
  W: BensonColorResult;
  byGroupId: Record<string, BensonGroupStatus>;
}

interface ChainEntry {
  id: string;
  color: StoneColor;
  stones: GridPoint[];
  liberties: GridPoint[];
  libertyKeys: Set<string>;
}

interface EnclosedRegionEntry {
  id: number;
  points: GridPoint[];
  emptyPoints: GridPoint[];
  emptyKeys: string[];
  borderChainIds: Set<string>;
}

function pointKey(p: GridPoint): string {
  return `${p.row},${p.col}`;
}

export function sortPointsRowMajor(points: GridPoint[]): GridPoint[] {
  return [...points].sort((a, b) => (a.row !== b.row ? a.row - b.row : a.col - b.col));
}

export function makeGroupId(color: StoneColor, stones: GridPoint[], boardSize: BoardSize): string {
  const sorted = sortPointsRowMajor(stones);
  const anchor = pointToGtp(sorted[0], boardSize);
  return `${color}_${anchor}`;
}

/**
 * David Benson (1976) unconditional life algorithm for a single color.
 *
 * Guarantees ZERO false positives:
 * - `bensonUnconditionallyAlive === true` means the group cannot be captured even if
 *   `color` passes forever and the opponent makes any legal sequence of non-suicide moves.
 * - `bensonUnconditionallyAlive === false` ONLY means the group has not yet physically
 *   formed two unconditionally unbreakable vital regions (e.g., straight-four, seki, or
 *   unsettled eyes) — it NEVER implies the group is dead.
 */
export function computeBensonForColor(
  board: CellState[][],
  color: StoneColor
): BensonColorResult {
  const boardSize = board.length as BoardSize;
  const chains = new Map<string, ChainEntry>();
  const pointToChainId = new Map<string, string>();

  // 1. Collect all chains of `color`
  for (let row = 0; row < boardSize; row++) {
    for (let col = 0; col < boardSize; col++) {
      if (board[row][col] !== color) continue;
      const k = `${row},${col}`;
      if (pointToChainId.has(k)) continue;

      const group = getGroupAndLiberties(board, { row, col });
      if (!group) continue;

      const id = makeGroupId(color, group.stones, boardSize);
      const libertyKeys = new Set(group.liberties.map(pointKey));
      chains.set(id, {
        id,
        color,
        stones: sortPointsRowMajor(group.stones),
        liberties: sortPointsRowMajor(group.liberties),
        libertyKeys
      });
      for (const s of group.stones) {
        pointToChainId.set(pointKey(s), id);
      }
    }
  }

  if (chains.size === 0) {
    return {
      color,
      aliveGroupIds: [],
      vitalRegionsByGroup: {},
      aliveCoords: []
    };
  }

  // 2. Partition all non-`color` cells into 4-connected small `color`-enclosed regions.
  //    Each region contains empty intersections and/or opponent stones, and every cell
  //    outside the region bordering it is necessarily a `color` chain.
  const visitedNonColor = new Set<string>();
  const regions = new Map<number, EnclosedRegionEntry>();
  let nextRegionId = 0;

  for (let row = 0; row < boardSize; row++) {
    for (let col = 0; col < boardSize; col++) {
      if (board[row][col] === color) continue;
      const startKey = `${row},${col}`;
      if (visitedNonColor.has(startKey)) continue;

      const points: GridPoint[] = [];
      const emptyPoints: GridPoint[] = [];
      const borderChainIds = new Set<string>();
      const stack: GridPoint[] = [{ row, col }];
      visitedNonColor.add(startKey);

      while (stack.length > 0) {
        const curr = stack.pop()!;
        points.push(curr);
        if (board[curr.row][curr.col] === null) {
          emptyPoints.push(curr);
        }

        for (const n of getNeighbors(curr, boardSize)) {
          const nk = pointKey(n);
          if (board[n.row][n.col] === color) {
            const cid = pointToChainId.get(nk);
            if (cid) borderChainIds.add(cid);
          } else if (!visitedNonColor.has(nk)) {
            visitedNonColor.add(nk);
            stack.push(n);
          }
        }
      }

      // A vital region must have at least one empty intersection (a liberty) and be bordered by `color`
      if (emptyPoints.length > 0 && borderChainIds.size > 0) {
        const sortedEmpty = sortPointsRowMajor(emptyPoints);
        regions.set(nextRegionId, {
          id: nextRegionId,
          points: sortPointsRowMajor(points),
          emptyPoints: sortedEmpty,
          emptyKeys: sortedEmpty.map(pointKey),
          borderChainIds
        });
        nextRegionId += 1;
      }
    }
  }

  // 3. Fixed-point elimination loop between candidate chains X and candidate regions R
  const aliveChainIds = new Set<string>(chains.keys());
  const validRegionIds = new Set<number>(regions.keys());

  const isRegionVitalToChain = (region: EnclosedRegionEntry, chain: ChainEntry): boolean => {
    for (const ek of region.emptyKeys) {
      if (!chain.libertyKeys.has(ek)) {
        return false;
      }
    }
    return true;
  };

  let changed = true;
  while (changed) {
    changed = false;

    // 3a. Prune regions whose border contains any eliminated chain
    for (const rid of [...validRegionIds]) {
      const region = regions.get(rid)!;
      for (const cid of region.borderChainIds) {
        if (!aliveChainIds.has(cid)) {
          validRegionIds.delete(rid);
          changed = true;
          break;
        }
      }
    }

    // 3b. Prune chains with fewer than 2 distinct vital regions in R
    for (const cid of [...aliveChainIds]) {
      const chain = chains.get(cid)!;
      let vitalCount = 0;
      for (const rid of validRegionIds) {
        const region = regions.get(rid)!;
        if (!region.borderChainIds.has(cid)) continue;
        if (isRegionVitalToChain(region, chain)) {
          vitalCount += 1;
          if (vitalCount >= 2) break;
        }
      }
      if (vitalCount < 2) {
        aliveChainIds.delete(cid);
        changed = true;
      }
    }
  }

  // 4. Collect final unconditionally alive groups & their vital region evidence
  const aliveGroupIds = [...aliveChainIds].sort();
  const vitalRegionsByGroup: Record<string, string[][]> = {};
  const aliveCoordSet = new Set<string>();

  for (const cid of aliveGroupIds) {
    const chain = chains.get(cid)!;
    for (const s of chain.stones) {
      aliveCoordSet.add(pointToGtp(s, boardSize));
    }

    const vitalCoords: string[][] = [];
    for (const rid of validRegionIds) {
      const region = regions.get(rid)!;
      if (!region.borderChainIds.has(cid)) continue;
      if (isRegionVitalToChain(region, chain)) {
        vitalCoords.push(region.points.map((p) => pointToGtp(p, boardSize)));
      }
    }
    vitalCoords.sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
    vitalRegionsByGroup[cid] = vitalCoords;
  }

  return {
    color,
    aliveGroupIds,
    vitalRegionsByGroup,
    aliveCoords: [...aliveCoordSet].sort()
  };
}

/**
 * Compute Benson unconditional life status for both Black and White groups on the board.
 */
export function computeBensonAll(board: CellState[][]): BensonBoardResult {
  const B = computeBensonForColor(board, 'B');
  const W = computeBensonForColor(board, 'W');
  const boardSize = board.length as BoardSize;
  const byGroupId: Record<string, BensonGroupStatus> = {};

  const seen = new Set<string>();
  for (let row = 0; row < boardSize; row++) {
    for (let col = 0; col < boardSize; col++) {
      const cell = board[row][col];
      if (!cell) continue;
      const k = `${row},${col}`;
      if (seen.has(k)) continue;
      const g = getGroupAndLiberties(board, { row, col });
      if (!g) continue;
      for (const s of g.stones) seen.add(pointKey(s));

      const id = makeGroupId(cell, g.stones, boardSize);
      const colorRes = cell === 'B' ? B : W;
      const vital = colorRes.vitalRegionsByGroup[id];
      byGroupId[id] = {
        bensonUnconditionallyAlive: Boolean(vital && vital.length >= 2),
        vitalRegionCoords: vital ?? []
      };
    }
  }

  return { B, W, byGroupId };
}
