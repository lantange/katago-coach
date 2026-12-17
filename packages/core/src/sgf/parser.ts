import type { BoardAnnotation, BoardSize, StoneColor } from '@katago-coach/shared';
import { gtpToPoint, pointToGtp } from '../game/coords.js';
import { expandSgfPointList, sgfToGtp, sgfToPoint } from './coords.js';
import { MAX_SGF_BYTES, SgfParseError, type SgfDocument, type SgfGameInfo, type SgfNode } from './types.js';

interface RawNode {
  properties: Record<string, string[]>;
  children: RawNode[];
}

class SgfScanner {
  private pos = 0;
  private line = 1;
  private col = 1;

  constructor(private readonly input: string) {}

  get length(): number {
    return this.input.length;
  }

  get eof(): boolean {
    return this.pos >= this.input.length;
  }

  get location(): { line: number; column: number } {
    return { line: this.line, column: this.col };
  }

  peek(): string {
    return this.input[this.pos] ?? '';
  }

  advance(): string {
    const ch = this.input[this.pos] ?? '';
    this.pos += 1;
    if (ch === '\n') {
      this.line += 1;
      this.col = 1;
    } else {
      this.col += 1;
    }
    return ch;
  }

  skipWhitespace(): void {
    while (!this.eof) {
      const ch = this.peek();
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        this.advance();
      } else {
        break;
      }
    }
  }

  error(message: string): SgfParseError {
    return new SgfParseError(message, this.line, this.col);
  }
}

function readPropValue(scanner: SgfScanner): string {
  const startLoc = scanner.location;
  // Consume '['
  scanner.advance();
  let result = '';
  while (!scanner.eof) {
    const ch = scanner.advance();
    if (ch === ']') {
      return result;
    }
    if (ch === '\\') {
      if (scanner.eof) {
        throw new SgfParseError('属性值转义未闭合', startLoc.line, startLoc.column);
      }
      const next = scanner.advance();
      if (next === '\r') {
        if (scanner.peek() === '\n') {
          scanner.advance();
        }
        // Soft line break is removed in SGF FF[4]
        continue;
      }
      if (next === '\n') {
        // Soft line break is removed in SGF FF[4]
        continue;
      }
      result += next;
    } else if (ch === '\r') {
      if (scanner.peek() === '\n') {
        scanner.advance();
      }
      result += '\n';
    } else {
      result += ch;
    }
  }
  throw new SgfParseError('属性值缺少闭合 "]"', startLoc.line, startLoc.column);
}

function readPropIdent(scanner: SgfScanner): string {
  let ident = '';
  while (!scanner.eof) {
    const ch = scanner.peek();
    if (ch >= 'A' && ch <= 'Z') {
      ident += ch;
      scanner.advance();
    } else if (ch >= 'a' && ch <= 'z') {
      // SGF FF[3] compatibility: lowercase letters in long names are ignored
      scanner.advance();
    } else {
      break;
    }
  }
  return ident;
}

function parseRawNode(scanner: SgfScanner): RawNode {
  // Consume ';'
  scanner.advance();
  const properties: Record<string, string[]> = {};

  while (true) {
    scanner.skipWhitespace();
    if (scanner.eof) break;
    const ch = scanner.peek();
    if (ch === ';' || ch === '(' || ch === ')') {
      break;
    }
    if (!((ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z'))) {
      throw scanner.error(`意外的字符 "${ch}"，期望属性名或节点分隔符`);
    }
    const ident = readPropIdent(scanner);
    if (!ident) {
      throw scanner.error('属性标识符为空（必须包含至少一个大写字母）');
    }

    scanner.skipWhitespace();
    if (scanner.peek() !== '[') {
      throw scanner.error(`属性 "${ident}" 后缺少 "["`);
    }

    const values: string[] = [];
    while (true) {
      scanner.skipWhitespace();
      if (scanner.peek() !== '[') break;
      values.push(readPropValue(scanner));
    }

    if (properties[ident]) {
      properties[ident].push(...values);
    } else {
      properties[ident] = values;
    }
  }

  return { properties, children: [] };
}

function parseGameTree(scanner: SgfScanner): RawNode {
  const openLoc = scanner.location;
  if (scanner.peek() !== '(') {
    throw scanner.error('期望 "(" 开始棋谱树');
  }
  scanner.advance();
  scanner.skipWhitespace();

  if (scanner.peek() !== ';') {
    throw scanner.error('棋谱树 "(" 后期望 ";" 节点');
  }

  const root = parseRawNode(scanner);
  let tail = root;

  while (true) {
    scanner.skipWhitespace();
    if (scanner.eof) {
      throw new SgfParseError('棋谱树缺少闭合 ")"', openLoc.line, openLoc.column);
    }
    const ch = scanner.peek();
    if (ch === ';') {
      const next = parseRawNode(scanner);
      tail.children.push(next);
      tail = next;
    } else if (ch === '(') {
      const branch = parseGameTree(scanner);
      tail.children.push(branch);
    } else if (ch === ')') {
      scanner.advance();
      return root;
    } else {
      throw scanner.error(`棋谱树内出现意外字符 "${ch}"`);
    }
  }
}

function parseGameInfo(rootProps: Record<string, string[]>): SgfGameInfo {
  const gmRaw = rootProps.GM?.[0]?.trim();
  if (gmRaw !== undefined && gmRaw !== '' && gmRaw !== '1') {
    throw new SgfParseError(`仅支持围棋棋谱 (GM[1])，当前为 GM[${gmRaw}]`, 1, 1);
  }
  const gm = gmRaw ? Number.parseInt(gmRaw, 10) : 1;

  const szRaw = rootProps.SZ?.[0]?.trim();
  let boardSize: BoardSize = 19;
  if (szRaw !== undefined && szRaw !== '') {
    const parsedSize = Number.parseInt(szRaw, 10);
    if (parsedSize !== 9 && parsedSize !== 13 && parsedSize !== 19) {
      throw new SgfParseError(`仅支持 9、13、19 路棋盘，当前为 SZ[${szRaw}]`, 1, 1);
    }
    boardSize = parsedSize;
  }

  const ffRaw = rootProps.FF?.[0]?.trim();
  const ff = ffRaw && Number.isFinite(Number(ffRaw)) ? Number.parseInt(ffRaw, 10) : 4;

  const kmRaw = rootProps.KM?.[0]?.trim();
  const parsedKomi = kmRaw !== undefined && kmRaw !== '' ? Number.parseFloat(kmRaw) : 7.5;
  const komi = Number.isFinite(parsedKomi) ? parsedKomi : 7.5;

  const haRaw = rootProps.HA?.[0]?.trim();
  const handicap = haRaw && Number.isFinite(Number(haRaw)) ? Number.parseInt(haRaw, 10) : undefined;

  return {
    ff,
    gm,
    boardSize,
    komi,
    handicap,
    gameName: rootProps.GN?.[0]?.trim() || undefined,
    playerBlack: rootProps.PB?.[0]?.trim() || undefined,
    playerWhite: rootProps.PW?.[0]?.trim() || undefined,
    blackRank: rootProps.BR?.[0]?.trim() || undefined,
    whiteRank: rootProps.WR?.[0]?.trim() || undefined,
    result: rootProps.RE?.[0]?.trim() || undefined,
    date: rootProps.DT?.[0]?.trim() || undefined
  };
}

function hydrateNode(raw: RawNode, boardSize: BoardSize, pathId: string): SgfNode {
  const props = raw.properties;
  const node: SgfNode = {
    id: pathId,
    properties: props,
    children: []
  };

  // Moves: B[...] or W[...]
  const bMove = props.B?.[0];
  const wMove = props.W?.[0];
  if (bMove !== undefined) {
    const coord = sgfToGtp(bMove, boardSize);
    if (!coord) {
      throw new SgfParseError(`非法黑棋坐标 B[${bMove}]（棋盘 ${boardSize}×${boardSize}）`, 1, 1);
    }
    node.move = { player: 'B', coord };
  } else if (wMove !== undefined) {
    const coord = sgfToGtp(wMove, boardSize);
    if (!coord) {
      throw new SgfParseError(`非法白棋坐标 W[${wMove}]（棋盘 ${boardSize}×${boardSize}）`, 1, 1);
    }
    node.move = { player: 'W', coord };
  }

  // Setup: AB, AW, AE, PL
  const addBlack = (props.AB ?? []).flatMap((v) => expandSgfPointList(v, boardSize));
  const addWhite = (props.AW ?? []).flatMap((v) => expandSgfPointList(v, boardSize));
  const erase = (props.AE ?? []).flatMap((v) => expandSgfPointList(v, boardSize));
  const plRaw = props.PL?.[0]?.trim().toUpperCase();
  const nextPlayer: StoneColor | undefined = plRaw === 'B' || plRaw === 'W' ? plRaw : undefined;

  if (addBlack.length > 0 || addWhite.length > 0 || erase.length > 0 || nextPlayer) {
    node.setup = {
      addBlack,
      addWhite,
      erase,
      nextPlayer
    };
  }

  // Comment
  if (props.C && props.C.length > 0) {
    node.comment = props.C.join('\n');
  }

  // Annotations: CR, TR, SQ, MA, LB
  const annotations: BoardAnnotation[] = [];
  const pushMarks = (
    propValues: string[] | undefined,
    kind: 'circle' | 'triangle' | 'square',
    color: BoardAnnotation['color']
  ) => {
    if (!propValues) return;
    for (const v of propValues) {
      for (const coord of expandSgfPointList(v, boardSize)) {
        annotations.push({ coord, kind, color });
      }
    }
  };

  pushMarks(props.CR, 'circle', 'green');
  pushMarks(props.TR, 'triangle', 'blue');
  pushMarks(props.SQ, 'square', 'amber');
  if (props.MA) {
    for (const v of props.MA) {
      for (const coord of expandSgfPointList(v, boardSize)) {
        annotations.push({ coord, kind: 'label', color: 'red', text: '×' });
      }
    }
  }

  if (props.LB) {
    for (const v of props.LB) {
      const colonIdx = v.indexOf(':');
      if (colonIdx === -1) continue;
      const sgfCoord = v.slice(0, colonIdx).trim();
      const text = v.slice(colonIdx + 1);
      const pt = sgfToPoint(sgfCoord, boardSize);
      if (pt && gtpToPoint(pointToGtp(pt, boardSize), boardSize)) {
        annotations.push({
          coord: pointToGtp(pt, boardSize),
          kind: 'label',
          color: 'blue',
          text
        });
      }
    }
  }

  if (annotations.length > 0) {
    node.annotations = annotations;
  }

  node.children = raw.children.map((child, idx) =>
    hydrateNode(child, boardSize, `${pathId}.${idx}`)
  );

  return node;
}

/**
 * Parse an SGF string containing one or more game trees.
 */
export function parseSgfCollection(sgfText: string): SgfDocument[] {
  const byteLength = new TextEncoder().encode(sgfText).length;
  if (byteLength === 0) {
    throw new SgfParseError('SGF 内容为空', 1, 1);
  }
  if (byteLength > MAX_SGF_BYTES) {
    throw new SgfParseError(
      `SGF 文件过大（${Math.ceil(byteLength / 1024)} KB），最大限制为 512 KB`,
      1,
      1
    );
  }

  const scanner = new SgfScanner(sgfText);
  const docs: SgfDocument[] = [];

  while (true) {
    scanner.skipWhitespace();
    if (scanner.eof) break;
    if (scanner.peek() !== '(') {
      throw scanner.error(`期望 "(" 开始棋谱，实际遇到 "${scanner.peek()}"`);
    }
    const rawRoot = parseGameTree(scanner);
    const info = parseGameInfo(rawRoot.properties);
    const root = hydrateNode(rawRoot, info.boardSize, '0');
    docs.push({ info, root });
  }

  if (docs.length === 0) {
    throw new SgfParseError('未找到有效的 SGF 棋谱树', 1, 1);
  }

  return docs;
}

/**
 * Parse a single SGF document (first game tree in the input).
 */
export function parseSgf(sgfText: string): SgfDocument {
  const docs = parseSgfCollection(sgfText);
  return docs[0];
}
