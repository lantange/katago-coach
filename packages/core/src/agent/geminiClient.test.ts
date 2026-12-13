import { describe, expect, it } from 'vitest';
import { GeminiClient, type FetchLike } from './geminiClient.js';

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

describe('GeminiClient (@google/genai SDK, gemini-3.8-flash & proxy isolation)', () => {
  it('connects directly WITHOUT dispatcher when proxy is empty or omitted', async () => {
    let capturedUrl = '';
    let capturedDispatcher: unknown = 'UNSET';

    const mockFetch: FetchLike = async (input, init) => {
      capturedUrl = String(input);
      capturedDispatcher = init?.dispatcher;
      return jsonResponse({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                { text: '我先调用 KataGo 帮你看看。' },
                { functionCall: { name: 'evaluate_position', args: { maxVisits: 200 } } }
              ]
            }
          }
        ]
      });
    };

    const client = new GeminiClient({
      apiKey: 'demo-key',
      proxy: '',
      fetchImpl: mockFetch
    });

    expect(client.model).toBe('gemini-3.8-flash');
    expect(client.hasProxy).toBe(false);

    const res = await client.generate({
      systemInstruction: 'test',
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      tools: []
    });

    expect(capturedUrl).toContain('/models/gemini-3.8-flash:generateContent');
    expect(capturedDispatcher).toBeUndefined();
    expect(res.text).toBe('我先调用 KataGo 帮你看看。');
    expect(res.functionCalls).toEqual([
      { name: 'evaluate_position', args: { maxVisits: 200 } }
    ]);
    await client.close();
  });

  it('attaches undici ProxyAgent dispatcher ONLY when proxy URL is configured', async () => {
    let capturedDispatcher: unknown = undefined;

    const mockFetch: FetchLike = async (_input, init) => {
      capturedDispatcher = init?.dispatcher;
      return jsonResponse({
        candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] } }]
      });
    };

    const client = new GeminiClient({
      apiKey: 'demo-key',
      proxy: 'http://127.0.0.1:7890',
      fetchImpl: mockFetch
    });

    expect(client.hasProxy).toBe(true);
    await client.generate({
      systemInstruction: 'test',
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      tools: []
    });

    expect(capturedDispatcher).toBeDefined();
    await client.close();
  });

  it('preserves thoughtSignature and thought parts verbatim in rawParts while hiding thought text from res.text', async () => {
    const rawResponseParts = [
      { thought: true, text: '先思考一下这步应该调用 play_move_for_user。' },
      {
        functionCall: { name: 'play_move_for_user', args: {} },
        thoughtSignature: 'sig_abc123=='
      },
      { text: '我来帮你走这一步。', thoughtSignature: 'sig_def456==' }
    ];

    const mockFetch: FetchLike = async () =>
      jsonResponse({
        candidates: [{ content: { role: 'model', parts: rawResponseParts } }]
      });

    const client = new GeminiClient({
      apiKey: 'demo-key',
      fetchImpl: mockFetch
    });

    const res = await client.generate({
      systemInstruction: 'test',
      contents: [{ role: 'user', parts: [{ text: '帮我下这一步' }] }],
      tools: []
    });

    expect(res.text).toBe('我来帮你走这一步。');
    expect(res.functionCalls).toEqual([{ name: 'play_move_for_user', args: {} }]);
    expect(res.rawParts).toEqual(rawResponseParts);
    await client.close();
  });
});
