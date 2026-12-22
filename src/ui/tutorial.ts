import type { Game, MapData, Tile, Unit } from '../game/types';
import { tileAt, unitAt } from '../game/state';
import { boardUnit, confirmUnit, disembarkUnit, moveUnit, produce } from '../game/rules';
import { fromOffset } from '../game/hex';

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
  /** 表示時に選択してカーソル(カメラ)を合わせる味方ユニット種別 */
  focusKind?: string;
  /** 表示時に選択してカーソル(カメラ)を合わせるヘックス(col,row) */
  focusHex?: readonly [number, number];
  /** 対空ミサイル攻撃ステップ用: 敵戦闘機が居なければ射程内に出現させる */
  ensureEnemyJet?: boolean;
  /** 戦車実演用: 敵対空ミサイルが居なければ所定位置に出現させる */
  ensureEnemySam?: boolean;
  /** 首都周辺で空いている生産ヘックスにカーソルを合わせる */
  focusProduceHex?: boolean;
  /** この種別のユニットが目的を果たさず行動済みになったら、ツッコミ+自動ターン終了で回復する */
  watchKinds?: string[];
  /** 説明ステップ表示時に自動で実行する実演(生産・移動・攻撃など) */
  auto?: (g: Game, hooks: {
    refresh: () => void;
    /** 攻撃ダイアログ(OK/アニメーション)を出してから攻撃する */
    attackWithDialog: (attacker: Unit, defender: Unit) => Promise<void>;
  }) => Promise<void>;
}

const has = (g: Game, kind: string): boolean =>
  g.units.some((u) => u.side === 'p' && u.kind === kind && u.hp > 0);
/**
 * 対象の敵が「このステップ開始時点より」ダメージを受けたら完了。
 * 以前のステップで既に傷ついていても、表示直後に誤って進まないようにする。
 */
const enemyDamagedFromNow = (kind: string): ((g: Game) => boolean) => {
  let baseline: number | null = null;
  return (g: Game): boolean => {
    const u = g.units.find((x) => x.side === 'e' && x.kind === kind);
    if (!u) return baseline !== null;
    if (baseline === null) baseline = u.hp;
    return u.hp < baseline;
  };
};

export function tutorialSteps(): TutorialStep[] {
  const tile = (g: Game, col: number, row: number): Tile | undefined =>
    tileAt(g, fromOffset(col, row));
  const findP = (g: Game, kind: string): Unit | undefined =>
    g.units.find((u) => u.side === 'p' && u.kind === kind && u.hp > 0);
  const findE = (g: Game, kind: string): Unit | undefined =>
    g.units.find((u) => u.side === 'e' && u.kind === kind && u.hp > 0);
  /** 首都とその隣接で空いている生産ヘックスを探して生産し、すぐ行動可能にする */
  const autoProduce = (g: Game, kind: string): Unit | undefined => {
    const [cc, cr] = TUTORIAL_LAYOUT.pCapital;
    const spots: Array<[number, number]> = [
      [cc, cr], [cc + 1, cr], [cc, cr + 1], [cc - 1, cr], [cc, cr - 1],
      [cc + 1, cr - 1], [cc - 1, cr + 1],
    ];
    for (const [c, r] of spots) {
      const t = tile(g, c, r);
      if (!t || unitAt(g, t)) continue;
      if (produce(g, 'p', kind, t, true)) {
        const u = g.units[g.units.length - 1];
        u.moved = false;
        u.acted = false;
        return u;
      }
    }
    return undefined;
  };
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
  return [
    {
      info: true,
      text: 'ヘックス戦記へようこそ! ぼく、WhiteCULが案内するよ。ここは練習用の小さなマップ。左が味方首都、右が敵首都だよ。まずはユニットを生産して、3すくみの基本を覚えよう。',
    },
    {
      focusHex: TUTORIAL_LAYOUT.airport,
      text: '戦闘機は戦車に強いんだ。味方空港のヘックスをクリックして、右ペインから「戦闘機」を生産してみて。戦闘機は空港でしか生産できないよ。',
      done: (g) => has(g, 'air_jet'),
    },
    {
      text: '生産したユニットはそのターンは動けないんだ。下ペインの「ターン終了」を1回押して、次のターンにしよう。チュートリアルでは敵は動かないから安心してね。',
      done: (g) => g.turn >= 2,
    },
    {
      focusKind: 'air_jet',
      text: '戦闘機をクリックして、敵の戦車の隣まで移動し、戦車をクリックして攻撃してみて。攻撃の確認が出たら「アニメーション」を押すと戦闘画面が見られるよ。戦闘機のミサイルは戦車に1.5倍のダメージだよ。',
      watchKinds: ['air_jet'],
      done: enemyDamagedFromNow('ground_tank'),
    },
    {
      info: true,
      text: 'いいね! 戦闘機は戦車に強い。でも対空ミサイルには弱いんだ。次は戦車の出番だよ。',
    },
    {
      info: true,
      text: '戦車を生産するね。',
      auto: async (g, hooks) => {
        const u = autoProduce(g, 'ground_tank');
        if (u) g.selected = u;
        hooks.refresh();
      },
    },
    {
      info: true,
      ensureEnemySam: true,
      text: '戦車の主砲は対空ミサイルに1.5倍だよ。敵の対空ミサイルの前まで移動して、攻撃するね。攻撃ダイアログが出たら「OK」か「アニメーション」を選んでね。',
      auto: async (g, hooks) => {
        const u = findP(g, 'ground_tank');
        const target = findE(g, 'ground_sam');
        const t = tile(g, 62, 66);
        if (!u || !target || !t) return;
        g.selected = u;
        hooks.refresh();
        await sleep(1100);
        if (!unitAt(g, t)) moveUnit(g, u, t, 0);
        hooks.refresh();
        await sleep(1100);
        u.moved = false;
        await hooks.attackWithDialog(u, target);
        hooks.refresh();
      },
    },
    {
      focusHex: TUTORIAL_LAYOUT.pCapital,
      focusProduceHex: true,
      text: '戦車は対空ミサイルに強いんだ。最後は対空ミサイルだよ。味方首都か、その隣のヘックスから「対空ミサイル」を生産してみて。',
      done: (g) => has(g, 'ground_sam'),
    },
    {
      info: true,
      text: '生産した対空ミサイルが動けるよう、ターンを進めておくね。対空ミサイルは航空機に1.8倍だよ。',
      auto: async (g, hooks) => {
        g.turn++;
        for (const u of g.units) if (u.side === 'p') { u.moved = false; u.acted = false; }
        hooks.refresh();
      },
    },
    {
      focusKind: 'ground_sam',
      ensureEnemyJet: true,
      text: '対空ミサイルをクリックして、敵の戦闘機が射程(2〜5ヘックス)に入る位置から攻撃してみて。隣接すると撃てないから注意してね。これで「戦闘機→戦車→対空ミサイル→戦闘機」の3すくみが揃うよ。',
      watchKinds: ['ground_sam'],
      done: enemyDamagedFromNow('air_jet'),
    },
    {
      info: true,
      text: '3すくみはバッチリだね! 次は都市の占領だよ。占領できるのは歩兵だけ。トラックと歩兵を生産するから、ここからは自分で運んでみてね。',
      auto: async (g, hooks) => {
        const refresh = hooks.refresh;
        autoProduce(g, 'ground_truck');
        refresh();
        await sleep(700);
        autoProduce(g, 'ground_infantry');
        refresh();
      },
    },
    {
      focusKind: 'ground_infantry',
      watchKinds: ['ground_truck', 'ground_infantry'],
      text: '歩兵をクリックしてトラックのヘックスをクリックすると搭乗できるよ。トラックを「中間の町」の隣まで移動して、町のヘックスをクリックして歩兵を降車させ、占領してみて。',
      done: (g) => g.towns.find((t) => t.name === '中間の町')?.owner === 'p',
    },
    {
      info: true,
      text: '中間の町を占領できたね! 占領した都市からは毎ターン収入が入るよ。最後に、歩兵をもう一度トラックに乗せて敵首都まで運び、占領するね。首都を取れば勝ちだよ。',
      auto: async (g, hooks) => {
        const refresh = hooks.refresh;
        const truck = findP(g, 'ground_truck');
        const inf = findP(g, 'ground_infantry');
        if (!truck || !inf) return;
        inf.moved = false;
        inf.acted = false;
        truck.moved = false;
        truck.acted = false;
        boardUnit(g, inf, truck, 0);
        refresh();
        await sleep(1100);
        const near = tile(g, 67, 64);
        if (near && !unitAt(g, near)) moveUnit(g, truck, near, 0);
        refresh();
        await sleep(1100);
        const cap = tile(g, ...TUTORIAL_LAYOUT.eCapital);
        if (cap && disembarkUnit(g, truck, cap, inf)) confirmUnit(g, inf);
        refresh();
      },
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
