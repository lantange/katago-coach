import type { BoardSize, CellState, GridPoint, StoneColor } from '@katago-coach/shared';
import { gtpToPoint, pointToGtp } from '../game/coords.js';
import { boardToHash, getGroupAndLiberties, getNeighbors, opponentOf } from '../game/rules.js';
import {
  computeBensonAll,
  makeGroupId,
  sortPointsRowMajor,
  type BensonBoardResult
} from './benson.js';

export interface BoardGroupModel {
  id: string;
  color: StoneColor;
  anchorCoord: string;
  stones: string[];
  stoneCount: number;
  liberties: string[];
  libertyCount: number;
  isAtari: boolean;
  isZeroLiberty: boolean;
  adjacentEnemyGroupIds: string[];
  bensonUnconditionallyAlive: boolean;
  vitalRegionCoords: string[][];
}

export interface EmptyRegionModel {
  id: string;
  points: string[];
  size: number;
  borderBlackGroupIds: string[];
  borderWhiteGroupIds: string[];
  enclosedBy: 'B' | 'W' | 'mixed' | 'none';
}

export interface BoundaryGroupSummary {
  groupId: string;
  color: StoneColor;
  stoneCount: number;
  libertyCount: number;
  libertiesOutsideRegion: number;
  bensonUnconditionallyAlive: boolean;
}

export interface RegionTopologyDiagnostics {
  allowedPoints: string[];
  totalPointCount: number;
  emptyPointCount: number;
  occupiedPointCount: number;
  containedGroupIds: string[];
  boundaryGroups: BoundaryGroupSummary[];
  /** Points inside `allowedPoints` adjacent to an empty intersection outside `allowedPoints`. */
  openBoundaryPoints: string[];
  isStaticallyClosed: boolean;
}

export interface BoardModel {
  boardSize: BoardSize;
  boardHash: string;
  koPoint: string | null;
  groups: BoardGroupModel[];
  emptyRegions: EmptyRegionModel[];
  benson: BensonBoardResult;
  regionTopology: RegionTopologyDiagnostics | null;
}

export interface BuildBoardModelOptions {
  allowedPoints?: string[];
  koPoint?: string | null;
}

function pointKey(p: GridPoint): string {
  return `${p.row},${p.col}`;
}

/**
 * Pure, zero-side-effect structural AST builder for a Go board position.
 * Produces deterministic group graph, empty/single-color enclosed regions,
 * Benson unconditional life tags, and optional local-region precondition diagnostics.
 */
export function buildBoardModel(
  board: CellState[][],
  options: BuildBoardModelOptions = {}
): BoardModel {
  const boardSize = board.length as BoardSize;
  const boardHash = boardToHash(board);
  const benson = computeBensonAll(board);

  // 1. Scan all connected stone groups
  const pointToGroupId = new Map<string, string>();
  const rawGroups = new Map<
    string,
    {
      id: string;
      color: StoneColor;
      stones: GridPoint[];
      liberties: GridPoint[];
    }
  >();

  for (let row = 0; row < boardSize; row++) {
    for (let col = 0; col < boardSize; col++) {
      const cell = board[row][col];
      if (!cell) continue;
      const k = `${row},${col}`;
      if (pointToGroupId.has(k)) continue;

      const g = getGroupAndLiberties(board, { row, col });
      if (!g) continue;

      const stones = sortPointsRowMajor(g.stones);
      const liberties = sortPointsRowMajor(g.liberties);
      const id = makeGroupId(cell, stones, boardSize);
      rawGroups.set(id, { id, color: cell, stones, liberties });
      for (const s of stones) {
        pointToGroupId.set(pointKey(s), id);
      }
    }
  }

  // Build group models with adjacent enemy groups and Benson status
  const groups: BoardGroupModel[] = [];
  const groupById = new Map<string, BoardGroupModel>();

  for (const raw of rawGroups.values()) {
    const enemyColor = opponentOf(raw.color);
    const enemyIds = new Set<string>();
    for (const s of raw.stones) {
      for (const n of getNeighbors(s, boardSize)) {
        if (board[n.row][n.col] === enemyColor) {
          const eid = pointToGroupId.get(pointKey(n));
          if (eid) enemyIds.add(eid);
        }
      }
    }

    const bensonStatus = benson.byGroupId[raw.id] ?? {
      bensonUnconditionallyAlive: false,
      vitalRegionCoords: []
    };
    const stoneCoords = raw.stones.map((p) => pointToGtp(p, boardSize));
    const libertyCoords = raw.liberties.map((p) => pointToGtp(p, boardSize));

    const model: BoardGroupModel = {
      id: raw.id,
      color: raw.color,
      anchorCoord: stoneCoords[0],
      stones: stoneCoords,
      stoneCount: stoneCoords.length,
      liberties: libertyCoords,
      libertyCount: libertyCoords.length,
      isAtari: libertyCoords.length === 1,
      isZeroLiberty: libertyCoords.length === 0,
      adjacentEnemyGroupIds: [...enemyIds].sort(),
      bensonUnconditionallyAlive: bensonStatus.bensonUnconditionallyAlive,
      vitalRegionCoords: bensonStatus.vitalRegionCoords
    };
    groups.push(model);
    groupById.set(model.id, model);
  }
  groups.sort((a, b) => a.id.localeCompare(b.id));

  // 2. Scan 4-connected empty regions
  const visitedEmpty = new Set<string>();
  const emptyRegions: EmptyRegionModel[] = [];

  for (let row = 0; row < boardSize; row++) {
    for (let col = 0; col < boardSize; col++) {
      if (board[row][col] !== null) continue;
      const startKey = `${row},${col}`;
      if (visitedEmpty.has(startKey)) continue;

      const pts: GridPoint[] = [];
      const blackBorders = new Set<string>();
      const whiteBorders = new Set<string>();
      const stack: GridPoint[] = [{ row, col }];
      visitedEmpty.add(startKey);

      while (stack.length > 0) {
        const curr = stack.pop()!;
        pts.push(curr);
        for (const n of getNeighbors(curr, boardSize)) {
          const cell = board[n.row][n.col];
          const nk = pointKey(n);
          if (cell === null) {
            if (!visitedEmpty.has(nk)) {
              visitedEmpty.add(nk);
              stack.push(n);
            }
          } else {
            const gid = pointToGroupId.get(nk);
            if (gid) {
              if (cell === 'B') blackBorders.add(gid);
              else whiteBorders.add(gid);
            }
          }
        }
      }

      const sortedPts = sortPointsRowMajor(pts);
      const coordList = sortedPts.map((p) => pointToGtp(p, boardSize));
      const enclosedBy: EmptyRegionModel['enclosedBy'] =
        blackBorders.size > 0 && whiteBorders.size > 0
          ? 'mixed'
          : blackBorders.size > 0
            ? 'B'
            : whiteBorders.size > 0
              ? 'W'
              : 'none';

      emptyRegions.push({
        id: `E_${coordList[0]}`,
        points: coordList,
        size: coordList.length,
        borderBlackGroupIds: [...blackBorders].sort(),
        borderWhiteGroupIds: [...whiteBorders].sort(),
        enclosedBy
      });
    }
  }
  emptyRegions.sort((a, b) => a.id.localeCompare(b.id));

  // 3. Optional local-region topology diagnostics
  let regionTopology: RegionTopologyDiagnostics | null = null;
  if (options.allowedPoints && options.allowedPoints.length > 0) {
    const allowedSet = new Set<string>();
    const allowedGridPoints: GridPoint[] = [];
    for (const rawCoord of options.allowedPoints) {
      const pt = gtpToPoint(rawCoord, boardSize);
      if (!pt) continue;
      const k = pointKey(pt);
      if (allowedSet.has(k)) continue;
      allowedSet.add(k);
      allowedGridPoints.push(pt);
    }

    const sortedAllowedPts = sortPointsRowMajor(allowedGridPoints);
    const allowedCoords = sortedAllowedPts.map((p) => pointToGtp(p, boardSize));

    let emptyPointCount = 0;
    let occupiedPointCount = 0;
    const containedGroupIds = new Set<string>();
    const boundaryGroupIds = new Set<string>();
    const openBoundarySet = new Set<string>();

    for (const pt of sortedAllowedPts) {
      const k = pointKey(pt);
      const cell = board[pt.row][pt.col];
      if (cell === null) {
        emptyPointCount += 1;
      } else {
        occupiedPointCount += 1;
        const gid = pointToGroupId.get(k);
        if (gid) containedGroupIds.add(gid);
      }

      for (const n of getNeighbors(pt, boardSize)) {
        const nk = pointKey(n);
        if (allowedSet.has(nk)) continue;
        const nCell = board[n.row][n.col];
        if (nCell === null) {
          // Adjacent to an empty intersection outside `allowedPoints` => static boundary leak
          openBoundarySet.add(pointToGtp(pt, boardSize));
        } else {
          const gid = pointToGroupId.get(nk);
          if (gid) boundaryGroupIds.add(gid);
        }
      }
    }

    const boundaryGroups: BoundaryGroupSummary[] = [];
    for (const gid of [...boundaryGroupIds].sort()) {
      if (containedGroupIds.has(gid)) continue;
      const g = groupById.get(gid);
      if (!g) continue;
      const raw = rawGroups.get(gid)!;
      let libertiesOutsideRegion = 0;
      for (const lib of raw.liberties) {
        if (!allowedSet.has(pointKey(lib))) {
          libertiesOutsideRegion += 1;
        }
      }
      boundaryGroups.push({
        groupId: g.id,
        color: g.color,
        stoneCount: g.stoneCount,
        libertyCount: g.libertyCount,
        libertiesOutsideRegion,
        bensonUnconditionallyAlive: g.bensonUnconditionallyAlive
      });
    }

    const openBoundaryPoints = [...openBoundarySet].sort();
    regionTopology = {
      allowedPoints: allowedCoords,
      totalPointCount: allowedCoords.length,
      emptyPointCount,
      occupiedPointCount,
      containedGroupIds: [...containedGroupIds].sort(),
      boundaryGroups,
      openBoundaryPoints,
      isStaticallyClosed: openBoundaryPoints.length === 0
    };
  }

  return {
    boardSize,
    boardHash,
    koPoint: options.koPoint ?? null,
    groups,
    emptyRegions,
    benson,
    regionTopology
  };
}
