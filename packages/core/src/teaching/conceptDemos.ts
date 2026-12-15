import type {
  BoardAnnotation,
  BoardSize,
  InitialStone,
  MoveCoord,
  StoneColor
} from '@katago-coach/shared';

export interface ConceptDemoTemplate {
  id: string;
  title: string;
  category: '规则基础' | '基本吃子' | '死活基础';
  summary: string;
  explanation: string;
  boardSize: BoardSize;
  initialStones: InitialStone[];
  initialPlayer: StoneColor;
  annotations: BoardAnnotation[];
  demoTitle: string;
  demoMoves: MoveCoord[];
}

export const CONCEPT_DEMOS: readonly ConceptDemoTemplate[] = [
  {
    id: 'liberties',
    title: '气与提子',
    category: '规则基础',
    summary: '围棋中棋子紧邻的空白交叉点叫“气”；气数为 0 时整块棋会被提掉。',
    explanation:
      '中央黑子 E5 原本有上下左右 4 口气，现在已被白棋占住 3 口，只剩 E4 最后一口气。白棋落子 E4 堵住最后一口气，黑子就会被提掉。',
    boardSize: 9,
    initialStones: [
      { player: 'B', coord: 'E5' },
      { player: 'W', coord: 'D5' },
      { player: 'W', coord: 'E6' },
      { player: 'W', coord: 'F5' }
    ],
    initialPlayer: 'W',
    annotations: [
      { coord: 'E5', kind: 'circle', color: 'red' },
      { coord: 'E4', kind: 'label', color: 'green', text: '气' }
    ],
    demoTitle: '白 E4 紧最后一口气提子',
    demoMoves: ['E4']
  },
  {
    id: 'atari',
    title: '打吃与长出逃跑',
    category: '规则基础',
    summary: '把对方逼到只剩 1 口气叫“打吃”；被叫吃时向外长出一手可迅速增加气数。',
    explanation:
      '黑子 E5 只剩 E4 一口气（处于被打吃状态）。轮到黑棋时，往空旷方向 E4 长出，相连后的两颗黑子立刻增加到 3 口气，化险为夷。',
    boardSize: 9,
    initialStones: [
      { player: 'B', coord: 'E5' },
      { player: 'W', coord: 'D5' },
      { player: 'W', coord: 'E6' },
      { player: 'W', coord: 'F5' }
    ],
    initialPlayer: 'B',
    annotations: [
      { coord: 'E5', kind: 'circle', color: 'amber' },
      { coord: 'E4', kind: 'circle', color: 'green' }
    ],
    demoTitle: '黑 E4 长出增气逃生',
    demoMoves: ['E4', 'D4', 'F4']
  },
  {
    id: 'tiger_mouth',
    title: '虎口（禁入陷阱）',
    category: '规则基础',
    summary: '三颗己方棋子围出一个开口像老虎嘴的形状叫“虎口”，对方盲目冲入会被直接提吃。',
    explanation:
      '黑棋 D5、E6、F5 构成经典“虎口”，开口在 E5。白棋若强行冲入 E5，自身立刻只剩 E4 一口气，黑棋在 E4 轻轻一提就将其吃掉。',
    boardSize: 9,
    initialStones: [
      { player: 'B', coord: 'D5' },
      { player: 'B', coord: 'E6' },
      { player: 'B', coord: 'F5' }
    ],
    initialPlayer: 'W',
    annotations: [
      { coord: 'E5', kind: 'triangle', color: 'red' },
      { coord: 'E4', kind: 'circle', color: 'green' }
    ],
    demoTitle: '白冲入虎口被黑 E4 提吃',
    demoMoves: ['E5', 'E4']
  },
  {
    id: 'simple_ko',
    title: '简单打劫',
    category: '规则基础',
    summary: '双方反复提吃同一颗单子会造成局面无限循环，规则禁止立刻回提，必须先在别处找劫材。',
    explanation:
      '白棋先下 E5 提掉黑 F5 后，黑棋不能立刻在 F5 回提（打劫禁着）。黑棋必须先在别处（如 B2）制造威胁逼白棋应对，下一手才能回提 F5。',
    boardSize: 9,
    initialStones: [
      { player: 'B', coord: 'D5' },
      { player: 'B', coord: 'E6' },
      { player: 'B', coord: 'E4' },
      { player: 'B', coord: 'F5' },
      { player: 'W', coord: 'F6' },
      { player: 'W', coord: 'F4' },
      { player: 'W', coord: 'G5' }
    ],
    initialPlayer: 'W',
    annotations: [
      { coord: 'E5', kind: 'circle', color: 'green' },
      { coord: 'F5', kind: 'square', color: 'red' }
    ],
    demoTitle: '白提劫 → 黑寻劫材 → 黑回提',
    demoMoves: ['E5', 'B2', 'B3', 'F5']
  },
  {
    id: 'true_vs_false_eye',
    title: '真眼与假眼',
    category: '死活基础',
    summary: '拥有两只独立真眼的棋块永远无法被提吃；假眼因外围棋子被割裂，最终会被对方直接提光。',
    explanation:
      '左上角黑棋拥有 A9、C9 两只真眼，白棋无论点哪边都是自杀禁着，黑棋净活；而右上角 H9 是假眼（G9 被白棋割断），白棋一招 H9 就能同时提光所有右上黑子！',
    boardSize: 9,
    initialStones: [
      // Top-left: Black alive with two true eyes (A9, C9)
      { player: 'B', coord: 'A8' },
      { player: 'B', coord: 'B8' },
      { player: 'B', coord: 'B9' },
      { player: 'B', coord: 'C8' },
      { player: 'B', coord: 'D8' },
      { player: 'B', coord: 'D9' },
      { player: 'W', coord: 'A7' },
      { player: 'W', coord: 'B7' },
      { player: 'W', coord: 'C7' },
      { player: 'W', coord: 'D7' },
      { player: 'W', coord: 'E8' },
      { player: 'W', coord: 'E9' },
      // Top-right: Black dead with false eye at H9
      { player: 'B', coord: 'G9' },
      { player: 'B', coord: 'H8' },
      { player: 'B', coord: 'J8' },
      { player: 'B', coord: 'J9' },
      { player: 'W', coord: 'F9' },
      { player: 'W', coord: 'G8' },
      { player: 'W', coord: 'H7' },
      { player: 'W', coord: 'J7' }
    ],
    initialPlayer: 'W',
    annotations: [
      { coord: 'A9', kind: 'label', color: 'green', text: '真' },
      { coord: 'C9', kind: 'label', color: 'green', text: '真' },
      { coord: 'H9', kind: 'label', color: 'red', text: '假' }
    ],
    demoTitle: '白 H9 直接破掉右上角假眼并提子',
    demoMoves: ['H9']
  },
  {
    id: 'ladder',
    title: '征子（扭羊头）',
    category: '基本吃子',
    summary: '连续从左右两侧交替打吃，把对方一路赶向棋盘边缘吃掉的经典吃子手筋。',
    explanation:
      '黑棋从 D3 打吃开始，白棋每次长出都只剩 2 口气，黑棋步步紧逼交替叫吃（D3 → C5 → E4 → D6），直到把白棋赶到棋盘边线全部吃掉。使用征子前要先看斜前方有没有对方的“引征子”。',
    boardSize: 9,
    initialStones: [
      { player: 'W', coord: 'C3' },
      { player: 'B', coord: 'B3' },
      { player: 'B', coord: 'C2' },
      { player: 'B', coord: 'B4' }
    ],
    initialPlayer: 'B',
    annotations: [
      { coord: 'C3', kind: 'circle', color: 'red' },
      { coord: 'D3', kind: 'circle', color: 'green' }
    ],
    demoTitle: '黑 D3 启动征子一路追击',
    demoMoves: ['D3', 'C4', 'C5', 'D4', 'E4', 'D5', 'D6', 'E5']
  },
  {
    id: 'net',
    title: '枷吃（关门吃）',
    category: '基本吃子',
    summary: '不直接紧气打吃，而是隔一路虚罩在对方逃跑出口，让对方无论往哪冲都被封死。',
    explanation:
      '面对逃跑的白子 E5，黑棋在 F6 轻轻一罩（枷吃）。白棋冲 E6 就被 E7 挡住，冲 F5 就被 F4 挡住，左右两条路全被封死。',
    boardSize: 9,
    initialStones: [
      { player: 'W', coord: 'E5' },
      { player: 'B', coord: 'D5' },
      { player: 'B', coord: 'D6' },
      { player: 'B', coord: 'E4' },
      { player: 'B', coord: 'G5' }
    ],
    initialPlayer: 'B',
    annotations: [
      { coord: 'E5', kind: 'circle', color: 'red' },
      { coord: 'F6', kind: 'circle', color: 'green' }
    ],
    demoTitle: '黑 F6 枷吃，白冲 E6 仍被全歼',
    demoMoves: ['F6', 'E6', 'E7', 'F5', 'F4']
  },
  {
    id: 'snapback',
    title: '倒扑',
    category: '基本吃子',
    summary: '主动往对方虎口送吃一子，诱使对方提吃后自身只剩 1 口气，再立刻反提整块棋。',
    explanation:
      '白棋 A8、B8、C8、C9 只剩 A9、B9 两口气。黑棋在 B9 主动“扑”进去送吃一子；白棋在 A9 提掉这颗黑子后，整块五颗白子反而只剩 B9 一口气，黑棋立刻在 B9 倒提全部白子！',
    boardSize: 9,
    initialStones: [
      { player: 'W', coord: 'A8' },
      { player: 'W', coord: 'B8' },
      { player: 'W', coord: 'C8' },
      { player: 'W', coord: 'C9' },
      { player: 'B', coord: 'A7' },
      { player: 'B', coord: 'B7' },
      { player: 'B', coord: 'C7' },
      { player: 'B', coord: 'D8' },
      { player: 'B', coord: 'D9' }
    ],
    initialPlayer: 'B',
    annotations: [
      { coord: 'B9', kind: 'circle', color: 'green' },
      { coord: 'A9', kind: 'triangle', color: 'amber' }
    ],
    demoTitle: '黑 B9 倒扑 → 白 A9 提 → 黑 B9 反提五子',
    demoMoves: ['B9', 'A9', 'B9']
  },
  {
    id: 'connect_and_die',
    title: '接不归',
    category: '基本吃子',
    summary: '打吃对方后，对方就算粘上也会立刻落入只剩 1 口气的陷阱，接上反而整块被吃。',
    explanation:
      '黑棋在 E8 打吃白子 E9。白棋若想在 D9 粘上救回 E9，连成一片的四颗白子整体只剩 D8 最后一口气，黑棋在 D8 轻松一提全部吃光！',
    boardSize: 9,
    initialStones: [
      { player: 'W', coord: 'C9' },
      { player: 'W', coord: 'C8' },
      { player: 'W', coord: 'E9' },
      { player: 'B', coord: 'B9' },
      { player: 'B', coord: 'B8' },
      { player: 'B', coord: 'C7' },
      { player: 'B', coord: 'D7' },
      { player: 'B', coord: 'E7' },
      { player: 'B', coord: 'F8' },
      { player: 'B', coord: 'F9' }
    ],
    initialPlayer: 'B',
    annotations: [
      { coord: 'E8', kind: 'circle', color: 'green' },
      { coord: 'D9', kind: 'triangle', color: 'red' }
    ],
    demoTitle: '黑 E8 打吃 → 白 D9 强粘 → 黑 D8 全吃',
    demoMoves: ['E8', 'D9', 'D8']
  },
  {
    id: 'seki',
    title: '双活（Seki）',
    category: '死活基础',
    summary: '双方都没有两只眼，但共享两口公气，谁先紧气谁就会先被提吃，因此双方和平共存。',
    explanation:
      '上方黑棋 D9/E9 与下方白棋 D7/E7 共享 D8、E8 两口公气。谁要是忍不住先走 D8，自身就会只剩 E8 一口气被对方反提——这就是经典“双活”。',
    boardSize: 9,
    initialStones: [
      { player: 'B', coord: 'D9' },
      { player: 'B', coord: 'E9' },
      { player: 'W', coord: 'D7' },
      { player: 'W', coord: 'E7' },
      { player: 'W', coord: 'C9' },
      { player: 'W', coord: 'C8' },
      { player: 'W', coord: 'F9' },
      { player: 'W', coord: 'F8' },
      { player: 'B', coord: 'C7' },
      { player: 'B', coord: 'D6' },
      { player: 'B', coord: 'E6' },
      { player: 'B', coord: 'F7' }
    ],
    initialPlayer: 'B',
    annotations: [
      { coord: 'D8', kind: 'label', color: 'amber', text: '公' },
      { coord: 'E8', kind: 'label', color: 'amber', text: '公' }
    ],
    demoTitle: '反面教材：黑若强行在 D8 紧气，反被白 E8 提光',
    demoMoves: ['D8', 'E8']
  }
];

export function listConceptDemos(): Array<{
  id: string;
  title: string;
  category: ConceptDemoTemplate['category'];
  summary: string;
}> {
  return CONCEPT_DEMOS.map(({ id, title, category, summary }) => ({
    id,
    title,
    category,
    summary
  }));
}

export function getConceptDemoById(id: string): ConceptDemoTemplate | null {
  const key = id.trim().toLowerCase();
  return (
    CONCEPT_DEMOS.find(
      (c) => c.id.toLowerCase() === key || c.title.toLowerCase() === key
    ) ?? null
  );
}
