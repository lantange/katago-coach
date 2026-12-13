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
          case 'STATE_SYNC':
            set({
              state: msg.state,
              pendingCoord: null,
              isSubmitting: false,
              toolStatus: msg.state.controlState === 'USER_PLAYING' ? null : get().toolStatus
            });
            break;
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
  exitLocalTrial: () => get().send({ type: 'USER_EXIT_LOCAL_TRIAL' })
}));
