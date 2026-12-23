import path from 'node:path';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import { describe, expect, it } from 'vitest';
import type { PatternRecord } from '@katago-coach/shared';
import { GameSessionManager } from '../game/sessionManager.js';
import { GameStorage } from '../storage/gameStorage.js';
import { MockKataGoEngine } from '../katago/mockEngine.js';
import { createCoachToolRegistry } from '../tools/coachTools.js';
import { CoreToolScheduler } from '../tools/registry.js';
import {
  parseDifficultyRange,
  PatternLibrary,
  rankRangesOverlap
} from './patternLibrary.js';

const SAMPLE_RECORDS: PatternRecord[] = [
  {
    id: 'sgf_tsumego_1',
    source_path: '02-life-and-death/cho-1.sgf#problem_1',
    category: 'tsumego',
    name: '赵治勋死活辞典初级 第1题（左上角黑先）',
    purpose: '训练角部基本眼位与局部计算感',
    tags: ['死活题', '角部', '黑先', '初级', '赵治勋死活辞典'],
    difficulty_hint: '15k-10k',
    board_size: 19,
    initial_player: 'B',
    region: 'top_left_corner',
    region_type: 'corner_only',
    has_marks: false,
    mark_labels: [],
    confidence: 'medium',
    teaching_points: '左上角黑先练习题面，适合先算清再结合引擎验证。',
    clean_sgf: '(;GM[1]FF[4]CA[UTF-8]SZ[19]PL[B]AB[be][dc][cc]AW[bb][ab][db]C[problem 1])'
  },
  {
    id: 'sgf_joseki_1',
    source_path: '05-joseki/kogo.sgf#B_pd',
    category: 'joseki',
    name: '星位小飞挂点三三定式变化',
    purpose: '掌握星位小飞挂后常见定式与外势实地权衡',
    tags: ['定式', '星位', '小飞挂', '点三三'],
    difficulty_hint: '4k-1d',
    board_size: 19,
    initial_player: 'B',
    region: 'top_right_corner',
    region_type: 'corner_only',
    has_marks: true,
    mark_labels: ['A', 'B'],
    confidence: 'high',
    teaching_points: '重点对比 A 位挡与 B 位退的选择。',
    clean_sgf: '(;GM[1]FF[4]CA[UTF-8]SZ[19];B[pd];W[qf];B[nc])'
  },
  {
    id: 'sgf_game_1',
    source_path: '10-whole-games/alphago.sgf',
    category: 'full_game',
    name: 'AlphaGo vs 李世石 第四局（神之一手）',
    purpose: '赏析中盘白78挖手筋的局部与全局配合',
    tags: ['名局复盘', 'AlphaGo', '李世石', '中盘战斗'],
    difficulty_hint: '职业名局',
    board_size: 19,
    initial_player: 'B',
    region: 'full_board',
    region_type: 'full_board',
    has_marks: false,
    mark_labels: [],
    confidence: 'high',
    teaching_points: '关注第78手白棋中腹挖的全局价值。',
    clean_sgf: '(;GM[1]FF[4]CA[UTF-8]SZ[19]PB[AlphaGo]PW[Lee Sedol];B[pd];W[dp])'
  }
];

describe('parseDifficultyRange', () => {
  it('parses kyu/dan ranges, plus ranges, single ranks, and Chinese aliases', () => {
    expect(parseDifficultyRange('15k-10k')).toEqual({ min: -15, max: -10 });
    expect(parseDifficultyRange('4k-1d')).toEqual({ min: -4, max: 1 });
    expect(parseDifficultyRange('4d+')).toEqual({ min: 4, max: 9 });
    expect(parseDifficultyRange('10k')).toEqual({ min: -10, max: -10 });
    expect(parseDifficultyRange('职业名局')).toEqual({ min: 8, max: 10 });
    expect(parseDifficultyRange('初级')).toEqual({ min: -15, max: -10 });
    expect(parseDifficultyRange('未知')).toBeNull();
  });

  it('checks rank range overlap correctly', () => {
    expect(rankRangesOverlap({ min: -10, max: -10 }, { min: -15, max: -10 })).toBe(true);
    expect(rankRangesOverlap({ min: -5, max: -5 }, { min: -15, max: -10 })).toBe(false);
    expect(rankRangesOverlap({ min: 1, max: 1 }, { min: -4, max: 1 })).toBe(true);
  });
});

describe('PatternLibrary', () => {
  it('filters by category, difficulty range, regionType, and multi-token keywords', () => {
    const lib = PatternLibrary.fromRecords(SAMPLE_RECORDS);
    expect(lib.size()).toBe(3);

    const byCat = lib.search({ category: 'joseki' });
    expect(byCat.total).toBe(1);
    expect(byCat.items[0].id).toBe('sgf_joseki_1');
    // Summary must NOT leak clean_sgf
    expect('clean_sgf' in byCat.items[0]).toBe(false);

    // Difficulty range matching: "12k" overlaps "15k-10k"
    const byRank = lib.search({ difficulty: '12k' });
    expect(byRank.total).toBe(1);
    expect(byRank.items[0].id).toBe('sgf_tsumego_1');

    // Difficulty range matching: "1d" overlaps "4k-1d"
    const byDan = lib.search({ difficulty: '1d' });
    expect(byDan.total).toBe(1);
    expect(byDan.items[0].id).toBe('sgf_joseki_1');

    // Multi-token AND keyword search
    const byKeyword = lib.search({ keyword: '星位 小飞挂' });
    expect(byKeyword.total).toBe(1);
    expect(byKeyword.items[0].id).toBe('sgf_joseki_1');

    // Non-matching combined token
    expect(lib.search({ keyword: '星位 李世石' }).total).toBe(0);
  });

  it('loads real copied data/patterns/patterns_index.json cleanly including merged basic concepts', async () => {
    const patternsDir = path.resolve(process.cwd(), 'data/patterns');
    const lib = new PatternLibrary({ patternsDir });
    const summary = await lib.load();
    expect(summary.loaded).toBe(true);
    expect(summary.total).toBe(4961);
    expect(summary.byCategory.tsumego).toBeGreaterThan(4000);
    expect(summary.byCategory.basic_shape).toBe(11);
    expect(summary.byBoardSize['9']).toBe(10);

    const sample = lib.search({ category: 'joseki', keyword: '星位', limit: 5 });
    expect(sample.items.length).toBeGreaterThan(0);
    const full = lib.getById(sample.items[0].id);
    expect(full?.clean_sgf.startsWith('(;')).toBe(true);

    const tiger = lib.search({ category: 'basic_shape', keyword: '虎口' });
    expect(tiger.total).toBeGreaterThanOrEqual(1);
    expect(tiger.items[0].board_size).toBe(9);
  });

  it('gracefully handles missing index file', async () => {
    const lib = new PatternLibrary({ indexPath: '/tmp/non-existent-patterns-index-12345.json' });
    const summary = await lib.load();
    expect(summary.loaded).toBe(false);
    expect(summary.total).toBe(0);
  });

  it('integrates with Coach tools search_go_patterns, read_go_pattern, and edit_whiteboard', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'katago-pattern-test-'));
    const storage = new GameStorage(tmpDir);
    const katagoEngine = new MockKataGoEngine();
    const session = new GameSessionManager({ storage, katagoEngine });
    const lib = PatternLibrary.fromRecords(SAMPLE_RECORDS);
    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);
    const collector = { variations: [], choices: [] };

    const searchRes = await scheduler.schedule(
      'search_go_patterns',
      { category: 'joseki', keyword: '星位', limit: 3 },
      { session, katagoEngine, patternLibrary: lib, collector }
    );
    expect(searchRes.ok).toBe(true);
    const items = (searchRes.data?.items ?? []) as Array<{ id: string; clean_sgf?: string }>;
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe('sgf_joseki_1');
    expect(items[0].clean_sgf).toBeUndefined();

    // Read content without mutating board
    const readRes = await scheduler.schedule(
      'read_go_pattern',
      { patternId: 'sgf_joseki_1' },
      { session, katagoEngine, patternLibrary: lib, collector }
    );
    expect(readRes.ok).toBe(true);
    expect(readRes.data?.totalMainlineSteps).toBe(3);
    expect(session.getSnapshot().workspaceMode).toBe('match');

    // Load confirmed pattern onto whiteboard via unified edit_whiteboard
    const loadRes = await scheduler.schedule(
      'edit_whiteboard',
      { operation: 'load_pattern', patternId: 'sgf_joseki_1' },
      { session, katagoEngine, patternLibrary: lib, collector }
    );
    expect(loadRes.ok).toBe(true);
    const snap = session.getSnapshot();
    expect(snap.workspaceMode).toBe('study');
    expect(snap.studyState?.activePattern?.id).toBe('sgf_joseki_1');
    expect(snap.studyState?.sgfMeta?.totalSteps).toBe(3);
  });
});
