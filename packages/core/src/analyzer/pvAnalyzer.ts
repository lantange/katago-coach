import type { BoardSize, CellState, GridPoint, MoveCoord, StoneColor } from '@katago-coach/shared';
import { gtpToPoint, pointToGtp } from '../game/coords.js';
import {
  boardToHash,
  cloneBoard,
  getGroupAndLiberties,
  getNeighbors,
  opponentOf,
  tryApplyMove
} from '../game/rules.js';

const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

const ZONE_LABELS = [
  ['左上角', '上边', '右上角'],
  ['左边', '中腹', '右边'],
  ['左下角', '下边', '右下角']
] as const;

export interface PvAtariTarget {
  anchorCoord: string;
  stoneCount: number;
}

export interface PvStepEvent {
  step: number;
  player: StoneColor;
  coord: MoveCoord;
  area: string;
  captured: string[];
  selfLiberties: number | null;
  atariTargets: PvAtariTarget[];
  escapedAtari: boolean;
  connectedFriendlyGroups: boolean;
  selfAtari: boolean;
  koPoint: string | null;
  isTenuki: boolean;
  events: string[];
  caption: string;
}

export interface LocalAsciiCrop {
  label: string;
  regionLabel: string;
  beforeAscii: string;
  afterAscii?: string;
}

export interface PvAnalysisResult {
  steps: PvStepEvent[];
  totalCaptured: { B: number; W: number };
  hasTenuki: boolean;
  localCrops: LocalAsciiCrop[];
}

export function describeCoordLocation(coord: string, boardSize: BoardSize): string {
  if (coord === 'pass') return '停着';
  const pt = gtpToPoint(coord, boardSize);
  if (!pt) return coord;

  const zr = Math.min(2, Math.floor((pt.row * 3) / boardSize));
  const zc = Math.min(2, Math.floor((pt.col * 3) / boardSize));
  const zone = ZONE_LABELS[zr][zc];

  const distEdge = Math.min(pt.row, boardSize - 1 - pt.row, pt.col, boardSize - 1 - pt.col) + 1;
  if (zone === '中腹') return '中腹';
  return `${zone}${distEdge}路`;
}

function chebyshevDist(a: GridPoint, b: GridPoint): number {
  return Math.max(Math.abs(a.row - b.row), Math.abs(a.col - b.col));
}

function renderAsciiWindow(
  board: CellState[][],
  minRow: number,
  maxRow: number,
  minCol: number,
  maxCol: number
): string {
  const boardSize = board.length as BoardSize;
  const colHeaders: string[] = [];
  for (let c = minCol; c <= maxCol; c++) {
    colHeaders.push(GTP_COLS[c]);
  }
  const lines: string[] = [`   ${colHeaders.join(' ')}`];
  for (let r = minRow; r <= maxRow; r++) {
    const rowLabel = String(boardSize - r).padStart(2, ' ');
    const cells: string[] = [];
    for (let c = minCol; c <= maxCol; c++) {
      const v = board[r][c];
      cells.push(v === 'B' ? 'X' : v === 'W' ? 'O' : '.');
    }
    lines.push(`${rowLabel} ${cells.join(' ')}`);
  }
  return lines.join('\n');
}

function clampWindow(
  points: GridPoint[],
  boardSize: BoardSize,
  padding: number,
  maxSpan: number
): { minRow: number; maxRow: number; minCol: number; maxCol: number } {
  let minRow = boardSize - 1;
  let maxRow = 0;
  let minCol = boardSize - 1;
  let maxCol = 0;
  for (const p of points) {
    if (p.row < minRow) minRow = p.row;
    if (p.row > maxRow) maxRow = p.row;
    if (p.col < minCol) minCol = p.col;
    if (p.col > maxCol) maxCol = p.col;
  }

  minRow = Math.max(0, minRow - padding);
  maxRow = Math.min(boardSize - 1, maxRow + padding);
  minCol = Math.max(0, minCol - padding);
  maxCol = Math.min(boardSize - 1, maxCol + padding);

  // Enforce maxSpan (e.g., 9x9) centered on cluster mean so tenuki never blows up into 19x19
  if (maxRow - minRow + 1 > maxSpan) {
    const center = Math.round(points.reduce((acc, p) => acc + p.row, 0) / points.length);
    const half = Math.floor(maxSpan / 2);
    minRow = Math.max(0, center - half);
    maxRow = Math.min(boardSize - 1, minRow + maxSpan - 1);
    if (maxRow - minRow + 1 < maxSpan) {
      minRow = Math.max(0, maxRow - maxSpan + 1);
    }
  }
  if (maxCol - minCol + 1 > maxSpan) {
    const center = Math.round(points.reduce((acc, p) => acc + p.col, 0) / points.length);
    const half = Math.floor(maxSpan / 2);
    minCol = Math.max(0, center - half);
    maxCol = Math.min(boardSize - 1, minCol + maxSpan - 1);
    if (maxCol - minCol + 1 < maxSpan) {
      minCol = Math.max(0, maxCol - maxSpan + 1);
    }
  }

  return { minRow, maxRow, minCol, maxCol };
}

function countStonesInWindow(
  board: CellState[][],
  win: { minRow: number; maxRow: number; minCol: number; maxCol: number }
): number {
  let count = 0;
  for (let r = win.minRow; r <= win.maxRow; r++) {
    for (let c = win.minCol; c <= win.maxCol; c++) {
      if (board[r][c] !== null) count++;
    }
  }
  return count;
}

function buildLocalAsciiCrops(
  startBoard: CellState[][],
  endBoard: CellState[][],
  steps: PvStepEvent[]
): LocalAsciiCrop[] {
  const boardSize = startBoard.length as BoardSize;
  const movePts: Array<{ step: PvStepEvent; pt: GridPoint }> = [];
  for (const s of steps) {
    if (s.coord === 'pass') continue;
    const pt = gtpToPoint(s.coord, boardSize);
    if (pt) movePts.push({ step: s, pt });
  }
  if (movePts.length === 0) return [];

  // Cluster moves by Chebyshev distance <= 4
  const clusters: Array<Array<{ step: PvStepEvent; pt: GridPoint }>> = [];
  for (const item of movePts) {
    let placed = false;
    for (const cluster of clusters) {
      if (cluster.some((existing) => chebyshevDist(existing.pt, item.pt) <= 4)) {
        cluster.push(item);
        placed = true;
        break;
      }
    }
    if (!placed) {
      clusters.push([item]);
    }
  }

  const crops: LocalAsciiCrop[] = [];

  // Primary fight zone: cluster containing move #1 (clusters[0])
  const primary = clusters[0];
  const primaryWin = clampWindow(
    primary.map((c) => c.pt),
    boardSize,
    2,
    9
  );
  const primaryHasCaptures = primary.some((c) => c.step.captured.length > 0);
  const primaryRegionLabel = `${pointToGtp({ row: primaryWin.minRow, col: primaryWin.minCol }, boardSize)}–${pointToGtp({ row: primaryWin.maxRow, col: primaryWin.maxCol }, boardSize)}`;
  crops.push({
    label: `主战区（${primary[0].step.area}）`,
    regionLabel: primaryRegionLabel,
    beforeAscii: renderAsciiWindow(
      startBoard,
      primaryWin.minRow,
      primaryWin.maxRow,
      primaryWin.minCol,
      primaryWin.maxCol
    ),
    ...(primaryHasCaptures
      ? {
          afterAscii: renderAsciiWindow(
            endBoard,
            primaryWin.minRow,
            primaryWin.maxRow,
            primaryWin.minCol,
            primaryWin.maxCol
          )
        }
      : {})
  });

  // Optional secondary fight zone (only if >= 2 moves AND has pre-existing local stones)
  const secondaryCandidates = clusters
    .slice(1)
    .filter((c) => c.length >= 2)
    .sort((a, b) => b.length - a.length);

  if (secondaryCandidates.length > 0) {
    const secondary = secondaryCandidates[0];
    const secWin = clampWindow(
      secondary.map((c) => c.pt),
      boardSize,
      2,
      7
    );
    if (countStonesInWindow(startBoard, secWin) > 0) {
      const secHasCaptures = secondary.some((c) => c.step.captured.length > 0);
      const secRegionLabel = `${pointToGtp({ row: secWin.minRow, col: secWin.minCol }, boardSize)}–${pointToGtp({ row: secWin.maxRow, col: secWin.maxCol }, boardSize)}`;
      crops.push({
        label: `次战区（${secondary[0].step.area}）`,
        regionLabel: secRegionLabel,
        beforeAscii: renderAsciiWindow(
          startBoard,
          secWin.minRow,
          secWin.maxRow,
          secWin.minCol,
          secWin.maxCol
        ),
        ...(secHasCaptures
          ? {
              afterAscii: renderAsciiWindow(
                endBoard,
                secWin.minRow,
                secWin.maxRow,
                secWin.minCol,
                secWin.maxCol
              )
            }
          : {})
      });
    }
  }

  return crops;
}

/**
 * Deterministic PV tactical decoder (0 KataGo calls, < 1ms):
 * Simulates a PV sequence using exact Go rules and extracts per-move captures,
 * atari, escape-from-atari, group connection, ko, tenuki, human-readable captions,
 * and bounded local ASCII board crops (before-PV, plus after-PV when captures occur).
 */
export function analyzePvSequence(
  startBoard: CellState[][],
  startPlayer: StoneColor,
  pvCoords: MoveCoord[],
  options?: {
    prevBoardHashBeforeOpponent?: string | null;
    anchorCoord?: string | null;
    includeLocalCrops?: boolean;
  }
): PvAnalysisResult {
  const boardSize = startBoard.length as BoardSize;
  const initialClone = cloneBoard(startBoard);
  let board = cloneBoard(startBoard);
  let player = startPlayer;
  let prevHash2 = options?.prevBoardHashBeforeOpponent ?? null;
  let prevHash1 = boardToHash(board);

  let prevMovePt: GridPoint | null =
    options?.anchorCoord && options.anchorCoord !== 'pass'
      ? gtpToPoint(options.anchorCoord, boardSize)
      : null;

  const steps: PvStepEvent[] = [];
  const totalCaptured = { B: 0, W: 0 };
  let hasTenuki = false;

  for (let i = 0; i < pvCoords.length; i++) {
    const rawCoord = pvCoords[i];
    const coord: MoveCoord =
      rawCoord.toLowerCase() === 'pass' ? 'pass' : (rawCoord.toUpperCase() as MoveCoord);
    const stepNum = i + 1;
    const playerLabel = player === 'B' ? '黑' : '白';

    if (coord === 'pass') {
      const applied = tryApplyMove(board, player, 'pass', prevHash2);
      if (!applied.ok) break;
      steps.push({
        step: stepNum,
        player,
        coord: 'pass',
        area: '停着',
        captured: [],
        selfLiberties: null,
        atariTargets: [],
        escapedAtari: false,
        connectedFriendlyGroups: false,
        selfAtari: false,
        koPoint: null,
        isTenuki: false,
        events: ['停着'],
        caption: `${playerLabel} 停着（Pass）`
      });
      board = applied.board;
      prevHash2 = prevHash1;
      prevHash1 = applied.boardHash;
      player = opponentOf(player);
      continue;
    }

    const pt = gtpToPoint(coord, boardSize);
    if (!pt) break;

    // Pre-move neighborhood inspection (friendly groups for connection / escape-atari)
    const opp = opponentOf(player);
    const friendlyGroupRoots = new Set<string>();
    let hadFriendlyInAtari = false;
    const prevOppLibertyCount = new Map<string, number>();

    for (const n of getNeighbors(pt, boardSize)) {
      const cell = board[n.row][n.col];
      if (cell === player) {
        const g = getGroupAndLiberties(board, n);
        if (g) {
          const rootKey = g.stones
            .map((s) => `${s.row},${s.col}`)
            .sort()[0];
          friendlyGroupRoots.add(rootKey);
          if (g.liberties.length === 1) hadFriendlyInAtari = true;
        }
      } else if (cell === opp) {
        const g = getGroupAndLiberties(board, n);
        if (g) {
          const rootKey = g.stones
            .map((s) => `${s.row},${s.col}`)
            .sort()[0];
          prevOppLibertyCount.set(rootKey, g.liberties.length);
        }
      }
    }

    const applied = tryApplyMove(board, player, coord, prevHash2);
    if (!applied.ok) break;

    const area = describeCoordLocation(coord, boardSize);
    const isTenuki = prevMovePt !== null && chebyshevDist(prevMovePt, pt) > 4;
    if (isTenuki) hasTenuki = true;

    const selfGroup = getGroupAndLiberties(applied.board, pt);
    const selfLiberties = selfGroup ? selfGroup.liberties.length : 0;
    const escapedAtari = hadFriendlyInAtari && selfLiberties >= 2;
    const connectedFriendlyGroups = friendlyGroupRoots.size >= 2;
    const selfAtari = selfLiberties === 1;

    // Check newly ataried opponent groups adjacent to `pt`
    const atariTargets: PvAtariTarget[] = [];
    const seenOppRoots = new Set<string>();
    for (const n of getNeighbors(pt, boardSize)) {
      if (applied.board[n.row][n.col] !== opp) continue;
      const g = getGroupAndLiberties(applied.board, n);
      if (!g) continue;
      const sortedStones = [...g.stones].sort((a, b) =>
        a.row !== b.row ? a.row - b.row : a.col - b.col
      );
      const rootKey = `${sortedStones[0].row},${sortedStones[0].col}`;
      if (seenOppRoots.has(rootKey)) continue;
      seenOppRoots.add(rootKey);
      if (g.liberties.length === 1) {
        const prevLibs = prevOppLibertyCount.get(rootKey);
        if (prevLibs === undefined || prevLibs > 1) {
          atariTargets.push({
            anchorCoord: pointToGtp(sortedStones[0], boardSize),
            stoneCount: g.stones.length
          });
        }
      }
    }

    if (applied.captured.length > 0) {
      totalCaptured[player] += applied.captured.length;
    }

    // Compose crisp, deterministic Chinese tactical events & caption
    const events: string[] = [];
    const oppLabel = opp === 'B' ? '黑' : '白';
    if (isTenuki) {
      events.push(`脱先转向${area}`);
    }
    if (applied.captured.length > 0) {
      events.push(`提掉${oppLabel} ${applied.captured.length} 子`);
    }
    if (applied.koPoint) {
      events.push(`触发打劫（劫点 ${applied.koPoint}）`);
    }
    if (atariTargets.length > 0) {
      const targetDesc = atariTargets
        .map((t) => `${oppLabel}${t.anchorCoord}${t.stoneCount > 1 ? `等${t.stoneCount}子` : ''}`)
        .join('、');
      events.push(`打吃${targetDesc}（剩1气）`);
    }
    if (escapedAtari) {
      events.push(`长出脱险（增至${selfLiberties}气）`);
    } else if (connectedFriendlyGroups) {
      events.push(`联络己方棋块（${selfLiberties}气）`);
    }
    if (selfAtari && applied.captured.length === 0) {
      events.push(atariTargets.length > 0 ? '扑入紧气（自身剩1气）' : '自身仅剩1气');
    }

    const captionBody =
      events.length > 0 ? events.join('，') : `${area}落子（${selfLiberties}气）`;
    const caption = `${playerLabel} ${coord} · ${captionBody}`;

    steps.push({
      step: stepNum,
      player,
      coord,
      area,
      captured: applied.captured,
      selfLiberties,
      atariTargets,
      escapedAtari,
      connectedFriendlyGroups,
      selfAtari,
      koPoint: applied.koPoint,
      isTenuki,
      events,
      caption
    });

    board = applied.board;
    prevHash2 = prevHash1;
    prevHash1 = applied.boardHash;
    prevMovePt = pt;
    player = opp;
  }

  const localCrops =
    options?.includeLocalCrops !== false
      ? buildLocalAsciiCrops(initialClone, board, steps)
      : [];

  return {
    steps,
    totalCaptured,
    hasTenuki,
    localCrops
  };
}
