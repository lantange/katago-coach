import { z } from 'zod';

export const BoardSizeSchema = z.union([z.literal(9), z.literal(13), z.literal(19)]);
export type BoardSize = z.infer<typeof BoardSizeSchema>;

export const OpponentProfileSchema = z.enum([
  'superhuman',
  'rank_20k',
  'rank_15k',
  'rank_10k',
  'rank_5k',
  'rank_1k',
  'rank_1d',
  'rank_3d',
  'rank_5d',
  'rank_7d',
  'rank_9d',
  'proyear_2020'
]);
export type OpponentProfile = z.infer<typeof OpponentProfileSchema>;

export interface OpponentProfileOption {
  value: OpponentProfile;
  label: string;
  shortLabel: string;
}

export const OPPONENT_PROFILE_OPTIONS: readonly OpponentProfileOption[] = [
  { value: 'superhuman', label: '超人类 (KataGo 主干)', shortLabel: '超人类' },
  { value: 'rank_20k', label: '人类 20k (入门)', shortLabel: '20k' },
  { value: 'rank_15k', label: '人类 15k (初学)', shortLabel: '15k' },
  { value: 'rank_10k', label: '人类 10k (业余初级)', shortLabel: '10k' },
  { value: 'rank_5k', label: '人类 5k (业余中级)', shortLabel: '5k' },
  { value: 'rank_1k', label: '人类 1k (准段)', shortLabel: '1k' },
  { value: 'rank_1d', label: '人类 1d (业余 1 段)', shortLabel: '1d' },
  { value: 'rank_3d', label: '人类 3d (业余 3 段)', shortLabel: '3d' },
  { value: 'rank_5d', label: '人类 5d (业余 5 段)', shortLabel: '5d' },
  { value: 'rank_7d', label: '人类 7d (业余 7 段)', shortLabel: '7d' },
  { value: 'rank_9d', label: '人类 9d (业余 9 段)', shortLabel: '9d' },
  { value: 'proyear_2020', label: '人类职业 (2020)', shortLabel: '职业' }
] as const;

export function getOpponentProfileLabel(profile: OpponentProfile): string {
  return OPPONENT_PROFILE_OPTIONS.find((o) => o.value === profile)?.label ?? profile;
}

export const StoneColorSchema = z.enum(['B', 'W']);
export type StoneColor = z.infer<typeof StoneColorSchema>;

export const CellStateSchema = z.union([StoneColorSchema, z.null()]);
export type CellState = z.infer<typeof CellStateSchema>;

/**
 * GTP coordinate string (e.g. "D4", "Q16", skipping 'I') or "pass".
 */
export const CoordStringSchema = z.string().regex(/^[A-HJ-T](?:1[0-9]|[1-9])$/);
export const MoveCoordSchema = z.union([CoordStringSchema, z.literal('pass')]);
export type MoveCoord = z.infer<typeof MoveCoordSchema>;

export interface GridPoint {
  row: number; // 0 = top (GTP N), boardSize - 1 = bottom (GTP 1)
  col: number; // 0 = left (GTP A), boardSize - 1 = right
}

export const LocalRegionSchema = z.object({
  minRow: z.number().int().min(0),
  maxRow: z.number().int().min(0),
  minCol: z.number().int().min(0),
  maxCol: z.number().int().min(0)
});
export type LocalRegion = z.infer<typeof LocalRegionSchema>;

export const BoardAnnotationSchema = z.object({
  coord: CoordStringSchema,
  kind: z.enum(['circle', 'triangle', 'square', 'label']),
  color: z.enum(['red', 'green', 'blue', 'amber']).default('green'),
  text: z.string().max(4).optional()
});
export type BoardAnnotation = z.infer<typeof BoardAnnotationSchema>;

export const MoveRecordSchema = z.object({
  turn: z.number().int().min(1),
  player: StoneColorSchema,
  coord: MoveCoordSchema,
  captured: z.array(CoordStringSchema).default([]),
  timestamp: z.string()
});
export type MoveRecord = z.infer<typeof MoveRecordSchema>;

export const InitialStoneSchema = z.object({
  player: StoneColorSchema,
  coord: CoordStringSchema
});
export type InitialStone = z.infer<typeof InitialStoneSchema>;

export const InitialBoardSetupSchema = z.object({
  boardSize: BoardSizeSchema,
  initialStones: z.array(InitialStoneSchema).default([]),
  initialPlayer: StoneColorSchema.default('B'),
  komi: z.number().default(7.5)
});
export type InitialBoardSetup = z.infer<typeof InitialBoardSetupSchema>;

export interface CapturesCount {
  B: number; // stones captured BY Black
  W: number; // stones captured BY White
}

export interface GameResult {
  winner: StoneColor | 'Draw';
  scoreLead?: number; // Black perspective, e.g. +3.5 means B+3.5
  reason: 'double_pass' | 'resign';
  summary: string;
}

export const SavedGameMetaSchema = z.object({
  gameId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  boardSize: BoardSizeSchema,
  userColor: StoneColorSchema,
  opponentProfile: OpponentProfileSchema.optional(),
  komi: z.number(),
  rules: z.literal('chinese'),
  moveCount: z.number().int().min(0),
  status: z.enum(['playing', 'finished']),
  resultSummary: z.string().optional()
});
export type SavedGameMeta = z.infer<typeof SavedGameMetaSchema>;
