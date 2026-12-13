import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';
import {
  isKataGoErrorResponse,
  KataGoAnalysisRequestSchema,
  KataGoAnalysisResponseSchema,
  type KataGoAnalysisRequest
} from '@katago-coach/shared';
import {
  KataGoEngineError,
  type KataGoAnalyzeResult,
  type KataGoEngine
} from './types.js';

export interface RealKataGoEngineOptions {
  binaryPath: string;
  args: string[];
  requestTimeoutMs?: number;
}

export interface KataGoCliConfig {
  configPath: string;
  mainModelPath: string;
  humanModelPath?: string;
}

export function buildKataGoAnalysisArgs(cfg: KataGoCliConfig): string[] {
  const args = ['analysis', '-config', cfg.configPath, '-model', cfg.mainModelPath];
  if (cfg.humanModelPath && cfg.humanModelPath.trim().length > 0) {
    args.push('-human-model', cfg.humanModelPath.trim());
  }
  args.push('-quit-without-waiting');
  return args;
}

interface PendingQuery {
  resolve: (res: KataGoAnalyzeResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MAX_STDERR_LINES = 20;

/**
 * Production KataGo Analysis child-process adapter (stdin/stdout JSON Lines).
 * Supports out-of-order concurrent responses, error-first parsing, stderr draining,
 * and clean shutdown.
 */
export class RealKataGoEngine implements KataGoEngine {
  private readonly options: RealKataGoEngineOptions;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private stderrRl: readline.Interface | null = null;
  private recentStderr: string[] = [];
  private readonly pending = new Map<string, PendingQuery>();

  constructor(options: RealKataGoEngineOptions) {
    this.options = options;
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  private cleanupStreams(): void {
    this.rl?.close();
    this.rl = null;
    this.stderrRl?.close();
    this.stderrRl = null;
    this.proc = null;
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    this.recentStderr = [];
    const proc = spawn(this.options.binaryPath, this.options.args, {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.proc = proc;

    // Drain stderr continuously so the OS pipe buffer never fills and deadlocks KataGo,
    // while retaining the latest lines for clear crash diagnostics.
    const stderrRl = readline.createInterface({ input: proc.stderr });
    this.stderrRl = stderrRl;
    stderrRl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.recentStderr.push(trimmed);
      if (this.recentStderr.length > MAX_STDERR_LINES) {
        this.recentStderr.shift();
      }
    });

    const rl = readline.createInterface({ input: proc.stdout });
    this.rl = rl;

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      let json: unknown;
      try {
        json = JSON.parse(trimmed);
      } catch {
        return;
      }

      const id =
        typeof json === 'object' && json !== null && 'id' in json && typeof (json as { id?: unknown }).id === 'string'
          ? (json as { id: string }).id
          : undefined;
      if (!id) return;

      const entry = this.pending.get(id);
      if (!entry) return;

      // Always check "error" field first (KataGo protocol invariant)
      if (isKataGoErrorResponse(json)) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(
          new KataGoEngineError(json.error, { queryId: id, field: json.field })
        );
        return;
      }

      const parsed = KataGoAnalysisResponseSchema.safeParse(json);
      if (!parsed.success) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(
          new KataGoEngineError(`Invalid KataGo response schema: ${parsed.error.message}`, {
            queryId: id
          })
        );
        return;
      }

      if (parsed.data.isDuringSearch) {
        return; // Ignore intermediate progress updates; wait for final response
      }

      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve({ response: parsed.data, source: 'katago_real' });
    });

    proc.on('error', (spawnErr) => {
      const err = new KataGoEngineError(
        `Failed to start KataGo process (${this.options.binaryPath}): ${spawnErr.message}`
      );
      this.rejectAllPending(err);
      this.cleanupStreams();
    });

    proc.on('exit', (code, signal) => {
      const stderrTail =
        this.recentStderr.length > 0
          ? ` | stderr: ${this.recentStderr.slice(-5).join(' ; ')}`
          : '';
      const err = new KataGoEngineError(
        `KataGo process exited unexpectedly (code=${code}, signal=${signal})${stderrTail}`
      );
      this.rejectAllPending(err);
      this.cleanupStreams();
    });

    return proc;
  }

  async analyze(request: KataGoAnalysisRequest): Promise<KataGoAnalyzeResult> {
    const req = KataGoAnalysisRequestSchema.parse(request);
    const proc = this.ensureStarted();
    const timeoutMs = this.options.requestTimeoutMs ?? 60_000;

    return new Promise<KataGoAnalyzeResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(req.id);
        reject(new KataGoEngineError(`KataGo query timed out (${req.id})`, { queryId: req.id }));
      }, timeoutMs);

      this.pending.set(req.id, { resolve, reject, timer });
      proc.stdin.write(JSON.stringify(req) + '\n');
    });
  }

  async close(): Promise<void> {
    this.rejectAllPending(new KataGoEngineError('KataGoEngine closed'));
    const proc = this.proc;
    this.cleanupStreams();
    if (proc && !proc.killed && proc.exitCode === null) {
      try {
        proc.stdin.end();
      } catch {
        // ignore broken pipe on shutdown
      }
      proc.kill('SIGTERM');
    }
  }
}
