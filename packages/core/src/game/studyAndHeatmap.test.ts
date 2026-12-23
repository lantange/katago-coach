import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CoachAgent } from '../agent/coachAgent.js';
import type { LlmClient, LlmGenerateResponse } from '../agent/geminiClient.js';
import { MockKataGoEngine } from '../katago/mockEngine.js';
import { PatternLibrary } from '../patterns/patternLibrary.js';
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

  it('clones match GameTree into study explore mode so undo works across match moves and setup freezes as before', async () => {
    const session = new GameSessionManager({
      storage,
      katagoEngine: engine,
      boardSize: 9,
      userColor: 'B'
    });

    await session.userPlayMove('E5'); // turn 1 (B) + AI turn 2 (W)
    const matchSnap = session.getSnapshot();
    expect(matchSnap.turn).toBe(2);

    const studySnap = session.enterStudyMode({ copyFromMatch: true });
    expect(studySnap.studyState?.subMode).toBe('explore');
    expect(studySnap.turn).toBe(2);
    expect(studySnap.permissions.canUndo).toBe(true);
    expect(studySnap.permissions.canRedo).toBe(false);
    expect(studySnap.lastMove?.coord).toBe(matchSnap.lastMove?.coord);

    // Play a trial move in study, then undo all the way back past the copied match moves
    const s3 = await session.userPlayMove('C3');
    expect(s3.turn).toBe(3);

    const u1 = session.userUndo();
    expect(u1.turn).toBe(2);
    expect(u1.permissions.canRedo).toBe(true);
    const u2 = session.userUndo();
    expect(u2.turn).toBe(1);
    expect(u2.lastMove?.coord).toBe('E5');
    expect(u2.permissions.canRedo).toBe(true);

    // Redo brings back the undone moves step by step
    const r1 = session.userRedo();
    expect(r1.turn).toBe(2);
    expect(r1.lastMove?.coord).toBe(matchSnap.lastMove?.coord);
    expect(r1.permissions.canRedo).toBe(true);

    const r2 = session.userRedo();
    expect(r2.turn).toBe(3);
    expect(r2.lastMove?.coord).toBe('C3');
    expect(r2.permissions.canRedo).toBe(false);

    // Undo and play a different branch clears redo history
    session.userUndo();
    expect(session.getPermissions().canRedo).toBe(true);
    const branchSnap = await session.userPlayMove('G7');
    expect(branchSnap.turn).toBe(3);
    expect(branchSnap.permissions.canRedo).toBe(false);

    // Reset to base preserves moves in redo stack so user can step forward again
    const resetSnap = session.studyResetToBase();
    expect(resetSnap.turn).toBe(0);
    expect(resetSnap.permissions.canRedo).toBe(true);
    const afterResetRedo = session.userRedo();
    expect(afterResetRedo.turn).toBe(1);
    expect(afterResetRedo.lastMove?.coord).toBe('E5');

    // Switching from explore to setup freezes current board into initialStones with turn 0 and clears redo
    const setupSnap = session.studySetSubMode('setup');
    expect(setupSnap.studyState?.subMode).toBe('setup');
    expect(setupSnap.turn).toBe(0);
    expect(setupSnap.lastMove).toBeNull();
    expect(setupSnap.initialStones).toHaveLength(1);
    expect(setupSnap.permissions.canRedo).toBe(false);

    // Original suspended match remains untouched
    const restored = session.returnToMatch();
    expect(restored.turn).toBe(2);
    expect(restored.lastMove?.coord).toBe(matchSnap.lastMove?.coord);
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

  it('migrates match user prompt to ephemeral study chat when Agent calls edit_whiteboard(load_pattern) and auto-unlocks', async () => {
    const session = new GameSessionManager({
      storage,
      katagoEngine: engine,
      boardSize: 9,
      userColor: 'B'
    });
    const patternLibrary = PatternLibrary.fromRecords([
      {
        id: 'sgf_ladder_demo',
        source_path: '01-basic-concepts/ladder.sgf',
        category: 'basic_shape',
        name: '基础概念：征子（扭羊头）',
        purpose: '连续从左右两侧交替打吃吃掉对方。',
        tags: ['基础棋形', '征子', '入门'],
        difficulty_hint: '25k-20k',
        board_size: 9,
        initial_player: 'B',
        region: 'bottom_left_corner',
        region_type: 'corner_only',
        has_marks: true,
        mark_labels: [],
        confidence: 'high',
        teaching_points: '黑棋从 D3 打吃开始交替叫吃。',
        clean_sgf:
          '(;GM[1]FF[4]CA[UTF-8]SZ[9]KM[0]GN[征子]PL[B]AB[bg][ch][bf]AW[cg]C[征子];B[dg]C[黑 D3 启动征子];W[cf];B[ce];W[df])'
      }
    ]);
    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);

    let callCount = 0;
    const fakeLlm: LlmClient = {
      generate: async (): Promise<LlmGenerateResponse> => {
        callCount++;
        if (callCount === 1) {
          return {
            text: '',
            functionCalls: [
              { name: 'read_go_pattern', args: { patternId: 'sgf_ladder_demo' } }
            ],
            rawParts: [
              { functionCall: { name: 'read_go_pattern', args: { patternId: 'sgf_ladder_demo' } } }
            ]
          };
        }
        if (callCount === 2) {
          return {
            text: '',
            functionCalls: [
              {
                name: 'edit_whiteboard',
                args: { operation: 'load_pattern', patternId: 'sgf_ladder_demo' }
              }
            ],
            rawParts: [
              {
                functionCall: {
                  name: 'edit_whiteboard',
                  args: { operation: 'load_pattern', patternId: 'sgf_ladder_demo' }
                }
              }
            ]
          };
        }
        return {
          text: '已在白板上为你摆好“征子”演示图形，你可以用下方打谱条步进观看。',
          functionCalls: [],
          rawParts: [{ text: '已在白板上为你摆好“征子”演示图形，你可以用下方打谱条步进观看。' }]
        };
      }
    };

    const agent = new CoachAgent({
      session,
      katagoEngine: engine,
      patternLibrary,
      registry,
      scheduler,
      llmClient: fakeLlm
    });

    await agent.handleUserMessage('老师，演示一下什么是征子');

    const studySnap = session.getSnapshot();
    expect(studySnap.workspaceMode).toBe('study');
    expect(studySnap.controlState).toBe('FREE_STUDY');
    expect(studySnap.studyState?.activePattern?.id).toBe('sgf_ladder_demo');
    expect(studySnap.chatMessages).toHaveLength(2);
    expect(studySnap.chatMessages[1].choices?.some((c) => c.action === 'return_to_match')).toBe(true);

    // Return to match -> match chat was NOT polluted and hasUnsavedChanges remains false!
    const matchSnap = session.returnToMatch();
    expect(matchSnap.workspaceMode).toBe('match');
    expect(matchSnap.chatMessages).toHaveLength(0);
    expect(matchSnap.hasUnsavedChanges).toBe(false);
  });

  it('predicts continuation sequence without mutating board in match and study explore modes, supports custom visits & cache, and rejects setup mode', async () => {
    const session = new GameSessionManager({
      storage,
      katagoEngine: engine,
      boardSize: 9,
      userColor: 'B'
    });

    // 1. Match mode prediction with default visits (50)
    const matchPred1 = await session.predictMoveContinuation({
      requestId: 'req-1',
      coord: 'E5'
    });
    expect(matchPred1.requestId).toBe('req-1');
    expect(matchPred1.coord).toBe('E5');
    expect(matchPred1.visits).toBe(50);
    expect(matchPred1.cached).toBe(false);
    expect(matchPred1.moves.length).toBeGreaterThanOrEqual(2);
    expect(matchPred1.moves[0]).toEqual({ player: 'B', coord: 'E5' });
    expect(matchPred1.moves[1].player).toBe('W');
    // Match state must NOT be mutated
    expect(session.getSnapshot().turn).toBe(0);
    expect(session.getSnapshot().hasUnsavedChanges).toBe(false);

    // 2. Cache hit for same position + coord + visits
    const matchPred2 = await session.predictMoveContinuation({
      requestId: 'req-2',
      coord: 'E5',
      maxVisits: 50
    });
    expect(matchPred2.cached).toBe(true);
    expect(matchPred2.moves).toEqual(matchPred1.moves);

    // 3. Different visits value bypasses old visits cache and respects custom visits
    const matchPredCustom = await session.predictMoveContinuation({
      requestId: 'req-3',
      coord: 'E5',
      maxVisits: 120
    });
    expect(matchPredCustom.cached).toBe(false);
    expect(matchPredCustom.visits).toBe(120);

    // 4. Study setup mode must reject prediction
    session.enterStudyMode({ copyFromMatch: false, boardSize: 9 });
    expect(session.getSnapshot().studyState?.subMode).toBe('setup');
    await expect(
      session.predictMoveContinuation({ requestId: 'req-setup', coord: 'E5' })
    ).rejects.toThrow(SessionError);

    // 5. Study explore mode supports prediction without mutating study tree
    session.studySetSubMode('explore');
    const studyPred = await session.predictMoveContinuation({
      requestId: 'req-study',
      coord: 'D4',
      maxVisits: 80
    });
    expect(studyPred.coord).toBe('D4');
    expect(studyPred.visits).toBe(80);
    expect(studyPred.moves[0]).toEqual({ player: 'B', coord: 'D4' });
    expect(session.getSnapshot().turn).toBe(0);
  });

  it('tracks zeroLibertyCoords in study setup and removes them cleanly on one-click cleanup', async () => {
    const session = new GameSessionManager({
      storage,
      katagoEngine: engine,
      boardSize: 9
    });

    session.enterStudyMode({ copyFromMatch: false, boardSize: 9 });
    // Create a surrounded Black stone at A9 (0 liberties) and an alive Black stone at E5
    session.studyEditStone('A9', 'B');
    session.studyEditStone('B9', 'W');
    session.studyEditStone('A8', 'W');
    session.studyEditStone('E5', 'B');

    const setupSnap = session.getSnapshot();
    expect(setupSnap.studyState?.subMode).toBe('setup');
    expect(setupSnap.studyState?.zeroLibertyCoords).toEqual(['A9']);

    // Direct switch to explore must still reject
    expect(() => session.studySetSubMode('explore')).toThrow(SessionError);

    // One-click cleanup removes A9 and switches cleanly into explore mode
    const cleanedSnap = session.studyRemoveZeroLibertyStones({ switchToExplore: true });
    expect(cleanedSnap.studyState?.subMode).toBe('explore');
    expect(cleanedSnap.studyState?.zeroLibertyCoords).toEqual([]);
    expect(cleanedSnap.initialStones.map((s) => s.coord).sort()).toEqual(['A8', 'B9', 'E5']);

    // Can now play moves freely in explore mode (even back at A9)
    const afterPlay = await session.userPlayMove('C5');
    expect(afterPlay.turn).toBe(1);
  });
});
