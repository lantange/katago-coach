import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateInitialBoard } from '../game/rules.js';
import { SkillManager } from './skillManager.js';

const REPO_SKILLS_DIR = path.resolve(process.cwd(), 'skills');

describe('SkillManager: always-on rules, progressive loading & whitelisted script execution', () => {
  it('loads always-on.md and all 5 built-in skills from repo skills/ directory', async () => {
    const manager = new SkillManager({ skillsDir: REPO_SKILLS_DIR });
    await manager.load();

    expect(manager.isLoaded()).toBe(true);
    expect(manager.getAlwaysOnPrompt()).toContain('零幻觉铁律');
    expect(manager.getAlwaysOnPrompt()).toContain('bensonUnconditionallyAlive');

    const names = manager.listSkills().map((s) => s.name);
    expect(names).toEqual([
      'life-and-death-proof',
      'local-endgame-rollout',
      'move-and-position-review',
      'pattern-teaching',
      'ui-guide'
    ]);

    const indexPrompt = manager.buildSkillIndexPrompt();
    expect(indexPrompt).toContain('life-and-death-proof');
    expect(indexPrompt).toContain('check_preconditions.mjs');
    expect(indexPrompt).toContain('local_exact_solve.mjs');
    expect(indexPrompt).toContain('tsumego_frame.mjs');
    expect(indexPrompt).toContain('workspace_controls.md');

    // Load SKILL.md and reference file
    const uiSkill = await manager.loadSkill('ui-guide');
    expect(uiSkill.ok).toBe(true);
    if (uiSkill.ok) {
      expect(uiSkill.data.availableReferences).toContain('workspace_controls.md');
    }

    const uiRef = await manager.loadSkill('ui-guide', 'workspace_controls.md');
    expect(uiRef.ok).toBe(true);
    if (uiRef.ok) {
      expect(uiRef.data.content).toContain('释放 Colab 实例');
    }

    // Path traversal on references must be rejected
    const badRef = await manager.loadSkill('ui-guide', '../always-on.md');
    expect(badRef.ok).toBe(false);
  });

  it('executes whitelisted check_preconditions.mjs with board JSON and blocks non-whitelisted scripts', async () => {
    const manager = new SkillManager({ skillsDir: REPO_SKILLS_DIR });
    await manager.load();

    // Sealed 9x9 corner (4 empty points) vs leaky corner
    const sealed = validateInitialBoard(9, [
      { player: 'B', coord: 'B9' },
      { player: 'B', coord: 'B8' },
      { player: 'W', coord: 'D9' },
      { player: 'W', coord: 'D8' },
      { player: 'W', coord: 'D7' },
      { player: 'W', coord: 'C7' },
      { player: 'W', coord: 'B7' },
      { player: 'W', coord: 'A7' }
    ]);
    expect(sealed.ok).toBe(true);
    if (!sealed.ok) return;

    const readyRes = await manager.runSkillScript({
      skillName: 'life-and-death-proof',
      scriptName: 'check_preconditions.mjs',
      input: { maxEmptyPoints: 12 },
      boardContext: {
        boardSize: 9,
        board: sealed.board,
        nextPlayer: 'B',
        koPoint: null,
        boardHash: sealed.boardHash,
        boardSelection: {
          targetGroupCoords: ['B9', 'B8'],
          targetGroupIds: ['B_B9'],
          allowedPoints: ['A9', 'B9', 'C9', 'A8', 'B8', 'C8'],
          assumedSafeGroupIds: ['W_D9'],
          assumedSafeCoords: ['D9', 'D8', 'D7', 'C7', 'B7', 'A7'],
          patchStones: []
        }
      }
    });
    expect(readyRes.ok).toBe(true);
    expect(readyRes.data?.status).toBe('READY');
    expect((readyRes.data?.summary as { emptyPointCount: number }).emptyPointCount).toBe(4);

    // Same board but tight maxEmptyPoints=2 -> PRECONDITION_NOT_MET
    const failRes = await manager.runSkillScript({
      skillName: 'life-and-death-proof',
      scriptName: 'check_preconditions.mjs',
      input: { maxEmptyPoints: 2 },
      boardContext: {
        boardSize: 9,
        board: sealed.board,
        nextPlayer: 'B',
        koPoint: null,
        boardHash: sealed.boardHash,
        boardSelection: {
          targetGroupCoords: [],
          targetGroupIds: [],
          allowedPoints: ['A9', 'B9', 'C9', 'A8', 'B8', 'C8'],
          assumedSafeGroupIds: [],
          assumedSafeCoords: [],
          patchStones: []
        }
      }
    });
    expect(failRes.ok).toBe(true);
    expect(failRes.data?.status).toBe('PRECONDITION_NOT_MET');

    // Non-whitelisted or traversal scripts MUST be rejected
    const forbidden = await manager.runSkillScript({
      skillName: 'life-and-death-proof',
      scriptName: '../../package.json',
      boardContext: {
        boardSize: 9,
        board: sealed.board,
        nextPlayer: 'B',
        koPoint: null,
        boardHash: sealed.boardHash,
        boardSelection: null
      }
    });
    expect(forbidden.ok).toBe(false);
    expect(forbidden.errorCode).toBe('FORBIDDEN_SCRIPT');
  });

  it('enforces timeout and returns honest TIMEOUT / INCONCLUSIVE signal', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'katago-skill-timeout-'));
    try {
      const skillDir = path.join(tmpDir, 'slow-skill');
      await mkdir(path.join(skillDir, 'scripts'), { recursive: true });
      await writeFile(
        path.join(skillDir, 'SKILL.md'),
        '---\nname: slow-skill\ndescription: timeout test\n---\n# Test\n'
      );
      await writeFile(
        path.join(skillDir, 'scripts', 'hang.mjs'),
        'setTimeout(() => { process.stdout.write(JSON.stringify({ ok: true })); }, 10000);\n'
      );

      const manager = new SkillManager({ skillsDir: tmpDir });
      await manager.load();
      const empty = validateInitialBoard(9, []);
      if (!empty.ok) return;

      const res = await manager.runSkillScript({
        skillName: 'slow-skill',
        scriptName: 'hang.mjs',
        timeoutMs: 500,
        boardContext: {
          boardSize: 9,
          board: empty.board,
          nextPlayer: 'B',
          koPoint: null,
          boardHash: empty.boardHash,
          boardSelection: null
        }
      });
      expect(res.ok).toBe(true);
      expect(res.timedOut).toBe(true);
      expect(res.data?.status).toBe('TIMEOUT');
      expect(res.data?.level).toBe('INCONCLUSIVE');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
