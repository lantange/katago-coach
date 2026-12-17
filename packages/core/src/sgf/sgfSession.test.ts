import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GameSessionManager } from '../game/sessionManager.js';
import { MockKataGoEngine } from '../katago/mockEngine.js';
import { GameStorage } from '../storage/gameStorage.js';
import { parseSgf } from './parser.js';

describe('M2.2: SGF import/export & study replay in GameSessionManager', () => {
  let tempDir: string;
  let session: GameSessionManager;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'katago-coach-sgf-'));
    const storage = new GameStorage(tempDir);
    const engine = new MockKataGoEngine();
    session = new GameSessionManager({ storage, katagoEngine: engine });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('imports multi-branch SGF into study mode, steps/switches branches, and returns to match losslessly', async () => {
    await session.userPlayMove('D4');
    expect(session.getSnapshot().turn).toBe(2);

    const sgf = `(;FF[4]GM[1]SZ[19]KM[7.5]GN[定式测试]PB[黑]PW[白]
      ;B[pd]C[第一手]
      (;W[qc]C[主线点三三];B[qd])
      (;W[qf]C[分支小飞挂];B[nd]))`;

    const { snapshot, meta } = session.importSgfToStudy(sgf);
    expect(snapshot.workspaceMode).toBe('study');
    expect(snapshot.suspendedMatch?.turn).toBe(2);
    expect(meta.title).toBe('定式测试');
    expect(meta.currentStep).toBe(0);
    expect(meta.totalSteps).toBe(3);

    // Step forward to move 1 (where branch split occurs)
    const step1 = session.sgfStep({ delta: 1 });
    expect(step1.turn).toBe(1);
    expect(step1.lastMove?.coord).toBe('Q16');
    expect(step1.studyState?.sgfMeta?.currentComment).toBe('第一手');
    expect(step1.studyState?.sgfMeta?.branches).toHaveLength(2);

    // Select branch 1 (W R14)
    const branch1 = session.sgfSelectBranch(1);
    expect(branch1.turn).toBe(2);
    expect(branch1.lastMove?.coord).toBe('R14');
    expect(branch1.studyState?.sgfMeta?.currentComment).toBe('分支小飞挂');

    // Step to end of branch 1
    const stepEnd = session.sgfStep({ delta: 1 });
    expect(stepEnd.turn).toBe(3);
    expect(stepEnd.lastMove?.coord).toBe('O16');

    // Export SGF preserves branches
    const exported = session.exportCurrentSgf();
    expect(exported.filename).toContain('.sgf');
    const reparsed = parseSgf(exported.sgfContent);
    expect(reparsed.root.children[0].children).toHaveLength(2);

    // Return to match restores turn 2 cleanly
    const back = session.returnToMatch();
    expect(back.workspaceMode).toBe('match');
    expect(back.turn).toBe(2);
  });

  it('exports current match game to valid FF[4] SGF and re-imports identically', async () => {
    await session.userPlayMove('D4');
    const snap = session.getSnapshot();
    const exported = session.exportCurrentSgf();
    const doc = parseSgf(exported.sgfContent);
    expect(doc.info.boardSize).toBe(snap.boardSize);
    expect(doc.root.children[0].move).toEqual({ player: 'B', coord: 'D4' });
  });
});
