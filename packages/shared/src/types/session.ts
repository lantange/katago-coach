import { z } from 'zod';
import type { PositionEvalSummary } from './katago.js';
import { PatternSummarySchema } from './patterns.js';
import {
  BoardAnnotationSchema,
  BoardSizeSchema,
  CoordStringSchema,
  InitialStoneSchema,
  LocalRegionSchema,
  MoveCoordSchema,
  MoveRecordSchema,
  SavedGameMetaSchema,
  StoneColorSchema,
  type CapturesCount,
  type CellState,
  type GameResult,
  type InitialStone,
  type MoveRecord,
  type OpponentProfile
} from './go.js';

export const WorkspaceModeSchema = z.enum(['match', 'study']);
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;

/**
 * Single-control-ownership backend state machine.
 * In match mode: only USER_PLAYING allows user board input.
 * In study mode: FREE_STUDY allows free stone setup and exploration without triggering AI.
 */
export const SessionControlStateSchema = z.enum([
  'USER_PLAYING',
  'AI_THINKING',
  'AGENT_RUNNING',
  'AWAITING_HUMAN_INPUT',
  'GAME_OVER',
  'FREE_STUDY'
]);
export type SessionControlState = z.infer<typeof SessionControlStateSchema>;

export const BoardModeSchema = z.enum([
  'normal_play',
  'sandbox_variation',
  'local_trial',
  'study_whiteboard'
]);
export type BoardMode = z.infer<typeof BoardModeSchema>;

export const StudySubModeSchema = z.enum(['setup', 'explore']);
export type StudySubMode = z.infer<typeof StudySubModeSchema>;

export const StudyBrushSchema = z.enum(['B', 'W', 'erase']);
export type StudyBrush = z.infer<typeof StudyBrushSchema>;

export const SgfBranchOptionSchema = z.object({
  index: z.number().int().min(0),
  label: z.string(),
  moveCoord: z.string().optional(),
  player: StoneColorSchema.optional(),
  comment: z.string().optional()
});
export type SgfBranchOption = z.infer<typeof SgfBranchOptionSchema>;

export const SgfReplayMetaSchema = z.object({
  title: z.string().optional(),
  playerBlack: z.string().optional(),
  playerWhite: z.string().optional(),
  blackRank: z.string().optional(),
  whiteRank: z.string().optional(),
  result: z.string().optional(),
  date: z.string().optional(),
  hasBranches: z.boolean(),
  currentStep: z.number().int().min(0),
  totalSteps: z.number().int().min(0),
  currentComment: z.string().optional(),
  branches: z.array(SgfBranchOptionSchema)
});
export type SgfReplayMeta = z.infer<typeof SgfReplayMetaSchema>;

export const StudyStateSchema = z.object({
  subMode: StudySubModeSchema,
  brush: StudyBrushSchema,
  activePattern: PatternSummarySchema.optional(),
  sgfMeta: SgfReplayMetaSchema.optional(),
  zeroLibertyCoords: z.array(CoordStringSchema).optional()
});
export type StudyState = z.infer<typeof StudyStateSchema>;

export const SuspendedMatchBannerSchema = z.object({
  gameId: z.string(),
  boardSize: BoardSizeSchema,
  turn: z.number().int().min(0),
  hasUnsavedChanges: z.boolean()
});
export type SuspendedMatchBanner = z.infer<typeof SuspendedMatchBannerSchema>;

export const DeadStoneInfoSchema = z.object({
  coord: CoordStringSchema,
  player: StoneColorSchema,
  ownership: z.number()
});
export type DeadStoneInfo = z.infer<typeof DeadStoneInfoSchema>;

export const HeatmapDataSchema = z.object({
  enabled: z.boolean(),
  loading: z.boolean().optional(),
  ownership: z.array(z.number()),
  deadStones: z.array(DeadStoneInfoSchema)
});
export type HeatmapData = z.infer<typeof HeatmapDataSchema>;

export const PredictedMoveSchema = z.object({
  player: StoneColorSchema,
  coord: MoveCoordSchema
});
export type PredictedMove = z.infer<typeof PredictedMoveSchema>;

export const MovePredictionResultSchema = z.object({
  requestId: z.string(),
  coord: CoordStringSchema,
  boardHash: z.string(),
  nextPlayer: StoneColorSchema,
  visits: z.number().int().positive(),
  moves: z.array(PredictedMoveSchema),
  blackWinrate: z.number().min(0).max(1),
  blackScoreLead: z.number(),
  cached: z.boolean().optional()
});
export type MovePredictionResult = z.infer<typeof MovePredictionResultSchema>;

export const BoardSelectionSchema = z.object({
  targetGroupCoords: z.array(CoordStringSchema).default([]),
  targetGroupIds: z.array(z.string()).default([]),
  allowedPoints: z.array(CoordStringSchema).default([]),
  assumedSafeGroupIds: z.array(z.string()).default([]),
  assumedSafeCoords: z.array(CoordStringSchema).default([]),
  patchStones: z.array(InitialStoneSchema).default([])
});
export type BoardSelection = z.infer<typeof BoardSelectionSchema>;

export const BoardOverlaySchema = z.object({
  annotations: z.array(BoardAnnotationSchema).default([]),
  highlightedPoints: z.array(CoordStringSchema).default([]),
  highlightedGroupCoords: z.array(CoordStringSchema).default([]),
  ghostStones: z.array(InitialStoneSchema).default([]),
  caption: z.string().max(160).optional()
});
export type BoardOverlay = z.infer<typeof BoardOverlaySchema>;

export const HumanQuestionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional()
});
export type HumanQuestionOption = z.infer<typeof HumanQuestionOptionSchema>;

export const PendingHumanQuestionSchema = z.object({
  questionId: z.string().min(1),
  question: z.string().min(1),
  options: z.array(HumanQuestionOptionSchema).default([]),
  multiSelect: z.boolean().default(false),
  expectBoardInput: z.enum(['none', 'selection']).default('none'),
  boardHash: z.string(),
  createdAt: z.string()
});
export type PendingHumanQuestion = z.infer<typeof PendingHumanQuestionSchema>;

export const UIPermissionsSchema = z.object({
  canPlayMove: z.boolean(),
  canUndo: z.boolean(),
  canRedo: z.boolean().optional(),
  canPass: z.boolean(),
  canEditBoard: z.boolean().optional(),
  lockReason: z.string().optional()
});
export type UIPermissions = z.infer<typeof UIPermissionsSchema>;

export const AgentChoiceSchema = z.object({
  id: z.string(),
  label: z.string(),
  action: z.enum([
    'continue_chat',
    'release_control',
    'save_and_new_game',
    'discard_and_new_game',
    'return_to_match',
    'save_and_start_from_study',
    'discard_and_start_from_study',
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
      coord: MoveCoordSchema,
      caption: z.string().optional()
    })
  ),
  description: z.string().optional()
});
export type VariationCard = z.infer<typeof VariationCardSchema>;

export const AgentTraceStepSchema = z.object({
  id: z.string(),
  kind: z.enum(['thinking', 'tool_call', 'hitl_pause', 'info']),
  status: z.enum(['running', 'done', 'error']),
  title: z.string(),
  detail: z.string().optional(),
  resultSummary: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  timestamp: z.string()
});
export type AgentTraceStep = z.infer<typeof AgentTraceStepSchema>;

export const ChatMessageSourceSchema = z.enum(['agent', 'slash_command', 'system']);
export type ChatMessageSource = z.infer<typeof ChatMessageSourceSchema>;

export const ChatMessageSchema = z.object({
  id: z.string(),
  role: z.enum(['user', 'assistant', 'system']),
  source: ChatMessageSourceSchema.optional(),
  content: z.string(),
  timestamp: z.string(),
  variations: z.array(VariationCardSchema).optional(),
  choices: z.array(AgentChoiceSchema).optional(),
  trace: z.array(AgentTraceStepSchema).optional()
});
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const SavedGameFileSchema = z.object({
  version: z.literal(1),
  meta: SavedGameMetaSchema,
  initialStones: z.array(InitialStoneSchema).optional(),
  initialPlayer: StoneColorSchema.optional(),
  moves: z.array(MoveRecordSchema),
  chatMessages: z.array(ChatMessageSchema)
});
export type SavedGameFile = z.infer<typeof SavedGameFileSchema>;

export interface SessionStateSnapshot {
  workspaceMode: WorkspaceMode;
  suspendedMatch: SuspendedMatchBanner | null;
  gameId: string;
  boardSize: 9 | 13 | 19;
  userColor: 'B' | 'W';
  opponentProfile: OpponentProfile;
  hasHumanModel: boolean;
  komi: number;
  rules: 'chinese';
  controlState: SessionControlState;
  boardMode: BoardMode;
  initialStones: InitialStone[];
  initialPlayer: 'B' | 'W';
  turn: number;
  nextPlayer: 'B' | 'W';
  board: CellState[][];
  lastMove: MoveRecord | null;
  koPoint: string | null;
  captures: CapturesCount;
  hasUnsavedChanges: boolean;
  gameResult: GameResult | null;
  annotations: z.infer<typeof BoardAnnotationSchema>[];
  boardSelection: BoardSelection | null;
  boardOverlay: BoardOverlay | null;
  pendingHumanQuestion: PendingHumanQuestion | null;
  localRegion: z.infer<typeof LocalRegionSchema> | null;
  localTrialAllowedPoints: string[] | null;
  localTrialBaseTurn: number | null;
  evaluation: PositionEvalSummary | null;
  heatmap: HeatmapData | null;
  studyState: StudyState | null;
  permissions: UIPermissions;
  chatMessages: ChatMessage[];
}
