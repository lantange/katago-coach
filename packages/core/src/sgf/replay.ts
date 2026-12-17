import type {
  BoardAnnotation,
  InitialStone,
  SgfBranchOption,
  SgfReplayMeta,
  StoneColor
} from '@katago-coach/shared';
import { GameTree } from '../game/gameTree.js';
import type { SgfDocument, SgfNode } from './types.js';

export interface SgfReplayState {
  doc: SgfDocument;
  /** Child indices from doc.root to current node. Empty means root (step 0). */
  path: number[];
  hasBranches: boolean;
}

export function detectHasBranches(node: SgfNode): boolean {
  if (node.children.length > 1) return true;
  for (const child of node.children) {
    if (detectHasBranches(child)) return true;
  }
  return false;
}

export function getNodeAtPath(root: SgfNode, path: number[]): SgfNode {
  let curr = root;
  for (const idx of path) {
    const next = curr.children[idx];
    if (!next) break;
    curr = next;
  }
  return curr;
}

export function buildSgfReplayState(doc: SgfDocument): SgfReplayState {
  return {
    doc,
    path: [],
    hasBranches: detectHasBranches(doc.root)
  };
}

export function buildGameTreeFromSgfPath(
  doc: SgfDocument,
  path: number[]
): { tree: GameTree; currentNode: SgfNode; annotations: BoardAnnotation[] } {
  const root = doc.root;
  const initialStones: InitialStone[] = [];
  if (root.setup) {
    for (const coord of root.setup.addBlack) {
      initialStones.push({ player: 'B', coord });
    }
    for (const coord of root.setup.addWhite) {
      initialStones.push({ player: 'W', coord });
    }
  }

  let initialPlayer: StoneColor = root.setup?.nextPlayer ?? 'B';
  if (!root.setup?.nextPlayer && root.children[0]?.move) {
    initialPlayer = root.children[0].move.player;
  }

  const tree = new GameTree(doc.info.boardSize, {
    initialStones,
    initialPlayer,
    allowZeroLibertySetup: true
  });

  let curr = root;
  for (const idx of path) {
    const next = curr.children[idx];
    if (!next) break;
    curr = next;
    if (next.move) {
      // If SGF switches player unexpectedly (e.g. handicap or consecutive move), align nextPlayer
      if (tree.nextPlayer !== next.move.player) {
        tree.setNextPlayer(next.move.player);
      }
      tree.playMove(next.move.coord);
    }
  }

  return {
    tree,
    currentNode: curr,
    annotations: curr.annotations ? curr.annotations.map((a) => ({ ...a })) : []
  };
}

export function buildSgfReplayMeta(state: SgfReplayState): SgfReplayMeta {
  const { doc, path, hasBranches } = state;
  const currentNode = getNodeAtPath(doc.root, path);

  let tailSteps = 0;
  let cursor = currentNode;
  while (cursor.children.length > 0) {
    cursor = cursor.children[0];
    tailSteps += 1;
  }

  const branches: SgfBranchOption[] =
    currentNode.children.length > 1
      ? currentNode.children.map((child, idx) => ({
          index: idx,
          label: idx === 0 ? '主线' : `分支 ${idx}`,
          moveCoord: child.move?.coord,
          player: child.move?.player,
          comment: child.comment
        }))
      : [];

  return {
    title: doc.info.gameName,
    playerBlack: doc.info.playerBlack,
    playerWhite: doc.info.playerWhite,
    blackRank: doc.info.blackRank,
    whiteRank: doc.info.whiteRank,
    result: doc.info.result,
    date: doc.info.date,
    hasBranches,
    currentStep: path.length,
    totalSteps: path.length + tailSteps,
    currentComment: currentNode.comment,
    branches
  };
}
