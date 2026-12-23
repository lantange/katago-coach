import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { KataGoAnalysisRequest } from '@katago-coach/shared';
import { GameSessionManager } from '../game/sessionManager.js';
import { MockKataGoEngine } from '../katago/mockEngine.js';
import type { KataGoEngine } from '../katago/types.js';
import { GameStorage } from '../storage/gameStorage.js';
import { createCoachToolRegistry } from './coachTools.js';
import { CoreToolScheduler, type ToolTurnCollector } from './registry.js';

describe('katago_analyze sandbox tool (Stage 3 S3.2)', () => {
  let tmpDir: string;
  let storage: GameStorage;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'katago-analyze-test-'));
    storage = new GameStorage(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('supports hypothetical moves with scoreDeltaForMover without mutating session board', async () => {
    const engine = new MockKataGoEngine();
    const session = new GameSessionManager({ storage, katagoEngine: engine, boardSize: 9, userColor: 'B' });
    const scheduler = new CoreToolScheduler(createCoachToolRegistry());
    const collector: ToolTurnCollector = { variations: [], choices: [] };

    const res = await scheduler.schedule(
      'katago_analyze',
      { moves: ['E5', 'D4'], maxVisits: 80 },
      { session, katagoEngine: engine, collector }
    );

    expect(res.ok).toBe(true);
    expect(res.data?.level).toBe('HEURISTIC');
    expect(res.data?.fromCache).toBe(false);
    expect((res.data?.assumptions as { appliedMoves: string[] }).appliedMoves).toEqual([
      'B E5',
      'W D4'
    ]);
    expect(typeof res.data?.scoreDeltaForMover).toBe('number');
    // Board must remain completely untouched
    expect(session.getSnapshot().turn).toBe(0);
    expect(session.getSnapshot().board[4][4]).toBeNull();
  });

  it('runs sandbox patchStones + useTsumegoFrame + allowedPoints and reports structured boundaryLeak & targetGroupOwnership', async () => {
    const capturedRequests: KataGoAnalysisRequest[] = [];
    const customEngine: KataGoEngine = {
      analyze: async (req) => {
        capturedRequests.push(req);
        const ownership = new Array(81).fill(0);
        // Set B9 (row 0, col 1) ownership to +0.92 (Black alive)
        ownership[1] = 0.92;
        return {
          response: {
            id: req.id,
            turnNumber: req.moves.length,
            rootInfo: {
              currentPlayer: req.initialPlayer ?? 'B',
              winrate: 0.7,
              scoreLead: 4.2,
              visits: req.maxVisits ?? 120
            },
            moveInfos: [
              {
                move: 'A9',
                order: 0,
                visits: 90,
                winrate: 0.7,
                scoreLead: 4.2,
                prior: 0.6,
                pv: ['A9', 'A8', 'D8'] // D8 escapes allowedPoints!
              }
            ],
            ownership
          },
          source: 'mock_fallback',
          usedFallback: false
        };
      },
      close: async () => {}
    };

    const session = new GameSessionManager({
      storage,
      katagoEngine: customEngine,
      boardSize: 9,
      userColor: 'B'
    });
    session.enterStudyMode({ boardSize: 9, subMode: 'explore' });
    session.studySetupPosition({
      boardSize: 9,
      initialPlayer: 'B',
      komi: 0,
      initialStones: [
        { player: 'B', coord: 'B9' },
        { player: 'B', coord: 'B8' },
        { player: 'W', coord: 'C9' },
        { player: 'W', coord: 'C8' },
        { player: 'W', coord: 'A7' }
      ]
    });

    const scheduler = new CoreToolScheduler(createCoachToolRegistry());
    const collector: ToolTurnCollector = { variations: [], choices: [] };

    const res = await scheduler.schedule(
      'katago_analyze',
      {
        patchStones: [{ player: 'W', coord: 'B7' }],
        allowedPoints: ['A9', 'A8'],
        targetCoords: ['B9'],
        useTsumegoFrame: true,
        maxVisits: 120
      },
      { session, katagoEngine: customEngine, collector }
    );

    expect(res.ok).toBe(true);
    expect(capturedRequests).toHaveLength(1);
    const req = capturedRequests[0];
    // Sandbox request must include the patched stone B7 AND Tsumego Frame stones
    expect(req.initialStones?.some(([p, c]) => p === 'W' && c === 'B7')).toBe(true);
    expect((req.initialStones?.length ?? 0) > 15).toBe(true);
    expect(req.allowMoves).toHaveLength(2);

    // Boundary leak detected when PV plays D8 outside allowedPoints
    const leak = res.data?.boundaryLeak as {
      detected: boolean;
      reason: string;
      leakedAt: { ply: number; player: string; coord: string };
    };
    expect(leak.detected).toBe(true);
    expect(leak.reason).toBe('PV_ESCAPED_REGION');
    expect(leak.leakedAt).toEqual({ ply: 3, player: 'B', coord: 'D8' });

    // Target group ownership computed cleanly
    const tOwn = res.data?.targetGroupOwnership as {
      verdict: string;
      meanSurvivalScore: number;
      color: string;
    };
    expect(tOwn.color).toBe('B');
    expect(tOwn.meanSurvivalScore).toBe(0.92);
    expect(tOwn.verdict).toBe('LIKELY_ALIVE');

    // Original whiteboard board is NOT mutated by patchStones or Tsumego Frame
    expect(session.getSnapshot().initialStones).toHaveLength(5);
  });
});
