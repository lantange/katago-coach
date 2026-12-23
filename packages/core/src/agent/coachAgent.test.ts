import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { PatternRecord } from '@katago-coach/shared';
import { GameSessionManager } from '../game/sessionManager.js';
import { MockKataGoEngine } from '../katago/mockEngine.js';
import type { KataGoEngine } from '../katago/types.js';
import { PatternLibrary } from '../patterns/patternLibrary.js';
import { SkillManager } from '../skills/skillManager.js';
import { GameStorage } from '../storage/gameStorage.js';
import { createCoachToolRegistry } from '../tools/coachTools.js';
import { CoreToolScheduler } from '../tools/registry.js';
import { CoachAgent } from './coachAgent.js';
import type { LlmClient, LlmGenerateRequest, LlmGenerateResponse } from './geminiClient.js';

class ScriptedLlmClient implements LlmClient {
  private readonly responses: LlmGenerateResponse[];
  private idx = 0;
  public calls = 0;

  constructor(responses: LlmGenerateResponse[]) {
    this.responses = responses;
  }

  async generate(_req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
    this.calls += 1;
    const res = this.responses[this.idx++];
    if (!res) {
      return { text: 'done', functionCalls: [], rawParts: [{ text: 'done' }] };
    }
    return res;
  }
}

const SAMPLE_PATTERN: PatternRecord = {
  id: 'sgf_atari_demo',
  source_path: '01-basic-concepts/atari.sgf',
  category: 'basic_shape',
  name: '基础概念：打吃与提子',
  purpose: '理解气数与打吃。',
  tags: ['打吃', '入门'],
  difficulty_hint: '25k-20k',
  board_size: 9,
  initial_player: 'B',
  region: 'center',
  region_type: 'center_only',
  has_marks: false,
  mark_labels: [],
  confidence: 'high',
  teaching_points: '白子只剩 2 气，黑棋紧气即可打吃。',
  clean_sgf: '(;GM[1]FF[4]SZ[9]KM[0]PL[B]AB[ed][de]AW[ee]C[基础打吃演示];B[fe]C[打吃白子];W[ef])'
};

describe('CoachAgent v0.3 Stage 1: slim orthogonal tools, auto-unlock, read/write decoupling & slash commands', () => {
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

  it('keeps match strictly read-only, locks only while AGENT_RUNNING, and auto-unlocks after reply', async () => {
    let observedControlStateDuringLlm: string | null = null;
    const llm: LlmClient = {
      generate: async () => {
        if (observedControlStateDuringLlm === null) {
          observedControlStateDuringLlm = session.getSnapshot().controlState;
          return {
            text: '',
            functionCalls: [
              { name: 'katago_analyze', args: {} },
              {
                name: 'board_overlay',
                args: {
                  annotations: [{ coord: 'E5', kind: 'circle', color: 'green' }],
                  caption: '推荐落点 E5'
                }
              },
              {
                name: 'demonstrate_variation',
                args: { title: '推荐着法变化', moves: ['E5', 'D4'], description: '常见开局' }
              }
            ],
            rawParts: [
              { functionCall: { name: 'katago_analyze', args: {} } },
              {
                functionCall: {
                  name: 'board_overlay',
                  args: {
                    annotations: [{ coord: 'E5', kind: 'circle', color: 'green' }],
                    caption: '推荐落点 E5'
                  }
                }
              },
              {
                functionCall: {
                  name: 'demonstrate_variation',
                  args: { title: '推荐着法变化', moves: ['E5', 'D4'], description: '常见开局' }
                }
              }
            ]
          };
        }
        return {
          text: '建议下在天元 E5（已在左盘标绿圈），你可以亲自落子或输入 `/next`。',
          functionCalls: [],
          rawParts: [{ text: '建议下在天元 E5（已在左盘标绿圈），你可以亲自落子或输入 `/next`。' }]
        };
      }
    };

    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);
    const agent = new CoachAgent({ session, katagoEngine, registry, scheduler, llmClient: llm });

    await agent.handleUserMessage('下一步建议下在哪里？');

    // Locked while Agent was running
    expect(observedControlStateDuringLlm).toBe('AGENT_RUNNING');

    // Automatically unlocked after reply; match board untouched (turn still 0)
    const snap = session.getSnapshot();
    expect(snap.controlState).toBe('USER_PLAYING');
    expect(snap.permissions.canPlayMove).toBe(true);
    expect(snap.turn).toBe(0);
    expect(snap.annotations).toEqual([{ coord: 'E5', kind: 'circle', color: 'green' }]);
    const lastMsg = snap.chatMessages[snap.chatMessages.length - 1];
    expect(lastMsg.source).toBe('agent');
    expect(lastMsg.trace?.some((s) => s.kind === 'thinking')).toBe(true);
    expect(lastMsg.trace?.filter((s) => s.kind === 'tool_call').map((s) => s.title)).toEqual([
      'katago_analyze',
      'board_overlay',
      'demonstrate_variation'
    ]);
    expect(lastMsg.variations).toHaveLength(1);
    expect(lastMsg.variations?.[0].moves).toMatchObject([
      { player: 'B', coord: 'E5' },
      { player: 'W', coord: 'D4' }
    ]);
  });

  it('decouples search_go_patterns -> read_go_pattern (no board mutation) -> edit_whiteboard', async () => {
    const patternLibrary = PatternLibrary.fromRecords([SAMPLE_PATTERN]);
    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);
    const collector = { variations: [], choices: [] };

    // 1. read_go_pattern inspects full SGF structure WITHOUT switching to whiteboard
    const readRes = await scheduler.schedule(
      'read_go_pattern',
      { patternId: 'sgf_atari_demo' },
      { session, katagoEngine, patternLibrary, collector }
    );
    expect(readRes.ok).toBe(true);
    expect(readRes.data?.totalMainlineSteps).toBe(2);
    expect(readRes.data?.initialBlack).toEqual(['E6', 'D5']);
    expect(readRes.data?.initialWhite).toEqual(['E5']);
    expect(session.getSnapshot().workspaceMode).toBe('match');

    // 2. edit_whiteboard(load_pattern, includeMoves=false) loads only initial setup onto whiteboard
    const loadRes = await scheduler.schedule(
      'edit_whiteboard',
      { operation: 'load_pattern', patternId: 'sgf_atari_demo', includeMoves: false },
      { session, katagoEngine, patternLibrary, collector }
    );
    expect(loadRes.ok).toBe(true);
    expect(session.getSnapshot().workspaceMode).toBe('study');
    expect(session.getSnapshot().studyState?.sgfMeta).toBeUndefined();
    expect(session.getSnapshot().initialStones).toHaveLength(3);

    // 3. edit_whiteboard(patch) incrementally adds a stone without rewriting the whole board
    const patchRes = await scheduler.schedule(
      'edit_whiteboard',
      { operation: 'patch', addStones: [{ player: 'B', coord: 'F5' }] },
      { session, katagoEngine, patternLibrary, collector }
    );
    expect(patchRes.ok).toBe(true);
    expect(session.getSnapshot().initialStones).toHaveLength(4);

    // 4. Strict Zod mutual exclusion rejects mixed parameters (e.g. patternId on patch)
    const badRes = await scheduler.schedule(
      'edit_whiteboard',
      { operation: 'patch', patternId: 'sgf_atari_demo' },
      { session, katagoEngine, patternLibrary, collector }
    );
    expect(badRes.ok).toBe(false);
    expect(badRes.errorCode).toBe('INVALID_ARGS');
  });

  it('intercepts slash commands directly in CoachAgent without invoking LLM', async () => {
    const llm = new ScriptedLlmClient([]);
    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);
    const agent = new CoachAgent({ session, katagoEngine, registry, scheduler, llmClient: llm });

    await agent.handleUserMessage('/next');
    expect(llm.calls).toBe(0);
    expect(session.getSnapshot().turn).toBe(2);
    expect(session.getSnapshot().controlState).toBe('USER_PLAYING');
    const slashMsg = session.getSnapshot().chatMessages.at(-1);
    expect(slashMsg?.source).toBe('slash_command');
    expect(slashMsg?.trace).toBeUndefined();
  });

  it('removes legacy UI remote-control tools from the registry', () => {
    const registry = createCoachToolRegistry();
    const names = registry.list().map((t) => t.name);
    for (const removed of [
      'game_session_action',
      'switch_workspace_mode',
      'import_sgf_content',
      'toggle_ownership_heatmap',
      'release_board_control',
      'play_move_for_user',
      'manage_local_trial',
      'infer_local_region',
      'load_go_pattern',
      'setup_board_position',
      'annotate_board',
      'evaluate_position',
      'simulate_line'
    ]) {
      expect(names).not.toContain(removed);
    }
    expect(names).toHaveLength(11);
    expect(names).toEqual(
      expect.arrayContaining([
        'inspect_board',
        'katago_analyze',
        'local_rollout',
        'demonstrate_variation',
        'board_overlay',
        'search_go_patterns',
        'read_go_pattern',
        'edit_whiteboard',
        'load_skill',
        'run_skill_script',
        'ask_human'
      ])
    );
  });

  it('suspends on board_overlay + ask_human, preserves trajectory on resume with BoardSelection, and invalidates stale tasks on board mutation', async () => {
    let seenResumeArgs: Record<string, unknown> | null = null;
    let round = 0;

    const llm: LlmClient = {
      generate: async (req): Promise<LlmGenerateResponse> => {
        round += 1;
        if (round === 1) {
          // Parallel board_overlay (ghost stone D5) + ask_human in the SAME turn
          return {
            text: '',
            functionCalls: [
              {
                name: 'board_overlay',
                args: {
                  ghostStones: [{ player: 'W', coord: 'D5' }],
                  highlightedPoints: ['E5', 'D5'],
                  caption: '提议在 D5 临时补白子堵漏'
                }
              },
              {
                name: 'ask_human',
                args: {
                  question: '要不要在 D5 临时补一颗白子堵漏，或者你在左盘微调允许落点？',
                  options: [
                    { id: 'seal_d5', label: '在 D5 补白子并继续' },
                    { id: 'skip_seal', label: '不补子，直接给评估' }
                  ],
                  expectBoardInput: 'selection'
                }
              }
            ],
            rawParts: [
              {
                functionCall: {
                  name: 'board_overlay',
                  args: {
                    ghostStones: [{ player: 'W', coord: 'D5' }],
                    highlightedPoints: ['E5', 'D5'],
                    caption: '提议在 D5 临时补白子堵漏'
                  }
                }
              },
              {
                functionCall: {
                  name: 'ask_human',
                  args: {
                    question: '要不要在 D5 临时补一颗白子堵漏，或者你在左盘微调允许落点？',
                    options: [
                      { id: 'seal_d5', label: '在 D5 补白子并继续' },
                      { id: 'skip_seal', label: '不补子，直接给评估' }
                    ],
                    expectBoardInput: 'selection'
                  }
                }
              }
            ]
          };
        }
        // Round 2 (after resume): inspect the functionResponse for ask_human!
        const lastMsg = req.contents[req.contents.length - 1];
        const askPart = (lastMsg.parts ?? []).find(
          (p) => 'functionResponse' in p && p.functionResponse?.name === 'ask_human'
        );
        if (askPart && 'functionResponse' in askPart && askPart.functionResponse) {
          seenResumeArgs = askPart.functionResponse.response as Record<string, unknown>;
        }
        return {
          text: '收到！已根据你的确认与选区完成后续分析。',
          functionCalls: [],
          rawParts: [{ text: '收到！已根据你的确认与选区完成后续分析。' }]
        };
      }
    };

    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);
    const agent = new CoachAgent({ session, katagoEngine, registry, scheduler, llmClient: llm });

    // 1. Trigger task -> executes board_overlay and suspends at ask_human
    await agent.handleUserMessage('帮我确认角上这块黑棋活了没');
    const suspended = session.getSnapshot();
    expect(suspended.controlState).toBe('AWAITING_HUMAN_INPUT');
    expect(agent.hasActiveSuspendedTask()).toBe(true);
    expect(suspended.boardOverlay?.ghostStones).toEqual([{ player: 'W', coord: 'D5' }]);
    expect(suspended.pendingHumanQuestion?.expectBoardInput).toBe('selection');
    const qId = suspended.pendingHumanQuestion!.questionId;

    // 2. User updates BoardSelection on left board & submits option
    session.setBoardSelection({
      targetGroupCoords: [],
      targetGroupIds: [],
      allowedPoints: ['A9', 'B9', 'C9'],
      assumedSafeGroupIds: [],
      assumedSafeCoords: [],
      patchStones: [{ player: 'W', coord: 'D5' }]
    });

    await agent.resumeHumanQuestion({
      questionId: qId,
      selectedOptionIds: ['seal_d5'],
      includeBoardSelection: true
    });

    const resumed = session.getSnapshot();
    expect(resumed.controlState).toBe('USER_PLAYING');
    expect(resumed.pendingHumanQuestion).toBeNull();
    expect(agent.hasActiveSuspendedTask()).toBe(false);
    expect(seenResumeArgs).not.toBeNull();
    const inner = (
      seenResumeArgs as unknown as {
        result: { data: { selectedOptionIds: string[]; boardSelection: { allowedPoints: string[] } } };
      }
    ).result.data;
    expect(inner.selectedOptionIds).toEqual(['seal_d5']);
    expect(inner.boardSelection.allowedPoints).toEqual(['A9', 'B9', 'C9']);

    // 3. Stale Guard test: suspend again, then mutate board via userPlayMove -> task invalidated!
    round = 0;
    await agent.handleUserMessage('再商量一次');
    expect(session.getSnapshot().controlState).toBe('AWAITING_HUMAN_INPUT');
    expect(agent.hasActiveSuspendedTask()).toBe(true);

    await session.userPlayMove('E5');
    expect(session.getSnapshot().pendingHumanQuestion).toBeNull();
    expect(session.getSnapshot().boardOverlay).toBeNull();
    expect(agent.hasActiveSuspendedTask()).toBe(false);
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

  it('executes full Stage 3 E2E life-and-death HITL flow: skill -> inspect -> katago leak -> ghost overlay + ask_human -> confirm seal -> local_exact_solve PROVED_ALIVE -> variation', async () => {
    const skillsDir = path.resolve(process.cwd(), 'skills');
    const skillManager = new SkillManager({ skillsDir });
    await skillManager.load();

    // Build a 9x9 corner straight-four problem on whiteboard:
    // Row 9: . . . . B W (A9..D9 empty straight-four eye space, E9=B, F9=W)
    // Row 8: B B B B B . (A8..E8=B, F8 EMPTY -> boundary leak at F8!)
    // Row 7: W W W W W W (A7..F7=W)
    // Once user confirms patching W at F8, A9..D9 is a sealed live straight-four -> PROVED_ALIVE!
    session.enterStudyMode({ boardSize: 9, subMode: 'explore' });
    session.studySetupPosition({
      boardSize: 9,
      initialPlayer: 'W',
      komi: 0,
      initialStones: [
        { player: 'B', coord: 'E9' },
        { player: 'B', coord: 'A8' },
        { player: 'B', coord: 'B8' },
        { player: 'B', coord: 'C8' },
        { player: 'B', coord: 'D8' },
        { player: 'B', coord: 'E8' },
        { player: 'W', coord: 'F9' },
        // F8 intentionally left empty to simulate a boundary leak!
        { player: 'W', coord: 'F7' },
        { player: 'W', coord: 'E7' },
        { player: 'W', coord: 'D7' },
        { player: 'W', coord: 'C7' },
        { player: 'W', coord: 'B7' },
        { player: 'W', coord: 'A7' }
      ]
    });

    const allowedPoints = ['A9', 'B9', 'C9', 'D9'];
    // Fake KataGo engine whose PV tries to escape through F8
    const leakyEngine: KataGoEngine = {
      analyze: async (req) => ({
        response: {
          id: req.id,
          turnNumber: req.moves.length,
          rootInfo: {
            currentPlayer: req.initialPlayer ?? 'W',
            winrate: 0.62,
            scoreLead: 3.5,
            visits: req.maxVisits ?? 120
          },
          moveInfos: [
            {
              move: 'B9',
              order: 0,
              visits: 80,
              winrate: 0.62,
              scoreLead: 3.5,
              prior: 0.5,
              pv: ['B9', 'C9', 'F8']
            }
          ],
          ownership: new Array(81).fill(0.85)
        },
        source: 'mock_fallback',
        usedFallback: false
      }),
      close: async () => {}
    };

    let observedLeak = false;
    let observedProvedStatus = '';
    let round = 0;

    const llm: LlmClient = {
      generate: async (req): Promise<LlmGenerateResponse> => {
        round += 1;
        if (round === 1) {
          return {
            text: '',
            functionCalls: [
              { name: 'load_skill', args: { name: 'life-and-death-proof' } },
              {
                name: 'inspect_board',
                args: {
                  features: ['groups', 'benson', 'region_topology'],
                  allowedPoints,
                  targetCoords: ['B8']
                }
              }
            ],
            rawParts: [
              { functionCall: { name: 'load_skill', args: { name: 'life-and-death-proof' } } },
              {
                functionCall: {
                  name: 'inspect_board',
                  args: {
                    features: ['groups', 'benson', 'region_topology'],
                    allowedPoints,
                    targetCoords: ['B8']
                  }
                }
              }
            ]
          };
        }
        if (round === 2) {
          return {
            text: '',
            functionCalls: [
              {
                name: 'katago_analyze',
                args: {
                  allowedPoints,
                  targetCoords: ['B8'],
                  useTsumegoFrame: true,
                  maxVisits: 120
                }
              }
            ],
            rawParts: [
              {
                functionCall: {
                  name: 'katago_analyze',
                  args: {
                    allowedPoints,
                    targetCoords: ['B8'],
                    useTsumegoFrame: true,
                    maxVisits: 120
                  }
                }
              }
            ]
          };
        }
        if (round === 3) {
          // Verify katago_analyze actually flagged boundaryLeak at F8!
          const lastParts = req.contents[req.contents.length - 1]?.parts ?? [];
          const kaResp = lastParts.find(
            (p) => 'functionResponse' in p && p.functionResponse?.name === 'katago_analyze'
          );
          if (kaResp && 'functionResponse' in kaResp && kaResp.functionResponse) {
            const payload = kaResp.functionResponse.response as {
              result?: { data?: { boundaryLeak?: { detected?: boolean; leakedAt?: { coord?: string } } } };
            };
            observedLeak =
              payload.result?.data?.boundaryLeak?.detected === true &&
              payload.result?.data?.boundaryLeak?.leakedAt?.coord === 'F8';
          }
          return {
            text: '',
            functionCalls: [
              {
                name: 'board_overlay',
                args: {
                  ghostStones: [{ player: 'W', coord: 'F8' }],
                  highlightedPoints: ['F8'],
                  caption: '提议在 F8 临时补一颗白子堵死边界漏风口'
                }
              },
              {
                name: 'ask_human',
                args: {
                  question: 'KataGo 推演第 3 手试图从 F8 跑出边界，要不要在 F8 临时补一颗白子堵死后调用精确求解器出完整证明？',
                  options: [{ id: 'seal_f8', label: '在 F8 补白子并运行精确求解' }],
                  expectBoardInput: 'selection'
                }
              }
            ],
            rawParts: [
              {
                functionCall: {
                  name: 'board_overlay',
                  args: {
                    ghostStones: [{ player: 'W', coord: 'F8' }],
                    highlightedPoints: ['F8'],
                    caption: '提议在 F8 临时补一颗白子堵死边界漏风口'
                  }
                }
              },
              {
                functionCall: {
                  name: 'ask_human',
                  args: {
                    question: 'KataGo 推演第 3 手试图从 F8 跑出边界，要不要在 F8 临时补一颗白子堵死后调用精确求解器出完整证明？',
                    options: [{ id: 'seal_f8', label: '在 F8 补白子并运行精确求解' }],
                    expectBoardInput: 'selection'
                  }
                }
              }
            ]
          };
        }
        if (round === 4) {
          // Resumed after human confirmed W at F8 -> run exact solver script!
          return {
            text: '',
            functionCalls: [
              {
                name: 'run_skill_script',
                args: {
                  skillName: 'life-and-death-proof',
                  scriptName: 'local_exact_solve.mjs',
                  input: {
                    allowedPoints,
                    targetCoords: ['B8'],
                    patchStones: [{ player: 'W', coord: 'F8' }],
                    assumedSafeGroupIds: ['W_F9', 'W_A7']
                  }
                }
              }
            ],
            rawParts: [
              {
                functionCall: {
                  name: 'run_skill_script',
                  args: {
                    skillName: 'life-and-death-proof',
                    scriptName: 'local_exact_solve.mjs',
                    input: {
                      allowedPoints,
                      targetCoords: ['B8'],
                      patchStones: [{ player: 'W', coord: 'F8' }],
                      assumedSafeGroupIds: ['W_F9', 'W_A7']
                    }
                  }
                }
              }
            ]
          };
        }
        if (round === 5) {
          const lastParts = req.contents[req.contents.length - 1]?.parts ?? [];
          const scriptResp = lastParts.find(
            (p) => 'functionResponse' in p && p.functionResponse?.name === 'run_skill_script'
          );
          if (scriptResp && 'functionResponse' in scriptResp && scriptResp.functionResponse) {
            const payload = scriptResp.functionResponse.response as {
              result?: { data?: { status?: string } };
            };
            observedProvedStatus = payload.result?.data?.status ?? '';
          }
          return {
            text: '',
            functionCalls: [
              {
                name: 'demonstrate_variation',
                args: {
                  title: '直四净活证明',
                  moves: ['B9', 'C9'],
                  description: '无论白点哪一处，黑下另一处即成两眼净活'
                }
              }
            ],
            rawParts: [
              {
                functionCall: {
                  name: 'demonstrate_variation',
                  args: {
                    title: '直四净活证明',
                    moves: ['B9', 'C9'],
                    description: '无论白点哪一处，黑下另一处即成两眼净活'
                  }
                }
              }
            ]
          };
        }
        return {
          text: '严格证明（PROVED_ALIVE）：在 E8 封口前提下，角上黑棋直四即使白先也能无条件净活。',
          functionCalls: [],
          rawParts: [
            { text: '严格证明（PROVED_ALIVE）：在 E8 封口前提下，角上黑棋直四即使白先也能无条件净活。' }
          ]
        };
      }
    };

    const registry = createCoachToolRegistry();
    const scheduler = new CoreToolScheduler(registry);
    const agent = new CoachAgent({
      session,
      katagoEngine: leakyEngine,
      skillManager,
      registry,
      scheduler,
      llmClient: llm,
      maxToolRounds: 8
    });

    // Step 1: User asks to prove corner life-and-death -> suspends at ask_human after leak detection
    await agent.handleUserMessage('帮我严格证明左上角黑棋是活棋');
    expect(observedLeak).toBe(true);
    expect(session.getSnapshot().controlState).toBe('AWAITING_HUMAN_INPUT');
    expect(session.getSnapshot().boardOverlay?.ghostStones).toEqual([{ player: 'W', coord: 'F8' }]);

    const qId = session.getSnapshot().pendingHumanQuestion!.questionId;

    // Step 2: User confirms sealing W at F8 and submits
    session.setBoardSelection({
      targetGroupCoords: ['B8'],
      targetGroupIds: ['B_A8'],
      allowedPoints,
      assumedSafeGroupIds: ['W_F9', 'W_A7'],
      assumedSafeCoords: ['F9', 'A7'],
      patchStones: [{ player: 'W', coord: 'F8' }]
    });
    await agent.resumeHumanQuestion({
      questionId: qId,
      selectedOptionIds: ['seal_f8'],
      includeBoardSelection: true
    });

    // Step 3: Verify exact proof succeeded and variation card pushed!
    expect(observedProvedStatus).toBe('PROVED_ALIVE');
    const finalSnap = session.getSnapshot();
    expect(finalSnap.controlState).toBe('FREE_STUDY');
    const finalMsg = finalSnap.chatMessages.at(-1);
    expect(finalMsg?.content).toContain('PROVED_ALIVE');
    expect(finalMsg?.variations).toHaveLength(1);
    // Original whiteboard stones untouched (F8 is still empty on the real whiteboard!)
    expect(finalSnap.initialStones.some((s) => s.coord === 'F8')).toBe(false);
  });
});
