import { create } from 'zustand';
import type {
  AgentTraceStep,
  BoardSelection,
  BoardSize,
  ClientMessage,
  LocalRegion,
  MovePredictionResult,
  OpponentProfile,
  SavedGameMeta,
  ServerMessage,
  SessionStateSnapshot,
  StoneColor,
  StudyBrush,
  StudySubMode,
  VariationCard
} from '@katago-coach/shared';

export type SelectionToolMode = 'points' | 'target_group' | 'safe_group' | 'patch_B' | 'patch_W';

interface ToastMessage {
  kind: 'info' | 'error';
  text: string;
}

export interface ActiveVariationState {
  card: VariationCard;
  step: number;
}

export interface ToolStatusState {
  toolName: string;
  status: 'running' | 'done' | 'error';
  summary: string;
}

interface GameStore {
  connected: boolean;
  isSubmitting: boolean;
  state: SessionStateSnapshot | null;
  pendingCoord: string | null;
  savedGames: SavedGameMeta[];
  toast: ToastMessage | null;
  toolStatus: ToolStatusState | null;
  liveAgentTrace: AgentTraceStep[];
  activeVariation: ActiveVariationState | null;
  predictionEnabled: boolean;
  predictionVisits: number;
  prediction: MovePredictionResult | null;
  predictionLoadingCoord: string | null;
  activePredictionRequestId: string | null;
  selectionTool: SelectionToolMode | null;
  connect: () => void;
  setSelectionTool: (tool: SelectionToolMode | null) => void;
  setPendingCoord: (coord: string | null) => void;
  setPredictionEnabled: (enabled: boolean) => void;
  setPredictionVisits: (visits: number) => void;
  requestPrediction: (coord: string) => void;
  clearPrediction: () => void;
  showToast: (kind: 'info' | 'error', text: string) => void;
  clearToast: () => void;
  openVariation: (card: VariationCard) => void;
  stepVariation: (delta: number) => void;
  closeVariation: () => void;
  send: (msg: ClientMessage) => void;
  playMove: (coord: string) => void;
  pass: () => void;
  undo: () => void;
  redo: () => void;
  saveGame: () => void;
  newGame: (
    boardSize: BoardSize,
    userColor: StoneColor,
    opponentProfile?: OpponentProfile,
    forceDiscardUnsaved?: boolean
  ) => void;
  setOpponentProfile: (opponentProfile: OpponentProfile) => void;
  listGames: () => void;
  loadGame: (gameId: string, forceDiscardUnsaved?: boolean) => void;
  sendChat: (text: string) => void;
  selectChoice: (choiceId: string) => void;
  enterLocalTrial: (options?: { region?: LocalRegion; allowedPoints?: string[] }) => void;
  exitLocalTrial: () => void;
  enterStudy: (options?: { copyFromMatch?: boolean; boardSize?: BoardSize }) => void;
  returnToMatch: () => void;
  studySetSubMode: (subMode: StudySubMode) => void;
  studyRemoveZeroLiberty: (switchToExplore?: boolean) => void;
  studySetBrush: (brush: StudyBrush) => void;
  studyEditStone: (coord: string, action?: 'B' | 'W' | 'erase' | 'toggle') => void;
  studySetNextPlayer: (player: StoneColor) => void;
  studyClear: (boardSize?: BoardSize) => void;
  studyResetToBase: () => void;
  studyAnalyze: () => void;
  studyLoadPattern: (patternId: string) => void;
  startMatchFromStudy: (options: {
    userColor: StoneColor;
    opponentProfile?: OpponentProfile;
    komi?: number;
    forceDiscardUnsaved?: boolean;
  }) => void;
  toggleHeatmap: (enabled: boolean) => void;
  importSgf: (sgfContent: string) => void;
  exportSgf: () => void;
  sgfStep: (options: { step?: number; delta?: number }) => void;
  sgfSelectBranch: (branchIndex: number) => void;
  updateSelection: (selection: BoardSelection | null) => void;
  clearOverlay: () => void;
  respondHumanQuestion: (payload: {
    questionId: string;
    selectedOptionIds?: string[];
    freeText?: string;
    includeBoardSelection?: boolean;
    cancel?: boolean;
  }) => void;
}

let socket: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function getWsUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

export const useGameStore = create<GameStore>((set, get) => ({
  connected: false,
  isSubmitting: false,
  state: null,
  pendingCoord: null,
  savedGames: [],
  toast: null,
  toolStatus: null,
  liveAgentTrace: [],
  activeVariation: null,
  predictionEnabled: false,
  predictionVisits: 50,
  prediction: null,
  predictionLoadingCoord: null,
  activePredictionRequestId: null,
  selectionTool: null,

  setSelectionTool: (tool) => set({ selectionTool: tool, pendingCoord: null }),

  showToast: (kind, text) => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toast: { kind, text } });
    toastTimer = setTimeout(() => {
      set({ toast: null });
    }, 3200);
  },

  clearToast: () => set({ toast: null }),

  setPendingCoord: (coord) => set({ pendingCoord: coord }),

  setPredictionEnabled: (enabled) =>
    set(
      enabled
        ? { predictionEnabled: true }
        : {
            predictionEnabled: false,
            prediction: null,
            predictionLoadingCoord: null,
            activePredictionRequestId: null
          }
    ),

  setPredictionVisits: (visits) => {
    const clamped = Math.max(10, Math.min(1000, Math.round(visits)));
    set({
      predictionVisits: clamped,
      prediction: null,
      predictionLoadingCoord: null,
      activePredictionRequestId: null
    });
  },

  requestPrediction: (coord) => {
    const { predictionEnabled, predictionVisits } = get();
    if (!predictionEnabled) return;
    const upper = coord.toUpperCase();
    const requestId = `pred_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    set({
      predictionLoadingCoord: upper,
      activePredictionRequestId: requestId
    });
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(
        JSON.stringify({
          type: 'USER_PREDICT_MOVE',
          requestId,
          coord: upper,
          maxVisits: predictionVisits
        } satisfies ClientMessage)
      );
    } else {
      set({ predictionLoadingCoord: null, activePredictionRequestId: null });
    }
  },

  clearPrediction: () => {
    const { prediction, predictionLoadingCoord, activePredictionRequestId } = get();
    if (!prediction && !predictionLoadingCoord && !activePredictionRequestId) return;
    set({
      prediction: null,
      predictionLoadingCoord: null,
      activePredictionRequestId: null
    });
  },

  openVariation: (card) =>
    set({ activeVariation: { card, step: card.moves.length }, pendingCoord: null }),

  stepVariation: (delta) =>
    set((s) => {
      if (!s.activeVariation) return s;
      const nextStep = Math.max(
        0,
        Math.min(s.activeVariation.card.moves.length, s.activeVariation.step + delta)
      );
      return { activeVariation: { ...s.activeVariation, step: nextStep } };
    }),

  closeVariation: () => set({ activeVariation: null }),

  connect: () => {
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const ws = new WebSocket(getWsUrl());
    socket = ws;

    ws.onopen = () => {
      set({ connected: true });
    };

    ws.onclose = () => {
      set({ connected: false, isSubmitting: false });
      socket = null;
      if (!reconnectTimer) {
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          get().connect();
        }, 1500);
      }
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as ServerMessage;
        switch (msg.type) {
          case 'STATE_SYNC': {
            const prevState = get().state;
            const modeOrSizeChanged =
              prevState !== null &&
              (prevState.workspaceMode !== msg.state.workspaceMode ||
                prevState.boardSize !== msg.state.boardSize);
            const positionChanged =
              prevState === null ||
              modeOrSizeChanged ||
              prevState.turn !== msg.state.turn ||
              prevState.nextPlayer !== msg.state.nextPlayer ||
              prevState.boardMode !== msg.state.boardMode ||
              prevState.studyState?.subMode !== msg.state.studyState?.subMode ||
              prevState.lastMove?.coord !== msg.state.lastMove?.coord ||
              prevState.initialStones.length !== msg.state.initialStones.length;
            const wantsSelectionInput =
              msg.state.pendingHumanQuestion?.expectBoardInput === 'selection' &&
              prevState?.pendingHumanQuestion?.questionId !==
                msg.state.pendingHumanQuestion.questionId;
            set({
              state: msg.state,
              pendingCoord: null,
              isSubmitting: false,
              activeVariation: modeOrSizeChanged ? null : get().activeVariation,
              ...(wantsSelectionInput && !get().selectionTool ? { selectionTool: 'points' } : {}),
              ...(positionChanged
                ? {
                    prediction: null,
                    predictionLoadingCoord: null,
                    activePredictionRequestId: null
                  }
                : {}),
              toolStatus:
                msg.state.controlState === 'USER_PLAYING' ||
                msg.state.controlState === 'FREE_STUDY' ||
                msg.state.controlState === 'AWAITING_HUMAN_INPUT'
                  ? null
                  : get().toolStatus,
              ...(msg.state.controlState !== 'AGENT_RUNNING' ? { liveAgentTrace: [] } : {})
            });
            break;
          }
          case 'MOVE_PREDICTION': {
            const { activePredictionRequestId, predictionEnabled } = get();
            if (predictionEnabled && msg.prediction.requestId === activePredictionRequestId) {
              set({
                prediction: msg.prediction,
                predictionLoadingCoord: null
              });
            }
            break;
          }
          case 'MOVE_PREDICTION_ERROR': {
            const { activePredictionRequestId } = get();
            if (msg.requestId === activePredictionRequestId) {
              set({
                prediction: null,
                predictionLoadingCoord: null
              });
            }
            break;
          }
          case 'AGENT_TOOL_STATUS':
            set({
              toolStatus:
                msg.status === 'running'
                  ? { toolName: msg.toolName, status: msg.status, summary: msg.summary }
                  : null
            });
            break;
          case 'AGENT_TRACE_UPDATE':
            set({ liveAgentTrace: msg.steps });
            break;
          case 'GAMES_LIST':
            set({ savedGames: msg.games });
            break;
          case 'SAVE_SUCCESS':
            get().showToast('info', '对局与对话已保存到本地');
            break;
          case 'SGF_EXPORT': {
            const blob = new Blob([msg.sgfContent], {
              type: 'application/x-go-sgf;charset=utf-8'
            });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = msg.filename;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            get().showToast('info', `已导出 ${msg.filename}`);
            break;
          }
          case 'ERROR':
            set({ isSubmitting: false });
            get().showToast('error', msg.message);
            break;
        }
      } catch {
        // Ignore malformed server payloads
      }
    };
  },

  send: (msg) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      set({ isSubmitting: false });
      get().showToast('error', '未连接到本地服务，请稍候重试');
      return;
    }
    socket.send(JSON.stringify(msg));
  },

  playMove: (coord) => {
    if (get().isSubmitting) return;
    set({ isSubmitting: true, pendingCoord: null });
    get().send({ type: 'USER_PLAY_MOVE', coord });
  },
  pass: () => {
    if (get().isSubmitting) return;
    set({ isSubmitting: true, pendingCoord: null });
    get().send({ type: 'USER_PASS' });
  },
  undo: () => {
    if (get().isSubmitting) return;
    set({ isSubmitting: true, pendingCoord: null });
    get().send({ type: 'USER_UNDO' });
  },
  redo: () => {
    if (get().isSubmitting) return;
    set({ isSubmitting: true, pendingCoord: null });
    get().send({ type: 'USER_REDO' });
  },
  saveGame: () => get().send({ type: 'USER_SAVE_GAME' }),
  newGame: (boardSize, userColor, opponentProfile, forceDiscardUnsaved) =>
    get().send({
      type: 'USER_NEW_GAME',
      boardSize,
      userColor,
      opponentProfile,
      forceDiscardUnsaved
    }),
  setOpponentProfile: (opponentProfile) =>
    get().send({ type: 'USER_SET_OPPONENT_PROFILE', opponentProfile }),
  listGames: () => get().send({ type: 'USER_LIST_GAMES' }),
  loadGame: (gameId, forceDiscardUnsaved) =>
    get().send({ type: 'USER_LOAD_GAME', gameId, forceDiscardUnsaved }),
  sendChat: (text) => get().send({ type: 'USER_CHAT_MESSAGE', text }),
  selectChoice: (choiceId) => get().send({ type: 'USER_SELECT_CHOICE', choiceId }),
  enterLocalTrial: (options) =>
    get().send({
      type: 'USER_ENTER_LOCAL_TRIAL',
      region: options?.region,
      allowedPoints: options?.allowedPoints
    }),
  exitLocalTrial: () => get().send({ type: 'USER_EXIT_LOCAL_TRIAL' }),
  enterStudy: (options) =>
    get().send({
      type: 'USER_ENTER_STUDY',
      copyFromMatch: options?.copyFromMatch,
      boardSize: options?.boardSize
    }),
  returnToMatch: () => get().send({ type: 'USER_RETURN_TO_MATCH' }),
  studySetSubMode: (subMode) => get().send({ type: 'USER_STUDY_SET_SUBMODE', subMode }),
  studyRemoveZeroLiberty: (switchToExplore) =>
    get().send({ type: 'USER_STUDY_REMOVE_ZERO_LIBERTY', switchToExplore }),
  studySetBrush: (brush) => get().send({ type: 'USER_STUDY_SET_BRUSH', brush }),
  studyEditStone: (coord, action) =>
    get().send({ type: 'USER_STUDY_EDIT_STONE', coord, action }),
  studySetNextPlayer: (player) => get().send({ type: 'USER_STUDY_SET_NEXT_PLAYER', player }),
  studyClear: (boardSize) => get().send({ type: 'USER_STUDY_CLEAR', boardSize }),
  studyResetToBase: () => get().send({ type: 'USER_STUDY_RESET_TO_BASE' }),
  studyAnalyze: () => get().send({ type: 'USER_STUDY_ANALYZE' }),
  studyLoadPattern: (patternId) => get().send({ type: 'USER_STUDY_LOAD_PATTERN', patternId }),
  startMatchFromStudy: (options) =>
    get().send({
      type: 'USER_START_MATCH_FROM_STUDY',
      userColor: options.userColor,
      opponentProfile: options.opponentProfile,
      komi: options.komi,
      forceDiscardUnsaved: options.forceDiscardUnsaved
    }),
  toggleHeatmap: (enabled) => get().send({ type: 'USER_TOGGLE_HEATMAP', enabled }),
  importSgf: (sgfContent) => get().send({ type: 'USER_IMPORT_SGF', sgfContent }),
  exportSgf: () => get().send({ type: 'USER_EXPORT_SGF' }),
  sgfStep: (options) =>
    get().send({ type: 'USER_SGF_STEP', step: options.step, delta: options.delta }),
  sgfSelectBranch: (branchIndex) =>
    get().send({ type: 'USER_SGF_SELECT_BRANCH', branchIndex }),
  updateSelection: (selection) =>
    get().send({ type: 'USER_UPDATE_SELECTION', selection }),
  clearOverlay: () => get().send({ type: 'USER_CLEAR_OVERLAY' }),
  respondHumanQuestion: (payload) =>
    get().send({
      type: 'USER_RESPOND_HUMAN_QUESTION',
      ...payload
    })
}));
