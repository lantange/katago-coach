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

    // 3. Send chat message -> board locks in AGENT_CONVERSATION
    client.ws.send(JSON.stringify({ type: 'USER_CHAT_MESSAGE', text: '这步棋怎么样？' }));
    const lockedSync = await client.nextMessage(
      (m) =>
        m.type === 'STATE_SYNC' &&
        m.state.controlState === 'AGENT_CONVERSATION' &&
        m.state.chatMessages.length === 2
    );
    if (lockedSync.type === 'STATE_SYNC') {
      expect(lockedSync.state.permissions.canPlayMove).toBe(false);
    }

    // 4. Attempting to play a move while locked MUST return BOARD_LOCKED error
    client.ws.send(JSON.stringify({ type: 'USER_PLAY_MOVE', coord: 'C3' }));
    const lockErr = await client.nextMessage((m) => m.type === 'ERROR');
    expect(lockErr).toMatchObject({ type: 'ERROR', code: 'BOARD_LOCKED' });

    // 5. Clicking release_to_board choice unlocks board back to USER_PLAYING
    client.ws.send(JSON.stringify({ type: 'USER_SELECT_CHOICE', choiceId: 'release_to_board' }));
    const unlocked = await client.nextMessage(
      (m) => m.type === 'STATE_SYNC' && m.state.controlState === 'USER_PLAYING'
    );
    if (unlocked.type === 'STATE_SYNC') {
      expect(unlocked.state.permissions.canPlayMove).toBe(true);
    }

    // 6. Save game -> SAVE_SUCCESS
    client.ws.send(JSON.stringify({ type: 'USER_SAVE_GAME' }));
    const saveMsg = await client.nextMessage((m) => m.type === 'SAVE_SUCCESS');
    expect(saveMsg.type).toBe('SAVE_SUCCESS');
    const savedGameId = saveMsg.type === 'SAVE_SUCCESS' ? saveMsg.gameId : '';

    // 7. New game succeeds directly because hasUnsavedChanges is now false
    client.ws.send(JSON.stringify({ type: 'USER_NEW_GAME', boardSize: 13, userColor: 'B' }));
    const newGameSync = await client.nextMessage(
      (m) => m.type === 'STATE_SYNC' && m.state.boardSize === 13 && m.state.turn === 0
    );
    if (newGameSync.type === 'STATE_SYNC') {
      expect(newGameSync.state.chatMessages).toHaveLength(0);
    }

    // 8. List & load saved game restores board + chat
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
      expect(loadedSync.state.turn).toBe(2);
      expect(loadedSync.state.chatMessages).toHaveLength(2);
    }

    client.ws.close();
  });
});
