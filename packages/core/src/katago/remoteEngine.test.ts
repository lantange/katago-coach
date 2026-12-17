import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { RemoteKataGoEngine } from './remoteEngine.js';

describe('RemoteKataGoEngine', () => {
  let server: ReturnType<typeof createServer> | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it('sends /analyze POST and parses KataGoAnalysisResponse', async () => {
    let receivedBody: unknown;
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.method === 'POST' && req.url === '/analyze') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'q1',
              isDuringSearch: false,
              turnNumber: 0,
              moveInfos: [
                {
                  move: 'Q16',
                  visits: 50,
                  winrate: 0.52,
                  scoreLead: 0.4,
                  prior: 0.15,
                  order: 0,
                  pv: ['Q16', 'D4']
                }
              ],
              rootInfo: {
                currentPlayer: 'B',
                winrate: 0.52,
                scoreLead: 0.4,
                visits: 50
              }
            })
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const engine = new RemoteKataGoEngine({ baseUrl: `http://127.0.0.1:${addr.port}/` });

    const result = await engine.analyze({
      id: 'q1',
      moves: [],
      rules: 'chinese',
      komi: 7.5,
      boardXSize: 19,
      boardYSize: 19,
      maxVisits: 50
    });

    expect(receivedBody).toMatchObject({ id: 'q1', maxVisits: 50 });
    expect(result.source).toBe('katago_real');
    expect(result.response.rootInfo.visits).toBe(50);
    expect(result.response.moveInfos[0]?.move).toBe('Q16');
    await engine.close();
  });

  it('throws KataGoEngineError on HTTP error', async () => {
    server = createServer((_req, res) => {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway');
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const engine = new RemoteKataGoEngine({ baseUrl: `http://127.0.0.1:${addr.port}` });

    await expect(
      engine.analyze({
        id: 'q-err',
        moves: [],
        rules: 'chinese',
        komi: 7.5,
        boardXSize: 19,
        boardYSize: 19
      })
    ).rejects.toThrow(/Remote KataGo HTTP 502/);
    await engine.close();
  });
});
