/**
 * 戦闘シーンの公開型。
 * 描写エンジン(shared / renderer / environment / models / scene 等)は
 * テストページ(battle_param_test.html)からの移植で、ここで定義する
 * BattleParams を受け取って再生し、終了／スキップで解決する Promise を返す。
 * ゲーム側への戻り値は持たない(戦闘結果は決定論で、シーンは結果を描くだけ)。
 */

export type BattleType = 'ground' | 'air' | 'ship' | 'infantry';

export type BattleModel =
  | 'tank' | 'heli' | 'spg' | 'carrier' | 'destroyer'
  | 'submarine' | 'jet' | 'sam' | 'armored'
  | 'missile_boat' | 'transport' | 'ferry';

export type BattleWeapon =
  | 'cannon' | 'missile' | 'autocannon' | 'indirect'
  | 'missileIndirect' | 'torpedo' | 'depthCharge';

export interface BattleSideSpec {
  type: BattleType;
  model: BattleModel;
  /** ユニット名(表示用) */
  name: string;
  weapon: BattleWeapon;
  /** 機数。艦船ではHP(耐久度) */
  count: number;
  /** 陣営色の差し替え用: p=青、e=赤 */
  side: 'p' | 'e';
}

export interface BattleHexInfo {
  id: number;
  row: number;
  col: number;
  terrain: string;
  population: number;
  name: string | null;
  road: boolean;
  river: boolean;
  airport: string | null;
  port: string | null;
}

export interface BattleAroundHex extends BattleHexInfo {
  /** 正規化スロット位置(攻撃側(-62,0)・防御側(62,0)基準) */
  dx: number;
  dz: number;
}

export interface BattleTerrain {
  source: string;
  atk: BattleHexInfo;
  def: BattleHexInfo;
  around: BattleAroundHex[];
  direction: [number, number, number];
  seed: number;
}

export interface BattleParams {
  atk: BattleSideSpec;
  def: BattleSideSpec;
  /** 撃破数。防御側が艦船ならダメージ */
  kills: number;
  /** 反撃の撃破数。攻撃側が艦船ならダメージ。0なら反撃なし */
  counterKills: number;
  /** 市・町・村の描写用人口 */
  population: number;
  terrain: BattleTerrain | null;
  vegetation: boolean;
  quality: 'standard' | 'light';
  sound: { enabled: boolean; volume: number };
}

/** オーバーレイ側から描写エンジンへ渡す表示フック */
export interface BattleHooks {
  setPhase(text: string): void;
  setNames(text: string): void;
  setMessage(text: string | null): void;
  setControlsEnabled(enabled: boolean): void;
  setPausedLabel(paused: boolean): void;
  /** 新しい戦闘の最初のフレームを描画した直後に呼ばれる */
  onFirstFrame?(): void;
}
