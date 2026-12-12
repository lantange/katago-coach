import { z } from 'zod';

export const BoardSizeSchema = z.union([z.literal(9), z.literal(13), z.literal(19)]);
export type BoardSize = z.infer<typeof BoardSizeSchema>;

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
  komi: z.number(),
  rules: z.literal('chinese'),
  moveCount: z.number().int().min(0),
  status: z.enum(['playing', 'finished']),
  resultSummary: z.string().optional()
});
export type SavedGameMeta = z.infer<typeof SavedGameMetaSchema>;
