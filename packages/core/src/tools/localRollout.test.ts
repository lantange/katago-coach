import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GameSessionManager } from '../game/sessionManager.js';
import type { KataGoEngine } from '../katago/types.js';
import { GameStorage } from '../storage/gameStorage.js';
import { createCoachToolRegistry } from './coachTools.js';
import { CoreToolScheduler, type ToolTurnCollector } from './registry.js';

function makeScriptedEngine(steps: Array<{ move: string; ownership?: number[] }>): KataGoEngine {
  let idx = 0;
  return {
    analyze: async (req) => {
      const step = steps[Math.min(idx, steps.length - 1)] ?? { move: 'pass' };
      idx += 1;
      const size = req.boardXSize * req.boardYSize;
      return {
        response: {
          id: req.id,
          turnNumber: req.moves.length,
          rootInfo: {
            currentPlayer: req.initialPlayer ?? 'B',
            winrate: 0.55,
            scoreLead: 1.0,
            visits: req.maxVisits ?? 60
          },
          moveInfos: [
            {
              move: step.move,
              order: 0,
              visits: 50,
              winrate: 0.55,
              scoreLead: 1.0,
              prior: 0.5,
              pv: [step.move]
            }
          ],
          ownership: step.ownership ?? new Array(size).fill(0)
        },
        source: 'mock_fallback',
        usedFallback: false
      };
    },
    close: async () => {}
  };
}

describe('local_rollout sandbox tool (Stage 3 S3.3)', () => {
  let tmpDir: string;
  let storage: GameStorage;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'katago-rollout-test-'));
    storage = new GameStorage(tmpDir);
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('returns PRECONDITION_NOT_MET when neither allowedPoints nor BoardSelection is set', async () => {
    const engine = makeScriptedEngine([{ move: 'pass' }]);
    const session = new GameSessionManager({ storage, katagoEngine: engine, boardSize: 9, userColor: 'B' });
    const scheduler = new CoreToolScheduler(createCoachToolRegistry());
    const collector: ToolTurnCollector = { variations: [], choices: [] };

    const res = await scheduler.schedule('local_rollout', {}, { session, katagoEngine: engine, collector });
    expect(res.ok).toBe(true);
    expect(res.data?.status).toBe('PRECONDITION_NOT_MET');
    expect(res.data?.level).toBe('PRECONDITION_NOT_MET');
  });

  it('triggers BENSON_PROVED_ALIVE (level=PROVED) as soon as straight-four splits into 2 unconditional eyes', async () => {
    // 9x9 corner straight-four: A9,B9,C9 empty (actually A9,B9,C9,D9 empty, A8..D8=B, E9,E8,E7,D7..A7=W)
    // Wait: if B plays B9, A9 is 1 eye and {C9,D9} is 2nd eye -> B8 chain becomes Benson alive immediately!
    const engine = makeScriptedEngine([
      { move: 'B9', ownership: new Array(81).fill(0.95) }
    ]);
    const session = new GameSessionManager({ storage, katagoEngine: engine, boardSize: 9, userColor: 'B' });
    session.enterStudyMode({ boardSize: 9, subMode: 'explore' });
    session.studySetupPosition({
      boardSize: 9,
      initialPlayer: 'B',
      komi: 0,
      initialStones: [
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
      ]
    });

    const scheduler = new CoreToolScheduler(createCoachToolRegistry());
    const collector: ToolTurnCollector = { variations: [], choices: [] };

    const res = await scheduler.schedule(
      'local_rollout',
      {
        allowedPoints: ['A9', 'B9', 'C9', 'D9'],
        targetCoords: ['B8'],
        maxPlies: 8
      },
      { session, katagoEngine: engine, collector }
    );

    expect(res.ok).toBe(true);
    expect(res.data?.level).toBe('PROVED');
    expect(res.data?.stopReason).toBe('BENSON_PROVED_ALIVE');
    expect(res.data?.localOutcome).toBe('UNCONDITIONALLY_ALIVE');
    expect(res.data?.pliesExecuted).toBe(1);
    expect(res.data?.moveCoordSequence).toEqual(['B9']);
    // Must not mutate the real board
    expect(session.getSnapshot().board[0][1]).toBeNull();
  });

  it('triggers KO_NO_LOCAL_THREAT trap guard when a ko capture is followed by opponent pass', async () => {
    // Classic 9x9 ko on row 5:
    // B at D5, E6, E4; W at F5, E5 (in atari at D5? No: W at E5 surrounded by B D5, E6, E4 and empty F5? No, ko needs 3 B + 3 W)
    // Simple ko:
    // B: D6, C5, D4 (surrounding D5, wait D5 has W)
    // W: D5 (1 lib at E5), E6, F5, E4 (surrounding E5)
    // B plays E5 -> captures W at D5, creates koPoint D5!
    // Next turn W has no local ko threat and passes -> KO_NO_LOCAL_THREAT!
    const engine = makeScriptedEngine([
      { move: 'E5' }, // B captures ko at E5 (removes W D5, koPoint = D5)
      { move: 'pass' } // W passes because no local ko threat -> trap guard triggers!
    ]);

    const session = new GameSessionManager({ storage, katagoEngine: engine, boardSize: 9, userColor: 'B' });
    session.enterStudyMode({ boardSize: 9, subMode: 'explore' });
    session.studySetupPosition({
      boardSize: 9,
      initialPlayer: 'B',
      komi: 0,
      initialStones: [
        { player: 'B', coord: 'D6' },
        { player: 'B', coord: 'C5' },
        { player: 'B', coord: 'D4' },
        { player: 'W', coord: 'D5' },
        { player: 'W', coord: 'E6' },
        { player: 'W', coord: 'F5' },
        { player: 'W', coord: 'E4' }
      ]
    });

    const scheduler = new CoreToolScheduler(createCoachToolRegistry());
    const collector: ToolTurnCollector = { variations: [], choices: [] };

    const res = await scheduler.schedule(
      'local_rollout',
      { allowedPoints: ['D5', 'E5'], maxPlies: 8 },
      { session, katagoEngine: engine, collector }
    );

    expect(res.ok).toBe(true);
    expect(res.data?.stopReason).toBe('KO_NO_LOCAL_THREAT');
    expect(res.data?.localOutcome).toBe('KO');
    expect(res.data?.pliesExecuted).toBe(1);
  });

  it('stops on DOUBLE_PASS, OWNERSHIP_CONVERGED, and MAX_PLIES_REACHED honestly', async () => {
    const doublePassEngine = makeScriptedEngine([{ move: 'pass' }, { move: 'pass' }]);
    const session = new GameSessionManager({
      storage,
      katagoEngine: doublePassEngine,
      boardSize: 9,
      userColor: 'B'
    });
    const scheduler = new CoreToolScheduler(createCoachToolRegistry());
    const collector: ToolTurnCollector = { variations: [], choices: [] };

    const rPass = await scheduler.schedule(
      'local_rollout',
      { allowedPoints: ['E5', 'E4'], maxPlies: 6 },
      { session, katagoEngine: doublePassEngine, collector }
    );
    expect(rPass.ok).toBe(true);
    expect(rPass.data?.stopReason).toBe('DOUBLE_PASS');

    // Ownership converged for 2 consecutive plies
    const convOwn = new Array(81).fill(0.96);
    const convEngine = makeScriptedEngine([
      { move: 'E5', ownership: convOwn },
      { move: 'E4', ownership: convOwn }
    ]);
    const rConv = await scheduler.schedule(
      'local_rollout',
      { allowedPoints: ['E5', 'E4', 'D5', 'D4'], maxPlies: 6 },
      { session, katagoEngine: convEngine, collector }
    );
    expect(rConv.ok).toBe(true);
    expect(rConv.data?.stopReason).toBe('OWNERSHIP_CONVERGED');

    // Max plies reached -> INCONCLUSIVE / UNDECIDED
    const maxPliesEngine = makeScriptedEngine([
      { move: 'E5' },
      { move: 'E4' },
      { move: 'D5' },
      { move: 'D4' }
    ]);
    const rMax = await scheduler.schedule(
      'local_rollout',
      { allowedPoints: ['E5', 'E4', 'D5', 'D4'], maxPlies: 2 },
      { session, katagoEngine: maxPliesEngine, collector }
    );
    expect(rMax.ok).toBe(true);
    expect(rMax.data?.level).toBe('INCONCLUSIVE');
    expect(rMax.data?.stopReason).toBe('MAX_PLIES_REACHED');
    expect(rMax.data?.localOutcome).toBe('UNDECIDED');
  });
});
