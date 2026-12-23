import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { filterSlashCommands } from '@katago-coach/shared';
import { GameSessionManager } from '../game/sessionManager.js';
import { MockKataGoEngine } from '../katago/mockEngine.js';
import { GameStorage } from '../storage/gameStorage.js';
import { tryHandleSlashCommand } from './slashCommands.js';

describe('Deterministic slash command interceptor (/importsgf, /next, /trial, /help)', () => {
  let tmpDir: string;
  let storage: GameStorage;
  let engine: MockKataGoEngine;
  let session: GameSessionManager;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'katago-slash-test-'));
    storage = new GameStorage(tmpDir);
    engine = new MockKataGoEngine();
    session = new GameSessionManager({
      storage,
      katagoEngine: engine,
      boardSize: 9,
      userColor: 'B'
    });
  });

  afterEach(async () => {
    await engine.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('passes non-slash messages through untouched', async () => {
    const res = await tryHandleSlashCommand('这步棋怎么样？', session);
    expect(res).toEqual({ handled: false });
    expect(session.getSnapshot().chatMessages).toHaveLength(0);
  });

  it('handles /help and unknown slash commands without locking board', async () => {
    const helpRes = await tryHandleSlashCommand('/help', session);
    expect(helpRes.handled).toBe(true);
    if (helpRes.handled) {
      expect(helpRes.ok).toBe(true);
      expect(helpRes.reply).toContain('/importsgf');
      expect(helpRes.reply).toContain('/next');
    }
    expect(session.getSnapshot().controlState).toBe('USER_PLAYING');

    const unknownRes = await tryHandleSlashCommand('/foobar', session);
    expect(unknownRes.handled).toBe(true);
    if (unknownRes.handled) {
      expect(unknownRes.ok).toBe(false);
    }
  });

  it('imports SGF directly into study whiteboard via /importsgf', async () => {
    const res = await tryHandleSlashCommand(
      '/importsgf (;GM[1]FF[4]SZ[9]GN[测试谱];B[ee];W[dd])',
      session
    );
    expect(res.handled).toBe(true);
    if (res.handled) {
      expect(res.ok).toBe(true);
      expect(res.reply).toContain('测试谱');
    }
    const snap = session.getSnapshot();
    expect(snap.workspaceMode).toBe('study');
    expect(snap.controlState).toBe('FREE_STUDY');
    expect(snap.studyState?.sgfMeta?.totalSteps).toBe(2);
  });

  it('plays KataGo best move directly via /next in both match and study modes', async () => {
    // 1. Match mode: plays Black best move + AI responds with White -> turn 2, unlocked USER_PLAYING
    const matchRes = await tryHandleSlashCommand('/next', session);
    expect(matchRes.handled).toBe(true);
    if (matchRes.handled) {
      expect(matchRes.ok).toBe(true);
    }
    const afterMatch = session.getSnapshot();
    expect(afterMatch.turn).toBe(2);
    expect(afterMatch.controlState).toBe('USER_PLAYING');
    expect(afterMatch.permissions.canPlayMove).toBe(true);

    // 2. Study mode: plays 1 single ply for nextPlayer without triggering AI reply
    session.enterStudyMode({ copyFromMatch: false, boardSize: 9, subMode: 'explore' });
    const studyRes = await tryHandleSlashCommand('/next', session);
    expect(studyRes.handled).toBe(true);
    if (studyRes.handled) {
      expect(studyRes.ok).toBe(true);
    }
    const afterStudy = session.getSnapshot();
    expect(afterStudy.workspaceMode).toBe('study');
    expect(afterStudy.turn).toBe(1);
    expect(afterStudy.nextPlayer).toBe('W');
    expect(afterStudy.controlState).toBe('FREE_STUDY');
  });

  it('requires BoardSelection allowedPoints for /trial, starts exact local_trial when selected, and exits via /trial exit', async () => {
    // 1. Without selection -> clear helpful error message, stays in normal_play
    const noSelRes = await tryHandleSlashCommand('/trial', session);
    expect(noSelRes.handled).toBe(true);
    if (noSelRes.handled) {
      expect(noSelRes.ok).toBe(false);
      expect(noSelRes.reply).toContain('未找到选区');
    }
    expect(session.getSnapshot().boardMode).toBe('normal_play');

    // 2. Select exact allowedPoints via BoardSelection, then /trial starts local_trial directly!
    session.setBoardSelection({
      targetGroupCoords: [],
      targetGroupIds: [],
      allowedPoints: ['A9', 'B9', 'A8', 'B8', 'C8'],
      assumedSafeGroupIds: [],
      assumedSafeCoords: [],
      patchStones: []
    });
    const startRes = await tryHandleSlashCommand('/trial', session);
    expect(startRes.handled).toBe(true);
    if (startRes.handled) {
      expect(startRes.ok).toBe(true);
    }
    const trialSnap = session.getSnapshot();
    expect(trialSnap.boardMode).toBe('local_trial');
    expect(trialSnap.localTrialAllowedPoints).toEqual(['A8', 'A9', 'B8', 'B9', 'C8']);

    // Playing outside the exact allowedPoints (even inside bounding box: C9!) is rejected
    await expect(session.userPlayMove('C9')).rejects.toMatchObject({ code: 'ILLEGAL_MOVE' });

    // Playing inside allowedPoints succeeds
    await session.userPlayMove('B8');
    expect(session.getSnapshot().turn).toBe(2);

    const exitRes = await tryHandleSlashCommand('/trial exit', session);
    expect(exitRes.handled).toBe(true);
    if (exitRes.handled) {
      expect(exitRes.ok).toBe(true);
    }
    expect(session.getSnapshot().boardMode).toBe('normal_play');
    expect(session.getSnapshot().localTrialAllowedPoints).toBeNull();
    expect(session.getSnapshot().turn).toBe(0);
    expect(session.getSnapshot().controlState).toBe('USER_PLAYING');
  });

  it('filters slash commands cleanly for live input autocomplete', () => {
    expect(filterSlashCommands('hello')).toEqual([]);
    expect(filterSlashCommands('/').length).toBeGreaterThanOrEqual(4);
    expect(filterSlashCommands('/im').map((c) => c.name)).toEqual(['/importsgf']);
    expect(filterSlashCommands('/tr').map((c) => c.name)).toEqual(['/trial', '/trial exit']);
    // Closes popup once arguments are being typed for arg-taking commands
    expect(filterSlashCommands('/importsgf (;GM[1])')).toEqual([]);
  });
});
