#!/usr/bin/env node
import { readFileSync } from 'node:fs';

/**
 * Phase-1 Deterministic Local Exact Life-and-Death Solver (Alpha-Beta + Benson Cutoff + Ko Bounds).
 *
 * Reads standard Skill JSON from stdin and outputs structured JSON:
 *   - status: 'PRECONDITION_NOT_MET' (open boundary, external target liberties, or empty points > limit)
 *   - status: 'PROVED_ALIVE' | 'PROVED_DEAD' | 'PROVED_KO' (100% exact under explicit assumptions)
 *   - status: 'TIMEOUT' | 'DEPTH_LIMIT_REACHED' (honest INCONCLUSIVE fallback, never guesses)
 */

const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';
const DIRS = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1]
];

const EMPTY = 0;
const BLACK = 1;
const WHITE = 2;

function colorToNum(c) {
  return c === 'B' ? BLACK : WHITE;
}

function numToColor(n) {
  return n === BLACK ? 'B' : 'W';
}

function opp(n) {
  return n === BLACK ? WHITE : BLACK;
}

function gtpToPoint(coord, boardSize) {
  const cleaned = String(coord).trim().toUpperCase().replace(/^[BW]_/, '');
  const col = GTP_COLS.indexOf(cleaned[0]);
  const rowNum = Number.parseInt(cleaned.slice(1), 10);
  if (col < 0 || col >= boardSize || !Number.isInteger(rowNum) || rowNum < 1 || rowNum > boardSize) {
    return null;
  }
  return { row: boardSize - rowNum, col };
}

function idxToGtp(idx, boardSize) {
  const row = Math.floor(idx / boardSize);
  const col = idx % boardSize;
  return `${GTP_COLS[col]}${boardSize - row}`;
}

function pointToIdx(row, col, boardSize) {
  return row * boardSize + col;
}

function buildNeighbors(boardSize) {
  const n2 = boardSize * boardSize;
  const nbrs = new Array(n2);
  for (let r = 0; r < boardSize; r++) {
    for (let c = 0; c < boardSize; c++) {
      const list = [];
      for (const [dr, dc] of DIRS) {
        const nr = r + dr;
        const nc = c + dc;
        if (nr >= 0 && nr < boardSize && nc >= 0 && nc < boardSize) {
          list.push(nr * boardSize + nc);
        }
      }
      nbrs[r * boardSize + c] = list;
    }
  }
  return nbrs;
}

function getGroup(board, startIdx, nbrs) {
  const color = board[startIdx];
  if (color === EMPTY) return null;
  const stones = [];
  const liberties = new Set();
  const visited = new Set([startIdx]);
  const stack = [startIdx];

  while (stack.length > 0) {
    const cur = stack.pop();
    stones.push(cur);
    for (const nb of nbrs[cur]) {
      const cell = board[nb];
      if (cell === EMPTY) {
        liberties.add(nb);
      } else if (cell === color && !visited.has(nb)) {
        visited.add(nb);
        stack.push(nb);
      }
    }
  }
  return { color, stones, liberties };
}

/**
 * Sound Benson unconditional life check for `defenderColor` focused on target stones.
 * Returns true ONLY if at least one stone in `targetAnchorIndices` belongs to a
 * Benson unconditionally alive chain (zero false positives).
 */
function isTargetBensonAlive(board, defenderColor, targetAnchorIndices, nbrs, n2) {
  const visitedBlock = new Uint8Array(n2);
  const blockIdOfCell = new Int32Array(n2).fill(-1);
  const blocks = []; // { id, stones: number[] }

  for (let i = 0; i < n2; i++) {
    if (board[i] === defenderColor && !visitedBlock[i]) {
      const id = blocks.length;
      const stones = [];
      const stack = [i];
      visitedBlock[i] = 1;
      while (stack.length > 0) {
        const cur = stack.pop();
        stones.push(cur);
        blockIdOfCell[cur] = id;
        for (const nb of nbrs[cur]) {
          if (board[nb] === defenderColor && !visitedBlock[nb]) {
            visitedBlock[nb] = 1;
            stack.push(nb);
          }
        }
      }
      blocks.push({ id, stones });
    }
  }

  const targetBlockIds = new Set();
  for (const idx of targetAnchorIndices) {
    if (board[idx] === defenderColor && blockIdOfCell[idx] >= 0) {
      targetBlockIds.add(blockIdOfCell[idx]);
    }
  }
  if (targetBlockIds.size === 0) return false;

  // Find candidate X-enclosed regions (connected components of non-defenderColor cells)
  // Optimization: an X-enclosed region can ONLY be vital to some block C if EVERY empty cell
  // in the region is adjacent to defenderColor. Abort early if an empty cell has no defender neighbor!
  const visitedReg = new Uint8Array(n2);
  const regions = []; // { emptyCells: number[], borderBlockIds: Set<number> }

  // Only need to inspect regions touching our defender blocks
  for (const blk of blocks) {
    for (const s of blk.stones) {
      for (const nb of nbrs[s]) {
        if (board[nb] === defenderColor || visitedReg[nb]) continue;
        const queue = [nb];
        visitedReg[nb] = 1;
        const emptyCells = [];
        const borderBlockIds = new Set();
        let possibleVital = true;

        while (queue.length > 0) {
          const cur = queue.pop();
          if (board[cur] === EMPTY) {
            emptyCells.push(cur);
            if (possibleVital) {
              let touchesDef = false;
              for (const nn of nbrs[cur]) {
                if (board[nn] === defenderColor) {
                  touchesDef = true;
                  break;
                }
              }
              if (!touchesDef) possibleVital = false;
            }
          }
          for (const nn of nbrs[cur]) {
            if (board[nn] === defenderColor) {
              const bid = blockIdOfCell[nn];
              if (bid >= 0) borderBlockIds.add(bid);
            } else if (!visitedReg[nn]) {
              visitedReg[nn] = 1;
              queue.push(nn);
            }
          }
        }

        if (possibleVital && emptyCells.length > 0 && borderBlockIds.size > 0) {
          regions.push({ emptyCells, borderBlockIds });
        }
      }
    }
  }

  if (regions.length < 2) return false;

  // Standard Benson (1976) iterative pruning:
  // A region R is vital to block C in X iff:
  //   (1) every defender block bordering R is still in aliveBlocks (X), AND
  //   (2) every empty cell in R is adjacent to C.
  const aliveBlocks = new Set(blocks.map((b) => b.id));
  let activeRegions = regions;

  let changed = true;
  while (changed) {
    changed = false;

    const vitalCount = new Map();
    for (const bid of aliveBlocks) vitalCount.set(bid, 0);

    const nextRegions = [];
    for (const reg of activeRegions) {
      // Condition (1): ALL bordering defender blocks must still be in aliveBlocks
      let allBordersAlive = true;
      for (const bid of reg.borderBlockIds) {
        if (!aliveBlocks.has(bid)) {
          allBordersAlive = false;
          break;
        }
      }
      if (!allBordersAlive) {
        changed = true;
        continue;
      }

      // Condition (2): Intersect adjacent alive blocks across all empty cells in reg
      let common = null;
      for (const ec of reg.emptyCells) {
        const adj = new Set();
        for (const nn of nbrs[ec]) {
          const bid = blockIdOfCell[nn];
          if (bid >= 0 && aliveBlocks.has(bid)) {
            adj.add(bid);
          }
        }
        if (common === null) {
          common = adj;
        } else {
          for (const bid of common) {
            if (!adj.has(bid)) common.delete(bid);
          }
        }
        if (common.size === 0) break;
      }

      if (common && common.size > 0) {
        nextRegions.push(reg);
        for (const bid of common) {
          vitalCount.set(bid, (vitalCount.get(bid) || 0) + 1);
        }
      } else {
        changed = true;
      }
    }
    activeRegions = nextRegions;

    for (const bid of [...aliveBlocks]) {
      if ((vitalCount.get(bid) || 0) < 2) {
        aliveBlocks.delete(bid);
        changed = true;
      }
    }
  }

  for (const tid of targetBlockIds) {
    if (aliveBlocks.has(tid)) return true;
  }
  return false;
}

function tryPlay(board, moveIdx, side, koIdx, allowIgnoreKo, protectedMask, nbrs) {
  if (moveIdx === -1) {
    return {
      ok: true,
      nextBoard: board,
      captured: [],
      nextKoIdx: -1
    };
  }
  if (board[moveIdx] !== EMPTY) return { ok: false };
  if (moveIdx === koIdx && !allowIgnoreKo) return { ok: false };

  const nextBoard = new Uint8Array(board);
  nextBoard[moveIdx] = side;
  const enemy = opp(side);

  const captured = [];
  const checkedEnemy = new Set();

  for (const nb of nbrs[moveIdx]) {
    if (nextBoard[nb] === enemy && !checkedEnemy.has(nb)) {
      const grp = getGroup(nextBoard, nb, nbrs);
      if (!grp) continue;
      for (const s of grp.stones) checkedEnemy.add(s);

      // Assumed-safe external wall cannot be captured in local problem
      let isProtected = false;
      for (const s of grp.stones) {
        if (protectedMask[s]) {
          isProtected = true;
          break;
        }
      }
      if (isProtected) continue;

      if (grp.liberties.size === 0) {
        for (const s of grp.stones) {
          nextBoard[s] = EMPTY;
          captured.push(s);
        }
      }
    }
  }

  // Check suicide for newly placed group
  const ownGrp = getGroup(nextBoard, moveIdx, nbrs);
  if (!ownGrp || ownGrp.liberties.size === 0) {
    return { ok: false };
  }

  let nextKoIdx = -1;
  if (captured.length === 1 && ownGrp.stones.length === 1 && ownGrp.liberties.size === 1) {
    nextKoIdx = captured[0];
  }

  return {
    ok: true,
    nextBoard,
    captured,
    nextKoIdx
  };
}

function main() {
  const raw = readFileSync(0, 'utf8');
  const payload = JSON.parse(raw);

  const boardSize = payload.boardSize;
  const n2 = boardSize * boardSize;
  const nbrs = buildNeighbors(boardSize);
  const selection = payload.boardSelection || null;
  const input = payload.input || {};

  const maxEmptyPoints = Math.min(
    14,
    Math.max(1, typeof input.maxEmptyPoints === 'number' ? Math.floor(input.maxEmptyPoints) : 12)
  );
  const timeLimitMs = Math.min(
    12000,
    Math.max(100, typeof input.timeLimitMs === 'number' ? Math.floor(input.timeLimitMs) : 2000)
  );
  const firstPlayerStr = input.firstPlayer === 'B' || input.firstPlayer === 'W'
    ? input.firstPlayer
    : payload.nextPlayer === 'W'
      ? 'W'
      : 'B';

  const allowedPointsInput = Array.isArray(input.allowedPoints)
    ? input.allowedPoints
    : selection?.allowedPoints ?? [];

  const targetCoordsInput = Array.isArray(input.targetCoords) && input.targetCoords.length > 0
    ? input.targetCoords
    : selection?.targetGroupIds ?? [];

  const patchStones = Array.isArray(input.patchStones)
    ? input.patchStones
    : selection?.patchStones ?? [];

  const assumedSafeGroupIds = Array.isArray(input.assumedSafeGroupIds)
    ? input.assumedSafeGroupIds
    : selection?.assumedSafeGroupIds ?? [];

  // Build flat initial board
  const initBoard = new Uint8Array(n2);
  for (let r = 0; r < boardSize; r++) {
    for (let c = 0; c < boardSize; c++) {
      const v = payload.board[r]?.[c];
      if (v === 'B') initBoard[r * boardSize + c] = BLACK;
      else if (v === 'W') initBoard[r * boardSize + c] = WHITE;
    }
  }

  // Apply patchStones
  for (const ps of patchStones) {
    const pt = gtpToPoint(ps.coord, boardSize);
    if (!pt) continue;
    const idx = pointToIdx(pt.row, pt.col, boardSize);
    if (ps.remove) {
      initBoard[idx] = EMPTY;
    } else if (ps.player === 'B' || ps.player === 'W') {
      initBoard[idx] = colorToNum(ps.player);
    }
  }

  // 1. Precondition Gatekeeper
  const issues = [];
  const allowedIndices = [];
  const allowedSet = new Set();

  for (const c of allowedPointsInput) {
    const pt = gtpToPoint(c, boardSize);
    if (!pt) continue;
    const idx = pointToIdx(pt.row, pt.col, boardSize);
    if (!allowedSet.has(idx)) {
      allowedSet.add(idx);
      allowedIndices.push(idx);
    }
  }

  if (allowedIndices.length === 0) {
    issues.push({
      code: 'MISSING_ALLOWED_POINTS',
      message: '尚未提供局部允许落子点集（allowedPoints），请先与用户在左盘确认范围。'
    });
  }

  // Identify target group(s) and defenderColor
  let defenderColor = EMPTY;
  const targetAnchorIndices = [];
  const targetGroupStoneSet = new Set();

  for (const tc of targetCoordsInput) {
    const pt = gtpToPoint(tc, boardSize);
    if (!pt) continue;
    const idx = pointToIdx(pt.row, pt.col, boardSize);
    if (initBoard[idx] === EMPTY) continue;
    if (defenderColor === EMPTY) {
      defenderColor = initBoard[idx];
    }
    if (initBoard[idx] === defenderColor) {
      targetAnchorIndices.push(idx);
      const grp = getGroup(initBoard, idx, nbrs);
      if (grp) {
        for (const s of grp.stones) targetGroupStoneSet.add(s);
      }
    }
  }

  if (defenderColor === EMPTY || targetAnchorIndices.length === 0) {
    issues.push({
      code: 'MISSING_TARGET_GROUP',
      message: '未找到有效的目标死活棋块（targetCoords / targetGroupIds 指向空点或未提供）。'
    });
  }

  // Check empty points & static boundary closure
  let emptyPointCount = 0;
  const openBoundaryPoints = [];
  for (const idx of allowedIndices) {
    if (initBoard[idx] === EMPTY) emptyPointCount += 1;
    for (const nb of nbrs[idx]) {
      if (!allowedSet.has(nb) && initBoard[nb] === EMPTY) {
        openBoundaryPoints.push(idxToGtp(idx, boardSize));
        break;
      }
    }
  }
  openBoundaryPoints.sort();

  if (openBoundaryPoints.length > 0) {
    issues.push({
      code: 'REGION_NOT_CLOSED',
      openBoundaryPoints,
      message: `局部区域存在 ${openBoundaryPoints.length} 处静态漏风口（${openBoundaryPoints.join('、')}），精确求解器无法在开放边界上给出严格证明。`
    });
  }

  // Check if target group has any external liberties outside allowedPoints
  const externalTargetLiberties = [];
  if (targetGroupStoneSet.size > 0 && allowedSet.size > 0) {
    const extSet = new Set();
    for (const s of targetGroupStoneSet) {
      for (const nb of nbrs[s]) {
        if (initBoard[nb] === EMPTY && !allowedSet.has(nb) && !extSet.has(nb)) {
          extSet.add(nb);
          externalTargetLiberties.push(idxToGtp(nb, boardSize));
        }
      }
    }
    externalTargetLiberties.sort();
    if (externalTargetLiberties.length > 0) {
      issues.push({
        code: 'TARGET_HAS_EXTERNAL_LIBERTIES',
        externalTargetLiberties,
        message: `目标棋块在选区外仍有未封堵的气（${externalTargetLiberties.join('、')}），需将其纳入 allowedPoints 或临时补子封口后再求解。`
      });
    }
  }

  if (emptyPointCount > maxEmptyPoints) {
    issues.push({
      code: 'EMPTY_POINTS_EXCEED_LIMIT',
      emptyPointCount,
      maxEmptyPoints,
      message: `局部空点数为 ${emptyPointCount}，超过精确求解上限（${maxEmptyPoints} 个空点），建议缩小范围或改用 katago_analyze / local_rollout。`
    });
  }

  if (issues.length > 0) {
    process.stdout.write(
      JSON.stringify({
        level: 'DETERMINISTIC',
        status: 'PRECONDITION_NOT_MET',
        summary: {
          allowedPointCount: allowedIndices.length,
          emptyPointCount,
          maxEmptyPoints,
          openBoundaryPoints,
          externalTargetLiberties,
          targetColor: defenderColor !== EMPTY ? numToColor(defenderColor) : null
        },
        issues
      })
    );
    return;
  }

  const attackerColor = opp(defenderColor);
  const firstPlayer = colorToNum(firstPlayerStr);
  const maxDepth = Math.min(
    36,
    Math.max(
      10,
      typeof input.maxDepth === 'number'
        ? Math.floor(input.maxDepth)
        : Math.max(20, emptyPointCount * 2 + 8)
    )
  );

  // Build protectedMask from assumedSafeGroupIds + any opponent stone outside allowedPoints
  // that already has an external liberty outside allowedPoints (cannot be captured inside allowedPoints)
  const protectedMask = new Uint8Array(n2);
  for (const gid of assumedSafeGroupIds) {
    const pt = gtpToPoint(gid, boardSize);
    if (!pt) continue;
    const idx = pointToIdx(pt.row, pt.col, boardSize);
    if (initBoard[idx] === EMPTY) continue;
    const grp = getGroup(initBoard, idx, nbrs);
    if (grp) {
      for (const s of grp.stones) protectedMask[s] = 1;
    }
  }

  // Track the exact active cells whose state can change (allowedIndices + non-protected stones touching allowedIndices + target stones)
  const activeCellSet = new Set([...allowedIndices, ...targetGroupStoneSet]);
  for (const idx of allowedIndices) {
    for (const nb of nbrs[idx]) {
      if (initBoard[nb] !== EMPTY && !protectedMask[nb]) {
        const grp = getGroup(initBoard, nb, nbrs);
        if (grp) {
          let hasExtLib = false;
          for (const lib of grp.liberties) {
            if (!allowedSet.has(lib)) {
              hasExtLib = true;
              break;
            }
          }
          if (!hasExtLib) {
            for (const s of grp.stones) activeCellSet.add(s);
          }
        }
      }
    }
  }
  const activeCells = [...activeCellSet].sort((a, b) => a - b);

  const startMs = Date.now();
  const deadlineMs = startMs + timeLimitMs;

  // Immediate root check: already Benson alive?
  if (isTargetBensonAlive(initBoard, defenderColor, targetAnchorIndices, nbrs, n2)) {
    process.stdout.write(
      JSON.stringify({
        level: 'PROVED',
        status: 'PROVED_ALIVE',
        defenderColor: numToColor(defenderColor),
        firstPlayer: firstPlayerStr,
        bestFirstMove: null,
        proofLine: [],
        nodesSearched: 1,
        elapsedMs: Date.now() - startMs,
        message: '目标棋块在初始盘面已满足 Benson 无条件净活条件，直接证明净活。',
        assumptions: {
          allowedPointCount: allowedIndices.length,
          emptyPointCount,
          patchStoneCount: patchStones.length,
          assumedSafeGroupIds
        }
      })
    );
    return;
  }

  let initialKoIdx = -1;
  if (payload.koPoint) {
    const kp = gtpToPoint(payload.koPoint, boardSize);
    if (kp) initialKoIdx = pointToIdx(kp.row, kp.col, boardSize);
  }

  let totalNodes = 0;

  function stateKey(board, side, koIdx, prevPassed) {
    let s = `${side}:${koIdx}:${prevPassed ? 1 : 0}:`;
    for (let i = 0; i < activeCells.length; i++) {
      s += board[activeCells[i]];
    }
    return s;
  }

  function isTargetCaptured(board) {
    for (let i = 0; i < targetAnchorIndices.length; i++) {
      if (board[targetAnchorIndices[i]] === defenderColor) return false;
    }
    return true;
  }

  /**
   * 2-valued exact search under a fixed ko ownership assumption (`koOwner`):
   *   - Returns { outcome: +1 (Defender lives), -1 (Attacker kills), 0 (unknown/depth), line: string[], timedOut: boolean }
   *   - `koOwner` is allowed to ignore simple ko bans (modeling infinite external ko threats).
   */
  function runBoundSearch(koOwner) {
    const tt = new Map();
    const pathStates = new Set();
    let timedOut = false;

    function solve(board, side, koIdx, prevPassed, depth) {
      totalNodes += 1;
      if ((totalNodes & 255) === 0 && Date.now() >= deadlineMs) {
        timedOut = true;
        return { outcome: 0, line: [], pathDependent: true };
      }

      // Terminal 1: target completely captured -> Attacker wins (-1)
      if (isTargetCaptured(board)) {
        return { outcome: -1, line: [], pathDependent: false };
      }

      // Terminal 2: Benson unconditional life -> Defender wins (+1)
      if (isTargetBensonAlive(board, defenderColor, targetAnchorIndices, nbrs, n2)) {
        return { outcome: 1, line: [], pathDependent: false };
      }

      if (depth <= 0) {
        return { outcome: 0, line: [], pathDependent: true };
      }

      const key = stateKey(board, side, koIdx, prevPassed);
      if (pathStates.has(key)) {
        // Cycle under current koOwner (e.g., double ko / triple ko) -> Attacker failed to kill -> Defender survives
        return { outcome: 1, line: [], pathDependent: true };
      }

      const cached = tt.get(key);
      if (cached && cached.depth >= depth) {
        return { outcome: cached.outcome, line: cached.line, pathDependent: false };
      }

      pathStates.add(key);

      // Build ordered candidate moves: captures / target-adjacent first, then other empty points, then PASS
      const legalMoves = [];
      const allowIgnoreKo = side === koOwner;

      for (let i = 0; i < allowedIndices.length; i++) {
        const idx = allowedIndices[i];
        if (board[idx] !== EMPTY) continue;
        const res = tryPlay(board, idx, side, koIdx, allowIgnoreKo, protectedMask, nbrs);
        if (!res.ok) continue;

        let priority = 0;
        if (res.captured.length > 0) priority += 100;
        for (const nb of nbrs[idx]) {
          if (targetGroupStoneSet.has(nb)) {
            priority += 20;
            break;
          }
        }
        legalMoves.push({ idx, res, priority });
      }

      legalMoves.sort((a, b) => b.priority - a.priority);
      // Append PASS last
      legalMoves.push({
        idx: -1,
        res: { ok: true, nextBoard: board, captured: [], nextKoIdx: -1 },
        priority: -100
      });

      const isDefender = side === defenderColor;
      let sawUnknown = false;
      let anyPathDep = false;
      let fallbackLine = [];

      for (const mv of legalMoves) {
        if (timedOut) break;

        let child;
        if (mv.idx === -1 && prevPassed) {
          // Consecutive double pass with target still on the board -> Defender survives (alive/seki)
          child = { outcome: 1, line: [], pathDependent: false };
        } else {
          child = solve(
            mv.res.nextBoard,
            opp(side),
            mv.res.nextKoIdx,
            mv.idx === -1,
            depth - 1
          );
        }

        if (child.pathDependent) anyPathDep = true;

        const moveLabel = mv.idx === -1 ? 'pass' : idxToGtp(mv.idx, boardSize);
        if (isDefender) {
          if (child.outcome === 1) {
            pathStates.delete(key);
            const line = [moveLabel, ...child.line];
            if (!child.pathDependent) {
              tt.set(key, { outcome: 1, line, depth });
            }
            return { outcome: 1, line, pathDependent: child.pathDependent };
          }
          if (child.outcome === 0) sawUnknown = true;
          if (fallbackLine.length === 0 && child.outcome === -1) {
            fallbackLine = [moveLabel, ...child.line];
          }
        } else {
          if (child.outcome === -1) {
            pathStates.delete(key);
            const line = [moveLabel, ...child.line];
            if (!child.pathDependent) {
              tt.set(key, { outcome: -1, line, depth });
            }
            return { outcome: -1, line, pathDependent: child.pathDependent };
          }
          if (child.outcome === 0) sawUnknown = true;
          if (fallbackLine.length === 0 && child.outcome === 1) {
            fallbackLine = [moveLabel, ...child.line];
          }
        }
      }

      pathStates.delete(key);

      if (timedOut || sawUnknown) {
        return { outcome: 0, line: [], pathDependent: true };
      }

      const finalOutcome = isDefender ? -1 : 1;
      if (!anyPathDep) {
        tt.set(key, { outcome: finalOutcome, line: fallbackLine, depth });
      }
      return { outcome: finalOutcome, line: fallbackLine, pathDependent: anyPathDep };
    }

    const res = solve(initBoard, firstPlayer, initialKoIdx, false, maxDepth);
    return { ...res, timedOut };
  }

  // Pass 1: Does Defender live even if Attacker wins all kos?
  const attackerKoRes = runBoundSearch(attackerColor);
  if (attackerKoRes.timedOut) {
    process.stdout.write(
      JSON.stringify({
        level: 'INCONCLUSIVE',
        status: 'TIMEOUT',
        nodesSearched: totalNodes,
        elapsedMs: Date.now() - startMs,
        message: `局部精确求解在 ${timeLimitMs}ms 预算内未能完成完整证明（已搜索 ${totalNodes} 节点），建议缩小空点范围或改用 katago_analyze / local_rollout。`,
        assumptions: {
          allowedPointCount: allowedIndices.length,
          emptyPointCount,
          patchStoneCount: patchStones.length,
          assumedSafeGroupIds
        }
      })
    );
    return;
  }

  if (attackerKoRes.outcome === 1) {
    const cleanLine = attackerKoRes.line.filter((m) => m !== 'pass');
    process.stdout.write(
      JSON.stringify({
        level: 'PROVED',
        status: 'PROVED_ALIVE',
        defenderColor: numToColor(defenderColor),
        firstPlayer: firstPlayerStr,
        bestFirstMove: attackerKoRes.line[0] ?? null,
        proofLine: cleanLine.length > 0 ? attackerKoRes.line : [],
        nodesSearched: totalNodes,
        elapsedMs: Date.now() - startMs,
        message: `严格证明：在当前局部封闭前提下，${numToColor(defenderColor) === 'B' ? '黑' : '白'}方目标棋块无条件活棋（即使对方拥有无限劫材也无法杀棋）。`,
        assumptions: {
          allowedPointCount: allowedIndices.length,
          emptyPointCount,
          patchStoneCount: patchStones.length,
          assumedSafeGroupIds
        }
      })
    );
    return;
  }

  // Pass 2: Does Attacker kill even if Defender wins all kos?
  const defenderKoRes = runBoundSearch(defenderColor);
  if (defenderKoRes.timedOut) {
    process.stdout.write(
      JSON.stringify({
        level: 'INCONCLUSIVE',
        status: 'TIMEOUT',
        nodesSearched: totalNodes,
        elapsedMs: Date.now() - startMs,
        message: `局部精确求解在 ${timeLimitMs}ms 预算内未能完成完整证明（已搜索 ${totalNodes} 节点），建议缩小空点范围或改用 katago_analyze / local_rollout。`,
        assumptions: {
          allowedPointCount: allowedIndices.length,
          emptyPointCount,
          patchStoneCount: patchStones.length,
          assumedSafeGroupIds
        }
      })
    );
    return;
  }

  if (defenderKoRes.outcome === -1) {
    process.stdout.write(
      JSON.stringify({
        level: 'PROVED',
        status: 'PROVED_DEAD',
        defenderColor: numToColor(defenderColor),
        firstPlayer: firstPlayerStr,
        bestFirstMove: defenderKoRes.line[0] ?? null,
        proofLine: defenderKoRes.line,
        nodesSearched: totalNodes,
        elapsedMs: Date.now() - startMs,
        message: `严格证明：在当前局部封闭前提下，${numToColor(defenderColor) === 'B' ? '黑' : '白'}方目标棋块无条件净死（即使防守方拥有无限劫材也无法做活）。`,
        assumptions: {
          allowedPointCount: allowedIndices.length,
          emptyPointCount,
          patchStoneCount: patchStones.length,
          assumedSafeGroupIds
        }
      })
    );
    return;
  }

  if (attackerKoRes.outcome === -1 && defenderKoRes.outcome === 1) {
    process.stdout.write(
      JSON.stringify({
        level: 'PROVED',
        status: 'PROVED_KO',
        defenderColor: numToColor(defenderColor),
        firstPlayer: firstPlayerStr,
        bestFirstMove:
          firstPlayer === defenderColor
            ? defenderKoRes.line[0] ?? null
            : attackerKoRes.line[0] ?? null,
        proofLine:
          firstPlayer === defenderColor ? defenderKoRes.line : attackerKoRes.line,
        nodesSearched: totalNodes,
        elapsedMs: Date.now() - startMs,
        message: '严格证明：在双方最佳应对下，此局部死活结果为打劫（谁拥有更多外部劫材谁胜）。',
        assumptions: {
          allowedPointCount: allowedIndices.length,
          emptyPointCount,
          patchStoneCount: patchStones.length,
          assumedSafeGroupIds
        }
      })
    );
    return;
  }

  // Depth limit reached without full proof -> honest INCONCLUSIVE
  process.stdout.write(
    JSON.stringify({
      level: 'INCONCLUSIVE',
      status: 'DEPTH_LIMIT_REACHED',
      nodesSearched: totalNodes,
      elapsedMs: Date.now() - startMs,
      message: `精确搜索达到最大深度限制（maxDepth=${maxDepth}），无法给出完全确定的证明，请改用 katago_analyze 或 local_rollout 辅助判断。`,
      assumptions: {
        allowedPointCount: allowedIndices.length,
        emptyPointCount,
        patchStoneCount: patchStones.length,
        assumedSafeGroupIds
      }
    })
  );
}

main();
