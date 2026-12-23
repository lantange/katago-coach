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
  ImportSgfModal,
  KataGoBackendModal,
  LoadGameModal,
  NewGameModal,
  PassConfirmModal,
  PatternLibraryModal,
  StartMatchFromStudyModal,
  UnsavedConfirmModal,
  ZeroLibertyConfirmModal,
  type KataGoBackendStatus
} from './components/Modals';

type ModalFlow =
  | null
  | { type: 'unsaved'; next: 'new_game' | 'open_game' | 'start_from_study' }
  | { type: 'new_game'; forceDiscardUnsaved: boolean }
  | { type: 'open_game'; forceDiscardUnsaved: boolean }
  | { type: 'start_from_study'; forceDiscardUnsaved: boolean }
  | { type: 'patterns' }
  | { type: 'backend' }
  | { type: 'import_sgf' }
  | { type: 'pass_confirm' }
  | {
      type: 'zero_liberty_confirm';
      coords: string[];
      next: 'explore' | 'analyze' | 'start_from_study' | 'heatmap';
    };

export const App: React.FC = () => {
  const {
    connected,
    isSubmitting,
    state,
    pendingCoord,
    savedGames,
    toast,
    toolStatus,
    liveAgentTrace,
    activeVariation,
    predictionEnabled,
    predictionVisits,
    prediction,
    predictionLoadingCoord,
    selectionTool,
    connect,
    setSelectionTool,
    setPendingCoord,
    setPredictionEnabled,
    setPredictionVisits,
    requestPrediction,
    clearPrediction,
    showToast,
    openVariation,
    stepVariation,
    closeVariation,
    playMove,
    pass,
    undo,
    redo,
    saveGame,
    newGame,
    setOpponentProfile,
    listGames,
    loadGame,
    sendChat,
    selectChoice,
    exitLocalTrial,
    enterStudy,
    returnToMatch,
    studySetSubMode,
    studyRemoveZeroLiberty,
    studySetBrush,
    studyEditStone,
    studySetNextPlayer,
    studyClear,
    studyResetToBase,
    studyAnalyze,
    studyLoadPattern,
    startMatchFromStudy,
    toggleHeatmap,
    importSgf,
    exportSgf,
    sgfStep,
    sgfSelectBranch,
    updateSelection,
    clearOverlay,
    respondHumanQuestion
  } = useGameStore();

  const [modal, setModal] = useState<ModalFlow>(null);
  const [backendStatus, setBackendStatus] = useState<KataGoBackendStatus | null>(null);
  const [visitsDraft, setVisitsDraft] = useState<string>(String(predictionVisits));
  const [showAdvancedSelection, setShowAdvancedSelection] = useState<boolean>(false);

  useEffect(() => {
    setVisitsDraft(String(predictionVisits));
  }, [predictionVisits]);

  const commitVisitsDraft = (raw: string) => {
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) {
      setVisitsDraft(String(predictionVisits));
      return;
    }
    const clamped = Math.max(10, Math.min(1000, parsed));
    setPredictionVisits(clamped);
    setVisitsDraft(String(clamped));
  };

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

  const zeroLibertyCoords = isStudyMode ? (state.studyState?.zeroLibertyCoords ?? []) : [];

  const proceedStartMatchFromStudy = () => {
    if (state.suspendedMatch?.hasUnsavedChanges) {
      setModal({ type: 'unsaved', next: 'start_from_study' });
    } else {
      setModal({ type: 'start_from_study', forceDiscardUnsaved: false });
    }
  };

  const handleClickStartMatchFromStudy = () => {
    if (zeroLibertyCoords.length > 0) {
      setModal({
        type: 'zero_liberty_confirm',
        coords: zeroLibertyCoords,
        next: 'start_from_study'
      });
      return;
    }
    proceedStartMatchFromStudy();
  };

  const handleClickStudyExplore = () => {
    if (zeroLibertyCoords.length > 0) {
      setModal({
        type: 'zero_liberty_confirm',
        coords: zeroLibertyCoords,
        next: 'explore'
      });
      return;
    }
    studySetSubMode('explore');
  };

  const handleClickStudyAnalyze = () => {
    if (zeroLibertyCoords.length > 0) {
      setModal({
        type: 'zero_liberty_confirm',
        coords: zeroLibertyCoords,
        next: 'analyze'
      });
      return;
    }
    studyAnalyze();
  };

  const handleClickToggleHeatmap = () => {
    if (isStudyMode && !heatmapEnabled && zeroLibertyCoords.length > 0) {
      setModal({
        type: 'zero_liberty_confirm',
        coords: zeroLibertyCoords,
        next: 'heatmap'
      });
      return;
    }
    toggleHeatmap(!heatmapEnabled);
  };

  const handleConfirmClearZeroLiberty = () => {
    if (modal?.type !== 'zero_liberty_confirm') return;
    const { coords, next } = modal;
    setModal(null);
    if (next === 'explore') {
      studyRemoveZeroLiberty(true);
      showToast('info', `已清理 ${coords.length} 颗无气棋子并切换至自由试下`);
      return;
    }
    studyRemoveZeroLiberty(false);
    showToast('info', `已清理 ${coords.length} 颗无气棋子`);
    if (next === 'analyze') {
      studyAnalyze();
    } else if (next === 'heatmap') {
      toggleHeatmap(true);
    } else if (next === 'start_from_study') {
      proceedStartMatchFromStudy();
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
                disabled={
                  !isStudyMode ||
                  state.controlState === 'AI_THINKING' ||
                  state.controlState === 'AGENT_RUNNING'
                }
                onClick={returnToMatch}
              >
                实战对弈
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={isStudyMode}
                className={`mode-tab ${isStudyMode ? 'active' : ''}`}
                disabled={
                  isStudyMode ||
                  state.controlState === 'AI_THINKING' ||
                  state.controlState === 'AGENT_RUNNING'
                }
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
                    disabled={
                    state.controlState === 'AI_THINKING' ||
                    state.controlState === 'AGENT_RUNNING'
                  }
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

            {isStudyMode && state.studyState?.activePattern && (
              <span
                className="badge badge-concept"
                title={state.studyState.activePattern.purpose}
              >
                题库：{state.studyState.activePattern.name} ({state.studyState.activePattern.difficulty_hint})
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
              className={`btn ${selectionTool ? 'btn-active' : ''}`}
              onClick={() => setSelectionTool(selectionTool ? null : 'points')}
              title="在左盘选中目标棋块、允许落子空点、安全外墙或拟补子，随提问自动发给教练"
            >
              {selectionTool
                ? '退出选区'
                : state.boardSelection
                  ? `选区工具 (${
                      state.boardSelection.allowedPoints.length +
                      state.boardSelection.targetGroupIds.length +
                      state.boardSelection.assumedSafeGroupIds.length +
                      state.boardSelection.patchStones.length
                    })`
                  : '选区工具'}
            </button>

            <button
              className={`btn ${heatmapEnabled ? 'btn-active' : ''}`}
              onClick={handleClickToggleHeatmap}
              title="开启/关闭 KataGo 领地与死子热力图"
            >
              {heatmapEnabled ? '关闭热力图' : '领地热力图'}
            </button>

            <div
              className={`prediction-control ${predictionEnabled ? 'active' : ''}`}
              title="开启后，在实战落子或白板自由试下中悬停合法空点，自动预测后续棋局走势"
            >
              <button
                className={`btn ${predictionEnabled ? 'btn-active' : ''}`}
                onClick={() => setPredictionEnabled(!predictionEnabled)}
              >
                {predictionEnabled ? '关闭预测' : '走法预测'}
              </button>
              <label className="prediction-visits-wrap" title="预测搜索次数（10-1000 visits，默认 50）">
                <input
                  type="number"
                  className="prediction-visits-input"
                  min={10}
                  max={1000}
                  step={10}
                  value={visitsDraft}
                  onChange={(e) => {
                    const next = e.target.value;
                    setVisitsDraft(next);
                    const parsed = Number.parseInt(next, 10);
                    if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 1000) {
                      setPredictionVisits(parsed);
                    }
                  }}
                  onBlur={() => commitVisitsDraft(visitsDraft)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      commitVisitsDraft(visitsDraft);
                      (e.target as HTMLInputElement).blur();
                    }
                  }}
                  aria-label="走法预测 visits 设置"
                />
                <span className="prediction-visits-unit">v</span>
              </label>
            </div>

            <button
              className="btn"
              onClick={() => setModal({ type: 'patterns' })}
              title="从内置 4951 条死活题、手筋、定式与职业名局资产库中检索并载入白板"
            >
              棋谱/题库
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
                  disabled={
                    state.controlState === 'AI_THINKING' ||
                    state.controlState === 'AGENT_RUNNING'
                  }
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
                <button className="btn" onClick={handleClickStudyAnalyze}>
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

        {selectionTool && (
          <div className="selection-toolbar" role="toolbar" aria-label="编辑器选区工具">
            <div className="selection-toolbar-row">
              <span className="selection-toolbar-title">🎯 选区：</span>
              <button
                className={`btn btn-xs ${selectionTool === 'points' ? 'btn-active' : ''}`}
                onClick={() => setSelectionTool('points')}
                title="拖动框选或单击逐点增减允许落子空点"
              >
                空点范围 ({state.boardSelection?.allowedPoints.length ?? 0})
              </button>
              <button
                className={`btn btn-xs ${selectionTool === 'target_group' ? 'btn-active' : ''}`}
                onClick={() => setSelectionTool('target_group')}
                title="点击任意棋子选中整块目标棋"
              >
                目标棋块 ({state.boardSelection?.targetGroupIds.length ?? 0})
              </button>
              <button
                className={`btn btn-xs ${showAdvancedSelection ? 'btn-active' : ''}`}
                onClick={() => setShowAdvancedSelection((v) => !v)}
                title="展开/收起死活证明高级前提（安全外墙、临时拟补子）"
              >
                高级前提 {showAdvancedSelection ? '▾' : '▸'}
              </button>
              {showAdvancedSelection && (
                <>
                  <button
                    className={`btn btn-xs ${selectionTool === 'safe_group' ? 'btn-active' : ''}`}
                    onClick={() => setSelectionTool('safe_group')}
                    title="点击外围棋子标记为确认安全外墙"
                  >
                    安全外墙 ({state.boardSelection?.assumedSafeGroupIds.length ?? 0})
                  </button>
                  <button
                    className={`btn btn-xs ${selectionTool === 'patch_B' ? 'btn-active' : ''}`}
                    onClick={() => setSelectionTool('patch_B')}
                    title="在空点添加/取消临时拟补黑子（不改主棋谱）"
                  >
                    拟补黑
                  </button>
                  <button
                    className={`btn btn-xs ${selectionTool === 'patch_W' ? 'btn-active' : ''}`}
                    onClick={() => setSelectionTool('patch_W')}
                    title="在空点添加/取消临时拟补白子（不改主棋谱）"
                  >
                    拟补白
                  </button>
                </>
              )}
              <button
                className="btn btn-xs"
                disabled={!state.boardSelection}
                onClick={() => updateSelection(null)}
              >
                清空
              </button>
              {state.pendingHumanQuestion?.expectBoardInput === 'selection' && (
                <button
                  className="btn btn-primary btn-xs"
                  onClick={() => {
                    respondHumanQuestion({
                      questionId: state.pendingHumanQuestion!.questionId,
                      includeBoardSelection: true
                    });
                    setSelectionTool(null);
                  }}
                >
                  提交选区给教练
                </button>
              )}
            </div>
            <div className="selection-toolbar-hint">
              {selectionTool === 'points'
                ? '拖动框选或单击逐点增减允许落子的范围（实战选好后可输入 /trial 开启局部试炼）'
                : selectionTool === 'target_group'
                  ? '点击棋盘上任意一颗子，选中整块要研究的棋'
                  : selectionTool === 'safe_group'
                    ? '点击外围棋子，标记为“绝对安全、不会被打破的外墙”'
                    : selectionTool === 'patch_B'
                      ? '点击空点放置/取消临时假设黑子（不改动真实棋谱）'
                      : '点击空点放置/取消临时假设白子（如临时堵住漏风口，不改动真实棋谱）'}
            </div>
          </div>
        )}

        <div className="board-stage">
          <GoBoard
            state={state}
            isSubmitting={isSubmitting}
            pendingCoord={pendingCoord}
            activeVariation={activeVariation}
            predictionEnabled={predictionEnabled}
            predictionVisits={predictionVisits}
            prediction={prediction}
            predictionLoadingCoord={predictionLoadingCoord}
            selectionTool={selectionTool}
            onPendingChange={setPendingCoord}
            onConfirmMove={playMove}
            onStudyEditStone={(coord) => studyEditStone(coord)}
            onUpdateSelection={updateSelection}
            onClearOverlay={clearOverlay}
            onStepVariation={stepVariation}
            onCloseVariation={closeVariation}
            onRequestPrediction={requestPrediction}
            onClearPrediction={clearPrediction}
            onIllegalClick={(msg) => showToast('error', msg)}
          />
        </div>

        {/* Bottom action bar (mode-aware) */}
        {isStudyMode && state.studyState?.sgfMeta && (
          <div className="sgf-replay-bar">
            {state.studyState.activePattern && (
              <div className="pattern-active-banner">
                <div className="pattern-active-info">
                  <span className="pattern-badge pattern-badge-cat">
                    {state.studyState.activePattern.difficulty_hint}
                  </span>
                  <strong>{state.studyState.activePattern.name}</strong>
                  {state.studyState.activePattern.purpose && (
                    <span className="muted-text">· {state.studyState.activePattern.purpose}</span>
                  )}
                </div>
                <button
                  className="btn btn-xs"
                  onClick={() => setModal({ type: 'patterns' })}
                  title="切换其他题库题目或棋谱"
                >
                  换一题
                </button>
              </div>
            )}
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
            {state.boardMode === 'local_trial' && (
              <button className="btn btn-primary" onClick={exitLocalTrial}>
                退出试炼，回到实战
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
                onClick={handleClickStudyExplore}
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
                  title={state.permissions.canUndo ? '退回一手' : '当前没有可退回的着法'}
                >
                  退回一手
                </button>
                <button
                  className="btn btn-xs"
                  disabled={!state.permissions.canRedo || isSubmitting}
                  onClick={redo}
                  title={state.permissions.canRedo ? '前进一手（恢复刚退回的着法）' : '当前没有可前进的着法'}
                >
                  前进一手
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
        liveAgentTrace={liveAgentTrace}
        onSendMessage={sendChat}
        onSelectChoice={selectChoice}
        onRespondHumanQuestion={respondHumanQuestion}
        onOpenSelectionTool={() => setSelectionTool('points')}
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

      {modal?.type === 'patterns' && (
        <PatternLibraryModal
          onSelect={(patternId) => {
            studyLoadPattern(patternId);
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

      {modal?.type === 'zero_liberty_confirm' && (
        <ZeroLibertyConfirmModal
          coords={modal.coords}
          actionLabel={
            modal.next === 'explore'
              ? '切换至自由试下'
              : modal.next === 'analyze'
                ? 'KataGo 分析'
                : modal.next === 'heatmap'
                  ? '开启领地热力图'
                  : '从当前局面开战'
          }
          onConfirm={handleConfirmClearZeroLiberty}
          onCancel={() => setModal(null)}
        />
      )}
    </div>
  );
};
