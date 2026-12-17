import { distance, equals, key, neighbors, pos } from '../../hex';
import {
  attack, boardUnit, canBoard, canProduce, confirmUnit, disembarkUnit, effectiveDefense, isHpCountTheme, moveCostOf, moveUnit,
  pickWeapon, pickWeaponAfterMove, produce, reachable, weaponVs,
} from '../../rules';
import { airportAt, capitalOf, liveUnits, ownedTowns, producibleHexKeys, tileAt, townAt, townIncome, unitAt } from '../../state';
import { TERRAINS } from '../../terrain';
import type { Cube, Game, Side, Tile, Unit, WeaponDef } from '../../types';
import type { AiAction, Personality, PlanOptions, PlanResult } from '../types';
export type { AiAction, Personality, PlanOptions, PlanResult } from '../types';

/**
 * Claude 版 AI(一から作成。latest には依存しない)。
 * 考え方:
 * - 戦闘は乱数なしで結果が決まるので、「誰がどこから誰を撃つか」を、実際のダメージ計算で全ての組み合わせから比べ、
 *   得失(与えた損害 - 反撃 - 撃った後に受ける損害の見込み)が最も大きい攻撃から順に実行する(集中砂火・撃破優先・反撃のない攻撃を自然に選ぶ)。
 * - 敵ユニットごとに「次ターンに攻撃が届くマス」を先に求めておき、孤立して各個撃破される位置を避ける。
 * - 主力は1つの目標へまとまって進み(前線より前に出すぎない)、全体でも局地でも小さいときだけ拠点で待つ。
 * - 歩兵は、価値が高く近い town・空港へ向かい、占領して収入と補給拠点を増やす。
 * - 生産は、敵の編成に対して効率の良い種を選び、毎ターン資金を使い切る。
 */

export const PERSONALITIES: Record<string, Personality> = {
  balanced: { name: 'バランス型', aggression: 1, defense: 1, supply: 1, risk: 1, repair: 1 },
  aggressive: { name: '好戦的', aggression: 1.4, defense: 0.8, supply: 0.9, risk: 1.3, repair: 0.8 },
  defensive: { name: '守り重視', aggression: 0.7, defense: 1.4, supply: 1.1, risk: 0.7, repair: 1.2 },
};

const foeOf = (s: Side): Side => (s === 'p' ? 'e' : 'p');

// ============================================================
// 文脈
// ============================================================

interface Threat {
  u: Unit;
  /** この敵が、移動してから(射程1の武装で)攻撃できるマス */
  melee: Set<string>;
}

interface Ctx {
  g: Game;
  side: Side;
  foe: Side;
  cmd: Personality;
  actions: AiAction[];
  threats: Threat[];
  scope: Set<Unit> | null;
  /** 占領の対象になるヘックス(歩兵以外はここに居座らない) */
  capTiles: Set<string>;
  /** 生産できるヘックス(ここに居座ると、新しい部隊を出せない) */
  spawnTiles: Set<string>;
}

const maxHp = (g: Game, u: Unit): number => g.defs[u.kind].hp;
const unitValue = (g: Game, u: Unit): number => g.defs[u.kind].cost * (u.hp / maxHp(g, u));
/** dmg ポイントの損害を受けたときの価値(コスト換算) */
const lossValue = (g: Game, u: Unit, dmg: number): number => g.defs[u.kind].cost * Math.min(dmg, u.hp) / maxHp(g, u);
const usable = (g: Game, w: WeaponDef, u: Unit): boolean => !(g.settings.supply && w.ammo >= 0 && (u.ammo[w.name] ?? 0) <= 0);
const isCombat = (g: Game, u: Unit): boolean => g.defs[u.kind].weapons.length > 0;
const idxOf = (g: Game, u: Unit): number => g.units.indexOf(u);

function record(ctx: Ctx, a: AiAction): void {
  ctx.actions.push(a);
}

/** 攻撃側の種類・HPと、武装、防御側とその位置から、ダメージを見積もる(calcDamage と同じ式。位置は引数で与える) */
function estDmg(g: Game, aKind: string, aHp: number, w: WeaponDef, d: Unit, at: Tile, counter = false): number {
  let base = w.power * weaponVs(w, g.defs[d.kind].category);
  if (isHpCountTheme(g)) base *= aHp / g.defs[aKind].hp;
  return Math.max(1, Math.round(base) - effectiveDefense(g, d, at) - (counter ? 2 : 0));
}

function makeThreat(g: Game, e: Unit): Threat {
  const def = g.defs[e.kind];
  const melee = new Set<string>();
  if (def.weapons.some((w) => w.range <= 1 && usable(g, w, e))) {
    for (const k of reachable(g, e).keys()) {
      const t = g.tiles.get(k);
      if (!t) continue;
      melee.add(k);
      for (const n of neighbors(t)) melee.add(key(n));
    }
  }
  return { u: e, melee };
}

/** 自軍ユニット u が at に居るとき、敵の次ターンの攻撃で受けるダメージの合計(skip は除く) */
function incomingDmg(ctx: Ctx, u: Unit, at: Tile, skip?: Unit): number {
  const g = ctx.g;
  const k = key(at);
  let total = 0;
  for (const th of ctx.threats) {
    const e = th.u;
    if (e.hp <= 0 || e === skip) continue;
    let best = 0;
    for (const w of g.defs[e.kind].weapons) {
      if (!usable(g, w, e)) continue;
      if (w.range >= 2) {
        const d = distance(e, at);
        if (d < w.minRange || d > w.range) continue;
      } else if (!th.melee.has(k)) continue;
      const dmg = estDmg(g, e.kind, e.hp, w, u, at);
      if (dmg > best) best = dmg;
    }
    total += best;
  }
  return total;
}

/** at の周り(3マス以内)にいる、自分以外の味方の戦闘ユニット数。固まっているほど、狙われにくく、やり返せる */
function friendsNear(ctx: Ctx, u: Unit, at: Cube): number {
  let n = 0;
  for (const x of ctx.g.units) {
    if (x.hp <= 0 || x === u || x.side !== ctx.side || x.carriedBy) continue;
    if (distance(x, at) <= 3 && ctx.g.defs[x.kind].weapons.length > 0) n++;
  }
  return n;
}

/** 受ける損害の見込みの価値(撃破されるなら、その分の上乗せ)。味方が近くにいるほど割り引く */
function exposureValue(ctx: Ctx, u: Unit, at: Tile, skip?: Unit, hpOverride?: number): number {
  const g = ctx.g;
  const hp = hpOverride ?? u.hp;
  if (hp <= 0) return 0;
  const inc = incomingDmg(ctx, u, at, skip);
  if (inc <= 0) return 0;
  const cost = g.defs[u.kind].cost;
  const loss = cost * Math.min(inc, hp) / maxHp(g, u) + (inc >= hp ? 0.25 * cost : 0);
  return loss / (1 + 0.35 * Math.min(8, friendsNear(ctx, u, at)));
}

// ============================================================
// 攻撃フェーズ
// ============================================================

interface AttackOpt {
  u: Unit;
  to: Tile | null;
  target: Unit;
  score: number;
}

function evalAttack(ctx: Ctx, u: Unit, to: Tile | null, e: Unit, w: WeaponDef): number {
  const g = ctx.g;
  const here = to ?? tileAt(g, u)!;
  const eTile = tileAt(g, e);
  if (!eTile) return -Infinity;
  const dmg = estDmg(g, u.kind, u.hp, w, e, eTile);
  const kill = dmg >= e.hp;
  let gain = 1.25 * lossValue(g, e, dmg) + (kill ? 0.3 * g.defs[e.kind].cost : 0);
  let counterLoss = 0;
  let uHp = u.hp;
  if (!kill && g.settings.counter) {
    const cw = pickWeapon(g, e, u, distance(here, e));
    if (cw) {
      const cd = estDmg(g, e.kind, e.hp - dmg, cw, u, here, true);
      counterLoss = lossValue(g, u, cd) + (cd >= u.hp ? 0.25 * g.defs[u.kind].cost : 0);
      uHp = u.hp - cd;
    }
  }
  const expo = uHp > 0 ? exposureValue(ctx, u, here, kill ? e : undefined, uHp) : 0;
  const riskW = 0.4 / Math.max(0.5, ctx.cmd.risk);
  let score = gain * ctx.cmd.aggression - counterLoss - riskW * expo;
  // 占領できる town・空港の上に立てるなら加点(歩兵のみ、攻撃後に生き残った場合)
  if (g.defs[u.kind].canCapture && to && (townAt(g, to)?.owner !== ctx.side || airportAt(g, to)?.owner !== ctx.side)) {
    const tw = townAt(g, to);
    if (tw && tw.owner !== ctx.side) score += 8;
  }
  return score;
}

function attackPhase(ctx: Ctx): void {
  const { g } = ctx;
  const reachCache = new Map<Unit, Map<string, number>>();
  for (let iter = 0; iter < 200; iter++) {
    let best: AttackOpt | null = null;
    const liveFoes = ctx.threats.filter((t) => t.u.hp > 0).map((t) => t.u);
    if (liveFoes.length === 0) return;
    for (const u of liveUnits(g, ctx.side)) {
      if (u.acted || u.carriedBy || (ctx.scope && !ctx.scope.has(u)) || !isCombat(g, u)) continue;
      const def = g.defs[u.kind];
      const maxRange = Math.max(...def.weapons.map((w) => w.range));
      const near = liveFoes.filter((e) => distance(u, e) <= def.move + maxRange + 1);
      if (near.length === 0) continue;
      if (!u.moved) {
        for (const e of near) {
          const w = pickWeapon(g, u, e);
          if (!w) continue;
          const s = evalAttack(ctx, u, null, e, w);
          if (!best || s > best.score) best = { u, to: null, target: e, score: s };
        }
        let reach = reachCache.get(u);
        if (!reach) { reach = reachable(g, u); reachCache.set(u, reach); }
        for (const [k] of reach) {
          const t = g.tiles.get(k);
          if (!t || equals(t, u)) continue;
          for (const e of near) {
            if (distance(t, e) !== 1) continue;
            const w = pickWeaponAfterMove(g, u, e, 1);
            if (!w) continue;
            const s = evalAttack(ctx, u, t, e, w);
            if (!best || s > best.score) best = { u, to: t, target: e, score: s };
          }
        }
      } else {
        for (const e of near) {
          const w = pickWeaponAfterMove(g, u, e);
          if (!w) continue;
          const s = evalAttack(ctx, u, null, e, w);
          if (!best || s > best.score) best = { u, to: null, target: e, score: s };
        }
      }
    }
    if (!best || best.score <= 0) return;
    const { u, to, target } = best;
    if (to) {
      const cost = reachable(g, u).get(key(to));
      if (cost === undefined) { reachCache.delete(u); continue; }
      moveUnit(g, u, to, cost);
      record(ctx, { type: 'move', unit: idxOf(g, u), hex: key(to) });
    }
    attack(g, u, target);
    record(ctx, { type: 'attack', unit: idxOf(g, u), target: idxOf(g, target) });
    reachCache.clear();
  }
}

// ============================================================
// 移動フェーズ
// ============================================================

const centroidOf = (units: Unit[]): Cube | null => {
  if (units.length === 0) return null;
  let x = 0, y = 0, z = 0;
  for (const u of units) { x += u.x; y += u.y; z += u.z; }
  const n = units.length;
  const rx = Math.round(x / n), ry = Math.round(y / n), rz = Math.round(z / n);
  // 丸めて x+y+z=0 が崩れた分は、誤差の最も大きい軸で直す
  const dx = Math.abs(rx - x / n), dy = Math.abs(ry - y / n), dz = Math.abs(rz - z / n);
  if (dx > dy && dx > dz) return { x: -ry - rz, y: ry, z: rz };
  if (dy > dz) return { x: rx, y: -rx - rz, z: rz };
  return { x: rx, y: ry, z: -rx - ry };
};

interface Objective {
  at: Cube;
  name: string;
  value: number;
}

function objectiveValue(pop: number, capital: boolean, enemyOwned: boolean, medianPop: number): number {
  return 20 + townIncome(pop, medianPop) + (enemyOwned ? 15 : 0) + (capital ? 300 : 0);
}

/** 占領の対象になる town・空港の一覧 */
function captureObjectives(ctx: Ctx): Objective[] {
  const { g, side, foe } = ctx;
  const list: Objective[] = [];
  const myCap = capitalOf(g, side);
  for (const t of g.towns) {
    if (t.owner === side) continue;
    // 首都の近く(生産できる範囲)の town は、生産ヘックスが増えるので価値が高い
    const spawnBonus = myCap && distance(myCap, t.at) <= 5 ? 25 : 0;
    list.push({ at: t.at, name: t.name, value: objectiveValue(t.population, t.capital === foe, t.owner === foe, g.incomeMedianPop) + spawnBonus });
  }
  for (const a of g.airports) {
    if (a.owner === side) continue;
    list.push({ at: a.at, name: a.name, value: 40 + (a.owner === foe ? 15 : 0) });
  }
  return list;
}

/** 範囲内の戦力(コスト×HP割合の合計) */
function strengthNear(g: Game, side: Side, c: Cube, r: number): number {
  let s = 0;
  for (const u of liveUnits(g, side)) if (!u.carriedBy && distance(u, c) <= r && isCombat(g, u)) s += unitValue(g, u);
  return s;
}

function nearestOwn(ctx: Ctx, from: Cube, air: boolean): Cube | null {
  const { g, side } = ctx;
  let best: Cube | null = null;
  let bd = Infinity;
  for (const t of ownedTowns(g, side)) {
    const d = distance(from, t.at);
    if (d < bd) { bd = d; best = t.at; }
  }
  if (air) for (const a of g.airports) {
    if (a.owner !== side) continue;
    const d = distance(from, a.at);
    if (d < bd) { bd = d; best = a.at; }
  }
  return best;
}

function needsResupply(g: Game, u: Unit): boolean {
  if (!g.settings.supply) return false;
  const def = g.defs[u.kind];
  if (u.fuel < Math.min(def.move, 4)) return true;
  const guns = def.weapons.filter((w) => w.ammo >= 0);
  if (guns.length > 0 && guns.every((w) => (u.ammo[w.name] ?? 0) <= 0) && !def.weapons.some((w) => w.ammo < 0 && w.power >= 4)) return true;
  return false;
}

/** u の移動先を選ぶ: 目標へ近づきつつ、敵の攻撃を受けにくく、味方から離れすぎないマス */
function chooseTile(ctx: Ctx, u: Unit, goal: Cube, rally: Cube | null, safeW: number, front = Infinity): Tile {
  const { g } = ctx;
  const reach = reachable(g, u);
  const def = g.defs[u.kind];
  let best = tileAt(g, u)!;
  let bestScore = -Infinity;
  // 補給を受けられる場所(自軍の town・空港、補給車)。燃料が尽きて取り残されないようにする
  const homes: Cube[] = [];
  for (const t of ownedTowns(g, ctx.side)) homes.push(t.at);
  if (def.domain === 'air') for (const a of g.airports) if (a.owner === ctx.side) homes.push(a.at);
  for (const x of liveUnits(g, ctx.side)) if (g.defs[x.kind].isSupply && !x.carriedBy) homes.push(pos(x));
  for (const [k, cost] of reach) {
    const t = g.tiles.get(k);
    if (!t) continue;
    let s = -distance(t, goal) * 1.0;
    // 占領の対象ヘックスには、歩兵以外は居座らない(歩兵が入れなくなる)。生産ヘックスにも長居しない
    if (!def.canCapture && ctx.capTiles.has(k)) s -= 25;
    if (ctx.spawnTiles.has(k) && !equals(t, goal)) s -= 2;
    if (g.settings.supply && g.defs[u.kind].weapons.length > 0 && homes.length > 0 && !(def.canCapture && equals(t, goal))) {
      let dh = Infinity;
      for (const h of homes) { const d = distance(t, h); if (d < dh) dh = d; }
      // 歩兵は、目標に着けば占領して補給拠点にできる。着ける燃料があれば、取り残される心配はない
      if (def.canCapture && u.fuel - cost >= distance(t, goal)) dh = 0;
      const deficit = dh * 1.2 - (u.fuel - cost);
      if (deficit > 0 && dh > 0) s -= deficit * 2.5;
    }
    s -= safeW * exposureValue(ctx, u, t) / Math.max(10, def.cost) * 6;
    if (def.domain === 'ground') s += TERRAINS[t.terrain].defense * 0.25;
    if (rally) s -= Math.max(0, distance(t, rally) - 3) * 0.7;
    // 前線より前に出すぎない(後ろの部隊が追いつくまで待つ)
    const over = Number.isFinite(front) ? front - 3 - distance(t, goal) : 0;
    if (over > 0) s -= over * 1.2;
    if (townAt(g, t)?.owner === ctx.side) s += 0.3;
    if (s > bestScore) { bestScore = s; best = t; }
  }
  return best;
}

function finishUnit(ctx: Ctx, u: Unit, to: Tile): void {
  const { g } = ctx;
  if (!equals(to, u)) {
    const cost = reachable(g, u).get(key(to));
    if (cost !== undefined) {
      moveUnit(g, u, to, cost);
      record(ctx, { type: 'move', unit: idxOf(g, u), hex: key(to) });
    }
  }
  if (!u.acted) {
    confirmUnit(g, u);
    record(ctx, { type: 'confirm', unit: idxOf(g, u) });
  }
}

/** 主力が1回に目指す目標までの距離の上限(地上ユニットの燃料で往復できる範囲の目安) */
const HOP_RANGE = 12;

const isTruck = (g: Game, u: Unit): boolean => (g.defs[u.kind].transport ?? 0) > 0 && g.defs[u.kind].weapons.length === 0;

/** 歩兵 inf がトラック truck に乗るための移動コスト(乗れなければ null) */
function boardCost(g: Game, inf: Unit, truck: Unit): number | null {
  if (!canBoard(g, inf, truck)) return null;
  if (equals(inf, truck)) return 0;
  const ct = tileAt(g, truck);
  if (!ct) return null;
  const budget = g.settings.supply ? Math.min(g.defs[inf.kind].move, inf.fuel) : g.defs[inf.kind].move;
  const reach = reachable(g, inf);
  let best: number | null = null;
  for (const n of neighbors(truck)) {
    const c = reach.get(key(n));
    if (c === undefined) continue;
    const total = c + moveCostOf(g, inf, ct);
    if (total <= budget && (best === null || total < best)) best = total;
  }
  return best;
}

/** 歩兵をトラックに乗せて、占領目標の隣まで連び、降ろす。成功したら true */
function dash(ctx: Ctx, inf: Unit, o: Objective): boolean {
  const { g } = ctx;
  const target = tileAt(g, o.at);
  if (!target || unitAt(g, target)) return false;
  let bestPlan: { truck: Unit; cost: number; to: Tile; tcost: number; score: number } | null = null;
  for (const tr of liveUnits(g, ctx.side)) {
    if (!isTruck(g, tr) || tr.acted || tr.moved || tr.carriedBy || (ctx.scope && !ctx.scope.has(tr))) continue;
    const cost = boardCost(g, inf, tr);
    if (cost === null) continue;
    const reach = reachable(g, tr);
    for (const [k, tcost] of reach) {
      const t = g.tiles.get(k);
      if (!t || distance(t, o.at) !== 1) continue;
      // トラックの無事も考える(敵に囲まれる位置は避ける)
      const expo = exposureValue(ctx, tr, t) / g.defs[tr.kind].cost;
      const score = -tcost - cost * 0.5 - expo * 3;
      if (!bestPlan || score > bestPlan.score) bestPlan = { truck: tr, cost, to: t, tcost, score };
    }
  }
  if (!bestPlan) return false;
  const { truck, cost, to, tcost } = bestPlan;
  boardUnit(g, inf, truck, cost);
  record(ctx, { type: 'board', unit: idxOf(g, inf), carrier: idxOf(g, truck) });
  if (!equals(to, truck)) {
    moveUnit(g, truck, to, tcost);
    record(ctx, { type: 'move', unit: idxOf(g, truck), hex: key(to) });
  }
  if (disembarkUnit(g, truck, target)) {
    record(ctx, { type: 'disembark', carrier: idxOf(g, truck), hex: key(target) });
    return true;
  }
  return true;
}

function movePhase(ctx: Ctx, fixed?: { at: Cube; name: string }): void {
  const { g, side } = ctx;
  const mine = liveUnits(g, side).filter((u) => !u.acted && !u.carriedBy && (!ctx.scope || ctx.scope.has(u)));
  const combat = liveUnits(g, side).filter((u) => !u.carriedBy && isCombat(g, u) && !g.defs[u.kind].canCapture);
  const army = centroidOf(combat);
  const foeCap = capitalOf(g, ctx.foe);
  const myCap = capitalOf(g, side);

  // 自軍の首都が脅かされているか(敵の戦闘ユニットが近い)
  const threatened = myCap && ctx.threats.some((t) => t.u.hp > 0 && isCombat(g, t.u) && distance(t.u, myCap) <= 6);

  // 主力の目標
  const objectives = captureObjectives(ctx);
  let target: Objective | null = null;
  if (fixed) target = { at: fixed.at, name: fixed.name, value: 1 };
  else if (threatened && myCap) target = { at: myCap, name: '首都防衛', value: 1000 };
  else if (army) {
    // 地上ユニットは燃料の都合で、補給拠点から遠く離れられない。主力は、近い目標(燃料が届く範囲)から順に取って、拠点をつなぎながら進む
    const near = objectives.filter((o) => distance(army, o.at) <= HOP_RANGE);
    const pool = near.length > 0 ? near : objectives;
    let bs = -Infinity;
    // 戦力で勝っているときは、敵の首都に近い目標を優先して、前線を押し上げる
    const totalFoeS = liveUnits(g, ctx.foe).filter((u) => !u.carriedBy && isCombat(g, u)).reduce((a, u) => a + unitValue(g, u), 0);
    const totalMineS = combat.reduce((a, u) => a + unitValue(g, u), 0);
    const pushing = totalFoeS > 0 && totalMineS / totalFoeS >= 1.2 && !!foeCap;
    for (const o of pool) {
      const progress = pushing ? Math.max(0, 45 - distance(o.at, foeCap!)) * 1.5 : 0;
      const sc = (o.value + progress) / (4 + distance(army, o.at));
      if (sc > bs) { bs = sc; target = o; }
    }
  } else if (foeCap) target = { at: foeCap, name: '敵首都', value: 300 };

  // 戦力比が低いときは、目標へ進まず、最寄りの自軍拠点で待つ
  let hold = false;
  if (target && army && !threatened && !fixed) {
    const near = (c: Cube): number => {
      const mineS = strengthNear(g, side, c, 6);
      const foeS = strengthNear(g, ctx.foe, c, 6);
      return foeS <= 0 ? Infinity : mineS / foeS;
    };
    const ahead = near(target.at);
    const totalFoe = liveUnits(g, ctx.foe).filter(
      (u) => !u.carriedBy && isCombat(g, u)).reduce((a, u) => a + unitValue(g, u), 0);
    const totalMine = combat.reduce((a, u) => a + unitValue(g, u), 0);
    const overall = totalFoe <= 0 ? Infinity : totalMine / totalFoe;
    // 全体で十分に勝っていれば、進む。目標の周りで敵が明らかに多く、全体でも互角以下のときだけ待つ
    if (overall < 1.2 && ahead < 0.8 && distance(army, target.at) <= 12) hold = true;
  }
  const rally = hold && army ? nearestOwn(ctx, army, false) ?? army : army;

  // 歩兵: 占領の割り当て(価値 / (2 + 距離) の高い順。同じ目標に2人行かない)
  const capturers = mine.filter((u) => g.defs[u.kind].canCapture);
  const claimed = new Set<string>();
  const pairs: Array<{ u: Unit; o: Objective; sc: number }> = [];
  for (const u of capturers) {
    for (const o of objectives) {
      const d = distance(u, o.at);
      const sc = o.value / (2 + d) - (army ? Math.max(0, distance(army, o.at) - 10) * 0.4 : 0);
      pairs.push({ u, o, sc });
    }
  }
  pairs.sort((a, b) => b.sc - a.sc);
  const assigned = new Map<Unit, Objective>();
  for (const p of pairs) {
    if (assigned.has(p.u) || claimed.has(key(p.o.at))) continue;
    assigned.set(p.u, p.o);
    claimed.add(key(p.o.at));
  }

  // 行動順: 前線に近い戦闘ユニットから(後ろが前を塞がない)
  const goalFor = target?.at ?? army ?? foeCap ?? pos(mine[0] ?? { x: 0, y: 0, z: 0 });
  // 前線の位置: 戦闘ユニットのうち、目標に近い方から 25% の位置の距離
  const dists = combat.map((u) => distance(u, goalFor)).sort((a, b) => a - b);
  const front = dists.length >= 8 ? dists[Math.floor(dists.length * 0.25)] : Infinity;
  const order = [...mine].sort((a, b) => {
    const ca = g.defs[a.kind].canCapture ? 0 : 1;
    const cb = g.defs[b.kind].canCapture ? 0 : 1;
    return ca - cb || distance(a, goalFor) - distance(b, goalFor);
  });

  for (const u of order) {
    if (u.acted) continue;
    const def = g.defs[u.kind];
    const cur = tileAt(g, u)!;
    // 補給・修理が必要なら、最寄りの自軍拠点へ
    const lowHp = u.hp / maxHp(g, u) < 0.4 * ctx.cmd.repair;
    if (def.weapons.length > 0 && (needsResupply(g, u) || lowHp)) {
      const home = nearestOwn(ctx, u, def.domain === 'air');
      if (home) { finishUnit(ctx, u, chooseTile(ctx, u, home, null, 1)); continue; }
    }
    if (isTruck(g, u)) {
      const inf = capturers.filter((x) => !x.acted);
      const goal = inf.length > 0 ? centroidOf(inf)! : (rally ?? army ?? pos(u));
      finishUnit(ctx, u, chooseTile(ctx, u, goal, null, 1.5));
      continue;
    }
    if (def.isSupply) {
      // 補給車: 弾薬や燃料の減った味方の近くへ、後方から
      const needy = liveUnits(g, side).filter((x) => x !== u && !x.carriedBy && needsResupply(g, x));
      const goal = needy.length > 0 ? centroidOf(needy)! : (rally ?? army ?? pos(u));
      finishUnit(ctx, u, chooseTile(ctx, u, goal, null, 1.5));
      continue;
    }
    if (def.canCapture) {
      const o = assigned.get(u);
      if (o) {
        // 歩いて届かない目標は、トラックで運ぶ
        const walk = reachable(g, u).get(key(o.at));
        if (walk === undefined && distance(u, o.at) > 3 && dash(ctx, u, o)) continue;
        // 目標が危険すぎる場合は、手前で待つ
        const t = tileAt(g, o.at);
        const danger = t ? exposureValue(ctx, u, t) / def.cost : 0;
        const goal = danger > 0.8 && o.value < 300 && rally ? rally : o.at;
        finishUnit(ctx, u, chooseTile(ctx, u, goal, null, 1.2));
      } else {
        finishUnit(ctx, u, chooseTile(ctx, u, rally ?? army ?? pos(u), null, 1.5));
      }
      continue;
    }
    // 戦闘ユニット
    const goal = hold ? (rally ?? cur) : goalFor;
    finishUnit(ctx, u, chooseTile(ctx, u, goal, null, ctx.cmd.defense, hold ? Infinity : front));
  }
}

// ============================================================
// 生産
// ============================================================

/** 種 k が、敵の編成に対して、コストあたりどれだけ有効か(与える損害 × 生き残りやすさ) */
function matchup(g: Game, kind: string, foes: Unit[]): number {
  const def = g.defs[kind];
  if (def.weapons.length === 0) return 0;
  let offense = 0;
  let safety = 0;
  let w = 0;
  for (const e of foes) {
    const ed = g.defs[e.kind];
    const weight = ed.cost * (e.hp / ed.hp);
    let atk = 0;
    for (const wp of def.weapons) {
      const v = Math.max(1, Math.round(wp.power * weaponVs(wp, ed.category)) - ed.defense);
      if (weaponVs(wp, ed.category) > 0) atk = Math.max(atk, v / ed.hp);
    }
    let def2 = 0;
    for (const wp of ed.weapons) {
      if (weaponVs(wp, def.category) <= 0) continue;
      def2 = Math.max(def2, Math.max(1, Math.round(wp.power * weaponVs(wp, def.category)) - def.defense) / def.hp);
    }
    offense += weight * atk;
    safety += weight * (1 - Math.min(1, def2));
    w += weight;
  }
  if (w <= 0) return 1 / def.cost;
  // 射程2以上(反撃を受けにくい)は、近接の相手には有利
  const rangedBonus = def.weapons.some((x) => x.range >= 2) ? 1.25 : 1;
  return (offense / w) * Math.sqrt(safety / w) * rangedBonus * 30 / def.cost;
}

function producePhase(ctx: Ctx): void {
  const { g, side, foe } = ctx;
  const own = liveUnits(g, side);
  const foes = liveUnits(g, foe);
  const count = (k: string): number => own.filter((u) => u.kind === k).length;
  const kinds = Object.keys(g.defs);
  const capKinds = kinds.filter((k) => g.defs[k].canCapture);
  const supplyKind = kinds.find((k) => g.defs[k].isSupply);
  const truckKind = kinds.find((k) => (g.defs[k].transport ?? 0) > 0 && g.defs[k].weapons.length === 0);
  // 空港専用・航空は、燃料管理が難しいため、今のところ作らない(敵の航空には対空ミサイルで備える)
  const combatKinds = kinds.filter((k) => g.defs[k].weapons.length > 0 && !g.defs[k].canCapture && g.defs[k].domain === 'ground');

  // 生産できるヘックス(空いているもの)。主力の目標に近い順
  const spots = [...producibleHexKeys(g, side)].map((k) => g.tiles.get(k)).filter((t): t is Tile => !!t && !unitAt(g, t));
  const objectives = captureObjectives(ctx);
  const center = objectives.length > 0 ? objectives.sort((a, b) => b.value - a.value)[0].at : pos(capitalOf(g, side) ?? { x: 0, y: 0, z: 0 });
  spots.sort((a, b) => distance(a, center) - distance(b, center));

  const wantInf = Math.min(14, Math.ceil(objectives.filter((o) => o.value >= 30).length / 1.5));
  const infCount = capKinds.length > 0 ? count(capKinds[0]) : 0;
  const wantTrucks = 0 * (truckKind && infCount >= 0 ? 1 : 0); // トラックは、乗り込みの条件が厳しく(周りが味方で埋まる)、今のところ使わない
  // 敵の情報がまだ無いうちは、地上の戦闘ユニット1体ずつを想定して選ぶ
  const refFoes: Unit[] = foes.length > 0 ? foes : combatKinds.map((k) => ({ kind: k, hp: g.defs[k].hp }) as Unit);
  const foeAir = foes.filter((e) => g.defs[e.kind].domain === 'air').length;
  const antiAir = (k: string): boolean => {
    const d = g.defs[k];
    let air = 0, ground = 0;
    for (const w of d.weapons) for (const [c, m] of Object.entries(w.vs ?? {})) {
      const isAir = Object.values(g.defs).some((x) => x.category === c && x.domain === 'air');
      const v = w.power * m;
      if (isAir) air = Math.max(air, v); else ground = Math.max(ground, v);
    }
    return air > 0 && air >= ground * 2;
  };
  const combatNow = own.filter((u) => isCombat(g, u) && !g.defs[u.kind].canCapture).length;

  let guard = 60;
  while (guard-- > 0 && spots.length > 0) {
    const gold = g.gold[side];
    const affordable = kinds.filter((k) => g.defs[k].cost <= gold);
    if (affordable.length === 0) break;
    let pick: string | null = null;
    // 歩兵: 占領の需要に応じて、戦闘ユニットが数体できてから
    if (capKinds.length > 0 && count(capKinds[0]) < wantInf && (combatNow >= 2 || count(capKinds[0]) < 2) && affordable.includes(capKinds[0])) pick = capKinds[0];
    // トラック: 歩兵を運んで占領を速める
    if (!pick && truckKind && count(truckKind) < wantTrucks && combatNow >= 2 && affordable.includes(truckKind)) pick = truckKind;
    // 補給車: 戦闘ユニット8体につき1台
    if (!pick && supplyKind && g.settings.supply && combatNow >= 6 && count(supplyKind) < Math.floor(combatNow / 8) + (combatNow >= 6 ? 1 : 0) && affordable.includes(supplyKind)) pick = supplyKind;
    if (!pick) {
      // 敵の編成に有効な戦闘種。1種が全体の4割を超えないようにする
      const cap = Math.max(2, Math.ceil(combatNow * 0.4));
      const scored = combatKinds
        .filter((k) => affordable.includes(k))
        .filter((k) => !antiAir(k) || (foeAir > 0 && count(k) < Math.ceil(foeAir * 0.6)))
        .map((k) => ({ k, s: matchup(g, k, refFoes) * (count(k) >= cap ? 0.3 : 1) }))
        .sort((a, b) => b.s - a.s);
      pick = scored[0]?.k ?? null;
    }
    if (!pick) break;
    const t = spots.find((s) => canProduce(g, side, pick!, s, true));
    if (!t) break;
    if (!produce(g, side, pick, t, true)) break;
    record(ctx, { type: 'produce', kind: pick, hex: key(t) });
    spots.splice(spots.indexOf(t), 1);
    own.push(g.units[g.units.length - 1]);
  }
}

// ============================================================
// 1ターン分
// ============================================================

export function playTurn(g: Game, side: Side, opts: PlanOptions = {}): PlanResult {
  const foe = foeOf(side);
  const cmd = opts.personality ?? PERSONALITIES.balanced;
  const scope = opts.scopeIndices ? new Set(opts.scopeIndices.map((i) => g.units[i]).filter((u): u is Unit => !!u)) : null;
  const ctx: Ctx = { g, side, foe, cmd, actions: [], threats: [], scope, capTiles: new Set(), spawnTiles: producibleHexKeys(g, side) };
  for (const t of g.towns) if (t.owner !== side) ctx.capTiles.add(key(t.at));
  for (const a of g.airports) if (a.owner !== side) ctx.capTiles.add(key(a.at));
  ctx.threats = liveUnits(g, foe).filter((e) => !e.carriedBy && g.defs[e.kind].weapons.length > 0).map((e) => makeThreat(g, e));

  attackPhase(ctx);
  movePhase(ctx, opts.fixedObjective);
  if (!opts.delegated && !g.over) producePhase(ctx);
  const n = (t: string): number => ctx.actions.filter((a) => a.type === t).length;
  return { actions: ctx.actions, summary: [`攻撃${n('attack')} 移動${n('move')} 生産${n('produce')} 輸送${n('board')}`] };
}
