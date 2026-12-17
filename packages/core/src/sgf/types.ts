import type { BoardAnnotation, BoardSize, MoveCoord, StoneColor } from '@katago-coach/shared';

export interface SgfMove {
  player: StoneColor;
  coord: MoveCoord;
}

export interface SgfSetup {
  addBlack: string[];
  addWhite: string[];
  erase: string[];
  nextPlayer?: StoneColor;
}

export interface SgfNode {
  id: string;
  properties: Record<string, string[]>;
  children: SgfNode[];
  move?: SgfMove;
  setup?: SgfSetup;
  comment?: string;
  annotations?: BoardAnnotation[];
}

export interface SgfGameInfo {
  ff: number;
  gm: number;
  boardSize: BoardSize;
  komi: number;
  handicap?: number;
  gameName?: string;
  playerBlack?: string;
  playerWhite?: string;
  blackRank?: string;
  whiteRank?: string;
  result?: string;
  date?: string;
}

export interface SgfDocument {
  info: SgfGameInfo;
  root: SgfNode;
}

export class SgfParseError extends Error {
  readonly line: number;
  readonly column: number;

  constructor(message: string, line = 1, column = 1) {
    super(`SGF 解析错误（第 ${line} 行第 ${column} 列）：${message}`);
    this.name = 'SgfParseError';
    this.line = line;
    this.column = column;
  }
}

export const MAX_SGF_BYTES = 512 * 1024; // 512 KB
