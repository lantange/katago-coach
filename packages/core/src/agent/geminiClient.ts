import { fetch as undiciFetch, ProxyAgent, type Dispatcher } from 'undici';
import type { GeminiFunctionDeclaration } from '../tools/registry.js';

export type LlmPart =
  | { text: string }
  | { functionCall: { name: string; args: Record<string, unknown> } }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

export interface LlmMessage {
  role: 'user' | 'model';
  parts: LlmPart[];
}

export interface LlmGenerateRequest {
  systemInstruction: string;
  contents: LlmMessage[];
  tools: GeminiFunctionDeclaration[];
}

export interface LlmGenerateResponse {
  text: string;
  functionCalls: Array<{ name: string; args: Record<string, unknown> }>;
  rawParts: LlmPart[];
}

export interface LlmClient {
  generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse>;
  close?(): Promise<void>;
}

export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    dispatcher?: Dispatcher;
  }
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface GeminiClientOptions {
  apiKey: string;
  model?: string;
  proxy?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
}

/**
 * Gemini REST API client (default model: gemini-3.8-flash).
 * - Reads apiKey & proxy from coach.config.json.
 * - If proxy is omitted or empty, connects directly WITHOUT any proxy dispatcher.
 * - If proxy is non-empty, isolates traffic through an undici ProxyAgent.
 */
export class GeminiClient implements LlmClient {
  readonly model: string;
  readonly proxyUrl: string | undefined;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly proxyAgent: ProxyAgent | undefined;
  private readonly fetchImpl: FetchLike;

  constructor(options: GeminiClientOptions) {
    this.apiKey = options.apiKey;
    this.model = options.model?.trim() || 'gemini-3.8-flash';
    const trimmedProxy = options.proxy?.trim();
    this.proxyUrl = trimmedProxy && trimmedProxy.length > 0 ? trimmedProxy : undefined;
    this.proxyAgent = this.proxyUrl ? new ProxyAgent(this.proxyUrl) : undefined;
    this.baseUrl = (options.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(
      /\/$/,
      ''
    );
    this.fetchImpl = options.fetchImpl ?? ((url, init) => undiciFetch(url, init));
  }

  get hasProxy(): boolean {
    return this.proxyAgent !== undefined;
  }

  async generate(request: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const url = `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;

    const body = JSON.stringify({
      systemInstruction: {
        parts: [{ text: request.systemInstruction }]
      },
      contents: request.contents,
      tools:
        request.tools.length > 0
          ? [{ functionDeclarations: request.tools }]
          : undefined,
      generationConfig: {
        temperature: 0.3
      }
    });

    const init: Parameters<FetchLike>[1] = {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body
    };

    if (this.proxyAgent) {
      init.dispatcher = this.proxyAgent;
    }

    const res = await this.fetchImpl(url, init);
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(`Gemini API error (${res.status}): ${rawText.slice(0, 400)}`);
    }

    const json = JSON.parse(rawText) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            text?: string;
            functionCall?: { name: string; args?: Record<string, unknown> };
          }>;
        };
      }>;
    };

    const parts = json.candidates?.[0]?.content?.parts ?? [];
    const textChunks: string[] = [];
    const functionCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const rawParts: LlmPart[] = [];

    for (const part of parts) {
      if (typeof part.text === 'string' && part.text.length > 0) {
        textChunks.push(part.text);
        rawParts.push({ text: part.text });
      }
      if (part.functionCall && typeof part.functionCall.name === 'string') {
        const fc = {
          name: part.functionCall.name,
          args: part.functionCall.args ?? {}
        };
        functionCalls.push(fc);
        rawParts.push({ functionCall: fc });
      }
    }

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
