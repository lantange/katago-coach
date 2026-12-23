import React, { useEffect, useMemo, useState } from 'react';
import type {
  BoardSelection,
  BoardSize,
  CellState,
  LocalRegion,
  MovePredictionResult,
  SessionStateSnapshot
} from '@katago-coach/shared';
import type { ActiveVariationState, SelectionToolMode } from '../store/useGameStore';

const GTP_COLS = 'ABCDEFGHJKLMNOPQRST';

function getStarPoints(boardSize: BoardSize): Array<[number, number]> {
  if (boardSize === 9) {
    return [
      [2, 2],
      [2, 6],
      [4, 4],
      [6, 2],
      [6, 6]
    ];
  }
  if (boardSize === 13) {
    return [
      [3, 3],
      [3, 9],
      [6, 6],
      [9, 3],
      [9, 9]
    ];
  }
  return [
    [3, 3],
    [3, 9],
    [3, 15],
    [9, 3],
    [9, 9],
    [9, 15],
    [15, 3],
    [15, 9],
    [15, 15]
  ];
}

function pointToCoord(row: number, col: number, boardSize: BoardSize): string {
  return `${GTP_COLS[col]}${boardSize - row}`;
}

function coordToPoint(coord: string, boardSize: BoardSize): { row: number; col: number } | null {
  const upper = coord.toUpperCase();
  const col = GTP_COLS.indexOf(upper[0]);
  const rowNum = Number.parseInt(upper.slice(1), 10);
  if (col < 0 || col >= boardSize || !Number.isInteger(rowNum) || rowNum < 1 || rowNum > boardSize) {
    return null;
  }
  return { row: boardSize - rowNum, col };
}

function collectConnectedGroupCoords(
  board: CellState[][],
  startRow: number,
  startCol: number,
  boardSize: BoardSize
): string[] {
  const color = board[startRow]?.[startCol];
  if (!color) return [];
  const visited = new Set<string>([`${startRow},${startCol}`]);
  const stack: Array<[number, number]> = [[startRow, startCol]];
  const coords: string[] = [];
  const dirs = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1]
  ];
  while (stack.length > 0) {
    const [r, c] = stack.pop()!;
    coords.push(pointToCoord(r, c, boardSize));
    for (const [dr, dc] of dirs) {
      const nr = r + dr;
      const nc = c + dc;
      if (nr < 0 || nr >= boardSize || nc < 0 || nc >= boardSize) continue;
      const k = `${nr},${nc}`;
      if (visited.has(k) || board[nr][nc] !== color) continue;
      visited.add(k);
      stack.push([nr, nc]);
    }
  }
  return coords.sort();
}

function emptySelection(): BoardSelection {
  return {
    targetGroupCoords: [],
    targetGroupIds: [],
    allowedPoints: [],
    assumedSafeGroupIds: [],
    assumedSafeCoords: [],
    patchStones: []
  };
}

interface GoBoardProps {
  state: SessionStateSnapshot;
  isSubmitting: boolean;
  pendingCoord: string | null;
  activeVariation: ActiveVariationState | null;
  predictionEnabled: boolean;
  predictionVisits: number;
  prediction: MovePredictionResult | null;
  predictionLoadingCoord: string | null;
  selectionTool: SelectionToolMode | null;
  onPendingChange: (coord: string | null) => void;
  onConfirmMove: (coord: string) => void;
  onStudyEditStone: (coord: string) => void;
  onSelectRegion: (region: LocalRegion) => void;
  onUpdateSelection: (selection: BoardSelection | null) => void;
  onClearOverlay: () => void;
  onStepVariation: (delta: number) => void;
  onCloseVariation: () => void;
  onRequestPrediction: (coord: string) => void;
  onClearPrediction: () => void;
  onIllegalClick: (message: string) => void;
}

export const GoBoard: React.FC<GoBoardProps> = ({
  state,
  isSubmitting,
  pendingCoord,
  activeVariation,
  predictionEnabled,
  predictionVisits,
  prediction,
  predictionLoadingCoord,
  selectionTool,
  onPendingChange,
  onConfirmMove,
  onStudyEditStone,
  onSelectRegion,
  onUpdateSelection,
  onClearOverlay,
  onStepVariation,
  onCloseVariation,
  onRequestPrediction,
  onClearPrediction,
  onIllegalClick
}) => {
  const [hoverCoord, setHoverCoord] = useState<string | null>(null);
  const [dragStart, setDragStart] = useState<{ row: number; col: number } | null>(null);
  const [dragCurrent, setDragCurrent] = useState<{ row: number; col: number } | null>(null);

  const {
    workspaceMode,
    studyState,
    heatmap,
    boardSize,
    board,
    boardMode,
    localRegion,
    permissions,
    lastMove,
    koPoint,
    annotations,
    boardSelection,
    boardOverlay,
    userColor,
    nextPlayer
  } = state;

  const isStudyMode = workspaceMode === 'study';
  const isStudySetup = isStudyMode && studyState?.subMode === 'setup';
  const isViewingVariation = activeVariation !== null;
  const isSelectionActive = selectionTool !== null && !isViewingVariation && !permissions.canSelectRegion;
  const isPointsDragMode =
    permissions.canSelectRegion || (isSelectionActive && selectionTool === 'points');
  const canEditNow =
    Boolean(permissions.canEditBoard) && !isSubmitting && !isViewingVariation && !isSelectionActive;
  const canPlayNow =
    permissions.canPlayMove && !isSubmitting && !isViewingVariation && !isSelectionActive;
  const canPredictNow =
    predictionEnabled && canPlayNow && (!isStudyMode || studyState?.subMode === 'explore');
  const isBoardInteractive = canPlayNow || canEditNow || isSelectionActive;
  const activeStoneColor = isStudyMode ? nextPlayer : userColor;
  const isInLocalTrial = boardMode === 'local_trial' && localRegion !== null;
  const hasVisibleRegionBox = localRegion !== null && !isViewingVariation;
  const showHeatmap =
    Boolean(heatmap?.enabled) &&
    !isViewingVariation &&
    (heatmap?.ownership.length ?? 0) === boardSize * boardSize;

  const deadStoneMap = useMemo(() => {
    const map = new Map<string, { player: 'B' | 'W'; ownership: number }>();
    if (showHeatmap && heatmap) {
      for (const d of heatmap.deadStones) {
        map.set(d.coord.toUpperCase(), { player: d.player, ownership: d.ownership });
      }
    }
    return map;
  }, [showHeatmap, heatmap]);

  // Build read-only display board + variation move numbers when previewing a variation card
  const { displayBoard, variationNumbers } = useMemo(() => {
    if (!activeVariation) {
      return { displayBoard: board, variationNumbers: new Map<string, number>() };
    }
    const base: CellState[][] = (activeVariation.card.baseBoard ?? board).map((r) => [...r]);
    const nums = new Map<string, number>();
    const slice = activeVariation.card.moves.slice(0, activeVariation.step);
    slice.forEach((m, idx) => {
      if (m.coord === 'pass') return;
      const pt = coordToPoint(m.coord, boardSize);
      if (!pt) return;
      base[pt.row][pt.col] = m.player;
      nums.set(m.coord.toUpperCase(), idx + 1);
    });
    return { displayBoard: base, variationNumbers: nums };
  }, [activeVariation, board, boardSize]);

  const draftDragRegion: LocalRegion | null =
    isPointsDragMode && dragStart && dragCurrent
      ? {
          minRow: Math.min(dragStart.row, dragCurrent.row),
          maxRow: Math.max(dragStart.row, dragCurrent.row),
          minCol: Math.min(dragStart.col, dragCurrent.col),
          maxCol: Math.max(dragStart.col, dragCurrent.col)
        }
      : null;

  const selAllowedSet = useMemo(
    () => new Set((boardSelection?.allowedPoints ?? []).map((c) => c.toUpperCase())),
    [boardSelection]
  );
  const selTargetSet = useMemo(
    () => new Set((boardSelection?.targetGroupCoords ?? []).map((c) => c.toUpperCase())),
    [boardSelection]
  );
  const selSafeSet = useMemo(
    () => new Set((boardSelection?.assumedSafeCoords ?? []).map((c) => c.toUpperCase())),
    [boardSelection]
  );
  const selPatchMap = useMemo(() => {
    const m = new Map<string, 'B' | 'W'>();
    for (const s of boardSelection?.patchStones ?? []) {
      m.set(s.coord.toUpperCase(), s.player);
    }
    return m;
  }, [boardSelection]);

  const ovPointsSet = useMemo(
    () => new Set((boardOverlay?.highlightedPoints ?? []).map((c) => c.toUpperCase())),
    [boardOverlay]
  );
  const ovGroupSet = useMemo(
    () => new Set((boardOverlay?.highlightedGroupCoords ?? []).map((c) => c.toUpperCase())),
    [boardOverlay]
  );
  const ovGhostMap = useMemo(() => {
    const m = new Map<string, 'B' | 'W'>();
    for (const s of boardOverlay?.ghostStones ?? []) {
      m.set(s.coord.toUpperCase(), s.player);
    }
    return m;
  }, [boardOverlay]);

  const boxToRender = draftDragRegion ?? (hasVisibleRegionBox ? localRegion : null);

  const isCellInsideRegion = (row: number, col: number): boolean => {
    if (!isInLocalTrial || !localRegion) return true;
    const minRow = Math.min(localRegion.minRow, localRegion.maxRow);
    const maxRow = Math.max(localRegion.minRow, localRegion.maxRow);
    const minCol = Math.min(localRegion.minCol, localRegion.maxCol);
    const maxCol = Math.max(localRegion.minCol, localRegion.maxCol);
    return row >= minRow && row <= maxRow && col >= minCol && col <= maxCol;
  };

  const predictTargetCoord = useMemo(() => {
    if (!canPredictNow) return null;
    const checkEligible = (candidate: string | null): string | null => {
      if (!candidate) return null;
      const pt = coordToPoint(candidate, boardSize);
      if (!pt) return null;
      if (isInLocalTrial && localRegion) {
        const minRow = Math.min(localRegion.minRow, localRegion.maxRow);
        const maxRow = Math.max(localRegion.minRow, localRegion.maxRow);
        const minCol = Math.min(localRegion.minCol, localRegion.maxCol);
        const maxCol = Math.max(localRegion.minCol, localRegion.maxCol);
        if (pt.row < minRow || pt.row > maxRow || pt.col < minCol || pt.col > maxCol) {
          return null;
        }
      }
      if (board[pt.row][pt.col] !== null || koPoint === candidate) return null;
      return candidate;
    };
    if (hoverCoord) {
      return checkEligible(hoverCoord);
    }
    if (!isStudyMode && pendingCoord) {
      return checkEligible(pendingCoord);
    }
    return null;
  }, [
    canPredictNow,
    hoverCoord,
    pendingCoord,
    isStudyMode,
    boardSize,
    board,
    koPoint,
    isInLocalTrial,
    localRegion
  ]);

  useEffect(() => {
    if (!canPredictNow || !predictTargetCoord) {
      onClearPrediction();
      return;
    }
    if (
      prediction &&
      prediction.coord === predictTargetCoord &&
      prediction.visits === predictionVisits
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      onRequestPrediction(predictTargetCoord);
    }, 240);
    return () => window.clearTimeout(timer);
  }, [
    canPredictNow,
    predictTargetCoord,
    predictionVisits,
    prediction?.coord,
    prediction?.visits,
    onRequestPrediction,
    onClearPrediction
  ]);

  const showPrediction =
    canPredictNow &&
    prediction !== null &&
    predictTargetCoord !== null &&
    prediction.coord === predictTargetCoord &&
    prediction.moves.length > 0;

  const predictedStoneMap = useMemo(() => {
    const map = new Map<string, { player: 'B' | 'W'; steps: number[] }>();
    if (!showPrediction || !prediction) return map;
    prediction.moves.forEach((m, idx) => {
      if (m.coord === 'pass') return;
      const key = m.coord.toUpperCase();
      const existing = map.get(key);
      if (existing) {
        existing.steps.push(idx + 1);
      } else {
        map.set(key, { player: m.player, steps: [idx + 1] });
      }
    });
    return map;
  }, [showPrediction, prediction]);

  // Support Space/Enter to confirm pending stone
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!pendingCoord || !canPlayNow) return;
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onConfirmMove(pendingCoord);
      } else if (e.key === 'Escape') {
        onPendingChange(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingCoord, canPlayNow, onConfirmMove, onPendingChange]);

  const padding = 36;
  const cell = boardSize === 19 ? 30 : boardSize === 13 ? 42 : 56;
  const gridSpan = (boardSize - 1) * cell;
  const svgSize = gridSpan + padding * 2;
  const stoneRadius = cell * 0.45;
  const stars = getStarPoints(boardSize);

  const handleCellClick = (row: number, col: number) => {
    if (isViewingVariation || permissions.canSelectRegion) return;
    if (isSubmitting) return;

    const coord = pointToCoord(row, col, boardSize);

    // Editor Selection Tool interactions (never mutates main game stones)
    if (isSelectionActive && selectionTool) {
      if (selectionTool === 'points') {
        // Handled on mouseUp (supports both click-toggle and box-drag add)
        return;
      }
      const base: BoardSelection = boardSelection
        ? {
            targetGroupCoords: [...boardSelection.targetGroupCoords],
            targetGroupIds: [...boardSelection.targetGroupIds],
            allowedPoints: [...boardSelection.allowedPoints],
            assumedSafeGroupIds: [...boardSelection.assumedSafeGroupIds],
            assumedSafeCoords: [...boardSelection.assumedSafeCoords],
            patchStones: boardSelection.patchStones.map((s) => ({ ...s }))
          }
        : emptySelection();

      if (selectionTool === 'target_group') {
        const groupCoords = collectConnectedGroupCoords(board, row, col, boardSize);
        if (groupCoords.length === 0) return;
        const already = groupCoords.every((c) => selTargetSet.has(c));
        const nextSet = new Set(base.targetGroupCoords);
        for (const c of groupCoords) {
          if (already) nextSet.delete(c);
          else nextSet.add(c);
        }
        base.targetGroupCoords = [...nextSet];
        base.targetGroupIds = [];
        onUpdateSelection(base);
        return;
      }

      if (selectionTool === 'safe_group') {
        const groupCoords = collectConnectedGroupCoords(board, row, col, boardSize);
        if (groupCoords.length === 0) return;
        const already = groupCoords.every((c) => selSafeSet.has(c));
        const nextSet = new Set(base.assumedSafeCoords);
        for (const c of groupCoords) {
          if (already) nextSet.delete(c);
          else nextSet.add(c);
        }
        base.assumedSafeCoords = [...nextSet];
        base.assumedSafeGroupIds = [];
        onUpdateSelection(base);
        return;
      }

      if (selectionTool === 'patch_B' || selectionTool === 'patch_W') {
        if (board[row][col] !== null) {
          onIllegalClick('临时拟补子只能点在空点上');
          return;
        }
        const color = selectionTool === 'patch_B' ? 'B' : 'W';
        const existing = base.patchStones.find((s) => s.coord.toUpperCase() === coord);
        base.patchStones = base.patchStones.filter((s) => s.coord.toUpperCase() !== coord);
        if (!existing || existing.player !== color) {
          base.patchStones.push({ player: color, coord });
        }
        onUpdateSelection(base);
        return;
      }
      return;
    }

    // Study setup mode: single-click immediate place/erase
    if (isStudySetup) {
      if (!permissions.canEditBoard) {
        onIllegalClick(permissions.lockReason ?? '当前棋盘已锁定');
        return;
      }
      onStudyEditStone(coord);
      return;
    }

    if (!permissions.canPlayMove) {
      onIllegalClick(permissions.lockReason ?? '当前棋盘已锁定');
      return;
    }
    if (!isCellInsideRegion(row, col)) {
      onIllegalClick('局部试炼模式下只能在高亮框内落子');
      return;
    }
    if (board[row][col] !== null) return;

    if (koPoint === coord) {
      onIllegalClick('打劫禁着点，请先在别处寻劫材');
      return;
    }

    // Study explore mode: single-click immediate play (AI does not respond, instant undo)
    if (isStudyMode) {
      onConfirmMove(coord);
      return;
    }

    if (pendingCoord === coord) {
      onConfirmMove(coord);
    } else {
      onPendingChange(coord);
    }
  };

  const handleCellMouseDown = (row: number, col: number) => {
    if (!isPointsDragMode) return;
    setDragStart({ row, col });
    setDragCurrent({ row, col });
  };

  const handleCellMouseUp = (row: number, col: number) => {
    if (!isPointsDragMode || !dragStart) return;
    const region: LocalRegion = {
      minRow: Math.min(dragStart.row, row),
      maxRow: Math.max(dragStart.row, row),
      minCol: Math.min(dragStart.col, col),
      maxCol: Math.max(dragStart.col, col)
    };
    const isSingleClick = dragStart.row === row && dragStart.col === col;
    setDragStart(null);
    setDragCurrent(null);

    if (permissions.canSelectRegion) {
      onSelectRegion(region);
      return;
    }

    // Editor selection `points` tool: single click toggles point; drag rectangle adds all points inside
    const base: BoardSelection = boardSelection
      ? {
          targetGroupCoords: [...boardSelection.targetGroupCoords],
          targetGroupIds: [...boardSelection.targetGroupIds],
          allowedPoints: [...boardSelection.allowedPoints],
          assumedSafeGroupIds: [...boardSelection.assumedSafeGroupIds],
          assumedSafeCoords: [...boardSelection.assumedSafeCoords],
          patchStones: boardSelection.patchStones.map((s) => ({ ...s }))
        }
      : emptySelection();
    const nextSet = new Set(base.allowedPoints);
    if (isSingleClick) {
      const c = pointToCoord(row, col, boardSize);
      if (nextSet.has(c)) nextSet.delete(c);
      else nextSet.add(c);
    } else {
      for (let r = region.minRow; r <= region.maxRow; r++) {
        for (let c = region.minCol; c <= region.maxCol; c++) {
          nextSet.add(pointToCoord(r, c, boardSize));
        }
      }
    }
    base.allowedPoints = [...nextSet];
    onUpdateSelection(base);
  };

  return (
    <div className="board-wrapper">
      {isViewingVariation ? (
        <div className="variation-bar-wrap">
          <div className="variation-bar">
            <span>
              📖 变化图演示：<strong>{activeVariation.card.title}</strong> ({activeVariation.step}/
              {activeVariation.card.moves.length})
            </span>
            <div className="variation-controls">
              <button
                className="btn btn-xs"
                disabled={activeVariation.step <= 0}
                onClick={() => onStepVariation(-1)}
              >
                上一步
              </button>
              <button
                className="btn btn-xs"
                disabled={activeVariation.step >= activeVariation.card.moves.length}
                onClick={() => onStepVariation(1)}
              >
                下一步
              </button>
              <button className="btn btn-primary btn-xs" onClick={onCloseVariation}>
                退出变化图
              </button>
            </div>
          </div>
          <div className="variation-caption" role="status">
            {activeVariation.step === 0
              ? '起始盘面 · 点击「下一步」逐步查看战术变化'
              : activeVariation.card.moves[activeVariation.step - 1]?.caption ??
                `第 ${activeVariation.step} 手：${
                  activeVariation.card.moves[activeVariation.step - 1]?.player === 'B' ? '黑' : '白'
                } ${activeVariation.card.moves[activeVariation.step - 1]?.coord}`}
          </div>
        </div>
      ) : (
        !isBoardInteractive && (
          <div className="board-lock-banner" role="status">
            🔒 {permissions.lockReason ?? '棋盘已锁定'}
          </div>
        )
      )}

      {!isViewingVariation && boardOverlay && (
        <div className="overlay-banner" role="status">
          <span>
            ✨ {boardOverlay.caption || '教练已在左盘标记参考叠加层（不改动你的棋谱）'}
          </span>
          <button className="btn btn-xs" onClick={onClearOverlay}>
            清除叠加层
          </button>
        </div>
      )}

      {showHeatmap && heatmap && (
        <div className="heatmap-legend" role="status">
          <span className="legend-item">
            <span className="legend-swatch black" /> 黑地
          </span>
          <span className="legend-item">
            <span className="legend-swatch white" /> 白地
          </span>
          <span className="legend-item">
            <span className="legend-dead">✕</span> 判死孤棋（{heatmap.deadStones.length} 子）
          </span>
        </div>
      )}
      {heatmap?.enabled && heatmap.loading && !showHeatmap && (
        <div className="heatmap-legend" role="status">
          ⏳ 正在计算领地与死活热力图...
        </div>
      )}

      {showPrediction && prediction && (
        <div className="prediction-banner" role="status">
          <span>
            🔮 预测 <strong>{prediction.coord}</strong> 后续 {prediction.moves.length} 手（
            {prediction.visits}v）
          </span>
          <span className="prediction-eval">
            落子后黑胜率 {(prediction.blackWinrate * 100).toFixed(1)}% ·{' '}
            {prediction.blackScoreLead >= 0
              ? `黑 +${prediction.blackScoreLead.toFixed(1)}`
              : `白 +${Math.abs(prediction.blackScoreLead).toFixed(1)}`}
          </span>
        </div>
      )}
      {canPredictNow &&
        !showPrediction &&
        predictionLoadingCoord &&
        predictionLoadingCoord === predictTargetCoord && (
          <div className="prediction-banner" role="status">
            ⏳ 正在预测 <strong>{predictionLoadingCoord}</strong> 后续走势（{predictionVisits}v）...
          </div>
        )}

      <svg
        className={`go-board-svg ${!isBoardInteractive ? 'locked' : ''}`}
        viewBox={`0 0 ${svgSize} ${svgSize}`}
        aria-label="围棋棋盘"
      >
        <defs>
          <radialGradient id="blackStoneGrad" cx="35%" cy="30%" r="70%">
            <stop offset="0%" stopColor="#555" />
            <stop offset="100%" stopColor="#111" />
          </radialGradient>
          <radialGradient id="whiteStoneGrad" cx="35%" cy="30%" r="70%">
            <stop offset="0%" stopColor="#fff" />
            <stop offset="100%" stopColor="#d9d9d9" />
          </radialGradient>
        </defs>

        {/* Wood background */}
        <rect
          x={0}
          y={0}
          width={svgSize}
          height={svgSize}
          rx={10}
          fill="#dcb35c"
          stroke="#9c7830"
          strokeWidth={2}
        />

        {/* Grid lines */}
        {Array.from({ length: boardSize }, (_, i) => {
          const offset = padding + i * cell;
          return (
            <g key={`grid-${i}`}>
              <line
                x1={padding}
                y1={offset}
                x2={padding + gridSpan}
                y2={offset}
                stroke="#3a2c12"
                strokeWidth={1.1}
              />
              <line
                x1={offset}
                y1={padding}
                x2={offset}
                y2={padding + gridSpan}
                stroke="#3a2c12"
                strokeWidth={1.1}
              />
            </g>
          );
        })}

        {/* Coordinate labels */}
        {Array.from({ length: boardSize }, (_, i) => {
          const pos = padding + i * cell;
          const colLabel = GTP_COLS[i];
          const rowLabel = String(boardSize - i);
          return (
            <g key={`coord-${i}`} fill="#5a4319" fontSize={11} fontWeight={600}>
              <text x={pos} y={16} textAnchor="middle">
                {colLabel}
              </text>
              <text x={pos} y={svgSize - 8} textAnchor="middle">
                {colLabel}
              </text>
              <text x={14} y={pos + 4} textAnchor="middle">
                {rowLabel}
              </text>
              <text x={svgSize - 14} y={pos + 4} textAnchor="middle">
                {rowLabel}
              </text>
            </g>
          );
        })}

        {/* Star points */}
        {stars.map(([r, c]) => (
          <circle
            key={`star-${r}-${c}`}
            cx={padding + c * cell}
            cy={padding + r * cell}
            r={3.5}
            fill="#3a2c12"
          />
        ))}

        {/* Intersections, stones, ko marker, hover & pending stone */}
        {displayBoard.map((rowArr, r) =>
          rowArr.map((stone, c) => {
            const cx = padding + c * cell;
            const cy = padding + r * cell;
            const coord = pointToCoord(r, c, boardSize);
            const isLast = !isViewingVariation && lastMove?.coord === coord;
            const isKo = !isViewingVariation && koPoint === coord;
            const isPending = !isViewingVariation && pendingCoord === coord;
            const inRegion = isCellInsideRegion(r, c);
            const isHoverPlay =
              hoverCoord === coord && canPlayNow && inRegion && stone === null && !isKo;
            const isHoverEdit = hoverCoord === coord && canEditNow;
            const ann = !isViewingVariation ? annotations.find((a) => a.coord === coord) : undefined;
            const varNum = variationNumbers.get(coord);
            const predStone = predictedStoneMap.get(coord);
            const ownVal = showHeatmap && heatmap ? heatmap.ownership[r * boardSize + c] : 0;
            const deadInfo = deadStoneMap.get(coord);
            const annStroke =
              ann?.color === 'red'
                ? '#e53935'
                : ann?.color === 'blue'
                  ? '#1e88e5'
                  : ann?.color === 'amber'
                    ? '#fb8c00'
                    : '#2e7d32';

            return (
              <g
                key={coord}
                onClick={() => handleCellClick(r, c)}
                onMouseDown={() => handleCellMouseDown(r, c)}
                onMouseUp={() => handleCellMouseUp(r, c)}
                onMouseEnter={() => {
                  setHoverCoord(coord);
                  if (isPointsDragMode && dragStart) {
                    setDragCurrent({ row: r, col: c });
                  }
                }}
                onMouseLeave={() => setHoverCoord(null)}
                style={{
                  cursor: isPointsDragMode
                    ? 'crosshair'
                    : isSelectionActive
                      ? 'pointer'
                      : canEditNow
                        ? 'pointer'
                        : canPlayNow && inRegion && stone === null && !isKo
                          ? 'pointer'
                          : 'default'
                }}
              >
                {/* Editor selection allowedPoints highlight */}
                {!isViewingVariation && selAllowedSet.has(coord) && (
                  <rect
                    x={cx - cell * 0.44}
                    y={cy - cell * 0.44}
                    width={cell * 0.88}
                    height={cell * 0.88}
                    rx={4}
                    fill="rgba(37, 99, 235, 0.2)"
                    stroke="#2563eb"
                    strokeWidth={1.2}
                    strokeDasharray="3 2"
                    pointerEvents="none"
                  />
                )}

                {/* Agent board_overlay highlightedPoints */}
                {!isViewingVariation && ovPointsSet.has(coord) && (
                  <rect
                    x={cx - cell * 0.42}
                    y={cy - cell * 0.42}
                    width={cell * 0.84}
                    height={cell * 0.84}
                    rx={4}
                    fill="rgba(124, 58, 237, 0.22)"
                    stroke="#7c3aed"
                    strokeWidth={1.4}
                    pointerEvents="none"
                  />
                )}

                {/* Ownership territory heatmap overlay (underneath stones) */}
                {showHeatmap && Math.abs(ownVal) >= 0.15 && (
                  <rect
                    x={cx - cell * 0.44}
                    y={cy - cell * 0.44}
                    width={cell * 0.88}
                    height={cell * 0.88}
                    rx={3}
                    fill={ownVal > 0 ? '#111827' : '#f8fafc'}
                    opacity={Math.min(0.62, Math.abs(ownVal) * 0.62)}
                    pointerEvents="none"
                  />
                )}

                {/* Dim outside local trial region */}
                {isInLocalTrial && !inRegion && (
                  <rect
                    x={cx - cell / 2}
                    y={cy - cell / 2}
                    width={cell}
                    height={cell}
                    fill="rgba(17, 24, 39, 0.38)"
                  />
                )}
                {/* Invisible click target */}
                <rect
                  x={cx - cell / 2}
                  y={cy - cell / 2}
                  width={cell}
                  height={cell}
                  fill="transparent"
                />

                {/* Ko forbidden square */}
                {isKo && stone === null && (
                  <rect
                    x={cx - stoneRadius * 0.42}
                    y={cy - stoneRadius * 0.42}
                    width={stoneRadius * 0.84}
                    height={stoneRadius * 0.84}
                    fill="none"
                    stroke="#d93025"
                    strokeWidth={2}
                  />
                )}

                {/* Hover ghost stone (play mode or study setup brush) */}
                {isHoverPlay && !isPending && !predStone && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={stoneRadius}
                    fill={activeStoneColor === 'B' ? '#111' : '#fff'}
                    opacity={0.35}
                  />
                )}
                {isHoverEdit && studyState && studyState.brush !== 'erase' && stone === null && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={stoneRadius}
                    fill={studyState.brush === 'B' ? '#111' : '#fff'}
                    opacity={0.4}
                  />
                )}
                {isHoverEdit && studyState?.brush === 'erase' && stone !== null && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={stoneRadius + 2}
                    fill="none"
                    stroke="#ef4444"
                    strokeWidth={2.5}
                    strokeDasharray="4 2"
                  />
                )}

                {/* Pending stone (first click preview in match mode) */}
                {isPending && stone === null && (
                  <g>
                    <circle
                      cx={cx}
                      cy={cy}
                      r={stoneRadius}
                      fill={activeStoneColor === 'B' ? 'url(#blackStoneGrad)' : 'url(#whiteStoneGrad)'}
                      stroke="#1a73e8"
                      strokeWidth={2.5}
                      opacity={0.88}
                    />
                    <circle
                      cx={cx}
                      cy={cy}
                      r={stoneRadius + 3}
                      fill="none"
                      stroke="#1a73e8"
                      strokeDasharray="4 3"
                      strokeWidth={1.6}
                    />
                  </g>
                )}

                {/* Committed stone */}
                {stone !== null && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={stoneRadius}
                    fill={stone === 'B' ? 'url(#blackStoneGrad)' : 'url(#whiteStoneGrad)'}
                    stroke={stone === 'B' ? '#000' : '#999'}
                    strokeWidth={1}
                    opacity={deadInfo ? 0.65 : 1}
                  />
                )}

                {/* Editor selection target group halo (amber) */}
                {!isViewingVariation && selTargetSet.has(coord) && stone !== null && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={stoneRadius + 2.5}
                    fill="none"
                    stroke="#f59e0b"
                    strokeWidth={2.6}
                    pointerEvents="none"
                  />
                )}

                {/* Editor selection assumed-safe wall halo (emerald) */}
                {!isViewingVariation && selSafeSet.has(coord) && stone !== null && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={stoneRadius + 2.5}
                    fill="none"
                    stroke="#10b981"
                    strokeWidth={2.6}
                    strokeDasharray="4 2"
                    pointerEvents="none"
                  />
                )}

                {/* Agent overlay highlightedGroupCoords halo (violet) */}
                {!isViewingVariation && ovGroupSet.has(coord) && stone !== null && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={stoneRadius + 3}
                    fill="none"
                    stroke="#7c3aed"
                    strokeWidth={2.4}
                    pointerEvents="none"
                  />
                )}

                {/* User temporary patchStone (dashed semi-transparent stone) */}
                {!isViewingVariation && stone === null && selPatchMap.has(coord) && (
                  <g pointerEvents="none">
                    <circle
                      cx={cx}
                      cy={cy}
                      r={stoneRadius * 0.92}
                      fill={selPatchMap.get(coord) === 'B' ? '#111827' : '#ffffff'}
                      stroke="#2563eb"
                      strokeWidth={2}
                      strokeDasharray="4 2"
                      opacity={0.78}
                    />
                    <text
                      x={cx}
                      y={cy + 4}
                      textAnchor="middle"
                      fontSize={Math.max(10, cell * 0.34)}
                      fontWeight={700}
                      fill={selPatchMap.get(coord) === 'B' ? '#93c5fd' : '#1d4ed8'}
                    >
                      +
                    </text>
                  </g>
                )}

                {/* Agent board_overlay ghostStone proposal (dashed semi-transparent stone) */}
                {!isViewingVariation && stone === null && ovGhostMap.has(coord) && (
                  <g pointerEvents="none">
                    <circle
                      cx={cx}
                      cy={cy}
                      r={stoneRadius * 0.92}
                      fill={ovGhostMap.get(coord) === 'B' ? '#111827' : '#ffffff'}
                      stroke="#7c3aed"
                      strokeWidth={2.2}
                      strokeDasharray="4 2"
                      opacity={0.8}
                    />
                    <text
                      x={cx}
                      y={cy + 4}
                      textAnchor="middle"
                      fontSize={Math.max(9, cell * 0.3)}
                      fontWeight={700}
                      fill={ovGhostMap.get(coord) === 'B' ? '#ddd6fe' : '#6d28d9'}
                    >
                      拟
                    </text>
                  </g>
                )}

                {/* Dead stone overlay from ownership heatmap */}
                {deadInfo && stone !== null && (
                  <g pointerEvents="none">
                    <title>{`AI 判断此子已死（归属度 ${Math.round(Math.abs(deadInfo.ownership) * 100)}%）`}</title>
                    <circle
                      cx={cx}
                      cy={cy}
                      r={stoneRadius * 0.82}
                      fill="none"
                      stroke="#ef4444"
                      strokeWidth={2}
                      strokeDasharray="3 2"
                    />
                    <line
                      x1={cx - stoneRadius * 0.42}
                      y1={cy - stoneRadius * 0.42}
                      x2={cx + stoneRadius * 0.42}
                      y2={cy + stoneRadius * 0.42}
                      stroke="#ef4444"
                      strokeWidth={2.4}
                    />
                    <line
                      x1={cx + stoneRadius * 0.42}
                      y1={cy - stoneRadius * 0.42}
                      x2={cx - stoneRadius * 0.42}
                      y2={cy + stoneRadius * 0.42}
                      stroke="#ef4444"
                      strokeWidth={2.4}
                    />
                  </g>
                )}

                {/* Last move indicator */}
                {isLast && stone !== null && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={stoneRadius * 0.36}
                    fill="none"
                    stroke={stone === 'B' ? '#fff' : '#111'}
                    strokeWidth={2}
                  />
                )}

                {/* Variation move number */}
                {varNum !== undefined && stone !== null && (
                  <text
                    x={cx}
                    y={cy + 4}
                    textAnchor="middle"
                    fontSize={Math.max(10, cell * 0.34)}
                    fontWeight={700}
                    fill={stone === 'B' ? '#fff' : '#111'}
                  >
                    {varNum}
                  </text>
                )}

                {/* Hover move prediction PV sequence overlay */}
                {predStone && (
                  <g pointerEvents="none">
                    <circle
                      cx={cx}
                      cy={cy}
                      r={stoneRadius * 0.94}
                      fill={
                        predStone.player === 'B'
                          ? 'url(#blackStoneGrad)'
                          : 'url(#whiteStoneGrad)'
                      }
                      stroke={
                        predStone.steps[0] === 1
                          ? '#0284c7'
                          : predStone.player === 'B'
                            ? '#111'
                            : '#64748b'
                      }
                      strokeWidth={predStone.steps[0] === 1 ? 2.4 : 1.2}
                      opacity={predStone.steps[0] === 1 ? 0.86 : 0.72}
                    />
                    <text
                      x={cx}
                      y={cy + Math.max(3.5, cell * 0.12)}
                      textAnchor="middle"
                      fontSize={
                        predStone.steps.length > 1
                          ? Math.max(8, cell * 0.26)
                          : Math.max(10, cell * 0.34)
                      }
                      fontWeight={700}
                      fill={predStone.player === 'B' ? '#fff' : '#0f172a'}
                    >
                      {predStone.steps.join('/')}
                    </text>
                  </g>
                )}

                {/* Agent annotation: circle / triangle / square / label */}
                {ann && ann.kind === 'circle' && (
                  <circle
                    cx={cx}
                    cy={cy}
                    r={stoneRadius * 0.65}
                    fill="none"
                    stroke={annStroke}
                    strokeWidth={2.6}
                    pointerEvents="none"
                  />
                )}
                {ann && ann.kind === 'square' && (
                  <rect
                    x={cx - stoneRadius * 0.55}
                    y={cy - stoneRadius * 0.55}
                    width={stoneRadius * 1.1}
                    height={stoneRadius * 1.1}
                    fill="none"
                    stroke={annStroke}
                    strokeWidth={2.6}
                    pointerEvents="none"
                  />
                )}
                {ann && ann.kind === 'triangle' && (
                  <polygon
                    points={`${cx},${cy - stoneRadius * 0.68} ${cx - stoneRadius * 0.62},${cy + stoneRadius * 0.52} ${cx + stoneRadius * 0.62},${cy + stoneRadius * 0.52}`}
                    fill="none"
                    stroke={annStroke}
                    strokeWidth={2.6}
                    pointerEvents="none"
                  />
                )}
                {ann && ann.kind === 'label' && (
                  <g pointerEvents="none">
                    <circle
                      cx={cx}
                      cy={cy}
                      r={stoneRadius * 0.58}
                      fill={stone === null ? '#dcb35c' : stone === 'B' ? '#111' : '#fff'}
                      stroke={annStroke}
                      strokeWidth={2}
                    />
                    <text
                      x={cx}
                      y={cy + Math.max(4, cell * 0.12)}
                      textAnchor="middle"
                      fontSize={Math.max(11, cell * 0.36)}
                      fontWeight={700}
                      fill={annStroke}
                    >
                      {ann.text ?? '●'}
                    </text>
                  </g>
                )}
              </g>
            );
          })
        )}
        {/* Highlight bounding box for local_trial / preview / drag selection */}
        {boxToRender && (
          <rect
            x={padding + Math.min(boxToRender.minCol, boxToRender.maxCol) * cell - cell / 2}
            y={padding + Math.min(boxToRender.minRow, boxToRender.maxRow) * cell - cell / 2}
            width={(Math.abs(boxToRender.maxCol - boxToRender.minCol) + 1) * cell}
            height={(Math.abs(boxToRender.maxRow - boxToRender.minRow) + 1) * cell}
            fill={draftDragRegion ? 'rgba(37, 99, 235, 0.12)' : 'none'}
            stroke={draftDragRegion ? '#2563eb' : '#f59e0b'}
            strokeWidth={3}
            strokeDasharray="6 4"
            pointerEvents="none"
          />
        )}
      </svg>

      {pendingCoord && canPlayNow && (
        <div className="pending-hint">
          已选点 <strong>{pendingCoord}</strong> — 原地再点一次（或按 Enter / 点确认）正式落子
          <button className="btn btn-primary btn-xs" onClick={() => onConfirmMove(pendingCoord)}>
            确认落子
          </button>
          <button className="btn btn-xs" onClick={() => onPendingChange(null)}>
            取消
          </button>
        </div>
      )}
    </div>
  );
};
