import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { KataGoAnalysisRequest } from '@katago-coach/shared';
import { pointToFlatIndex } from '../game/coords.js';
import { createEmptyBoard, validateInitialBoard } from '../game/rules.js';
import { GameSessionManager } from '../game/sessionManager.js';
import { MockKataGoEngine } from '../katago/mockEngine.js';
import type { KataGoEngine } from '../katago/types.js';
import { GameStorage } from '../storage/gameStorage.js';
import { createCoachToolRegistry } from '../tools/coachTools.js';
import { CoreToolScheduler, type ToolTurnCollector } from '../tools/registry.js';
import { compareMoveOwnerships } from './featureExtractor.js';
import { analyzePvSequence } from './pvAnalyzer.js';

const FIXTURES_DIR = path.resolve(process.cwd(), 'fixtures/katago');

describe('M2.1.5: PV tactical analyzer, move ownership diff & eval cache', () => {
  it('decodes snapback PV captures, atari, and produces both before and after ASCII crops', () => {
    const validated = validateInitialBoard(9, [
      { player: 'W', coord: 'A8' },
      { player: 'W', coord: 'B8' },
      { player: 'W', coord: 'C8' },
      { player: 'W', coord: 'C9' },
      { player: 'B', coord: 'A7' },
      { player: 'B', coord: 'B7' },
      { player: 'B', coord: 'C7' },
      { player: 'B', coord: 'D8' },
      { player: 'B', coord: 'D9' }
    ]);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const result = analyzePvSequence(validated.board, 'B', ['B9', 'A9', 'B9']);
    expect(result.steps).toHaveLength(3);
    expect(result.steps[0].atariTargets.length).toBeGreaterThan(0);
    expect(result.steps[0].selfAtari).toBe(true);
    expect(result.steps[1].captured).toEqual(['B9']);
    expect(result.steps[2].captured).toHaveLength(5);
    expect(result.totalCaptured.B).toBe(5);
    expect(result.totalCaptured.W).toBe(1);

    // Must provide pure before-PV static board AND after-PV board since captures occurred
    expect(result.localCrops).toHaveLength(1);
    expect(result.localCrops[0].beforeAscii).toContain('O');
    expect(result.localCrops[0].afterAscii).toBeDefined();
    expect(result.steps[2].caption).toContain('提掉白 5 子');
  });

  it('detects tenuki across 19x19 board and keeps ASCII crop bounded without full-board blowup', () => {
    const board = createEmptyBoard(19);
    const result = analyzePvSequence(board, 'B', ['Q16', 'D4', 'R14']);
    expect(result.hasTenuki).toBe(true);
    expect(result.steps[1].isTenuki).toBe(true);
    expect(result.steps[1].caption).toContain('脱先');

    // Primary crop stays bounded (<= 9 rows + 1 header line = <= 10 lines)
    expect(result.localCrops).toHaveLength(1);
    const lineCount = result.localCrops[0].beforeAscii.split('\n').length;
    expect(lineCount).toBeLessThanOrEqual(10);
  });

  it('extracts deterministic Go terminology: shapes (小飞/跳/扳/压/虎口), cut, liberty gain/reduction & capturing race', () => {
    // 1. 小飞 + 出头 on 19x19 (Black C3 -> E4: delta (1, 2), from 3-line to 4-line)
    const b19 = createEmptyBoard(19);
    b19[16][2] = 'B'; // C3 (row 16, col 2 -> distFromEdge = 3)
    const shapeRes = analyzePvSequence(b19, 'B', ['E4']); // E4 (row 15, col 4 -> distFromEdge = 4)
    expect(shapeRes.steps[0].shapeTags).toContain('小飞');
    expect(shapeRes.steps[0].directionTag).toBe('出头');
    expect(shapeRes.steps[0].caption).toContain('小飞');
    expect(shapeRes.steps[0].caption).toContain('出头');

    // 2. 扳 + 压 + 紧气 + 对杀 on 9x9
    const b9 = createEmptyBoard(9);
    // White stones at D3 (row 6, col 3) and F3 (row 6, col 5) — 2 disconnected groups!
    // Black stone at D4 (row 5, col 3)
    b9[6][3] = 'W';
    b9[6][5] = 'W';
    b9[5][3] = 'B';
    // Black plays E4 (row 5, col 4) -> adjacent to D4 (B) and? Wait: E3 (row 6, col 4) cuts D3 and F3!
    // Let's test Black E3 (cut + 扳? E3 is adjacent to D3(W) and F3(W), not D4(B))
    const cutRes = analyzePvSequence(b9, 'B', ['E3']);
    expect(cutRes.steps[0].cutOppGroupsCount).toBe(2);
    expect(cutRes.steps[0].caption).toContain('分断');
    expect(cutRes.steps[0].capturingRace).not.toBeNull();
    expect(cutRes.steps[0].caption).toContain('对杀');

    // 3. 扳 + 压: Black D4 (row 5, col 3), White D3 (row 6, col 3). Black plays E3 (row 6, col 4)? No, E3 is adjacent to D3(W) only.
    // White plays E4 (row 5, col 4): adjacent to D4(B) and? No, D4 is B, D3 is W, they are orthogonal.
    // Classic 扳: Black D4 (5,3) + White E4 (5,4), Black plays E5 (4,4) -> adjacent to E4(W) and? No, D4(B) and E4(W) are orthogonal, so E5 is diagonal to D4!
    // Wait: if Black is at D4 (5,3) and White is at E4 (5,4), Black D5 (4,3) is 長; White E5 is adjacent to E4(W) only.
    // Classic 扳 geometry: Black D4 (5,3) and White E5 (4,4) are diagonal! Playing E4 (5,4) is adjacent to both D4(B) and E5(W).
    const haneBoard = createEmptyBoard(9);
    haneBoard[5][3] = 'B'; // D4
    haneBoard[6][4] = 'W'; // E3 (3-line)
    const haneRes = analyzePvSequence(haneBoard, 'B', ['E4']); // E4 (4-line), adjacent to D4(B) & E3(W)
    expect(haneRes.steps[0].shapeTags).toContain('扳');
    expect(haneRes.steps[0].shapeTags).toContain('压');

    // 4. 延气 (libertyGain): Black stone at C2 (7,2) surrounded on 2 sides by White B2 (7,1) & C1 (8,2) -> 2 liberties
    const libBoard = createEmptyBoard(9);
    libBoard[7][2] = 'B'; // C2 (2 liberties: C3, D2)
    libBoard[7][1] = 'W'; // B2
    libBoard[8][2] = 'W'; // C1
    const libRes = analyzePvSequence(libBoard, 'B', ['D2']); // D2 extends Black to 4 liberties!
    expect(libRes.steps[0].libertyGain).toBe(2);
    expect(libRes.steps[0].caption).toContain('延气');
  });

  it('attributes Top 1 vs Top 2 score difference to zone shifts and dead/alive stone flips', () => {
    const board = createEmptyBoard(9);
    // Place two Black stones in bottom-left corner (B2 -> row 7, col 1; C2 -> row 7, col 2)
    board[7][1] = 'B';
    board[7][2] = 'B';

    const bestOwn = new Array<number>(81).fill(0);
    const altOwn = new Array<number>(81).fill(0);
    bestOwn[pointToFlatIndex({ row: 7, col: 1 }, 9)] = 0.85;
    bestOwn[pointToFlatIndex({ row: 7, col: 2 }, 9)] = 0.82;
    altOwn[pointToFlatIndex({ row: 7, col: 1 }, 9)] = -0.88;
    altOwn[pointToFlatIndex({ row: 7, col: 2 }, 9)] = -0.84;

    const diff = compareMoveOwnerships(
      board,
      'B',
      { move: 'A2', scoreLead: 2.5, ownership: bestOwn },
      { move: 'G7', scoreLead: -4.5, ownership: altOwn }
    );
    expect(diff).not.toBeNull();
    expect(diff?.scoreDeltaForMover).toBe(-7);
    expect(diff?.flippedStones.map((f) => f.coord).sort()).toEqual(['B2', 'C2']);
    expect(diff?.flippedStones.every((f) => f.effect === 'becomes_dead_in_alt')).toBe(true);
    expect(diff?.topZoneShifts[0]?.zone).toBe('左下角');
    expect(diff?.summary).toContain('由活转死');
  });

  describe('Session eval cache, assisted-move reuse & whiteboard Top 3 annotations', () => {
    let tmpDir: string;
    let storage: GameStorage;
    let baseEngine: MockKataGoEngine;
    let analyzeCalls: KataGoAnalysisRequest[];
    let spyEngine: KataGoEngine;

    beforeEach(async () => {
      tmpDir = await mkdtemp(path.join(os.tmpdir(), 'katago-coach-m215-'));
      storage = new GameStorage(tmpDir);
      baseEngine = new MockKataGoEngine({ fixturesDir: FIXTURES_DIR });
      analyzeCalls = [];
      spyEngine = {
        analyze: async (req) => {
          analyzeCalls.push(req);
          return baseEngine.analyze(req);
        },
        close: () => baseEngine.close()
      };
    });

    afterEach(async () => {
      await spyEngine.close();
      await rm(tmpDir, { recursive: true, force: true });
    });

    it('reuses same-position cache on repeated evaluate_position and avoids extra KataGo call after play_move_for_user', async () => {
      const session = new GameSessionManager({
        storage,
        katagoEngine: spyEngine,
        boardSize: 9,
        userColor: 'B'
      });
      const registry = createCoachToolRegistry();
      const scheduler = new CoreToolScheduler(registry);
      const collector: ToolTurnCollector = { variations: [], choices: [] };

      session.enterAgentConversation('先帮我看看局面');

      // 1. First evaluate_position hits KataGo (1 call) with includeMovesOwnership: true
      const r1 = await scheduler.schedule('evaluate_position', {}, { session, katagoEngine: spyEngine, collector });
      expect(r1.ok).toBe(true);
      expect(r1.data?.fromCache).toBe(false);
      expect(analyzeCalls).toHaveLength(1);
      expect(analyzeCalls[0].includeMovesOwnership).toBe(true);
      expect(Array.isArray(r1.data?.topPvAnalyses)).toBe(true);

      // 2. Second evaluate_position on exact same board hits cache (STILL 1 call!)
      const r2 = await scheduler.schedule('evaluate_position', {}, { session, katagoEngine: spyEngine, collector });
      expect(r2.ok).toBe(true);
      expect(r2.data?.fromCache).toBe(true);
      expect(analyzeCalls).toHaveLength(1);

      // 3. play_move_for_user also hits same-position cache -> STILL 1 call!
      const assisted = await scheduler.schedule('play_move_for_user', {}, { session, katagoEngine: spyEngine, collector });
      expect(assisted.ok).toBe(true);
      expect(analyzeCalls).toHaveLength(1);

      // 4. Immediately asking "为什么要下这里？" -> evaluate_position reuses turn-T Top-1 snapshot -> STILL 1 call!
      const whyRes = await scheduler.schedule('evaluate_position', {}, { session, katagoEngine: spyEngine, collector });
      expect(whyRes.ok).toBe(true);
      expect(whyRes.data?.fromCache).toBe(true);
      expect(whyRes.data?.reusedAssistedTopMoveSnapshot).toBe(true);
      expect(analyzeCalls).toHaveLength(1);
    });

    it('marks Top 3 candidate labels on whiteboard when clicking KataGo Analyze and populates variation step captions', async () => {
      const session = new GameSessionManager({
        storage,
        katagoEngine: spyEngine,
        boardSize: 9,
        userColor: 'B'
      });
      session.enterStudyMode({ boardSize: 9, subMode: 'explore' });
      await session.userPlayMove('E5');

      const analyzed = await session.studyAnalyzePosition();
      expect(analyzeCalls).toHaveLength(1);
      expect(analyzed.annotations.length).toBeGreaterThanOrEqual(1);
      expect(analyzed.annotations[0]).toMatchObject({ kind: 'label', color: 'green', text: '1' });
      if (analyzed.annotations[1]) {
        expect(analyzed.annotations[1]).toMatchObject({ kind: 'label', color: 'blue', text: '2' });
      }

      // Subsequent Agent evaluate_position on this whiteboard hits cache with 0 extra KataGo calls!
      const registry = createCoachToolRegistry();
      const scheduler = new CoreToolScheduler(registry);
      const collector: ToolTurnCollector = { variations: [], choices: [] };
      session.enterAgentConversation('1和2有什么区别？');
      const evalRes = await scheduler.schedule('evaluate_position', {}, { session, katagoEngine: spyEngine, collector });
      expect(evalRes.ok).toBe(true);
      expect(evalRes.data?.fromCache).toBe(true);
      expect(analyzeCalls).toHaveLength(1);

      // demonstrate_variation attaches deterministic captions to every step
      const demoRes = await scheduler.schedule(
        'demonstrate_variation',
        { title: '后续测试变化', moves: ['D5', 'E4'] },
        { session, katagoEngine: spyEngine, collector }
      );
      expect(demoRes.ok).toBe(true);
      expect(collector.variations).toHaveLength(1);
      expect(collector.variations[0].moves[0].caption).toBeTruthy();
      expect(collector.variations[0].moves[1].caption).toBeTruthy();
    });
  });
});
