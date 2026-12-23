import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GameSessionManager } from '../game/sessionManager.js';
import { MockKataGoEngine } from '../katago/mockEngine.js';
import { GameStorage } from '../storage/gameStorage.js';
import { createCoachToolRegistry } from './coachTools.js';
import { CoreToolScheduler, type ToolTurnCollector } from './registry.js';

describe('inspect_board on-demand deterministic Go AST tool', () => {
  let tmpDir: string;
  let storage: GameStorage;
  let engine: MockKataGoEngine;
  let session: GameSessionManager;
  let scheduler: CoreToolScheduler;
  let collector: ToolTurnCollector;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'katago-inspect-test-'));
    storage = new GameStorage(tmpDir);
    engine = new MockKataGoEngine();
    session = new GameSessionManager({ storage, katagoEngine: engine, boardSize: 9 });
    scheduler = new CoreToolScheduler(createCoachToolRegistry());
    collector = { variations: [], choices: [] };
  });

  afterEach(async () => {
    await engine.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('queries a single feature ("benson") concisely and detects unconditional life after sandbox move', async () => {
    // Straight-four enclosed by Black in top-left: A9..D9 empty, E9 + A8..E8 Black
    session.studySetupPosition({
      boardSize: 9,
      initialPlayer: 'B',
      initialStones: [
        { player: 'B', coord: 'E9' },
        { player: 'B', coord: 'A8' },
        { player: 'B', coord: 'B8' },
        { player: 'B', coord: 'C8' },
        { player: 'B', coord: 'D8' },
        { player: 'B', coord: 'E8' }
      ]
    });

    // 1. Static board: straight-four has NOT passed Benson yet -> returns only benson (not groups/regionTopology)
    const r1 = await scheduler.schedule(
      'inspect_board',
      { features: ['benson'], targetCoords: ['E9'] },
      { session, katagoEngine: engine, collector }
    );
    expect(r1.ok).toBe(true);
    expect(r1.data?.level).toBe('DETERMINISTIC');
    expect(r1.data?.groups).toBeUndefined();
    expect(r1.data?.regionTopology).toBeUndefined();
    const b1 = r1.data?.benson as {
      blackAliveGroups: unknown[];
      targetGroupStatuses: Array<{ bensonUnconditionallyAlive: boolean }>;
    };
    expect(b1.blackAliveGroups).toHaveLength(0);
    expect(b1.targetGroupStatuses[0].bensonUnconditionallyAlive).toBe(false);

    // 2. Sandbox hypothetical move B9 splits straight-four into 2 eyes [A9] and [C9, D9] -> passes Benson!
    const r2 = await scheduler.schedule(
      'inspect_board',
      { features: ['benson'], moves: ['B9'], targetCoords: ['E9'] },
      { session, katagoEngine: engine, collector }
    );
    expect(r2.ok).toBe(true);
    const b2 = r2.data?.benson as {
      blackAliveGroups: Array<{ groupId: string; vitalRegionCoords: string[][] }>;
      targetGroupStatuses: Array<{ bensonUnconditionallyAlive: boolean }>;
    };
    expect(b2.blackAliveGroups).toHaveLength(1);
    expect(b2.targetGroupStatuses[0].bensonUnconditionallyAlive).toBe(true);

    // 3. Live board MUST remain untouched (turn 0, B9 still empty)
    const snap = session.getSnapshot();
    expect(snap.turn).toBe(0);
    expect(snap.board[0][1]).toBeNull();
  });

  it('queries multiple features together and verifies sandbox patchStones sealing a static leak', async () => {
    // Corner with a gap at D8
    session.studySetupPosition({
      boardSize: 9,
      initialPlayer: 'B',
      initialStones: [
        { player: 'B', coord: 'B9' },
        { player: 'B', coord: 'B8' },
        { player: 'W', coord: 'D9' },
        { player: 'W', coord: 'D7' },
        { player: 'W', coord: 'C7' },
        { player: 'W', coord: 'B7' },
        { player: 'W', coord: 'A7' }
      ]
    });

    const allowedPoints = ['A9', 'B9', 'C9', 'A8', 'B8', 'C8'];

    // Before sealing D8: static leak at C8
    const leaky = await scheduler.schedule(
      'inspect_board',
      { features: ['groups', 'region_topology', 'ko_status'], allowedPoints },
      { session, katagoEngine: engine, collector }
    );
    expect(leaky.ok).toBe(true);
    expect((leaky.data?.regionTopology as { isStaticallyClosed: boolean }).isStaticallyClosed).toBe(
      false
    );
    expect(
      (leaky.data?.regionTopology as { openBoundaryPoints: string[] }).openBoundaryPoints
    ).toEqual(['C8']);

    // Sandbox patchStones adds temporary White stone at D8 -> region is now statically closed!
    const sealed = await scheduler.schedule(
      'inspect_board',
      {
        features: ['region_topology', 'move_tactics'],
        patchStones: [{ coord: 'D8', player: 'W' }],
        moves: ['A9'],
        allowedPoints
      },
      { session, katagoEngine: engine, collector }
    );
    expect(sealed.ok).toBe(true);
    expect((sealed.data?.regionTopology as { isStaticallyClosed: boolean }).isStaticallyClosed).toBe(
      true
    );
    expect((sealed.data?.moveTactics as { steps: unknown[] }).steps).toHaveLength(1);

    // Live board still has D8 empty
    expect(session.getSnapshot().board[1][3]).toBeNull();
  });
});
