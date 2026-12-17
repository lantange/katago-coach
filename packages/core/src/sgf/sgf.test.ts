import { describe, expect, it } from 'vitest';
import {
  gtpToSgf,
  parseSgf,
  serializeGameToSgf,
  serializeSgfDocument,
  sgfToGtp,
  SgfParseError
} from './index.js';

describe('SGF FF[4] coordinate conversion', () => {
  it('round-trips GTP <-> SGF across 9x9, 13x13, and 19x19 including I/i handling', () => {
    // 19x19: A19 = aa, T1 = ss, I(GTP skipped) -> J19 = ia
    expect(sgfToGtp('aa', 19)).toBe('A19');
    expect(gtpToSgf('A19', 19)).toBe('aa');

    expect(sgfToGtp('ss', 19)).toBe('T1');
    expect(gtpToSgf('T1', 19)).toBe('ss');

    // SGF column 'i' (index 8) maps to GTP 'J' (since GTP skips 'I')
    expect(sgfToGtp('ia', 19)).toBe('J19');
    expect(gtpToSgf('J19', 19)).toBe('ia');

    // 19x19 pass: '' and 'tt'
    expect(sgfToGtp('', 19)).toBe('pass');
    expect(sgfToGtp('tt', 19)).toBe('pass');
    expect(gtpToSgf('pass', 19)).toBe('');

    // 9x9: A9 = aa, J1 = ii
    expect(sgfToGtp('aa', 9)).toBe('A9');
    expect(sgfToGtp('ii', 9)).toBe('J1');
    expect(gtpToSgf('J1', 9)).toBe('ii');
    expect(sgfToGtp('jj', 9)).toBeNull(); // out of bounds for 9x9

    // 13x13: N1 = mm
    expect(sgfToGtp('mm', 13)).toBe('N1');
    expect(gtpToSgf('N1', 13)).toBe('mm');
  });
});

describe('SGF FF[4] parser & serializer', () => {
  it('parses a single-line game SGF with metadata, pass, and escaped comments', () => {
    const sgf = `(;FF[4]GM[1]SZ[19]KM[7.5]GN[测试对局]PB[黑方]PW[白方]BR[5d]WR[6d]RE[B+R]DT[2026-12-17]
      ;B[pd]C[星位开局 \\[常见\\] \\\\ 注释]
      ;W[dd]
      ;B[]C[黑方停一手]
      ;W[tt]C[白方也停一手])`;

    const doc = parseSgf(sgf);
    expect(doc.info).toMatchObject({
      ff: 4,
      gm: 1,
      boardSize: 19,
      komi: 7.5,
      gameName: '测试对局',
      playerBlack: '黑方',
      playerWhite: '白方',
      blackRank: '5d',
      whiteRank: '6d',
      result: 'B+R',
      date: '2026-12-17'
    });

    const m1 = doc.root.children[0];
    expect(m1.move).toEqual({ player: 'B', coord: 'Q16' });
    expect(m1.comment).toBe('星位开局 [常见] \\ 注释');

    const m2 = m1.children[0];
    expect(m2.move).toEqual({ player: 'W', coord: 'D16' });

    const m3 = m2.children[0];
    expect(m3.move).toEqual({ player: 'B', coord: 'pass' });

    const m4 = m3.children[0];
    expect(m4.move).toEqual({ player: 'W', coord: 'pass' });

    // Round-trip serialize -> parse
    const serialized = serializeSgfDocument(doc);
    const reparsed = parseSgf(serialized);
    expect(reparsed.info.boardSize).toBe(19);
    expect(reparsed.root.children[0].move).toEqual({ player: 'B', coord: 'Q16' });
    expect(reparsed.root.children[0].comment).toBe('星位开局 [常见] \\ 注释');
    expect(reparsed.root.children[0].children[0].children[0].move).toEqual({
      player: 'B',
      coord: 'pass'
    });
  });

  it('parses multi-branch variations accurately', () => {
    const sgf = `(;FF[4]GM[1]SZ[19]KM[6.5]
      ;B[pd]
      (;W[qc]C[点三三];B[qd];W[pc])
      (;W[qf]C[小飞挂];B[nd]))`;

    const doc = parseSgf(sgf);
    const node1 = doc.root.children[0];
    expect(node1.move).toEqual({ player: 'B', coord: 'Q16' });
    expect(node1.children).toHaveLength(2);
    expect(node1.children[0].move).toEqual({ player: 'W', coord: 'R17' });
    expect(node1.children[0].comment).toBe('点三三');
    expect(node1.children[0].children[0].move).toEqual({ player: 'B', coord: 'R16' });
    expect(node1.children[1].move).toEqual({ player: 'W', coord: 'R14' });
    expect(node1.children[1].comment).toBe('小飞挂');

    // Round-trip preserves both branches
    const reparsed = parseSgf(serializeSgfDocument(doc));
    expect(reparsed.root.children[0].children).toHaveLength(2);
    expect(reparsed.root.children[0].children[1].children[0].move).toEqual({
      player: 'B',
      coord: 'O16'
    });
  });

  it('parses AB/AW/PL, compressed rectangles, and CR/TR/SQ/MA/LB annotations', () => {
    const sgf = `(;FF[4]GM[1]SZ[9]KM[0]PL[W]
      AB[aa:ac][ba]AW[ca][cb]
      CR[aa]TR[ba]SQ[ca]MA[cb]LB[da:1][ea:A]
      C[死活题摆盘]
      ;W[db]C[白先正解])`;

    const doc = parseSgf(sgf);
    expect(doc.info.boardSize).toBe(9);
    expect(doc.info.komi).toBe(0);
    expect(doc.root.setup).toEqual({
      addBlack: ['A9', 'A8', 'A7', 'B9'],
      addWhite: ['C9', 'C8'],
      erase: [],
      nextPlayer: 'W'
    });
    expect(doc.root.annotations).toEqual([
      { coord: 'A9', kind: 'circle', color: 'green' },
      { coord: 'B9', kind: 'triangle', color: 'blue' },
      { coord: 'C9', kind: 'square', color: 'amber' },
      { coord: 'C8', kind: 'label', color: 'red', text: '×' },
      { coord: 'D9', kind: 'label', color: 'blue', text: '1' },
      { coord: 'E9', kind: 'label', color: 'blue', text: 'A' }
    ]);
    expect(doc.root.children[0].move).toEqual({ player: 'W', coord: 'D8' });
  });

  it('serializes a match/study GameTree via serializeGameToSgf and round-trips cleanly', () => {
    const sgf = serializeGameToSgf({
      boardSize: 13,
      komi: 7.5,
      initialStones: [
        { player: 'B', coord: 'D4' },
        { player: 'W', coord: 'K10' }
      ],
      initialPlayer: 'B',
      moves: [
        { player: 'B', coord: 'K4' },
        { player: 'W', coord: 'pass' },
        { player: 'B', coord: 'D10' }
      ],
      playerBlack: '学员',
      playerWhite: 'KataGo (5d)',
      result: 'B+3.5'
    });

    const doc = parseSgf(sgf);
    expect(doc.info.boardSize).toBe(13);
    expect(doc.info.komi).toBe(7.5);
    expect(doc.info.result).toBe('B+3.5');
    expect(doc.root.setup?.addBlack).toEqual(['D4']);
    expect(doc.root.setup?.addWhite).toEqual(['K10']);
    expect(doc.root.children[0].move).toEqual({ player: 'B', coord: 'K4' });
    expect(doc.root.children[0].children[0].move).toEqual({ player: 'W', coord: 'pass' });
    expect(doc.root.children[0].children[0].children[0].move).toEqual({
      player: 'B',
      coord: 'D10'
    });
  });

  it('reports clear Chinese SgfParseError with line/column on malformed or oversized input', () => {
    expect(() => parseSgf('')).toThrow(SgfParseError);
    expect(() => parseSgf('(;FF[4]GM[2]SZ[19])')).toThrow(/GM\[1\]/);
    expect(() => parseSgf('(;FF[4]GM[1]SZ[15])')).toThrow(/9、13、19/);
    expect(() => parseSgf('(;FF[4]\n;B[pd')).toThrow(/第 \d+ 行第 \d+ 列/);
    expect(() => parseSgf('(;FF[4]GM[1]SZ[19];B[zz])')).toThrow(/非法黑棋坐标/);

    const oversized = `(;FF[4]GM[1]SZ[19]C[${'a'.repeat(513 * 1024)}])`;
    expect(() => parseSgf(oversized)).toThrow(/512 KB/);
  });
});
