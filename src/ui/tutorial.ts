import type { Game, MapData } from '../game/types';

/**
 * 初心者向けチュートリアル。
 * 10×10ヘックスの仮想マップ(128×128のうち中央だけ地形、他は fill)で、
 * 実際にユニットを生産・移動・攻撃しながら進める。
 * 説明は WhiteCUL の立ち絵と吹き出しで行い、VOICEVOX が接続されていれば
 * 読み上げも行う(接続が無くても吹き出しだけで進められる)。
 * 敵ユニットは行動しない(ターン終了してもCPUは動かない。main.ts 側で処理)。
 */

// 仮想マップの配置(col,row)。10×10 は col 59〜68、row 59〜68
export const TUTORIAL_LAYOUT = {
  pCapital: [60, 64] as const,
  airport: [60, 62] as const,
  town: [64, 64] as const,
  eCapital: [68, 64] as const,
  enemyTank: [63, 62] as const,
  enemySam: [63, 66] as const,
  enemyJet: [64, 61] as const,
};

const idOf = (col: number, row: number): number => row * 128 + col + 1;

/** チュートリアル用仮想マップを作る */
export function tutorialMap(): MapData {
  const hexes: MapData['hexes'] = [];
  for (let row = 0; row < 128; row++) {
    for (let col = 0; col < 128; col++) {
      const inside = col >= 59 && col <= 68 && row >= 59 && row <= 68;
      let terrain = inside ? 'plain' : 'fill';
      if (inside && ((col === 59 && row === 59) || (col === 68 && row === 68))) terrain = 'forest';
      if (inside && col === 68 && row === 59) terrain = 'mountain';
      hexes.push({
        id: idOf(col, row), col, row,
        center_x: col * 1000, center_y: row * 1000,
        terrain, road_score: 0, river_score: 0,
      });
    }
  }
  return {
    name: 'チュートリアル',
    citys: { p: '味方首都', e: '敵首都' },
    gold: { p: 5000, e: 0 },
    units: [
      { side: 'e', type: 'ground_tank', col: TUTORIAL_LAYOUT.enemyTank[0], row: TUTORIAL_LAYOUT.enemyTank[1] },
      { side: 'e', type: 'ground_sam', col: TUTORIAL_LAYOUT.enemySam[0], row: TUTORIAL_LAYOUT.enemySam[1] },
      { side: 'e', type: 'air_jet', col: TUTORIAL_LAYOUT.enemyJet[0], row: TUTORIAL_LAYOUT.enemyJet[1] },
    ],
    settings: { hex_diameter_km: 3 },
    hexes,
    roads: [],
    rivers: [],
    towns: [
      { jiscode: 'tutorial-p', name: '味方首都', population: 100000, hex_id: idOf(...TUTORIAL_LAYOUT.pCapital) },
      { jiscode: 'tutorial-town', name: '中間の町', population: 50000, hex_id: idOf(...TUTORIAL_LAYOUT.town) },
      { jiscode: 'tutorial-e', name: '敵首都', population: 100000, hex_id: idOf(...TUTORIAL_LAYOUT.eCapital) },
    ],
    airports: [{ name: '味方空港', hex_id: idOf(...TUTORIAL_LAYOUT.airport) }],
    ports: [],
  };
}

export interface TutorialStep {
  /** WhiteCUL のセリフ(吹き出し＋読み上げ) */
  text: string;
  /** true なら「次へ」ボタンで進む説明ステップ。false は盤面の操作で進む */
  info?: boolean;
  /** 操作ステップの完了判定 */
  done?: (g: Game) => boolean;
}

const has = (g: Game, kind: string): boolean =>
  g.units.some((u) => u.side === 'p' && u.kind === kind && u.hp > 0);
const enemyDamaged = (g: Game, kind: string): boolean =>
  g.units.some((u) => u.side === 'e' && u.kind === kind && u.hp < g.defs[kind].hp);
const townOwner = (g: Game, name: string) => g.towns.find((t) => t.name === name)?.owner;

export function tutorialSteps(): TutorialStep[] {
  let turnAtStep = 0;
  const nextTurn = (g: Game): boolean => {
    if (turnAtStep === 0) turnAtStep = g.turn;
    return g.turn > turnAtStep;
  };
  const resetTurnMark = (): void => { turnAtStep = 0; };
  return [
    {
      info: true,
      text: 'ヘックス戦記へようこそ! ぼく、WhiteCULが案内するよ。ここは練習用の小さなマップ。左が味方首都、右が敵首都だよ。まずはユニットを生産して、3すくみの基本を覚えよう。',
    },
    {
      text: '戦闘機は戦車に強いんだ。味方空港のヘックスをクリックして、右ペインから「戦闘機」を生産してみて。戦闘機は空港でしか生産できないよ。',
      done: (g) => has(g, 'air_jet'),
    },
    {
      text: '生産したユニットはそのターンは動けないんだ。下ペインの「ターン終了」を押して、次のターンにしよう。チュートリアルでは敵は動かないから安心してね。',
      done: (g) => { const d = nextTurn(g); if (d) resetTurnMark(); return d; },
    },
    {
      text: '戦闘機をクリックして、敵の戦車の隣まで移動し、戦車をクリックして攻撃してみて。攻撃の確認が出たら「アニメーション」を押すと戦闘画面が見られるよ。戦闘機のミサイルは戦車に1.5倍のダメージだよ。',
      done: (g) => enemyDamaged(g, 'ground_tank'),
    },
    {
      info: true,
      text: 'いいね! 戦闘機は戦車に強い。でも対空ミサイルには弱いんだ。次は戦車を作ろう。戦車は対空ミサイルに強いよ。',
    },
    {
      text: '味方首都か、その隣のヘックスをクリックして、右ペインから「戦車」を生産してみて。',
      done: (g) => has(g, 'ground_tank'),
    },
    {
      text: '「ターン終了」を押して、次のターンにしよう。',
      done: (g) => { const d = nextTurn(g); if (d) resetTurnMark(); return d; },
    },
    {
      text: '戦車を敵の対空ミサイルの隣まで移動して、攻撃してみて。戦車の主砲は対空ミサイルに1.5倍だよ。',
      done: (g) => enemyDamaged(g, 'ground_sam'),
    },
    {
      info: true,
      text: 'その調子! 戦車は対空ミサイルに強い。最後は対空ミサイルを作ろう。対空ミサイルは戦闘機に強いんだ。これで「戦闘機→戦車→対空ミサイル→戦闘機」の3すくみが揃うよ。',
    },
    {
      text: '味方首都か、その隣のヘックスから「対空ミサイル」を生産してみて。',
      done: (g) => has(g, 'ground_sam'),
    },
    {
      text: '「ターン終了」を押して、次のターンにしよう。',
      done: (g) => { const d = nextTurn(g); if (d) resetTurnMark(); return d; },
    },
    {
      text: '対空ミサイルをクリックして、敵の戦闘機が射程(2〜5ヘックス)に入る位置から攻撃してみて。隣接すると撃てないから注意してね。対空ミサイルは航空機に1.8倍だよ。',
      done: (g) => enemyDamaged(g, 'air_jet'),
    },
    {
      info: true,
      text: '3すくみはバッチリだね! 次は都市の占領だよ。占領できるのは歩兵だけ。トラックに乗せると速く運べるんだ。',
    },
    {
      text: '味方首都か、その隣のヘックスから「トラック」と「歩兵」を1台ずつ生産してみて。生産できるヘックスは首都とその隣だよ。',
      done: (g) => has(g, 'ground_truck') && has(g, 'ground_infantry'),
    },
    {
      text: '「ターン終了」を押して、次のターンにしよう。',
      done: (g) => { const d = nextTurn(g); if (d) resetTurnMark(); return d; },
    },
    {
      text: '歩兵をクリックして、トラックのいるヘックスをクリックすると搭乗できるよ。移動範囲内にトラックがいないときは、先に歩兵をトラックの隣まで移動させてね。',
      done: (g) => g.units.some((u) => u.side === 'p' && u.kind === 'ground_infantry' && u.carriedBy),
    },
    {
      text: 'トラックをクリックして「中間の町」の隣まで移動し、町のヘックスをクリックして歩兵を降車させてみて。降車した歩兵が町に乗れば占領できるよ。ターンが足りなければ「ターン終了」で進めてね。',
      done: (g) => townOwner(g, '中間の町') === 'p',
    },
    {
      info: true,
      text: '中間の町を占領できたね! 占領した都市からは毎ターン収入が入るよ。最後に、同じように歩兵を運んで敵首都を占領しよう。首都を取れば勝ちだよ。',
    },
    {
      text: '歩兵をもう一度トラックに乗せて運ぶか、歩いて敵首都まで行って占領してみて。敵首都のヘックスに歩兵が乗ればクリアだよ。',
      done: (g) => townOwner(g, '敵首都') === 'p' || g.over,
    },
    {
      info: true,
      text: '敵首都を占領、クリアだよ! 生産・移動・攻撃・3すくみ・搭乗・降車・占領、これが基本の流れだよ。本編では都市を増やして収入を伸ばし、CPUと戦ってね。お疲れさま!',
    },
  ];
}

/** チュートリアルの案内パネル(WhiteCUL立ち絵＋吹き出し)。index.html の要素を使う */
export interface TutorialPanel {
  show(text: string, info: boolean): void;
  hide(): void;
}

export function createTutorialPanel(handlers: {
  onNext: () => void;
  onExit: () => void;
}): TutorialPanel {
  const box = document.getElementById('tutorial-panel');
  const bubble = document.getElementById('tutorial-bubble');
  const nextBtn = document.getElementById('tutorial-next') as HTMLButtonElement | null;
  const exitBtn = document.getElementById('tutorial-exit') as HTMLButtonElement | null;
  if (nextBtn) nextBtn.onclick = () => handlers.onNext();
  if (exitBtn) exitBtn.onclick = () => handlers.onExit();
  return {
    show(text, info) {
      if (!box || !bubble) return;
      bubble.textContent = text;
      if (nextBtn) nextBtn.hidden = !info;
      box.hidden = false;
    },
    hide() {
      if (box) box.hidden = true;
    },
  };
}
