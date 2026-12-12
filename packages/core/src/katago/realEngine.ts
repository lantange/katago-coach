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

interface PendingQuery {
  resolve: (res: KataGoAnalyzeResult) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Production KataGo Analysis child-process adapter (stdin/stdout JSON Lines).
 * Supports out-of-order concurrent responses, error-first parsing, and clean shutdown.
 */
export class RealKataGoEngine implements KataGoEngine {
  private readonly options: RealKataGoEngineOptions;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private readonly pending = new Map<string, PendingQuery>();

  constructor(options: RealKataGoEngineOptions) {
    this.options = options;
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.proc && !this.proc.killed) {
      return this.proc;
    }

    const proc = spawn(this.options.binaryPath, this.options.args, {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.proc = proc;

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

    proc.on('exit', (code, signal) => {
      const err = new KataGoEngineError(
        `KataGo process exited unexpectedly (code=${code}, signal=${signal})`
      );
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
      this.proc = null;
      this.rl?.close();
      this.rl = null;
    });

    return proc;
  }

  async analyze(request: KataGoAnalysisRequest): Promise<KataGoAnalyzeResult> {
    const req = KataGoAnalysisRequestSchema.parse(request);
    const proc = this.ensureStarted();
    const timeoutMs = this.options.requestTimeoutMs ?? 30_000;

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
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new KataGoEngineError('KataGoEngine closed'));
    }
    this.pending.clear();
    this.rl?.close();
    this.rl = null;
    if (this.proc && !this.proc.killed) {
      this.proc.kill('SIGTERM');
    }
    this.proc = null;
  }
}
