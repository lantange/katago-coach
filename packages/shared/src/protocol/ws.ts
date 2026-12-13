import { z } from 'zod';
import {
  BoardSizeSchema,
  CoordStringSchema,
  LocalRegionSchema,
  OpponentProfileSchema,
  SavedGameMetaSchema,
  StoneColorSchema
} from '../types/go.js';
import type { SessionStateSnapshot } from '../types/session.js';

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
    type: z.literal('USER_SELECT_REGION'),
    region: LocalRegionSchema
  }),
  z.object({
    type: z.literal('USER_ENTER_LOCAL_TRIAL'),
    region: LocalRegionSchema.optional()
  }),
  z.object({
    type: z.literal('USER_EXIT_LOCAL_TRIAL')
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
      type: 'AGENT_TOOL_STATUS';
      toolName: string;
      status: 'running' | 'done' | 'error';
      summary: string;
    }
  | {
      type: 'ERROR';
      code:
        | 'BOARD_LOCKED'
        | 'ILLEGAL_MOVE'
        | 'CANNOT_UNDO'
        | 'UNSAVED_CHANGES'
        | 'INVALID_MESSAGE'
        | 'NOT_FOUND'
        | 'INTERNAL_ERROR';
      message: string;
    };
