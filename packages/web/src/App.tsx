import React, { useEffect, useState } from 'react';
import {
  getOpponentProfileLabel,
  OPPONENT_PROFILE_OPTIONS,
  type BoardSize,
  type OpponentProfile,
  type StoneColor
} from '@katago-coach/shared';
import { useGameStore } from './store/useGameStore';
import { GoBoard } from './components/GoBoard';
import { ChatPanel } from './components/ChatPanel';
import {
  LoadGameModal,
  NewGameModal,
  PassConfirmModal,
  UnsavedConfirmModal
} from './components/Modals';

type ModalFlow =
  | null
  | { type: 'unsaved'; next: 'new_game' | 'open_game' }
  | { type: 'new_game'; forceDiscardUnsaved: boolean }
  | { type: 'open_game'; forceDiscardUnsaved: boolean }
  | { type: 'pass_confirm' };

export const App: React.FC = () => {
  const {
    connected,
    isSubmitting,
    state,
    pendingCoord,
    savedGames,
    toast,
    toolStatus,
    activeVariation,
    connect,
    setPendingCoord,
    showToast,
    openVariation,
    stepVariation,
    closeVariation,
    playMove,
    pass,
    undo,
    saveGame,
    newGame,
    setOpponentProfile,
    listGames,
    loadGame,
    sendChat,
    selectChoice,
    selectRegion,
    enterLocalTrial,
    exitLocalTrial
  } = useGameStore();

  const [modal, setModal] = useState<ModalFlow>(null);

  useEffect(() => {
    connect();
  }, [connect]);

  if (!state) {
    return (
      <div className="loading-screen">
        {connected ? '正在同步棋盘状态...' : '正在连接 KataGo-Coach 本地服务...'}
      </div>
    );
  }

  const handleClickNewGame = () => {
    if (state.hasUnsavedChanges) {
      setModal({ type: 'unsaved', next: 'new_game' });
    } else {
      setModal({ type: 'new_game', forceDiscardUnsaved: false });
    }
  };

  const handleClickOpenGame = () => {
    listGames();
    if (state.hasUnsavedChanges) {
      setModal({ type: 'unsaved', next: 'open_game' });
    } else {
      setModal({ type: 'open_game', forceDiscardUnsaved: false });
    }
  };

  const handleClickPass = () => {
    if (state.lastMove?.coord === 'pass') {
      setModal({ type: 'pass_confirm' });
    } else {
      pass();
    }
  };

  const handleUnsavedSave = () => {
    saveGame();
    if (modal?.type === 'unsaved') {
      setModal({ type: modal.next, forceDiscardUnsaved: false });
    }
  };

  const handleUnsavedDiscard = () => {
    if (modal?.type === 'unsaved') {
      setModal({ type: modal.next, forceDiscardUnsaved: true });
    }
  };

  const handleConfirmNewGame = (
    boardSize: BoardSize,
    userColor: StoneColor,
    opponentProfile: OpponentProfile
  ) => {
    const force = modal?.type === 'new_game' ? modal.forceDiscardUnsaved : false;
    newGame(boardSize, userColor, opponentProfile, force);
    setModal(null);
  };

  const handleChangeOpponentProfile = (profile: OpponentProfile) => {
    if (profile === state.opponentProfile) return;
    setOpponentProfile(profile);
    showToast('info', `已切换对手级别：${getOpponentProfileLabel(profile)}（对手下一手生效）`);
  };

  const handleSelectSavedGame = (gameId: string) => {
    const force = modal?.type === 'open_game' ? modal.forceDiscardUnsaved : false;
    loadGame(gameId, force);
    setModal(null);
  };

  return (
    <div className="app-shell">
      {toast && (
        <div className={`toast ${toast.kind}`} role="alert">
          {toast.text}
        </div>
      )}

      <main className="board-pane">
        <header className="top-bar">
          <div className="status-badges">
            <span className="badge badge-size">
              {state.boardSize}×{state.boardSize}
            </span>
            <span className={`badge ${state.boardMode === 'local_trial' ? 'badge-trial' : ''}`}>
              {state.boardMode === 'local_trial' ? '局部试炼' : '实战对弈'}
            </span>
            <label
              className="opponent-select-wrap"
              title={
                state.hasHumanModel
                  ? '对弈过程中可随时动态调整 AI 对手级别，无需重启引擎'
                  : '当前未加载 Human SL 模型，仅支持超人类模式'
              }
            >
              <span>对手</span>
              <select
                className="opponent-select"
                value={state.opponentProfile}
                disabled={state.controlState === 'AI_THINKING'}
                onChange={(e) => handleChangeOpponentProfile(e.target.value as OpponentProfile)}
              >
                {OPPONENT_PROFILE_OPTIONS.map((opt) => (
                  <option
                    key={opt.value}
                    value={opt.value}
                    disabled={opt.value !== 'superhuman' && !state.hasHumanModel}
                  >
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <span className="badge">
              第 {state.turn} 手 · 轮到{state.nextPlayer === 'B' ? '黑方' : '白方'}
            </span>
            <span className="badge">
              黑提 {state.captures.B} / 白提 {state.captures.W}
            </span>
            {state.evaluation && (
              <span className="badge badge-eval">
                黑胜率 {(state.evaluation.blackWinrate * 100).toFixed(1)}% ·{' '}
                {state.evaluation.blackScoreLead >= 0
                  ? `黑 +${state.evaluation.blackScoreLead.toFixed(1)}`
                  : `白 +${Math.abs(state.evaluation.blackScoreLead).toFixed(1)}`}
              </span>
            )}
            {state.hasUnsavedChanges && <span className="badge badge-dirty">未保存</span>}
          </div>

          <div className="top-actions">
            <button className="btn" onClick={saveGame}>
              保存
            </button>
            <button className="btn" onClick={handleClickOpenGame}>
              打开棋局
            </button>
            <button className="btn btn-primary" onClick={handleClickNewGame}>
              重新开局
            </button>
          </div>
        </header>

        {state.gameResult && (
          <div className="game-over-banner">
            <strong>对局结束：</strong>
            {state.gameResult.summary}
          </div>
        )}

        <div className="board-stage">
          <GoBoard
            state={state}
            isSubmitting={isSubmitting}
            pendingCoord={pendingCoord}
            activeVariation={activeVariation}
            onPendingChange={setPendingCoord}
            onConfirmMove={playMove}
            onSelectRegion={selectRegion}
            onStepVariation={stepVariation}
            onCloseVariation={closeVariation}
            onIllegalClick={(msg) => showToast('error', msg)}
          />
        </div>

        <footer className="bottom-bar">
          <button
            className="btn"
            disabled={!state.permissions.canUndo || isSubmitting}
            onClick={undo}
            title={state.permissions.canUndo ? '悔棋（回退两手）' : '当前不可悔棋'}
          >
            悔棋
          </button>
          <button
            className="btn"
            disabled={!state.permissions.canPass || isSubmitting}
            onClick={handleClickPass}
          >
            停着 (Pass)
          </button>
          {state.boardMode === 'local_trial' ? (
            <button className="btn btn-primary" onClick={exitLocalTrial}>
              退出试炼，回到实战
            </button>
          ) : (
            <button
              className="btn"
              disabled={!state.permissions.canPlayMove || isSubmitting}
              onClick={() => enterLocalTrial()}
            >
              局部试炼
            </button>
          )}
        </footer>
      </main>

      <ChatPanel
        state={state}
        toolStatus={toolStatus}
        onSendMessage={sendChat}
        onSelectChoice={selectChoice}
        onOpenVariation={openVariation}
      />

      {modal?.type === 'unsaved' && (
        <UnsavedConfirmModal
          actionLabel={modal.next === 'new_game' ? '重新开局' : '打开现有棋局'}
          onSaveAndContinue={handleUnsavedSave}
          onDiscardAndContinue={handleUnsavedDiscard}
          onCancel={() => setModal(null)}
        />
      )}

      {modal?.type === 'new_game' && (
        <NewGameModal
          defaultBoardSize={state.boardSize}
          defaultUserColor={state.userColor}
          defaultOpponentProfile={state.opponentProfile}
          hasHumanModel={state.hasHumanModel}
          onConfirm={handleConfirmNewGame}
          onCancel={() => setModal(null)}
        />
      )}

      {modal?.type === 'open_game' && (
        <LoadGameModal
          games={savedGames}
          onSelect={handleSelectSavedGame}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === 'pass_confirm' && (
        <PassConfirmModal
          onConfirm={() => {
            pass();
            setModal(null);
          }}
          onCancel={() => setModal(null)}
        />
      )}
    </div>
  );
};
