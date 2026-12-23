export interface SlashCommandSpec {
  /** Primary command text inserted when selected (e.g. "/next", "/importsgf", "/trial exit") */
  name: string;
  /** Full usage signature shown in autocomplete and /help */
  usage: string;
  /** Short Chinese description */
  description: string;
  /** Whether the command expects trailing arguments after a space */
  needsArgs: boolean;
}

export const SLASH_COMMANDS: readonly SlashCommandSpec[] = [
  {
    name: '/next',
    usage: '/next',
    description: '让 KataGo 基于当前盘面直接落下一步最优手（实战与白板通用）',
    needsArgs: false
  },
  {
    name: '/importsgf',
    usage: '/importsgf <SGF文本>',
    description: '直接导入 SGF 棋谱到临时白板打谱',
    needsArgs: true
  },
  {
    name: '/trial',
    usage: '/trial',
    description: '在实战中基于当前「空点范围」选区开启局部试炼场',
    needsArgs: false
  },
  {
    name: '/trial exit',
    usage: '/trial exit',
    description: '退出局部试炼场，无损返回原实战',
    needsArgs: false
  },
  {
    name: '/help',
    usage: '/help',
    description: '显示所有可用斜杠命令说明',
    needsArgs: false
  }
] as const;

/**
 * Filter slash commands for live autocomplete when the input starts with "/".
 * Returns empty array once the user has already started typing arguments for an arg-taking command
 * (e.g. "/importsgf (;GM[1]...)").
 */
export function filterSlashCommands(rawInput: string): SlashCommandSpec[] {
  if (!rawInput.startsWith('/')) {
    return [];
  }
  const lower = rawInput.toLowerCase();

  // If user already typed an arg-taking command followed by a space, close autocomplete
  const alreadyTypingArgs = SLASH_COMMANDS.some(
    (cmd) => cmd.needsArgs && lower.startsWith(`${cmd.name} `)
  );
  if (alreadyTypingArgs) {
    return [];
  }

  const query = lower.trimEnd();
  if (query === '/') {
    return [...SLASH_COMMANDS];
  }

  // Prefer prefix matches first, then substring matches on name or description
  const prefixMatches: SlashCommandSpec[] = [];
  const otherMatches: SlashCommandSpec[] = [];
  const cleanQuery = query.slice(1); // without leading '/'

  for (const cmd of SLASH_COMMANDS) {
    const cmdLower = cmd.name.toLowerCase();
    if (cmdLower.startsWith(query)) {
      prefixMatches.push(cmd);
    } else if (
      cleanQuery.length > 0 &&
      (cmdLower.includes(cleanQuery) || cmd.description.toLowerCase().includes(cleanQuery))
    ) {
      otherMatches.push(cmd);
    }
  }

  return [...prefixMatches, ...otherMatches];
}
