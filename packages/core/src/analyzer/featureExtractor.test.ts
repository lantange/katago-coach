import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { gtpToPoint } from '../game/coords.js';
import { createEmptyBoard } from '../game/rules.js';
import {
  classifyMoveQuality,
  computeScoreDeltaForMover,
  extractDeadStones,
  filterAndRenormalizeLocalPolicy
} from './featureExtractor.js';
import { inferLocalRegion, isCoordInRegion } from './localRegion.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(__dirname, '../../../../fixtures/katago');

describe('FeatureExtractor verified against Golden Fixtures', () => {
  it('computes Black & White mover-perspective scoreDelta and classifies 02_move_diagnosis accurately', async () => {
    const raw = JSON.parse(
      await readFile(path.join(fixturesDir, '02_move_diagnosis.json'), 'utf8')
    ) as {
      before: { response: { rootInfo: { scoreLead: number }; moveInfos: Array<{ move: string; humanPrior?: number }> } };
      after: Record<string, { move: string; response: { rootInfo: { scoreLead: number } } }>;
    };

    const beforeLead = raw.before.response.rootInfo.scoreLead;
    const findHumanPrior = (move: string) =>
      raw.before.response.moveInfos.find((m) => m.move === move)?.humanPrior ?? 0;

    // good_move (D3)
    const d3Delta = computeScoreDeltaForMover('B', beforeLead, raw.after.good_move.response.rootInfo.scoreLead);
    expect(classifyMoveQuality(d3Delta, findHumanPrior('D3'))).toBe('good_move');

    // common_vulgar_move (D7)
    const d7Delta = computeScoreDeltaForMover('B', beforeLead, raw.after.common_vulgar_move.response.rootInfo.scoreLead);
    expect(d7Delta).toBeLessThan(-2.5);
    expect(classifyMoveQuality(d7Delta, findHumanPrior('D7'))).toBe('common_vulgar_move');

    // blunder (A1)
    const a1Delta = computeScoreDeltaForMover('B', beforeLead, raw.after.blunder.response.rootInfo.scoreLead);
    expect(a1Delta).toBeLessThan(-20);
    expect(classifyMoveQuality(a1Delta, findHumanPrior('A1'))).toBe('blunder');

    // Verify White perspective negation: if Black's scoreLead increases by +4.0 after White moves, White LOST -4.0!
    expect(computeScoreDeltaForMover('W', 1.0, 5.0)).toBe(-4.0);
    expect(computeScoreDeltaForMover('W', 5.0, 1.0)).toBe(4.0);
  });

  it('identifies the exact 4 dead black stones in 03_dead_group_ownership', async () => {
    const raw = JSON.parse(
      await readFile(path.join(fixturesDir, '03_dead_group_ownership.json'), 'utf8')
    ) as {
      request: { boardXSize: 19; initialStones: Array<['B' | 'W', string]> };
      response: { ownership: number[] };
    };

    const board = createEmptyBoard(19);
    for (const [color, coord] of raw.request.initialStones) {
      const pt = gtpToPoint(coord, 19)!;
      board[pt.row][pt.col] = color;
    }

    const dead = extractDeadStones(board, raw.response.ownership, 0.8);
    expect(dead.map((d) => d.coord).sort()).toEqual(['B2', 'C2', 'C3', 'D2']);
    for (const d of dead) {
      expect(d.color).toBe('B');
      expect(d.ownership).toBeLessThan(-0.8);
    }
  });

  it('filters and renormalizes humanPolicy within allowMoves matching 04_local_trial_allow_moves', async () => {
    const raw = JSON.parse(
      await readFile(path.join(fixturesDir, '04_local_trial_allow_moves.json'), 'utf8')
    ) as {
      root: {
        request: {
          boardXSize: 19;
          initialStones: Array<['B' | 'W', string]>;
          allowMoves: Array<{ player: string; moves: string[] }>;
        };
        response: { humanPolicy: number[] };
      };
    };

    const board = createEmptyBoard(19);
    for (const [color, coord] of raw.root.request.initialStones) {
      const pt = gtpToPoint(coord, 19)!;
      board[pt.row][pt.col] = color;
    }

    const allowedCoords = raw.root.request.allowMoves[0].moves;
    const { totalRawPrior, candidates } = filterAndRenormalizeLocalPolicy(
      19,
      board,
      raw.root.response.humanPolicy,
      allowedCoords
    );

    expect(totalRawPrior).toBeCloseTo(0.642, 2);
    expect(candidates.slice(0, 3).map((c) => c.coord)).toEqual(['E2', 'B3', 'A3']);
    expect(candidates[0].normalizedPrior).toBeCloseTo(0.293, 2);

    const sumNorm = candidates.reduce((acc, c) => acc + c.normalizedPrior, 0);
    expect(sumNorm).toBeCloseTo(1.0, 5);
  });
});

describe('LocalRegion deterministic inference', () => {
  it('infers named quadrants and anchor-based bounding boxes cleanly', () => {
    const board = createEmptyBoard(9);
    const tr = inferLocalRegion(9, board, { area: 'top_right' });
    expect(isCoordInRegion('J9', 9, tr)).toBe(true);
    expect(isCoordInRegion('A1', 9, tr)).toBe(false);

    const around = inferLocalRegion(9, board, { anchorCoord: 'E5', padding: 2 });
    expect(isCoordInRegion('E5', 9, around)).toBe(true);
    expect(isCoordInRegion('C7', 9, around)).toBe(true);
    expect(isCoordInRegion('A1', 9, around)).toBe(false);
  });
});
