import type {
  BoardSize,
  CapturesCount,
  CellState,
  InitialStone,
  MoveCoord,
  MoveRecord,
  StoneColor
} from '@katago-coach/shared';
import {
  boardToHash,
  cloneBoard,
  createEmptyBoard,
  opponentOf,
  tryApplyMove,
  validateInitialBoard,
  type IllegalMoveReason
} from './rules.js';

export interface GameTreeInitialOptions {
  initialStones?: InitialStone[];
  initialPlayer?: StoneColor;
  allowZeroLibertySetup?: boolean;
}

export interface GameTreeNode {
  turn: number;
  board: CellState[][];
  boardHash: string;
  nextPlayer: StoneColor;
  captures: CapturesCount;
  koPoint: string | null;
  move: MoveRecord | null;
}

export type PlayMoveOutcome =
  | { ok: true; node: GameTreeNode }
  | { ok: false; reason: IllegalMoveReason; message: string };

/**
 * Deterministic mainline GameTree with optional static `initialStones` + `initialPlayer`
 * and full per-turn snapshots for O(1) lossless undo and exact ko/capture restoration.
 */
export class GameTree {
  readonly boardSize: BoardSize;
  private _initialStones: InitialStone[];
  private _initialPlayer: StoneColor;
  private nodes: GameTreeNode[];

  constructor(boardSize: BoardSize, options?: GameTreeInitialOptions) {
    this.boardSize = boardSize;
    this._initialPlayer = options?.initialPlayer ?? 'B';

    let startBoard: CellState[][];
    let startHash: string;
    if (options?.initialStones && options.initialStones.length > 0) {
      const validated = validateInitialBoard(boardSize, options.initialStones, {
        allowZeroLiberty: options.allowZeroLibertySetup
      });
      if (!validated.ok) {
        throw new Error(validated.message);
      }
      startBoard = validated.board;
      startHash = validated.boardHash;
      this._initialStones = validated.normalizedStones;
    } else {
      startBoard = createEmptyBoard(boardSize);
      startHash = boardToHash(startBoard);
      this._initialStones = [];
    }

    this.nodes = [
      {
        turn: 0,
        board: startBoard,
        boardHash: startHash,
        nextPlayer: this._initialPlayer,
        captures: { B: 0, W: 0 },
        koPoint: null,
        move: null
      }
    ];
  }

  get initialStones(): InitialStone[] {
    return this._initialStones.map((s) => ({ ...s }));
  }

  get initialPlayer(): StoneColor {
    return this._initialPlayer;
  }

  get current(): GameTreeNode {
    return this.nodes[this.nodes.length - 1];
  }

  get turn(): number {
    return this.current.turn;
  }

  get nextPlayer(): StoneColor {
    return this.current.nextPlayer;
  }

  setNextPlayer(player: StoneColor): void {
    this.current.nextPlayer = player;
    if (this.turn === 0) {
      this._initialPlayer = player;
    }
  }

  get moves(): MoveRecord[] {
    return this.nodes
      .slice(1)
      .map((n) => n.move!)
      .map((m) => ({ ...m, captured: [...m.captured] }));
  }

  getBoardClone(): CellState[][] {
    return cloneBoard(this.current.board);
  }

  /**
   * Hash of the board right before the opponent's last move (2 plies ago from the upcoming move).
   * i.e. nodes[nodes.length - 2].boardHash
   */
  getPrevBoardHashBeforeOpponent(): string | null {
    if (this.nodes.length < 2) return null;
    return this.nodes[this.nodes.length - 2].boardHash;
  }

  playMove(coord: MoveCoord, timestamp = new Date().toISOString()): PlayMoveOutcome {
    const curr = this.current;
    const player = curr.nextPlayer;
    const prevHash = this.getPrevBoardHashBeforeOpponent();

    const applied = tryApplyMove(curr.board, player, coord, prevHash);
    if (!applied.ok) {
      return applied;
    }

    const nextCaptures: CapturesCount = {
      B: curr.captures.B + (player === 'B' ? applied.captured.length : 0),
      W: curr.captures.W + (player === 'W' ? applied.captured.length : 0)
    };

    const nextTurn = curr.turn + 1;
    const moveRecord: MoveRecord = {
      turn: nextTurn,
      player,
      coord,
      captured: applied.captured,
      timestamp
    };

    const nextNode: GameTreeNode = {
      turn: nextTurn,
      board: applied.board,
      boardHash: applied.boardHash,
      nextPlayer: opponentOf(player),
      captures: nextCaptures,
      koPoint: applied.koPoint,
      move: moveRecord
    };

    this.nodes.push(nextNode);
    return { ok: true, node: nextNode };
  }

  rollback(plies: number): boolean {
    if (!Number.isInteger(plies) || plies <= 0 || plies > this.turn) {
      return false;
    }
    this.nodes.splice(this.nodes.length - plies, plies);
    return true;
  }

  resetToBase(): void {
    if (this.nodes.length > 1) {
      this.nodes.splice(1);
    }
  }

  clone(): GameTree {
    const copy = new GameTree(this.boardSize, {
      initialStones: this._initialStones,
      initialPlayer: this._initialPlayer,
      allowZeroLibertySetup: true
    });
    copy.nodes = this.nodes.map((n) => ({
      turn: n.turn,
      board: cloneBoard(n.board),
      boardHash: n.boardHash,
      nextPlayer: n.nextPlayer,
      captures: { ...n.captures },
      koPoint: n.koPoint,
      move: n.move ? { ...n.move, captured: [...n.move.captured] } : null
    }));
    return copy;
  }

  isDoublePass(): boolean {
    if (this.nodes.length < 3) return false;
    const last = this.nodes[this.nodes.length - 1].move;
    const prev = this.nodes[this.nodes.length - 2].move;
    return last?.coord === 'pass' && prev?.coord === 'pass';
  }

  static fromMoves(
    boardSize: BoardSize,
    moves: MoveRecord[],
    initialOptions?: GameTreeInitialOptions
  ): GameTree {
    const tree = new GameTree(boardSize, initialOptions);
    for (const m of moves) {
      if (m.player !== tree.nextPlayer) {
        throw new Error(
          `Saved move sequence player mismatch at turn ${m.turn}: expected ${tree.nextPlayer}, got ${m.player}`
        );
      }
      const res = tree.playMove(m.coord, m.timestamp);
      if (!res.ok) {
        throw new Error(`Failed to replay saved move ${m.coord} at turn ${m.turn}: ${res.message}`);
      }
    }
    return tree;
  }
}
