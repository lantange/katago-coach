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

const QUICK_PROMPTS = [
  '请你帮我下这一步',
  '点评一下当前局面',
  '请在局部范围内与我厮杀'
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

  const isLockedInChat = state.controlState === 'AGENT_CONVERSATION';
  const inputDisabled = state.controlState === 'AI_THINKING';

  return (
    <aside className="chat-panel">
      <div className="chat-header">
        <div>
          <h2>AI 围棋教练</h2>
          <span className="chat-subtitle">
            {isLockedInChat
              ? '对话中（左盘已锁定，可继续追问或选择回到棋盘）'
              : '随时提问，或直接落子对弈'}
          </span>
        </div>
      </div>

      <div className="chat-messages">
        {state.chatMessages.length === 0 ? (
          <div className="chat-empty">
            <p>欢迎来到 KataGo-Coach！</p>
            <p>你可以在左侧直接下棋，或点击下方快捷指令向老师提问。</p>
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
        {QUICK_PROMPTS.map((q) => (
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
