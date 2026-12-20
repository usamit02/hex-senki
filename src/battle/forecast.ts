/**
 * 戦闘予測と、ゲーム状態から戦闘シーンパラメータへの変換。
 * 予測は状態を変更しない計算のみで、攻撃前ポップアップの表示と
 * シーン再生(撃破数・ダメージ)の両方に使う。状態への反映は
 * 既存の attack() が OK／アニメーション確定時に行う。
 */
import { neighbors } from '../game/hex';
import { calcDamage, pickWeapon, pickWeaponAfterMove } from '../game/rules';
import { tileAt, townAt } from '../game/state';
import type { Game, Tile, Unit, WeaponDef } from '../game/types';
import type {
  BattleAroundHex, BattleHexInfo, BattleModel, BattleParams,
  BattleTerrain, BattleType, BattleWeapon,
} from './types';

/** 盤面モデル名(units.json の model)から戦闘シーンモデルへの対応。無いものは再生しない */
const MODEL_MAP: Record<string, BattleModel> = {
  tank: 'tank',
  armored_car: 'armored',
  sam: 'sam',
  spg: 'spg',
  jet: 'jet',
  heli: 'heli',
  carrier: 'carrier',
  destroyer: 'destroyer',
  submarine: 'submarine',
  missile_boat: 'missile_boat',
  transport_ship: 'transport',
  ferry: 'ferry',
};

/**
 * この組み合わせで戦闘シーンを再生できるか。
 * 歩兵・トラック・補給車が関わる戦闘は当面表示しない
 * (モデル対応表に無いユニットはすべて対象外)。
 */
export function battleSceneModel(g: Game, u: Unit): BattleModel | null {
  return MODEL_MAP[g.defs[u.kind].model] ?? null;
}

export function canPlayBattleScene(g: Game, a: Unit, d: Unit): boolean {
  return battleSceneModel(g, a) !== null && battleSceneModel(g, d) !== null;
}

/** ゲームの武装定義から戦闘シーンの武器種別へ変換する */
export function battleWeaponOf(g: Game, u: Unit, w: WeaponDef): BattleWeapon {
  const model = battleSceneModel(g, u);
  if (w.sfx === 'torpedo') return 'torpedo';
  if (w.sfx === 'bomb') return 'depthCharge';
  if (w.sfx === 'missile') {
    // 対空ミサイル車両と艦船のミサイルは間接ミサイル描写、戦闘機・ヘリは直接ミサイル
    return model === 'sam' || g.defs[u.kind].domain === 'sea'
      ? 'missileIndirect' : 'missile';
  }
  if (w.sfx === 'cannon') return model === 'spg' ? 'indirect' : 'cannon';
  return 'autocannon';
}

export interface BattleForecast {
  weapon: WeaponDef;
  /** 防御側へ与えるダメージ */
  damage: number;
  /** 防御側の残HP(0以下なら全滅・沈没) */
  defHpAfter: number;
  counterWeapon: WeaponDef | null;
  /** 反撃ダメージ(反撃なしは0) */
  counterDamage: number;
  /** 攻撃側の残HP */
  atkHpAfter: number;
}

/**
 * 攻撃結果の事前計算(状態は変更しない)。
 * 武装選択・ダメージ計算は既存ルール(power×vs 最大、決定論)をそのまま使う。
 * 反撃ダメージは防御側HPが減った状態で計算する(attack() と同じ結果)。
 */
export function forecastBattle(g: Game, a: Unit, d: Unit): BattleForecast | null {
  const w = a.moved ? pickWeaponAfterMove(g, a, d) : pickWeapon(g, a, d);
  if (!w) return null;
  const damage = calcDamage(g, a, d, w);
  const defHpAfter = d.hp - damage;
  let counterWeapon: WeaponDef | null = null;
  let counterDamage = 0;
  if (defHpAfter > 0 && g.settings.counter) {
    counterWeapon = pickWeapon(g, d, a, undefined, true);
    if (counterWeapon) {
      const savedHp = d.hp;
      d.hp = defHpAfter;
      counterDamage = calcDamage(g, d, a, counterWeapon, true);
      d.hp = savedHp;
    }
  }
  return {
    weapon: w, damage, defHpAfter,
    counterWeapon, counterDamage, atkHpAfter: a.hp - counterDamage,
  };
}

function hexInfo(g: Game, t: Tile): BattleHexInfo {
  const town = townAt(g, t);
  const airport = g.airports.find((x) => x.hexId === t.id);
  const port = g.ports.find((x) => x.hexId === t.id);
  return {
    id: t.id, row: t.row, col: t.col, terrain: t.terrain,
    population: town ? town.population : 0,
    name: town ? town.name : null,
    road: t.hasRoad, river: t.hasRiver,
    airport: airport ? airport.name : null,
    port: port ? port.name : null,
  };
}

// 周囲8ヘックスの正規化スロット(テスト側 extractTerrainParams と同じ)
const AROUND_SLOTS: Array<[number, number]> = [
  [-186, 0], [-62, -107], [-62, 107], [0, -107], [0, 107],
  [124, -107], [124, 107], [186, 0],
];

/** 両軍ヘックス＋周囲8ヘックスの地形背景パラメータを抽出する */
export function extractBattleTerrain(g: Game, a: Unit, d: Unit): BattleTerrain | null {
  const atk = tileAt(g, a);
  const def = tileAt(g, d);
  if (!atk || !def) return null;
  const px = (t: Tile): [number, number] => [1.5 * t.x, Math.sqrt(3) * (t.z + t.x / 2)];
  const [pax, paz] = px(atk);
  const [pdx, pdz] = px(def);
  const vx = pdx - pax;
  const vz = pdz - paz;
  const len = Math.hypot(vx, vz) || 1;
  const cos = vx / len;
  const sin = vz / len;
  const scale = 124 / len;
  const seen = new Set([atk.id, def.id]);
  const around: BattleAroundHex[] = [];
  for (const c of [...neighbors(atk), ...neighbors(def)]) {
    const t = tileAt(g, c);
    if (!t || seen.has(t.id)) continue;
    seen.add(t.id);
    const [rx0, rz0] = px(t);
    const rx = rx0 - pax;
    const rz = rz0 - paz;
    const nx = (rx * cos + rz * sin) * scale - 62;
    const nz = (-rx * sin + rz * cos) * scale;
    let slot = AROUND_SLOTS[0];
    let best = Infinity;
    for (const s of AROUND_SLOTS) {
      const dd = (s[0] - nx) ** 2 + (s[1] - nz) ** 2;
      if (dd < best) { best = dd; slot = s; }
    }
    around.push({ ...hexInfo(g, t), dx: slot[0], dz: slot[1] });
  }
  return {
    source: 'game',
    atk: hexInfo(g, atk), def: hexInfo(g, def), around,
    direction: [def.x - atk.x, def.y - atk.y, def.z - atk.z],
    seed: ((atk.id * 1000003) ^ (def.id * 9176) ^ 20261211) >>> 0,
  };
}

function sideType(g: Game, u: Unit): BattleType {
  const domain = g.defs[u.kind].domain;
  return domain === 'sea' ? 'ship' : domain === 'air' ? 'air' : 'ground';
}

/** 予測結果から戦闘シーンパラメータを組み立てる */
export function buildBattleParams(
  g: Game, a: Unit, d: Unit, f: BattleForecast,
): BattleParams | null {
  const atkModel = battleSceneModel(g, a);
  const defModel = battleSceneModel(g, d);
  if (!atkModel || !defModel) return null;
  const terrain = extractBattleTerrain(g, a, d);
  const population = Math.max(
    terrain?.atk.population ?? 0, terrain?.def.population ?? 0);
  return {
    atk: {
      type: sideType(g, a), model: atkModel, name: g.defs[a.kind].name,
      weapon: battleWeaponOf(g, a, f.weapon),
      count: Math.max(1, Math.min(10, a.hp)), side: a.side,
    },
    def: {
      type: sideType(g, d), model: defModel, name: g.defs[d.kind].name,
      // 反撃が無い場合は防御側自身の武装で照準姿勢を決める
      // (攻撃側の間接射撃を流用すると戦車の砲身まで上を向いてしまう)
      weapon: f.counterWeapon
        ? battleWeaponOf(g, d, f.counterWeapon)
        : g.defs[d.kind].weapons[0]
          ? battleWeaponOf(g, d, g.defs[d.kind].weapons[0])
          : 'cannon',
      count: Math.max(1, Math.min(10, d.hp)), side: d.side,
    },
    kills: Math.max(0, Math.min(d.hp, f.damage)),
    counterKills: Math.max(0, Math.min(a.hp, f.counterDamage)),
    population,
    terrain,
    vegetation: true,
    quality: 'standard',
    sound: { enabled: true, volume: 0.7 },
  };
}
