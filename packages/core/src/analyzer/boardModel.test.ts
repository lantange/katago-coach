import { describe, expect, it } from 'vitest';
import type { BoardSize, InitialStone } from '@katago-coach/shared';
import { validateInitialBoard } from '../game/rules.js';
import { buildBoardModel } from './boardModel.js';

function makeBoard(boardSize: BoardSize, stones: InitialStone[]) {
  const res = validateInitialBoard(boardSize, stones);
  if (!res.ok) throw new Error(res.message);
  return res.board;
}

describe('buildBoardModel (Go AST & region precondition diagnostics)', () => {
  it('builds deterministic group IDs, liberties, atari flags, enemy adjacencies, and empty regions', () => {
    const board = makeBoard(9, [
      // Black stone at A9 in atari (only liberty A8? Wait: B9 white -> only liberty A8)
      { player: 'B', coord: 'A9' },
      { player: 'W', coord: 'B9' }
    ]);

    const model = buildBoardModel(board);
    expect(model.boardSize).toBe(9);
    expect(model.groups).toHaveLength(2);

    const bGroup = model.groups.find((g) => g.id === 'B_A9');
    const wGroup = model.groups.find((g) => g.id === 'W_B9');
    expect(bGroup).toBeDefined();
    expect(wGroup).toBeDefined();

    expect(bGroup!.isAtari).toBe(true);
    expect(bGroup!.liberties).toEqual(['A8']);
    expect(bGroup!.adjacentEnemyGroupIds).toEqual(['W_B9']);
    expect(bGroup!.bensonUnconditionallyAlive).toBe(false);

    expect(wGroup!.libertyCount).toBe(2); // B8, C9
    expect(wGroup!.adjacentEnemyGroupIds).toEqual(['B_A9']);

    // Rest of board is one mixed empty region
    expect(model.emptyRegions).toHaveLength(1);
    expect(model.emptyRegions[0].enclosedBy).toBe('mixed');
    expect(model.emptyRegions[0].size).toBe(79);
  });

  it('computes statically closed region topology vs open boundary leaks accurately', () => {
    // 9x9 top-left corner sealed by White wall:
    // White wall at: D9, D8, D7, C7, B7, A7
    // Inside region: A9, B9, C9, A8, B8, C8 (with Black stones at B9, B8)
    const sealedBoard = makeBoard(9, [
      { player: 'B', coord: 'B9' },
      { player: 'B', coord: 'B8' },
      { player: 'W', coord: 'D9' },
      { player: 'W', coord: 'D8' },
      { player: 'W', coord: 'D7' },
      { player: 'W', coord: 'C7' },
      { player: 'W', coord: 'B7' },
      { player: 'W', coord: 'A7' }
    ]);

    const allowedPoints = ['A9', 'B9', 'C9', 'A8', 'B8', 'C8'];
    const closedModel = buildBoardModel(sealedBoard, { allowedPoints });
    expect(closedModel.regionTopology).not.toBeNull();
    expect(closedModel.regionTopology!.isStaticallyClosed).toBe(true);
    expect(closedModel.regionTopology!.openBoundaryPoints).toEqual([]);
    expect(closedModel.regionTopology!.emptyPointCount).toBe(4);
    expect(closedModel.regionTopology!.occupiedPointCount).toBe(2);
    expect(closedModel.regionTopology!.containedGroupIds).toEqual(['B_B9']);
    expect(closedModel.regionTopology!.boundaryGroups).toHaveLength(1);
    expect(closedModel.regionTopology!.boundaryGroups[0].groupId).toBe('W_D9');
    expect(closedModel.regionTopology!.boundaryGroups[0].libertiesOutsideRegion).toBeGreaterThan(0);

    // Now remove White stone at D8 to create a static leak right next to C8!
    const leakyBoard = makeBoard(9, [
      { player: 'B', coord: 'B9' },
      { player: 'B', coord: 'B8' },
      { player: 'W', coord: 'D9' },
      { player: 'W', coord: 'D7' },
      { player: 'W', coord: 'C7' },
      { player: 'W', coord: 'B7' },
      { player: 'W', coord: 'A7' }
    ]);
    const leakyModel = buildBoardModel(leakyBoard, { allowedPoints });
    expect(leakyModel.regionTopology!.isStaticallyClosed).toBe(false);
    expect(leakyModel.regionTopology!.openBoundaryPoints).toEqual(['C8']);
  });
});
