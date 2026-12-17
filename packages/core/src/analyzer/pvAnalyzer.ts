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

export interface PvReducedLibertyTarget {
  anchorCoord: string;
  stoneCount: number;
  fromLiberties: number;
  toLiberties: number;
}

export interface PvCapturingRaceInfo {
  selfLiberties: number;
  oppAnchorCoord: string;
  oppLiberties: number;
  lead: number;
}

export interface PvStepEvent {
  step: number;
  player: StoneColor;
  coord: MoveCoord;
  area: string;
  captured: string[];
  selfLiberties: number | null;
  atariTargets: PvAtariTarget[];
  reducedOppLiberties: PvReducedLibertyTarget[];
  libertyGain: number | null;
  capturingRace: PvCapturingRaceInfo | null;
  cutOppGroupsCount: number;
  escapedAtari: boolean;
  connectedFriendlyGroups: boolean;
  selfAtari: boolean;
  koPoint: string | null;
  isTenuki: boolean;
  shapeTags: string[];
  directionTag: string | null;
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

function distFromEdge(pt: GridPoint, boardSize: BoardSize): number {
  return Math.min(pt.row, boardSize - 1 - pt.row, pt.col, boardSize - 1 - pt.col) + 1;
}

const STEP_SHAPE_BY_DELTA: Record<string, string> = {
  '1,1': '尖',
  '0,2': '跳',
  '0,3': '大跳',
  '1,2': '小飞',
  '1,3': '大飞',
  '2,2': '象飞'
};

function detectStepShapeAndDirection(options: {
  beforeBoard: CellState[][];
  afterBoard: CellState[][];
  pt: GridPoint;
  player: StoneColor;
  boardSize: BoardSize;
  hadFriendlyNeighbor: boolean;
  hadOppNeighbor: boolean;
  isTenuki: boolean;
  isCut: boolean;
}): { shapeTags: string[]; directionTag: string | null } {
  const {
    beforeBoard,
    afterBoard,
    pt,
    player,
    boardSize,
    hadFriendlyNeighbor,
    hadOppNeighbor,
    isTenuki,
    isCut
  } = options;
  const opp = opponentOf(player);
  const shapeTags: string[] = [];
  let directionTag: string | null = null;
  const selfEdgeDist = distFromEdge(pt, boardSize);

  // 1. Tiger's mouth (虎口): an empty interior neighbor of `pt` surrounded by 3 friendly stones + 1 empty
  for (const n of getNeighbors(pt, boardSize)) {
    if (afterBoard[n.row][n.col] !== null) continue;
    const mouthNeighbors = getNeighbors(n, boardSize);
    if (mouthNeighbors.length !== 4) continue;
    let friendlyCnt = 0;
    let emptyCnt = 0;
    for (const mn of mouthNeighbors) {
      const c = afterBoard[mn.row][mn.col];
      if (c === player) friendlyCnt++;
      else if (c === null) emptyCnt++;
    }
    if (friendlyCnt === 3 && emptyCnt === 1) {
      shapeTags.push('虎口');
      break;
    }
  }

  // 2. Contact shapes against opponent: 扳 / 压 / 碰·靠
  if (hadOppNeighbor) {
    if (hadFriendlyNeighbor) {
      // Check diagonal between an orthogonal friendly stone and orthogonal opponent stone -> 扳
      let isHane = false;
      for (const fn of getNeighbors(pt, boardSize)) {
        if (beforeBoard[fn.row][fn.col] !== player) continue;
        for (const on of getNeighbors(pt, boardSize)) {
          if (beforeBoard[on.row][on.col] !== opp) continue;
          if (Math.abs(fn.row - on.row) === 1 && Math.abs(fn.col - on.col) === 1) {
            isHane = true;
            break;
          }
        }
        if (isHane) break;
      }
      if (isHane) shapeTags.push('扳');
    } else if (!isCut) {
      shapeTags.push('碰/靠');
    }

    // 压: orthogonally pressing an opponent stone on low lines (<= 3) from a higher line
    for (const on of getNeighbors(pt, boardSize)) {
      if (beforeBoard[on.row][on.col] !== opp) continue;
      const oppEdge = distFromEdge(on, boardSize);
      if (oppEdge <= 3 && selfEdgeDist >= oppEdge + 1) {
        shapeTags.push('压');
        break;
      }
    }
  } else if (hadFriendlyNeighbor) {
    // Extending directly from a friendly stone with no opponent contact -> 长
    shapeTags.push('长');
  }

  // 3. Nearest friendly stone relative step (尖/跳/大跳/小飞/大飞/象飞) when not orthogonally connected
  let nearestFriendly: { pt: GridPoint; distSq: number } | null = null;
  if (!hadFriendlyNeighbor && !isTenuki) {
    const rMin = Math.max(0, pt.row - 3);
    const rMax = Math.min(boardSize - 1, pt.row + 3);
    const cMin = Math.max(0, pt.col - 3);
    const cMax = Math.min(boardSize - 1, pt.col + 3);
    for (let r = rMin; r <= rMax; r++) {
      for (let c = cMin; c <= cMax; c++) {
        if (beforeBoard[r][c] !== player) continue;
        const dr = pt.row - r;
        const dc = pt.col - c;
        const distSq = dr * dr + dc * dc;
        if (!nearestFriendly || distSq < nearestFriendly.distSq) {
          nearestFriendly = { pt: { row: r, col: c }, distSq };
        }
      }
    }
    if (nearestFriendly) {
      const dr = Math.abs(pt.row - nearestFriendly.pt.row);
      const dc = Math.abs(pt.col - nearestFriendly.pt.col);
      const key = `${Math.min(dr, dc)},${Math.max(dr, dc)}`;
      const shape = STEP_SHAPE_BY_DELTA[key];
      if (shape) shapeTags.push(shape);
    }
  }

  // 4. Direction tag: 出头 (moving from <=3 line toward center) or 封锁 (capping low opponent stone from >=4 line)
  if (hadFriendlyNeighbor) {
    for (const fn of getNeighbors(pt, boardSize)) {
      if (beforeBoard[fn.row][fn.col] !== player) continue;
      if (distFromEdge(fn, boardSize) <= 3 && selfEdgeDist >= distFromEdge(fn, boardSize) + 1) {
        directionTag = '出头';
        break;
      }
    }
  } else if (
    nearestFriendly &&
    distFromEdge(nearestFriendly.pt, boardSize) <= 3 &&
    selfEdgeDist >= distFromEdge(nearestFriendly.pt, boardSize) + 1
  ) {
    directionTag = '出头';
  }

  if (!directionTag && !hadOppNeighbor && selfEdgeDist >= 4) {
    const rMin = Math.max(0, pt.row - 2);
    const rMax = Math.min(boardSize - 1, pt.row + 2);
    const cMin = Math.max(0, pt.col - 2);
    const cMax = Math.min(boardSize - 1, pt.col + 2);
    for (let r = rMin; r <= rMax; r++) {
      for (let c = cMin; c <= cMax; c++) {
        if (beforeBoard[r][c] !== opp) continue;
        const oppEdge = distFromEdge({ row: r, col: c }, boardSize);
        if (oppEdge <= 3 && selfEdgeDist >= oppEdge + 1) {
          directionTag = '封锁';
          break;
        }
      }
      if (directionTag) break;
    }
  }

  return { shapeTags, directionTag };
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
        reducedOppLiberties: [],
        libertyGain: null,
        capturingRace: null,
        cutOppGroupsCount: 0,
        escapedAtari: false,
        connectedFriendlyGroups: false,
        selfAtari: false,
        koPoint: null,
        isTenuki: false,
        shapeTags: [],
        directionTag: null,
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

    // Pre-move neighborhood inspection (friendly groups for connection / escape-atari, opponent groups for cut / liberty-reduction)
    const opp = opponentOf(player);
    const friendlyGroupRoots = new Set<string>();
    const oppGroupRootsBefore = new Set<string>();
    let hadFriendlyInAtari = false;
    let prevFriendlyMinLibs: number | null = null;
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
          if (prevFriendlyMinLibs === null || g.liberties.length < prevFriendlyMinLibs) {
            prevFriendlyMinLibs = g.liberties.length;
          }
        }
      } else if (cell === opp) {
        const g = getGroupAndLiberties(board, n);
        if (g) {
          const rootKey = g.stones
            .map((s) => `${s.row},${s.col}`)
            .sort()[0];
          oppGroupRootsBefore.add(rootKey);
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
    const cutOppGroupsCount = oppGroupRootsBefore.size >= 2 ? oppGroupRootsBefore.size : 0;
    const libertyGain =
      !escapedAtari &&
      prevFriendlyMinLibs !== null &&
      prevFriendlyMinLibs <= 3 &&
      selfLiberties > prevFriendlyMinLibs
        ? selfLiberties - prevFriendlyMinLibs
        : null;

    // Inspect surviving adjacent opponent groups for 打吃 (1 lib), 紧气 (2-3 libs reduced), and 对杀气数对比
    const atariTargets: PvAtariTarget[] = [];
    const reducedOppLiberties: PvReducedLibertyTarget[] = [];
    let tightestOppForRace: { anchorCoord: string; oppLiberties: number } | null = null;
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

      const anchorCoord = pointToGtp(sortedStones[0], boardSize);
      const prevLibs = prevOppLibertyCount.get(rootKey);
      if (g.liberties.length === 1) {
        if (prevLibs === undefined || prevLibs > 1) {
          atariTargets.push({
            anchorCoord,
            stoneCount: g.stones.length
          });
        }
      } else if (
        prevLibs !== undefined &&
        g.liberties.length < prevLibs &&
        g.liberties.length <= 3
      ) {
        reducedOppLiberties.push({
          anchorCoord,
          stoneCount: g.stones.length,
          fromLiberties: prevLibs,
          toLiberties: g.liberties.length
        });
      }

      if (
        selfLiberties >= 1 &&
        selfLiberties <= 4 &&
        g.liberties.length <= 4 &&
        (!tightestOppForRace || g.liberties.length < tightestOppForRace.oppLiberties)
      ) {
        tightestOppForRace = { anchorCoord, oppLiberties: g.liberties.length };
      }
    }

    const capturingRace: PvCapturingRaceInfo | null = tightestOppForRace
      ? {
          selfLiberties,
          oppAnchorCoord: tightestOppForRace.anchorCoord,
          oppLiberties: tightestOppForRace.oppLiberties,
          lead: selfLiberties - tightestOppForRace.oppLiberties
        }
      : null;

    if (applied.captured.length > 0) {
      totalCaptured[player] += applied.captured.length;
    }

    const { shapeTags, directionTag } = detectStepShapeAndDirection({
      beforeBoard: board,
      afterBoard: applied.board,
      pt,
      player,
      boardSize,
      hadFriendlyNeighbor: friendlyGroupRoots.size > 0,
      hadOppNeighbor: oppGroupRootsBefore.size > 0,
      isTenuki,
      isCut: cutOppGroupsCount >= 2
    });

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
      events.push(`打吃${targetDesc}（对方剩1气）`);
    }
    if (cutOppGroupsCount >= 2) {
      events.push(`分断${oppLabel}棋块`);
    }
    if (escapedAtari) {
      events.push(`长出脱险（己方增至${selfLiberties}气）`);
    } else if (connectedFriendlyGroups) {
      events.push(`粘/补断（己方${selfLiberties}气）`);
    } else if (libertyGain !== null) {
      events.push(`延气（己方增至${selfLiberties}气）`);
    }
    if (reducedOppLiberties.length > 0) {
      const redDesc = reducedOppLiberties
        .map((r) => `${oppLabel}${r.anchorCoord}降至${r.toLiberties}气`)
        .join('、');
      events.push(`紧气（${redDesc}）`);
    }
    if (capturingRace && atariTargets.length === 0 && !selfAtari) {
      const leadText =
        capturingRace.lead > 0
          ? `领先${capturingRace.lead}气`
          : capturingRace.lead < 0
            ? `落后${Math.abs(capturingRace.lead)}气`
            : '同气';
      events.push(
        `对杀（己方${capturingRace.selfLiberties}气 vs ${oppLabel}${capturingRace.oppAnchorCoord}块${capturingRace.oppLiberties}气，${leadText}）`
      );
    }
    if (selfAtari && applied.captured.length === 0) {
      events.push(atariTargets.length > 0 ? '扑入紧气（自身剩1气）' : '自身仅剩1气');
    }

    // Append concise shape / direction terminology when available
    const termHints = [...shapeTags, ...(directionTag ? [directionTag] : [])];
    if (termHints.length > 0) {
      events.push(termHints.join('、'));
    }

    const captionBody =
      events.length > 0 ? events.join('，') : `${area}落子（己方${selfLiberties}气）`;
    const caption = `${playerLabel} ${coord} · ${captionBody}`;

    steps.push({
      step: stepNum,
      player,
      coord,
      area,
      captured: applied.captured,
      selfLiberties,
      atariTargets,
      reducedOppLiberties,
      libertyGain,
      capturingRace,
      cutOppGroupsCount,
      escapedAtari,
      connectedFriendlyGroups,
      selfAtari,
      koPoint: applied.koPoint,
      isTenuki,
      shapeTags,
      directionTag,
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
