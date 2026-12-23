#!/usr/bin/env node
import { readFileSync } from 'node:fs';

/**
 * Deterministic precondition gatekeeper script for exact local life-and-death solvers.
 * Reads standard Skill JSON from stdin and returns structured READY / PRECONDITION_NOT_MET JSON.
 */
const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';
const DIRS = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1]
];

function gtpToPoint(coord, boardSize) {
  const upper = String(coord).trim().toUpperCase();
  const col = GTP_COLS.indexOf(upper[0]);
  const rowNum = Number.parseInt(upper.slice(1), 10);
  if (col < 0 || col >= boardSize || !Number.isInteger(rowNum) || rowNum < 1 || rowNum > boardSize) {
    return null;
  }
  return { row: boardSize - rowNum, col };
}

function pointToGtp(row, col, boardSize) {
  return `${GTP_COLS[col]}${boardSize - row}`;
}

const raw = readFileSync(0, 'utf8');
const payload = JSON.parse(raw);
const boardSize = payload.boardSize;
const board = payload.board.map((row) => [...row]);
const selection = payload.boardSelection || null;
const input = payload.input || {};

const maxEmptyPoints =
  typeof input.maxEmptyPoints === 'number' && input.maxEmptyPoints > 0
    ? Math.floor(input.maxEmptyPoints)
    : 12;

const allowedPoints = Array.isArray(input.allowedPoints)
  ? input.allowedPoints
  : selection?.allowedPoints ?? [];

const patchStones = Array.isArray(input.patchStones)
  ? input.patchStones
  : selection?.patchStones ?? [];

const assumedSafeGroupIds = Array.isArray(input.assumedSafeGroupIds)
  ? input.assumedSafeGroupIds
  : selection?.assumedSafeGroupIds ?? [];

for (const ps of patchStones) {
  const pt = gtpToPoint(ps.coord, boardSize);
  if (pt) board[pt.row][pt.col] = ps.player;
}

const issues = [];
if (allowedPoints.length === 0) {
  issues.push({
    code: 'MISSING_ALLOWED_POINTS',
    message: '尚未指定允许落子的局部点集（allowedPoints），请先与用户在左盘确认范围。'
  });
}

const allowedSet = new Set();
const allowedCoords = [];
let emptyPointCount = 0;
const openBoundaryPoints = [];

for (const c of allowedPoints) {
  const pt = gtpToPoint(c, boardSize);
  if (!pt) continue;
  const key = `${pt.row},${pt.col}`;
  if (allowedSet.has(key)) continue;
  allowedSet.add(key);
  allowedCoords.push({ ...pt, coord: pointToGtp(pt.row, pt.col, boardSize) });
}

for (const pt of allowedCoords) {
  if (board[pt.row][pt.col] === null) {
    emptyPointCount += 1;
  }
  for (const [dr, dc] of DIRS) {
    const nr = pt.row + dr;
    const nc = pt.col + dc;
    if (nr < 0 || nr >= boardSize || nc < 0 || nc >= boardSize) continue;
    if (allowedSet.has(`${nr},${nc}`)) continue;
    if (board[nr][nc] === null) {
      openBoundaryPoints.push(pt.coord);
      break;
    }
  }
}

openBoundaryPoints.sort();

if (openBoundaryPoints.length > 0) {
  issues.push({
    code: 'REGION_NOT_CLOSED',
    openBoundaryPoints,
    message: `局部区域存在 ${openBoundaryPoints.length} 处静态漏风口（${openBoundaryPoints.join('、')}），需先扩大范围或临时补子封口。`
  });
}

if (emptyPointCount > maxEmptyPoints) {
  issues.push({
    code: 'EMPTY_POINTS_EXCEED_LIMIT',
    emptyPointCount,
    maxEmptyPoints,
    message: `局部空点数为 ${emptyPointCount}，超过精确求解上限（${maxEmptyPoints} 个空点），建议缩小范围或改用 KataGo 启发式分析。`
  });
}

const result = {
  level: 'DETERMINISTIC',
  status: issues.length === 0 ? 'READY' : 'PRECONDITION_NOT_MET',
  summary: {
    allowedPointCount: allowedCoords.length,
    emptyPointCount,
    maxEmptyPoints,
    openBoundaryPoints,
    isStaticallyClosed: openBoundaryPoints.length === 0,
    patchStoneCount: patchStones.length,
    assumedSafeGroupIds
  },
  issues
};

process.stdout.write(JSON.stringify(result));
