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

export interface RemoteKataGoEngineOptions {
  baseUrl: string;
  requestTimeoutMs?: number;
}

/**
 * Remote KataGo Analysis HTTP adapter (e.g. Google Colab + Cloudflare Tunnel).
 */
export class RemoteKataGoEngine implements KataGoEngine {
  private readonly baseUrl: string;
  private readonly requestTimeoutMs: number;
  private readonly inflight = new Set<AbortController>();

  constructor(options: RemoteKataGoEngineOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.requestTimeoutMs = options.requestTimeoutMs ?? 120_000;
  }

  async analyze(request: KataGoAnalysisRequest): Promise<KataGoAnalyzeResult> {
    const validatedReq = KataGoAnalysisRequestSchema.parse(request);
    const controller = new AbortController();
    this.inflight.add(controller);
    const timer = setTimeout(() => {
      controller.abort();
    }, this.requestTimeoutMs);

    try {
      const res = await fetch(`${this.baseUrl}/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(validatedReq),
        signal: controller.signal
      });

      if (!res.ok) {
        const body = await res.text().catch(() => '');
        throw new KataGoEngineError(
          `Remote KataGo HTTP ${res.status}${body ? `: ${body}` : ''}`,
          { queryId: validatedReq.id }
        );
      }

      const json: unknown = await res.json();
      if (isKataGoErrorResponse(json)) {
        throw new KataGoEngineError(json.error, {
          queryId: json.id ?? validatedReq.id,
          field: json.field
        });
      }

      const parsed = KataGoAnalysisResponseSchema.parse(json);
      return { response: parsed, source: 'katago_real' };
    } catch (err: unknown) {
      if (err instanceof KataGoEngineError) {
        throw err;
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new KataGoEngineError(
          `Remote KataGo query ${validatedReq.id} timed out after ${this.requestTimeoutMs}ms`,
          { queryId: validatedReq.id }
        );
      }
      throw new KataGoEngineError(
        err instanceof Error ? err.message : String(err),
        { queryId: validatedReq.id }
      );
    } finally {
      clearTimeout(timer);
      this.inflight.delete(controller);
    }
  }

  async close(): Promise<void> {
    for (const controller of this.inflight) {
      controller.abort();
    }
    this.inflight.clear();
  }
}
