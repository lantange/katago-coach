import React, { useCallback, useEffect, useState } from 'react';
import {
  getOpponentProfileLabel,
  OPPONENT_PROFILE_OPTIONS,
  type BoardSize,
  type OpponentProfile,
  type PatternCategory,
  type PatternLibrarySummary,
  type PatternRegionType,
  type PatternSearchResult,
  type PatternSummary,
  type SavedGameMeta,
  type StoneColor
} from '@katago-coach/shared';

export const UnsavedConfirmModal: React.FC<{
  actionLabel: string;
  onSaveAndContinue: () => void;
  onDiscardAndContinue: () => void;
  onCancel: () => void;
}> = ({ actionLabel, onSaveAndContinue, onDiscardAndContinue, onCancel }) => (
  <div className="modal-backdrop">
    <div className="modal-card">
      <h3>当前对局尚未保存</h3>
      <p>当前棋局或对话有未保存的改动，在「{actionLabel}」前是否先保存到本地？</p>
      <div className="modal-actions">
        <button className="btn btn-primary" onClick={onSaveAndContinue}>
          保存并继续
        </button>
        <button className="btn btn-danger" onClick={onDiscardAndContinue}>
          不保存
        </button>
        <button className="btn" onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  </div>
);

export const NewGameModal: React.FC<{
  defaultBoardSize: BoardSize;
  defaultUserColor: StoneColor;
  defaultOpponentProfile: OpponentProfile;
  hasHumanModel: boolean;
  onConfirm: (boardSize: BoardSize, userColor: StoneColor, opponentProfile: OpponentProfile) => void;
  onCancel: () => void;
}> = ({
  defaultBoardSize,
  defaultUserColor,
  defaultOpponentProfile,
  hasHumanModel,
  onConfirm,
  onCancel
}) => {
  const [boardSize, setBoardSize] = useState<BoardSize>(defaultBoardSize);
  const [userColor, setUserColor] = useState<StoneColor>(defaultUserColor);
  const [opponentProfile, setOpponentProfile] = useState<OpponentProfile>(defaultOpponentProfile);

  return (
    <div className="modal-backdrop">
      <div className="modal-card">
        <h3>新建对局</h3>
        <div className="form-group">
          <label>棋盘大小</label>
          <div className="radio-row">
            {([9, 13, 19] as BoardSize[]).map((sz) => (
              <button
                key={sz}
                type="button"
                className={`pill-btn ${boardSize === sz ? 'active' : ''}`}
                onClick={() => setBoardSize(sz)}
              >
                {sz} × {sz}
              </button>
            ))}
          </div>
        </div>
        <div className="form-group">
          <label>谁先手</label>
          <div className="radio-row">
            <button
              type="button"
              className={`pill-btn ${userColor === 'B' ? 'active' : ''}`}
              onClick={() => setUserColor('B')}
            >
              我执黑（我先手）
            </button>
            <button
              type="button"
              className={`pill-btn ${userColor === 'W' ? 'active' : ''}`}
              onClick={() => setUserColor('W')}
            >
              AI 执黑（AI 先手）
            </button>
          </div>
        </div>
        <div className="form-group">
          <label htmlFor="new-game-opponent-profile">对手级别（对弈中可随时动态调整）</label>
          <select
            id="new-game-opponent-profile"
            className="modal-select"
            value={opponentProfile}
            onChange={(e) => setOpponentProfile(e.target.value as OpponentProfile)}
          >
            {OPPONENT_PROFILE_OPTIONS.map((opt) => (
              <option
                key={opt.value}
                value={opt.value}
                disabled={opt.value !== 'superhuman' && !hasHumanModel}
              >
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <div className="modal-actions">
          <button
            className="btn btn-primary"
            onClick={() => onConfirm(boardSize, userColor, opponentProfile)}
          >
            开始新局
          </button>
          <button className="btn" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
};

export const LoadGameModal: React.FC<{
  games: SavedGameMeta[];
  onSelect: (gameId: string) => void;
  onClose: () => void;
}> = ({ games, onSelect, onClose }) => (
  <div className="modal-backdrop">
    <div className="modal-card modal-wide">
      <h3>打开现有棋局</h3>
      {games.length === 0 ? (
        <p className="muted-text">本地暂无已保存的对局。</p>
      ) : (
        <div className="games-list">
          {games.map((g) => (
            <button
              key={g.gameId}
              className="game-row"
              onClick={() => onSelect(g.gameId)}
            >
              <div>
                <strong>
                  {g.boardSize}×{g.boardSize} · {g.userColor === 'B' ? '你执黑' : '你执白'}
                  {g.opponentProfile ? ` · ${getOpponentProfileLabel(g.opponentProfile)}` : ''}
                </strong>
                <div className="game-row-meta">
                  第 {g.moveCount} 手 · {g.status === 'finished' ? `已终局 (${g.resultSummary ?? ''})` : '进行中'}
                </div>
              </div>
              <span className="game-row-time">
                {new Date(g.updatedAt).toLocaleString()}
              </span>
            </button>
          ))}
        </div>
      )}
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>
          关闭
        </button>
      </div>
    </div>
  </div>
);

export const PassConfirmModal: React.FC<{
  onConfirm: () => void;
  onCancel: () => void;
}> = ({ onConfirm, onCancel }) => (
  <div className="modal-backdrop">
    <div className="modal-card">
      <h3>确认停着（Pass）？</h3>
      <p>上一手对手已经停着，你再次停着将直接结束对局并进入终局结算。</p>
      <div className="modal-actions">
        <button className="btn btn-primary" onClick={onConfirm}>
          确认停着并结算
        </button>
        <button className="btn" onClick={onCancel}>
          取消
        </button>
      </div>
    </div>
  </div>
);

export const ZeroLibertyConfirmModal: React.FC<{
  coords: string[];
  actionLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({ coords, actionLabel, onConfirm, onCancel }) => {
  const displayCoords =
    coords.length <= 12
      ? coords.join('、')
      : `${coords.slice(0, 12).join('、')} 等共 ${coords.length} 颗`;

  return (
    <div className="modal-backdrop">
      <div className="modal-card">
        <h3>发现无气棋子</h3>
        <p>
          当前盘面存在 <strong>{coords.length}</strong> 颗无气棋子（{displayCoords}
          ），在「{actionLabel}」前需要先移除这些无气死子。是否一键清理并继续？
        </p>
        <div className="modal-actions">
          <button className="btn btn-primary" onClick={onConfirm}>
            一键清理并继续
          </button>
          <button className="btn" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
};

export const StartMatchFromStudyModal: React.FC<{
  boardSize: BoardSize;
  nextPlayer: StoneColor;
  defaultOpponentProfile: OpponentProfile;
  hasHumanModel: boolean;
  onConfirm: (userColor: StoneColor, opponentProfile: OpponentProfile, komi: number) => void;
  onCancel: () => void;
}> = ({
  boardSize,
  nextPlayer,
  defaultOpponentProfile,
  hasHumanModel,
  onConfirm,
  onCancel
}) => {
  const [userColor, setUserColor] = useState<StoneColor>(nextPlayer);
  const [opponentProfile, setOpponentProfile] = useState<OpponentProfile>(defaultOpponentProfile);
  const [komi, setKomi] = useState<number>(7.5);

  return (
    <div className="modal-backdrop">
      <div className="modal-card">
        <h3>从当前白板局面开战</h3>
        <p className="muted-text" style={{ marginTop: 0 }}>
          将以当前 {boardSize}×{boardSize} 盘面作为初始局面（当前轮到
          {nextPlayer === 'B' ? '黑方' : '白方'}落子）开启正式实战。
        </p>
        <div className="form-group">
          <label>你执哪一方</label>
          <div className="radio-row">
            <button
              type="button"
              className={`pill-btn ${userColor === 'B' ? 'active' : ''}`}
              onClick={() => setUserColor('B')}
            >
              我执黑
            </button>
            <button
              type="button"
              className={`pill-btn ${userColor === 'W' ? 'active' : ''}`}
              onClick={() => setUserColor('W')}
            >
              我执白
            </button>
          </div>
        </div>
        <div className="form-group">
          <label>贴目（残局/让子可设为 0）</label>
          <div className="radio-row">
            <button
              type="button"
              className={`pill-btn ${komi === 7.5 ? 'active' : ''}`}
              onClick={() => setKomi(7.5)}
            >
              常规 7.5 目
            </button>
            <button
              type="button"
              className={`pill-btn ${komi === 0 ? 'active' : ''}`}
              onClick={() => setKomi(0)}
            >
              残局/让子 0 目
            </button>
          </div>
        </div>
        <div className="form-group">
          <label htmlFor="study-match-opponent">对手级别</label>
          <select
            id="study-match-opponent"
            className="modal-select"
            value={opponentProfile}
            onChange={(e) => setOpponentProfile(e.target.value as OpponentProfile)}
          >
            {OPPONENT_PROFILE_OPTIONS.map((opt) => (
              <option
                key={opt.value}
                value={opt.value}
                disabled={opt.value !== 'superhuman' && !hasHumanModel}
              >
                {opt.label}
              </option>
            ))}
          </select>
        </div>
        <div className="modal-actions">
          <button
            className="btn btn-primary"
            onClick={() => onConfirm(userColor, opponentProfile, komi)}
          >
            开始实战
          </button>
          <button className="btn" onClick={onCancel}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
};

export interface KataGoBackendStatus {
  mode: 'mock' | 'real' | 'colab';
  local: {
    binaryPath: string;
    mainModelPath: string;
    humanModelPath: string;
    configPath: string;
    configured: boolean;
  };
  colab: {
    remoteUrl: string;
    colabUrl?: string | null;
    healthy: boolean;
    model?: string;
    deploying: boolean;
    keepaliveActive?: boolean;
    lastKeepaliveAt?: string | null;
    lastKeepaliveOk?: boolean | null;
  };
}

export interface ColabCheckStatus {
  cliInstalled: boolean;
  cliPath: string | null;
  authorized: boolean;
  sessionActive: boolean;
  ready: boolean;
  message: string;
  remoteUrl?: string;
  colabUrl?: string | null;
  tunnelHealthy?: boolean;
  tunnelModel?: string;
  deploying?: boolean;
  keepaliveActive?: boolean;
  lastKeepaliveAt?: string | null;
  lastKeepaliveOk?: boolean | null;
}

export const KataGoBackendModal: React.FC<{
  backend: KataGoBackendStatus | null;
  onRefreshBackend: () => Promise<void>;
  onSuccessToast: (msg: string) => void;
  onClose: () => void;
}> = ({ backend, onRefreshBackend, onSuccessToast, onClose }) => {
  const [selectedTab, setSelectedTab] = useState<'local' | 'colab'>(
    backend?.mode === 'colab' ? 'colab' : 'local'
  );
  const [binaryPath, setBinaryPath] = useState(backend?.local.binaryPath ?? 'katago');
  const [mainModelPath, setMainModelPath] = useState(backend?.local.mainModelPath ?? '');
  const [humanModelPath, setHumanModelPath] = useState(backend?.local.humanModelPath ?? '');
  const [configPath, setConfigPath] = useState(
    backend?.local.configPath ?? './config/analysis.cfg'
  );

  const [checking, setChecking] = useState(false);
  const [colabCheck, setColabCheck] = useState<ColabCheckStatus | null>(null);
  const [busyAction, setBusyAction] = useState<'local' | 'connect' | 'deploy' | 'stop' | null>(null);
  const busy = busyAction !== null;
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const runColabCheck = React.useCallback(async () => {
    setChecking(true);
    setErrorMsg(null);
    try {
      const res = await fetch('/api/katago/colab/check');
      const data = (await res.json()) as ColabCheckStatus;
      setColabCheck(data);
    } catch (err) {
      setErrorMsg(`环境检查请求失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setChecking(false);
    }
  }, []);

  React.useEffect(() => {
    if (selectedTab === 'colab') {
      void runColabCheck();
    }
  }, [selectedTab, runColabCheck]);

  const handleSwitchLocal = async () => {
    setBusyAction('local');
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch('/api/katago/backend/local', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ binaryPath, mainModelPath, humanModelPath, configPath })
      });
      const data = (await res.json()) as { ok?: boolean; message?: string; error?: string };
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error ?? '切换本地 KataGo 失败');
        return;
      }
      await onRefreshBackend();
      const msg = data.message ?? '已切换到本地 KataGo 后端，可以使用了！';
      setSuccessMsg(msg);
      onSuccessToast(msg);
    } catch (err) {
      setErrorMsg(`切换失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleConnectExistingColab = async () => {
    setBusyAction('connect');
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch('/api/katago/backend/colab', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ remoteUrl: colabCheck?.remoteUrl ?? backend?.colab.remoteUrl })
      });
      const data = (await res.json()) as { ok?: boolean; message?: string; error?: string };
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error ?? '连接已有 Colab 隧道失败');
        return;
      }
      await onRefreshBackend();
      await runColabCheck();
      const msg = data.message ?? '已连接到 Google Colab KataGo 后端，可以使用了！';
      setSuccessMsg(msg);
      onSuccessToast(msg);
    } catch (err) {
      setErrorMsg(`连接失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeployColab = async () => {
    setBusyAction('deploy');
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch('/api/katago/colab/deploy', { method: 'POST' });
      const data = (await res.json()) as {
        ok?: boolean;
        message?: string;
        remoteUrl?: string;
        error?: string;
      };
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error ?? 'Colab 部署失败');
        await runColabCheck();
        return;
      }
      await onRefreshBackend();
      await runColabCheck();
      const msg = data.message ?? 'Google Colab KataGo 后端已部署并调通，可以使用了！';
      setSuccessMsg(`${msg}${data.remoteUrl ? `（${data.remoteUrl}）` : ''}`);
      onSuccessToast(msg);
    } catch (err) {
      setErrorMsg(`部署请求失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  const handleStopColab = async () => {
    setBusyAction('stop');
    setErrorMsg(null);
    setSuccessMsg(null);
    try {
      const res = await fetch('/api/katago/colab/stop', { method: 'POST' });
      const data = (await res.json()) as { ok?: boolean; message?: string; error?: string };
      if (!res.ok || !data.ok) {
        setErrorMsg(data.error ?? '释放 Colab 实例失败');
        await runColabCheck();
        return;
      }
      await onRefreshBackend();
      await runColabCheck();
      const msg = data.message ?? 'Google Colab GPU 实例已释放。';
      setSuccessMsg(msg);
      onSuccessToast(msg);
    } catch (err) {
      setErrorMsg(`释放请求失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card modal-wide">
        <h3>KataGo 引擎后端设置</h3>
        <p className="muted-text" style={{ marginTop: 0 }}>
          当前生效：
          <strong>
            {backend?.mode === 'colab'
              ? 'Google Colab GPU 后端'
              : backend?.mode === 'real'
                ? '本地 KataGo 后端'
                : 'Mock 演示模式'}
          </strong>
        </p>

        <div className="form-group">
          <label>选择 KataGo 后端来源</label>
          <div className="radio-row">
            <button
              type="button"
              className={`pill-btn ${selectedTab === 'local' ? 'active' : ''}`}
              disabled={busy}
              onClick={() => {
                setSelectedTab('local');
                setErrorMsg(null);
                setSuccessMsg(null);
              }}
            >
              本地 KataGo 后端
            </button>
            <button
              type="button"
              className={`pill-btn ${selectedTab === 'colab' ? 'active' : ''}`}
              disabled={busy}
              onClick={() => {
                setSelectedTab('colab');
                setErrorMsg(null);
                setSuccessMsg(null);
              }}
            >
              Google Colab GPU 后端
            </button>
          </div>
        </div>

        {selectedTab === 'local' ? (
          <div className="backend-panel">
            <div className="form-group">
              <label htmlFor="local-bin">KataGo 可执行文件路径（binaryPath）</label>
              <input
                id="local-bin"
                className="modal-input"
                value={binaryPath}
                onChange={(e) => setBinaryPath(e.target.value)}
                placeholder="katago"
              />
            </div>
            <div className="form-group">
              <label htmlFor="local-model">主权重模型路径（mainModelPath）</label>
              <input
                id="local-model"
                className="modal-input"
                value={mainModelPath}
                onChange={(e) => setMainModelPath(e.target.value)}
                placeholder="/path/to/kata1-b18c384nbt.bin.gz"
              />
            </div>
            <div className="form-group">
              <label htmlFor="local-human">Human SL 人类模型路径（可选）</label>
              <input
                id="local-human"
                className="modal-input"
                value={humanModelPath}
                onChange={(e) => setHumanModelPath(e.target.value)}
                placeholder="留空则仅启用超人类模式"
              />
            </div>
            <div className="form-group">
              <label htmlFor="local-cfg">分析配置文件（configPath）</label>
              <input
                id="local-cfg"
                className="modal-input"
                value={configPath}
                onChange={(e) => setConfigPath(e.target.value)}
                placeholder="./config/analysis.cfg"
              />
            </div>
          </div>
        ) : (
          <div className="backend-panel">
            <div className="colab-check-box">
              <div className="colab-check-header">
                <strong>环境前置检查</strong>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={checking || busy}
                  onClick={() => void runColabCheck()}
                >
                  {checking ? '检查中...' : '重新检查'}
                </button>
              </div>
              {checking && !colabCheck ? (
                <div className="muted-text">正在检查 colab CLI 安装及授权状态...</div>
              ) : colabCheck ? (
                <ul className="colab-check-list">
                  <li>
                    {colabCheck.cliInstalled ? '✅' : '❌'} <strong>colab CLI 安装：</strong>
                    {colabCheck.cliInstalled
                      ? `已安装 (${colabCheck.cliPath})`
                      : '未安装，请先运行 pip install google-colab-cli'}
                  </li>
                  <li>
                    {colabCheck.authorized ? '✅' : '❌'} <strong>Google 账号授权：</strong>
                    {colabCheck.authorized
                      ? '已授权'
                      : '未授权，请先在服务器终端运行 colab sessions 完成登录'}
                  </li>
                  <li>
                    {colabCheck.tunnelHealthy ? '✅' : '⚪'} <strong>当前 Tunnel 状态：</strong>
                    {colabCheck.tunnelHealthy
                      ? `在线（${colabCheck.remoteUrl}）`
                      : colabCheck.remoteUrl
                        ? `离线或已过期（${colabCheck.remoteUrl}）`
                        : '尚未部署'}
                  </li>
                  <li>
                    {colabCheck.keepaliveActive ? '💓' : '⚪'} <strong>自动保活心跳：</strong>
                    {colabCheck.keepaliveActive
                      ? `运行中（每 4 分钟向 Colab 内核发送心跳${
                          colabCheck.lastKeepaliveAt
                            ? `，上次：${new Date(colabCheck.lastKeepaliveAt).toLocaleTimeString()} ${
                                colabCheck.lastKeepaliveOk === false ? '失败' : '正常'
                              }`
                            : ''
                        }）`
                      : '未启动（切换到 Colab 模式后自动开启）'}
                  </li>
                </ul>
              ) : null}
              {(colabCheck?.colabUrl || backend?.colab.colabUrl) && (
                <div className="colab-browser-row">
                  <a
                    className="btn btn-sm colab-open-link"
                    href={colabCheck?.colabUrl ?? backend?.colab.colabUrl ?? '#'}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    在浏览器中打开 Colab 实例 ↗
                  </a>
                  <span className="muted-text" style={{ fontSize: 12 }}>
                    使用同一 Google 账号打开可查看 GPU/内存占用
                  </span>
                </div>
              )}
              {colabCheck && (
                <div
                  className={`colab-check-summary ${colabCheck.ready ? 'ok' : 'warn'}`}
                >
                  {colabCheck.message}
                </div>
              )}
            </div>

            {busyAction === 'deploy' && (
              <div className="backend-status-banner info">
                正在 Google Colab 上申请 GPU、部署 KataGo 与 Cloudflare Tunnel 并验证连通性（约需 20–45 秒），请稍候...
              </div>
            )}
            {busyAction === 'stop' && (
              <div className="backend-status-banner info">
                正在释放 Google Colab GPU 实例（执行 colab stop），请稍候...
              </div>
            )}
          </div>
        )}

        {errorMsg && <div className="backend-status-banner error">{errorMsg}</div>}
        {successMsg && <div className="backend-status-banner success">{successMsg}</div>}

        <div className="modal-actions">
          {selectedTab === 'local' ? (
            <button
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void handleSwitchLocal()}
            >
              {busy ? '切换中...' : '切换到本地 KataGo'}
            </button>
          ) : (
            <>
              {colabCheck?.tunnelHealthy && backend?.mode !== 'colab' && (
                <button
                  className="btn btn-primary"
                  disabled={busy || checking}
                  onClick={() => void handleConnectExistingColab()}
                >
                  直接连接已有隧道
                </button>
              )}
              {(colabCheck?.sessionActive ||
                colabCheck?.tunnelHealthy ||
                backend?.mode === 'colab') && (
                <button
                  className="btn btn-danger"
                  disabled={busy || checking}
                  title="立即停止 Colab GPU 会话（colab stop -s katago-gpu），避免继续消耗算力"
                  onClick={() => void handleStopColab()}
                >
                  {busyAction === 'stop' ? '释放中...' : '释放 Colab 实例'}
                </button>
              )}
              <button
                className="btn btn-primary"
                disabled={busy || checking || !colabCheck?.ready}
                title={
                  colabCheck?.ready
                    ? '部署 KataGo 到 Colab GPU 并自动连接'
                    : '请先满足上方 colab CLI 安装与授权条件'
                }
                onClick={() => void handleDeployColab()}
              >
                {busyAction === 'deploy'
                  ? '部署中...'
                  : colabCheck?.tunnelHealthy
                    ? '重新部署 Colab 后端'
                    : '部署并启用 Colab 后端'}
              </button>
            </>
          )}
          <button className="btn" disabled={busy} onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
};

const SAMPLE_SGF = `(;FF[4]GM[1]SZ[19]KM[7.5]GN[星位点三三示例谱]PB[黑方]PW[白方]
;B[pd]C[黑棋星位开局]
(;W[qc]C[主线：白棋点三三]
;B[qd]C[黑棋外挡]
;W[pc]C[白棋爬]
;B[od]C[黑棋长]
;W[ob]C[白棋二路爬过])
(;W[qf]C[分支：白棋小飞挂]
;B[nd]C[黑棋一间高拆]
;W[rd]C[白棋点三三]))`;

export const ImportSgfModal: React.FC<{
  onImport: (sgfContent: string) => void;
  onClose: () => void;
}> = ({ onImport, onClose }) => {
  const [sgfText, setSgfText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleFile = (file: File) => {
    setErrorMsg(null);
    if (file.size > 512 * 1024) {
      setErrorMsg(`文件过大（${Math.ceil(file.size / 1024)} KB），最大支持 512 KB`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setSgfText(String(reader.result ?? ''));
      setFileName(file.name);
    };
    reader.onerror = () => {
      setErrorMsg('读取文件失败');
    };
    reader.readAsText(file, 'utf-8');
  };

  const handleSubmit = () => {
    const trimmed = sgfText.trim();
    if (!trimmed) {
      setErrorMsg('请先选择 .sgf 文件或粘贴 SGF 棋谱文本');
      return;
    }
    onImport(trimmed);
    onClose();
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card modal-card-wide">
        <h3>导入 SGF 棋谱（FF[4]）</h3>
        <p className="modal-desc">
          导入后将在临时白板打谱模式打开，支持步进浏览、分支切换、开启热力图或从任意手数开战（不影响后台挂起的实战）。
        </p>

        <div className="form-group">
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
            <label className="btn" style={{ cursor: 'pointer' }}>
              选择 .sgf 文件
              <input
                type="file"
                accept=".sgf,.txt"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) handleFile(file);
                }}
              />
            </label>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setSgfText(SAMPLE_SGF);
                setFileName('星位点三三示例谱.sgf');
                setErrorMsg(null);
              }}
            >
              填入多分支示例谱
            </button>
            {fileName && <span className="muted-text">已加载：{fileName}</span>}
          </div>
        </div>

        <div className="form-group">
          <label>或直接粘贴 SGF 文本：</label>
          <textarea
            rows={8}
            value={sgfText}
            onChange={(e) => {
              setSgfText(e.target.value);
              setErrorMsg(null);
            }}
            placeholder="(;FF[4]GM[1]SZ[19]KM[7.5];B[pd];W[dd]...)"
            style={{
              width: '100%',
              boxSizing: 'border-box',
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              fontSize: '12px',
              padding: '8px 10px',
              borderRadius: '6px',
              border: '1px solid #d1d5db',
              background: '#ffffff',
              color: '#111827',
              resize: 'vertical'
            }}
          />
        </div>

        {errorMsg && <div className="modal-error-banner">{errorMsg}</div>}

        <div className="modal-actions">
          <button className="btn btn-primary" onClick={handleSubmit}>
            导入并打开打谱
          </button>
          <button className="btn" onClick={onClose}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
};

const PATTERN_CATEGORY_LABELS: Record<PatternCategory, string> = {
  tsumego: '死活题',
  tesuji: '手筋/战斗',
  joseki: '定式',
  full_game: '职业名局',
  basic_shape: '基础棋形'
};

const PATTERN_REGION_TYPE_LABELS: Record<PatternRegionType, string> = {
  corner_only: '角部',
  side_only: '边路',
  center_only: '中腹',
  full_board: '全局'
};

const DIFFICULTY_FILTER_OPTIONS = [
  { value: '', label: '全部难度' },
  { value: '25k-20k', label: '入门 (25k-20k)' },
  { value: '15k-10k', label: '初级 (15k-10k)' },
  { value: '9k-5k', label: '中级 (9k-5k)' },
  { value: '4k-1k', label: '高水准级位 (4k-1k)' },
  { value: '1d-3d', label: '业余低段 (1d-3d)' },
  { value: '4d+', label: '业余高段 (4d+)' },
  { value: '职业名局', label: '职业名局' }
];

const PAGE_SIZE = 12;

export const PatternLibraryModal: React.FC<{
  onSelect: (patternId: string) => void;
  onClose: () => void;
}> = ({ onSelect, onClose }) => {
  const [summary, setSummary] = useState<PatternLibrarySummary | null>(null);
  const [category, setCategory] = useState<PatternCategory | ''>('');
  const [difficulty, setDifficulty] = useState('');
  const [regionType, setRegionType] = useState<PatternRegionType | ''>('');
  const [keyword, setKeyword] = useState('');
  const [debouncedKeyword, setDebouncedKeyword] = useState('');
  const [offset, setOffset] = useState(0);
  const [result, setResult] = useState<PatternSearchResult>({ total: 0, items: [] });
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedKeyword(keyword.trim());
      setOffset(0);
    }, 220);
    return () => clearTimeout(timer);
  }, [keyword]);

  useEffect(() => {
    fetch('/api/patterns/summary')
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((data: PatternLibrarySummary) => setSummary(data))
      .catch(() => {
        // Summary badge is optional
      });
  }, []);

  const buildQueryParams = useCallback(
    (overrides?: { random?: boolean; limit?: number; offset?: number }) => {
      const params = new URLSearchParams();
      if (category) params.set('category', category);
      if (difficulty) params.set('difficulty', difficulty);
      if (regionType) params.set('regionType', regionType);
      if (debouncedKeyword) params.set('q', debouncedKeyword);
      if (overrides?.random) params.set('random', 'true');
      params.set('limit', String(overrides?.limit ?? PAGE_SIZE));
      params.set('offset', String(overrides?.offset ?? offset));
      return params.toString();
    },
    [category, difficulty, regionType, debouncedKeyword, offset]
  );

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);
    fetch(`/api/patterns?${buildQueryParams()}`)
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`HTTP ${res.status}`))))
      .then((data: PatternSearchResult) => {
        if (!cancelled) {
          setResult(data);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : '加载题库失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [buildQueryParams]);

  const handleRandomPick = async () => {
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/patterns?${buildQueryParams({ random: true, limit: 1, offset: 0 })}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as PatternSearchResult;
      if (data.items.length === 0) {
        setErrorMsg('当前筛选条件下没有可抽取的题目，请放宽条件重试');
        return;
      }
      onSelect(data.items[0].id);
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : '随机抽题失败');
    }
  };

  const totalPages = Math.max(1, Math.ceil(result.total / PAGE_SIZE));
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;

  const categoryTabs: Array<{ value: PatternCategory | ''; label: string; count?: number }> = [
    { value: '', label: '全部', count: summary?.total },
    { value: 'tsumego', label: '死活题', count: summary?.byCategory.tsumego },
    { value: 'tesuji', label: '手筋/战斗', count: summary?.byCategory.tesuji },
    { value: 'joseki', label: '定式', count: summary?.byCategory.joseki },
    { value: 'full_game', label: '职业名局', count: summary?.byCategory.full_game },
    { value: 'basic_shape', label: '基础棋形', count: summary?.byCategory.basic_shape }
  ];

  return (
    <div className="modal-backdrop">
      <div className="modal-card modal-card-wide pattern-modal">
        <div className="pattern-modal-header">
          <div>
            <h3>围棋棋谱与死活题库</h3>
            <p className="modal-desc" style={{ marginBottom: 0 }}>
              已清洗校验并完成语义打标的标准棋谱资产（共 {summary?.total ?? result.total}{' '}
              条），选中后将在临时白板打开，不影响后台挂起的实战。
            </p>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleRandomPick()}
            disabled={loading || result.total === 0}
            title="在当前筛选条件下随机抽取一题直接加载到白板"
          >
            🎲 随机来一题
          </button>
        </div>

        <div className="pattern-tabs">
          {categoryTabs.map((tab) => (
            <button
              key={tab.value || 'all'}
              type="button"
              className={`btn btn-xs ${category === tab.value ? 'btn-primary' : ''}`}
              onClick={() => {
                setCategory(tab.value);
                setOffset(0);
              }}
            >
              {tab.label}
              {typeof tab.count === 'number' ? ` (${tab.count})` : ''}
            </button>
          ))}
        </div>

        <div className="pattern-filters">
          <input
            type="text"
            className="pattern-search-input"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="搜索标题、标签或知识点（如：点眼、打劫、星位、赵治勋、AlphaGo）"
          />
          <select
            className="pattern-select"
            value={difficulty}
            onChange={(e) => {
              setDifficulty(e.target.value);
              setOffset(0);
            }}
          >
            {DIFFICULTY_FILTER_OPTIONS.map((opt) => (
              <option key={opt.value || 'all'} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <select
            className="pattern-select"
            value={regionType}
            onChange={(e) => {
              setRegionType(e.target.value as PatternRegionType | '');
              setOffset(0);
            }}
          >
            <option value="">全部区域</option>
            <option value="corner_only">角部</option>
            <option value="side_only">边路</option>
            <option value="center_only">中腹</option>
            <option value="full_board">全局</option>
          </select>
        </div>

        {errorMsg && <div className="modal-error-banner">{errorMsg}</div>}

        <div className="pattern-list">
          {loading ? (
            <p className="muted-text" style={{ textAlign: 'center', padding: '24px 0' }}>
              正在检索题库...
            </p>
          ) : result.items.length === 0 ? (
            <p className="muted-text" style={{ textAlign: 'center', padding: '24px 0' }}>
              没有找到匹配的棋谱条目，试试更换关键词或筛选条件。
            </p>
          ) : (
            result.items.map((item: PatternSummary) => (
              <div
                key={item.id}
                className="pattern-card"
                onClick={() => onSelect(item.id)}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelect(item.id);
                  }
                }}
              >
                <div className="pattern-card-top">
                  <strong className="pattern-card-title">{item.name}</strong>
                  <div className="pattern-card-badges">
                    <span className="pattern-badge pattern-badge-cat">
                      {PATTERN_CATEGORY_LABELS[item.category]}
                    </span>
                    <span className="pattern-badge">{item.difficulty_hint}</span>
                    <span className="pattern-badge">
                      {PATTERN_REGION_TYPE_LABELS[item.region_type]} ·{' '}
                      {item.initial_player === 'B' ? '黑先' : '白先'}
                    </span>
                  </div>
                </div>
                {item.purpose && <div className="pattern-card-purpose">{item.purpose}</div>}
                {item.tags.length > 0 && (
                  <div className="pattern-tags">
                    {item.tags.slice(0, 6).map((tag) => (
                      <span key={tag} className="pattern-tag">
                        #{tag}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))
          )}
        </div>

        <div className="pattern-pagination">
          <span className="muted-text">
            共命中 {result.total} 条 · 第 {currentPage} / {totalPages} 页
          </span>
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <button
              type="button"
              className="btn btn-xs"
              disabled={offset === 0 || loading}
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
            >
              上一页
            </button>
            <button
              type="button"
              className="btn btn-xs"
              disabled={offset + PAGE_SIZE >= result.total || loading}
              onClick={() => setOffset(offset + PAGE_SIZE)}
            >
              下一页
            </button>
            <button type="button" className="btn" onClick={onClose}>
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
