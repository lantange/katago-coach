import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateInitialBoard } from '../game/rules.js';
import { SkillManager } from './skillManager.js';

const REPO_SKILLS_DIR = path.resolve(process.cwd(), 'skills');

describe('local_exact_solve.mjs exact local life-and-death solver (Stage 3 S3.4)', () => {
  it('returns PRECONDITION_NOT_MET on leaky boundary, external target liberties, or oversized region', async () => {
    const manager = new SkillManager({ skillsDir: REPO_SKILLS_DIR });
    await manager.load();

    // Leaky boundary: E8 is open
    const setup = validateInitialBoard(9, [
      { player: 'B', coord: 'A8' },
      { player: 'B', coord: 'B8' },
      { player: 'B', coord: 'C8' },
      { player: 'B', coord: 'D8' },
      { player: 'W', coord: 'E9' },
      { player: 'W', coord: 'E7' },
      { player: 'W', coord: 'D7' },
      { player: 'W', coord: 'C7' },
      { player: 'W', coord: 'B7' },
      { player: 'W', coord: 'A7' }
    ]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;

    const leakyRes = await manager.runSkillScript({
      skillName: 'life-and-death-proof',
      scriptName: 'local_exact_solve.mjs',
      input: {
        allowedPoints: ['A9', 'B9', 'C9', 'D9'],
        targetCoords: ['B8']
      },
      boardContext: {
        boardSize: 9,
        board: setup.board,
        nextPlayer: 'W',
        koPoint: null,
        boardHash: setup.boardHash,
        boardSelection: null
      }
    });
    expect(leakyRes.ok).toBe(true);
    expect(leakyRes.data?.status).toBe('PRECONDITION_NOT_MET');
    const issueCodes = (leakyRes.data?.issues as Array<{ code: string }>).map((i) => i.code);
    expect(issueCodes).toContain('TARGET_HAS_EXTERNAL_LIBERTIES');

    // Oversized empty points (cap 2)
    const oversized = await manager.runSkillScript({
      skillName: 'life-and-death-proof',
      scriptName: 'local_exact_solve.mjs',
      input: {
        allowedPoints: ['A9', 'B9', 'C9', 'D9'],
        targetCoords: ['B8'],
        patchStones: [{ player: 'W', coord: 'E8' }],
        maxEmptyPoints: 2
      },
      boardContext: {
        boardSize: 9,
        board: setup.board,
        nextPlayer: 'W',
        koPoint: null,
        boardHash: setup.boardHash,
        boardSelection: null
      }
    });
    expect(oversized.ok).toBe(true);
    expect(oversized.data?.status).toBe('PRECONDITION_NOT_MET');
  });

  it('proves PROVED_ALIVE on a closed straight-four corner even with White (attacker) to play first', async () => {
    const manager = new SkillManager({ skillsDir: REPO_SKILLS_DIR });
    await manager.load();

    // Sealed 9x9 corner straight-four: A9..D9 empty, E9 + A8..E8 Black, F9,F8,F7,E7..A7 White
    const setup = validateInitialBoard(9, [
      { player: 'B', coord: 'E9' },
      { player: 'B', coord: 'A8' },
      { player: 'B', coord: 'B8' },
      { player: 'B', coord: 'C8' },
      { player: 'B', coord: 'D8' },
      { player: 'B', coord: 'E8' },
      { player: 'W', coord: 'F9' },
      { player: 'W', coord: 'F8' },
      { player: 'W', coord: 'F7' },
      { player: 'W', coord: 'E7' },
      { player: 'W', coord: 'D7' },
      { player: 'W', coord: 'C7' },
      { player: 'W', coord: 'B7' },
      { player: 'W', coord: 'A7' }
    ]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;

    const res = await manager.runSkillScript({
      skillName: 'life-and-death-proof',
      scriptName: 'local_exact_solve.mjs',
      input: {
        allowedPoints: ['A9', 'B9', 'C9', 'D9'],
        targetCoords: ['B_A8'],
        assumedSafeGroupIds: ['W_F9'],
        firstPlayer: 'W'
      },
      boardContext: {
        boardSize: 9,
        board: setup.board,
        nextPlayer: 'W',
        koPoint: null,
        boardHash: setup.boardHash,
        boardSelection: null
      }
    });

    expect(res.ok).toBe(true);
    expect(res.data?.level).toBe('PROVED');
    expect(res.data?.status).toBe('PROVED_ALIVE');
    expect(res.data?.defenderColor).toBe('B');
  });

  it('proves PROVED_DEAD on a closed 2-point dead corner even with Black (defender) to play first', async () => {
    const manager = new SkillManager({ skillsDir: REPO_SKILLS_DIR });
    await manager.load();

    // Sealed 9x9 corner with only 2 empty points A9, B9 -> dead even if Black plays first!
    const setup = validateInitialBoard(9, [
      { player: 'B', coord: 'A8' },
      { player: 'B', coord: 'B8' },
      { player: 'W', coord: 'C9' },
      { player: 'W', coord: 'C8' },
      { player: 'W', coord: 'C7' },
      { player: 'W', coord: 'B7' },
      { player: 'W', coord: 'A7' }
    ]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;

    const res = await manager.runSkillScript({
      skillName: 'life-and-death-proof',
      scriptName: 'local_exact_solve.mjs',
      input: {
        allowedPoints: ['A9', 'B9'],
        targetCoords: ['A8'],
        assumedSafeGroupIds: ['W_C9'],
        firstPlayer: 'B'
      },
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
    expect(res.data?.level).toBe('PROVED');
    expect(res.data?.status).toBe('PROVED_DEAD');
    expect(Array.isArray(res.data?.proofLine)).toBe(true);
    expect((res.data?.proofLine as string[]).length).toBeGreaterThan(0);
  });

  it('proves straight-three depends on who plays first: Black first -> PROVED_ALIVE (B9), White first -> PROVED_DEAD (B9)', async () => {
    const manager = new SkillManager({ skillsDir: REPO_SKILLS_DIR });
    await manager.load();

    // Sealed 9x9 straight-three: A9, B9, C9 empty; D9 + A8..D8 Black; E9,E8,E7,D7..A7 White
    const setup = validateInitialBoard(9, [
      { player: 'B', coord: 'D9' },
      { player: 'B', coord: 'A8' },
      { player: 'B', coord: 'B8' },
      { player: 'B', coord: 'C8' },
      { player: 'B', coord: 'D8' },
      { player: 'W', coord: 'E9' },
      { player: 'W', coord: 'E8' },
      { player: 'W', coord: 'E7' },
      { player: 'W', coord: 'D7' },
      { player: 'W', coord: 'C7' },
      { player: 'W', coord: 'B7' },
      { player: 'W', coord: 'A7' }
    ]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;

    const blackFirst = await manager.runSkillScript({
      skillName: 'life-and-death-proof',
      scriptName: 'local_exact_solve.mjs',
      input: {
        allowedPoints: ['A9', 'B9', 'C9'],
        targetCoords: ['B8'],
        assumedSafeGroupIds: ['W_E9'],
        firstPlayer: 'B'
      },
      boardContext: {
        boardSize: 9,
        board: setup.board,
        nextPlayer: 'B',
        koPoint: null,
        boardHash: setup.boardHash,
        boardSelection: null
      }
    });
    expect(blackFirst.ok).toBe(true);
    expect(blackFirst.data?.status).toBe('PROVED_ALIVE');
    expect(blackFirst.data?.bestFirstMove).toBe('B9');

    const whiteFirst = await manager.runSkillScript({
      skillName: 'life-and-death-proof',
      scriptName: 'local_exact_solve.mjs',
      input: {
        allowedPoints: ['A9', 'B9', 'C9'],
        targetCoords: ['B8'],
        assumedSafeGroupIds: ['W_E9'],
        firstPlayer: 'W'
      },
      boardContext: {
        boardSize: 9,
        board: setup.board,
        nextPlayer: 'W',
        koPoint: null,
        boardHash: setup.boardHash,
        boardSelection: null
      }
    });
    expect(whiteFirst.ok).toBe(true);
    expect(whiteFirst.data?.status).toBe('PROVED_DEAD');
    expect(whiteFirst.data?.bestFirstMove).toBe('B9');
  });

  it('proves PROVED_KO on a classic corner ko life-and-death shape', async () => {
    const manager = new SkillManager({ skillsDir: REPO_SKILLS_DIR });
    await manager.load();

    // Classic corner ko:
    // Row 9: A9=empty, B9=W (atari!), C9=empty (eye 2), D9=B, E9=W
    // Row 8: A8=B, B8=B, C8=B, D8=B, E8=W
    // Row 7: W A7..E7
    // Wait: B has one secure eye at C9 (surrounded by B C8, B D9, and B9 is W? No, if B captures B9 at A9, B gets eye at B9 + eye at C9 = 2 eyes!).
    // Let's verify:
    // Row 9: A9=empty, B9=W (only liberty A9!), C9=B, D9=empty (eye!), E9=B, F9=W
    // Row 8: A8=B,     B8=B,            C8=B, D8=B,          E8=B, F8=W
    // Row 7: W A7..F7
    // Let's trace!
    // - D9 is 1 solid eye for Black (neighbors C9=B, E9=B, D8=B).
    // - At A9/B9: B9 is a single White stone with 1 liberty at A9!
    //   - If Black plays A9: captures W at B9! Now A9 is a single Black stone in atari at B9 (neighbors: A8=B! Wait: A8 is B so A9 connects to A8, NOT a ko!).
    // Let's make A9 NOT connect to B! Put W at A8!
    // Row 9: A9=empty, B9=W (neighbors A9=empty, C9=B, B8=B -> 1 lib at A9!), C9=B, D9=empty (eye), E9=B, F9=W
    // Row 8: A8=W (connected to A7=W!), B8=B, C8=B, D8=B, E8=B, F8=W
    // Row 7: W A7..F7 (all connected to A8=W and F8=W -> assumed safe!)
    // NOW trace A9/B9:
    // - Black plays A9: neighbors are A8=W (safe), B9=W (captured!). A9 has 1 stone, 1 liberty (B9) -> SIMPLE KO at B9!
    // - If White owns ko: White immediately recaptures B9 (removes Black A9), ko at A9 -> Black cannot play A9, passes -> White plays A9 (actually fills/no need, wait: B has only 1 eye D9, White plays A9? No, B8..E8 still has liberties D9 and A9! White plays A9, then D9 -> captures Black!).
    // - If Black owns ko: Black plays A9, White can't recapture, White passes, Black connects at B9? Wait: if Black connects at B9, A9 is 1 eye and D9 is 2nd eye -> Benson ALIVE!
    // YES!! That is the textbook corner ko!!
    const setup = validateInitialBoard(9, [
      { player: 'W', coord: 'B9' },
      { player: 'B', coord: 'C9' },
      { player: 'B', coord: 'E9' },
      { player: 'W', coord: 'F9' },
      { player: 'W', coord: 'A8' },
      { player: 'B', coord: 'B8' },
      { player: 'B', coord: 'C8' },
      { player: 'B', coord: 'D8' },
      { player: 'B', coord: 'E8' },
      { player: 'W', coord: 'F8' },
      { player: 'W', coord: 'A7' },
      { player: 'W', coord: 'B7' },
      { player: 'W', coord: 'C7' },
      { player: 'W', coord: 'D7' },
      { player: 'W', coord: 'E7' },
      { player: 'W', coord: 'F7' }
    ]);
    expect(setup.ok).toBe(true);
    if (!setup.ok) return;

    const res = await manager.runSkillScript({
      skillName: 'life-and-death-proof',
      scriptName: 'local_exact_solve.mjs',
      input: {
        allowedPoints: ['A9', 'B9', 'D9'],
        targetCoords: ['C8'],
        assumedSafeGroupIds: ['W_A7'],
        firstPlayer: 'B'
      },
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
    expect(res.data?.level).toBe('PROVED');
    expect(res.data?.status).toBe('PROVED_KO');
    expect(res.data?.bestFirstMove).toBe('A9');
  });
});
