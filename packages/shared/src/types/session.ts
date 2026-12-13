import { z } from 'zod';
import type { PositionEvalSummary } from './katago.js';
import {
  BoardAnnotationSchema,
  BoardSizeSchema,
  LocalRegionSchema,
  MoveCoordSchema,
  MoveRecordSchema,
  SavedGameMetaSchema,
  StoneColorSchema,
  type CapturesCount,
  type CellState,
  type GameResult,
  type MoveRecord,
  type OpponentProfile
} from './go.js';

/**
 * Single-control-ownership backend state machine.
 * Only USER_PLAYING (when it's user's turn and not viewing a variation) allows user board input.
 */
export const SessionControlStateSchema = z.enum([
  'USER_PLAYING',
  'AI_THINKING',
  'AGENT_CONVERSATION',
  'REGION_SELECTING',
  'GAME_OVER'
]);
export type SessionControlState = z.infer<typeof SessionControlStateSchema>;

export const BoardModeSchema = z.enum(['normal_play', 'sandbox_variation', 'local_trial']);
export type BoardMode = z.infer<typeof BoardModeSchema>;

export const UIPermissionsSchema = z.object({
  canPlayMove: z.boolean(),
  canUndo: z.boolean(),
  canPass: z.boolean(),
  canSelectRegion: z.boolean(),
  lockReason: z.string().optional()
});
export type UIPermissions = z.infer<typeof UIPermissionsSchema>;

export const AgentChoiceSchema = z.object({
  id: z.string(),
  label: z.string(),
  action: z.enum([
    'continue_chat',
    'release_control',
    'let_ai_respond',
    'undo_assisted_move',
    'start_local_trial',
    'select_region',
    'save_and_new_game',
    'discard_and_new_game',
    'cancel'
  ]),
  payload: z.record(z.unknown()).optional()
});
export type AgentChoice = z.infer<typeof AgentChoiceSchema>;

export const VariationCardSchema = z.object({
  variationId: z.string(),
  title: z.string(),
  baseTurn: z.number().int().min(0),
  baseBoard: z.array(z.array(z.union([StoneColorSchema, z.null()]))).optional(),
  moves: z.array(
    z.object({
      player: StoneColorSchema,
      coord: MoveCoordSchema
    })
  ),
  description: z.string().optional()
});
export type VariationCard = z.infer<typeof VariationCardSchema>;

export const ChatMessageSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string(),
  timestamp: z.string(),
  variations: z.array(VariationCardSchema).optional(),
  choices: z.array(AgentChoiceSchema).optional()
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const SavedGameFileSchema = z.object({
  version: z.literal(1),
  meta: SavedGameMetaSchema,
  moves: z.array(MoveRecordSchema),
  chatMessages: z.array(ChatMessageSchema)
});
export type SavedGameFile = z.infer<typeof SavedGameFileSchema>;

export interface SessionStateSnapshot {
  gameId: string;
  boardSize: 9 | 13 | 19;
  userColor: 'B' | 'W';
  opponentProfile: OpponentProfile;
  hasHumanModel: boolean;
  komi: number;
  rules: 'chinese';
  controlState: SessionControlState;
  boardMode: BoardMode;
  turn: number;
  nextPlayer: 'B' | 'W';
  board: CellState[][];
  lastMove: MoveRecord | null;
  koPoint: string | null;
  captures: CapturesCount;
  hasUnsavedChanges: boolean;
  gameResult: GameResult | null;
  annotations: z.infer<typeof BoardAnnotationSchema>[];
  localRegion: z.infer<typeof LocalRegionSchema> | null;
  localTrialBaseTurn: number | null;
  evaluation: PositionEvalSummary | null;
  permissions: UIPermissions;
  chatMessages: ChatMessage[];
}
