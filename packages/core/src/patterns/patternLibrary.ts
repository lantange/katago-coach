import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  PatternLibrarySummary,
  PatternRecord,
  PatternSearchQuery,
  PatternSearchResult,
  PatternSummary
} from '@katago-coach/shared';

export interface RankRange {
  min: number;
  max: number;
}

interface IndexedPattern {
  record: PatternRecord;
  summary: PatternSummary;
  rankRange: RankRange | null;
  nameLower: string;
  tagsLower: string[];
  purposeLower: string;
  teachingPointsLower: string;
  sourcePathLower: string;
  difficultyLower: string;
}

export function toPatternSummary(record: PatternRecord): PatternSummary {
  const { clean_sgf: _ignored, ...summary } = record;
  return summary;
}

function parseSingleRank(token: string): number | null {
  const m = token.trim().toLowerCase().match(/^(\d{1,2})\s*(k|d|级|段)$/);
  if (!m) return null;
  const num = Number.parseInt(m[1], 10);
  if (!Number.isFinite(num) || num <= 0 || num > 30) return null;
  const unit = m[2];
  if (unit === 'k' || unit === '级') {
    return -num;
  }
  return num;
}

/**
 * Parse difficulty strings like "15k-10k", "4k-1d", "4d+", "10k", "职业名局", "初级"
 * into a continuous numeric scale: 30k = -30 .. 1k = -1, 1d = 1 .. 9d = 9, pro = 8..10.
 */
export function parseDifficultyRange(raw: string): RankRange | null {
  const s = raw.trim().toLowerCase();
  if (!s || s === '未知' || s === 'unknown') return null;

  // Named Chinese / English difficulty aliases
  if (s.includes('职业') || s.includes('名局') || s === 'pro') {
    return { min: 8, max: 10 };
  }
  if (s === '入门' || s === '启蒙' || s === '新手' || s === 'beginner') {
    return { min: -25, max: -15 };
  }
  if (s === '初级' || s === 'elementary') {
    return { min: -15, max: -10 };
  }
  if (s === '中级' || s === 'intermediate') {
    return { min: -9, max: -5 };
  }
  if (s === '高级' || s === '高段' || s === 'advanced') {
    return { min: 1, max: 9 };
  }
  if (s === '级位' || s === 'kyu') {
    return { min: -25, max: -1 };
  }
  if (s === '段位' || s === '业余段位' || s === 'dan') {
    return { min: 1, max: 7 };
  }

  // Range like "15k-10k", "4k~1d", "1d - 3d"
  const rangeMatch = s.match(
    /^(\d{1,2}\s*(?:k|d|级|段))\s*[-~～到至]\s*(\d{1,2}\s*(?:k|d|级|段))$/
  );
  if (rangeMatch) {
    const a = parseSingleRank(rangeMatch[1]);
    const b = parseSingleRank(rangeMatch[2]);
    if (a !== null && b !== null) {
      return { min: Math.min(a, b), max: Math.max(a, b) };
    }
  }

  // Plus range like "4d+" or "10k+"
  const plusMatch = s.match(/^(\d{1,2}\s*(?:k|d|级|段))\s*\+$/);
  if (plusMatch) {
    const base = parseSingleRank(plusMatch[1]);
    if (base !== null) {
      return { min: base, max: 9 };
    }
  }

  // Single rank like "10k", "3d", "5级", "2段"
  const single = parseSingleRank(s);
  if (single !== null) {
    return { min: single, max: single };
  }

  return null;
}

export function rankRangesOverlap(a: RankRange, b: RankRange): boolean {
  return a.min <= b.max && b.min <= a.max;
}

function tokenizeKeyword(keyword: string): string[] {
  return keyword
    .trim()
    .toLowerCase()
    .split(/[\s,，、/|]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function scoreKeywordMatch(item: IndexedPattern, tokens: string[]): number {
  let totalScore = 0;
  for (const token of tokens) {
    let tokenScore = 0;
    if (item.tagsLower.some((t) => t === token)) {
      tokenScore += 12;
    } else if (item.tagsLower.some((t) => t.includes(token))) {
      tokenScore += 7;
    }
    if (item.nameLower.includes(token)) {
      tokenScore += 8;
    }
    if (item.purposeLower.includes(token)) {
      tokenScore += 4;
    }
    if (item.teachingPointsLower.includes(token)) {
      tokenScore += 3;
    }
    if (item.sourcePathLower.includes(token)) {
      tokenScore += 2;
    }
    if (tokenScore === 0) {
      return 0;
    }
    totalScore += tokenScore;
  }
  return totalScore;
}

export interface PatternLibraryOptions {
  /** Directory containing patterns_index.json, OR direct path to patterns_index.json */
  patternsDir?: string;
  indexPath?: string;
}

export class PatternLibrary {
  private readonly indexPath: string | null;
  private items: IndexedPattern[] = [];
  private byId = new Map<string, IndexedPattern>();
  private loaded = false;
  private summary: PatternLibrarySummary = {
    loaded: false,
    total: 0,
    byCategory: {},
    byConfidence: {},
    byDifficulty: {},
    byBoardSize: {},
    byRegionType: {}
  };

  constructor(options: PatternLibraryOptions = {}) {
    if (options.indexPath) {
      this.indexPath = options.indexPath;
    } else if (options.patternsDir) {
      this.indexPath = path.join(options.patternsDir, 'patterns_index.json');
    } else {
      this.indexPath = null;
    }
  }

  static fromRecords(records: PatternRecord[]): PatternLibrary {
    const lib = new PatternLibrary();
    lib.replaceRecords(records);
    return lib;
  }

  getIndexPath(): string | null {
    return this.indexPath;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  size(): number {
    return this.items.length;
  }

  getSummary(): PatternLibrarySummary {
    return {
      loaded: this.summary.loaded,
      total: this.summary.total,
      byCategory: { ...this.summary.byCategory },
      byConfidence: { ...this.summary.byConfidence },
      byDifficulty: { ...this.summary.byDifficulty },
      byBoardSize: { ...this.summary.byBoardSize },
      byRegionType: { ...this.summary.byRegionType }
    };
  }

  getById(id: string): PatternRecord | undefined {
    return this.byId.get(id)?.record;
  }

  getSummaryById(id: string): PatternSummary | undefined {
    return this.byId.get(id)?.summary;
  }

  async load(): Promise<PatternLibrarySummary> {
    if (!this.indexPath) {
      return this.getSummary();
    }
    try {
      const raw = await readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) {
        throw new Error(`Invalid patterns_index.json: expected array at ${this.indexPath}`);
      }
      const validRecords: PatternRecord[] = [];
      for (const entry of parsed) {
        if (
          entry &&
          typeof entry === 'object' &&
          typeof (entry as PatternRecord).id === 'string' &&
          typeof (entry as PatternRecord).clean_sgf === 'string' &&
          typeof (entry as PatternRecord).name === 'string'
        ) {
          validRecords.push(entry as PatternRecord);
        }
      }
      this.replaceRecords(validRecords);
      return this.getSummary();
    } catch (err: unknown) {
      if (
        typeof err === 'object' &&
        err !== null &&
        'code' in err &&
        (err as { code?: string }).code === 'ENOENT'
      ) {
        this.replaceRecords([], false);
        return this.getSummary();
      }
      throw err;
    }
  }

  async reload(): Promise<PatternLibrarySummary> {
    return this.load();
  }

  private replaceRecords(records: PatternRecord[], markLoaded = true): void {
    const nextItems: IndexedPattern[] = [];
    const nextById = new Map<string, IndexedPattern>();
    const byCategory: Record<string, number> = {};
    const byConfidence: Record<string, number> = {};
    const byDifficulty: Record<string, number> = {};
    const byBoardSize: Record<string, number> = {};
    const byRegionType: Record<string, number> = {};

    for (const record of records) {
      const summary = toPatternSummary(record);
      const indexed: IndexedPattern = {
        record,
        summary,
        rankRange: parseDifficultyRange(record.difficulty_hint),
        nameLower: record.name.toLowerCase(),
        tagsLower: record.tags.map((t) => t.toLowerCase()),
        purposeLower: record.purpose.toLowerCase(),
        teachingPointsLower: record.teaching_points.toLowerCase(),
        sourcePathLower: record.source_path.toLowerCase(),
        difficultyLower: record.difficulty_hint.toLowerCase()
      };
      nextItems.push(indexed);
      nextById.set(record.id, indexed);

      byCategory[record.category] = (byCategory[record.category] ?? 0) + 1;
      byConfidence[record.confidence] = (byConfidence[record.confidence] ?? 0) + 1;
      byDifficulty[record.difficulty_hint] = (byDifficulty[record.difficulty_hint] ?? 0) + 1;
      byBoardSize[String(record.board_size)] = (byBoardSize[String(record.board_size)] ?? 0) + 1;
      byRegionType[record.region_type] = (byRegionType[record.region_type] ?? 0) + 1;
    }

    this.items = nextItems;
    this.byId = nextById;
    this.loaded = markLoaded;
    this.summary = {
      loaded: markLoaded,
      total: nextItems.length,
      byCategory,
      byConfidence,
      byDifficulty,
      byBoardSize,
      byRegionType
    };
  }

  search(query: PatternSearchQuery = {}): PatternSearchResult {
    const limit = Math.max(1, Math.min(query.limit ?? 20, 100));
    const offset = Math.max(0, query.offset ?? 0);
    const tokens = query.keyword ? tokenizeKeyword(query.keyword) : [];
    const difficultyFilter = query.difficulty?.trim() ?? '';
    const queryRankRange = difficultyFilter ? parseDifficultyRange(difficultyFilter) : null;
    const difficultyFilterLower = difficultyFilter.toLowerCase();

    const matched: Array<{ item: IndexedPattern; score: number }> = [];

    for (const item of this.items) {
      const rec = item.record;
      if (query.category && rec.category !== query.category) continue;
      if (query.regionType && rec.region_type !== query.regionType) continue;
      if (query.boardSize !== undefined && rec.board_size !== query.boardSize) continue;
      if (query.hasMarks !== undefined && rec.has_marks !== query.hasMarks) continue;
      if (query.confidence && rec.confidence !== query.confidence) continue;

      if (difficultyFilter) {
        if (queryRankRange && item.rankRange) {
          if (!rankRangesOverlap(queryRankRange, item.rankRange)) continue;
        } else if (!item.difficultyLower.includes(difficultyFilterLower)) {
          continue;
        }
      }

      let score = 1;
      if (tokens.length > 0) {
        score = scoreKeywordMatch(item, tokens);
        if (score === 0) continue;
      }

      matched.push({ item, score });
    }

    if (query.random) {
      // Partial Fisher-Yates shuffle on matched items
      for (let i = matched.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = matched[i];
        matched[i] = matched[j];
        matched[j] = tmp;
      }
    } else {
      matched.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.item.record.confidence !== b.item.record.confidence) {
          return a.item.record.confidence === 'high' ? -1 : 1;
        }
        if (a.item.record.has_marks !== b.item.record.has_marks) {
          return a.item.record.has_marks ? -1 : 1;
        }
        return a.item.record.id.localeCompare(b.item.record.id);
      });
    }

    const page = matched.slice(offset, offset + limit).map((m) => m.item.summary);
    return {
      total: matched.length,
      items: page
    };
  }
}
