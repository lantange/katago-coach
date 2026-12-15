import { describe, expect, it } from 'vitest';
import {
  boardToHash,
  cloneBoard,
  opponentOf,
  tryApplyMove,
  validateInitialBoard
} from '../game/rules.js';
import { CONCEPT_DEMOS, getConceptDemoById } from './conceptDemos.js';

describe('CONCEPT_DEMOS deterministic integrity', () => {
  it('validates all 10 concept templates have legal initialStones and legal demoMoves', () => {
    expect(CONCEPT_DEMOS.length).toBeGreaterThanOrEqual(10);

    for (const demo of CONCEPT_DEMOS) {
      const validated = validateInitialBoard(demo.boardSize, demo.initialStones);
      expect(validated.ok, `Template ${demo.id} initial board invalid`).toBe(true);
      if (!validated.ok) continue;

      let board = cloneBoard(validated.board);
      let player = demo.initialPlayer;
      let prevHash2: string | null = null;
      let prevHash1 = validated.boardHash;

      for (let i = 0; i < demo.demoMoves.length; i++) {
        const coord = demo.demoMoves[i];
        const res = tryApplyMove(board, player, coord, prevHash2);
        expect(
          res.ok,
          `Template ${demo.id} move #${i + 1} (${player} ${coord}) failed: ${res.ok ? '' : res.message}`
        ).toBe(true);
        if (!res.ok) break;
        board = res.board;
        prevHash2 = prevHash1;
        prevHash1 = res.boardHash;
        player = opponentOf(player);
      }
    }
  });

  it('verifies key tactical capture effects (snapback, connect_and_die, simple_ko, false_eye)', () => {
    // 1. Snapback captures 5 White stones on move 3
    const snap = getConceptDemoById('snapback')!;
    const vSnap = validateInitialBoard(snap.boardSize, snap.initialStones);
    expect(vSnap.ok).toBe(true);
    if (vSnap.ok) {
      const r1 = tryApplyMove(vSnap.board, 'B', 'B9', null);
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      const r2 = tryApplyMove(r1.board, 'W', 'A9', vSnap.boardHash);
      expect(r2.ok && r2.captured.includes('B9')).toBe(true);
      if (!r2.ok) return;
      const r3 = tryApplyMove(r2.board, 'B', 'B9', r1.boardHash);
      expect(r3.ok).toBe(true);
      if (r3.ok) {
        expect(r3.captured.length).toBe(5);
      }
    }

    // 2. Simple Ko creates koPoint at F5 right after W E5
    const ko = getConceptDemoById('simple_ko')!;
    const vKo = validateInitialBoard(ko.boardSize, ko.initialStones);
    expect(vKo.ok).toBe(true);
    if (vKo.ok) {
      const r1 = tryApplyMove(vKo.board, 'W', 'E5', null);
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        expect(r1.captured).toEqual(['F5']);
        expect(r1.koPoint).toBe('F5');
        // Immediate recapture by Black at F5 must be rejected as KO
        const illegalKo = tryApplyMove(r1.board, 'B', 'F5', vKo.boardHash);
        expect(illegalKo.ok).toBe(false);
        if (!illegalKo.ok) {
          expect(illegalKo.reason).toBe('KO');
        }
      }
    }

    // 3. Connect-and-die captures 4 White stones on move 3
    const cad = getConceptDemoById('connect_and_die')!;
    const vCad = validateInitialBoard(cad.boardSize, cad.initialStones);
    expect(vCad.ok).toBe(true);
    if (vCad.ok) {
      const r1 = tryApplyMove(vCad.board, 'B', 'E8', null);
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      const r2 = tryApplyMove(r1.board, 'W', 'D9', vCad.boardHash);
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      const r3 = tryApplyMove(r2.board, 'B', 'D8', r1.boardHash);
      expect(r3.ok).toBe(true);
      if (r3.ok) {
        expect(r3.captured.length).toBe(4);
      }
    }

    // 4. False eye captures 4 top-right Black stones in one move
    const eye = getConceptDemoById('true_vs_false_eye')!;
    const vEye = validateInitialBoard(eye.boardSize, eye.initialStones);
    expect(vEye.ok).toBe(true);
    if (vEye.ok) {
      const r1 = tryApplyMove(vEye.board, 'W', 'H9', null);
      expect(r1.ok).toBe(true);
      if (r1.ok) {
        expect(r1.captured.length).toBe(4);
      }
      // Top-left true eyes A9 and C9 are illegal suicide for White
      const suicideA9 = tryApplyMove(vEye.board, 'W', 'A9', boardToHash(vEye.board));
      expect(suicideA9.ok).toBe(false);
      const suicideC9 = tryApplyMove(vEye.board, 'W', 'C9', boardToHash(vEye.board));
      expect(suicideC9.ok).toBe(false);
    }
  });
});
