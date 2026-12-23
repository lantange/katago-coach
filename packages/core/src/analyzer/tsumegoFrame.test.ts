import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gtpToPoint } from '../game/coords.js';
import { findZeroLibertyCoords, validateInitialBoard } from '../game/rules.js';
import { SkillManager } from '../skills/skillManager.js';
import { applyTsumegoFrame } from './tsumegoFrame.js';

const REPO_SKILLS_DIR = path.resolve(process.cwd(), 'skills');

describe('Tsumego Frame builder (TypeScript & Skill script)', () => {
  it('fills outside a 9x9 corner problem with balanced, zero-liberty-safe stones and preserves protected margin', () => {
    const setup = validateInitialBoard(9, [
      { player: 'B', coord: 'B9' },
      { player: 'B', coord: 'B8' },
      { player: 'W', coord: 'C9' },
      { player: 'W', coord: 'C8' },
      { player: 'W', coord: 'B7' },
      { player: 'W', coord: 'A7' }
    ]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;

    const framed = applyTsumegoFrame(setup.board, {
      allowedPoints: ['A9', 'A8'],
      targetCoords: ['B9'],
      defenderColor: 'B',
      margin: 2
    });

    expect(framed.applied).toBe(true);
    expect(framed.addedFrameStones.length).toBeGreaterThan(10);
    expect(framed.frameBlackCount).toBeGreaterThan(0);
    expect(framed.frameWhiteCount).toBeGreaterThan(0);
    // Zero-liberty invariant MUST hold
    expect(findZeroLibertyCoords(framed.board)).toEqual([]);

    // Protected problem points & original stones must remain untouched
    for (const c of ['A9', 'A8']) {
      const pt = gtpToPoint(c, 9)!;
      expect(framed.board[pt.row][pt.col]).toBeNull();
    }
    const b9 = gtpToPoint('B9', 9)!;
    expect(framed.board[b9.row][b9.col]).toBe('B');
  });

  it('produces zero-liberty-safe frame on 19x19 corner problem and skips empty board', () => {
    const empty = validateInitialBoard(9, []);
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    const skipped = applyTsumegoFrame(empty.board);
    expect(skipped.applied).toBe(false);

    const setup19 = validateInitialBoard(19, [
      { player: 'B', coord: 'Q16' },
      { player: 'B', coord: 'R16' },
      { player: 'B', coord: 'S16' },
      { player: 'W', coord: 'P16' },
      { player: 'W', coord: 'P17' },
      { player: 'W', coord: 'P18' },
      { player: 'W', coord: 'P19' }
    ]);
    expect(setup19.ok).toBe(true);
    if (!setup19.ok) return;

    const framed19 = applyTsumegoFrame(setup19.board, {
      allowedPoints: ['Q19', 'R19', 'S19', 'T19', 'Q18', 'R18', 'S18', 'T18'],
      targetCoords: ['Q16'],
      defenderColor: 'B'
    });
    expect(framed19.applied).toBe(true);
    expect(framed19.addedFrameStones.length).toBeGreaterThan(100);
    expect(findZeroLibertyCoords(framed19.board)).toEqual([]);
  });

  it('runs whitelisted tsumego_frame.mjs script cleanly via SkillManager', async () => {
    const manager = new SkillManager({ skillsDir: REPO_SKILLS_DIR });
    await manager.load();
    const setup = validateInitialBoard(9, [
      { player: 'B', coord: 'B9' },
      { player: 'W', coord: 'C9' },
      { player: 'W', coord: 'C8' }
    ]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;

    const res = await manager.runSkillScript({
      skillName: 'life-and-death-proof',
      scriptName: 'tsumego_frame.mjs',
      input: { allowedPoints: ['A9', 'A8', 'B8'], targetCoords: ['B9'], defenderColor: 'B' },
      boardContext: {
        boardSize: 9,
        board: setup.board,
        nextPlayer: 'B',
        koPoint: null,
        boardHash: setup.boardHash,
        boardSelection: null
      }
    });
    expect(res.ok).toBe(true);
    expect(res.data?.status).toBe('READY');
    expect((res.data?.addedFrameStones as unknown[]).length).toBeGreaterThan(0);
  });
});
