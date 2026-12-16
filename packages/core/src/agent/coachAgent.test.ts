import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GameSessionManager } from '../game/sessionManager.js';
import { MockKataGoEngine } from '../katago/mockEngine.js';
import { GameStorage } from '../storage/gameStorage.js';
import { createCoachToolRegistry } from '../tools/coachTools.js';
import { CoreToolScheduler } from '../tools/registry.js';
import { CoachAgent } from './coachAgent.js';
import type { LlmClient, LlmGenerateRequest, LlmGenerateResponse } from './geminiClient.js';

class ScriptedLlmClient implements LlmClient {
  private readonly responses: LlmGenerateResponse[];
  private idx = 0;

  constructor(responses: LlmGenerateResponse[]) {
    this.responses = responses;
  }

  async generate(_req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    const res = this.responses[this.idx++];
    if (!res) {
      return { text: 'done', functionCalls: [], rawParts: [{ text: 'done' }] };
    }
    return res;
  }
}

describe('CoachAgent ReAct Tool-Use loop across 3 teaching scenarios', () => {
  let tempDir: string;
  let storage: GameStorage;
  let katagoEngine: MockKataGoEngine;
  let session: GameSessionManager;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'katago-coach-agent-'));
    storage = new GameStorage(tempDir);
    katagoEngine = new MockKataGoEngine();
    session = new GameSessionManager({
      storage,
      boardSize: 9,
      userColor: 'B',
      katagoEngine
    });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('Scenario 1: play_move_for_user -> stay locked -> follow-up "why?" -> demonstrate_variation', async () => {
    const llm = new ScriptedLlmClient([
      // Turn 1 Round 1: call play_move_for_user
      {
        text: '',
        functionCalls: [{ name: 'play_move_for_user', args: { coord: 'E5' } }],
        rawParts: [{ functionCall: { name: 'play_move_for_user', args: { coord: 'E5' } } }]
      },
      // Turn 1 Round 2: final reply
      {
        text: '我帮你下在了天元 E5，你可以问我为什么，或者让对手继续。',
        functionCalls: [],
        rawParts: [{ text: '我帮你下在了天元 E5，你可以问我为什么，或者让对手继续。' }]
      },
      // Turn 2 Round 1: user asks "为什么要下这里？" -> evaluate_position + demonstrate_variation
      {
        text: '',
        functionCalls: [
          { name: 'evaluate_position', args: {} },
          {
            name: 'demonstrate_variation',
            args: { title: 'E5 后续变化', moves: ['D4', 'F6'], description: '常见应对' }
          }
        ],
        rawParts: [
          { functionCall: { name: 'evaluate_position', args: {} } },
          {
            functionCall: {
              name: 'demonstrate_variation',
              args: { title: 'E5 后续变化', moves: ['D4', 'F6'], description: '常见应对' }
            }
          }
        ]
      },
      // Turn 2 Round 2: final explanation
      {
        text: 'E5 占据中央要点，辐射四方。点击下方变化图可以在左盘步进观看。',
        functionCalls: [],
        rawParts: [{ text: 'E5 占据中央要点，辐射四方。点击下方变化图可以在左盘步进观看。' }]
      }
    ]);

    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);
    const agent = new CoachAgent({ session, katagoEngine, registry, scheduler, llmClient: llm });

    // User asks teacher to play the move
    await agent.handleUserMessage('请你帮我下这一步');
    let snap = session.getSnapshot();
    expect(snap.controlState).toBe('AGENT_CONVERSATION');
    expect(snap.permissions.canPlayMove).toBe(false);
    expect(snap.turn).toBe(1);
    expect(snap.lastMove?.coord).toBe('E5');
    const lastMsg1 = snap.chatMessages[snap.chatMessages.length - 1];
    expect(lastMsg1.choices?.some((c) => c.action === 'let_ai_respond')).toBe(true);
    expect(lastMsg1.choices?.some((c) => c.action === 'undo_assisted_move')).toBe(true);

    // User follows up asking why -> variation card pushed, board remains locked
    await agent.handleUserMessage('为什么要下这里？');
    snap = session.getSnapshot();
    expect(snap.controlState).toBe('AGENT_CONVERSATION');
    const lastMsg2 = snap.chatMessages[snap.chatMessages.length - 1];
    expect(lastMsg2.variations).toHaveLength(1);
    expect(lastMsg2.variations?.[0].moves).toMatchObject([
      { player: 'W', coord: 'D4' },
      { player: 'B', coord: 'F6' }
    ]);
    expect(lastMsg2.variations?.[0].moves[0].caption).toBeTruthy();
  });

  it('Scenario 2: infer_local_region + manage_local_trial preview & choices', async () => {
    const llm = new ScriptedLlmClient([
      {
        text: '',
        functionCalls: [{ name: 'infer_local_region', args: { area: 'top_right' } }],
        rawParts: [{ functionCall: { name: 'infer_local_region', args: { area: 'top_right' } } }]
      },
      {
        text: '',
        functionCalls: [
          {
            name: 'manage_local_trial',
            args: { action: 'preview', region: { minRow: 0, maxRow: 4, minCol: 4, maxCol: 8 } }
          }
        ],
        rawParts: [
          {
            functionCall: {
              name: 'manage_local_trial',
              args: { action: 'preview', region: { minRow: 0, maxRow: 4, minCol: 4, maxCol: 8 } }
            }
          }
        ]
      },
      {
        text: '我帮你框出了右上角区域，确认开始局部厮杀吗？',
        functionCalls: [],
        rawParts: [{ text: '我帮你框出了右上角区域，确认开始局部厮杀吗？' }]
      }
    ]);

    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);
    const agent = new CoachAgent({ session, katagoEngine, registry, scheduler, llmClient: llm });

    await agent.handleUserMessage('请在右上角跟我局部厮杀');
    const snap = session.getSnapshot();
    expect(snap.localRegion).toEqual({ minRow: 0, maxRow: 4, minCol: 4, maxCol: 8 });
    const lastMsg = snap.chatMessages[snap.chatMessages.length - 1];
    expect(lastMsg.choices?.some((c) => c.action === 'start_local_trial')).toBe(true);
    expect(lastMsg.choices?.some((c) => c.action === 'select_region')).toBe(true);
  });

  it('Scenario 3: new_game via chat respects hasUnsavedChanges and asks confirmation', async () => {
    await session.userPlayMove('E5'); // makes game dirty (turn 2)

    const llm = new ScriptedLlmClient([
      {
        text: '',
        functionCalls: [
          { name: 'game_session_action', args: { action: 'new_game', boardSize: 9, userColor: 'W' } }
        ],
        rawParts: [
          {
            functionCall: {
              name: 'game_session_action',
              args: { action: 'new_game', boardSize: 9, userColor: 'W' }
            }
          }
        ]
      },
      {
        text: '当前这盘棋还没保存，请问要先保存再开新局吗？',
        functionCalls: [],
        rawParts: [{ text: '当前这盘棋还没保存，请问要先保存再开新局吗？' }]
      }
    ]);

    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);
    const agent = new CoachAgent({ session, katagoEngine, registry, scheduler, llmClient: llm });

    await agent.handleUserMessage('新开一盘 9 路棋，你先手');
    const snap = session.getSnapshot();
    // Unsaved game MUST NOT be wiped!
    expect(snap.turn).toBe(2);
    const lastMsg = snap.chatMessages[snap.chatMessages.length - 1];
    expect(lastMsg.choices?.some((c) => c.action === 'save_and_new_game')).toBe(true);
    expect(lastMsg.choices?.some((c) => c.action === 'discard_and_new_game')).toBe(true);
  });

  it('rejects hallucinated illegal coordinates inside demonstrate_variation', async () => {
    await session.userPlayMove('E5'); // E5 is now occupied

    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);
    const collector = { variations: [], choices: [] };

    const res = await scheduler.schedule(
      'demonstrate_variation',
      { title: '非法变化', moves: ['E5'] },
      { session, katagoEngine, collector }
    );
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe('ILLEGAL_MOVE');
    expect(collector.variations).toHaveLength(0);
  });

  it('exports Gemini-compatible tool schemas where all enum values are strings on STRING types', () => {
    const registry = createCoachToolRegistry();
    const visitSchema = (schema: Record<string, unknown>, path: string) => {
      if ('enum' in schema) {
        expect(schema.type, `${path}.type`).toBe('STRING');
        expect(Array.isArray(schema.enum), `${path}.enum`).toBe(true);
        for (const item of schema.enum as unknown[]) {
          expect(typeof item, `${path}.enum item`).toBe('string');
        }
      }
      if (schema.properties && typeof schema.properties === 'object') {
        for (const [key, prop] of Object.entries(schema.properties as Record<string, unknown>)) {
          if (prop && typeof prop === 'object') {
            visitSchema(prop as Record<string, unknown>, `${path}.properties.${key}`);
          }
        }
      }
      if (schema.items && typeof schema.items === 'object') {
        visitSchema(schema.items as Record<string, unknown>, `${path}.items`);
      }
    };

    for (const decl of registry.toGeminiFunctionDeclarations()) {
      if (decl.parameters) {
        visitSchema(decl.parameters as Record<string, unknown>, decl.name ?? 'unnamed');
      }
    }
  });
});
