import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ServerMessage } from '@katago-coach/shared';
import { createServer, type ServerBundle } from './app.js';

function createWsClient(url: string) {
  const ws = new WebSocket(url);
  const queue: ServerMessage[] = [];
  const waiters: Array<(msg: ServerMessage) => void> = [];

  ws.on('message', (data) => {
    const parsed = JSON.parse(data.toString('utf8')) as ServerMessage;
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else queue.push(parsed);
  });

  const openPromise = new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  const nextMessage = (predicate?: (m: ServerMessage) => boolean): Promise<ServerMessage> => {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('WS message timeout')), 3000);
      const tryNext = () => {
        if (queue.length > 0) {
          const item = queue.shift()!;
          if (!predicate || predicate(item)) {
            clearTimeout(timeout);
            resolve(item);
            return;
          }
          tryNext();
          return;
        }
        waiters.push((item) => {
          if (!predicate || predicate(item)) {
            clearTimeout(timeout);
            resolve(item);
          } else {
            tryNext();
          }
        });
      };
      tryNext();
    });
  };

  return { ws, openPromise, nextMessage };
}

describe('Server WebSocket integration', () => {
  let tempDir: string;
  let bundle: ServerBundle;
  let wsUrl: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'katago-coach-server-test-'));
    bundle = await createServer({ gamesDir: tempDir });
    const address = await bundle.app.listen({ port: 0, host: '127.0.0.1' });
    wsUrl = address.replace(/^http/, 'ws') + '/ws';
  });

  afterEach(async () => {
    await bundle.app.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('syncs state, enforces board lock during chat, and supports save/new/load over WS', async () => {
    const client = createWsClient(wsUrl);
    await client.openPromise;

    // 1. Initial STATE_SYNC
    const initMsg = await client.nextMessage((m) => m.type === 'STATE_SYNC');
    expect(initMsg.type).toBe('STATE_SYNC');
    if (initMsg.type === 'STATE_SYNC') {
      expect(initMsg.state.turn).toBe(0);
      expect(initMsg.state.permissions.canPlayMove).toBe(true);
    }

    // 2. Play move -> AI responds -> turn reaches 2
    client.ws.send(JSON.stringify({ type: 'USER_PLAY_MOVE', coord: 'D4' }));
    const afterPlay = await client.nextMessage(
      (m) => m.type === 'STATE_SYNC' && m.state.turn === 2 && m.state.controlState === 'USER_PLAYING'
    );
    expect(afterPlay.type).toBe('STATE_SYNC');

    // 3. Send chat message -> auto-unlocks back to USER_PLAYING after Agent finishes replying
    client.ws.send(JSON.stringify({ type: 'USER_CHAT_MESSAGE', text: '这步棋怎么样？' }));
    const afterChat = await client.nextMessage(
      (m) =>
        m.type === 'STATE_SYNC' &&
        m.state.controlState === 'USER_PLAYING' &&
        m.state.chatMessages.length === 2
    );
    if (afterChat.type === 'STATE_SYNC') {
      expect(afterChat.state.permissions.canPlayMove).toBe(true);
    }

    // 4. Slash command /next directly advances match via KataGo without locking or calling LLM
    client.ws.send(JSON.stringify({ type: 'USER_CHAT_MESSAGE', text: '/next' }));
    const afterNext = await client.nextMessage(
      (m) =>
        m.type === 'STATE_SYNC' &&
        m.state.turn === 4 &&
        m.state.controlState === 'USER_PLAYING' &&
        m.state.chatMessages.length === 4
    );
    expect(afterNext.type).toBe('STATE_SYNC');

    // 4b. Editor BoardSelection syncs and normalizes group IDs over WS
    client.ws.send(
      JSON.stringify({
        type: 'USER_UPDATE_SELECTION',
        selection: {
          targetGroupCoords: ['D4'],
          targetGroupIds: [],
          allowedPoints: ['C4', 'D4', 'E4'],
          assumedSafeGroupIds: [],
          assumedSafeCoords: [],
          patchStones: []
        }
      })
    );
    const afterSel = await client.nextMessage(
      (m) => m.type === 'STATE_SYNC' && m.state.boardSelection !== null
    );
    if (afterSel.type === 'STATE_SYNC') {
      expect(afterSel.state.boardSelection?.allowedPoints).toEqual(['C4', 'D4', 'E4']);
      expect(afterSel.state.boardSelection?.targetGroupIds.length).toBeGreaterThanOrEqual(1);
    }
    client.ws.send(JSON.stringify({ type: 'USER_UPDATE_SELECTION', selection: null }));
    await client.nextMessage(
      (m) => m.type === 'STATE_SYNC' && m.state.boardSelection === null
    );

    // 5. Save game -> SAVE_SUCCESS
    client.ws.send(JSON.stringify({ type: 'USER_SAVE_GAME' }));
    const saveMsg = await client.nextMessage((m) => m.type === 'SAVE_SUCCESS');
    expect(saveMsg.type).toBe('SAVE_SUCCESS');
    const savedGameId = saveMsg.type === 'SAVE_SUCCESS' ? saveMsg.gameId : '';

    // 6. New game succeeds directly because hasUnsavedChanges is now false
    client.ws.send(JSON.stringify({ type: 'USER_NEW_GAME', boardSize: 13, userColor: 'B' }));
    const newGameSync = await client.nextMessage(
      (m) => m.type === 'STATE_SYNC' && m.state.boardSize === 13 && m.state.turn === 0
    );
    if (newGameSync.type === 'STATE_SYNC') {
      expect(newGameSync.state.chatMessages).toHaveLength(0);
    }

    // 7. List & load saved game restores board + chat
    client.ws.send(JSON.stringify({ type: 'USER_LIST_GAMES' }));
    const listMsg = await client.nextMessage((m) => m.type === 'GAMES_LIST');
    expect(listMsg.type).toBe('GAMES_LIST');
    if (listMsg.type === 'GAMES_LIST') {
      expect(listMsg.games).toHaveLength(1);
    }

    client.ws.send(JSON.stringify({ type: 'USER_LOAD_GAME', gameId: savedGameId }));
    const loadedSync = await client.nextMessage(
      (m) => m.type === 'STATE_SYNC' && m.state.gameId === savedGameId
    );
    if (loadedSync.type === 'STATE_SYNC') {
      expect(loadedSync.state.turn).toBe(4);
      expect(loadedSync.state.chatMessages).toHaveLength(4);
    }

    client.ws.close();
  });

  it('supports Scheme B study whiteboard, basic_shape pattern demos, heatmap toggle, and lossless return to match over WS', async () => {
    const basicRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/patterns?category=basic_shape&q=%E5%80%92%E6%89%91'
    });
    expect(basicRes.statusCode).toBe(200);
    const basicJson = basicRes.json() as { total: number; items: Array<{ id: string; board_size: number }> };
    expect(basicJson.total).toBeGreaterThanOrEqual(1);
    const snapbackPatternId = basicJson.items[0].id;
    expect(basicJson.items[0].board_size).toBe(9);

    const client = createWsClient(wsUrl);
    await client.openPromise;

    await client.nextMessage((m) => m.type === 'STATE_SYNC');

    // Play 1 turn in match (unsaved)
    client.ws.send(JSON.stringify({ type: 'USER_PLAY_MOVE', coord: 'E5' }));
    await client.nextMessage(
      (m) => m.type === 'STATE_SYNC' && m.state.turn === 2 && m.state.controlState === 'USER_PLAYING'
    );

    // Enter study whiteboard (suspends match)
    client.ws.send(JSON.stringify({ type: 'USER_ENTER_STUDY', copyFromMatch: false }));
    const studySync = await client.nextMessage(
      (m) => m.type === 'STATE_SYNC' && m.state.workspaceMode === 'study'
    );
    if (studySync.type === 'STATE_SYNC') {
      expect(studySync.state.suspendedMatch?.turn).toBe(2);
      expect(studySync.state.suspendedMatch?.hasUnsavedChanges).toBe(true);
      expect(studySync.state.hasUnsavedChanges).toBe(false);
    }

    // Load merged 9x9 snapback pattern + toggle ownership heatmap
    client.ws.send(JSON.stringify({ type: 'USER_STUDY_LOAD_PATTERN', patternId: snapbackPatternId }));
    const patternSync = await client.nextMessage(
      (m) => m.type === 'STATE_SYNC' && m.state.studyState?.activePattern?.id === snapbackPatternId
    );
    expect(patternSync.type).toBe('STATE_SYNC');

    client.ws.send(JSON.stringify({ type: 'USER_TOGGLE_HEATMAP', enabled: true }));
    const heatmapSync = await client.nextMessage(
      (m) =>
        m.type === 'STATE_SYNC' &&
        m.state.heatmap?.enabled === true &&
        m.state.heatmap.ownership.length === 81
    );
    expect(heatmapSync.type).toBe('STATE_SYNC');

    // Return to match -> exact match state restored
    client.ws.send(JSON.stringify({ type: 'USER_RETURN_TO_MATCH' }));
    const backSync = await client.nextMessage(
      (m) => m.type === 'STATE_SYNC' && m.state.workspaceMode === 'match'
    );
    if (backSync.type === 'STATE_SYNC') {
      expect(backSync.state.turn).toBe(2);
      expect(backSync.state.hasUnsavedChanges).toBe(true);
    }

    client.ws.close();
  });

  it('checks Colab preflight before deploying and switches backend on success', async () => {
    let checkReady = false;
    let deployCalls = 0;
    let stopCalls = 0;

    const customBundle = await createServer({
      gamesDir: tempDir,
      fixturesDir: path.resolve(process.cwd(), 'fixtures/katago'),
      colabOps: {
        checkEnv: async () =>
          checkReady
            ? {
                cliInstalled: true,
                cliPath: '/usr/bin/colab',
                authorized: true,
                sessionActive: deployCalls > stopCalls,
                ready: true,
                message: '环境已满足'
              }
            : {
                cliInstalled: true,
                cliPath: '/usr/bin/colab',
                authorized: false,
                sessionActive: false,
                ready: false,
                message: 'colab CLI 尚未授权'
              },
        checkHealth: async (url) => ({
          healthy: url.includes('test-tunnel') && deployCalls > stopCalls,
          model: 'kata1-b18c384nbt.bin.gz',
          hasHumanModel: true
        }),
        deploy: async () => {
          deployCalls += 1;
          return {
            tunnelUrl: 'https://test-tunnel.trycloudflare.com',
            output: 'TUNNEL_URL=https://test-tunnel.trycloudflare.com'
          };
        },
        getSessionUrl: async () =>
          deployCalls > stopCalls ? 'https://colab.research.google.com/notebooks/empty.ipynb#test' : null,
        keepalive: async () => true,
        stop: async () => {
          stopCalls += 1;
          return { stopped: true, output: 'Stopped session katago-gpu' };
        }
      }
    });

    try {
      // 1. Check fails when not authorized
      const checkRes1 = await customBundle.app.inject({ method: 'GET', url: '/api/katago/colab/check' });
      expect(checkRes1.statusCode).toBe(200);
      expect(checkRes1.json()).toMatchObject({ cliInstalled: true, authorized: false, ready: false });

      // 2. Deploy blocked when preflight fails
      const deployRes1 = await customBundle.app.inject({ method: 'POST', url: '/api/katago/colab/deploy' });
      expect(deployRes1.statusCode).toBe(400);
      expect(deployCalls).toBe(0);

      // 3. Once authorized, deploy succeeds and switches backend to colab
      checkReady = true;
      const deployRes2 = await customBundle.app.inject({ method: 'POST', url: '/api/katago/colab/deploy' });
      expect(deployRes2.statusCode).toBe(200);
      expect(deployCalls).toBe(1);
      expect(deployRes2.json()).toMatchObject({
        ok: true,
        mode: 'colab',
        remoteUrl: 'https://test-tunnel.trycloudflare.com'
      });

      const statusRes = await customBundle.app.inject({ method: 'GET', url: '/api/katago/backend' });
      expect(statusRes.statusCode).toBe(200);
      expect(statusRes.json()).toMatchObject({
        mode: 'colab',
        colab: {
          remoteUrl: 'https://test-tunnel.trycloudflare.com',
          colabUrl: 'https://colab.research.google.com/notebooks/empty.ipynb#test',
          healthy: true,
          keepaliveActive: true
        }
      });

      // 4. Stop Colab session releases VM, disables keepalive, clears remoteUrl, and falls back safely
      const stopRes = await customBundle.app.inject({ method: 'POST', url: '/api/katago/colab/stop' });
      expect(stopRes.statusCode).toBe(200);
      expect(stopCalls).toBe(1);
      expect(stopRes.json()).toMatchObject({ ok: true, mode: 'mock' });

      const statusAfterStop = await customBundle.app.inject({ method: 'GET', url: '/api/katago/backend' });
      expect(statusAfterStop.statusCode).toBe(200);
      expect(statusAfterStop.json()).toMatchObject({
        mode: 'mock',
        colab: {
          remoteUrl: '',
          healthy: false,
          keepaliveActive: false
        }
      });
    } finally {
      await customBundle.app.close();
    }
  });

  it('serves Pattern Library HTTP search/summary and loads a pattern onto whiteboard over WS', async () => {
    const summaryRes = await bundle.app.inject({ method: 'GET', url: '/api/patterns/summary' });
    expect(summaryRes.statusCode).toBe(200);
    const summary = summaryRes.json() as { loaded: boolean; total: number };
    expect(summary.loaded).toBe(true);
    expect(summary.total).toBeGreaterThan(1000);

    const searchRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/patterns?category=tsumego&difficulty=10k&limit=3'
    });
    expect(searchRes.statusCode).toBe(200);
    const searchJson = searchRes.json() as {
      total: number;
      items: Array<{ id: string; name: string; clean_sgf?: string }>;
    };
    expect(searchJson.total).toBeGreaterThan(0);
    expect(searchJson.items).toHaveLength(3);
    expect(searchJson.items[0].clean_sgf).toBeUndefined();

    const targetId = searchJson.items[0].id;
    const client = createWsClient(wsUrl);
    await client.openPromise;
    await client.nextMessage((m) => m.type === 'STATE_SYNC');

    client.ws.send(JSON.stringify({ type: 'USER_STUDY_LOAD_PATTERN', patternId: targetId }));
    const loadedSync = await client.nextMessage(
      (m) =>
        m.type === 'STATE_SYNC' &&
        m.state.workspaceMode === 'study' &&
        m.state.studyState?.activePattern?.id === targetId
    );
    expect(loadedSync.type).toBe('STATE_SYNC');
    if (loadedSync.type === 'STATE_SYNC') {
      expect(loadedSync.state.studyState?.activePattern?.name).toBe(searchJson.items[0].name);
      expect(loadedSync.state.studyState?.sgfMeta).toBeDefined();
      expect(loadedSync.state.initialStones.length).toBeGreaterThan(0);
    }

    client.ws.close();
  });
});
