import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import type { WebSocket } from 'ws';
import {
  ClientMessageSchema,
  PatternCategorySchema,
  PatternConfidenceSchema,
  PatternRegionTypeSchema,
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
  MockKataGoEngine,
  PatternLibrary,
  RealKataGoEngine,
  RemoteKataGoEngine,
  SessionError,
  SkillManager,
  SwitchableKataGoEngine,
  type CoachConfig,
  type KataGoEngine,
  type LlmClient
} from '@katago-coach/core';
import {
  checkColabEnvironment,
  checkColabTunnelHealth,
  deployColabKataGo,
  fileExists,
  getColabSessionUrl,
  persistKatagoConfig,
  pingColabKeepalive,
  stopColabSession,
  type ColabEnvCheckResult,
  type ColabDeployResult,
  type ColabTunnelHealth
} from './katagoBackend.js';

export interface CreateServerOptions {
  gamesDir?: string;
  patternsDir?: string;
  fixturesDir?: string;
  config?: CoachConfig;
  configPath?: string;
  workspaceRoot?: string;
  katagoEngine?: KataGoEngine;
  llmClient?: LlmClient;
  session?: GameSessionManager;
  patternLibrary?: PatternLibrary;
  colabKeepaliveIntervalMs?: number;
  colabOps?: {
    checkEnv?: () => Promise<ColabEnvCheckResult>;
    checkHealth?: (url: string) => Promise<ColabTunnelHealth>;
    deploy?: () => Promise<ColabDeployResult>;
    getSessionUrl?: () => Promise<string | null>;
    keepalive?: () => Promise<boolean>;
    stop?: () => Promise<{ stopped: boolean; output: string }>;
  };
}

export interface ServerBundle {
  app: FastifyInstance;
  session: GameSessionManager;
  agent: CoachAgent;
  patternLibrary: PatternLibrary;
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
  const patternsDir =
    options.patternsDir ??
    options.config?.storage.patternsDir ??
    path.resolve(process.cwd(), 'data/patterns');
  const fixturesDir = options.fixturesDir ?? options.config?.katago.fixturesDir;

  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const configPath = options.configPath;
  const backendState = {
    mode: (options.config?.katago.mode ?? 'mock') as 'mock' | 'real' | 'colab',
    binaryPath: options.config?.katago.binaryPath ?? 'katago',
    mainModelPath: options.config?.katago.mainModelPath ?? '',
    humanModelPath: options.config?.katago.humanModelPath ?? '',
    configPath: options.config?.katago.configPath ?? path.resolve(workspaceRoot, 'config/analysis.cfg'),
    remoteUrl: options.config?.katago.remoteUrl ?? ''
  };

  const storage = new GameStorage(gamesDir);
  let initialEngine: KataGoEngine;
  let hasHumanModel = true;
  if (options.katagoEngine) {
    initialEngine = options.katagoEngine;
  } else if (backendState.mode === 'real') {
    const { binaryPath, configPath: kataCfg, mainModelPath, humanModelPath } = backendState;
    if (!mainModelPath) {
      throw new Error(
        'KataGo mode is set to "real" but katago.mainModelPath is empty in coach.config.json'
      );
    }
    if (!kataCfg) {
      throw new Error(
        'KataGo mode is set to "real" but katago.configPath is empty in coach.config.json'
      );
    }
    hasHumanModel = Boolean(humanModelPath && humanModelPath.trim().length > 0);
    initialEngine = new RealKataGoEngine({
      binaryPath: binaryPath || 'katago',
      args: buildKataGoAnalysisArgs({
        configPath: kataCfg,
        mainModelPath,
        humanModelPath
      })
    });
  } else if (backendState.mode === 'colab') {
    const remoteUrl = backendState.remoteUrl.trim();
    if (!remoteUrl) {
      throw new Error(
        'KataGo mode is set to "colab" but katago.remoteUrl is empty in coach.config.json'
      );
    }
    hasHumanModel = false;
    initialEngine = new RemoteKataGoEngine({ baseUrl: remoteUrl });
  } else {
    initialEngine = new MockKataGoEngine({ fixturesDir });
  }
  const katagoEngine = new SwitchableKataGoEngine(initialEngine);

  const llmClient: LlmClient | undefined =
    options.llmClient ??
    (options.config?.llm.apiKey
      ? new GeminiClient({
          apiKey: options.config.llm.apiKey,
          model: options.config.llm.model,
          proxy: options.config.llm.proxy
        })
      : undefined);

  const patternLibrary = options.patternLibrary ?? new PatternLibrary({ patternsDir });
  if (!options.patternLibrary) {
    try {
      await patternLibrary.load();
    } catch (err) {
      // Non-fatal: keep server operational even if patterns_index.json is malformed
      console.warn(
        '[PatternLibrary] Failed to load patterns_index.json:',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  const skillManager = new SkillManager({ skillsDir: path.resolve(workspaceRoot, 'skills') });
  try {
    await skillManager.load();
  } catch (err) {
    console.warn(
      '[SkillManager] Failed to load skills directory:',
      err instanceof Error ? err.message : String(err)
    );
  }

  const session =
    options.session ?? new GameSessionManager({ storage, katagoEngine, hasHumanModel });
  const registry = createCoachToolRegistry();
  const scheduler = new CoreToolScheduler(registry);
  const agent = new CoachAgent({
    session,
    katagoEngine,
    patternLibrary,
    skillManager,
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

  const checkColabEnv = options.colabOps?.checkEnv ?? (() => checkColabEnvironment('katago-gpu'));
  const checkColabHealth = options.colabOps?.checkHealth ?? checkColabTunnelHealth;
  const runColabDeploy = options.colabOps?.deploy ?? (() => deployColabKataGo(workspaceRoot, 'katago-gpu'));
  const fetchColabUrl = options.colabOps?.getSessionUrl ?? (() => getColabSessionUrl('katago-gpu'));
  const runColabKeepalive = options.colabOps?.keepalive ?? (() => pingColabKeepalive('katago-gpu'));
  const runColabStop = options.colabOps?.stop ?? (() => stopColabSession('katago-gpu'));
  const keepaliveIntervalMs = options.colabKeepaliveIntervalMs ?? 4 * 60 * 1000;

  let colabDeployInFlight = false;
  let colabKeepaliveTimer: ReturnType<typeof setInterval> | null = null;
  let colabKeepaliveInFlight = false;
  let lastKeepaliveAt: string | null = null;
  let lastKeepaliveOk: boolean | null = null;

  const stopColabKeepalive = () => {
    if (colabKeepaliveTimer) {
      clearInterval(colabKeepaliveTimer);
      colabKeepaliveTimer = null;
    }
  };

  const syncColabKeepalive = () => {
    if (backendState.mode === 'colab' && keepaliveIntervalMs > 0) {
      if (!colabKeepaliveTimer) {
        colabKeepaliveTimer = setInterval(() => {
          if (backendState.mode !== 'colab' || colabDeployInFlight || colabKeepaliveInFlight) {
            return;
          }
          colabKeepaliveInFlight = true;
          void runColabKeepalive()
            .then((ok) => {
              lastKeepaliveAt = new Date().toISOString();
              lastKeepaliveOk = ok;
            })
            .catch(() => {
              lastKeepaliveAt = new Date().toISOString();
              lastKeepaliveOk = false;
            })
            .finally(() => {
              colabKeepaliveInFlight = false;
            });
        }, keepaliveIntervalMs);
        colabKeepaliveTimer.unref?.();
      }
    } else {
      stopColabKeepalive();
    }
  };

  syncColabKeepalive();
  if (backendState.mode === 'colab' && backendState.remoteUrl.trim()) {
    void checkColabHealth(backendState.remoteUrl)
      .then((health) => {
        if (backendState.mode === 'colab' && health.healthy) {
          session.setHasHumanModel(Boolean(health.hasHumanModel));
        }
      })
      .catch(() => {
        // Ignore startup probe failure
      });
  }
  app.addHook('onClose', async () => {
    stopColabKeepalive();
  });

  app.get('/api/health', async () => ({ ok: true }));

  app.get('/api/patterns/summary', async () => patternLibrary.getSummary());

  app.get<{
    Querystring: {
      q?: string;
      keyword?: string;
      category?: string;
      difficulty?: string;
      regionType?: string;
      boardSize?: string;
      hasMarks?: string;
      confidence?: string;
      random?: string;
      limit?: string;
      offset?: string;
    };
  }>('/api/patterns', async (request) => {
    const qs = request.query ?? {};
    const categoryParsed = qs.category ? PatternCategorySchema.safeParse(qs.category) : null;
    const regionParsed = qs.regionType ? PatternRegionTypeSchema.safeParse(qs.regionType) : null;
    const confParsed = qs.confidence ? PatternConfidenceSchema.safeParse(qs.confidence) : null;
    const boardSizeNum = qs.boardSize ? Number.parseInt(qs.boardSize, 10) : undefined;
    const limitNum = qs.limit ? Number.parseInt(qs.limit, 10) : 24;
    const offsetNum = qs.offset ? Number.parseInt(qs.offset, 10) : 0;

    return patternLibrary.search({
      keyword: qs.q ?? qs.keyword,
      category: categoryParsed?.success ? categoryParsed.data : undefined,
      difficulty: qs.difficulty,
      regionType: regionParsed?.success ? regionParsed.data : undefined,
      boardSize: Number.isFinite(boardSizeNum) ? boardSizeNum : undefined,
      hasMarks:
        qs.hasMarks === 'true' ? true : qs.hasMarks === 'false' ? false : undefined,
      confidence: confParsed?.success ? confParsed.data : undefined,
      random: qs.random === 'true' || qs.random === '1',
      limit: Number.isFinite(limitNum) ? limitNum : 24,
      offset: Number.isFinite(offsetNum) ? offsetNum : 0
    });
  });

  app.post('/api/patterns/reload', async () => {
    const summary = await patternLibrary.reload();
    return { ok: true, summary };
  });

  app.get('/api/katago/backend', async () => {
    const localModelExists = await fileExists(backendState.mainModelPath);
    const localCfgExists = await fileExists(backendState.configPath);
    const [health, colabUrl] = await Promise.all([
      backendState.remoteUrl
        ? checkColabHealth(backendState.remoteUrl)
        : Promise.resolve<ColabTunnelHealth>({ healthy: false }),
      fetchColabUrl()
    ]);

    if (backendState.mode === 'colab' && health.healthy) {
      session.setHasHumanModel(Boolean(health.hasHumanModel));
    }

    return {
      mode: backendState.mode,
      local: {
        binaryPath: backendState.binaryPath,
        mainModelPath: backendState.mainModelPath,
        humanModelPath: backendState.humanModelPath,
        configPath: backendState.configPath,
        configured: Boolean(backendState.mainModelPath && localModelExists && localCfgExists)
      },
      colab: {
        remoteUrl: backendState.remoteUrl,
        colabUrl,
        healthy: health.healthy,
        model: health.model,
        hasHumanModel: Boolean(health.hasHumanModel),
        deploying: colabDeployInFlight,
        keepaliveActive: Boolean(colabKeepaliveTimer),
        lastKeepaliveAt,
        lastKeepaliveOk
      }
    };
  });

  app.post<{
    Body?: {
      binaryPath?: string;
      mainModelPath?: string;
      humanModelPath?: string;
      configPath?: string;
    };
  }>('/api/katago/backend/local', async (request, reply) => {
    const body = request.body ?? {};
    const resolvePath = (p: string) =>
      p && !path.isAbsolute(p) ? path.resolve(workspaceRoot, p) : p;

    const binaryPath = (body.binaryPath ?? backendState.binaryPath ?? 'katago').trim() || 'katago';
    const rawMainModel = (body.mainModelPath ?? backendState.mainModelPath ?? '').trim();
    const rawHumanModel = (body.humanModelPath ?? backendState.humanModelPath ?? '').trim();
    const rawConfigPath = (body.configPath ?? backendState.configPath ?? './config/analysis.cfg').trim();

    const mainModelPath = resolvePath(rawMainModel);
    const humanModelPath = resolvePath(rawHumanModel);
    const kataCfgPath = resolvePath(rawConfigPath);

    if (!mainModelPath) {
      return reply.code(400).send({
        ok: false,
        error: '本地 KataGo 缺少主模型路径（mainModelPath），请先填写后再切换。'
      });
    }
    if (!(await fileExists(mainModelPath))) {
      return reply.code(400).send({
        ok: false,
        error: `本地主模型文件不存在：${mainModelPath}`
      });
    }
    if (!kataCfgPath || !(await fileExists(kataCfgPath))) {
      return reply.code(400).send({
        ok: false,
        error: `本地 KataGo 配置文件不存在：${kataCfgPath}`
      });
    }

    const nextEngine = new RealKataGoEngine({
      binaryPath,
      args: buildKataGoAnalysisArgs({
        configPath: kataCfgPath,
        mainModelPath,
        humanModelPath: humanModelPath || undefined
      })
    });
    await katagoEngine.swap(nextEngine);

    backendState.mode = 'real';
    backendState.binaryPath = binaryPath;
    backendState.mainModelPath = mainModelPath;
    backendState.humanModelPath = humanModelPath;
    backendState.configPath = kataCfgPath;
    syncColabKeepalive();

    session.setHasHumanModel(Boolean(humanModelPath));
    if (configPath) {
      await persistKatagoConfig(configPath, workspaceRoot, {
        mode: 'real',
        binaryPath,
        mainModelPath: rawMainModel,
        humanModelPath: rawHumanModel,
        configPath: rawConfigPath
      });
    }

    return {
      ok: true,
      mode: 'real',
      message: '已切换到本地 KataGo 后端，可以使用了！'
    };
  });

  app.get('/api/katago/colab/check', async () => {
    const [envCheck, health, colabUrl] = await Promise.all([
      checkColabEnv(),
      backendState.remoteUrl
        ? checkColabHealth(backendState.remoteUrl)
        : Promise.resolve<ColabTunnelHealth>({ healthy: false }),
      fetchColabUrl()
    ]);
    return {
      ...envCheck,
      remoteUrl: backendState.remoteUrl,
      colabUrl,
      tunnelHealthy: health.healthy,
      tunnelModel: health.model,
      deploying: colabDeployInFlight,
      keepaliveActive: Boolean(colabKeepaliveTimer),
      lastKeepaliveAt,
      lastKeepaliveOk
    };
  });

  app.post<{ Body?: { remoteUrl?: string } }>('/api/katago/backend/colab', async (request, reply) => {
    const targetUrl = (request.body?.remoteUrl ?? backendState.remoteUrl ?? '').trim().replace(/\/+$/, '');
    if (!targetUrl) {
      return reply.code(400).send({
        ok: false,
        error: '当前没有可用的 Colab Tunnel 地址，请先点击「部署并启用 Colab 后端」。'
      });
    }
    const health = await checkColabHealth(targetUrl);
    if (!health.healthy) {
      return reply.code(400).send({
        ok: false,
        error: `无法连接到 Colab Tunnel（${targetUrl}）：${health.error ?? '健康检查失败'}，请重新部署。`
      });
    }

    await katagoEngine.swap(new RemoteKataGoEngine({ baseUrl: targetUrl }));
    backendState.mode = 'colab';
    backendState.remoteUrl = targetUrl;
    syncColabKeepalive();
    session.setHasHumanModel(Boolean(health.hasHumanModel));
    if (configPath) {
      await persistKatagoConfig(configPath, workspaceRoot, {
        mode: 'colab',
        remoteUrl: targetUrl
      });
    }

    const colabUrl = await fetchColabUrl();
    return {
      ok: true,
      mode: 'colab',
      remoteUrl: targetUrl,
      colabUrl,
      model: health.model,
      message: '已连接到 Google Colab KataGo 后端，可以使用了！'
    };
  });

  app.post('/api/katago/colab/deploy', async (_request, reply) => {
    if (colabDeployInFlight) {
      return reply.code(409).send({
        ok: false,
        error: 'Colab 后端正在部署中，请稍候...'
      });
    }

    const envCheck = await checkColabEnv();
    if (!envCheck.ready) {
      return reply.code(400).send({
        ok: false,
        error: envCheck.message,
        check: envCheck
      });
    }

    colabDeployInFlight = true;
    try {
      const deployed = await runColabDeploy();
      await katagoEngine.swap(new RemoteKataGoEngine({ baseUrl: deployed.tunnelUrl }));
      backendState.mode = 'colab';
      backendState.remoteUrl = deployed.tunnelUrl;
      lastKeepaliveAt = new Date().toISOString();
      lastKeepaliveOk = true;
      syncColabKeepalive();
      session.setHasHumanModel(false);
      if (configPath) {
        await persistKatagoConfig(configPath, workspaceRoot, {
          mode: 'colab',
          remoteUrl: deployed.tunnelUrl
        });
      }
      const [health, colabUrl] = await Promise.all([
        checkColabHealth(deployed.tunnelUrl),
        fetchColabUrl()
      ]);
      session.setHasHumanModel(Boolean(health.hasHumanModel));
      return {
        ok: true,
        mode: 'colab',
        remoteUrl: deployed.tunnelUrl,
        colabUrl,
        model: health.model,
        hasHumanModel: Boolean(health.hasHumanModel),
        message: 'Google Colab KataGo 后端已部署并调通，可以使用了！'
      };
    } catch (err: unknown) {
      return reply.code(500).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    } finally {
      colabDeployInFlight = false;
    }
  });

  app.post('/api/katago/colab/stop', async (_request, reply) => {
    if (colabDeployInFlight) {
      return reply.code(409).send({
        ok: false,
        error: 'Colab 后端正在部署中，请稍候再释放。'
      });
    }

    try {
      await runColabStop();
      stopColabKeepalive();
      backendState.remoteUrl = '';
      lastKeepaliveAt = null;
      lastKeepaliveOk = null;

      let fallbackNote = '';
      if (backendState.mode === 'colab') {
        const localReady =
          Boolean(backendState.mainModelPath) &&
          (await fileExists(backendState.mainModelPath)) &&
          (await fileExists(backendState.configPath));

        if (localReady) {
          await katagoEngine.swap(
            new RealKataGoEngine({
              binaryPath: backendState.binaryPath || 'katago',
              args: buildKataGoAnalysisArgs({
                configPath: backendState.configPath,
                mainModelPath: backendState.mainModelPath,
                humanModelPath: backendState.humanModelPath || undefined
              })
            })
          );
          backendState.mode = 'real';
          session.setHasHumanModel(Boolean(backendState.humanModelPath));
          fallbackNote = '，已自动切回本地 KataGo 后端';
        } else {
          await katagoEngine.swap(new MockKataGoEngine({ fixturesDir }));
          backendState.mode = 'mock';
          session.setHasHumanModel(true);
          fallbackNote = '，已自动切回 Mock 演示模式';
        }
      }

      if (configPath) {
        await persistKatagoConfig(configPath, workspaceRoot, {
          mode: backendState.mode,
          remoteUrl: ''
        });
      }

      return {
        ok: true,
        mode: backendState.mode,
        message: `Google Colab GPU 实例已释放${fallbackNote}。`
      };
    } catch (err: unknown) {
      return reply.code(500).send({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  });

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
          case 'USER_REDO':
            session.userRedo();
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
                session.exitAgentConversation();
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
          case 'USER_STUDY_REMOVE_ZERO_LIBERTY':
            session.studyRemoveZeroLibertyStones({
              switchToExplore: msg.switchToExplore
            });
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
          case 'USER_STUDY_LOAD_PATTERN': {
            const record = patternLibrary.getById(msg.patternId);
            if (!record) {
              throw new SessionError('NOT_FOUND', `未找到题库条目：${msg.patternId}`);
            }
            session.studyLoadPattern(record, false);
            break;
          }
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
          case 'USER_PREDICT_MOVE': {
            try {
              const prediction = await session.predictMoveContinuation({
                requestId: msg.requestId,
                coord: msg.coord,
                maxVisits: msg.maxVisits
              });
              sendJson(socket, {
                type: 'MOVE_PREDICTION',
                prediction
              });
            } catch (err: unknown) {
              sendJson(socket, {
                type: 'MOVE_PREDICTION_ERROR',
                requestId: msg.requestId,
                coord: msg.coord,
                message: err instanceof Error ? err.message : String(err)
              });
            }
            break;
          }
          case 'USER_IMPORT_SGF':
            session.importSgfToStudy(msg.sgfContent, false);
            break;
          case 'USER_EXPORT_SGF': {
            const exported = session.exportCurrentSgf();
            sendJson(socket, {
              type: 'SGF_EXPORT',
              filename: exported.filename,
              sgfContent: exported.sgfContent
            });
            break;
          }
          case 'USER_SGF_STEP':
            session.sgfStep({ step: msg.step, delta: msg.delta });
            break;
          case 'USER_SGF_SELECT_BRANCH':
            session.sgfSelectBranch(msg.branchIndex);
            break;
          case 'USER_UPDATE_SELECTION':
            session.setBoardSelection(msg.selection);
            break;
          case 'USER_CLEAR_OVERLAY':
            session.clearBoardOverlay();
            break;
          case 'USER_RESPOND_HUMAN_QUESTION':
            await agent.resumeHumanQuestion({
              questionId: msg.questionId,
              selectedOptionIds: msg.selectedOptionIds,
              freeText: msg.freeText,
              includeBoardSelection: msg.includeBoardSelection,
              cancel: msg.cancel
            });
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

  return { app, session, agent, patternLibrary };
}
