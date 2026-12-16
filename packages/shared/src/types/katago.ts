import { z } from 'zod';
import { BoardSizeSchema, StoneColorSchema } from './go.js';

export const KataGoMoveTupleSchema = z.tuple([StoneColorSchema, z.string()]);
export type KataGoMoveTuple = z.infer<typeof KataGoMoveTupleSchema>;

export const KataGoAllowMoveSpecSchema = z.object({
  player: StoneColorSchema,
  moves: z.array(z.string()),
  untilDepth: z.number().int().min(1)
});
export type KataGoAllowMoveSpec = z.infer<typeof KataGoAllowMoveSpecSchema>;

export const KataGoAnalysisRequestSchema = z.object({
  id: z.string().min(1),
  boardXSize: BoardSizeSchema,
  boardYSize: BoardSizeSchema,
  rules: z.literal('chinese').default('chinese'),
  komi: z.number().default(7.5),
  initialStones: z.array(KataGoMoveTupleSchema).optional(),
  initialPlayer: StoneColorSchema.optional(),
  moves: z.array(KataGoMoveTupleSchema),
  maxVisits: z.number().int().min(1).optional(),
  includeOwnership: z.boolean().optional(),
  includeMovesOwnership: z.boolean().optional(),
  includePolicy: z.boolean().optional(),
  allowMoves: z.array(KataGoAllowMoveSpecSchema).optional(),
  analyzeTurns: z.array(z.number().int().min(0)).optional(),
  overrideSettings: z.record(z.unknown()).optional()
});
export type KataGoAnalysisRequest = z.infer<typeof KataGoAnalysisRequestSchema>;

export const KataGoMoveInfoSchema = z
  .object({
    move: z.string(),
    order: z.number().int().min(0),
    visits: z.number().int().min(0),
    winrate: z.number(),
    scoreLead: z.number(),
    prior: z.number(),
    humanPrior: z.number().optional(),
    pv: z.array(z.string()),
    ownership: z.array(z.number()).optional()
  })
  .passthrough();
export type KataGoMoveInfo = z.infer<typeof KataGoMoveInfoSchema>;

export const KataGoRootInfoSchema = z
  .object({
    currentPlayer: StoneColorSchema,
    winrate: z.number(),
    scoreLead: z.number(),
    visits: z.number().int().min(0),
    humanWinrate: z.number().optional(),
    humanScoreMean: z.number().optional()
  })
  .passthrough();
export type KataGoRootInfo = z.infer<typeof KataGoRootInfoSchema>;

export const KataGoAnalysisResponseSchema = z
  .object({
    id: z.string(),
    turnNumber: z.number().int().min(0),
    isDuringSearch: z.boolean().optional(),
    rootInfo: KataGoRootInfoSchema,
    moveInfos: z.array(KataGoMoveInfoSchema),
    ownership: z.array(z.number()).optional(),
    policy: z.array(z.number()).optional(),
    humanPolicy: z.array(z.number()).optional()
  })
  .passthrough();
export type KataGoAnalysisResponse = z.infer<typeof KataGoAnalysisResponseSchema>;

export const KataGoErrorResponseSchema = z
  .object({
    id: z.string().optional(),
    field: z.string().optional(),
    error: z.string()
  })
  .passthrough();
export type KataGoErrorResponse = z.infer<typeof KataGoErrorResponseSchema>;

/**
 * Always inspect for "error" first, matching KataGo's non-crashing JSON Lines protocol.
 */
export function isKataGoErrorResponse(
  payload: unknown
): payload is KataGoErrorResponse {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    'error' in payload &&
    typeof (payload as { error?: unknown }).error === 'string'
  );
}

export interface PositionEvalSummary {
  /** Always Black's perspective (reportAnalysisWinratesAs = BLACK) */
  blackWinrate: number;
  /** Always Black's perspective (+ favors Black, - favors White) */
  blackScoreLead: number;
  visits: number;
  topMoves: Array<{
    move: string;
    blackWinrate: number;
    blackScoreLead: number;
    prior: number;
    humanPrior?: number;
    pv: string[];
  }>;
  source: 'fixture_replay' | 'mock_fallback' | 'katago_real';
}
