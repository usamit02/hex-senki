import Phaser from 'phaser';
import { fromPixel, key, toPixel } from '../game/hex';
import { inRange } from '../game/rules';
import { producibleHexKeys, townAt, unitAt } from '../game/state';
import { getTheme } from '../game/themes';
import type { Cube, Game, Tile, Unit } from '../game/types';

/**
 * 要件2: 描画は Phaser(メインスレッド)にアップグレード。
 * - マップ全面表示、ホイールでマウス位置中心の拡大/縮小、ドラッグでスクロール
 * - 要件4: 道路・河川は編集アプリと同じ接続パターン(中心→辺の中点→中心の折れ線)
 * - 要件5: 都市は hex.json towns をヘックス中央にアイコン表示
 */

export const HEX_SIZE = 30;

export interface BoardCallbacks {
  onHexClick(c: Cube, screen: { x: number; y: number }): void;
  onHexRightClick(c: Cube | null, screen: { x: number; y: number }): void;
  /** ホバー中のヘックス(マップ外・ドラッグ開始・画面外では null) */
  onHexHover(c: Cube | null, screen: { x: number; y: number }): void;
  /** start 後の最初の描画が終わったとき(読み込み中表示を消すため) */
  onBoardReady?(): void;
}

/** 3Dモデル表示用: ユニットの画面(CSSピクセル)位置と大きさ */
export interface UnitView {
  unit: import('../game/types').Unit;
  x: number;
  y: number;
  /** ヘックス半径の画面ピクセル */
  size: number;
}

let modelsActive = false;
/** 読み込み済みモデルのキー(`${model}:${side}`)。駒ごとに3D表示できるか判定する */
export const loadedModelKeys = new Set<string>();
/** 3Dモデル層(render3d.ts)が使えるようになったら true にする。false の間は2Dの駒を描く */
export function setModelsActive(v: boolean): void {
  modelsActive = v;
}
export function getModelsActive(): boolean {
  return modelsActive;
}

/** 現在のカメラで全ユニットの画面位置を返す(3Dモデル層が毎フレーム使う) */
/** 現在の攻撃対象(選択中ユニットが攻撃できる敵)。赤枠・ガンサイト・対象の回転で共通に使う */
export function getAttackTargets(g: Game): Unit[] {
  const sel = g.selected;
  if (!sel || sel.acted) return [];
  return g.units.filter((d) => d.hp > 0 && d.side === 'e' && inRange(g, sel, d));
}

export function getUnitViews(g: Game): UnitView[] {
  return boardBridge.scene?.unitViews(g) ?? [];
}

export interface Renderer {
  start(g: Game, cb: BoardCallbacks): void;
  draw(g: Game): void;
  fitView(): void;
  /** 交戦アニメーション(両ユニットの中間に数秒表示) */
  playBattleFx(a: Cube, d: Cube): void;
  /** 全滅時の爆発アニメーション */
  playExplosion(at: Cube): void;
  /** 占領時の旗立てアニメーション */
  playCaptureFx(at: Cube, side: 'p' | 'e'): void;
  /** メイン画面の表示範囲(ワールド座標) */
  getViewport(): { x: number; y: number; w: number; h: number } | null;
  /** ワールド座標の中心へスクロールする(ミニマップ用) */
  centerOnWorld(x: number, y: number): void;
  /** カメラのスクロール・ズームが変わったときに呼ばれるコールバック(全体図の枠の追随用) */
  setCameraMoveHandler(cb: () => void): void;
  /** 生産可能ヘックスの点滅ハイライトの ON/OFF(右ペインの開閉に連動) */
  setProducePulse(on: boolean): void;
  /** 左右ペインの開閉に合わせて表示範囲をずらす(ペインの実幅 px、閉じている側は 0) */
  setPaneInsets(leftPx: number, rightPx: number): void;
  /** 指定ヘックスを画面中央に表示する(拡大縮小は変えない) */
  centerOnTile(at: Cube): void;
  /** 指定ヘックスが現在の表示範囲内にあるか */
  isVisible(at: Cube): boolean;
  /** ユニットを画面中央に寄せる(部隊表用) */
  focusOn(u: Unit): void;
  worldSize(): { x: number; y: number; w: number; h: number };
}

const NEUTRAL = 0x8a8a8a;

const hexToInt = (css: string): number => parseInt(css.slice(1), 16);

/** rgba(...) を #rrggbb に寄せる(タイル模様色用) */
function stripAlpha(css: string): string {
  const m = css.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (m) {
    const to = (n: string) => Number(n).toString(16).padStart(2, '0');
    return `#${to(m[1])}${to(m[2])}${to(m[3])}`;
  }
  return css;
}

function hexCorners(x: number, y: number, size: number, k = 1): Phaser.Types.Math.Vector2Like[] {
  const pts: Phaser.Types.Math.Vector2Like[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 180) * (60 * i);
    pts.push({ x: x + size * k * Math.cos(a), y: y + size * k * Math.sin(a) });
  }
  return pts;
}

/**
 * 編集アプリ path_render_points と同じ点列:
 * 中心 → 隣ヘックスとの辺の中点(=中心同士の中点) → 中心 → …
 */
export function pathRenderPoints(tiles: Cube[], size = HEX_SIZE): Array<{ x: number; y: number }> {
  const centers = tiles.map((t) => toPixel(t, size));
  if (centers.length < 2) return centers;
  const pts = [centers[0]];
  for (let i = 1; i < centers.length; i++) {
    pts.push({ x: (centers[i - 1].x + centers[i].x) / 2, y: (centers[i - 1].y + centers[i].y) / 2 });
    pts.push(centers[i]);
  }
  return pts;
}

/** main.ts と Scene の受け渡し用(Scene の生成タイミングに依存しないよう共有する) */
export const boardBridge: {
  game: Game | null;
  cb: BoardCallbacks | null;
  scene: BoardScene | null;
  onCameraMove: (() => void) | null;
  /** 生産可能ヘックスの点滅ハイライトを表示するか(右ペイン連動) */
  producePulse: boolean;
  /** 左右ペインの実幅 px(表示範囲の連動用)。Scene 生成前でも保持できるよう橋に置く */
  paneInsets: { left: number; right: number };
} = { game: null, cb: null, scene: null, onCameraMove: null, producePulse: false, paneInsets: { left: 0, right: 0 } };

// DEBUG(削除予定): 師団番号ラベルの供給元(ローカル実行時のみ main が設定する)
let divisionLabelProvider: ((u: Unit) => string | null) | null = null;
let divisionHexLabelProvider: (() => Array<{ at: Cube; text: string }>) | null = null;
export function setDivisionLabelProvider(
  fn: ((u: Unit) => string | null) | null,
  hexFn?: (() => Array<{ at: Cube; text: string }>) | null,
): void {
  divisionLabelProvider = fn;
  divisionHexLabelProvider = hexFn ?? null;
}

class BoardScene extends Phaser.Scene {
  private gameRef: Game | null = null;
  private cb: BoardCallbacks | null = null;
  private tileLayer!: Phaser.GameObjects.Container;
  /** HP数字の DOM オーバーレイ(3Dモデルより手前に全ユニット分表示する) */
  private hpLayer: HTMLDivElement | null = null;
  private hpLabels = new Map<object, HTMLDivElement>();
  private divisionLabels = new Map<object, HTMLDivElement>(); // DEBUG(削除予定)
  private divisionHexLabels = new Map<string, HTMLDivElement>(); // DEBUG(削除予定)
  /** fill を除いた実ヘックスのピクセル範囲(カメラ制限・全体図に使う) */
  private realBounds = { x: 0, y: 0, w: 0, h: 0 };
  /** カメラ変更通知用: 前フレームのスクロールとズーム */
  private lastCam = { x: NaN, y: NaN, zoom: NaN };
  private minZoom = 0.05;
  private gTerrain!: Phaser.GameObjects.Graphics;
  private gLines!: Phaser.GameObjects.Graphics;
  private gHighlight!: Phaser.GameObjects.Graphics;
  /** 生産可能ヘックスの点滅ハイライト用(毎フレーム描き直す) */
  private gPulse!: Phaser.GameObjects.Graphics;
  /** 生産可能ヘックスのキー集合(refresh で更新) */
  private produceHexes = new Set<string>();
  /** 移動範囲のヘックス(refresh で更新。点滅表示用) */
  private reachTiles: Tile[] = [];
  /** 攻撃対象のガンサイト(DOM層。3Dモデルより手前に出す) */
  private sightEls = new Map<Unit, HTMLDivElement>();
  private gTowns!: Phaser.GameObjects.Graphics;
  /** 写実寄りの市・町・村アイコン画像の層(所有リングの上、ラベルの下) */
  private townIconLayer!: Phaser.GameObjects.Container;
  private townIconSig = '';
  /** 河川の水面テクスチャスタンプ層(道路より下) */
  private riverLayer!: Phaser.GameObjects.Container;
  private townLabels: Phaser.GameObjects.Text[] = [];
  private unitLayer!: Phaser.GameObjects.Container;
  private glyphLayer!: Phaser.GameObjects.Container;
  private builtFor: Game | null = null;
  private downPos: { x: number; y: number } | null = null;
  private downButton = -1;
  private dragged = false;
  /** ピンチ操作(2本指)の前回状態 */
  private pinchLast: { dist: number; x: number; y: number } | null = null;
  /** ピンチ終了直後の pointerup をクリックとして扱わないためのカウンタ */
  private pinchSuppressUp = 0;
  private labelsVisible = true;
  private cursors: Phaser.Types.Input.Keyboard.CursorKeys | null = null;
  private wasd: Record<string, Phaser.Input.Keyboard.Key> | null = null;

  constructor() {
    super('board');
  }

  setGame(g: Game): void {
    this.gameRef = g;
  }

  /** 3Dモデル層用: ユニットの画面座標(CSSピクセル)をカメラの worldView から換算する */
  unitViews(g: Game): UnitView[] {
    const cam = this.cameras.main;
    const wv = cam.worldView;
    const out: UnitView[] = [];
    for (const u of g.units) {
      if (u.hp <= 0 || u.carriedBy) continue; // 搭乗中の歩兵は盤面に描かない(3D側で小さく重ねる)
      const p = toPixel(u, HEX_SIZE);
      out.push({ unit: u, x: (p.x - wv.x) * cam.zoom, y: (p.y - wv.y) * cam.zoom, size: HEX_SIZE * cam.zoom });
    }
    return out;
  }

  /** テーマ×地形のタイル画像を生成する(ユニットが見えにくくならないよう模様は控えめに) */
  private ensureTileTextures(themeId: string): void {
    const theme = getTheme(themeId as Game['settings']['theme']);
    const size = HEX_SIZE;
    const W = Math.ceil(Math.sqrt(3) * size) + 4;
    const H = 2 * size + 4;
    const cx = W / 2;
    const cy = H / 2;
    // 模様の配置を地形ごとに固定するための簡易乱数
    const rng = (seed: number) => {
      let s0 = seed;
      return () => {
        s0 = (s0 * 1103515245 + 12345) % 2147483648;
        return s0 / 2147483648;
      };
    };
    const terrains = Object.keys(theme.palette).filter((k) => ['plain', 'forest', 'mountain', 'water', 'marsh'].includes(k)) as Array<keyof typeof theme.palette>;
    for (const terrain of terrains) {
      const keyName = `tile_${themeId}_${terrain}`;
      if (this.textures.exists(keyName)) continue;
      const gr = this.add.graphics();
      const pts = hexCorners(cx, cy, size, 0.99);
      gr.fillStyle(hexToInt(theme.palette[terrain]), 1);
      gr.fillPoints(pts, true);
      const pat = hexToInt(stripAlpha(theme.palette.pattern));
      const patAlt = hexToInt(stripAlpha(theme.palette.patternAlt));
      const rnd = rng(terrain.length * 977 + themeId.length * 131);
      if (terrain === 'plain') {
        gr.fillStyle(pat, 0.5);
        for (let i = 0; i < 7; i++) {
          gr.fillCircle(cx + (rnd() - 0.5) * size * 1.2, cy + (rnd() - 0.5) * size * 1.4, 1.6);
        }
        gr.lineStyle(1.5, pat, 0.45);
        for (let i = 0; i < 3; i++) {
          const x = cx + (rnd() - 0.5) * size;
          const y = cy + (rnd() - 0.5) * size * 1.2;
          gr.lineBetween(x, y, x + 3, y - 5);
        }
      } else if (terrain === 'forest') {
        for (let i = 0; i < 4; i++) {
          const x = cx + (rnd() - 0.5) * size * 1.1;
          const y = cy + (rnd() - 0.5) * size * 1.2;
          gr.fillStyle(pat, 0.55);
          gr.fillTriangle(x, y - 9, x - 6, y + 5, x + 6, y + 5);
          gr.fillRect(x - 1, y + 5, 2, 4);
        }
      } else if (terrain === 'mountain') {
        for (let i = 0; i < 2; i++) {
          const x = cx + (i === 0 ? -size * 0.3 : size * 0.28);
          const y = cy + (i === 0 ? -2 : 6);
          gr.fillStyle(pat, 0.5);
          gr.fillTriangle(x, y - 13, x - 11, y + 10, x + 11, y + 10);
          gr.fillStyle(patAlt, 0.8);
          gr.fillTriangle(x, y - 13, x - 4.5, y - 5, x + 4.5, y - 5);
        }
      } else if (terrain === 'water') {
        gr.lineStyle(2, patAlt, 0.55);
        for (let r = 0; r < 3; r++) {
          const y = cy - size * 0.4 + r * size * 0.4;
          for (let x0 = -2; x0 < 3; x0++) {
            const x = cx + x0 * size * 0.32;
            gr.lineBetween(x, y, x + size * 0.14, y - 3);
            gr.lineBetween(x + size * 0.14, y - 3, x + size * 0.28, y);
          }
        }
      } else if (terrain === 'marsh') {
        gr.lineStyle(2, pat, 0.55);
        for (let i = 0; i < 6; i++) {
          const x = cx + (rnd() - 0.5) * size * 1.2;
          const y = cy + (rnd() - 0.5) * size * 1.1;
          gr.lineBetween(x, y + 6, x, y - 6);
          gr.lineBetween(x, y - 6, x - 3, y - 10);
          gr.lineBetween(x, y - 6, x + 3, y - 10);
        }
      }
      gr.lineStyle(1, 0x14201a, 0.35);
      gr.strokePoints(pts, true);
      gr.generateTexture(keyName, W, H);
      gr.destroy();
    }
  }

  /** 交戦アニメーション: 両ユニットの中間に閃光と火花を数秒出す */
  playBattleFx(a: Cube, d: Cube): void {
    const pa = toPixel(a, HEX_SIZE);
    const pb = toPixel(d, HEX_SIZE);
    const mx = (pa.x + pb.x) / 2;
    const my = (pa.y + pb.y) / 2;
    const fx = this.add.container(mx, my).setDepth(8);
    const gr = this.add.graphics();
    gr.fillStyle(0xfff2b0, 0.95);
    gr.fillCircle(0, 0, HEX_SIZE * 0.22);
    gr.lineStyle(4, 0xff8c2e, 1);
    gr.strokeCircle(0, 0, HEX_SIZE * 0.34);
    gr.lineStyle(3, 0xffd23e, 1);
    for (let i = 0; i < 8; i++) {
      const ang = (Math.PI * 2 * i) / 8;
      gr.lineBetween(Math.cos(ang) * HEX_SIZE * 0.3, Math.sin(ang) * HEX_SIZE * 0.3, Math.cos(ang) * HEX_SIZE * 0.55, Math.sin(ang) * HEX_SIZE * 0.55);
    }
    fx.add(gr);
    this.tweens.add({
      targets: fx, scale: 1.7, alpha: 0, duration: 1600, ease: 'Quad.easeOut',
      onComplete: () => fx.destroy(),
    });
    this.cameras.main.shake(130, 0.0016);
  }

  /** 全滅時の爆発アニメーション */
  playExplosion(at: Cube): void {
    const { x, y } = toPixel(at, HEX_SIZE);
    const fx = this.add.container(x, y).setDepth(9);
    const gr = this.add.graphics();
    gr.fillStyle(0xffdf80, 1);
    gr.fillCircle(0, 0, HEX_SIZE * 0.3);
    gr.fillStyle(0xff8c2e, 0.9);
    gr.fillCircle(0, 0, HEX_SIZE * 0.48);
    gr.fillStyle(0xd23c28, 0.75);
    gr.fillCircle(0, 0, HEX_SIZE * 0.66);
    fx.add(gr);
    this.tweens.add({
      targets: fx, scale: 2.1, alpha: 0, duration: 750, ease: 'Quad.easeOut',
      onComplete: () => fx.destroy(),
    });
    this.cameras.main.shake(220, 0.003);
  }

  /** 占領時の旗アニメーション用 DOM 要素(3Dモデル層より手前に出すため DOM で描く) */
  private captureFlags: Array<{ el: HTMLDivElement; at: Cube; until: number }> = [];

  /** 占領時の旗立てアニメーション。Phaser 層は3Dモデル層の下になるため、DOM 層(HP数字と同じ)に出す */
  playCaptureFx(at: Cube, side: 'p' | 'e'): void {
    if (!this.hpLayer) return;
    const color = side === 'p' ? '#2b6fd2' : '#d23b2e';
    const el = document.createElement('div');
    el.className = 'capture-flag';
    el.innerHTML = `<svg viewBox="-4 -40 36 47" width="100%" height="100%" aria-hidden="true">
      <g class="flag-grow">
        <line x1="0" y1="6" x2="0" y2="-35" stroke="#f2f2f2" stroke-width="2.6"/>
        <polygon points="0,-35 0,-21 14,-28" fill="${color}" stroke="#ffffff" stroke-width="1.1"/>
        <circle cx="0" cy="-35" r="2" fill="#ffffff"/>
        <ellipse cx="0" cy="6" rx="6" ry="2.2" fill="none" stroke="${color}" stroke-width="1.6" opacity="0.9"/>
      </g>
    </svg>`;
    this.hpLayer.appendChild(el);
    this.captureFlags.push({ el, at: { ...at }, until: performance.now() + 2600 });
  }

  /** 占領旗の画面位置をカメラに追随させ、期限が来たら消す */
  private updateCaptureFlags(): void {
    if (this.captureFlags.length === 0) return;
    const cam = this.cameras.main;
    const wv = cam.worldView;
    const now = performance.now();
    const w = HEX_SIZE * 1.7 * cam.zoom;
    const h = w * (47 / 40);
    this.captureFlags = this.captureFlags.filter((f) => {
      if (now > f.until) { f.el.remove(); return false; }
      const p = toPixel(f.at, HEX_SIZE);
      const sx = (p.x - wv.x) * cam.zoom;
      const sy = (p.y - wv.y) * cam.zoom;
      f.el.style.width = `${w.toFixed(1)}px`;
      f.el.style.height = `${h.toFixed(1)}px`;
      f.el.style.transform = `translate(${(sx - w * 0.12).toFixed(1)}px, ${(sy - h * 0.88).toFixed(1)}px)`;
      return true;
    });
  }

  getViewport(): { x: number; y: number; w: number; h: number } {
    // worldView は描画フレームで更新されるため、カメラ移動直後は古いことがある。
    // scroll と zoom から同期的に計算する。
    // 注意: Phaser の scrollX は「ズーム前の半幅」で中心にアンカーされるため、
    // そのままでは表示範囲の左上にならない(全体図の赤枠が左上にズレる原因だった)。
    // worldView.x = scrollX + (width - width/zoom) / 2 が実際の左上
    const cam = this.cameras.main;
    return {
      x: cam.scrollX + (cam.width - cam.width / cam.zoom) / 2,
      y: cam.scrollY + (cam.height - cam.height / cam.zoom) / 2,
      w: cam.width / cam.zoom,
      h: cam.height / cam.zoom,
    };
  }

  centerOnWorld(x: number, y: number): void {
    const b = this.realBounds;
    this.cameras.main.centerOn(
      Phaser.Math.Clamp(x, b.x, b.x + b.w),
      Phaser.Math.Clamp(y, b.y, b.y + b.h),
    );
  }

  /** ペイン補正として現在効かせている表示範囲の移動量(ワールド座標 x) */
  private paneShiftWorld = 0;

  /**
   * 左右ペインの開閉に合わせて表示範囲をずらす。右ペインが開いたら、その幅のぶん
   * 表示範囲を右へ移して(盤面が左へ流れて)右端のヘックスがペインに隠れないようにする。
   * 左ペインは逆。閉じたら、開くときに動かした量をそのまま戻す
   */
  setPaneInsets(leftPx: number, rightPx: number): void {
    const cam = this.cameras.main;
    // 先に表示範囲をずらしてから、カメラの移動範囲(マップ範囲)をペインのぶんだけ広げる。
    // setBounds は現在位置を即座に範囲内へ丸めるため、範囲を先に戻すと、閉じるときの
    // 戻し移動と二重に効いて視点が飛ぶ。広げるのは、端に寄せた視点でも範囲制限に
    // 食われずずらせるようにするため(右端の首都が典型)
    const target = (rightPx - leftPx) / cam.zoom;
    const delta = target - this.paneShiftWorld;
    if (delta !== 0) {
      cam.scrollX += delta;
      this.paneShiftWorld = target;
    }
    const b = this.realBounds;
    if (b.w > 0) {
      cam.setBounds(b.x - leftPx / cam.zoom, b.y, b.w + (leftPx + rightPx) / cam.zoom, b.h);
    }
  }

  /** 指定ヘックスを画面中央へ(ズームは変更しない) */
  centerOnTile(at: Cube): void {
    const { x, y } = toPixel(at, HEX_SIZE);
    this.centerOnWorld(x, y);
  }

  /** 指定ヘックスが表示範囲内にあるか(端の余白ぶんは内側とみなす) */
  isVisible(at: Cube): boolean {
    const { x, y } = toPixel(at, HEX_SIZE);
    const wv = this.getViewport();
    const m = HEX_SIZE * 2;
    return x >= wv.x + m && x <= wv.x + wv.w - m && y >= wv.y + m && y <= wv.y + wv.h - m;
  }

  /** HP数字ラベルを各ユニットの画面位置に合わせる(毎フレーム) */
  private updateHpLabels(): void {
    const g = this.gameRef;
    if (!g || !this.hpLayer) return;
    const cam = this.cameras.main;
    const wv = cam.worldView;
    const fontPx = Math.max(8, Math.min(20, Math.round(19 * cam.zoom)));
    const alive = new Set<object>();
    for (const u of g.units) {
      if (u.hp <= 0 || u.carriedBy) continue; // 搭乗中の歩兵は盤面に描かない(3D側で小さく重ねる)
      alive.add(u);
      let label = this.hpLabels.get(u);
      if (!label) {
        label = document.createElement('div');
        label.className = 'hp-label';
        this.hpLayer.appendChild(label);
        this.hpLabels.set(u, label);
      }
      const p = toPixel(u, HEX_SIZE);
      const sx = (p.x - wv.x) * cam.zoom + HEX_SIZE * 0.58 * cam.zoom;
      const sy = (p.y - wv.y) * cam.zoom + HEX_SIZE * 0.60 * cam.zoom;
      label.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -50%)`;
      label.style.fontSize = `${fontPx}px`;
      const text = String(u.hp);
      if (label.textContent !== text) label.textContent = text;
      const ratio = u.hp / g.defs[u.kind].hp;
      const cls = ratio <= 0.2 ? 'hp-label danger' : ratio <= 0.5 ? 'hp-label warn' : 'hp-label';
      if (label.className !== cls) label.className = cls;
      // DEBUG(削除予定): 師団番号をユニット右上に表示する
      const divText = divisionLabelProvider?.(u) ?? null;
      let divLabel = this.divisionLabels.get(u);
      if (divText && !divLabel) {
        divLabel = document.createElement('div');
        divLabel.className = 'division-label';
        this.hpLayer.appendChild(divLabel);
        this.divisionLabels.set(u, divLabel);
      }
      if (divLabel) {
        divLabel.style.display = divText ? '' : 'none';
        if (divText) {
          const dy = (p.y - wv.y) * cam.zoom - HEX_SIZE * 0.60 * cam.zoom;
          divLabel.style.transform = `translate(${sx.toFixed(1)}px, ${dy.toFixed(1)}px) translate(-50%, -50%)`;
          divLabel.style.fontSize = `${fontPx}px`;
          if (divLabel.textContent !== divText) divLabel.textContent = divText;
        }
      }
    }
    for (const [unit, label] of this.divisionLabels) {
      if (!alive.has(unit)) {
        label.remove();
        this.divisionLabels.delete(unit);
      }
    }
    // DEBUG(削除予定): 目標ヘックス右上のラベル(占x / Dx)
    const hexLabels = divisionHexLabelProvider?.() ?? [];
    const hexAlive = new Set<string>();
    for (const h of hexLabels) {
      const k = `${h.at.x},${h.at.y},${h.at.z}`;
      hexAlive.add(k);
      let el = this.divisionHexLabels.get(k);
      if (!el) {
        el = document.createElement('div');
        el.className = 'division-label hex';
        this.hpLayer.appendChild(el);
        this.divisionHexLabels.set(k, el);
      }
      const p = toPixel(h.at, HEX_SIZE);
      const sx = (p.x - wv.x) * cam.zoom + HEX_SIZE * 0.58 * cam.zoom;
      const sy = (p.y - wv.y) * cam.zoom - HEX_SIZE * 0.60 * cam.zoom;
      el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -50%)`;
      el.style.fontSize = `${fontPx}px`;
      if (el.textContent !== h.text) el.textContent = h.text;
    }
    for (const [k, el] of this.divisionHexLabels) {
      if (!hexAlive.has(k)) {
        el.remove();
        this.divisionHexLabels.delete(k);
      }
    }
    for (const [unit, label] of this.hpLabels) {
      if (!alive.has(unit)) {
        label.remove();
        this.hpLabels.delete(unit);
      }
    }
  }

  /** 実ヘックスのピクセル範囲(全体図用) */
  realWorldBounds(): { x: number; y: number; w: number; h: number } {
    return this.realBounds;
  }

  focusOn(u: Unit): void {
    const p = toPixel(u, HEX_SIZE);
    this.centerOnWorld(p.x, p.y);
  }

  /** 新規ゲーム用: Scene は作り直さず、静的レイヤーだけ再構築して全体表示に戻す */
  reset(g: Game): void {
    this.gameRef = g;
    this.builtFor = null;
    this.refresh();
    this.fitView();
    this.game.events.once('postrender', () => boardBridge.cb?.onBoardReady?.());
  }

  preload(): void {
    // 写実寄りマップ素材(public/maptex/ のファイル参照)。
    // 読めていない場合は従来タイル/アイコン/平坦な河川にフォールバックする
    const base = import.meta.env.BASE_URL;
    for (const terrain of ['plain', 'forest', 'mountain', 'water', 'marsh']) {
      for (let v = 0; v < 4; v++) {
        const keyName = `maptex_tile_${terrain}_${v}`;
        if (!this.textures.exists(keyName)) this.load.image(keyName, `${base}maptex/tile_${terrain}_${v}.webp`);
      }
    }
    for (const kind of ['city', 'town', 'village']) {
      const keyName = `maptex_town_${kind}`;
      if (!this.textures.exists(keyName)) this.load.image(keyName, `${base}maptex/town_${kind}.webp`);
    }
    if (!this.textures.exists('maptex_river')) this.load.image('maptex_river', `${base}maptex/river.webp`);
    if (!this.textures.exists('maptex_airport')) this.load.image('maptex_airport', `${base}maptex/airport.webp`);
  }

  create(): void {
    this.gameRef = boardBridge.game;
    this.cb = boardBridge.cb;
    boardBridge.scene = this;
    // HP数字レイヤーは body 直下に置く(#game-container の中だと 3Dモデル用レイヤーの下に隠れるため)
    if (!this.hpLayer) {
      this.hpLayer = document.createElement('div');
      this.hpLayer.className = 'hp-layer';
      document.body.appendChild(this.hpLayer);
    }
    this.input.mouse?.disableContextMenu();
    this.tileLayer = this.add.container(0, 0).setDepth(0);
    this.gTerrain = this.add.graphics().setDepth(1);
    this.riverLayer = this.add.container(0, 0).setDepth(2.1);
    this.gLines = this.add.graphics().setDepth(2.3); // 道路は河川の上を通る
    this.glyphLayer = this.add.container(0, 0).setDepth(2);
    this.gTowns = this.add.graphics().setDepth(3);
    this.townIconLayer = this.add.container(0, 0).setDepth(3.2);
    this.townIconSig = '';
    this.gHighlight = this.add.graphics().setDepth(4);
    this.gPulse = this.add.graphics().setDepth(4);
    this.unitLayer = this.add.container(0, 0).setDepth(5);

    const cam = this.cameras.main;
    cam.setBackgroundColor('#20262e');
    if (this.input.keyboard) {
      this.cursors = this.input.keyboard.createCursorKeys();
      this.wasd = this.input.keyboard.addKeys('W,A,S,D') as Record<string, Phaser.Input.Keyboard.Key>;
    }

    // ホイール: ポインタ位置を中心に拡大/縮小
    this.input.on('wheel', (pointer: Phaser.Input.Pointer, _objs: unknown, _dx: number, dy: number) => {
      const before = pointer.positionToCamera(cam) as { x: number; y: number };
      const zoom = Phaser.Math.Clamp(cam.zoom * (dy > 0 ? 0.88 : 1.14), Math.min(this.minZoom, 3.5), 3.5);
      cam.setZoom(zoom);
      const after = pointer.positionToCamera(cam) as { x: number; y: number };
      cam.scrollX += before.x - after.x;
      cam.scrollY += before.y - after.y;
    });

    // タッチの2本指操作(ピンチ)を受け付けるため、ポインタを1つ追加する
    this.input.addPointer(1);

    // ドラッグでスクロール / 動かなければクリックとして扱う
    this.input.on('gameout', () => {
      this.cb?.onHexHover(null, { x: 0, y: 0 });
    });
    this.input.on('pointerdown', (p: Phaser.Input.Pointer) => {
      this.cb?.onHexHover(null, { x: 0, y: 0 });
      this.downPos = { x: p.x, y: p.y };
      this.downButton = p.button;
      this.dragged = false;
      const p1 = this.input.pointer1;
      const p2 = this.input.pointer2;
      if (p1?.isDown && p2?.isDown) {
        // 2本目が触れた時点でピンチ開始(クリック・ドラッグとしては扱わない)
        this.pinchLast = {
          dist: Math.hypot(p1.x - p2.x, p1.y - p2.y),
          x: (p1.x + p2.x) / 2,
          y: (p1.y + p2.y) / 2,
        };
        this.dragged = true;
      }
    });
    this.input.on('pointermove', (p: Phaser.Input.Pointer) => {
      const p1 = this.input.pointer1;
      const p2 = this.input.pointer2;
      if (p1?.isDown && p2?.isDown && this.pinchLast) {
        // ピンチ: 指の間隔で拡大縮小、中点の移動でスクロール
        const dist = Math.hypot(p1.x - p2.x, p1.y - p2.y);
        const mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
        if (this.pinchLast.dist > 0 && dist > 0) {
          const before = cam.getWorldPoint(mid.x, mid.y);
          const zoom = Phaser.Math.Clamp(cam.zoom * (dist / this.pinchLast.dist), Math.min(this.minZoom, 3.5), 3.5);
          cam.setZoom(zoom);
          const after = cam.getWorldPoint(mid.x, mid.y);
          cam.scrollX += before.x - after.x;
          cam.scrollY += before.y - after.y;
        }
        cam.scrollX -= (mid.x - this.pinchLast.x) / cam.zoom;
        cam.scrollY -= (mid.y - this.pinchLast.y) / cam.zoom;
        this.pinchLast = { dist, x: mid.x, y: mid.y };
        this.dragged = true;
        return;
      }
      if (!p.isDown) {
        // ホバー(ドラッグ中でない時): カーソル下のヘックスを通知する
        if (this.cb && this.gameRef) {
          const world = p.positionToCamera(cam) as { x: number; y: number };
          const cube = fromPixel(world.x, world.y, HEX_SIZE);
          const ev = p.event as MouseEvent;
          this.cb.onHexHover(this.gameRef.tiles.has(key(cube)) ? cube : null,
            { x: ev.clientX ?? p.x, y: ev.clientY ?? p.y });
        }
        return;
      }
      if (!this.downPos) return;
      const dx = p.x - (p.prevPosition?.x ?? p.x);
      const dy = p.y - (p.prevPosition?.y ?? p.y);
      if (Math.abs(p.x - this.downPos.x) + Math.abs(p.y - this.downPos.y) > 6) this.dragged = true;
      if (this.dragged) {
        cam.scrollX -= dx / cam.zoom;
        cam.scrollY -= dy / cam.zoom;
      }
    });
    this.input.on('pointerup', (p: Phaser.Input.Pointer) => {
      if (this.pinchLast) {
        // ピンチ終了: この pointerup と、残った指の pointerup はクリックにしない
        this.pinchLast = null;
        this.pinchSuppressUp = 1;
        this.downPos = null;
        this.dragged = false;
        return;
      }
      if (this.pinchSuppressUp > 0) {
        this.pinchSuppressUp--;
        this.downPos = null;
        this.dragged = false;
        return;
      }
      const wasDrag = this.dragged;
      const button = this.downButton;
      this.downPos = null;
      this.dragged = false;
      if (wasDrag || !this.cb || !this.gameRef) return;
      const world = p.positionToCamera(cam) as { x: number; y: number };
      const cube = fromPixel(world.x, world.y, HEX_SIZE);
      const exists = this.gameRef.tiles.has(key(cube));
      if (button === 2 || p.rightButtonReleased()) {
        const ev = p.event as MouseEvent;
        this.cb.onHexRightClick(exists ? cube : null, { x: ev.clientX ?? p.x, y: ev.clientY ?? p.y });
      } else if (button === 0) {
        if (exists) {
          const ev = p.event as MouseEvent;
          this.cb.onHexClick(cube, { x: ev.clientX ?? p.x, y: ev.clientY ?? p.y });
        }
      }
    });

    this.refresh();
    this.fitView();
    this.game.events.once('postrender', () => boardBridge.cb?.onBoardReady?.());
  }

  fitView(): void {
    if (!this.gameRef) return;
    if (this.realBounds.w <= 0) return; // 静的レイヤー未構築時は何もしない
    const b = this.realBounds;
    const cam = this.cameras.main;
    const zoom = Math.min(cam.width / (b.w + 16), cam.height / (b.h + 16));
    cam.setZoom(Phaser.Math.Clamp(zoom, 0.05, 3.5));
    cam.centerOn(b.x + b.w / 2, b.y + b.h / 2);
    // 全体表示で中央へ戻した後も、開いているペインぶんの表示範囲ずらしを効かせ直す
    this.paneShiftWorld = 0;
    this.setPaneInsets(boardBridge.paneInsets.left, boardBridge.paneInsets.right);
  }

  update(): void {
    const cam = this.cameras.main;
    this.updateHpLabels();
    this.updateCaptureFlags();
    this.updateSights();
    this.drawPulse();
    const speed = 14 / cam.zoom;
    if (this.cursors && this.wasd) {
      if (this.cursors.left.isDown || this.wasd.A.isDown) cam.scrollX -= speed;
      if (this.cursors.right.isDown || this.wasd.D.isDown) cam.scrollX += speed;
      if (this.cursors.up.isDown || this.wasd.W.isDown) cam.scrollY -= speed;
      if (this.cursors.down.isDown || this.wasd.S.isDown) cam.scrollY += speed;
    }
    // 都市名ラベルは拡大時のみ表示(縮小時はアイコンのみで見やすく)
    const showLabels = cam.zoom >= 0.55;
    if (this.labelsVisible !== showLabels) {
      this.labelsVisible = showLabels;
      for (const t of this.townLabels) t.setVisible(showLabels);
    }
    // カメラが動いたら通知する(全体図の表示枠をスクロール・ズームに追随させるため)
    if (cam.scrollX !== this.lastCam.x || cam.scrollY !== this.lastCam.y || cam.zoom !== this.lastCam.zoom) {
      this.lastCam = { x: cam.scrollX, y: cam.scrollY, zoom: cam.zoom };
      boardBridge.onCameraMove?.();
    }
  }

  refresh(): void {
    const g = this.gameRef;
    if (!g) return;
    if (this.builtFor !== g) {
      this.builtFor = g;
      this.buildStatic(g);
    }
    this.drawTowns(g);
    this.drawHighlight(g);
    this.drawUnits(g);
    this.produceHexes = producibleHexKeys(g, 'p');
    this.reachTiles = g.reach
      ? [...g.reach.keys()].map((k) => g.tiles.get(k)).filter((t): t is Tile => !!t && !unitAt(g, t))
      : [];
  }

  /** 攻撃対象の敵ユニット上に、透過の赤いガンサイトを出す(点滅は CSS アニメーション) */
  private updateSights(): void {
    const g = this.gameRef;
    if (!g || !this.hpLayer) return;
    const targets = getAttackTargets(g);
    const alive = new Set<Unit>(targets);
    const cam = this.cameras.main;
    const wv = cam.worldView;
    for (const u of targets) {
      let el = this.sightEls.get(u);
      if (!el) {
        el = document.createElement('div');
        el.className = 'gunsight';
        el.innerHTML = `<svg viewBox="-50 -50 100 100" width="100%" height="100%" aria-hidden="true">
          <circle cx="0" cy="0" r="33" fill="none" stroke="#ff2d2d" stroke-width="4.5"/>
          <g stroke="#ff2d2d" stroke-width="5">
            <line x1="0" y1="-47" x2="0" y2="-38"/><line x1="0" y1="38" x2="0" y2="47"/>
            <line x1="-47" y1="0" x2="-38" y2="0"/><line x1="38" y1="0" x2="47" y2="0"/>
          </g>
          <circle cx="0" cy="0" r="3.6" fill="#ff2d2d"/>
        </svg>`;
        this.hpLayer.appendChild(el);
        this.sightEls.set(u, el);
      }
      const p = toPixel(u, HEX_SIZE);
      const sx = (p.x - wv.x) * cam.zoom;
      const sy = (p.y - wv.y) * cam.zoom;
      const w = HEX_SIZE * 1.55 * cam.zoom; // ヘックス枠と被らないよう直径は従来の約2/3
      el.style.width = `${w.toFixed(1)}px`;
      el.style.height = `${w.toFixed(1)}px`;
      el.style.transform = `translate(${(sx - w / 2).toFixed(1)}px, ${(sy - w / 2).toFixed(1)}px)`;
    }
    for (const [u, el] of this.sightEls) {
      if (!alive.has(u)) {
        el.remove();
        this.sightEls.delete(u);
      }
    }
  }

  /** 点滅ハイライト(毎フレーム描画): 移動範囲と生産可能ヘックスを同じ速さで明滅させる */
  private drawPulse(): void {
    const gp = this.gPulse;
    if (!gp) return;
    gp.clear();
    const g = this.gameRef;
    if (!g) return;
    const s = 0.5 - 0.5 * Math.cos((performance.now() / 2400) * Math.PI * 2);
    // 移動範囲(選択中ユニットの到達可能ヘックス)
    if (this.reachTiles.length > 0) {
      gp.fillStyle(0xffe650, 0.26 + 0.24 * s);
      for (const t of this.reachTiles) {
        const { x, y } = toPixel(t, HEX_SIZE);
        gp.fillPoints(hexCorners(x, y, HEX_SIZE, 0.9), true);
      }
    }
    // 生産可能ヘックス(右ペインを開いている間だけ、移動の黄色と区別して青系で)
    if (boardBridge.producePulse && this.produceHexes.size > 0) {
      gp.fillStyle(0x35a7ff, 0.05 + 0.17 * s);
      gp.lineStyle(2, 0x35a7ff, 0.3 + 0.55 * s);
      for (const k of this.produceHexes) {
        const tile = g.tiles.get(k);
        if (!tile) continue;
        const { x, y } = toPixel(tile, HEX_SIZE);
        const pts = hexCorners(x, y, HEX_SIZE, 0.93);
        gp.fillPoints(pts, true);
        gp.strokePoints(pts, true);
      }
    }
  }

  private buildStatic(g: Game): void {
    const size = HEX_SIZE;
    const theme = getTheme(g.settings.theme);
    // fill を除いた実ヘックスの範囲を計算し、カメラの移動・縮小をこの範囲に制限する
    {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const t of g.tiles.values()) {
        if (t.terrain === 'fill') continue;
        const p = toPixel(t, size);
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      }
      if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = size; maxY = size; }
      this.realBounds = { x: minX - size, y: minY - size, w: maxX - minX + size * 2, h: maxY - minY + size * 2 };
      const cam = this.cameras.main;
      cam.setBounds(this.realBounds.x, this.realBounds.y, this.realBounds.w, this.realBounds.h);
      this.minZoom = Math.min(cam.width / this.realBounds.w, cam.height / this.realBounds.h);
    }
    this.cameras.main.setBackgroundColor(theme.palette.bg);
    this.ensureTileTextures(g.settings.theme);
    // --- 地形タイル画像(色塗りつぶしの代わり)。道路・河川はこの上に重ねる ---
    this.tileLayer.removeAll(true);
    for (const t of g.tiles.values()) {
      if (t.terrain === 'fill') continue; // fill は表示しない
      const { x, y } = toPixel(t, size);
      // 現代戦テーマは写実寄りタイル素材(地形ごとに4バリエーション+左右反転で繰り返し感を消す)。
      // 素材が読めていない場合と他テーマは従来の手続き生成タイルにフォールバックする
      const hash = ((t.col * 73856093) ^ (t.row * 19349663)) >>> 0;
      const texKey = `maptex_tile_${t.terrain}_${hash % 4}`;
      if (g.settings.theme === 'modern' && this.textures.exists(texKey)) {
        const img = this.add.image(x, y, texKey);
        img.setDisplaySize(size * 2, size * Math.sqrt(3));
        if ((hash >> 3) % 2 === 0) img.setFlipX(true);
        this.tileLayer.add(img);
      } else {
        this.tileLayer.add(this.add.image(x, y, `tile_${g.settings.theme}_${t.terrain}`));
      }
    }
    // 拠点の所有リング(タイルの上に細く描く)
    const gt = this.gTerrain;
    gt.clear();
    for (const t of g.tiles.values()) {
      if (!t.city) continue;
      const { x, y } = toPixel(t, size);
      const color = t.city.owner === 'p' ? 0x1f6fb5 : t.city.owner === 'e' ? 0xc2392f : NEUTRAL;
      gt.lineStyle(3, color, 1);
      gt.strokePoints(hexCorners(x, y, size, 0.8), true);
    }
    this.glyphLayer.removeAll(true);

    // --- 道路・河川(編集アプリと同じ接続パターン) ---
    const gl = this.gLines;
    gl.clear();
    const townHexIds = new Set(g.towns.map((t) => t.hexId));
    const tileByKey = (c: Cube): Tile | undefined => g.tiles.get(key(c));
    // --- 道路: 灰色の路面(濃い路肩+路面)に中央の白破線、角は二次ベジェで滑らかに ---
    type Pt = { x: number; y: number };
    const midPt = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    /** 折れ線の角を丸めた点列にする(各頂点を制御点に、隣との中点同士をベジェで結ぶ) */
    const smoothLine = (pts: Pt[]): Pt[] => {
      if (pts.length <= 2) return pts;
      const out: Pt[] = [pts[0]];
      let from = pts[0];
      for (let j = 1; j < pts.length - 1; j++) {
        const c = pts[j];
        const to = midPt(pts[j], pts[j + 1]);
        for (let s = 1; s <= 6; s++) {
          const t = s / 6;
          const ax = from.x + (c.x - from.x) * t;
          const ay = from.y + (c.y - from.y) * t;
          const bx = c.x + (to.x - c.x) * t;
          const by = c.y + (to.y - c.y) * t;
          out.push({ x: ax + (bx - ax) * t, y: ay + (by - ay) * t });
        }
        from = to;
      }
      out.push(pts[pts.length - 1]);
      return out;
    };
    const strokePts = (pts: Pt[]): void => {
      if (pts.length < 2) return;
      gl.beginPath();
      gl.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) gl.lineTo(pts[i].x, pts[i].y);
      gl.strokePath();
    };
    /** 縁をぼかした帯: 太く薄い線から細く濃い線へ重ね、試作画像のぼかし(岸辺・路肩)を再現する */
    const strokeFeathered = (gfx: Phaser.GameObjects.Graphics, pts: Pt[], width: number, color: number, alpha: number): void => {
      if (pts.length < 2) return;
      for (const [scale, a] of [[1.45, 0.1], [1.3, 0.18], [1.16, 0.32], [1.0, alpha * 0.7]] as const) {
        gfx.lineStyle(width * scale, color, a);
        gfx.beginPath(); gfx.moveTo(pts[0].x, pts[0].y);
        for (const p of pts.slice(1)) gfx.lineTo(p.x, p.y);
        gfx.strokePath();
      }
    };
    /** 中央線の白破線: 点列を距離で歩き、dash 区間だけ描く */
    const strokeDashes = (pts: Pt[], dash: number, gap: number): void => {
      let on = true;
      let remain = dash;
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1];
        const b = pts[i];
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len <= 0) continue;
        let t = 0;
        while (t < len) {
          const step = Math.min(remain, len - t);
          if (on && step > 0.5) {
            gl.beginPath();
            gl.moveTo(a.x + ((b.x - a.x) * t) / len, a.y + ((b.y - a.y) * t) / len);
            gl.lineTo(a.x + ((b.x - a.x) * (t + step)) / len, a.y + ((b.y - a.y) * (t + step)) / len);
            gl.strokePath();
          }
          t += step;
          remain -= step;
          if (remain <= 0) {
            on = !on;
            remain = on ? dash : gap;
          }
        }
      }
    };
    /** 道路1本を描く。都市ヘックス内は描かず(隣接は辺の中点まで)、そこで区切る */
    const drawRoad = (tiles: Cube[], national: boolean): void => {
      const centers = tiles.map((t) => toPixel(t, size));
      const runs: Pt[][] = [];
      let run: Pt[] = [];
      const pushPt = (p: Pt): void => {
        const last = run[run.length - 1];
        if (!last || Math.abs(last.x - p.x) > 0.01 || Math.abs(last.y - p.y) > 0.01) run.push(p);
      };
      for (let i = 0; i < tiles.length; i++) {
        const tile = tileByKey(tiles[i]);
        if (!tile || townHexIds.has(tile.id)) {
          if (run.length >= 2) runs.push(run);
          run = [];
          continue;
        }
        pushPt(i > 0 ? midPt(centers[i - 1], centers[i]) : centers[i]);
        pushPt(centers[i]);
        pushPt(i < tiles.length - 1 ? midPt(centers[i], centers[i + 1]) : centers[i]);
      }
      if (run.length >= 2) runs.push(run);
      for (const pts of runs) {
        const curve = smoothLine(pts);
        strokeFeathered(gl, curve, size * (national ? 0.5 : 0.44), 0x605848, 0.75); // 土の路肩(縁ぼかし)
        gl.lineStyle(size * (national ? 0.38 : 0.32), 0x4a4c50, 1); // アスファルト
        strokePts(curve);
        gl.lineStyle(size * (national ? 0.26 : 0.2), 0x55575c, 0.5); // 路面の明るさのばらつき
        strokePts(curve);
        gl.lineStyle(size * 0.045, 0xf0f0eb, 0.8); // すり減った中央破線
        strokeDashes(curve, size * 0.3, size * 0.24);
      }
    };
    // 河川: 試作画像と同じく、湿った岸辺の上に水面テクスチャを帯状に敷き、流れのハイライトを重ねる
    this.riverLayer.removeAll(true);
    const drawRiver = (tiles: Cube[]): void => {
      const centers = tiles.map((t) => toPixel(t, size));
      const runs: Pt[][] = [];
      let run: Pt[] = [];
      const pushPt = (p: Pt): void => {
        const last = run[run.length - 1];
        if (!last || Math.abs(last.x - p.x) > 0.01 || Math.abs(last.y - p.y) > 0.01) run.push(p);
      };
      for (let i = 0; i < tiles.length; i++) {
        const tile = tileByKey(tiles[i]);
        // 編集アプリのルール: 河川は水・沼・都市ヘックス内に描かない(隣接は辺の中点まで)
        if (!tile || townHexIds.has(tile.id) || tile.terrain === 'water' || tile.terrain === 'marsh') {
          if (run.length >= 2) runs.push(run);
          run = [];
          continue;
        }
        pushPt(i > 0 ? midPt(centers[i - 1], centers[i]) : centers[i]);
        pushPt(centers[i]);
        pushPt(i < tiles.length - 1 ? midPt(centers[i], centers[i + 1]) : centers[i]);
      }
      if (run.length >= 2) runs.push(run);
      const bank = this.add.graphics();
      const streak = this.add.graphics();
      this.riverLayer.add(bank);
      const hasTex = this.textures.exists('maptex_river');
      let stampIdx = 0;
      for (const pts of runs) {
        const curve = smoothLine(pts);
        // 湿った岸辺(試作: 色(58,64,42)・不透明度0.78・幅0.44・縁ぼかし)
        strokeFeathered(bank, curve, size * 0.44, 0x3a402a, 0.78);
        if (hasTex) {
          // 水面テクスチャの円形スタンプを流れに沿って敷き詰める(帯幅0.32)
          const step = size * 0.12;
          let carry = 0;
          for (let i = 1; i < curve.length; i++) {
            const a = curve[i - 1];
            const b = curve[i];
            const len = Math.hypot(b.x - a.x, b.y - a.y);
            let d = step - carry;
            while (d <= len) {
              const x = a.x + ((b.x - a.x) * d) / len;
              const y = a.y + ((b.y - a.y) * d) / len;
              const img = this.add.image(x, y, 'maptex_river');
              img.setDisplaySize(size * 0.34, size * 0.34);
              img.setRotation(((stampIdx * 137) % 360) * Math.PI / 180);
              this.riverLayer.add(img);
              stampIdx++;
              d += step;
            }
            carry = (carry + len) % step;
          }
        } else {
          // 素材が無い場合の平坦な水面(試作の水面平均色)
          bank.lineStyle(size * 0.32, 0x26607a, 1);
          bank.beginPath(); bank.moveTo(curve[0].x, curve[0].y);
          for (const p of curve.slice(1)) bank.lineTo(p.x, p.y);
          bank.strokePath();
        }
        // 流れのハイライト(試作: 左上へずらし、白・不透明度0.16・幅0.09)
        streak.lineStyle(size * 0.09, 0xffffff, 0.16);
        streak.beginPath(); streak.moveTo(curve[0].x - size * 0.07, curve[0].y - size * 0.05);
        for (const p of curve.slice(1)) streak.lineTo(p.x - size * 0.07, p.y - size * 0.05);
        streak.strokePath();
      }
      this.riverLayer.add(streak);
    };
    for (const r of g.rivers) drawRiver(r.tiles);
    // 橋の表示は廃止(2026-12-01 本人の指示)。道路は河川の上をそのまま通る
    for (const r of g.roads) drawRoad(r.tiles, r.name.includes('国道'));

    // --- 都市名ラベル(静的)。アイコンと所有リングは占領で変わるため drawTowns で毎回描く ---
    for (const t of this.townLabels) t.destroy();
    this.townLabels = [];
    for (const town of g.towns) {
      const { x, y } = toPixel(town.at, size);
      const label = this.add.text(x, y + size * 0.48, town.capital ? `★${town.name}` : town.name, {
        fontSize: '11px', color: '#ffffff',
        backgroundColor: 'rgba(20,26,34,0.55)', padding: { x: 3, y: 1 },
      }).setOrigin(0.5, 0).setDepth(3.3);
      this.townLabels.push(label);
    }
    for (const airport of g.airports) {
      const { x, y } = toPixel(airport.at, size);
      const label = this.add.text(x, y + size * 0.48, airport.name, {
        fontSize: '11px', color: '#bfe9ff',
        backgroundColor: 'rgba(20,26,34,0.55)', padding: { x: 3, y: 1 },
      }).setOrigin(0.5, 0).setDepth(3.3);
      this.townLabels.push(label);
    }
    for (const port of g.ports) {
      const { x, y } = toPixel(port.at, size);
      const label = this.add.text(x, y + size * 0.48, port.name, {
        fontSize: '11px', color: '#7fe0c3',
        backgroundColor: 'rgba(20,26,34,0.55)', padding: { x: 3, y: 1 },
      }).setOrigin(0.5, 0).setDepth(3.3);
      this.townLabels.push(label);
    }
    this.labelsVisible = this.cameras.main.zoom >= 0.55;
    for (const t of this.townLabels) t.setVisible(this.labelsVisible);
  }

  /** 都市アイコン+所有リング(占領状態で変わるため refresh のたびに描き直す) */
  private drawTowns(g: Game): void {
    const size = HEX_SIZE;
    const S = size * 1.3; // アイコンを大きめに描く(ヘックスからはみ出さない範囲)
    const gtw = this.gTowns;
    gtw.clear();
    const cs = getComputedStyle(document.documentElement);
    const player = hexToInt(cs.getPropertyValue('--pl').trim() || '#1f6fb5');
    const enemy = hexToInt(cs.getPropertyValue('--en').trim() || '#c2392f');
    for (const town of g.towns) {
      const { x, y } = toPixel(town.at, size);
      const ring = town.owner === 'p' ? player : town.owner === 'e' ? enemy : NEUTRAL;
      // 首都: 丸枠は付けず、都市アイコンの下に陣営色の星マークだけを描く(丸枠と被って見にくいため)
      if (town.capital) {
        const pts: Array<{ x: number; y: number }> = [];
        for (let i = 0; i < 10; i++) {
          const r = i % 2 === 0 ? S * 0.95 : S * 0.5;
          const a = -Math.PI / 2 + (i * Math.PI) / 5;
          pts.push({ x: x + r * Math.cos(a), y: y + r * Math.sin(a) });
        }
        gtw.fillStyle(ring, 1);
        gtw.fillPoints(pts, true);
      } else {
        gtw.lineStyle(4, ring, 1);
        gtw.strokeCircle(x, y, S * 0.62);
      }
      // アイコンの影(写実アイコン・従来アイコン共通)
      gtw.fillStyle(0x000000, 0.28);
      gtw.fillEllipse(x, y + size * 0.42, size * 1.44, size * 0.32);
      // 人口でアイコンを描き分ける: 10万人以上=city(高層ビル群)、1万人以上=town(中層ビル)、それ以下=village(家)。
      // 現代戦テーマは写実寄りの建物群アイコン画像を使う(市のビルはヘックスからはみ出すため0.8倍)。
      // 画像が読めていない場合と他テーマは従来の図形アイコンにフォールバックする
      const kind = town.population >= 100000 ? 'city' : town.population >= 10000 ? 'town' : 'village';
      if (g.settings.theme === 'modern' && this.textures.exists(`maptex_town_${kind}`)) {
        continue; // 画像は下の townIconLayer 構築でまとめて置く
      }
      if (town.population >= 100000) {
        gtw.fillStyle(0x2f3b4c, 1);
        gtw.fillRect(x - S * 0.36, y - S * 0.02, S * 0.2, S * 0.32);
        gtw.fillRect(x - S * 0.11, y - S * 0.34, S * 0.26, S * 0.64);
        gtw.fillRect(x + S * 0.2, y - S * 0.14, S * 0.18, S * 0.5);
        gtw.fillRect(x - S * 0.02, y - S * 0.5, S * 0.08, S * 0.12);
        gtw.fillStyle(0xf5d76e, 1);
        gtw.fillRect(x - S * 0.04, y - S * 0.22, S * 0.05, S * 0.07);
        gtw.fillRect(x + S * 0.05, y - S * 0.1, S * 0.05, S * 0.07);
        gtw.fillRect(x - S * 0.29, y + S * 0.06, S * 0.05, S * 0.07);
        gtw.fillRect(x + S * 0.25, y - S * 0.04, S * 0.05, S * 0.07);
      } else if (town.population >= 10000) {
        gtw.fillStyle(0x3a4a5c, 1);
        gtw.fillRect(x - S * 0.3, y - S * 0.1, S * 0.26, S * 0.4);
        gtw.fillRect(x + S * 0.02, y + S * 0.0, S * 0.24, S * 0.3);
        gtw.fillRect(x - S * 0.32, y - S * 0.16, S * 0.62, S * 0.07);
        gtw.fillStyle(0xf5d76e, 1);
        gtw.fillRect(x - S * 0.2, y - S * 0.02, S * 0.05, S * 0.07);
        gtw.fillRect(x + S * 0.1, y + S * 0.08, S * 0.05, S * 0.07);
      } else {
        // village: 屋根のある家を2軒(他の段より小さく見えるため 1.5 倍に拡大して描く)
        const V = S * 1.5;
        const vy = y + S * 0.04;
        gtw.fillStyle(0x6b4a2f, 1);
        gtw.fillTriangle(x - V * 0.3, vy + V * 0.02, x - V * 0.05, vy + V * 0.02, x - V * 0.175, vy - V * 0.14);
        gtw.fillTriangle(x + V * 0.04, vy + V * 0.1, x + V * 0.27, vy + V * 0.1, x + V * 0.155, vy - V * 0.03);
        gtw.fillStyle(0xd8cfc0, 1);
        gtw.fillRect(x - V * 0.26, vy + V * 0.02, V * 0.17, V * 0.2);
        gtw.fillRect(x + V * 0.07, vy + V * 0.1, V * 0.17, V * 0.18);
        gtw.fillStyle(0x6b4a2f, 1);
        gtw.fillRect(x - V * 0.2, vy + V * 0.1, V * 0.06, V * 0.12);
      }
    }
    // 写実アイコン画像の層: 占領状態などが変わった時だけ作り直す
    if (this.townIconLayer) {
      const sig = g.settings.theme + '|' + g.towns.map((t) => `${t.hexId}:${t.owner}:${t.capital ? 1 : 0}:${t.population}`).join(',')
        + '|' + g.airports.map((a) => `${a.hexId}:${a.owner}`).join(',');
      if (sig !== this.townIconSig) {
        this.townIconSig = sig;
        this.townIconLayer.removeAll(true);
        if (g.settings.theme === 'modern') {
          for (const town of g.towns) {
            const kind = town.population >= 100000 ? 'city' : town.population >= 10000 ? 'town' : 'village';
            const keyName = `maptex_town_${kind}`;
            if (!this.textures.exists(keyName)) continue;
            const { x, y } = toPixel(town.at, size);
            // 表示幅と縦位置は試作画像の比率(市のビルだけ0.8倍)
            const spec = kind === 'city' ? { w: size * 1.22, dy: -size * 0.15 }
              : kind === 'town' ? { w: size * 1.57, dy: size * 0.06 }
              : { w: size * 1.73, dy: size * 0.17 };
            const img = this.add.image(x, y + spec.dy, keyName);
            img.setDisplaySize(spec.w, spec.w);
            this.townIconLayer.add(img);
          }
          // 空港も市・町・村と同じ写実寄りアイコン画像(滑走路+ターミナル+管制塔)
          if (this.textures.exists('maptex_airport')) {
            for (const airport of g.airports) {
              const { x, y } = toPixel(airport.at, size);
              const img = this.add.image(x, y + size * 0.08, 'maptex_airport');
              img.setDisplaySize(size * 1.6, size * 1.6);
              this.townIconLayer.add(img);
            }
          }
        }
      }
    }
    // 空港: 滑走路+管制塔のアイコンと所有リング(towns と同じ流儀)。
    // 現代戦テーマは写実寄りアイコン画像を使う(画像は townIconLayer 側)
    for (const airport of g.airports) {
      const { x, y } = toPixel(airport.at, size);
      const ring = airport.owner === 'p' ? player : airport.owner === 'e' ? enemy : NEUTRAL;
      gtw.lineStyle(4, ring, 1);
      gtw.strokeCircle(x, y, S * 0.62);
      gtw.fillStyle(0x000000, 0.28);
      gtw.fillEllipse(x, y + size * 0.42, size * 1.44, size * 0.32);
      if (g.settings.theme === 'modern' && this.textures.exists('maptex_airport')) continue;
      // 滑走路
      gtw.fillStyle(0x3c4652, 1);
      gtw.fillRect(x - S * 0.46, y + S * 0.1, S * 0.92, S * 0.2);
      gtw.lineStyle(2, 0xffffff, 0.9);
      for (let d = -0.3; d <= 0.3; d += 0.15) {
        gtw.lineBetween(x + S * d - S * 0.04, y + S * 0.2, x + S * d + S * 0.04, y + S * 0.2);
      }
      // 管制塔
      gtw.fillStyle(0x2f3b4c, 1);
      gtw.fillRect(x - S * 0.05, y - S * 0.34, S * 0.1, S * 0.42);
      gtw.fillStyle(0x7fc8e8, 1);
      gtw.fillRect(x - S * 0.13, y - S * 0.5, S * 0.26, S * 0.12);
    }
    // 港: 錨のアイコンと所有リング(towns・空港と同じ流儀)
    for (const port of g.ports) {
      const { x, y } = toPixel(port.at, size);
      const ring = port.owner === 'p' ? player : port.owner === 'e' ? enemy : NEUTRAL;
      gtw.lineStyle(4, ring, 1);
      gtw.strokeCircle(x, y, S * 0.5);
      // 錨: 暗い下地を太く、白を細く重ねて地形の上でも読めるようにする
      for (const [w, color] of [[S * 0.15, 0x22303c], [S * 0.08, 0xeaf6ff]] as const) {
        gtw.lineStyle(w, color, 1);
        gtw.strokeCircle(x, y - S * 0.33, S * 0.1); // 上部の輪
        gtw.lineBetween(x, y - S * 0.23, x, y + S * 0.34); // 軸
        gtw.lineBetween(x - S * 0.19, y - S * 0.07, x + S * 0.19, y - S * 0.07); // 横棒
        gtw.beginPath(); // 下部の弧
        gtw.arc(x, y + S * 0.02, S * 0.3, Math.PI * 0.12, Math.PI * 0.88, false);
        gtw.strokePath();
      }
      // 弧の両端の爪
      gtw.fillStyle(0xeaf6ff, 1);
      for (const sgn of [-1, 1]) {
        const ex = x + sgn * S * 0.28;
        const ey = y + S * 0.13;
        gtw.fillTriangle(ex, ey - S * 0.16, ex + sgn * S * 0.05, ey + S * 0.05, ex - sgn * S * 0.13, ey + S * 0.02);
      }
    }
  }

  private drawHighlight(g: Game): void {
    const size = HEX_SIZE;
    const gh = this.gHighlight;
    gh.clear();
    // 選択中ヘックス(ユニットの有無によらず左クリックで選択される)
    if (g.selectedHex) {
      const { x, y } = toPixel(g.selectedHex, size);
      gh.lineStyle(3, 0x22d3ee, 1);
      gh.strokePoints(hexCorners(x, y, size, 0.97), true);
      gh.fillStyle(0x22d3ee, 0.12);
      gh.fillPoints(hexCorners(x, y, size, 0.97), true);
    }
    const sel = g.selected;
    if (sel) {
      const { x, y } = toPixel(sel, size);
      gh.lineStyle(3, 0xffffff, 1);
      gh.strokePoints(hexCorners(x, y, size, 0.95), true);
      for (const d of getAttackTargets(g)) {
        const p = toPixel(d, size);
        gh.lineStyle(3, 0xff2d2d, 1);
        gh.strokePoints(hexCorners(p.x, p.y, size, 0.95), true);
      }
    }
    // townAt 参照を型チェックに使う(将来のホバー表示用)
    void townAt;
  }

  private drawUnits(g: Game): void {
    const size = HEX_SIZE;
    this.unitLayer.removeAll(true);
    const cs = getComputedStyle(document.documentElement);
    const player = hexToInt(cs.getPropertyValue('--pl').trim() || '#1f6fb5');
    const enemy = hexToInt(cs.getPropertyValue('--en').trim() || '#c2392f');
    for (const u of g.units) {
      if (u.hp <= 0 || u.carriedBy) continue; // 搭乗中の歩兵は盤面に描かない(3D側で小さく重ねる)
      const { x, y } = toPixel(u, size);
      const c = this.add.container(x, y);
      const circle = this.add.graphics();
      // 影(3Dモデル表示時も共通)
      circle.fillStyle(0x000000, 0.28);
      circle.fillEllipse(0, size * 0.42, size * 0.82, size * 0.3);
      const useModel = modelsActive && loadedModelKeys.has(`${g.defs[u.kind].model}:${u.side}`);
      if (!useModel) {
        circle.fillStyle(u.side === 'p' ? player : enemy, 1);
        circle.fillCircle(0, 0, size * 0.5);
      }
      if (g.selected === u) {
        circle.lineStyle(3, 0xffffff, 1);
        circle.strokeCircle(0, 0, size * 0.52);
      }
      if (!useModel) {
        const name = this.add.text(0, -1, g.defs[u.kind].short, {
          fontSize: `${Math.round(size * 0.5)}px`, color: '#ffffff', fontStyle: 'bold',
        }).setOrigin(0.5);
        c.add([circle, name]);
      } else {
        c.add([circle]);
      }
      if (u.side === 'p' && u.moved && u.acted) c.setAlpha(0.45);
      // 師団長ユニットには陣営の旗を立てる
      if ((g.delegations ?? []).some((d) => g.units[d.unit] === u)) {
        const flag = this.add.graphics();
        const px = size * 0.3;
        flag.lineStyle(2, 0xffffff, 1);
        flag.lineBetween(px, -size * 0.42, px, -size * 0.92);
        flag.fillStyle(u.side === 'p' ? player : enemy, 1);
        flag.fillTriangle(px, -size * 0.92, px, -size * 0.68, px + size * 0.34, -size * 0.8);
        flag.lineStyle(1, 0xffffff, 0.9);
        flag.strokeTriangle(px, -size * 0.92, px, -size * 0.68, px + size * 0.34, -size * 0.8);
        c.add(flag);
      }
      this.unitLayer.add(c);
    }
  }
}

export function createRenderer(parent: HTMLElement): Renderer {
  let phaserGame: Phaser.Game | null = null;

  return {
    start(g, cb) {
      boardBridge.game = g;
      boardBridge.cb = cb;
      if (phaserGame) {
        boardBridge.scene?.reset(g);
        return;
      }
      phaserGame = new Phaser.Game({
        type: Phaser.AUTO,
        parent,
        backgroundColor: '#20262e',
        scale: {
          mode: Phaser.Scale.RESIZE,
          width: '100%',
          height: '100%',
        },
        render: { antialias: true },
        scene: BoardScene,
      });
    },
    draw(g) {
      boardBridge.game = g;
      boardBridge.scene?.setGame(g);
      boardBridge.scene?.refresh();
    },
    fitView() {
      boardBridge.scene?.fitView();
    },
    playBattleFx(a, d) {
      boardBridge.scene?.playBattleFx(a, d);
    },
    playExplosion(at) {
      boardBridge.scene?.playExplosion(at);
    },
    playCaptureFx(at, side) {
      boardBridge.scene?.playCaptureFx(at, side);
    },
    getViewport() {
      return boardBridge.scene ? boardBridge.scene.getViewport() : null;
    },
    centerOnWorld(x, y) {
      boardBridge.scene?.centerOnWorld(x, y);
    },
    setCameraMoveHandler(cb) {
      boardBridge.onCameraMove = cb;
    },
    setProducePulse(on) {
      boardBridge.producePulse = on;
    },
    setPaneInsets(leftPx, rightPx) {
      boardBridge.paneInsets = { left: leftPx, right: rightPx };
      boardBridge.scene?.setPaneInsets(leftPx, rightPx);
    },
    centerOnTile(at) {
      boardBridge.scene?.centerOnTile(at);
    },
    isVisible(at) {
      return boardBridge.scene ? boardBridge.scene.isVisible(at) : true;
    },
    focusOn(u) {
      boardBridge.scene?.focusOn(u);
    },
    worldSize() {
      return boardBridge.scene ? boardBridge.scene.realWorldBounds() : { x: 0, y: 0, w: 1, h: 1 };
    },
  };
}
