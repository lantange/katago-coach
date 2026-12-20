import { z } from 'zod';
import { StoneColorSchema } from './go.js';

export const PatternCategorySchema = z.enum([
  'basic_shape',
  'tsumego',
  'tesuji',
  'joseki',
  'full_game'
]);
export type PatternCategory = z.infer<typeof PatternCategorySchema>;

export const PatternRegionTypeSchema = z.enum([
  'corner_only',
  'side_only',
  'center_only',
  'full_board'
]);
export type PatternRegionType = z.infer<typeof PatternRegionTypeSchema>;

export const PatternRegionSchema = z.enum([
  'top_left_corner',
  'top_right_corner',
  'bottom_left_corner',
  'bottom_right_corner',
  'top_side',
  'bottom_side',
  'left_side',
  'right_side',
  'center',
  'full_board'
]);
export type PatternRegion = z.infer<typeof PatternRegionSchema>;

export const PatternConfidenceSchema = z.enum(['high', 'medium']);
export type PatternConfidence = z.infer<typeof PatternConfidenceSchema>;

export const PatternSummarySchema = z.object({
  id: z.string().min(1),
  source_path: z.string(),
  category: PatternCategorySchema,
  name: z.string().min(1),
  purpose: z.string(),
  tags: z.array(z.string()),
  difficulty_hint: z.string(),
  board_size: z.number().int().positive(),
  initial_player: StoneColorSchema,
  region: PatternRegionSchema,
  region_type: PatternRegionTypeSchema,
  has_marks: z.boolean(),
  mark_labels: z.array(z.string()),
  confidence: PatternConfidenceSchema,
  teaching_points: z.string()
});
export type PatternSummary = z.infer<typeof PatternSummarySchema>;

export const PatternRecordSchema = PatternSummarySchema.extend({
  clean_sgf: z.string().min(1)
});
export type PatternRecord = z.infer<typeof PatternRecordSchema>;

export interface PatternSearchQuery {
  keyword?: string;
  category?: PatternCategory;
  difficulty?: string;
  regionType?: PatternRegionType;
  boardSize?: number;
  hasMarks?: boolean;
  confidence?: PatternConfidence;
  random?: boolean;
  limit?: number;
  offset?: number;
}

export interface PatternSearchResult {
  total: number;
  items: PatternSummary[];
}

export interface PatternLibrarySummary {
  loaded: boolean;
  total: number;
  byCategory: Record<string, number>;
  byConfidence: Record<string, number>;
  byDifficulty: Record<string, number>;
  byBoardSize: Record<string, number>;
  byRegionType: Record<string, number>;
}
