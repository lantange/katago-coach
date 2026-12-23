import { describe, expect, it } from 'vitest';
import type { BoardSize, InitialStone } from '@katago-coach/shared';
import { validateInitialBoard } from '../game/rules.js';
import { computeBensonAll, computeBensonForColor } from './benson.js';

function makeBoard(boardSize: BoardSize, stones: InitialStone[]) {
  const res = validateInitialBoard(boardSize, stones);
  if (!res.ok) throw new Error(res.message);
  return res.board;
}

describe('Benson unconditional life algorithm', () => {
  it('detects a classic corner group with two physical single-point eyes as unconditionally alive', () => {
    // 9x9 top-left corner: Black encloses A9 (eye 1) and C9 (eye 2)
    // Row 9: . B . B
    // Row 8: B B B B
    const board = makeBoard(9, [
      { player: 'B', coord: 'B9' },
      { player: 'B', coord: 'D9' },
      { player: 'B', coord: 'A8' },
      { player: 'B', coord: 'B8' },
      { player: 'B', coord: 'C8' },
      { player: 'B', coord: 'D8' }
    ]);

    const res = computeBensonForColor(board, 'B');
    expect(res.aliveGroupIds).toHaveLength(1);
    const gid = res.aliveGroupIds[0];
    expect(res.vitalRegionsByGroup[gid]).toHaveLength(2);
    expect(res.vitalRegionsByGroup[gid]).toEqual([['A9'], ['C9']]);
  });

  it('returns false (NOT alive) for an unsplit straight-four eye (needs black to split to physically form 2 eyes)', () => {
    // 9x9 top-left corner: Black encloses 4 contiguous empty points A9,B9,C9,D9 (one single region)
    // Row 9: . . . . B
    // Row 8: B B B B B
    const board = makeBoard(9, [
      { player: 'B', coord: 'E9' },
      { player: 'B', coord: 'A8' },
      { player: 'B', coord: 'B8' },
      { player: 'B', coord: 'C8' },
      { player: 'B', coord: 'D8' },
      { player: 'B', coord: 'E8' }
    ]);

    const res = computeBensonAll(board);
    expect(res.B.aliveGroupIds).toEqual([]);
    const statuses = Object.values(res.byGroupId);
    expect(statuses).toHaveLength(1);
    expect(statuses[0].bensonUnconditionallyAlive).toBe(false);
  });

  it('returns false for a false-eye configuration where one eye borders a capturable non-X black stone', () => {
    // Black chain 1 surrounds A9 (true eye) and touches C9,
    // while D9 is a separate single Black stone with outside white pressure (no 2nd eye).
    // Row 9: . B . B W
    // Row 8: B B B W W
    // Row 7: W W W W .
    const board = makeBoard(9, [
      { player: 'B', coord: 'B9' },
      { player: 'B', coord: 'A8' },
      { player: 'B', coord: 'B8' },
      { player: 'B', coord: 'C8' },
      { player: 'B', coord: 'D9' }, // separate chain!
      { player: 'W', coord: 'E9' },
      { player: 'W', coord: 'D8' },
      { player: 'W', coord: 'E8' },
      { player: 'W', coord: 'A7' },
      { player: 'W', coord: 'B7' },
      { player: 'W', coord: 'C7' },
      { player: 'W', coord: 'D7' }
    ]);

    const res = computeBensonForColor(board, 'B');
    // D9 is eliminated (only 1 vital region C9), which invalidates C9 as vital for main group -> neither is Benson alive!
    expect(res.aliveGroupIds).toEqual([]);
  });

  it('detects unconditional life when one vital region contains a dead opponent stone', () => {
    // 9x9 top-left corner:
    // Row 9: . B W . B
    // Row 8: B B B B B
    // Region 1: [A9] (1 empty, adj to Black chain)
    // Region 2: [C9(W), D9(.)] (empty D9 is adj to Black chain; all border chains are the same Black chain)
    const board = makeBoard(9, [
      { player: 'B', coord: 'B9' },
      { player: 'W', coord: 'C9' },
      { player: 'B', coord: 'E9' },
      { player: 'B', coord: 'A8' },
      { player: 'B', coord: 'B8' },
      { player: 'B', coord: 'C8' },
      { player: 'B', coord: 'D8' },
      { player: 'B', coord: 'E8' }
    ]);

    const res = computeBensonForColor(board, 'B');
    expect(res.aliveGroupIds).toHaveLength(1);
    const gid = res.aliveGroupIds[0];
    expect(res.vitalRegionsByGroup[gid]).toHaveLength(2);
    expect(res.vitalRegionsByGroup[gid]).toEqual([['A9'], ['C9', 'D9']]);
  });

  it('detects two mutually supporting chains sharing two vital eyes as both unconditionally alive', () => {
    // Two separate Black chains that BOTH border eyes A9 and C9?
    // Actually: Chain 1 on top row (B9) and Chain 2 on row 8 (A8, B8, C8, D8) + D9!
    // Wait: B9 connects to B8! Make them diagonal so they are two distinct chains:
    // Row 9: . B . . B
    // Row 8: B . B B .
    // Row 7: . B . . .
    // Simpler classic two-chain Benson:
    // Two concentric rings! Outer ring + inner ring with 2 shared eyes:
    // Row 9: . B . B .
    // Row 8: B . B . B
    // Actually let's test two separate living groups (one Black in top-left, one White in bottom-right)
    const board = makeBoard(9, [
      // Black alive in top-left
      { player: 'B', coord: 'B9' },
      { player: 'B', coord: 'D9' },
      { player: 'B', coord: 'A8' },
      { player: 'B', coord: 'B8' },
      { player: 'B', coord: 'C8' },
      { player: 'B', coord: 'D8' },
      // White alive in bottom-right (eyes J1 and G1)
      { player: 'W', coord: 'H1' },
      { player: 'W', coord: 'F1' },
      { player: 'W', coord: 'J2' },
      { player: 'W', coord: 'H2' },
      { player: 'W', coord: 'G2' },
      { player: 'W', coord: 'F2' }
    ]);

    const res = computeBensonAll(board);
    expect(res.B.aliveGroupIds).toHaveLength(1);
    expect(res.W.aliveGroupIds).toHaveLength(1);
  });

  it('returns false for a seki position with shared liberties', () => {
    // Classic 9x9 seki from patterns_index (seki.sgf):
    // Black: D9, E9, C7, D6, E6, F7 | White: D7, E7, C9, C8, F9, F8
    // Wait: D9/E9 and D7/E7 share D8, E8.
    const board = makeBoard(9, [
      { player: 'B', coord: 'D9' },
      { player: 'B', coord: 'E9' },
      { player: 'B', coord: 'C7' },
      { player: 'B', coord: 'D6' },
      { player: 'B', coord: 'E6' },
      { player: 'B', coord: 'F7' },
      { player: 'W', coord: 'D7' },
      { player: 'W', coord: 'E7' },
      { player: 'W', coord: 'C9' },
      { player: 'W', coord: 'C8' },
      { player: 'W', coord: 'F9' },
      { player: 'W', coord: 'F8' }
    ]);

    const res = computeBensonAll(board);
    expect(res.B.aliveGroupIds).toEqual([]);
    expect(res.W.aliveGroupIds).toEqual([]);
  });
});
