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
  ConceptDemoModal,
  ImportSgfModal,
  KataGoBackendModal,
  LoadGameModal,
  NewGameModal,
  PassConfirmModal,
  StartMatchFromStudyModal,
  UnsavedConfirmModal,
  type ConceptItem,
  type KataGoBackendStatus
} from './components/Modals';

type ModalFlow =
  | null
  | { type: 'unsaved'; next: 'new_game' | 'open_game' | 'start_from_study' }
  | { type: 'new_game'; forceDiscardUnsaved: boolean }
  | { type: 'open_game'; forceDiscardUnsaved: boolean }
  | { type: 'start_from_study'; forceDiscardUnsaved: boolean }
  | { type: 'concepts' }
  | { type: 'backend' }
  | { type: 'import_sgf' }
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
    exitLocalTrial,
    enterStudy,
    returnToMatch,
    studySetSubMode,
    studySetBrush,
    studyEditStone,
    studySetNextPlayer,
    studyClear,
    studyResetToBase,
    studyAnalyze,
    studyLoadConcept,
    startMatchFromStudy,
    toggleHeatmap,
    importSgf,
    exportSgf,
    sgfStep,
    sgfSelectBranch
  } = useGameStore();

  const [modal, setModal] = useState<ModalFlow>(null);
  const [concepts, setConcepts] = useState<ConceptItem[]>([]);
  const [backendStatus, setBackendStatus] = useState<KataGoBackendStatus | null>(null);

  const refreshBackendStatus = React.useCallback(async () => {
    try {
      const res = await fetch('/api/katago/backend');
      if (res.ok) {
        const data = (await res.json()) as KataGoBackendStatus;
        setBackendStatus(data);
      }
    } catch {
      // Ignore fetch errors during initial connect
    }
  }, []);

  useEffect(() => {
    connect();
    void refreshBackendStatus();
  }, [connect, refreshBackendStatus]);

  const loadConceptsList = async () => {
    if (concepts.length === 0) {
      try {
        const res = await fetch('/api/concepts');
        if (res.ok) {
          const data = (await res.json()) as { concepts: ConceptItem[] };
          setConcepts(data.concepts ?? []);
        }
      } catch {
        // Ignore network fetch error; modal shows fallback message if empty
      }
    }
    setModal({ type: 'concepts' });
  };

  if (!state) {
    return (
      <div className="loading-screen">
        {connected ? '正在同步棋盘状态...' : '正在连接 KataGo-Coach 本地服务...'}
      </div>
    );
  }

  const isStudyMode = state.workspaceMode === 'study';
  const heatmapEnabled = Boolean(state.heatmap?.enabled);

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

  const handleClickStartMatchFromStudy = () => {
    if (state.suspendedMatch?.hasUnsavedChanges) {
      setModal({ type: 'unsaved', next: 'start_from_study' });
    } else {
      setModal({ type: 'start_from_study', forceDiscardUnsaved: false });
    }
  };

  const handleClickPass = () => {
    if (!isStudyMode && state.lastMove?.coord === 'pass') {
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

  const handleConfirmStartFromStudy = (
    userColor: StoneColor,
    opponentProfile: OpponentProfile,
    komi: number
  ) => {
    const force = modal?.type === 'start_from_study' ? modal.forceDiscardUnsaved : false;
    startMatchFromStudy({ userColor, opponentProfile, komi, forceDiscardUnsaved: force });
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
        {/* Top workspace mode switcher + status bar */}
        <header className="top-bar">
          <div className="status-badges">
            <div className="mode-switcher" role="tablist" aria-label="工作台模式">
              <button
                type="button"
                role="tab"
                aria-selected={!isStudyMode}
                className={`mode-tab ${!isStudyMode ? 'active' : ''}`}
                disabled={!isStudyMode || state.controlState === 'AI_THINKING'}
                onClick={returnToMatch}
              >
                实战对弈
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={isStudyMode}
                className={`mode-tab ${isStudyMode ? 'active' : ''}`}
                disabled={isStudyMode || state.controlState === 'AI_THINKING'}
                onClick={() => enterStudy({ copyFromMatch: false })}
              >
                摆棋白板
              </button>
            </div>

            <span className="badge badge-size">
              {state.boardSize}×{state.boardSize}
            </span>

            {!isStudyMode && (
              <>
                <span
                  className={`badge ${state.boardMode === 'local_trial' ? 'badge-trial' : ''}`}
                >
                  {state.boardMode === 'local_trial' ? '局部试炼' : '正式对弈'}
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
                    onChange={(e) =>
                      handleChangeOpponentProfile(e.target.value as OpponentProfile)
                    }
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
              </>
            )}

            {isStudyMode && state.studyState?.conceptTitle && (
              <span className="badge badge-concept">
                演示：{state.studyState.conceptTitle}
              </span>
            )}

            <span className="badge">
              {isStudyMode && state.studyState?.subMode === 'setup'
                ? `摆子编辑 · ${state.nextPlayer === 'B' ? '黑先' : '白先'}`
                : `第 ${state.turn} 手 · 轮到${state.nextPlayer === 'B' ? '黑方' : '白方'}`}
            </span>

            {!isStudyMode && (
              <span className="badge">
                黑提 {state.captures.B} / 白提 {state.captures.W}
              </span>
            )}

            {state.evaluation && (
              <span className="badge badge-eval">
                黑胜率 {(state.evaluation.blackWinrate * 100).toFixed(1)}% ·{' '}
                {state.evaluation.blackScoreLead >= 0
                  ? `黑 +${state.evaluation.blackScoreLead.toFixed(1)}`
                  : `白 +${Math.abs(state.evaluation.blackScoreLead).toFixed(1)}`}
              </span>
            )}

            {!isStudyMode && state.hasUnsavedChanges && (
              <span className="badge badge-dirty">未保存</span>
            )}
          </div>

          <div className="top-actions">
            <button
              className={`btn btn-backend ${
                backendStatus?.mode === 'colab'
                  ? backendStatus.colab.healthy
                    ? 'backend-colab-ok'
                    : 'backend-colab-warn'
                  : ''
              }`}
              onClick={() => {
                void refreshBackendStatus();
                setModal({ type: 'backend' });
              }}
              title="切换本地 KataGo 后端或 Google Colab GPU 后端"
            >
              引擎：
              {backendStatus?.mode === 'colab'
                ? `Google Colab${backendStatus.colab.healthy ? ' ●' : ' ○'}`
                : backendStatus?.mode === 'real'
                  ? '本地 KataGo'
                  : 'Mock'}
            </button>

            <button
              className={`btn ${heatmapEnabled ? 'btn-active' : ''}`}
              onClick={() => toggleHeatmap(!heatmapEnabled)}
              title="开启/关闭 KataGo 领地与死子热力图"
            >
              {heatmapEnabled ? '关闭热力图' : '领地热力图'}
            </button>

            <button
              className="btn"
              onClick={() => setModal({ type: 'import_sgf' })}
              title="导入标准 .sgf 棋谱并在白板打谱"
            >
              导入 SGF
            </button>

            <button
              className="btn"
              onClick={exportSgf}
              title="将当前对局或白板局面导出为标准 .sgf 文件"
            >
              导出 SGF
            </button>

            {!isStudyMode ? (
              <>
                <button
                  className="btn"
                  disabled={state.controlState === 'AI_THINKING'}
                  onClick={() => enterStudy({ copyFromMatch: true })}
                  title="把当前实战局面拷贝到临时白板自由拆解，原实战后台挂起不受影响"
                >
                  复制到白板
                </button>
                <button className="btn" onClick={saveGame}>
                  保存
                </button>
                <button className="btn" onClick={handleClickOpenGame}>
                  打开棋局
                </button>
                <button className="btn btn-primary" onClick={handleClickNewGame}>
                  重新开局
                </button>
              </>
            ) : (
              <>
                <button className="btn" onClick={loadConceptsList}>
                  基础概念演示
                </button>
                <button className="btn" onClick={studyAnalyze}>
                  KataGo 分析
                </button>
                <button className="btn btn-primary" onClick={handleClickStartMatchFromStudy}>
                  从当前局面开战
                </button>
              </>
            )}
          </div>
        </header>

        {/* Scheme B suspended match banner in ephemeral study mode */}
        {isStudyMode && state.suspendedMatch && (
          <div className="suspended-match-banner" role="status">
            <span>
              📋 当前为<strong>临时摆棋白板</strong>（无需保存） · 后台已挂起{' '}
              <strong>
                {state.suspendedMatch.boardSize}×{state.suspendedMatch.boardSize} 实战第{' '}
                {state.suspendedMatch.turn} 手
              </strong>
              {state.suspendedMatch.hasUnsavedChanges ? '（未保存）' : ''}
            </span>
            <button className="btn btn-primary btn-xs" onClick={returnToMatch}>
              ← 返回实战
            </button>
          </div>
        )}

        {!isStudyMode && state.gameResult && (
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
            onStudyEditStone={(coord) => studyEditStone(coord)}
            onSelectRegion={selectRegion}
            onStepVariation={stepVariation}
            onCloseVariation={closeVariation}
            onIllegalClick={(msg) => showToast('error', msg)}
          />
        </div>

        {/* Bottom action bar (mode-aware) */}
        {isStudyMode && state.studyState?.sgfMeta && (
          <div className="sgf-replay-bar">
            <div className="sgf-replay-row">
              <div className="sgf-replay-meta">
                <strong>{state.studyState.sgfMeta.title || 'SGF 打谱'}</strong>
                {(state.studyState.sgfMeta.playerBlack || state.studyState.sgfMeta.playerWhite) && (
                  <span className="muted-text">
                    {state.studyState.sgfMeta.playerBlack || '黑'}
                    {state.studyState.sgfMeta.blackRank ? `(${state.studyState.sgfMeta.blackRank})` : ''}
                    {' vs '}
                    {state.studyState.sgfMeta.playerWhite || '白'}
                    {state.studyState.sgfMeta.whiteRank ? `(${state.studyState.sgfMeta.whiteRank})` : ''}
                    {state.studyState.sgfMeta.result ? ` · ${state.studyState.sgfMeta.result}` : ''}
                  </span>
                )}
              </div>

              <div className="sgf-replay-controls">
                <button
                  className="btn btn-xs"
                  disabled={state.studyState.sgfMeta.currentStep === 0}
                  onClick={() => sgfStep({ step: 0 })}
                  title="回到首手"
                >
                  ⏮
                </button>
                <button
                  className="btn btn-xs"
                  disabled={state.studyState.sgfMeta.currentStep === 0}
                  onClick={() => sgfStep({ delta: -1 })}
                  title="上一手"
                >
                  ◀
                </button>
                <input
                  type="range"
                  min={0}
                  max={state.studyState.sgfMeta.totalSteps}
                  value={state.studyState.sgfMeta.currentStep}
                  onChange={(e) => sgfStep({ step: Number(e.target.value) })}
                  className="sgf-replay-slider"
                />
                <button
                  className="btn btn-xs"
                  disabled={
                    state.studyState.sgfMeta.currentStep >= state.studyState.sgfMeta.totalSteps
                  }
                  onClick={() => sgfStep({ delta: 1 })}
                  title="下一手"
                >
                  ▶
                </button>
                <button
                  className="btn btn-xs"
                  disabled={
                    state.studyState.sgfMeta.currentStep >= state.studyState.sgfMeta.totalSteps
                  }
                  onClick={() => sgfStep({ step: state.studyState!.sgfMeta!.totalSteps })}
                  title="跳至末手"
                >
                  ⏭
                </button>
                <span className="sgf-step-badge">
                  {state.studyState.sgfMeta.currentStep} / {state.studyState.sgfMeta.totalSteps}
                </span>
              </div>
            </div>

            {state.studyState.sgfMeta.branches.length > 1 && (
              <div className="sgf-branches-row">
                <span className="muted-text">分支选择：</span>
                {state.studyState.sgfMeta.branches.map((b) => (
                  <button
                    key={b.index}
                    className={`btn btn-xs ${b.index === 0 ? 'btn-primary' : ''}`}
                    onClick={() => sgfSelectBranch(b.index)}
                    title={b.comment || b.label}
                  >
                    {b.label}
                    {b.moveCoord ? ` (${b.player === 'B' ? '黑' : '白'} ${b.moveCoord})` : ''}
                  </button>
                ))}
              </div>
            )}

            {state.studyState.sgfMeta.currentComment && (
              <div className="sgf-comment-box">{state.studyState.sgfMeta.currentComment}</div>
            )}
          </div>
        )}

        {!isStudyMode ? (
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
        ) : (
          <footer className="bottom-bar study-toolbar">
            <div className="toolbar-group">
              <button
                className={`btn btn-xs ${state.studyState?.subMode === 'setup' ? 'btn-active' : ''}`}
                disabled={state.controlState !== 'FREE_STUDY'}
                onClick={() => studySetSubMode('setup')}
              >
                摆子编辑
              </button>
              <button
                className={`btn btn-xs ${state.studyState?.subMode === 'explore' ? 'btn-active' : ''}`}
                disabled={state.controlState !== 'FREE_STUDY'}
                onClick={() => studySetSubMode('explore')}
              >
                自由试下
              </button>
            </div>

            {state.studyState?.subMode === 'setup' ? (
              <>
                <div className="toolbar-group">
                  <button
                    className={`btn btn-xs ${state.studyState.brush === 'B' ? 'btn-active' : ''}`}
                    disabled={state.controlState !== 'FREE_STUDY'}
                    onClick={() => studySetBrush('B')}
                  >
                    ● 摆黑
                  </button>
                  <button
                    className={`btn btn-xs ${state.studyState.brush === 'W' ? 'btn-active' : ''}`}
                    disabled={state.controlState !== 'FREE_STUDY'}
                    onClick={() => studySetBrush('W')}
                  >
                    ○ 摆白
                  </button>
                  <button
                    className={`btn btn-xs ${state.studyState.brush === 'erase' ? 'btn-active' : ''}`}
                    disabled={state.controlState !== 'FREE_STUDY'}
                    onClick={() => studySetBrush('erase')}
                  >
                    擦除
                  </button>
                </div>

                <div className="toolbar-group">
                  {([9, 13, 19] as BoardSize[]).map((sz) => (
                    <button
                      key={sz}
                      className={`btn btn-xs ${state.boardSize === sz ? 'btn-active' : ''}`}
                      disabled={state.controlState !== 'FREE_STUDY'}
                      onClick={() => studyClear(sz)}
                    >
                      {sz}路
                    </button>
                  ))}
                  <button
                    className="btn btn-xs"
                    disabled={state.controlState !== 'FREE_STUDY'}
                    onClick={() => studyClear()}
                  >
                    清空
                  </button>
                </div>
              </>
            ) : (
              <div className="toolbar-group">
                <button
                  className="btn btn-xs"
                  disabled={!state.permissions.canUndo || isSubmitting}
                  onClick={undo}
                >
                  退回一手
                </button>
                <button
                  className="btn btn-xs"
                  disabled={!state.permissions.canPass || isSubmitting}
                  onClick={handleClickPass}
                >
                  停着
                </button>
                <button
                  className="btn btn-xs"
                  disabled={state.controlState !== 'FREE_STUDY' || state.turn === 0}
                  onClick={studyResetToBase}
                >
                  回到基准盘面
                </button>
              </div>
            )}

            <div className="toolbar-group">
              <button
                className="btn btn-xs"
                disabled={state.controlState !== 'FREE_STUDY'}
                onClick={() => studySetNextPlayer(state.nextPlayer === 'B' ? 'W' : 'B')}
                title="切换当前轮到谁落子"
              >
                当前：{state.nextPlayer === 'B' ? '黑先' : '白先'} ⇄
              </button>
            </div>
          </footer>
        )}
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
          actionLabel={
            modal.next === 'new_game'
              ? '重新开局'
              : modal.next === 'open_game'
                ? '打开现有棋局'
                : '从当前白板局面开启新实战'
          }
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

      {modal?.type === 'start_from_study' && (
        <StartMatchFromStudyModal
          boardSize={state.boardSize}
          nextPlayer={state.nextPlayer}
          defaultOpponentProfile={state.opponentProfile}
          hasHumanModel={state.hasHumanModel}
          onConfirm={handleConfirmStartFromStudy}
          onCancel={() => setModal(null)}
        />
      )}

      {modal?.type === 'concepts' && (
        <ConceptDemoModal
          concepts={concepts}
          onSelect={(conceptId) => {
            studyLoadConcept(conceptId);
            setModal(null);
          }}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === 'open_game' && (
        <LoadGameModal
          games={savedGames}
          onSelect={handleSelectSavedGame}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === 'backend' && (
        <KataGoBackendModal
          backend={backendStatus}
          onRefreshBackend={refreshBackendStatus}
          onSuccessToast={(msg) => showToast('info', msg)}
          onClose={() => setModal(null)}
        />
      )}

      {modal?.type === 'import_sgf' && (
        <ImportSgfModal
          onImport={(sgfContent) => importSgf(sgfContent)}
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
