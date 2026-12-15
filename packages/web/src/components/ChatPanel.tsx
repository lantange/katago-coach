import React, { useEffect, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { SessionStateSnapshot, VariationCard } from '@katago-coach/shared';
import type { ToolStatusState } from '../store/useGameStore';

interface ChatPanelProps {
  state: SessionStateSnapshot;
  toolStatus: ToolStatusState | null;
  onSendMessage: (text: string) => void;
  onSelectChoice: (choiceId: string) => void;
  onOpenVariation: (card: VariationCard) => void;
}

const MATCH_QUICK_PROMPTS = [
  '请你帮我下这一步',
  '点评一下当前局面',
  '开启领地热力图看看谁地盘大',
  '演示一下什么是征子'
];

const STUDY_QUICK_PROMPTS = [
  '点评一下白板上的局面',
  '开启领地热力图看看',
  '帮我演示什么是倒扑',
  '回到刚才挂起的实战'
];

export const ChatPanel: React.FC<ChatPanelProps> = ({
  state,
  toolStatus,
  onSendMessage,
  onSelectChoice,
  onOpenVariation
}) => {
  const [input, setInput] = useState('');
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [state.chatMessages.length, toolStatus?.summary]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed) return;
    onSendMessage(trimmed);
    setInput('');
  };

  const isStudyMode = state.workspaceMode === 'study';
  const isLockedInChat = state.controlState === 'AGENT_CONVERSATION';
  const inputDisabled = state.controlState === 'AI_THINKING';
  const quickPrompts = isStudyMode ? STUDY_QUICK_PROMPTS : MATCH_QUICK_PROMPTS;

  return (
    <aside className="chat-panel">
      <div className="chat-header">
        <div>
          <h2>
            AI 围棋教练{' '}
            {isStudyMode && <span className="chat-mode-tag">临时白板对话</span>}
          </h2>
          <span className="chat-subtitle">
            {isStudyMode
              ? '白板教学对话为临时会话，不会污染挂起的实战存档'
              : isLockedInChat
                ? '对话中（左盘已锁定，可继续追问或选择回到棋盘）'
                : '随时提问、请求概念演示，或直接落子对弈'}
          </span>
        </div>
      </div>

      <div className="chat-messages">
        {state.chatMessages.length === 0 ? (
          <div className="chat-empty">
            {isStudyMode ? (
              <>
                <p>当前处于自由摆棋白板（无需保存）。</p>
                <p>你可以在左侧自由摆子/试下，或让教练演示基础概念、分析当前局面。</p>
              </>
            ) : (
              <>
                <p>欢迎来到 KataGo-Coach！</p>
                <p>你可以在左侧直接下棋，或切到“摆棋白板”自由学习基础概念。</p>
              </>
            )}
          </div>
        ) : (
          state.chatMessages.map((msg, idx) => {
            const isLatest = idx === state.chatMessages.length - 1;
            return (
              <div key={msg.id} className={`chat-bubble ${msg.role}`}>
                <div className="bubble-role">{msg.role === 'user' ? '你' : '教练'}</div>
                {msg.role === 'assistant' ? (
                  <div className="bubble-content markdown-body">
                    <ReactMarkdown remarkPlugins={[remarkGfm]}>{msg.content}</ReactMarkdown>
                  </div>
                ) : (
                  <div className="bubble-content">{msg.content}</div>
                )}

                {msg.variations && msg.variations.length > 0 && (
                  <div className="variation-cards">
                    {msg.variations.map((v) => (
                      <button
                        key={v.variationId}
                        className="variation-card-btn"
                        onClick={() => onOpenVariation(v)}
                      >
                        <span>▶ {v.title}</span>
                        <small>{v.moves.length} 手变化 · 点击在左盘演示</small>
                      </button>
                    ))}
                  </div>
                )}

                {msg.choices && msg.choices.length > 0 && isLatest && isLockedInChat && (
                  <div className="choice-list">
                    {msg.choices.map((c) => (
                      <button
                        key={c.id}
                        className="choice-btn"
                        onClick={() => onSelectChoice(c.id)}
                      >
                        {c.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}

        {toolStatus && (
          <div className="tool-status-pill">⚙️ {toolStatus.summary}</div>
        )}
        <div ref={bottomRef} />
      </div>

      <div className="quick-prompts">
        {quickPrompts.map((q) => (
          <button
            key={q}
            type="button"
            className="quick-prompt-btn"
            disabled={inputDisabled}
            onClick={() => onSendMessage(q)}
          >
            {q}
          </button>
        ))}
      </div>

      <form className="chat-input-bar" onSubmit={handleSubmit}>
        <input
          type="text"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder={
            inputDisabled
              ? 'AI 正在思考落子...'
              : '向 AI 教练提问，或继续追问...'
          }
          disabled={inputDisabled}
        />
        <button
          type="submit"
          className="btn btn-primary"
          disabled={!input.trim() || inputDisabled}
        >
          发送
        </button>
      </form>
    </aside>
  );
};
