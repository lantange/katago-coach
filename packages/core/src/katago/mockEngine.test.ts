import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MockKataGoEngine } from './mockEngine.js';
import { buildKataGoAnalysisArgs, RealKataGoEngine } from './realEngine.js';
import { buildBidirectionalAllowMoves, KataGoEngineError } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.resolve(__dirname, '../../../../fixtures/katago');

describe('MockKataGoEngine (Golden Fixtures Replay + Fallback)', () => {
  it('replays 01_board_sizes fixtures accurately across 9x9, 13x13, 19x19', async () => {
    const engine = new MockKataGoEngine({ fixturesDir });
    const count = await engine.loadFixtures();
    expect(count).toBeGreaterThanOrEqual(10);

    const raw = JSON.parse(
      await readFile(path.join(fixturesDir, '01_board_sizes.json'), 'utf8')
    ) as { cases: Array<{ name: string; request: any }> };

    for (const c of raw.cases) {
      const res = await engine.analyze({ ...c.request, id: `test_${c.name}` });
      expect(res.source).toBe('fixture_replay');
      expect(res.response.id).toBe(`test_${c.name}`);
      const n = c.request.boardXSize;
      expect(res.response.ownership).toHaveLength(n * n);
      expect(res.response.policy).toHaveLength(n * n + 1);
      expect(res.response.humanPolicy).toHaveLength(n * n + 1);
    }
  });

  it('replays 04_local_trial_allow_moves root with bidirectional allowMoves', async () => {
    const engine = new MockKataGoEngine({ fixturesDir });
    const raw = JSON.parse(
      await readFile(path.join(fixturesDir, '04_local_trial_allow_moves.json'), 'utf8')
    ) as { root: { request: any } };

    const res = await engine.analyze({ ...raw.root.request, id: 'replay_local_root' });
    expect(res.source).toBe('fixture_replay');
    expect(res.response.moveInfos.length).toBeGreaterThan(0);
  });

  it('throws KataGoEngineError on recorded error cases in 07_edge_and_error_cases', async () => {
    const engine = new MockKataGoEngine({ fixturesDir });
    const raw = JSON.parse(
      await readFile(path.join(fixturesDir, '07_edge_and_error_cases.json'), 'utf8')
    ) as { cases: Array<{ name: string; request: any }> };

    const invalidCoordCase = raw.cases.find((c) => c.name === 'error_invalid_coordinate')!;
    await expect(
      engine.analyze({ ...invalidCoordCase.request, id: 'err_z99' })
    ).rejects.toBeInstanceOf(KataGoEngineError);

    const invalidProfileCase = raw.cases.find((c) => c.name === 'error_invalid_human_profile')!;
    await expect(
      engine.analyze({ ...invalidProfileCase.request, id: 'err_profile' })
    ).rejects.toBeInstanceOf(KataGoEngineError);
  });

  it('generates schema-valid fallback responses and strictly enforces bidirectional allowMoves', async () => {
    const engine = new MockKataGoEngine({ fixturesDir });
    const allowMoves = buildBidirectionalAllowMoves(
      9,
      { minRow: 0, maxRow: 2, minCol: 0, maxCol: 2 }, // A7-C9 top-left 3x3
      12
    );
    expect(allowMoves).toHaveLength(2);
    expect(allowMoves.map((s) => s.player).sort()).toEqual(['B', 'W']);

    const res = await engine.analyze({
      id: 'fallback_local_1',
      boardXSize: 9,
      boardYSize: 9,
      rules: 'chinese',
      komi: 7.5,
      moves: [['B', 'E5'], ['W', 'D4']],
      maxVisits: 100,
      includeOwnership: true,
      includePolicy: true,
      allowMoves
    });

    expect(res.source).toBe('mock_fallback');
    expect(res.response.ownership).toHaveLength(81);
    expect(res.response.policy).toHaveLength(82);

    const allowedSet = new Set(allowMoves[0].moves);
    for (const info of res.response.moveInfos) {
      expect(allowedSet.has(info.move)).toBe(true);
      for (const pvMove of info.pv) {
        expect(allowedSet.has(pvMove)).toBe(true);
      }
    }
  });
});

describe('RealKataGoEngine subprocess JSON Lines protocol', () => {
  it('handles out-of-order concurrent replies, isDuringSearch updates, and error responses', async () => {
    // Tiny inline Node script simulating katago analysis stdin/stdout behavior
    const fakeKatagoScript = `
      const readline = require('readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const req = JSON.parse(line);
        if (req.id === 'q_err') {
          console.log(JSON.stringify({ id: req.id, field: 'moves', error: 'Simulated error' }));
          return;
        }
        const delay = req.id === 'q_slow' ? 60 : 10;
        // Send an intermediate isDuringSearch frame first
        console.log(JSON.stringify({
          id: req.id,
          turnNumber: req.moves.length,
          isDuringSearch: true,
          rootInfo: { currentPlayer: 'B', winrate: 0.5, scoreLead: 0, visits: 5 },
          moveInfos: []
        }));
        setTimeout(() => {
          console.log(JSON.stringify({
            id: req.id,
            turnNumber: req.moves.length,
            isDuringSearch: false,
            rootInfo: { currentPlayer: 'B', winrate: 0.62, scoreLead: 1.8, visits: 100 },
            moveInfos: [{ move: 'E5', order: 0, visits: 80, winrate: 0.62, scoreLead: 1.8, prior: 0.4, pv: ['E5', 'D4'] }]
          }));
        }, delay);
      });
    `;

    const engine = new RealKataGoEngine({
      binaryPath: process.execPath,
      args: ['-e', fakeKatagoScript],
      requestTimeoutMs: 5000
    });

    try {
      const baseReq = {
        boardXSize: 9 as const,
        boardYSize: 9 as const,
        rules: 'chinese' as const,
        komi: 7.5,
        moves: [] as Array<['B' | 'W', string]>
      };

      const pSlow = engine.analyze({ ...baseReq, id: 'q_slow' });
      const pFast = engine.analyze({ ...baseReq, id: 'q_fast' });
      const pErrAssert = expect(
        engine.analyze({ ...baseReq, id: 'q_err' })
      ).rejects.toMatchObject({
        name: 'KataGoEngineError',
        field: 'moves'
      });

      const [resSlow, resFast] = await Promise.all([pSlow, pFast, pErrAssert]);
      expect(resSlow.source).toBe('katago_real');
      expect(resSlow.response.id).toBe('q_slow');
      expect(resFast.response.id).toBe('q_fast');
      expect(resFast.response.moveInfos[0].move).toBe('E5');
    } finally {
      await engine.close();
    }
  });

  it('builds CLI arguments for katago analysis with optional human model', () => {
    expect(
      buildKataGoAnalysisArgs({
        configPath: '/cfg/analysis.cfg',
        mainModelPath: '/models/main.bin.gz',
        humanModelPath: ''
      })
    ).toEqual([
      'analysis',
      '-config',
      '/cfg/analysis.cfg',
      '-model',
      '/models/main.bin.gz',
      '-quit-without-waiting'
    ]);

    expect(
      buildKataGoAnalysisArgs({
        configPath: '/cfg/analysis.cfg',
        mainModelPath: '/models/main.bin.gz',
        humanModelPath: '/models/human.bin.gz'
      })
    ).toEqual([
      'analysis',
      '-config',
      '/cfg/analysis.cfg',
      '-model',
      '/models/main.bin.gz',
      '-human-model',
      '/models/human.bin.gz',
      '-quit-without-waiting'
    ]);
  });
});
