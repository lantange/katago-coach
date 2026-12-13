import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GameStorage } from '../storage/gameStorage.js';
import { MockKataGoEngine } from '../katago/mockEngine.js';
import {
  GameSessionManager,
  SessionError,
  type AiMoveProvider
} from './sessionManager.js';

describe('GameSessionManager: state machine, locking, undo boundaries, save/load', () => {
  let tempDir: string;
  let storage: GameStorage;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'katago-coach-test-'));
    storage = new GameStorage(tempDir);
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('enforces undo boundary when user plays Black vs when AI plays Black first', async () => {
    const scriptedAi: AiMoveProvider = async ({ moves }) => {
      const replies = ['E5', 'D5', 'F5', 'E4'];
      return replies[moves.length % replies.length];
    };

    // Case 1: User plays Black
    const sessionB = new GameSessionManager({
      storage,
      boardSize: 9,
      userColor: 'B',
      aiMoveProvider: scriptedAi
    });
    expect(sessionB.getPermissions().canPlayMove).toBe(true);
    expect(sessionB.getPermissions().canUndo).toBe(false);

    await sessionB.userPlayMove('D4'); // B1 D4 -> AI W2
    expect(sessionB.getSnapshot().turn).toBe(2);
    expect(sessionB.getPermissions().canUndo).toBe(true);

    sessionB.userUndo();
    expect(sessionB.getSnapshot().turn).toBe(0);
    expect(sessionB.getPermissions().canUndo).toBe(false);

    // Case 2: AI plays Black first (User is White)
    const sessionW = new GameSessionManager({
      storage,
      boardSize: 9,
      userColor: 'W',
      aiMoveProvider: scriptedAi
    });
    await sessionW.startIfAiFirst();

    // After AI B1, it is user's turn, BUT user has not played any move yet -> MUST NOT allow undo!
    expect(sessionW.getSnapshot().turn).toBe(1);
    expect(sessionW.getSnapshot().nextPlayer).toBe('W');
    expect(sessionW.getPermissions().canPlayMove).toBe(true);
    expect(sessionW.getPermissions().canUndo).toBe(false);
    expect(() => sessionW.userUndo()).toThrow(SessionError);

    // After User W2 + AI B3 -> turn 3, now user CAN undo back to turn 1 (keeping AI B1)
    await sessionW.userPlayMove('C3');
    expect(sessionW.getSnapshot().turn).toBe(3);
    expect(sessionW.getPermissions().canUndo).toBe(true);

    sessionW.userUndo();
    expect(sessionW.getSnapshot().turn).toBe(1);
    expect(sessionW.getSnapshot().lastMove?.player).toBe('B');
    expect(sessionW.getPermissions().canUndo).toBe(false);
  });

  it('ends game automatically on consecutive double pass', async () => {
    const passAi: AiMoveProvider = async () => 'pass';
    const session = new GameSessionManager({
      storage,
      boardSize: 9,
      userColor: 'B',
      aiMoveProvider: passAi
    });

    const snap = await session.userPass();
    expect(snap.controlState).toBe('GAME_OVER');
    expect(snap.gameResult?.reason).toBe('double_pass');
    expect(snap.permissions.canPlayMove).toBe(false);
    expect(snap.permissions.canPass).toBe(false);
    expect(snap.permissions.canUndo).toBe(false);

    await expect(session.userPlayMove('D4')).rejects.toMatchObject({
      code: 'BOARD_LOCKED'
    });
  });

  it('strictly locks left board during AGENT_CONVERSATION and prevents half-turn unlock', async () => {
    const fixedAi: AiMoveProvider = async () => 'E5';
    const session = new GameSessionManager({
      storage,
      boardSize: 9,
      userColor: 'B',
      aiMoveProvider: fixedAi
    });

    // User asks teacher -> left board immediately locked
    session.enterAgentConversation('帮我下这一步');
    expect(session.getSnapshot().controlState).toBe('AGENT_CONVERSATION');
    expect(session.getPermissions().canPlayMove).toBe(false);
    expect(session.getPermissions().canPass).toBe(false);
    expect(session.getPermissions().canUndo).toBe(false);

    // Hard backend guard rejects board operations while locked
    await expect(session.userPlayMove('D4')).rejects.toMatchObject({
      code: 'BOARD_LOCKED'
    });
    await expect(session.userPass()).rejects.toMatchObject({
      code: 'BOARD_LOCKED'
    });

    // Teacher plays move on behalf of user (Black D4), now nextPlayer is White (half-turn)
    session.assistPlayMoveForUser('D4');
    session.appendAssistantMessage('我帮你下在了 D4', {
      choices: [
        { id: 'why', label: '为什么下这里？', action: 'continue_chat' },
        { id: 'continue', label: '让对手继续', action: 'let_ai_respond' }
      ]
    });

    // User ignores options and asks a follow-up question -> stays locked!
    session.enterAgentConversation('那如果我下在 C3 呢？');
    expect(session.getSnapshot().controlState).toBe('AGENT_CONVERSATION');
    expect(session.getPermissions().canPlayMove).toBe(false);

    // Attempting to release control blindly on a half-turn MUST fail!
    await expect(session.releaseBoardControl()).rejects.toMatchObject({
      code: 'BOARD_LOCKED'
    });

    // Releasing control via let_ai_play triggers White E5 and cleanly unlocks USER_PLAYING
    const released = await session.releaseBoardControl({ onPendingAiTurn: 'let_ai_play' });
    expect(released.controlState).toBe('USER_PLAYING');
    expect(released.turn).toBe(2);
    expect(released.nextPlayer).toBe('B');
    expect(released.permissions.canPlayMove).toBe(true);
  });

  it('supports undo_assisted_move when user rejects teacher assisted move', async () => {
    const session = new GameSessionManager({
      storage,
      boardSize: 9,
      userColor: 'B'
    });

    session.enterAgentConversation('帮我下这一步');
    session.assistPlayMoveForUser('D4');
    expect(session.getSnapshot().turn).toBe(1);

    const released = await session.releaseBoardControl({
      onPendingAiTurn: 'undo_assisted_move'
    });
    expect(released.controlState).toBe('USER_PLAYING');
    expect(released.turn).toBe(0);
    expect(released.nextPlayer).toBe('B');
    expect(released.permissions.canPlayMove).toBe(true);
  });

  it('tracks hasUnsavedChanges and enforces two-step save check on newGame and loadGame', async () => {
    const session = new GameSessionManager({
      storage,
      boardSize: 9,
      userColor: 'B'
    });

    // Empty fresh game -> not dirty -> newGame allowed directly
    expect(session.getSnapshot().hasUnsavedChanges).toBe(false);
    await session.newGame({ boardSize: 13, userColor: 'B' });
    expect(session.getSnapshot().boardSize).toBe(13);

    // Play a move and add chat -> dirty!
    await session.userPlayMove('D4');
    session.enterAgentConversation('这步怎么样？');
    session.appendAssistantMessage('这是一步很稳健的星位。');
    await session.releaseBoardControl();
    expect(session.getSnapshot().hasUnsavedChanges).toBe(true);

    // newGame without forceDiscardUnsaved MUST throw UNSAVED_CHANGES
    await expect(
      session.newGame({ boardSize: 9, userColor: 'B' })
    ).rejects.toMatchObject({ code: 'UNSAVED_CHANGES' });

    // Save -> clears hasUnsavedChanges, saves both moves & chatMessages
    const saved1 = await session.saveGame();
    expect(session.getSnapshot().hasUnsavedChanges).toBe(false);
    expect(saved1.moves).toHaveLength(2);
    expect(saved1.chatMessages).toHaveLength(2);

    // Saving again overwrites the same file (no duplicate entry)
    await session.saveGame();
    const list = await session.listSavedGames();
    expect(list).toHaveLength(1);
    expect(list[0].gameId).toBe(saved1.meta.gameId);

    // Now newGame succeeds directly and clears chatMessages
    const fresh = await session.newGame({ boardSize: 9, userColor: 'B' });
    expect(fresh.turn).toBe(0);
    expect(fresh.chatMessages).toHaveLength(0);
    expect(fresh.hasUnsavedChanges).toBe(false);

    // Load saved game -> restores board, moves, chatMessages, and allows continuing & undo!
    const loaded = await session.loadGame(saved1.meta.gameId);
    expect(loaded.boardSize).toBe(13);
    expect(loaded.turn).toBe(2);
    expect(loaded.chatMessages).toHaveLength(2);
    expect(loaded.permissions.canPlayMove).toBe(true);
    expect(loaded.permissions.canUndo).toBe(true);
  });

  it('discards stale in-flight AI move when newGame is triggered mid-thinking', async () => {
    let resolveDelayedMove!: (coord: string) => void;
    const delayedAi: AiMoveProvider = () =>
      new Promise((resolve) => {
        resolveDelayedMove = resolve;
      });

    const session = new GameSessionManager({
      storage,
      boardSize: 9,
      userColor: 'B',
      aiMoveProvider: delayedAi
    });

    // Start user move -> enters AI_THINKING and awaits delayedAi
    const pendingPlay = session.userPlayMove('D4');
    expect(session.getSnapshot().controlState).toBe('AI_THINKING');

    // User forces a new game while old AI is still thinking
    await session.newGame({
      boardSize: 9,
      userColor: 'B',
      forceDiscardUnsaved: true
    });
    expect(session.getSnapshot().turn).toBe(0);

    // Now old AI resolves -> MUST be ignored and not corrupt new game!
    resolveDelayedMove('E5');
    await pendingPlay;
    expect(session.getSnapshot().turn).toBe(0);
    expect(session.getSnapshot().controlState).toBe('USER_PLAYING');
  });

  it('integrates MockKataGoEngine for play, evaluation, local_trial sandbox & lossless exit', async () => {
    const engine = new MockKataGoEngine();
    const session = new GameSessionManager({
      storage,
      boardSize: 9,
      userColor: 'B',
      katagoEngine: engine
    });

    // Mainline move -> KataGo evaluates & responds
    const afterMain = await session.userPlayMove('E5');
    expect(afterMain.turn).toBe(2);
    expect(afterMain.evaluation).not.toBeNull();
    expect(afterMain.evaluation?.source).toBe('mock_fallback');

    // Enter local_trial locked to top-left 3x3 (A7-C9)
    const trialSnap = session.enterLocalTrial({
      minRow: 0,
      maxRow: 2,
      minCol: 0,
      maxCol: 2
    });
    expect(trialSnap.boardMode).toBe('local_trial');
    expect(trialSnap.localTrialBaseTurn).toBe(2);
    expect(trialSnap.permissions.canUndo).toBe(false); // cannot undo past baseTurn

    // Playing outside the box MUST be rejected
    await expect(session.userPlayMove('J1')).rejects.toMatchObject({
      code: 'ILLEGAL_MOVE'
    });

    // Playing inside the box succeeds and AI responds strictly inside the box!
    const afterTrialMove = await session.userPlayMove('B8');
    expect(afterTrialMove.turn).toBe(4);
    expect(afterTrialMove.permissions.canUndo).toBe(true);
    const aiReply = afterTrialMove.lastMove!.coord;
    expect(['A9', 'B9', 'C9', 'A8', 'B8', 'C8', 'A7', 'B7', 'C7']).toContain(aiReply);

    // Exiting local_trial losslessly restores exact mainline turn 2!
    const restored = session.exitLocalTrial();
    expect(restored.boardMode).toBe('normal_play');
    expect(restored.localRegion).toBeNull();
    expect(restored.localTrialBaseTurn).toBeNull();
    expect(restored.turn).toBe(2);
    expect(restored.permissions.canPlayMove).toBe(true);
  });

  it('supports dynamic mid-game opponentProfile switching, forwards humanSLProfile to KataGo, and persists on save/load', async () => {
    const innerEngine = new MockKataGoEngine();
    const seenRequests: Array<{ overrideSettings?: Record<string, unknown>; includePolicy?: boolean }> = [];
    const spyingEngine = {
      analyze: async (req: Parameters<MockKataGoEngine['analyze']>[0]) => {
        seenRequests.push({
          overrideSettings: req.overrideSettings,
          includePolicy: req.includePolicy
        });
        return innerEngine.analyze(req);
      },
      close: () => innerEngine.close()
    };

    const session = new GameSessionManager({
      storage,
      boardSize: 9,
      userColor: 'B',
      katagoEngine: spyingEngine,
      hasHumanModel: true
    });

    // Move 1: default superhuman => no humanSLProfile override
    await session.userPlayMove('E5');
    expect(seenRequests[0]?.overrideSettings).toBeUndefined();

    // Switch mid-game to rank_10k without restarting the game!
    const switched = session.setOpponentProfile('rank_10k');
    expect(switched.opponentProfile).toBe('rank_10k');
    expect(switched.turn).toBe(2);

    // Move 2: now sends humanSLProfile: 'rank_10k' + includePolicy: true
    await session.userPlayMove('D4');
    expect(seenRequests[1]?.overrideSettings).toEqual({ humanSLProfile: 'rank_10k' });
    expect(seenRequests[1]?.includePolicy).toBe(true);

    // Save & reload preserves opponentProfile
    const saved = await session.saveGame();
    expect(saved.meta.opponentProfile).toBe('rank_10k');

    await session.newGame({ boardSize: 9, userColor: 'B', opponentProfile: 'superhuman' });
    expect(session.getSnapshot().opponentProfile).toBe('superhuman');

    const loaded = await session.loadGame(saved.meta.gameId);
    expect(loaded.opponentProfile).toBe('rank_10k');
  });

  it('rejects human opponent profiles when hasHumanModel is false', () => {
    const session = new GameSessionManager({
      storage,
      boardSize: 9,
      userColor: 'B',
      hasHumanModel: false
    });

    expect(session.getSnapshot().opponentProfile).toBe('superhuman');
    expect(() => session.setOpponentProfile('rank_5k')).toThrow(SessionError);
  });
});
