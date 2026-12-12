import { describe, expect, it } from 'vitest';
import {
  flatIndexToPoint,
  gtpToPoint,
  pointToFlatIndex,
  pointToGtp
} from './coords.js';
import { GameTree } from './gameTree.js';
import { createEmptyBoard, getGroupAndLiberties, tryApplyMove } from './rules.js';

describe('GTP coordinates & KataGo 1D index mapping', () => {
  it('skips letter I and maps top-to-bottom correctly', () => {
    expect(gtpToPoint('A9', 9)).toEqual({ row: 0, col: 0 });
    expect(gtpToPoint('J1', 9)).toEqual({ row: 8, col: 8 });
    expect(gtpToPoint('I5', 9)).toBeNull();
    expect(pointToGtp({ row: 0, col: 8 }, 9)).toBe('J9');

    // 19x19 top-left A19 -> index 0, bottom-right T1 -> index 360
    const a19 = gtpToPoint('A19', 19)!;
    const t1 = gtpToPoint('T1', 19)!;
    expect(pointToFlatIndex(a19, 19)).toBe(0);
    expect(pointToFlatIndex(t1, 19)).toBe(360);
    expect(flatIndexToPoint(360, 19)).toEqual(t1);
  });
});

describe('Go rules: placement, capture, suicide, simple ko', () => {
  it('rejects occupied and invalid coordinates', () => {
    const tree = new GameTree(9);
    expect(tree.playMove('Z99').ok).toBe(false);
    expect(tree.playMove('D4').ok).toBe(true);
    const dup = tree.playMove('D4');
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.reason).toBe('OCCUPIED');
  });

  it('automatically captures a corner stone and updates capture counts', () => {
    const tree = new GameTree(9);
    // B A9, W B9, B E5, W A8 -> captures B A9
    expect(tree.playMove('A9').ok).toBe(true);
    expect(tree.playMove('B9').ok).toBe(true);
    expect(tree.playMove('E5').ok).toBe(true);
    const res = tree.playMove('A8');
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.node.move?.captured).toEqual(['A9']);
      expect(res.node.captures).toEqual({ B: 0, W: 1 });
      expect(res.node.board[0][0]).toBeNull();
    }
  });

  it('captures a multi-stone connected group cleanly', () => {
    const board = createEmptyBoard(9);
    // Place two white stones at D5, E5 surrounded by black except D4
    const set = (coord: string, color: 'B' | 'W') => {
      const p = gtpToPoint(coord, 9)!;
      board[p.row][p.col] = color;
    };
    set('D5', 'W');
    set('E5', 'W');
    set('C5', 'B');
    set('F5', 'B');
    set('D6', 'B');
    set('E6', 'B');
    set('E4', 'B');

    const groupBefore = getGroupAndLiberties(board, gtpToPoint('D5', 9)!);
    expect(groupBefore?.stones).toHaveLength(2);
    expect(groupBefore?.liberties).toHaveLength(1);

    const res = tryApplyMove(board, 'B', 'D4', null);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.captured).toEqual(['D5', 'E5']);
      const p1 = gtpToPoint('D5', 9)!;
      const p2 = gtpToPoint('E5', 9)!;
      expect(res.board[p1.row][p1.col]).toBeNull();
      expect(res.board[p2.row][p2.col]).toBeNull();
    }
  });

  it('rejects suicide when move has 0 liberties and captures nothing', () => {
    const board = createEmptyBoard(9);
    const set = (coord: string, color: 'B' | 'W') => {
      const p = gtpToPoint(coord, 9)!;
      board[p.row][p.col] = color;
    };
    // Surround A9 with white stones
    set('B9', 'W');
    set('A8', 'W');

    const res = tryApplyMove(board, 'B', 'A9', null);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('SUICIDE');
  });

  it('allows playing into a 0-liberty intersection if it captures an opponent stone first', () => {
    const board = createEmptyBoard(9);
    const set = (coord: string, color: 'B' | 'W') => {
      const p = gtpToPoint(coord, 9)!;
      board[p.row][p.col] = color;
    };
    // White at B9, A8; Black surrounds B9 & A8 except A9
    set('B9', 'W');
    set('C9', 'B');
    set('B8', 'B');
    set('A8', 'B');
    // Now B9 has only 1 liberty at A9, and A9 is surrounded by W(B9) and B(A8).
    // Even better: surround A9 with W at B9 and A8, and surround those white stones with B so B A9 captures both!
    set('A8', 'W');
    set('A7', 'B');
    set('B8', 'B');
    set('C9', 'B');

    const res = tryApplyMove(board, 'B', 'A9', null);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.captured).toEqual(['A8', 'B9']);
    }
  });

  it('enforces simple ko and lifts ko ban after ko threat or pass', () => {
    const tree = new GameTree(9);
    // Construct classic ko shape around D5 / E5:
    // Black: D6, C5, D4
    // White: E6, F5, E4, D5
    const setup: string[] = [
      'D6', 'E6',
      'C5', 'F5',
      'D4', 'E4',
      'A1', 'D5'
    ];
    for (const coord of setup) {
      expect(tree.playMove(coord).ok).toBe(true);
    }

    // Black captures White at D5 by playing E5 -> creates ko at D5
    const captureRes = tree.playMove('E5');
    expect(captureRes.ok).toBe(true);
    if (captureRes.ok) {
      expect(captureRes.node.move?.captured).toEqual(['D5']);
      expect(captureRes.node.koPoint).toBe('D5');
    }

    // White immediately trying to recapture at D5 -> MUST be rejected as KO
    const immediateRecapture = tree.playMove('D5');
    expect(immediateRecapture.ok).toBe(false);
    if (!immediateRecapture.ok) {
      expect(immediateRecapture.reason).toBe('KO');
    }

    // White plays a ko threat elsewhere, Black answers -> ko ban lifted!
    expect(tree.playMove('J9').ok).toBe(true);
    expect(tree.current.koPoint).toBeNull();
    expect(tree.playMove('J8').ok).toBe(true);

    // Now White can legally recapture at D5!
    const validRecapture = tree.playMove('D5');
    expect(validRecapture.ok).toBe(true);
    if (validRecapture.ok) {
      expect(validRecapture.node.move?.captured).toEqual(['E5']);
      expect(validRecapture.node.koPoint).toBe('E5');
    }

    // Black passes -> lifts ko ban for White (and next turn)
    expect(tree.playMove('pass').ok).toBe(true);
    expect(tree.current.koPoint).toBeNull();
  });
});
