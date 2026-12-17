import { distance, equals, key, neighbors } from '../../hex';
import {
  attack, canAttackTarget, cargoList, confirmUnit, moveUnit, pickWeapon, pickWeaponAfterMove,
  calcDamage, reachable,
} from '../../rules';
import { airportAt, capitalOf, liveUnits, tileAt, townAt, townIncome } from '../../state';
import { TERRAINS } from '../../terrain';
import type { Cube, Game, Side, Tile, Unit, WeaponDef } from '../../types';
import type { AiAction, Personality } from '../types';
import type { Ctx } from './planner';
import { facilityCaptureValue } from './strategy';

/**
 * 戦術層(連携交戦)。師団(戦略層)は無視し、戦闘ユニットだけを師団横断で参加させる。
 *
 * 従来の戦術判断は、ユニット1体が「自分の戦果」と「敵複数から受ける見込み損失」を
 * 脅威ペナルティ(係数0.22)で比較していたため、孤立した敵以外にはほぼ攻撃できず、
 * 両軍が距離を保ったまま睨み合う展開になっていた。本モジュールでは代わりに:
 *
 * 1. 突破口の候補(基準ユニット)を最大3つ選ぶ。town の上や山・森など防御側に有利な
 *    地形にいる最前線の敵を優先する。
 * 2. 候補ごとに、その周辺(戦術エリア)へ今ターン攻撃できる自軍戦闘ユニットと、
 *    エリア内の敵だけに絞り、実ダメージ(決定論戦闘)で連携攻撃の順序を組み立てる。
 *    撃破で空いたヘックスや ZOC の変化は、実エンジンに適用しながら逐次反映する。
 * 3. 戦果の合計と損失(反撃の実ダメージ+生き残った敵が次ターンに与える実ダメージ)を
 *    ゴールド換算で比較し、見合う候補だけを実行する。係数による割引はしない。
 * 4. 交戦に参加できなかった近傍の戦闘ユニットは、孤立防止のためエリアへ追従させる。
 *    (1体だけの損失計算はしない)
 * 5. 交戦圏外でも、孤立した敵(反撃以外に次ターンの報復が届かない敵)への攻撃は
 *    1対1の実数比較で判断する。戦闘機の単独特攻もこの枠組みで扱う。
 *    孤立していなくても、反撃+全敵からの報復が1HP分以下の「損害がほぼない攻撃」
 *    (フリーショット)は実行する。占領がらみの撃破には占領複利利益(収入×10ターン、
 *    戦略レイヤーと共通の換算レート)を上乗せして評価する: 敵の占領役の撃破は
 *    「奪えたであろう town の収入10ターン分」、自軍の占領役を次ターンに殺せる
 *    位置にいる敵の撃破は「守れる占領の収入10ターン分」(歩兵は素のコストが安く、
 *    占領価値で数えないと誰も仕掛けない/守らないため)。
 * 6. 踏み込みの判断は、戦力・経済力(保有ユニット+占領 town の収入)で優位な側ほど
 *    損失を割り引く。劣位な側には補正を掛けない。
 * 7. ヒット&アウェイ: 突出して孤立したユニットが、その場に留まれば全滅する見込みの
 *    場合は、フェーズの冒頭で速やかに後退させる。
 *
 * 評価はミラー盤面へ実エンジンで適用して行い、見送る場合はユニットオブジェクトを
 * 保持したまま値を書き戻す(師団などの参照を壊さないため)。
 */

export interface TacticsDeps {
  isCombatKind(g: Game, kind: string): boolean;
  isIndirectUnit(g: Game, kind: string): boolean;
  isOutOfAmmoCombat(g: Game, u: Unit): boolean;
  fuelSafeAfter(ctx: Ctx, u: Unit, dest: Tile, cost: number): boolean;
  blocksCapture(g: Game, side: Side, t: Tile): boolean;
  moveTowardPoint(ctx: Ctx, u: Unit, point: Cube, personality: Personality, guarded?: boolean): boolean;
  threatAt(g: Game, side: Side, at: Cube, kind: string): number;
  /**
   * 大戦果の演出セリフの通知(任意)。交戦が確定した瞬間に呼ばれ、受け手は
   * 直ちに音声合成を始める。再生は行動リスト内の { type: 'cheer' } マーカーが
   * 実行された時点で行われる。逐次実行モードでのみ planner が注入する
   */
  notifyCheer?: (line: string) => void;
}

/** 基準ヘックスから戦術エリアとする距離 */
const AREA_R = 2;
/** 比較検討する基準ユニットの数 */
const MAX_CANDIDATES = 3;
/** 1ターンに実施する交戦の上限 */
const MAX_ENGAGEMENTS = 3;
/** 1交戦に参加させる自軍ユニットの上限 */
const MAX_ATTACKERS = 8;
/** 戦術評価に使う時間の目安(これを超えたら新しい交戦・候補の評価を始めない) */
const TIME_BUDGET_MS = 8000;

const idxOf = (g: Game, u: Unit): number => g.units.indexOf(u);
/** 1HPあたりの価値(ゴールド換算)。戦果と損失を同じ通貨で比べるために使う */
const perHp = (g: Game, kind: string): number => g.defs[kind].cost / g.defs[kind].hp;
/** ユニット残存価値(コスト×残HP/最大HP)。撃破ボーナスは置かない:
 * 撃破した敵が報復できない効果は報復シミュレーションで自動的に入る */
const residualOf = (g: Game, u: Unit): number => u.hp > 0 ? g.defs[u.kind].cost * u.hp / g.defs[u.kind].hp : 0;

// ---------- 評価用の一時適用と巻き戻し(オブジェクト同一性を保つ) ----------

interface SavedUnit {
  hp: number; ammo: Record<string, number>; fuel: number;
  x: number; y: number; z: number; moved: boolean; acted: boolean; from: Unit['from'];
}
interface SavedState {
  units: SavedUnit[];
  townOwners: Array<Side | null>;
  airportOwners: Array<Side | null>;
  portOwners: Array<Side | null>;
  cityOwners: Array<[string, Side | null]>;
  gold: Record<Side, number>;
  over: boolean;
}

function saveState(g: Game): SavedState {
  return {
    units: g.units.map((u) => ({
      hp: u.hp, ammo: { ...u.ammo }, fuel: u.fuel, x: u.x, y: u.y, z: u.z,
      moved: u.moved, acted: u.acted, from: u.from,
    })),
    townOwners: g.towns.map((t) => t.owner),
    airportOwners: g.airports.map((a) => a.owner),
    portOwners: g.ports.map((a) => a.owner),
    cityOwners: [...g.tiles.values()].filter((t) => t.city).map((t) => [key(t), t.city!.owner] as [string, Side | null]),
    gold: { ...g.gold },
    over: g.over,
  };
}

function loadState(g: Game, s: SavedState): void {
  g.units.forEach((u, i) => {
    const v = s.units[i];
    if (!v) return;
    u.hp = v.hp; u.ammo = { ...v.ammo }; u.fuel = v.fuel;
    u.x = v.x; u.y = v.y; u.z = v.z; u.moved = v.moved; u.acted = v.acted; u.from = v.from;
  });
  g.towns.forEach((t, i) => { t.owner = s.townOwners[i]; });
  g.airports.forEach((a, i) => { a.owner = s.airportOwners[i]; });
  g.ports.forEach((a, i) => { a.owner = s.portOwners[i]; });
  for (const [k, owner] of s.cityOwners) {
    const t = g.tiles.get(k);
    if (t?.city) t.city.owner = owner;
  }
  g.gold = { ...s.gold };
  g.over = s.over;
}

// ---------- 候補ユニットの絞り込み ----------

/** 戦術フェーズに参加できる自軍戦闘ユニットか(師団は無視する) */
function isTacticsUnit(ctx: Ctx, deps: TacticsDeps, u: Unit): boolean {
  const { g, side } = ctx;
  if (u.hp <= 0 || u.acted || u.carriedBy) return false;
  if (ctx.scopeUnits && !ctx.scopeUnits.has(u)) return false;
  if (!deps.isCombatKind(g, u.kind)) return false;
  if (cargoList(g, u).length > 0) return false; // 歩兵搭載中は輸送役に徹する
  if (deps.isOutOfAmmoCombat(g, u)) return false; // 弾切れは単独補給フェーズの担当
  return u.side === side;
}

function friendlyPool(ctx: Ctx, deps: TacticsDeps): Unit[] {
  return liveUnits(ctx.g, ctx.side).filter((u) => isTacticsUnit(ctx, deps, u));
}

// ---------- 攻撃選択肢 ----------

interface AttackOption {
  attacker: Unit;
  /** 移動先。null は現在位置から攻撃 */
  dest: Tile | null;
  cost: number;
  target: Unit;
  dmg: number;
  /** 与ダメージ+撃破ボーナスのゴールド換算(予測) */
  gain: number;
  /** 反撃で受ける損失のゴールド換算(予測) */
  counterLoss: number;
}

/** 攻撃側が dest にいるものとして、反撃損失を実ダメージで予測する */
function predictCounterLoss(g: Game, attacker: Unit, dest: Tile | null, target: Unit, dmg: number): number {
  if (!g.settings.counter || dmg >= target.hp) return 0;
  const savedPos = { x: attacker.x, y: attacker.y, z: attacker.z };
  const savedHp = target.hp;
  if (dest) { attacker.x = dest.x; attacker.y = dest.y; attacker.z = dest.z; }
  target.hp = savedHp - dmg;
  let loss = 0;
  const cw = pickWeapon(g, target, attacker);
  if (cw) {
    const counter = calcDamage(g, target, attacker, cw, true);
    loss = Math.min(counter, attacker.hp) * perHp(g, attacker.kind);
  }
  target.hp = savedHp;
  attacker.x = savedPos.x; attacker.y = savedPos.y; attacker.z = savedPos.z;
  return loss;
}

/**
 * 占領役を撃破する追加価値: その歩兵が奪えたであろう town の収入10ターン分
 * (占領価値の換算レート。2026-12-08 仕様で戦略レイヤーと統一)。
 * 歩兵自体のコストは安く、素の価値計算だけでは誰も仕掛けないため
 */
function captureDenialPremium(g: Game, target: Unit): number {
  const def = g.defs[target.kind];
  if (!def.canCapture) return 0;
  let best = 0;
  for (const t of g.towns) {
    if (t.owner === target.side) continue;
    if (distance(target, t.at) > def.move * 2) continue;
    best = Math.max(best, townIncome(t.population, g.incomeMedianPop));
  }
  return best * 10;
}

/**
 * 占領がらみの撃破の追加価値(占領複利利益)。captureDenialPremium に加えて、
 * 自軍の占領役(またはその輸送側)を次ターンに殺せる位置にいる武装した敵の撃破は、
 * その占領役が狙う town の収入10ターン分を「守れる占領」として上乗せする。
 * 占領に絡む交戦を、ユニット価格だけの交換より有利に数えるためのもの
 */
function occupationPremium(ctx: Ctx, target: Unit): number {
  const { g, side } = ctx;
  let premium = captureDenialPremium(g, target);
  const tdef = g.defs[target.kind];
  if (tdef.weapons.length === 0) return premium;
  for (const inf of liveUnits(g, side)) {
    if (!g.defs[inf.kind].canCapture || inf.hp <= 0) continue;
    const obj = ctx.occTargets.get(inf);
    if (!obj?.town) continue;
    // 搭載中の占領役は輸送側ごと殺されるため、脅威の対象は輸送側で測る
    const victim = inf.carriedBy ?? inf;
    const vcat = g.defs[victim.kind].category;
    let dmg = 0;
    let range = 0;
    for (const w of tdef.weapons) {
      if ((w.vs?.[vcat] ?? 0) <= 0) continue;
      range = Math.max(range, w.range);
      dmg = Math.max(dmg, calcDamage(g, target, victim, w));
    }
    if (dmg < victim.hp) continue; // 殺せない脅威は占領を止めない
    if (distance(target, victim) > tdef.move + range) continue; // 次ターンに届かない
    premium = Math.max(premium, townIncome(obj.town.population, g.incomeMedianPop) * 10);
  }
  return premium;
}

/** 与ダメージ側の戦果(予測)。搭載ユニットへの巻き添えも概算で含める */
function predictGain(ctx: Ctx, target: Unit, dmg: number): number {
  const g = ctx.g;
  let gain = Math.min(dmg, target.hp) * perHp(g, target.kind);
  if (dmg >= target.hp) {
    gain += occupationPremium(ctx, target);
    for (const c of cargoList(g, target)) gain += c.hp * perHp(g, c.kind);
  } else {
    for (const c of cargoList(g, target)) {
      const collateral = Math.min(c.hp, Math.round((dmg / g.defs[target.kind].hp) * g.defs[c.kind].hp));
      gain += collateral * perHp(g, c.kind);
    }
  }
  return gain;
}

/**
 * 攻撃ユニット1体について、標的ごとに最良の攻撃選択肢を返す。
 * 移動後の攻撃は射程1の武装のみ(エンジンの規則どおり)。
 */
function attackOptions(ctx: Ctx, deps: TacticsDeps, u: Unit, targets: Unit[]): AttackOption[] {
  const { g, side } = ctx;
  const out: AttackOption[] = [];
  const myTile = tileAt(g, u);
  if (!myTile) return out;
  // 留まっても失われるユニットは、攻撃先の燃料安全を問わない(落ちるか撃たれるかの二択なら撃つ)
  const doomed = isDoomed(ctx, deps, u);
  const consider = (dest: Tile | null, cost: number, target: Unit, w: WeaponDef | null): void => {
    if (!w || target.hp <= 0) return;
    const dmg = calcDamage(g, u, target, w);
    const opt: AttackOption = {
      attacker: u, dest, cost, target, dmg,
      gain: predictGain(ctx, target, dmg),
      counterLoss: predictCounterLoss(g, u, dest, target, dmg),
    };
    const prev = out.find((o) => o.target === target);
    if (!prev) { out.push(opt); return; }
    const net = opt.gain - opt.counterLoss;
    const prevNet = prev.gain - prev.counterLoss;
    if (net > prevNet || (net === prevNet && (opt.dest === null && prev.dest !== null))) out[out.indexOf(prev)] = opt;
  };
  // 現在位置からの攻撃(全武装が使える)
  for (const t of targets) {
    if (t.hp <= 0) continue;
    if (!canAttackTarget(g, u, t)) continue;
    const w = u.moved ? pickWeaponAfterMove(g, u, t) : pickWeapon(g, u, t);
    consider(null, 0, t, w);
  }
  // 移動後の攻撃(射程1の武装のみ)。移動先は標的に隣接する範囲に限る
  if (!u.moved) {
    const near = new Set<string>();
    for (const t of targets) {
      if (t.hp <= 0) continue;
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const dz = -dx - dy;
        if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) > 1) continue;
        near.add(key({ x: t.x + dx, y: t.y + dy, z: t.z + dz }));
      }
    }
    if (near.size > 0) {
      const reach = reachable(g, u);
      for (const [k, cost] of reach) {
        if (!near.has(k)) continue;
        const dest = g.tiles.get(k);
        if (!dest || equals(dest, u)) continue;
        if (deps.blocksCapture(g, side, dest)) continue; // 占領用ヘックスは歩兵のために空ける
        if (!doomed && !deps.fuelSafeAfter(ctx, u, dest, cost)) continue;
        for (const t of targets) {
          if (t.hp <= 0) continue;
          consider(dest, cost, t, pickWeaponAfterMove(g, u, t, distance(dest, t)));
        }
      }
    }
  }
  return out;
}

// ---------- 次ターンの報復(実ダメージ) ----------

/** 敵ユニット e が、現在の盤面で victim に対して行える最良の攻撃のダメージと価値 */
function enemyBestAttack(g: Game, e: Unit, victim: Unit): { dmg: number; value: number } {
  let bestDmg = 0;
  const test = (w: WeaponDef | null): void => {
    if (!w) return;
    const dmg = calcDamage(g, e, victim, w);
    if (dmg > bestDmg) bestDmg = dmg;
  };
  test(pickWeapon(g, e, victim));
  const reach = reachable(g, e);
  for (const [k] of reach) {
    const t = g.tiles.get(k);
    if (!t || equals(t, e)) continue;
    test(pickWeaponAfterMove(g, e, victim, distance(t, victim)));
  }
  if (bestDmg <= 0) return { dmg: 0, value: 0 };
  const capped = Math.min(bestDmg, victim.hp);
  return { dmg: bestDmg, value: capped * perHp(g, victim.kind) };
}

/**
 * 間接射撃ユニットへの直接射撃の報復が、味方の連携で防がれ得るか。
 * まだ行動していない味方戦闘ユニットが、そのユニットに隣接するヘックスへ
 * 移動できれば、次ターンまでに味方 ZOC でカバーされる見込みとして、
 * 直接射撃(射程2以下)の敵からの報復を数えない。間接射撃同士の撃ち合いは
 * ZOC では防げないので対象外。脅威そのものを撃破で排除できる場合は、
 * そもそも報復側に残らないため、ここでは扱わない
 */
function coverableByFriends(ctx: Ctx, deps: TacticsDeps, victim: Unit): boolean {
  const { g, side } = ctx;
  for (const f of liveUnits(g, side)) {
    if (f === victim || f.hp <= 0 || f.acted || f.moved || f.carriedBy) continue;
    if (!deps.isCombatKind(g, f.kind)) continue;
    const reach = reachable(g, f);
    for (const n of neighbors(victim)) if (reach.has(key(n))) return true;
  }
  return false;
}

function retaliationBlocked(ctx: Ctx, deps: TacticsDeps, e: Unit, victim: Unit): boolean {
  if (!deps.isIndirectUnit(ctx.g, victim.kind)) return false;
  const maxRange = Math.max(0, ...ctx.g.defs[e.kind].weapons.map((w) => w.range));
  if (maxRange > 2) return false; // 間接射撃の報復は ZOC で防げない
  return coverableByFriends(ctx, deps, victim);
}

/** 陣営の総合力: 保有ユニットのコスト合計 + 占領 town の収入×10(経済力の重み) */
function sidePower(g: Game, side: Side): number {
  let p = 0;
  for (const u of liveUnits(g, side)) p += g.defs[u.kind].cost;
  for (const t of g.towns) if (t.owner === side) p += townIncome(t.population, g.incomeMedianPop) * 10;
  return p;
}

/** 自軍が優位なほど損失を割り引く係数(1〜3)。互角・劣位では 1(補正なし) */
function advantageFactor(ctx: Ctx): number {
  const own = sidePower(ctx.g, ctx.side);
  const foeP = sidePower(ctx.g, ctx.foe);
  if (foeP <= 0) return 3;
  return Math.min(3, Math.max(1, own / foeP));
}

// ---------- 交戦の評価と実行 ----------

interface EngagementResult {
  refAt: Cube;
  participants: Unit[];
  /** 追従対象になり得る、参加しなかった近傍ユニット */
  bystanders: Unit[];
  /** 実測の戦果(敵に与えた経済価値損失、gold換算) */
  gain: number;
  /** 実測の損失(反撃+次のターンの集中報復、gold換算) */
  loss: number;
  /** この交戦で攻撃した自軍ユニットの数 */
  attackers: number;
}

interface Buf { actions: AiAction[]; summary: string[] }

/** 攻撃を実エンジンで適用し、実測の戦果・損失を返す。killLoss は撃破された自軍分の喪失 */
function applyOption(ctx: Ctx, opt: AttackOption, buf: Buf): { gain: number; loss: number; killLoss: number } {
  const { g } = ctx;
  const u = opt.attacker;
  const target = opt.target;
  const friendliesBefore = new Map<Unit, number>(liveUnits(g, ctx.side).map((x) => [x, x.hp]));
  const targetBefore = target.hp;
  const denial = occupationPremium(ctx, target);
  const cargoBefore = new Map<Unit, number>(cargoList(g, target).map((c) => [c, c.hp]));
  if (opt.dest && !equals(opt.dest, u)) {
    buf.actions.push({ type: 'move', unit: idxOf(g, u), hex: key(opt.dest) });
    moveUnit(g, u, opt.dest, opt.cost);
  }
  let gain = 0;
  let loss = 0;
  let killLoss = 0;
  if (target.hp > 0 && canAttackTarget(g, u, target)) {
    buf.actions.push({ type: 'attack', unit: idxOf(g, u), target: idxOf(g, target) });
    attack(g, u, target);
    gain += Math.max(0, targetBefore - Math.max(0, target.hp)) * perHp(g, target.kind);
    if (targetBefore > 0 && target.hp <= 0) {
      gain += denial;
      buf.summary.push(`敵の${g.defs[target.kind].name}を撃破`);
    }
    for (const [c, hp] of cargoBefore) {
      gain += Math.max(0, hp - Math.max(0, c.hp)) * perHp(g, c.kind);
      
    }
  }
  for (const [x, hp] of friendliesBefore) {
    if (x.hp < hp) {
      const v = (hp - Math.max(0, x.hp)) * perHp(g, x.kind);
      loss += v;
      if (x.hp <= 0) {
        killLoss += v;
        buf.summary.push(`味方の${g.defs[x.kind].name}が撃破された`);
      }
    }
  }
  return { gain, loss, killLoss };
}

/**
 * 盤面価値(陣営別): ユニット残存価値の合計 + 占領town収入×10ターン
 * + 空港・港の優先価値×10ターン。搭載ユニットも残存価値に含める
 * (損害は輸送+搭乗ユニットで計算する)
 */
function sideValue(ctx: Ctx, side: Side): number {
  const { g } = ctx;
  let v = 0;
  for (const u of g.units) if (u.side === side && u.hp > 0) v += residualOf(g, u);
  for (const t of g.towns) if (t.owner === side) v += townIncome(t.population, g.incomeMedianPop) * 10;
  for (const a of g.airports) if (a.owner === side) v += facilityCaptureValue(g, side, a.at, 'airport') * 10;
  for (const a of g.ports) if (a.owner === side) v += facilityCaptureValue(g, side, a.at, 'port') * 10;
  return v;
}

interface EnemyOption {
  unit: Unit;
  dest: Tile | null;
  cost: number;
  target: Unit | null;
  capture: { kind: 'town' | 'airport' | 'port'; at: Cube } | null;
  net: number;
}

/**
 * 敵フェーズ(攻撃+占領)の逐次シミュレーション。
 * 自軍攻撃と同じく実エンジンに1手ずつ適用する: ZOC・撃破で空いたヘックス・
 * 占有の競合・反撃(報復への反撃を含む)が正確に入る。
 * 敵は毎手、価値交換(与える残存価値損失 - 反撃で受ける損失)が最大の手を選ぶ。
 * 攻撃対象は射程内の味方全員。占領は到達できる town・空港・港への移動で、
 * 価値は収入×10ターンの振れ幅(自軍所有なら奪取で二重に効く)。
 * 呼び出し側で saveState/loadState により巻き戻すこと
 */
function simulateEnemyPhase(ctx: Ctx, _deps: TacticsDeps, deadline: number): void {
  const { g, side, foe } = ctx;
  const acted = new Set<Unit>();
  for (let step = 0; step < 64; step++) {
    if (g.over || Date.now() > deadline) break;
    let best: EnemyOption | null = null;
    const friendlies = liveUnits(g, side).filter((u) => !u.carriedBy);
    for (const e of liveUnits(g, foe)) {
      if (e.carriedBy || acted.has(e) || e.hp <= 0) continue;
      const edef = g.defs[e.kind];
      // 攻撃選択肢(現在位置 + 移動後)
      if (edef.weapons.length > 0) {
        const maxRange = Math.max(...edef.weapons.map((w) => w.range));
        const targets = friendlies.filter((v) => distance(e, v) <= edef.move + maxRange + 1);
        if (targets.length > 0) {
          const consider = (dest: Tile | null, cost: number, target: Unit, w: WeaponDef | null): void => {
            if (!w || target.hp <= 0) return;
            const dmg = calcDamage(g, e, target, w);
            let gain = Math.min(dmg, target.hp) * perHp(g, target.kind);
            for (const c of cargoList(g, target)) {
              const collateral = Math.min(c.hp, Math.round((dmg / g.defs[target.kind].hp) * g.defs[c.kind].hp));
              gain += collateral * perHp(g, c.kind);
            }
            const net = gain - predictCounterLoss(g, e, dest, target, dmg);
            if (!best || net > best.net) best = { unit: e, dest, cost, target, capture: null, net };
          };
          for (const t of targets) {
            if (canAttackTarget(g, e, t)) consider(null, 0, t, pickWeapon(g, e, t));
          }
          const reach = reachable(g, e);
          const near = new Set<string>();
          for (const t of targets) {
            for (const n of neighbors(t)) near.add(key(n));
          }
          for (const [k, cost] of reach) {
            if (!near.has(k)) continue;
            const dest = g.tiles.get(k);
            if (!dest || equals(dest, e)) continue;
            for (const t of targets) {
              if (distance(dest, t) !== 1) continue;
              consider(dest, cost, t, pickWeaponAfterMove(g, e, t, 1));
            }
          }
        }
      }
      // 占領選択肢(到達できる施設へ移動して占領)
      if (edef.canCapture) {
        const reach = reachable(g, e);
        const facilities: Array<{ kind: 'town' | 'airport' | 'port'; at: Cube; owner: Side | null; value: number }> = [
          ...g.towns.filter((t) => t.owner !== foe).map((t) => ({
            kind: 'town' as const, at: t.at, owner: t.owner,
            value: townIncome(t.population, g.incomeMedianPop) * 10 * (t.owner === side ? 2 : 1),
          })),
          ...g.airports.filter((a) => a.owner !== foe).map((a) => ({
            kind: 'airport' as const, at: a.at, owner: a.owner,
            value: facilityCaptureValue(g, foe, a.at, 'airport') * 10 * (a.owner === side ? 2 : 1),
          })),
          ...g.ports.filter((a) => a.owner !== foe).map((a) => ({
            kind: 'port' as const, at: a.at, owner: a.owner,
            value: facilityCaptureValue(g, foe, a.at, 'port') * 10 * (a.owner === side ? 2 : 1),
          })),
        ];
        for (const f of facilities) {
          if (distance(e, f.at) > edef.move + 1) continue;
          const dest = tileAt(g, f.at);
          if (!dest) continue;
          const cost = reach.get(key(dest));
          if (cost === undefined) continue;
          if (!best || f.value > best.net) {
            best = { unit: e, dest, cost, target: null, capture: { kind: f.kind, at: f.at }, net: f.value };
          }
        }
      }
    }
    if (!best || best.net <= 0) break;
    const b: EnemyOption = best;
    if (b.dest && !equals(b.dest, b.unit)) moveUnit(g, b.unit, b.dest, b.cost);
    if (b.target && b.target.hp > 0 && canAttackTarget(g, b.unit, b.target)) {
      attack(g, b.unit, b.target); // 反撃はエンジンが処理する
    } else if (b.capture) {
      if (b.capture.kind === 'town') {
        const t = townAt(g, b.capture.at);
        if (t) t.owner = foe;
      } else if (b.capture.kind === 'airport') {
        const a = airportAt(g, b.capture.at);
        if (a) a.owner = foe;
      } else {
        const a = g.ports.find((p) => equals(p.at, b.capture!.at));
        if (a) a.owner = foe;
      }
      b.unit.moved = true;
      b.unit.acted = true;
    }
    acted.add(b.unit);
  }
}

/**
 * プラン(自軍の行動列が適用済みの盤面)について、敵フェーズまで含めた
 * 純利益を測る。戦果 = 敵価値の減少、損失 = 自軍価値の減少。
 * 損失は経済優位係数で割り引く(同じ損失でも補充能力で実ダメージが違うため)。
 * 呼び出し側で巻き戻すこと
 */
function planNetAfterEnemyPhase(
  ctx: Ctx, deps: TacticsDeps, deadline: number,
  ownBefore: number, foeBefore: number, townObjectiveValue: number,
): number {
  const { side, foe } = ctx;
  simulateEnemyPhase(ctx, deps, deadline);
  const gain = (foeBefore - sideValue(ctx, foe)) + townObjectiveValue;
  const loss = ownBefore - sideValue(ctx, side);
  return gain * ctx.commander.aggression
    - (ctx.commander.defense / ctx.commander.risk) * (loss / advantageFactor(ctx));
}

/**
 * 基準ユニット周辺の交戦を評価する。
 * 攻撃列は総当たり(分枝限定)で探索し、各候補は敵フェーズ(攻撃+占領)の
 * 逐次シミュレーションまで含めて正確に評価する。「留まる場合」「後退プラン」
 * とも比較し、交戦しないことによる損失より交戦が得な場合だけ実行する。
 * 見合わなければ盤面を巻き戻して null を返す。
 */
function evaluateEngagement(ctx: Ctx, deps: TacticsDeps, ref: Unit, t0: number): EngagementResult | null {
  const { g, commander } = ctx;
  const refAt: Cube = { x: ref.x, y: ref.y, z: ref.z };
  const saved = saveState(g);
  const targets = liveUnits(g, ctx.foe).filter((e) => !e.carriedBy && distance(e, refAt) <= AREA_R);
  const pool = friendlyPool(ctx, deps)
    .map((u) => ({ u, opts: attackOptions(ctx, deps, u, targets) }))
    .filter((x) => x.opts.length > 0)
    .sort((a, b) => distance(a.u, refAt) - distance(b.u, refAt))
    .slice(0, MAX_ATTACKERS)
    .map((x) => x.u);
  if (pool.length === 0 || targets.length === 0) { loadState(g, saved); return null; }
  const deadline = t0 + TIME_BUDGET_MS;
  const ownBefore = sideValue(ctx, ctx.side);
  const foeBefore = sideValue(ctx, ctx.foe);
  // 交戦エリア内の師団占領目標 town の価値(planner の割り当てが前提。
  // 占領できるかは tactics で数ターン予測しない)
  let townObjectiveValue = 0;
  for (const o of ctx.occTargets.values()) {
    if (!o.town || distance(o.at, refAt) > AREA_R + 2) continue;
    townObjectiveValue = Math.max(townObjectiveValue,
      townIncome(o.town.population, g.incomeMedianPop) * 10 * (o.town.owner === ctx.foe ? 2 : 1));
  }

  // 基準プラン1: 留まる場合(敵フェーズのみ)
  const stayNet = planNetAfterEnemyPhase(ctx, deps, deadline, ownBefore, foeBefore, 0);
  loadState(g, saved);

  // 基準プラン2: 後退プラン(参加可能ユニットを脅威最小の到達ヘックスへ下げる)
  let retreatNet = -Infinity;
  let retreatBuf: Buf | null = null;
  {
    const buf: Buf = { actions: [], summary: [] };
    for (const u of pool) {
      if (u.hp <= 0 || u.acted) continue;
      const myTile = tileAt(g, u);
      if (!myTile) continue;
      const curThreat = deps.threatAt(g, ctx.side, myTile, u.kind);
      if (curThreat <= 0) continue;
      let best: Tile | null = null;
      let bestThreat = curThreat;
      const reach = reachable(g, u);
      for (const [k] of reach) {
        const t = g.tiles.get(k);
        if (!t || equals(t, u)) continue;
        if (deps.blocksCapture(g, ctx.side, t)) continue;
        const th = deps.threatAt(g, ctx.side, t, u.kind);
        if (th < bestThreat) { bestThreat = th; best = t; }
      }
      if (best) {
        buf.actions.push({ type: 'move', unit: idxOf(g, u), hex: key(best) });
        moveUnit(g, u, best, reach.get(key(best)) ?? 0);
        buf.actions.push({ type: 'confirm', unit: idxOf(g, u) });
        confirmUnit(g, u);
      }
    }
    if (buf.actions.length > 0) {
      retreatNet = planNetAfterEnemyPhase(ctx, deps, deadline, ownBefore, foeBefore, 0);
      retreatBuf = buf;
    }
    loadState(g, saved);
  }
  const baselineNet = Math.max(stayNet, retreatNet);

  // 交戦プラン: 攻撃列の総当たり探索(分枝限定)
  // 各ノードで「ここで攻撃を終えた場合」の純利益(敵フェーズ込み)を評価し、
  // 上限(残り標的の残存価値+town価値)で枝を切る
  let bestNet = baselineNet;
  const bestHolder: { buf: Buf | null } = { buf: null };
  let bestParticipants: Unit[] = [];
  let bestGain = 0;
  let bestLoss = 0;
  const adv = advantageFactor(ctx);
  const search = (used: Set<Unit>, buf: Buf, participants: Unit[], gainSoFar: number, lossSoFar: number): void => {
    if (g.over || Date.now() > deadline) return;
    // 現在の列を候補として評価(敵フェーズ込み)。評価後は攻撃列の状態に戻す
    if (participants.length > 0) {
      const beforeEval = saveState(g);
      const net = planNetAfterEnemyPhase(ctx, deps, deadline, ownBefore, foeBefore, townObjectiveValue);
      loadState(g, beforeEval);
      if (net > bestNet) {
        bestNet = net;
        bestHolder.buf = { actions: [...buf.actions], summary: [...buf.summary] };
        bestParticipants = [...participants];
        bestGain = gainSoFar + townObjectiveValue;
        bestLoss = lossSoFar;
      }
    }
    // 分枝限定: 残り標的を全て撃破しても最良値を超えられない枝は切る
    const remainingTargetValue = targets
      .filter((t) => t.hp > 0)
      .reduce((sum, t) => sum + residualOf(g, t), 0);
    const upperBound = (gainSoFar + remainingTargetValue + townObjectiveValue) * commander.aggression
      - (commander.defense / commander.risk) * (lossSoFar / adv);
    if (upperBound <= bestNet) return;
    // 次の攻撃手の候補(即時損得の降順で良い列を先に見つける)
    const options: AttackOption[] = [];
    for (const u of pool) {
      if (used.has(u) || u.hp <= 0 || u.acted) continue;
      const aliveTargets = targets.filter((t) => t.hp > 0);
      options.push(...attackOptions(ctx, deps, u, aliveTargets));
    }
    options.sort((a, b) => (b.gain - b.counterLoss) - (a.gain - a.counterLoss));
    for (const opt of options) {
      if (Date.now() > deadline) return;
      const before = saveState(g);
      const childBuf: Buf = { actions: [...buf.actions], summary: [...buf.summary] };
      const r = applyOption(ctx, opt, childBuf);
      used.add(opt.attacker);
      participants.push(opt.attacker);
      search(used, childBuf, participants, gainSoFar + r.gain, lossSoFar + r.loss);
      participants.pop();
      used.delete(opt.attacker);
      loadState(g, before);
    }
  };
  search(new Set(), { actions: [], summary: [] }, [], 0, 0);
  loadState(g, saved);

  const bestBuf = bestHolder.buf;
  if (!bestBuf) {
    // 交戦より後退が得で、留まるより後退が得な場合は後退を実行する
    if (retreatBuf && retreatNet > stayNet) {
      // 後退行動を実盤面へ再適用する
      for (const a of retreatBuf.actions) {
        if (a.type === 'move') {
          const u = g.units[a.unit];
          const t = g.tiles.get(a.hex);
          if (u && t && u.hp > 0 && !u.acted) {
            const reach = reachable(g, u);
            const cost = reach.get(a.hex);
            if (cost !== undefined) moveUnit(g, u, t, cost);
          }
        } else if (a.type === 'confirm') {
          const u = g.units[a.unit];
          if (u && u.hp > 0 && !u.acted) confirmUnit(g, u);
        }
      }
      ctx.actions.push(...retreatBuf.actions);
      return { refAt, participants: [], bystanders: [], gain: 0, loss: 0, attackers: 0 };
    }
    return null;
  }
  // 最良の攻撃列を実盤面へ再適用する
  const buf: Buf = { actions: [], summary: [] };
  for (const a of bestBuf.actions) {
    if (a.type === 'move') {
      const u = g.units[a.unit];
      const t = g.tiles.get(a.hex);
      if (u && t && u.hp > 0 && !u.acted) {
        const reach = reachable(g, u);
        const cost = reach.get(a.hex);
        if (cost !== undefined) moveUnit(g, u, t, cost);
      }
    } else if (a.type === 'attack') {
      const u = g.units[a.unit];
      const d = g.units[a.target];
      if (u && d && u.hp > 0 && d.hp > 0 && !u.acted && canAttackTarget(g, u, d)) attack(g, u, d);
    }
    buf.actions.push(a);
  }
  buf.summary.push(...bestBuf.summary);
  ctx.actions.push(...buf.actions);
  ctx.summary.push(...buf.summary);
  const bystanders = friendlyPool(ctx, deps).filter((u) => !bestParticipants.includes(u));
  return {
    refAt, participants: bestParticipants, bystanders,
    gain: bestGain, loss: bestLoss, attackers: bestParticipants.length,
  };
}

/** 突破口候補(基準ユニット)を優先度つきで列挙する */
function findCandidates(ctx: Ctx, deps: TacticsDeps, engagedAt: Cube[]): Unit[] {
  const { g, side, foe } = ctx;
  const pool = friendlyPool(ctx, deps);
  if (pool.length === 0) return [];
  const myFacilityAts: Cube[] = [
    ...g.towns.filter((t) => t.owner === side).map((t) => t.at),
    ...g.airports.filter((a) => a.owner === side).map((a) => a.at),
  ];
  const occAts: Cube[] = [...ctx.occTargets.values()].map((o) => o.at);
  const scored: Array<{ e: Unit; score: number }> = [];
  for (const e of liveUnits(g, foe)) {
    if (e.carriedBy) continue;
    if (engagedAt.some((at) => distance(e, at) <= AREA_R)) continue;
    // 今ターン誰かがエリア内へ攻撃できる見込みがなければ候補にしない
    const reachableFoe = pool.some((f) => {
      const fd = g.defs[f.kind];
      const maxRange = Math.max(0, ...fd.weapons.map((w) => w.range));
      return distance(f, e) <= fd.move + maxRange + AREA_R;
    });
    if (!reachableFoe) continue;
    const def = g.defs[e.kind];
    const tile = tileAt(g, e);
    let score = def.cost / 50;
    if (tile) score += TERRAINS[tile.terrain].defense * 15; // 山・森など防御側に有利な場所
    if (townAt(g, e) || airportAt(g, e)) score += 45; // town・空港の上にいる敵
    if (def.canCapture && myFacilityAts.some((at) => distance(e, at) <= 6)) score += 30; // 自軍拠点に迫る占領役
    if (occAts.some((at) => distance(e, at) <= AREA_R + 1)) score += 25; // 占領目標の周辺を塞ぐ敵
    scored.push({ e, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const picked: Unit[] = [];
  for (const { e } of scored) {
    if (picked.length >= MAX_CANDIDATES) break;
    if (picked.some((p) => distance(p, e) <= AREA_R)) continue;
    picked.push(e);
  }
  return picked;
}

// ---------- 孤立した敵への単独攻撃 ----------

/** その敵が孤立しているか(標的以外に、次ターン dest 上の自軍へ攻撃できる敵がいない) */
function isIsolatedTarget(ctx: Ctx, deps: TacticsDeps, u: Unit, dest: Tile | null, target: Unit): boolean {
  const { g, foe } = ctx;
  const pos: Cube = dest ?? u;
  const savedPos = { x: u.x, y: u.y, z: u.z };
  u.x = pos.x; u.y = pos.y; u.z = pos.z;
  let isolated = true;
  for (const e of liveUnits(g, foe)) {
    if (e === target || e.carriedBy || e.hp <= 0) continue;
    if (g.defs[e.kind].weapons.length === 0) continue;
    const maxRange = Math.max(...g.defs[e.kind].weapons.map((w) => w.range));
    if (distance(e, u) > g.defs[e.kind].move + maxRange + 1) continue;
    if (retaliationBlocked(ctx, deps, e, u)) continue; // 味方 ZOC でカバーされる見込み
    if (enemyBestAttack(g, e, u).dmg > 0) { isolated = false; break; }
  }
  u.x = savedPos.x; u.y = savedPos.y; u.z = savedPos.z;
  return isolated;
}

/**
 * dest にいる自軍ユニットが次ターンに受ける報復の総価値(全敵の最良攻撃。集中も考慮する)。
 * 標的が攻撃で受けるダメージは、呼び出し側が一時的に反映してから呼ぶこと
 */
function fullRetaliation(ctx: Ctx, deps: TacticsDeps, u: Unit, dest: Tile | null): number {
  const { g, foe } = ctx;
  const savedPos = { x: u.x, y: u.y, z: u.z };
  const pos: Cube = dest ?? u;
  u.x = pos.x; u.y = pos.y; u.z = pos.z;
  const dmgs: number[] = [];
  for (const e of liveUnits(g, foe)) {
    if (e.carriedBy || e.hp <= 0 || g.defs[e.kind].weapons.length === 0) continue;
    const maxRange = Math.max(...g.defs[e.kind].weapons.map((w) => w.range));
    if (distance(e, u) > g.defs[e.kind].move + maxRange + 1) continue;
    if (retaliationBlocked(ctx, deps, e, u)) continue; // 味方 ZOC でカバーされる見込み
    const r = enemyBestAttack(g, e, u);
    if (r.dmg > 0) dmgs.push(r.dmg);
  }
  dmgs.sort((a, b) => b - a);
  let hp = u.hp;
  let loss = 0;
  for (const dmg of dmgs) {
    if (hp <= 0) break;
    loss += Math.min(dmg, hp) * perHp(g, u.kind);
    hp = Math.max(0, hp - dmg);
  }
  u.x = savedPos.x; u.y = savedPos.y; u.z = savedPos.z;
  return loss;
}

/**
 * その場に留まっても次ターンに確実に失われるユニットか。
 * 現在地が致命的(脅威が残HP以上)か、航空ユニットが補給なしでは落ちる状態で、
 * 「脅威が残HP未満 かつ 燃料安全」を満たす移動先(現在地を含む)が1つも無い場合。
 * こうなったユニットは失われることが確定しているため、損害覚悟の攻撃に価値が出る
 */
function isDoomed(ctx: Ctx, deps: TacticsDeps, u: Unit): boolean {
  const { g, side } = ctx;
  const myTile = tileAt(g, u);
  if (!myTile) return false;
  const threatDoomed = deps.threatAt(g, side, myTile, u.kind) >= u.hp;
  const fuelDoomed = g.defs[u.kind].domain === 'air' && !deps.fuelSafeAfter(ctx, u, myTile, 0);
  if (!threatDoomed && !fuelDoomed) return false;
  // 現在地自体が安全圏なら対象外
  if (deps.fuelSafeAfter(ctx, u, myTile, 0) && deps.threatAt(g, side, myTile, u.kind) < u.hp) return false;
  const reach = reachable(g, u);
  for (const [k, cost] of reach) {
    const t = g.tiles.get(k);
    if (!t || equals(t, u)) continue;
    if (!deps.fuelSafeAfter(ctx, u, t, cost)) continue;
    if (deps.threatAt(g, side, t, u.kind) < u.hp) return false; // 逃げ切れる先がある
  }
  return true;
}

/**
 * 交戦圏外の戦闘ユニットによる単独攻撃。2つの経路で判断する:
 * - 孤立した敵への攻撃: 反撃+標的自身の報復まで含めた1対1の実数比較
 * - フリーショット: 孤立していなくても、反撃+全敵からの報復が自軍1HP分の価値以下なら
 *   「損害がほぼない攻撃」として実行する(射程内の敵歩兵を誰も撃たない問題への対策)
 */
function soloPhase(ctx: Ctx, deps: TacticsDeps, t0: number): void {
  const { g, commander } = ctx;
  const foes = liveUnits(g, ctx.foe).filter((e) => !e.carriedBy);
  for (const u of friendlyPool(ctx, deps)) {
    if (g.over) break;
    if (u.acted || u.hp <= 0) continue;
    let best: AttackOption | null = null;
    let bestNet = 0;
    const doomed = isDoomed(ctx, deps, u);
    for (const opt of attackOptions(ctx, deps, u, foes)) {
      let net = -Infinity;
      if (isIsolatedTarget(ctx, deps, u, opt.dest, opt.target)) {
        let loss = opt.counterLoss;
        if (opt.dmg < opt.target.hp) {
          // 生き残った標的自身による次ターンの報復(標的は移動して攻撃できる)
          const savedPos = { x: u.x, y: u.y, z: u.z };
          const pos: Cube = opt.dest ?? u;
          u.x = pos.x; u.y = pos.y; u.z = pos.z;
          const savedHp = opt.target.hp;
          opt.target.hp = savedHp - opt.dmg;
          loss += enemyBestAttack(g, opt.target, u).value;
          opt.target.hp = savedHp;
          u.x = savedPos.x; u.y = savedPos.y; u.z = savedPos.z;
        }
        net = opt.gain * commander.aggression - loss * commander.defense;
      }
      // フリーショット(全敵からの報復込みで、損失が1HP分以下)
      {
        const savedHp = opt.target.hp;
        opt.target.hp = savedHp - opt.dmg; // 撃破した標的は報復側から外れ、残った標的は弱体化する
        const totalLoss = opt.counterLoss + fullRetaliation(ctx, deps, u, opt.dest);
        opt.target.hp = savedHp;
        if (totalLoss <= perHp(g, u.kind) && opt.gain - totalLoss > 0) {
          net = Math.max(net, opt.gain - totalLoss);
        }
      }
      // 留まっても確実に失われるユニットは、交換が不利でも攻撃する
      // (次ターンに撃墜されるか燃料切れで落ちるかの二択なら、被害を与えてから落ちる方が合理的)。
      // ただし未行動の味方戦闘ユニットが同じ標的を攻撃できる場合はそちらに任せる
      // (対空ミサイルが単独で戦車に仕掛けて大損害を受けるような連携不足を防ぐ)
      if (doomed && opt.gain > 0) {
        const friendCanHit = friendlyPool(ctx, deps).some((f) => f !== u && !f.acted
          && attackOptions(ctx, deps, f, [opt.target]).some((o) => o.gain - o.counterLoss > 0));
        if (!friendCanHit) net = Math.max(net, opt.gain);
      }
      if (net > bestNet) { bestNet = net; best = opt; }
    }
    if (best) {
      const buf: Buf = { actions: [], summary: [] };
      applyOption(ctx, best, buf);
      ctx.actions.push(...buf.actions);
      ctx.summary.push(...buf.summary);
    }
    if (Date.now() - t0 > TIME_BUDGET_MS) break;
  }
}

// ---------- ヒット&アウェイ ----------

/**
 * 前ターンに突出して攻撃したユニットが、孤立したまま高脅威のヘックスに留まっている場合は
 * 速やかに後退させる(現状はヒットだけでアウェイがなかった)。
 * 条件: 距離3以内に他の自軍ユニットがおらず、今いるヘックスの脅威が残HP以上
 * (=その場に留まれば次ターンにほぼ確実に全滅する)。首都の守備だけは例外とする
 */
function planWithdrawals(ctx: Ctx, deps: TacticsDeps): void {
  const { g, side } = ctx;
  const capital = capitalOf(g, side);
  for (const u of friendlyPool(ctx, deps)) {
    if (g.over) break;
    if (u.moved || u.acted || u.hp <= 0) continue;
    const myTile = tileAt(g, u);
    if (!myTile) continue;
    if (capital && equals(myTile, capital)) continue; // 首都の守備は離れない(陥落=即敗北のため)
    const supported = liveUnits(g, side).some((x) => x !== u && !x.carriedBy && x.hp > 0 && distance(x, u) <= 3);
    if (supported) continue;
    const threat = deps.threatAt(g, side, myTile, u.kind);
    if (threat < u.hp) continue;
    // 後退先: 到達可能な範囲で最も脅威が低いヘックス(現在より下がる場合のみ動く)。
    // 同程度なら自軍の味方に近い方を選ぶ
    const reach = reachable(g, u);
    let best: Tile | null = null;
    let bestThreat = threat;
    let bestNear = Infinity;
    for (const [k, cost] of reach) {
      const t = g.tiles.get(k);
      if (!t || equals(t, u)) continue;
      if (!deps.fuelSafeAfter(ctx, u, t, cost)) continue;
      if (deps.blocksCapture(g, side, t)) continue;
      const th = deps.threatAt(g, side, t, u.kind);
      if (th > bestThreat) continue;
      let near = Infinity;
      for (const x of liveUnits(g, side)) {
        if (x === u || x.carriedBy || x.hp <= 0) continue;
        near = Math.min(near, distance(x, t));
      }
      if (th < bestThreat || near < bestNear) { best = t; bestThreat = th; bestNear = near; }
    }
    if (best) {
      ctx.actions.push({ type: 'move', unit: idxOf(g, u), hex: key(best) });
      moveUnit(g, u, best, reach.get(key(best)) ?? 0);
      if (!u.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); }
    }
  }
}

// ---------- 本体 ----------

/**
 * 戦術フェーズ。後退→交戦→追従→単独攻撃の順に処理し、参加したユニットは行動済みにして返す。
 * 師団の行動(戦略フェーズ)より前に呼ぶこと。
 */
/** 大戦果の演出セリフ(司令官の性格別、一言) */
const CHEER_LINES: Record<string, string> = {
  'バランス型': '大戦果！',
  '好戦的': 'やったぜ！',
  '守り重視': '完璧な連携だ！',
  '補給重視': '損耗比よし、大戦果！',
  '奇策好き': 'してやったり！',
  'そそっかしい': 'おっと、大戦果！',
};
function cheerLineFor(commander: Personality): string {
  return CHEER_LINES[commander.name] ?? '大戦果！';
}

export function planTactics(ctx: Ctx, deps: TacticsDeps, shouldStop?: () => boolean): void {
  const { g } = ctx;
  const t0 = Date.now();
  planWithdrawals(ctx, deps);
  const groundMoves = Object.values(g.defs).filter((d) => d.domain === 'ground').map((d) => d.move).sort((a, b) => a - b);
  const medGround = groundMoves.length ? groundMoves[Math.floor(groundMoves.length / 2)] : 5;
  const engagedAt: Cube[] = [];

  for (let round = 0; round < MAX_ENGAGEMENTS; round++) {
    if (g.over || shouldStop?.()) break;
    if (Date.now() - t0 > TIME_BUDGET_MS) break;
    const candidates = findCandidates(ctx, deps, engagedAt);
    let accepted: EngagementResult | null = null;
    for (const ref of candidates) {
      if (shouldStop?.()) break;
      accepted = evaluateEngagement(ctx, deps, ref, t0);
      if (accepted) break;
    }
    if (!accepted) break;
    engagedAt.push(accepted.refAt);
    // 大戦果の演出: 3ユニット以上の連続攻撃で、敵に味方の2倍以上の経済価値損失を
    // 与えた交戦が成立するたびに、セリフの合成開始を通知し、交戦の行動の直後
    // (追従移動より前)に再生マーカーを置く。再生はマーカーの実行時点
    // =その交戦の移動・戦闘アニメーションが終わった後に行われる
    if (deps.notifyCheer && accepted.attackers >= 3
      && accepted.gain > 0 && accepted.gain >= accepted.loss * 2) {
      deps.notifyCheer(cheerLineFor(ctx.commander));
      ctx.actions.push({ type: 'cheer' });
    }
    // 追従: エリアへ到達できるだけの近傍ユニットを前進させ、参加ユニット群を孤立させない。
    // この移動に1体ごとの損失計算はしない(地形と致命傷回避は moveTowardPoint 側の物差しに従う)
    for (const u of accepted.bystanders) {
      if (g.over || u.acted || u.hp <= 0 || u.moved) continue;
      if (distance(u, accepted.refAt) > medGround * 2) continue;
      if (deps.moveTowardPoint(ctx, u, accepted.refAt, ctx.commander, true) && !u.acted) {
        ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) });
        confirmUnit(g, u);
      }
    }
  }

  if (!g.over && !shouldStop?.()) soloPhase(ctx, deps, t0);
}
