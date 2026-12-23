import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { BoardSelection, BoardSize, CellState, StoneColor } from '@katago-coach/shared';

export interface SkillMetadata {
  name: string;
  description: string;
  availableReferences: string[];
  availableScripts: string[];
}

interface LoadedSkillEntry extends SkillMetadata {
  dirPath: string;
  content: string;
}

export interface SkillScriptBoardContext {
  boardSize: BoardSize;
  board: CellState[][];
  nextPlayer: StoneColor;
  koPoint: string | null;
  boardHash: string;
  boardSelection: BoardSelection | null;
}

export interface RunSkillScriptResult {
  ok: boolean;
  timedOut?: boolean;
  data?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
}

function parseFrontmatter(raw: string): {
  meta: Record<string, string>;
  body: string;
} {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith('---')) {
    return { meta: {}, body: raw };
  }
  const endIdx = trimmed.indexOf('\n---', 3);
  if (endIdx === -1) {
    return { meta: {}, body: raw };
  }
  const headerBlock = trimmed.slice(3, endIdx).trim();
  const body = trimmed.slice(endIdx + 4).trim();
  const meta: Record<string, string> = {};
  for (const line of headerBlock.split('\n')) {
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim().replace(/^["']|["']$/g, '');
    if (key) meta[key] = val;
  }
  return { meta, body };
}

export interface SkillManagerOptions {
  skillsDir: string;
}

const ALLOWED_SCRIPT_EXTENSIONS = new Set(['.mjs', '.js', '.py']);
const ALLOWED_REFERENCE_EXTENSIONS = new Set(['.md', '.txt', '.json']);

/**
 * Manages Always-on rules and On-demand Skill packages (`SKILL.md` + `references/` + whitelisted `scripts/`).
 * Strictly enforces script whitelisting and `shell: false` (no open bash execution).
 */
export class SkillManager {
  private readonly skillsDir: string;
  private alwaysOnPrompt = '';
  private skills = new Map<string, LoadedSkillEntry>();
  private loaded = false;

  constructor(options: SkillManagerOptions) {
    this.skillsDir = path.resolve(options.skillsDir);
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  getAlwaysOnPrompt(): string {
    return this.alwaysOnPrompt;
  }

  listSkills(): SkillMetadata[] {
    return [...this.skills.values()]
      .map((s) => ({
        name: s.name,
        description: s.description,
        availableReferences: [...s.availableReferences],
        availableScripts: [...s.availableScripts]
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  buildSkillIndexPrompt(): string {
    const list = this.listSkills();
    if (list.length === 0) return '';
    const lines = [
      '【可用按需 Skill 目录（遇到对应目标时先调用 load_skill 读取方法论）】',
      ...list.map((s) => {
        const extras: string[] = [];
        if (s.availableScripts.length > 0) {
          extras.push(`预置脚本: ${s.availableScripts.join(', ')}`);
        }
        if (s.availableReferences.length > 0) {
          extras.push(`参考文档: ${s.availableReferences.join(', ')}`);
        }
        const suffix = extras.length > 0 ? `（${extras.join('；')}）` : '';
        return `- ${s.name}: ${s.description}${suffix}`;
      })
    ];
    return lines.join('\n');
  }

  async load(): Promise<void> {
    this.skills.clear();
    this.alwaysOnPrompt = '';

    try {
      this.alwaysOnPrompt = (
        await readFile(path.join(this.skillsDir, 'always-on.md'), 'utf8')
      ).trim();
    } catch {
      this.alwaysOnPrompt = '';
    }

    let entries;
    try {
      entries = await readdir(this.skillsDir, { withFileTypes: true });
    } catch {
      this.loaded = false;
      return;
    }

    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      const dirPath = path.join(this.skillsDir, dirent.name);
      const skillMdPath = path.join(dirPath, 'SKILL.md');

      let rawMd: string;
      try {
        rawMd = await readFile(skillMdPath, 'utf8');
      } catch {
        continue;
      }

      const { meta, body } = parseFrontmatter(rawMd);
      const name = meta.name || dirent.name;
      const description = meta.description || `Skill: ${name}`;

      const availableReferences = await this.scanSubdir(
        path.join(dirPath, 'references'),
        ALLOWED_REFERENCE_EXTENSIONS
      );
      const availableScripts = await this.scanSubdir(
        path.join(dirPath, 'scripts'),
        ALLOWED_SCRIPT_EXTENSIONS
      );

      this.skills.set(name, {
        name,
        description,
        dirPath,
        content: body,
        availableReferences,
        availableScripts
      });
    }

    this.loaded = true;
  }

  private async scanSubdir(dir: string, allowedExts: Set<string>): Promise<string[]> {
    try {
      const files = await readdir(dir, { withFileTypes: true });
      return files
        .filter((f) => f.isFile() && allowedExts.has(path.extname(f.name).toLowerCase()))
        .map((f) => f.name)
        .sort();
    } catch {
      return [];
    }
  }

  async loadSkill(
    name: string,
    referenceFile?: string
  ): Promise<
    | {
        ok: true;
        data: {
          name: string;
          description: string;
          referenceFile?: string;
          content: string;
          availableReferences: string[];
          availableScripts: string[];
        };
      }
    | { ok: false; errorCode: string; errorMessage: string }
  > {
    const entry = this.skills.get(name);
    if (!entry) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        errorMessage: `未找到名为 "${name}" 的 Skill。可用 Skill：${this.listSkills()
          .map((s) => s.name)
          .join(', ')}`
      };
    }

    if (referenceFile) {
      const base = path.basename(referenceFile);
      if (base !== referenceFile || !entry.availableReferences.includes(base)) {
        return {
          ok: false,
          errorCode: 'NOT_FOUND',
          errorMessage: `Skill "${name}" 中不存在白名单参考文档 "${referenceFile}"。可用：${
            entry.availableReferences.join(', ') || '无'
          }`
        };
      }
      const refDir = path.resolve(entry.dirPath, 'references');
      const fullPath = path.resolve(refDir, base);
      if (!fullPath.startsWith(refDir + path.sep)) {
        return {
          ok: false,
          errorCode: 'INVALID_ARGS',
          errorMessage: '非法参考文档路径'
        };
      }
      const content = await readFile(fullPath, 'utf8');
      return {
        ok: true,
        data: {
          name: entry.name,
          description: entry.description,
          referenceFile: base,
          content,
          availableReferences: [...entry.availableReferences],
          availableScripts: [...entry.availableScripts]
        }
      };
    }

    return {
      ok: true,
      data: {
        name: entry.name,
        description: entry.description,
        content: entry.content,
        availableReferences: [...entry.availableReferences],
        availableScripts: [...entry.availableScripts]
      }
    };
  }

  async runSkillScript(options: {
    skillName: string;
    scriptName: string;
    input?: Record<string, unknown>;
    boardContext: SkillScriptBoardContext;
    timeoutMs?: number;
  }): Promise<RunSkillScriptResult> {
    const entry = this.skills.get(options.skillName);
    if (!entry) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        errorMessage: `未找到 Skill "${options.skillName}"`
      };
    }

    const base = path.basename(options.scriptName);
    if (base !== options.scriptName || !entry.availableScripts.includes(base)) {
      return {
        ok: false,
        errorCode: 'FORBIDDEN_SCRIPT',
        errorMessage: `脚本 "${options.scriptName}" 不在 Skill "${options.skillName}" 的白名单内。允许脚本：${
          entry.availableScripts.join(', ') || '无'
        }`
      };
    }

    const scriptsDir = path.resolve(entry.dirPath, 'scripts');
    const scriptPath = path.resolve(scriptsDir, base);
    if (!scriptPath.startsWith(scriptsDir + path.sep)) {
      return {
        ok: false,
        errorCode: 'FORBIDDEN_SCRIPT',
        errorMessage: '非法脚本路径（禁止路径穿越）'
      };
    }

    const ext = path.extname(base).toLowerCase();
    const command = ext === '.py' ? 'python3' : process.execPath;
    const timeoutMs = Math.max(500, Math.min(15_000, options.timeoutMs ?? 5_000));

    const payload = JSON.stringify({
      ...options.boardContext,
      input: options.input ?? {}
    });

    return new Promise<RunSkillScriptResult>((resolve) => {
      const child = spawn(command, [scriptPath], {
        cwd: entry.dirPath,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe']
      });

      let stdout = '';
      let stderr = '';
      let settled = false;

      const finish = (res: RunSkillScriptResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };

      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        finish({
          ok: true,
          timedOut: true,
          data: {
            status: 'TIMEOUT',
            level: 'INCONCLUSIVE',
            script: `${options.skillName}/${base}`,
            timeoutMs,
            message: `预置脚本 ${options.skillName}/${base} 在 ${timeoutMs}ms 内未完成（超时）。请如实告知用户当前计算超出时间预算。`
          }
        });
      }, timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });

      child.on('error', (err) => {
        finish({
          ok: false,
          errorCode: 'SCRIPT_ERROR',
          errorMessage: `启动脚本失败：${err.message}`
        });
      });

      child.on('close', (code) => {
        if (code !== 0) {
          finish({
            ok: false,
            errorCode: 'SCRIPT_ERROR',
            errorMessage: `脚本退出码 ${code}：${stderr.trim() || stdout.trim() || '未知错误'}`
          });
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            finish({
              ok: false,
              errorCode: 'SCRIPT_ERROR',
              errorMessage: '脚本返回结果必须为 JSON 对象'
            });
            return;
          }
          finish({
            ok: true,
            data: parsed as Record<string, unknown>
          });
        } catch (err) {
          finish({
            ok: false,
            errorCode: 'SCRIPT_ERROR',
            errorMessage: `无法解析脚本返回的 JSON：${err instanceof Error ? err.message : String(err)}`
          });
        }
      });

      child.stdin.write(payload);
      child.stdin.end();
    });
  }
}
