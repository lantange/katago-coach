import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CoachAgent } from '../agent/coachAgent.js';
import type { LlmClient, LlmGenerateResponse } from '../agent/geminiClient.js';
import { MockKataGoEngine } from '../katago/mockEngine.js';
import { GameStorage } from '../storage/gameStorage.js';
import { createCoachToolRegistry } from '../tools/coachTools.js';
import { CoreToolScheduler } from '../tools/registry.js';
import { GameTree } from './gameTree.js';
import { validateInitialBoard } from './rules.js';
import { GameSessionManager, SessionError } from './sessionManager.js';

const FIXTURES_DIR = path.resolve(process.cwd(), 'fixtures/katago');

describe('M2.1: InitialBoard, Scheme B Study Whiteboard & Ownership Heatmap', () => {
  let tmpDir: string;
  let storage: GameStorage;
  let engine: MockKataGoEngine;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'katago-coach-m21-'));
    storage = new GameStorage(tmpDir);
    engine = new MockKataGoEngine({ fixturesDir: FIXTURES_DIR });
  });

  afterEach(async () => {
    await engine.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('validates initialStones and rejects zero-liberty stones deterministically', () => {
    // Surrounded Black stone A9 with White at B9 and A8 -> 0 liberties
    const invalid = validateInitialBoard(9, [
      { player: 'B', coord: 'A9' },
      { player: 'W', coord: 'B9' },
      { player: 'W', coord: 'A8' }
    ]);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.reason).toBe('ZERO_LIBERTY_GROUP');
      expect(invalid.invalidCoords).toEqual(['A9']);
    }

    const tree = new GameTree(9, {
      initialStones: [
        { player: 'B', coord: 'C3' },
        { player: 'W', coord: 'G7' }
      ],
      initialPlayer: 'W'
    });
    expect(tree.initialStones).toHaveLength(2);
    expect(tree.initialPlayer).toBe('W');
    expect(tree.nextPlayer).toBe('W');
    const moveRes = tree.playMove('E5');
    expect(moveRes.ok).toBe(true);
    expect(tree.nextPlayer).toBe('B');
  });

  it('suspends unsaved match in Scheme B, allows ephemeral study editing/exploration, and restores losslessly', async () => {
    const session = new GameSessionManager({
      storage,
      katagoEngine: engine,
      boardSize: 9,
      userColor: 'B'
    });

    // Play 1 user turn (+ AI reply -> turn 2) in match mode, unsaved
    await session.userPlayMove('E5');
    const beforeSuspend = session.getSnapshot();
    expect(beforeSuspend.turn).toBe(2);
    expect(beforeSuspend.hasUnsavedChanges).toBe(true);

    // Enter study whiteboard without triggering UNSAVED_CHANGES error
    const studySnap = session.enterStudyMode({ copyFromMatch: false, boardSize: 9 });
    expect(studySnap.workspaceMode).toBe('study');
    expect(studySnap.hasUnsavedChanges).toBe(false);
    expect(studySnap.suspendedMatch).toEqual({
      gameId: beforeSuspend.gameId,
      boardSize: 9,
      turn: 2,
      hasUnsavedChanges: true
    });
    expect(studySnap.controlState).toBe('FREE_STUDY');
    expect(studySnap.permissions.canEditBoard).toBe(true);

    // Place static stones in setup mode (no AI response)
    session.studyEditStone('D4', 'B');
    session.studyEditStone('F6', 'W');
    const afterSetup = session.getSnapshot();
    expect(afterSetup.initialStones).toHaveLength(2);
    expect(afterSetup.turn).toBe(0);

    // Switch to explore mode and play alternating B + W moves without AI replying
    session.studySetSubMode('explore');
    const s1 = await session.userPlayMove('E5');
    expect(s1.turn).toBe(1);
    expect(s1.nextPlayer).toBe('W');
    expect(s1.controlState).toBe('FREE_STUDY');

    const s2 = await session.userPlayMove('D5');
    expect(s2.turn).toBe(2);
    expect(s2.nextPlayer).toBe('B');

    // Undo in study rolls back 1 ply
    const sUndo = session.userUndo();
    expect(sUndo.turn).toBe(1);

    // Return to match -> discards study cleanly and restores exact match state
    const restored = session.returnToMatch();
    expect(restored.workspaceMode).toBe('match');
    expect(restored.suspendedMatch).toBeNull();
    expect(restored.turn).toBe(2);
    expect(restored.hasUnsavedChanges).toBe(true);
    expect(restored.gameId).toBe(beforeSuspend.gameId);
  });

  it('guards unsaved suspended match when starting a new match from study whiteboard', async () => {
    const session = new GameSessionManager({
      storage,
      katagoEngine: engine,
      boardSize: 9,
      userColor: 'B'
    });

    await session.userPlayMove('E5');
    session.enterStudyMode({ copyFromMatch: true });
    session.studyEditStone('C3', 'B');

    // Without forceDiscardUnsaved, must throw UNSAVED_CHANGES
    await expect(
      session.startMatchFromStudy({ userColor: 'B', komi: 0 })
    ).rejects.toThrow(SessionError);

    // Save suspended match first, then start match from study cleanly
    await session.saveGame();
    const started = await session.startMatchFromStudy({ userColor: 'B', komi: 0 });
    expect(started.workspaceMode).toBe('match');
    expect(started.suspendedMatch).toBeNull();
    expect(started.komi).toBe(0);
    expect(started.initialStones.length).toBeGreaterThanOrEqual(3);
    expect(started.turn).toBe(0);

    // Save and reload match with initialStones intact
    const saved = await session.saveGame();
    expect(saved.initialStones?.length).toBe(started.initialStones.length);
    const reloaded = await session.loadGame(saved.meta.gameId, true);
    expect(reloaded.initialStones.length).toBe(started.initialStones.length);
  });

  it('toggles ownership heatmap and detects dead stones accurately from real fixture 03', async () => {
    const raw = JSON.parse(
      await readFile(path.join(FIXTURES_DIR, '03_dead_group_ownership.json'), 'utf8')
    ) as {
      request: {
        boardXSize: 9 | 13 | 19;
        initialStones: Array<['B' | 'W', string]>;
        initialPlayer: 'B' | 'W';
        moves: Array<['B' | 'W', string]>;
        komi: number;
      };
    };

    const session = new GameSessionManager({
      storage,
      katagoEngine: engine,
      boardSize: raw.request.boardXSize,
      komi: raw.request.komi
    });

    // Load fixture 03 initialStones directly onto the study whiteboard
    session.studySetupPosition({
      boardSize: raw.request.boardXSize,
      initialStones: raw.request.initialStones.map(([player, coord]) => ({ player, coord })),
      initialPlayer: raw.request.initialPlayer,
      komi: raw.request.komi,
      subMode: 'explore'
    });

    const { snapshot, report } = await session.toggleHeatmap(true);
    expect(snapshot.heatmap?.enabled).toBe(true);
    expect(snapshot.heatmap?.ownership).toHaveLength(19 * 19);
    const deadCoords = snapshot.heatmap?.deadStones.map((d) => d.coord).sort();
    expect(deadCoords).toEqual(['B2', 'C2', 'C3', 'D2']);
    expect(report?.zones).toHaveLength(9);
    expect(report?.deadStones.map((d) => d.coord).sort()).toEqual(['B2', 'C2', 'C3', 'D2']);

    // Returning to match must NOT leak study's heatmap state into match
    const matchSnap = session.returnToMatch();
    expect(matchSnap.heatmap).toBeNull();
  });

  it('migrates match user prompt to ephemeral study chat when Agent calls load_concept_demo', async () => {
    const session = new GameSessionManager({
      storage,
      katagoEngine: engine,
      boardSize: 9,
      userColor: 'B'
    });
    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);

    let callCount = 0;
    const fakeLlm: LlmClient = {
      generate: async (): Promise<LlmGenerateResponse> => {
        callCount++;
        if (callCount === 1) {
          return {
            text: '',
            functionCalls: [{ name: 'load_concept_demo', args: { conceptId: 'ladder' } }],
            rawParts: [{ functionCall: { name: 'load_concept_demo', args: { conceptId: 'ladder' } } }]
          };
        }
        return {
          text: '已在白板上为你摆好“征子”演示图形，你可以点击下方变化图步进观看。',
          functionCalls: [],
          rawParts: [{ text: '已在白板上为你摆好“征子”演示图形，你可以点击下方变化图步进观看。' }]
        };
      }
    };

    const agent = new CoachAgent({
      session,
      katagoEngine: engine,
      registry,
      scheduler,
      llmClient: fakeLlm
    });

    await agent.handleUserMessage('老师，演示一下什么是征子');

    const studySnap = session.getSnapshot();
    expect(studySnap.workspaceMode).toBe('study');
    expect(studySnap.studyState?.conceptId).toBe('ladder');
    expect(studySnap.chatMessages).toHaveLength(2);
    expect(studySnap.chatMessages[1].variations).toHaveLength(1);
    expect(studySnap.chatMessages[1].choices?.some((c) => c.action === 'return_to_match')).toBe(true);

    // Return to match -> match chat was NOT polluted and hasUnsavedChanges remains false!
    const matchSnap = session.returnToMatch();
    expect(matchSnap.workspaceMode).toBe('match');
    expect(matchSnap.chatMessages).toHaveLength(0);
    expect(matchSnap.hasUnsavedChanges).toBe(false);
  });
});
