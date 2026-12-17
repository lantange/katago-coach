import type {
  BoardAnnotation,
  BoardSize,
  InitialStone,
  MoveRecord,
  StoneColor
} from '@katago-coach/shared';
import { gtpToSgf } from './coords.js';
import type { SgfDocument, SgfGameInfo, SgfNode } from './types.js';

export function escapeSgfValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/]/g, '\\]');
}

function formatProp(ident: string, values: string[]): string {
  if (values.length === 0) return '';
  return `${ident}${values.map((v) => `[${escapeSgfValue(v)}]`).join('')}`;
}

function serializeAnnotations(
  annotations: BoardAnnotation[] | undefined,
  boardSize: BoardSize
): string {
  if (!annotations || annotations.length === 0) return '';
  const cr: string[] = [];
  const tr: string[] = [];
  const sq: string[] = [];
  const ma: string[] = [];
  const lb: string[] = [];

  for (const ann of annotations) {
    let sgfCoord: string;
    try {
      sgfCoord = gtpToSgf(ann.coord, boardSize);
    } catch {
      continue;
    }
    if (!sgfCoord) continue;
    if (ann.kind === 'circle') cr.push(sgfCoord);
    else if (ann.kind === 'triangle') tr.push(sgfCoord);
    else if (ann.kind === 'square') sq.push(sgfCoord);
    else if (ann.kind === 'label' && ann.text === '×' && ann.color === 'red') ma.push(sgfCoord);
    else if (ann.kind === 'label' && ann.text) lb.push(`${sgfCoord}:${ann.text}`);
  }

  return [
    formatProp('CR', cr),
    formatProp('TR', tr),
    formatProp('SQ', sq),
    formatProp('MA', ma),
    formatProp('LB', lb)
  ].join('');
}

function serializeNode(node: SgfNode, info: SgfGameInfo, isRoot: boolean): string {
  const parts: string[] = [';'];

  if (isRoot) {
    parts.push(formatProp('FF', [String(info.ff || 4)]));
    parts.push(formatProp('GM', [String(info.gm || 1)]));
    parts.push(formatProp('CA', ['UTF-8']));
    parts.push(formatProp('SZ', [String(info.boardSize)]));
    parts.push(formatProp('KM', [String(info.komi)]));
    if (info.handicap !== undefined) parts.push(formatProp('HA', [String(info.handicap)]));
    if (info.gameName) parts.push(formatProp('GN', [info.gameName]));
    if (info.playerBlack) parts.push(formatProp('PB', [info.playerBlack]));
    if (info.playerWhite) parts.push(formatProp('PW', [info.playerWhite]));
    if (info.blackRank) parts.push(formatProp('BR', [info.blackRank]));
    if (info.whiteRank) parts.push(formatProp('WR', [info.whiteRank]));
    if (info.result) parts.push(formatProp('RE', [info.result]));
    if (info.date) parts.push(formatProp('DT', [info.date]));
  }

  if (node.setup) {
    const ab = node.setup.addBlack.map((c) => gtpToSgf(c, info.boardSize)).filter(Boolean);
    const aw = node.setup.addWhite.map((c) => gtpToSgf(c, info.boardSize)).filter(Boolean);
    const ae = node.setup.erase.map((c) => gtpToSgf(c, info.boardSize)).filter(Boolean);
    parts.push(formatProp('AB', ab));
    parts.push(formatProp('AW', aw));
    parts.push(formatProp('AE', ae));
    if (node.setup.nextPlayer) {
      parts.push(formatProp('PL', [node.setup.nextPlayer]));
    }
  }

  if (node.move) {
    const sgfCoord = gtpToSgf(node.move.coord, info.boardSize);
    parts.push(formatProp(node.move.player, [sgfCoord]));
  }

  if (node.comment) {
    parts.push(formatProp('C', [node.comment]));
  }

  parts.push(serializeAnnotations(node.annotations, info.boardSize));

  return parts.join('');
}

function serializeSubtree(node: SgfNode, info: SgfGameInfo, isRoot: boolean): string {
  let out = serializeNode(node, info, isRoot);
  if (node.children.length === 1) {
    out += `\n${serializeSubtree(node.children[0], info, false)}`;
  } else if (node.children.length > 1) {
    for (const child of node.children) {
      out += `\n(${serializeSubtree(child, info, false)})`;
    }
  }
  return out;
}

export function serializeSgfDocument(doc: SgfDocument): string {
  return `(${serializeSubtree(doc.root, doc.info, true)})\n`;
}

export interface SerializeGameInput {
  boardSize: BoardSize;
  komi: number;
  initialStones?: InitialStone[];
  initialPlayer?: StoneColor;
  moves: Array<Pick<MoveRecord, 'player' | 'coord'>>;
  gameName?: string;
  playerBlack?: string;
  playerWhite?: string;
  blackRank?: string;
  whiteRank?: string;
  result?: string;
  date?: string;
  rootAnnotations?: BoardAnnotation[];
  rootComment?: string;
}

export function serializeGameToSgf(input: SerializeGameInput): string {
  const addBlack = (input.initialStones ?? [])
    .filter((s) => s.player === 'B')
    .map((s) => s.coord);
  const addWhite = (input.initialStones ?? [])
    .filter((s) => s.player === 'W')
    .map((s) => s.coord);

  const root: SgfNode = {
    id: '0',
    properties: {},
    children: [],
    setup:
      addBlack.length > 0 || addWhite.length > 0 || input.initialPlayer === 'W'
        ? {
            addBlack,
            addWhite,
            erase: [],
            nextPlayer: input.initialPlayer ?? 'B'
          }
        : undefined,
    comment: input.rootComment,
    annotations: input.rootAnnotations
  };

  let curr = root;
  input.moves.forEach((m, idx) => {
    const child: SgfNode = {
      id: `0.${idx + 1}`,
      properties: {},
      children: [],
      move: { player: m.player, coord: m.coord }
    };
    curr.children.push(child);
    curr = child;
  });

  const doc: SgfDocument = {
    info: {
      ff: 4,
      gm: 1,
      boardSize: input.boardSize,
      komi: input.komi,
      gameName: input.gameName,
      playerBlack: input.playerBlack,
      playerWhite: input.playerWhite,
      blackRank: input.blackRank,
      whiteRank: input.whiteRank,
      result: input.result,
      date: input.date
    },
    root
  };

  return serializeSgfDocument(doc);
}
