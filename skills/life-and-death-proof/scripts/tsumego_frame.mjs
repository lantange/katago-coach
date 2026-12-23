#!/usr/bin/env node
import { readFileSync } from 'node:fs';

/**
 * Deterministic Tsumego Frame generator script (whitelisted Skill script).
 * Reads standard Skill JSON from stdin and outputs framed patchStones + protectedBounds JSON.
 */
const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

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

const allowedPoints = Array.isArray(input.allowedPoints)
  ? input.allowedPoints
  : selection?.allowedPoints ?? [];
const targetCoords = Array.isArray(input.targetCoords)
  ? input.targetCoords
  : selection?.targetGroupCoords ?? [];
const margin =
  typeof input.margin === 'number' ? Math.max(1, Math.min(3, Math.floor(input.margin))) : 2;
const defender = input.defenderColor === 'W' ? 'W' : 'B';
const attacker = defender === 'B' ? 'W' : 'B';

let minRow = boardSize;
let maxRow = -1;
let minCol = boardSize;
let maxCol = -1;

const includeCoord = (c) => {
  const pt = gtpToPoint(c, boardSize);
  if (!pt) return;
  if (pt.row < minRow) minRow = pt.row;
  if (pt.row > maxRow) maxRow = pt.row;
  if (pt.col < minCol) minCol = pt.col;
  if (pt.col > maxCol) maxCol = pt.col;
};

for (const c of allowedPoints) includeCoord(c);
for (const c of targetCoords) includeCoord(c);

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

if (maxRow === -1) {
  process.stdout.write(
    JSON.stringify({
      level: 'DETERMINISTIC',
      status: 'SKIPPED',
      addedFrameStones: [],
      message: '棋盘为空且未指定局部范围，跳过 Tsumego Frame。'
    })
  );
  process.exit(0);
}

const protectedBounds = {
  minRow: Math.max(0, minRow - margin),
  maxRow: Math.min(boardSize - 1, maxRow + margin),
  minCol: Math.max(0, minCol - margin),
  maxCol: Math.min(boardSize - 1, maxCol + margin)
};

const outsideEmpty = [];
for (let r = 0; r < boardSize; r++) {
  for (let c = 0; c < boardSize; c++) {
    const inProt =
      r >= protectedBounds.minRow &&
      r <= protectedBounds.maxRow &&
      c >= protectedBounds.minCol &&
      c <= protectedBounds.maxCol;
    if (!inProt && board[r][c] === null) {
      outsideEmpty.push({ row: r, col: c });
    }
  }
}

if (outsideEmpty.length < 10) {
  process.stdout.write(
    JSON.stringify({
      level: 'DETERMINISTIC',
      status: 'SKIPPED',
      protectedBounds,
      addedFrameStones: [],
      message: '外部剩余空间不足，跳过 Tsumego Frame。'
    })
  );
  process.exit(0);
}

const half = Math.floor(outsideEmpty.length / 2);
const addedFrameStones = [];
let frameBlackCount = 0;
let frameWhiteCount = 0;

for (let i = 0; i < outsideEmpty.length; i++) {
  const { row, col } = outsideEmpty[i];
  if (row % 3 === 1 && col % 3 === 1) continue;
  if (Math.abs(i - half) <= 1) continue;
  const player = i < half ? attacker : defender;
  addedFrameStones.push({ player, coord: pointToGtp(row, col, boardSize) });
  if (player === 'B') frameBlackCount += 1;
  else frameWhiteCount += 1;
}

process.stdout.write(
  JSON.stringify({
    level: 'DETERMINISTIC',
    status: 'READY',
    protectedBounds,
    frameBlackCount,
    frameWhiteCount,
    addedFrameStones,
    message: `已生成 Tsumego Frame（黑 ${frameBlackCount} 子、白 ${frameWhiteCount} 子）。`
  })
);
