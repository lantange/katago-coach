import { create } from 'zustand';
import type {
  BoardSize,
  ClientMessage,
  LocalRegion,
  OpponentProfile,
  SavedGameMeta,
  ServerMessage,
  SessionStateSnapshot,
  StoneColor,
  StudyBrush,
  StudySubMode,
  VariationCard
} from '@katago-coach/shared';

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
  activeVariation: ActiveVariationState | null;
  connect: () => void;
  setPendingCoord: (coord: string | null) => void;
  showToast: (kind: 'info' | 'error', text: string) => void;
  clearToast: () => void;
  openVariation: (card: VariationCard) => void;
  stepVariation: (delta: number) => void;
  closeVariation: () => void;
  send: (msg: ClientMessage) => void;
  playMove: (coord: string) => void;
  pass: () => void;
  undo: () => void;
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
  selectRegion: (region: LocalRegion) => void;
  enterLocalTrial: (region?: LocalRegion) => void;
  exitLocalTrial: () => void;
  enterStudy: (options?: { copyFromMatch?: boolean; boardSize?: BoardSize }) => void;
  returnToMatch: () => void;
  studySetSubMode: (subMode: StudySubMode) => void;
  studySetBrush: (brush: StudyBrush) => void;
  studyEditStone: (coord: string, action?: 'B' | 'W' | 'erase' | 'toggle') => void;
  studySetNextPlayer: (player: StoneColor) => void;
  studyClear: (boardSize?: BoardSize) => void;
  studyResetToBase: () => void;
  studyAnalyze: () => void;
  studyLoadConcept: (conceptId: string) => void;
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
  activeVariation: null,

  showToast: (kind, text) => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toast: { kind, text } });
    toastTimer = setTimeout(() => {
      set({ toast: null });
    }, 3200);
  },

  clearToast: () => set({ toast: null }),

  setPendingCoord: (coord) => set({ pendingCoord: coord }),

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
            set({
              state: msg.state,
              pendingCoord: null,
              isSubmitting: false,
              activeVariation: modeOrSizeChanged ? null : get().activeVariation,
              toolStatus:
                msg.state.controlState === 'USER_PLAYING' || msg.state.controlState === 'FREE_STUDY'
                  ? null
                  : get().toolStatus
            });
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
  selectRegion: (region) => get().send({ type: 'USER_SELECT_REGION', region }),
  enterLocalTrial: (region) => get().send({ type: 'USER_ENTER_LOCAL_TRIAL', region }),
  exitLocalTrial: () => get().send({ type: 'USER_EXIT_LOCAL_TRIAL' }),
  enterStudy: (options) =>
    get().send({
      type: 'USER_ENTER_STUDY',
      copyFromMatch: options?.copyFromMatch,
      boardSize: options?.boardSize
    }),
  returnToMatch: () => get().send({ type: 'USER_RETURN_TO_MATCH' }),
  studySetSubMode: (subMode) => get().send({ type: 'USER_STUDY_SET_SUBMODE', subMode }),
  studySetBrush: (brush) => get().send({ type: 'USER_STUDY_SET_BRUSH', brush }),
  studyEditStone: (coord, action) =>
    get().send({ type: 'USER_STUDY_EDIT_STONE', coord, action }),
  studySetNextPlayer: (player) => get().send({ type: 'USER_STUDY_SET_NEXT_PLAYER', player }),
  studyClear: (boardSize) => get().send({ type: 'USER_STUDY_CLEAR', boardSize }),
  studyResetToBase: () => get().send({ type: 'USER_STUDY_RESET_TO_BASE' }),
  studyAnalyze: () => get().send({ type: 'USER_STUDY_ANALYZE' }),
  studyLoadConcept: (conceptId) => get().send({ type: 'USER_STUDY_LOAD_CONCEPT', conceptId }),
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
    get().send({ type: 'USER_SGF_SELECT_BRANCH', branchIndex })
}));
