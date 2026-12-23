import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  filterSlashCommands,
  type AgentTraceStep,
  type SessionStateSnapshot,
  type SlashCommandSpec,
  type VariationCard
} from '@katago-coach/shared';
import type { ToolStatusState } from '../store/useGameStore';

interface ChatPanelProps {
  state: SessionStateSnapshot;
  toolStatus: ToolStatusState | null;
  liveAgentTrace: AgentTraceStep[];
  onSendMessage: (text: string) => void;
  onSelectChoice: (choiceId: string) => void;
  onRespondHumanQuestion: (payload: {
    questionId: string;
    selectedOptionIds?: string[];
    freeText?: string;
    includeBoardSelection?: boolean;
    cancel?: boolean;
  }) => void;
  onOpenSelectionTool: () => void;
  onOpenVariation: (card: VariationCard) => void;
}

const MATCH_QUICK_PROMPTS = [
  '下一步建议下在哪里？',
  '点评一下当前局面',
  '检查角上这块棋有没有过 Benson 活棋',
  '帮我找一道 10k 死活题'
];

const STUDY_QUICK_PROMPTS = [
  '点评一下白板上的局面',
  '检查当前盘面的棋块气数与 Benson 状态',
  '帮我演示什么是倒扑',
  '/next'
];

function formatTraceDuration(ms?: number): string {
  if (ms === undefined) return '';
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

const AgentTraceTimeline: React.FC<{
  steps: AgentTraceStep[];
  live?: boolean;
  defaultOpen?: boolean;
}> = ({ steps, live = false, defaultOpen = false }) => {
  const [open, setOpen] = useState(live || defaultOpen);

  useEffect(() => {
    if (live) setOpen(true);
  }, [live]);

  if (steps.length === 0) return null;

  const thinkCount = steps.filter((s) => s.kind === 'thinking').length;
  const toolCount = steps.filter((s) => s.kind === 'tool_call').length;
  const totalMs = steps.reduce((acc, s) => acc + (s.durationMs ?? 0), 0);

  return (
    <div className={`agent-trace-box ${live ? 'live' : ''}`}>
      <button
        type="button"
        className="agent-trace-toggle"
        onClick={() => setOpen((v) => !v)}
      >
        <span>
          {live ? '⏳ Agent 正在执行' : '⚙️ Agent 活动过程'} · {thinkCount} 轮思考 · {toolCount}{' '}
          次工具{totalMs > 0 ? ` · ${formatTraceDuration(totalMs)}` : ''}
        </span>
        <span className="agent-trace-caret">{open ? '▾' : '▸'}</span>
      </button>

      {open && (
        <ol className="agent-trace-list">
          {steps.map((step) => {
            const icon =
              step.status === 'running'
                ? '◌'
                : step.status === 'error'
                  ? '✕'
                  : step.kind === 'thinking'
                    ? '💭'
                    : step.kind === 'hitl_pause'
                      ? '⏸'
                      : '✓';
            return (
              <li
                key={step.id}
                className={`agent-trace-step status-${step.status} kind-${step.kind}`}
              >
                <span className={`trace-icon ${step.status === 'running' ? 'spin' : ''}`}>
                  {icon}
                </span>
                <div className="trace-body">
                  <div className="trace-head">
                    <span className="trace-title">{step.title}</span>
                    {step.detail && <span className="trace-detail">{step.detail}</span>}
                    {step.durationMs !== undefined && (
                      <span className="trace-duration">{formatTraceDuration(step.durationMs)}</span>
                    )}
                  </div>
                  {step.resultSummary && (
                    <div className="trace-result">→ {step.resultSummary}</div>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
};

export const ChatPanel: React.FC<ChatPanelProps> = ({
  state,
  toolStatus,
  liveAgentTrace,
  onSendMessage,
  onSelectChoice,
  onRespondHumanQuestion,
  onOpenSelectionTool,
  onOpenVariation
}) => {
  const [input, setInput] = useState('');
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);
  const [multiSelectedIds, setMultiSelectedIds] = useState<string[]>([]);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const pendingQ = state.pendingHumanQuestion;

  useEffect(() => {
    setMultiSelectedIds([]);
  }, [pendingQ?.questionId]);

  const slashSuggestions = useMemo(
    () => (slashDismissed ? [] : filterSlashCommands(input)),
    [input, slashDismissed]
  );
  const showSlashPopup = slashSuggestions.length > 0 && !state.controlState.startsWith('AI_');

  useEffect(() => {
    setSlashActiveIdx(0);
  }, [input]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [state.chatMessages.length, toolStatus?.summary, liveAgentTrace.length]);

  const applySlashSuggestion = (cmd: SlashCommandSpec, submitIfNoArgs: boolean) => {
    if (cmd.needsArgs) {
      setInput(`${cmd.name} `);
      setSlashDismissed(true);
      inputRef.current?.focus();
      return;
    }
    if (submitIfNoArgs) {
      onSendMessage(cmd.name);
      setInput('');
      setSlashDismissed(false);
      return;
    }
    setInput(cmd.name);
    setSlashDismissed(true);
    inputRef.current?.focus();
  };

  const handleInputChange = (nextVal: string) => {
    setInput(nextVal);
    setSlashDismissed(false);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!showSlashPopup) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSlashActiveIdx((prev) => (prev + 1) % slashSuggestions.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSlashActiveIdx((prev) => (prev - 1 + slashSuggestions.length) % slashSuggestions.length);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      const chosen = slashSuggestions[slashActiveIdx] ?? slashSuggestions[0];
      if (chosen) applySlashSuggestion(chosen, false);
    } else if (e.key === 'Enter') {
      const chosen = slashSuggestions[slashActiveIdx] ?? slashSuggestions[0];
      if (chosen) {
        e.preventDefault();
        applySlashSuggestion(chosen, true);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setSlashDismissed(true);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed) return;
    onSendMessage(trimmed);
    setInput('');
    setSlashDismissed(false);
  };

  const isStudyMode = state.workspaceMode === 'study';
  const isAgentRunning = state.controlState === 'AGENT_RUNNING';
  const inputDisabled = state.controlState === 'AI_THINKING' || isAgentRunning;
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
            {isAgentRunning
              ? '教练正在思考与分析中（左盘暂时锁定，回复后自动解锁）'
              : isStudyMode
                ? '白板教学对话为临时会话，不会污染挂起的实战存档'
                : '随时提问分析，或输入 /help 查看快捷命令（/next、/importsgf、/trial）'}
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
            const sourceClass =
              msg.role === 'user'
                ? ''
                : msg.source === 'slash_command'
                  ? 'source-slash'
                  : msg.source === 'system'
                    ? 'source-system'
                    : 'source-agent';
            const roleLabel =
              msg.role === 'user'
                ? '你'
                : msg.source === 'slash_command'
                  ? '⚡ 快捷命令'
                  : msg.source === 'system'
                    ? 'ℹ️ 系统提示'
                    : '🤖 AI 教练 Agent';
            const sourceTag =
              msg.role !== 'user' && msg.source === 'slash_command'
                ? '本地直连 · 未调大模型'
                : msg.role !== 'user' && msg.source === 'system'
                  ? '系统反馈'
                  : null;
            return (
              <div key={msg.id} className={`chat-bubble ${msg.role} ${sourceClass}`}>
                <div className="bubble-role">
                  <span>{roleLabel}</span>
                  {sourceTag && <span className="bubble-source-tag">{sourceTag}</span>}
                </div>
                {msg.trace && msg.trace.length > 0 && (
                  <AgentTraceTimeline steps={msg.trace} defaultOpen={isLatest} />
                )}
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

                {msg.choices && msg.choices.length > 0 && isLatest && !isAgentRunning && (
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

        {pendingQ && !isAgentRunning && (
          <div className="hitl-card" role="region" aria-label="等待你的确认">
            <div className="hitl-card-header">
              <span>🤝 需要你的确认</span>
              {pendingQ.expectBoardInput === 'selection' && (
                <button type="button" className="btn btn-xs" onClick={onOpenSelectionTool}>
                  在左盘微调选区
                </button>
              )}
            </div>
            {pendingQ.options.length > 0 && (
              <div className="hitl-options">
                {pendingQ.options.map((opt) => {
                  const selected = multiSelectedIds.includes(opt.id);
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      className={`hitl-option-btn ${selected ? 'selected' : ''}`}
                      onClick={() => {
                        if (pendingQ.multiSelect) {
                          setMultiSelectedIds((prev) =>
                            prev.includes(opt.id)
                              ? prev.filter((id) => id !== opt.id)
                              : [...prev, opt.id]
                          );
                        } else {
                          onRespondHumanQuestion({
                            questionId: pendingQ.questionId,
                            selectedOptionIds: [opt.id],
                            includeBoardSelection: pendingQ.expectBoardInput === 'selection'
                          });
                        }
                      }}
                    >
                      <strong>{opt.label}</strong>
                      {opt.description && <small>{opt.description}</small>}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="hitl-actions">
              {pendingQ.multiSelect && pendingQ.options.length > 0 && (
                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  disabled={multiSelectedIds.length === 0}
                  onClick={() =>
                    onRespondHumanQuestion({
                      questionId: pendingQ.questionId,
                      selectedOptionIds: multiSelectedIds,
                      includeBoardSelection: pendingQ.expectBoardInput === 'selection'
                    })
                  }
                >
                  确认所选项 ({multiSelectedIds.length})
                </button>
              )}
              {pendingQ.expectBoardInput === 'selection' && (
                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  onClick={() =>
                    onRespondHumanQuestion({
                      questionId: pendingQ.questionId,
                      selectedOptionIds: multiSelectedIds.length > 0 ? multiSelectedIds : undefined,
                      includeBoardSelection: true
                    })
                  }
                >
                  提交当前选区
                </button>
              )}
              <button
                type="button"
                className="btn btn-xs"
                onClick={() =>
                  onRespondHumanQuestion({
                    questionId: pendingQ.questionId,
                    cancel: true
                  })
                }
              >
                取消协商
              </button>
              <span className="hitl-hint">也可直接在下方输入框打字回复</span>
            </div>
          </div>
        )}

        {isAgentRunning && liveAgentTrace.length > 0 ? (
          <AgentTraceTimeline steps={liveAgentTrace} live />
        ) : (
          toolStatus && <div className="tool-status-pill">⚙️ {toolStatus.summary}</div>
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

      <div className="chat-input-wrap">
        {showSlashPopup && !inputDisabled && (
          <div className="slash-autocomplete" role="listbox" aria-label="快捷斜杠命令联想">
            <div className="slash-autocomplete-header">
              <span>快捷命令（直接执行，不经过大模型）</span>
              <span className="slash-autocomplete-hint">↑↓ 选择 · Tab 补全 · Enter 执行 · Esc 关闭</span>
            </div>
            {slashSuggestions.map((cmd, idx) => (
              <button
                key={cmd.name}
                type="button"
                role="option"
                aria-selected={idx === slashActiveIdx}
                className={`slash-autocomplete-item ${idx === slashActiveIdx ? 'active' : ''}`}
                onMouseEnter={() => setSlashActiveIdx(idx)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applySlashSuggestion(cmd, true);
                }}
              >
                <span className="slash-cmd-usage">{cmd.usage}</span>
                <span className="slash-cmd-desc">{cmd.description}</span>
              </button>
            ))}
          </div>
        )}

        <form className="chat-input-bar" onSubmit={handleSubmit}>
          <input
            ref={inputRef}
            type="text"
            value={input}
            onChange={(e) => handleInputChange(e.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={
              state.controlState === 'AI_THINKING'
                ? 'AI 正在思考落子...'
                : isAgentRunning
                  ? '教练正在思考中...'
                  : '向 AI 教练提问，或输入 / 调出快捷命令...'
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
      </div>
    </aside>
  );
};
