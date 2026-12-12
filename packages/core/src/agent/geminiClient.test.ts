import { describe, expect, it } from 'vitest';
import { GeminiClient, type FetchLike } from './geminiClient.js';

describe('GeminiClient (gemini-3.8-flash & proxy isolation)', () => {
  it('connects directly WITHOUT dispatcher when proxy is empty or omitted', async () => {
    let capturedUrl = '';
    let capturedDispatcher: unknown = 'UNSET';

    const mockFetch: FetchLike = async (url, init) => {
      capturedUrl = url;
      capturedDispatcher = init.dispatcher;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: '我先调用 KataGo 帮你看看。' },
                    { functionCall: { name: 'evaluate_position', args: { maxVisits: 200 } } }
                  ]
                }
              }
            ]
          })
      };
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

    expect(capturedUrl).toContain('/models/gemini-3.8-flash:generateContent?key=demo-key');
    expect(capturedDispatcher).toBeUndefined();
    expect(res.text).toBe('我先调用 KataGo 帮你看看。');
    expect(res.functionCalls).toEqual([
      { name: 'evaluate_position', args: { maxVisits: 200 } }
    ]);
    await client.close();
  });

  it('attaches undici ProxyAgent dispatcher ONLY when proxy URL is configured', async () => {
    let capturedDispatcher: unknown = undefined;

    const mockFetch: FetchLike = async (_url, init) => {
      capturedDispatcher = init.dispatcher;
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'ok' }] } }]
          })
      };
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
});
