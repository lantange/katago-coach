import {
  GoogleGenAI,
  type Content,
  type Fetch as GenAiFetch,
  type Part
} from '@google/genai';
import {
  fetch as undiciFetch,
  ProxyAgent,
  type Dispatcher,
  type RequestInfo as UndiciRequestInfo,
  type RequestInit as UndiciRequestInit
} from 'undici';
import type { GeminiFunctionDeclaration } from '../tools/registry.js';

export type LlmPart = Part;

export type LlmMessage = Content;

export interface LlmFunctionCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LlmGenerateRequest {
  systemInstruction: string;
  contents: LlmMessage[];
  tools: GeminiFunctionDeclaration[];
}

export interface LlmGenerateResponse {
  text: string;
  functionCalls: LlmFunctionCall[];
  rawParts: LlmPart[];
}

export interface LlmClient {
  generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse>;
  close?(): Promise<void>;
}

export type FetchLikeInit = RequestInit & {
  dispatcher?: Dispatcher;
};

export type FetchLike = (
  input: RequestInfo | URL,
  init?: FetchLikeInit
) => Promise<Response>;

export interface GeminiClientOptions {
  apiKey: string;
  model?: string;
  proxy?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
}

/**
 * Official @google/genai SDK client wrapper (default model: gemini-3.8-flash).
 * - Reads apiKey & proxy from coach.config.json.
 * - Uses @google/genai's `httpOptions.fetch` hook to route requests through undici:
 *   - If proxy is omitted or empty, connects directly WITHOUT any proxy dispatcher.
 *   - If proxy is non-empty, isolates traffic through a per-client undici ProxyAgent.
 * - Preserves response candidate parts verbatim (including thoughtSignature / thought)
 *   for multi-round thinking + function-calling continuity.
 */
export class GeminiClient implements LlmClient {
  readonly model: string;
  readonly proxyUrl: string | undefined;
  private readonly proxyAgent: ProxyAgent | undefined;
  private readonly ai: GoogleGenAI;

  constructor(options: GeminiClientOptions) {
    this.model = options.model?.trim() || 'gemini-3.8-flash';
    const trimmedProxy = options.proxy?.trim();
    this.proxyUrl = trimmedProxy && trimmedProxy.length > 0 ? trimmedProxy : undefined;
    this.proxyAgent = this.proxyUrl ? new ProxyAgent(this.proxyUrl) : undefined;

    const customFetch: GenAiFetch = async (input, init) => {
      const mergedInit: FetchLikeInit = { ...(init ?? {}) };
      if (this.proxyAgent) {
        mergedInit.dispatcher = this.proxyAgent;
      }

      if (options.fetchImpl) {
        return options.fetchImpl(input, mergedInit);
      }

      const res = await undiciFetch(
        input as unknown as UndiciRequestInfo,
        mergedInit as unknown as UndiciRequestInit
      );
      return res as unknown as Response;
    };

    const baseUrl = options.baseUrl?.trim().replace(/\/$/, '');

    this.ai = new GoogleGenAI({
      apiKey: options.apiKey,
      httpOptions: {
        ...(baseUrl ? { baseUrl } : {}),
        fetch: customFetch
      }
    });
  }

  get hasProxy(): boolean {
    return this.proxyAgent !== undefined;
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const response = await this.ai.models.generateContent({
      model: this.model,
      contents: request.contents,
      config: {
        systemInstruction: request.systemInstruction,
        tools:
          request.tools.length > 0
            ? [{ functionDeclarations: request.tools }]
            : undefined,
        temperature: 0.3
      }
    });

    const rawParts: LlmPart[] = response.candidates?.[0]?.content?.parts ?? [];

    const textChunks: string[] = [];
    for (const part of rawParts) {
      if (part.thought !== true && typeof part.text === 'string' && part.text.length > 0) {
        textChunks.push(part.text);
      }
    }

    const functionCalls: LlmFunctionCall[] = (response.functionCalls ?? [])
      .filter((fc): fc is typeof fc & { name: string } => typeof fc.name === 'string')
      .map((fc) => ({
        ...(fc.id ? { id: fc.id } : {}),
        name: fc.name,
        args: fc.args ?? {}
      }));

    return {
      text: textChunks.join('\n').trim(),
      functionCalls,
      rawParts
    };
  }

  async close(): Promise<void> {
    if (this.proxyAgent) {
      await this.proxyAgent.close();
    }
  }
}
