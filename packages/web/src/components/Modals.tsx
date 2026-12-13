import React, { useState } from 'react';
import {
  getOpponentProfileLabel,
  OPPONENT_PROFILE_OPTIONS,
  type BoardSize,
  type OpponentProfile,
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
