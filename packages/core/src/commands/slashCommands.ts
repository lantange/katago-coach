import { SLASH_COMMANDS } from '@katago-coach/shared';
import type { GameSessionManager } from '../game/sessionManager.js';
import { SessionError } from '../game/sessionManager.js';

export type SlashCommandResult =
  | { handled: false }
  | {
      handled: true;
      ok: boolean;
      command: string;
      reply: string;
    };

const HELP_TEXT = [
  '**可用快捷斜杠命令（直接执行，不消耗大模型对话）：**',
  ...SLASH_COMMANDS.map((cmd) => `- \`${cmd.usage}\`：${cmd.description}`)
].join('\n');

/**
 * Deterministic slash-command interceptor for chat input.
 * Executes editor/engine commands directly without calling the LLM or polluting the tool schema.
 */
export async function tryHandleSlashCommand(
  rawText: string,
  session: GameSessionManager
): Promise<SlashCommandResult> {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('/')) {
    return { handled: false };
  }

  const firstSpace = trimmed.search(/\s/);
  const command = (firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace)).toLowerCase();
  const rest = firstSpace === -1 ? '' : trimmed.slice(firstSpace + 1).trim();

  if (command === '/help') {
    session.appendSlashCommandExchange(trimmed, HELP_TEXT);
    return { handled: true, ok: true, command, reply: HELP_TEXT };
  }

  if (command === '/importsgf' || command === '/import-sgf') {
    if (!rest) {
      const reply = '请在 `/importsgf` 后粘贴完整的 SGF 文本（以 `(;` 开头），例如：`/importsgf (;GM[1]FF[4]SZ[9];B[ee])`';
      session.appendSlashCommandExchange(trimmed, reply);
      return { handled: true, ok: false, command: '/importsgf', reply };
    }
    try {
      const { snapshot, meta } = session.importSgfToStudy(rest, false);
      const title = meta.title ? `「${meta.title}」` : '';
      const reply = `已导入 SGF 棋谱${title}至临时白板（${snapshot.boardSize}×${snapshot.boardSize}，初始子 ${snapshot.initialStones.length} 颗，共 ${meta.totalSteps} 手${meta.hasBranches ? '，含多分支' : ''}）。可使用左盘下方打谱条步进浏览。`;
      session.appendSlashCommandExchange(trimmed, reply);
      return { handled: true, ok: true, command: '/importsgf', reply };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const reply = `导入 SGF 失败：${msg}`;
      session.appendSlashCommandExchange(trimmed, reply);
      return { handled: true, ok: false, command: '/importsgf', reply };
    }
  }

  if (command === '/next') {
    try {
      const res = await session.playBestMoveViaKataGo();
      const playerLabel = res.playedPlayer === 'B' ? '黑' : '白';
      const moveLabel = res.playedCoord === 'pass' ? '停着 (Pass)' : res.playedCoord;
      let reply: string;
      if (res.workspaceMode === 'study') {
        reply = `已由 KataGo 在白板试下一手：**${playerLabel} ${moveLabel}**（当前第 ${res.turn} 手）。`;
      } else if (res.aiReplyCoord) {
        const oppLabel = res.playedPlayer === 'B' ? '白' : '黑';
        const oppMove = res.aiReplyCoord === 'pass' ? '停着 (Pass)' : res.aiReplyCoord;
        reply = `已由 KataGo 代走一手：**${playerLabel} ${moveLabel}**，对手已应对：**${oppLabel} ${oppMove}**（当前第 ${res.turn} 手）。`;
      } else {
        reply = `已由 KataGo 代走一手：**${playerLabel} ${moveLabel}**（当前第 ${res.turn} 手）。`;
      }
      session.appendSlashCommandExchange(trimmed, reply);
      return { handled: true, ok: true, command: '/next', reply };
    } catch (err) {
      const msg =
        err instanceof SessionError ? err.message : err instanceof Error ? err.message : String(err);
      const reply = `无法执行 \`/next\`：${msg}`;
      session.appendSlashCommandExchange(trimmed, reply);
      return { handled: true, ok: false, command: '/next', reply };
    }
  }

  if (command === '/trial') {
    const sub = rest.toLowerCase();
    const snap = session.getSnapshot();
    if (sub === 'exit' || sub === 'stop' || sub === 'quit') {
      if (snap.workspaceMode === 'match' && snap.boardMode === 'local_trial') {
        const restored = session.exitLocalTrial();
        const reply = `已退出局部试炼场，无损返回原实战（第 ${restored.turn} 手）。`;
        session.appendSlashCommandExchange(trimmed, reply);
        return { handled: true, ok: true, command: '/trial', reply };
      }
      const reply = '当前未处于局部试炼模式。';
      session.appendSlashCommandExchange(trimmed, reply);
      return { handled: true, ok: false, command: '/trial', reply };
    }

    if (snap.workspaceMode !== 'match') {
      const reply = '局部试炼场仅在「实战对弈」模式下可用，请先返回实战再使用 `/trial`。';
      session.appendSlashCommandExchange(trimmed, reply);
      return { handled: true, ok: false, command: '/trial', reply };
    }

    const allowedPoints = snap.boardSelection?.allowedPoints ?? [];
    if (allowedPoints.length === 0) {
      const reply =
        '未找到选区：请先点击顶部「选区工具」→「空点范围」拖框或点选允许落子的区域，再输入 `/trial` 开启局部试炼。';
      session.appendSlashCommandExchange(trimmed, reply);
      return { handled: true, ok: false, command: '/trial', reply };
    }

    try {
      const started = session.enterLocalTrial({ allowedPoints });
      const count = started.localTrialAllowedPoints?.length ?? allowedPoints.length;
      const reply = `已基于当前选区（共 ${count} 个交叉点）开启局部试炼场！双方落子将严格限制在选区内，随时可点底部「退出试炼」或输入 \`/trial exit\` 无损返回原实战。`;
      session.appendSlashCommandExchange(trimmed, reply);
      return { handled: true, ok: true, command: '/trial', reply };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const reply = `无法开启局部试炼：${msg}`;
      session.appendSlashCommandExchange(trimmed, reply);
      return { handled: true, ok: false, command: '/trial', reply };
    }
  }

  const unknownReply = `未识别的斜杠命令 \`${command}\`。输入 \`/help\` 查看所有可用命令。`;
  session.appendSlashCommandExchange(trimmed, unknownReply);
  return { handled: true, ok: false, command, reply: unknownReply };
}
