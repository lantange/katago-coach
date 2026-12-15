import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import {
  ClientMessageSchema,
  type BoardSize,
  type LocalRegion,
  type OpponentProfile,
  type ServerMessage,
  type StoneColor
} from '@katago-coach/shared';
import {
  buildKataGoAnalysisArgs,
  CoachAgent,
  CoreToolScheduler,
  createCoachToolRegistry,
  GameSessionManager,
  GameStorage,
  GeminiClient,
  listConceptDemos,
  MockKataGoEngine,
  RealKataGoEngine,
  SessionError,
  type CoachConfig,
  type KataGoEngine,
  type LlmClient
} from '@katago-coach/core';

export interface CreateServerOptions {
  gamesDir?: string;
  fixturesDir?: string;
  config?: CoachConfig;
  katagoEngine?: KataGoEngine;
  llmClient?: LlmClient;
  session?: GameSessionManager;
}

export interface ServerBundle {
  app: FastifyInstance;
  session: GameSessionManager;
  agent: CoachAgent;
}

function sendJson(socket: WebSocket, msg: ServerMessage): void {
  if (socket.readyState === socket.OPEN) {
    socket.send(JSON.stringify(msg));
  }
}

export async function createServer(options: CreateServerOptions = {}): Promise<ServerBundle> {
  const gamesDir =
    options.gamesDir ??
    options.config?.storage.gamesDir ??
    path.resolve(process.cwd(), 'data/games');
  const fixturesDir = options.fixturesDir ?? options.config?.katago.fixturesDir;

  const storage = new GameStorage(gamesDir);
  let katagoEngine: KataGoEngine;
  let hasHumanModel = true;
  if (options.katagoEngine) {
    katagoEngine = options.katagoEngine;
  } else if (options.config?.katago.mode === 'real') {
    const { binaryPath, configPath, mainModelPath, humanModelPath } = options.config.katago;
    if (!mainModelPath) {
      throw new Error(
        'KataGo mode is set to "real" but katago.mainModelPath is empty in coach.config.json'
      );
    }
    if (!configPath) {
      throw new Error(
        'KataGo mode is set to "real" but katago.configPath is empty in coach.config.json'
      );
    }
    hasHumanModel = Boolean(humanModelPath && humanModelPath.trim().length > 0);
    katagoEngine = new RealKataGoEngine({
      binaryPath: binaryPath || 'katago',
      args: buildKataGoAnalysisArgs({
        configPath,
        mainModelPath,
        humanModelPath
      })
    });
  } else {
    katagoEngine = new MockKataGoEngine({ fixturesDir });
  }

  const llmClient: LlmClient | undefined =
    options.llmClient ??
    (options.config?.llm.apiKey
      ? new GeminiClient({
          apiKey: options.config.llm.apiKey,
          model: options.config.llm.model,
          proxy: options.config.llm.proxy
        })
      : undefined);

  const session =
    options.session ?? new GameSessionManager({ storage, katagoEngine, hasHumanModel });
  const registry = createCoachToolRegistry();
  const scheduler = new CoreToolScheduler(registry);
  const agent = new CoachAgent({
    session,
    katagoEngine,
    registry,
    scheduler,
    llmClient
  });

  const app = Fastify({ logger: false });
  app.addHook('onClose', async () => {
    await katagoEngine.close();
    await llmClient?.close?.();
  });

  await app.register(cors, { origin: true });
  await app.register(websocket);

  const clients = new Set<WebSocket>();

  const broadcast = (payload: ServerMessage) => {
    for (const ws of clients) {
      sendJson(ws, payload);
    }
  };

  session.on('stateChange', (state) => {
    broadcast({ type: 'STATE_SYNC', state });
  });

  scheduler.on('toolStatus', (evt) => {
    broadcast({
      type: 'AGENT_TOOL_STATUS',
      toolName: evt.toolName,
      status: evt.status,
      summary: evt.summary
    });
  });

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/concepts', async () => ({ concepts: listConceptDemos() }));

  app.get('/ws', { websocket: true }, (socket) => {
    clients.add(socket);
    sendJson(socket, { type: 'STATE_SYNC', state: session.getSnapshot() });

    socket.on('close', () => {
      clients.delete(socket);
    });

    socket.on('message', async (raw) => {
      let json: unknown;
      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        sendJson(socket, {
          type: 'ERROR',
          code: 'INVALID_MESSAGE',
          message: '无法解析 JSON 消息'
        });
        return;
      }

      const parsed = ClientMessageSchema.safeParse(json);
      if (!parsed.success) {
        sendJson(socket, {
          type: 'ERROR',
          code: 'INVALID_MESSAGE',
          message: parsed.error.issues.map((i) => i.message).join('; ')
        });
        return;
      }

      const msg = parsed.data;
      try {
        switch (msg.type) {
          case 'USER_PLAY_MOVE':
            await session.userPlayMove(msg.coord);
            break;
          case 'USER_PASS':
            await session.userPass();
            break;
          case 'USER_UNDO':
            session.userUndo();
            break;
          case 'USER_SAVE_GAME': {
            const saved = await session.saveGame();
            sendJson(socket, {
              type: 'SAVE_SUCCESS',
              gameId: saved.meta.gameId,
              updatedAt: saved.meta.updatedAt
            });
            break;
          }
          case 'USER_NEW_GAME':
            await session.newGame({
              boardSize: msg.boardSize,
              userColor: msg.userColor,
              opponentProfile: msg.opponentProfile,
              forceDiscardUnsaved: msg.forceDiscardUnsaved
            });
            break;
          case 'USER_SET_OPPONENT_PROFILE':
            session.setOpponentProfile(msg.opponentProfile);
            break;
          case 'USER_LIST_GAMES': {
            const games = await session.listSavedGames();
            sendJson(socket, { type: 'GAMES_LIST', games });
            break;
          }
          case 'USER_LOAD_GAME':
            await session.loadGame(msg.gameId, msg.forceDiscardUnsaved ?? false);
            break;
          case 'USER_CHAT_MESSAGE':
            await agent.handleUserMessage(msg.text);
            break;
          case 'USER_SELECT_CHOICE': {
            const snapshot = session.getSnapshot();
            const lastAssistant = [...snapshot.chatMessages]
              .reverse()
              .find((m) => m.role === 'assistant' && m.choices?.length);
            const choice = lastAssistant?.choices?.find((c) => c.id === msg.choiceId);
            if (!choice) {
              sendJson(socket, {
                type: 'ERROR',
                code: 'INVALID_MESSAGE',
                message: '无效的选项 ID'
              });
              return;
            }
            switch (choice.action) {
              case 'continue_chat':
                await agent.handleUserMessage(choice.label);
                break;
              case 'release_control':
              case 'cancel':
                await session.releaseBoardControl();
                break;
              case 'let_ai_respond':
                await session.releaseBoardControl({ onPendingAiTurn: 'let_ai_play' });
                break;
              case 'undo_assisted_move':
                await session.releaseBoardControl({ onPendingAiTurn: 'undo_assisted_move' });
                break;
              case 'select_region':
                session.enterRegionSelecting();
                break;
              case 'start_local_trial': {
                const region = choice.payload?.region as LocalRegion | undefined;
                session.enterLocalTrial(region);
                break;
              }
              case 'save_and_new_game': {
                await session.saveGame();
                const boardSize = (choice.payload?.boardSize as BoardSize | undefined) ?? snapshot.boardSize;
                const userColor = (choice.payload?.userColor as StoneColor | undefined) ?? snapshot.userColor;
                const opponentProfile =
                  (choice.payload?.opponentProfile as OpponentProfile | undefined) ??
                  snapshot.opponentProfile;
                await session.newGame({
                  boardSize,
                  userColor,
                  opponentProfile,
                  forceDiscardUnsaved: false
                });
                break;
              }
              case 'discard_and_new_game': {
                const boardSize = (choice.payload?.boardSize as BoardSize | undefined) ?? snapshot.boardSize;
                const userColor = (choice.payload?.userColor as StoneColor | undefined) ?? snapshot.userColor;
                const opponentProfile =
                  (choice.payload?.opponentProfile as OpponentProfile | undefined) ??
                  snapshot.opponentProfile;
                await session.newGame({
                  boardSize,
                  userColor,
                  opponentProfile,
                  forceDiscardUnsaved: true
                });
                break;
              }
              case 'return_to_match':
                session.returnToMatch();
                break;
              case 'save_and_start_from_study': {
                await session.saveGame();
                const userColor = (choice.payload?.userColor as StoneColor | undefined) ?? 'B';
                const opponentProfile = choice.payload?.opponentProfile as OpponentProfile | undefined;
                const komi = choice.payload?.komi as number | undefined;
                await session.startMatchFromStudy({
                  userColor,
                  opponentProfile,
                  komi,
                  forceDiscardUnsaved: false
                });
                break;
              }
              case 'discard_and_start_from_study': {
                const userColor = (choice.payload?.userColor as StoneColor | undefined) ?? 'B';
                const opponentProfile = choice.payload?.opponentProfile as OpponentProfile | undefined;
                const komi = choice.payload?.komi as number | undefined;
                await session.startMatchFromStudy({
                  userColor,
                  opponentProfile,
                  komi,
                  forceDiscardUnsaved: true
                });
                break;
              }
            }
            break;
          }
          case 'USER_SELECT_REGION':
            session.submitSelectedRegion(msg.region);
            session.appendAssistantMessage(
              '已收到你框选的局部区域！确认在这个范围内和我局部厮杀吗？',
              {
                choices: [
                  {
                    id: 'start_selected_region_trial',
                    label: '确认，开始局部厮杀',
                    action: 'start_local_trial',
                    payload: { region: msg.region }
                  },
                  {
                    id: 'reselect_region',
                    label: '重新框选',
                    action: 'select_region'
                  },
                  {
                    id: 'cancel_region_trial',
                    label: '取消，回到实战',
                    action: 'release_control'
                  }
                ]
              }
            );
            break;
          case 'USER_ENTER_LOCAL_TRIAL':
            session.enterLocalTrial(msg.region);
            break;
          case 'USER_EXIT_LOCAL_TRIAL':
            session.exitLocalTrial();
            break;
          case 'USER_ENTER_STUDY':
            session.enterStudyMode({
              copyFromMatch: msg.copyFromMatch,
              boardSize: msg.boardSize
            });
            break;
          case 'USER_RETURN_TO_MATCH':
            session.returnToMatch();
            break;
          case 'USER_STUDY_SET_SUBMODE':
            session.studySetSubMode(msg.subMode);
            break;
          case 'USER_STUDY_SET_BRUSH':
            session.studySetBrush(msg.brush);
            break;
          case 'USER_STUDY_EDIT_STONE':
            session.studyEditStone(msg.coord, msg.action);
            break;
          case 'USER_STUDY_SET_NEXT_PLAYER':
            session.studySetNextPlayer(msg.player);
            break;
          case 'USER_STUDY_CLEAR':
            session.studyClear(msg.boardSize);
            break;
          case 'USER_STUDY_RESET_TO_BASE':
            session.studyResetToBase();
            break;
          case 'USER_STUDY_ANALYZE':
            await session.studyAnalyzePosition();
            break;
          case 'USER_STUDY_LOAD_CONCEPT':
            session.studyLoadConcept(msg.conceptId, false);
            break;
          case 'USER_START_MATCH_FROM_STUDY':
            await session.startMatchFromStudy({
              userColor: msg.userColor,
              opponentProfile: msg.opponentProfile,
              komi: msg.komi,
              forceDiscardUnsaved: msg.forceDiscardUnsaved
            });
            break;
          case 'USER_TOGGLE_HEATMAP':
            await session.toggleHeatmap(msg.enabled);
            break;
        }
      } catch (err: unknown) {
        if (err instanceof SessionError) {
          sendJson(socket, {
            type: 'ERROR',
            code: err.code,
            message: err.message
          });
        } else {
          sendJson(socket, {
            type: 'ERROR',
            code: 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : '服务器内部错误'
          });
        }
      }
    });
  });

  return { app, session, agent };
}
