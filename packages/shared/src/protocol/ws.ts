import { z } from 'zod';
import {
  BoardSizeSchema,
  CoordStringSchema,
  LocalRegionSchema,
  OpponentProfileSchema,
  SavedGameMetaSchema,
  StoneColorSchema
} from '../types/go.js';
import {
  BoardSelectionSchema,
  StudyBrushSchema,
  StudySubModeSchema,
  type AgentTraceStep,
  type MovePredictionResult,
  type SessionStateSnapshot
} from '../types/session.js';

export const ClientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('USER_PLAY_MOVE'),
    coord: CoordStringSchema
  }),
  z.object({
    type: z.literal('USER_PASS')
  }),
  z.object({
    type: z.literal('USER_UNDO')
  }),
  z.object({
    type: z.literal('USER_REDO')
  }),
  z.object({
    type: z.literal('USER_SAVE_GAME')
  }),
  z.object({
    type: z.literal('USER_NEW_GAME'),
    boardSize: BoardSizeSchema,
    userColor: StoneColorSchema,
    opponentProfile: OpponentProfileSchema.optional(),
    forceDiscardUnsaved: z.boolean().optional()
  }),
  z.object({
    type: z.literal('USER_SET_OPPONENT_PROFILE'),
    opponentProfile: OpponentProfileSchema
  }),
  z.object({
    type: z.literal('USER_LIST_GAMES')
  }),
  z.object({
    type: z.literal('USER_LOAD_GAME'),
    gameId: z.string().min(1),
    forceDiscardUnsaved: z.boolean().optional()
  }),
  z.object({
    type: z.literal('USER_CHAT_MESSAGE'),
    text: z.string().min(1)
  }),
  z.object({
    type: z.literal('USER_SELECT_CHOICE'),
    choiceId: z.string().min(1)
  }),
  z.object({
    type: z.literal('USER_ENTER_LOCAL_TRIAL'),
    region: LocalRegionSchema.optional(),
    allowedPoints: z.array(CoordStringSchema).optional()
  }),
  z.object({
    type: z.literal('USER_EXIT_LOCAL_TRIAL')
  }),
  // M2.1: Scheme B study whiteboard & ownership heatmap
  z.object({
    type: z.literal('USER_ENTER_STUDY'),
    copyFromMatch: z.boolean().optional(),
    boardSize: BoardSizeSchema.optional()
  }),
  z.object({
    type: z.literal('USER_RETURN_TO_MATCH')
  }),
  z.object({
    type: z.literal('USER_STUDY_SET_SUBMODE'),
    subMode: StudySubModeSchema
  }),
  z.object({
    type: z.literal('USER_STUDY_REMOVE_ZERO_LIBERTY'),
    switchToExplore: z.boolean().optional()
  }),
  z.object({
    type: z.literal('USER_STUDY_SET_BRUSH'),
    brush: StudyBrushSchema
  }),
  z.object({
    type: z.literal('USER_STUDY_EDIT_STONE'),
    coord: CoordStringSchema,
    action: z.enum(['B', 'W', 'erase', 'toggle']).optional()
  }),
  z.object({
    type: z.literal('USER_STUDY_SET_NEXT_PLAYER'),
    player: StoneColorSchema
  }),
  z.object({
    type: z.literal('USER_STUDY_CLEAR'),
    boardSize: BoardSizeSchema.optional()
  }),
  z.object({
    type: z.literal('USER_STUDY_RESET_TO_BASE')
  }),
  z.object({
    type: z.literal('USER_STUDY_ANALYZE')
  }),
  z.object({
    type: z.literal('USER_STUDY_LOAD_PATTERN'),
    patternId: z.string().min(1)
  }),
  z.object({
    type: z.literal('USER_START_MATCH_FROM_STUDY'),
    userColor: StoneColorSchema,
    opponentProfile: OpponentProfileSchema.optional(),
    komi: z.number().optional(),
    forceDiscardUnsaved: z.boolean().optional()
  }),
  z.object({
    type: z.literal('USER_TOGGLE_HEATMAP'),
    enabled: z.boolean()
  }),
  z.object({
    type: z.literal('USER_PREDICT_MOVE'),
    requestId: z.string().min(1),
    coord: CoordStringSchema,
    maxVisits: z.number().int().min(10).max(1000).optional()
  }),
  // M2.2: Standard SGF import, export, and study replay navigation
  z.object({
    type: z.literal('USER_IMPORT_SGF'),
    sgfContent: z.string().min(1)
  }),
  z.object({
    type: z.literal('USER_EXPORT_SGF')
  }),
  z.object({
    type: z.literal('USER_SGF_STEP'),
    step: z.number().int().min(0).optional(),
    delta: z.number().int().optional()
  }),
  z.object({
    type: z.literal('USER_SGF_SELECT_BRANCH'),
    branchIndex: z.number().int().min(0)
  }),
  // v0.3 Stage 2: Editor Selection, Board Overlay & Universal HITL
  z.object({
    type: z.literal('USER_UPDATE_SELECTION'),
    selection: BoardSelectionSchema.nullable()
  }),
  z.object({
    type: z.literal('USER_CLEAR_OVERLAY')
  }),
  z.object({
    type: z.literal('USER_RESPOND_HUMAN_QUESTION'),
    questionId: z.string().min(1),
    selectedOptionIds: z.array(z.string()).optional(),
    freeText: z.string().optional(),
    includeBoardSelection: z.boolean().optional(),
    cancel: z.boolean().optional()
  })
]);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

export type ServerMessage =
  | {
      type: 'STATE_SYNC';
      state: SessionStateSnapshot;
    }
  | {
      type: 'GAMES_LIST';
      games: z.infer<typeof SavedGameMetaSchema>[];
    }
  | {
      type: 'SAVE_SUCCESS';
      gameId: string;
      updatedAt: string;
    }
  | {
      type: 'SGF_EXPORT';
      filename: string;
      sgfContent: string;
    }
  | {
      type: 'AGENT_TOOL_STATUS';
      toolName: string;
      status: 'running' | 'done' | 'error';
      summary: string;
    }
  | {
      type: 'AGENT_TRACE_UPDATE';
      steps: AgentTraceStep[];
    }
  | {
      type: 'MOVE_PREDICTION';
      prediction: MovePredictionResult;
    }
  | {
      type: 'MOVE_PREDICTION_ERROR';
      requestId: string;
      coord: string;
      message: string;
    }
  | {
      type: 'ERROR';
      code:
        | 'BOARD_LOCKED'
        | 'ILLEGAL_MOVE'
        | 'CANNOT_UNDO'
        | 'CANNOT_REDO'
        | 'UNSAVED_CHANGES'
        | 'INVALID_MESSAGE'
        | 'NOT_FOUND'
        | 'INTERNAL_ERROR';
      message: string;
    };
