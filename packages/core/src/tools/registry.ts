import { EventEmitter } from 'node:events';
import type { FunctionDeclaration, Schema } from '@google/genai';
import type { z } from 'zod';
import type { AgentChoice, VariationCard } from '@katago-coach/shared';
import type { GameSessionManager } from '../game/sessionManager.js';
import { SessionError } from '../game/sessionManager.js';
import { KataGoEngineError, type KataGoEngine } from '../katago/types.js';
import type { PatternLibrary } from '../patterns/patternLibrary.js';
import type { SkillManager } from '../skills/skillManager.js';

export type GeminiFunctionDeclaration = FunctionDeclaration;

export interface ToolTurnCollector {
  variations: VariationCard[];
  choices: AgentChoice[];
}

export interface ToolContext {
  session: GameSessionManager;
  katagoEngine: KataGoEngine;
  patternLibrary?: PatternLibrary;
  skillManager?: SkillManager;
  collector: ToolTurnCollector;
}

export interface ToolExecutionResult {
  ok: boolean;
  data?: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
}

export interface ToolDefinition<TArgs = any> {
  name: string;
  description: string;
  parameters: Schema;
  schema: z.ZodType<TArgs>;
  execute: (args: TArgs, ctx: ToolContext) => Promise<ToolExecutionResult>;
}

export interface ToolStatusEvent {
  toolName: string;
  status: 'running' | 'done' | 'error';
  summary: string;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  register<TArgs>(tool: ToolDefinition<TArgs>): void {
    this.tools.set(tool.name, tool as ToolDefinition);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  toGeminiFunctionDeclarations(): GeminiFunctionDeclaration[] {
    return this.list().map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters
    }));
  }
}

/**
 * Gemini CLI inspired CoreToolScheduler:
 * Centralizes argument validation, status event streaming, and safe error normalization.
 */
export class CoreToolScheduler extends EventEmitter {
  private readonly registry: ToolRegistry;

  constructor(registry: ToolRegistry) {
    super();
    this.registry = registry;
  }

  private emitStatus(event: ToolStatusEvent): void {
    this.emit('toolStatus', event);
  }

  async schedule(
    toolName: string,
    rawArgs: unknown,
    ctx: ToolContext
  ): Promise<ToolExecutionResult> {
    const tool = this.registry.get(toolName);
    if (!tool) {
      return {
        ok: false,
        errorCode: 'UNKNOWN_TOOL',
        errorMessage: `未注册的工具：${toolName}`
      };
    }

    const parsed = tool.schema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        errorCode: 'INVALID_ARGS',
        errorMessage: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')
      };
    }

    this.emitStatus({
      toolName,
      status: 'running',
      summary: `正在执行 ${toolName}...`
    });

    try {
      const result = await tool.execute(parsed.data, ctx);
      this.emitStatus({
        toolName,
        status: result.ok ? 'done' : 'error',
        summary: result.ok ? `${toolName} 完成` : (result.errorMessage ?? `${toolName} 失败`)
      });
      return result;
    } catch (err: unknown) {
      const normalized: ToolExecutionResult =
        err instanceof SessionError
          ? { ok: false, errorCode: err.code, errorMessage: err.message }
          : err instanceof KataGoEngineError
            ? { ok: false, errorCode: 'KATAGO_ERROR', errorMessage: err.message }
            : {
                ok: false,
                errorCode: 'TOOL_ERROR',
                errorMessage: err instanceof Error ? err.message : String(err)
              };

      this.emitStatus({
        toolName,
        status: 'error',
        summary: normalized.errorMessage ?? `${toolName} 出错`
      });
      return normalized;
    }
  }
}
