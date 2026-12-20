import { distance, equals, key, neighbors } from '../../hex';
import {
  attack, canAttackTarget, confirmUnit, moveUnit, pickWeaponAfterMove, reachable,
} from '../../rules';
import { airportAt, liveUnits, tileAt, townAt, townIncome } from '../../state';
import type { Tile, Unit } from '../../types';
import type { Ctx } from './planner';
import { TERRAINS } from '../../terrain';
import { damageValue, residualOf } from './value';

/**
 * 前線形成層。pユニットと交戦可能状態になった際の配置を決める。
 * planner はマップ全体の配置、tactics は戦闘を仕掛ける役割で、
 * formation は「pが仕掛けにくい前線形成」を受け持つ。計算対象は戦闘ユニットのみ。
 *
 * 手順(2026-12-19 本人決定):
 * 1. 攻撃可能なpユニット(2以上)の火力合計(vs相性は問わない)が最大のcユニットを
 *    基準ヘックス(最前線)とする。同数は攻撃可能なpの価値合計が高い方。
 * 2. 基準ヘックス上または今cターンで移動/移動後射程内にできるcユニットを cunits。
 *    実移動で判定し、実配置は選定段階では考慮しない。
 * 3. cunits に次pターンで攻撃できるpユニットを punits。
 * 4. punits が1ターンで移動可能な c所有でない town等の10ターン収入を pamount
 *    (c所有town等は収入を倍で計算)。amount は現在位置で算定する。
 * 5. cunits が1ターンで移動可能な p所有でない town等の10ターン収入を camount
 *    (p所有town等は倍)。
 * 6. cunits の移動パターンを含め総当たりし、c移動後に攻撃できるpは都度 punits に
 *    加える。punits が次pターンで cunits を攻撃する行動列を総当たりし、
 *    価値交換スコアを cost とする。各パターンの pamount1/camount1 との差分
 *    (camount-pamount)-(camount1-pamount1) を cost に合算する。
 *    ctown上のユニットは次cターンで補充されるものとして損失0で計算する
 *    (jet は airport、ship は port のみ)。
 * 7. 各パターンに、今cターンで移動し次cターンで punits に攻撃できるcユニットを加える。
 * 9. cunits が次cターンで punits を攻撃する行動列を総当たりし、
 *    価値交換スコア - cost が最も高い手を選ぶ。目標接近は amount で近似する。
 * 10. 採用パターンの cunits を除外し、該当ユニットがなくなるまで繰り返す。
 *
 * tactics が全ての検討・実行を終えた後に発動し、tactics が実際に交戦を実行した
 * pユニット基準では発動しない。行動済みcユニットも反撃・ZOC評価に含める。
 * 配置パターンの生成段階で占有チェックを入れ、エリアごとに予算配分する
 * (重要なエリアから順に、残り時間で打ち切る)。1エリア5分程度の思考を許容する。
 */

export interface FormationDeps {
  isCombatKind(g: Ctx['g'], kind: string): boolean;
  isIndirectUnit(g: Ctx['g'], kind: string): boolean;
}

const idxOf = (ctx: Ctx, u: Unit): number => ctx.g.units.indexOf(u);

/** 次ターンに攻撃し得るか(移動+射程、間接兵器は射程内) */
function canEngageNextTurn(ctx: Ctx, deps: FormationDeps, u: Unit, target: Unit): boolean {
  const def = ctx.g.defs[u.kind];
  const d = distance(u, target);
  for (const w of def.weapons) {
    const vs = w.vs?.[ctx.g.defs[target.kind].category] ?? 0;
    if (vs <= 0) continue;
    const minR = w.minRange ?? 1;
    if (deps.isIndirectUnit(ctx.g, u.kind)) {
      if (d >= minR && d <= w.range) return true;
    } else if (d <= def.move + w.range) {
      return true;
    }
  }
  return false;
}

/** 火力合計(vs相性は問わない) */
function firepower(ctx: Ctx, u: Unit): number {
  return ctx.g.defs[u.kind].weapons.reduce((s, w) => s + w.power, 0);
}

interface SavedUnit {
  hp: number; ammo: Record<string, number>; fuel: number;
  x: number; y: number; z: number; moved: boolean; acted: boolean; from: Unit['from'];
}
function saveUnits(ctx: Ctx): SavedUnit[] {
  return ctx.g.units.map((u) => ({
    hp: u.hp, ammo: { ...u.ammo }, fuel: u.fuel,
    x: u.x, y: u.y, z: u.z, moved: u.moved, acted: u.acted, from: u.from,
  }));
}
function loadUnits(ctx: Ctx, saved: SavedUnit[]): void {
  ctx.g.units.forEach((u, i) => {
    const s = saved[i];
    u.hp = s.hp; u.ammo = { ...s.ammo }; u.fuel = s.fuel;
    u.x = s.x; u.y = s.y; u.z = s.z; u.moved = s.moved; u.acted = s.acted; u.from = s.from;
  });
}

/**
 * amount(2026-12-20 本人決定): 敵townへの到達ターン勾配(収入×(10-到達ターン)、
 * 敵方2倍は廃止)+1ターンで到達できる中立town(収入×10、和集合)。
 * ユニットごとに合計する。航空は amount に含めない。
 * 距離場は多始点ダイクストラで1回だけ事前計算する。
 */
interface TownField { cost: number; income: number }
function buildTownField(ctx: Ctx, owner: 'p' | 'e'): Map<string, TownField> {
  const { g } = ctx;
  const field = new Map<string, TownField>();
  const open: Array<{ at: { x: number; y: number; z: number }; cost: number; income: number }> = [];
  for (const t of g.towns) {
    if (t.owner !== owner) continue;
    const income = townIncome(t.population, g.incomeMedianPop);
    field.set(key(t.at), { cost: 0, income });
    open.push({ at: t.at, cost: 0, income });
  }
  while (open.length) {
    open.sort((a, b) => a.cost - b.cost);
    const cur = open.shift()!;
    const curField = field.get(key(cur.at));
    if (!curField || cur.cost > curField.cost) continue;
    for (const n of neighbors(cur.at)) {
      const tile = tileAt(g, n);
      if (!tile) continue;
      const step = tile.facility || tile.hasRoad ? 1 : TERRAINS[tile.terrain].moveCost;
      if (!Number.isFinite(step)) continue;
      const nc = cur.cost + step;
      const old = field.get(key(n));
      if (!old || nc < old.cost) {
        field.set(key(n), { cost: nc, income: cur.income });
        open.push({ at: n, cost: nc, income: cur.income });
      }
    }
  }
  return field;
}

function gradientAmount(
  ctx: Ctx, units: Unit[], field: Map<string, TownField>,
): number {
  const { g } = ctx;
  let total = 0;
  const ground = units.filter((u) => u.hp > 0 && g.defs[u.kind].domain === 'ground');
  for (const u of ground) {
    const f = field.get(key(u));
    if (f) {
      const turns = Math.ceil(f.cost / Math.max(1, g.defs[u.kind].move));
      total += f.income * Math.max(0, 10 - turns);
    }
  }
  // 1ターンで到達できる中立town(和集合)
  const neutral = new Set<string>();
  const reachSets = ground.map((u) => reachable(g, u));
  for (const t of g.towns) {
    if (t.owner !== null) continue;
    if (reachSets.some((r) => r.has(key(t.at)))) {
      neutral.add(key(t.at));
      total += townIncome(t.population, g.incomeMedianPop) * 10;
    }
  }
  void neutral;
  return total;
}

/** 補充される位置か(ctown上。jetはairport、shipはportのみ) */
function onResupply(ctx: Ctx, u: Unit): boolean {
  const { g, side } = ctx;
  const def = g.defs[u.kind];
  const tile = tileAt(g, u);
  if (!tile) return false;
  if (def.airportOnly) return airportAt(g, tile)?.owner === side;
  if (def.domain === 'sea') return g.ports.some((p) => equals(p.at, tile) && p.owner === side);
  return townAt(g, tile)?.owner === side;
}

interface AttackStep { attacker: Unit; dest: Tile | null; cost: number; target: Unit }

/** 攻撃手の候補(移動後攻撃を含む)。間接兵器はその場からのみ */
function attackSteps(ctx: Ctx, deps: FormationDeps, attackers: Unit[], targets: Unit[]): AttackStep[] {
  const { g } = ctx;
  const steps: AttackStep[] = [];
  for (const u of attackers) {
    if (u.hp <= 0 || u.acted) continue;
    const reach = reachable(g, u);
    for (const t of targets) {
      if (t.hp <= 0) continue;
      if (canAttackTarget(g, u, t)) {
        steps.push({ attacker: u, dest: null, cost: 0, target: t });
        continue;
      }
      if (deps.isIndirectUnit(g, u.kind)) continue;
      let best: Tile | null = null;
      let bestCost = Infinity;
      for (const [k, cost] of reach) {
        const tile = g.tiles.get(k);
        if (!tile || equals(tile, u)) continue;
        if (liveUnits(g, ctx.side).concat(liveUnits(g, ctx.foe)).some((x) => x !== u && equals(x, tile))) continue;
        if (pickWeaponAfterMove(g, u, t, distance(tile, t)) && cost < bestCost) {
          best = tile; bestCost = cost;
        }
      }
      if (best) steps.push({ attacker: u, dest: best, cost: bestCost, target: t });
    }
  }
  return steps;
}

/**
 * 攻撃側の最良の行動列の価値交換スコアを総当たりで求める。
 * スコア = 与ダメージ価値 - 反撃ダメージ価値。defenders 側の補充位置損失は0。
 */
function bestAttackScore(
  ctx: Ctx, deps: FormationDeps, attackers: Unit[], targets: Unit[],
  deadline: number, zeroLossOnResupply: boolean,
): number {
  const { g } = ctx;
  let best = 0;
  const search = (used: Set<Unit>, score: number): void => {
    if (score > best) best = score;
    if (Date.now() > deadline) return;
    const steps = attackSteps(ctx, deps, attackers.filter((u) => !used.has(u)), targets);
    for (const step of steps) {
      if (Date.now() > deadline) return;
      const saved = saveUnits(ctx);
      const targetHpBefore = step.target.hp;
      const attackerHpBefore = step.attacker.hp;
      if (step.dest) moveUnit(g, step.attacker, step.dest, step.cost);
      if (canAttackTarget(g, step.attacker, step.target)) attack(g, step.attacker, step.target);
      let gain = damageValue(g, step.target, targetHpBefore - Math.max(0, step.target.hp));
      if (zeroLossOnResupply && onResupply(ctx, step.target)) gain = 0;
      const counterLoss = damageValue(g, step.attacker, attackerHpBefore - Math.max(0, step.attacker.hp));
      used.add(step.attacker);
      search(used, score + gain - counterLoss);
      used.delete(step.attacker);
      loadUnits(ctx, saved);
    }
  };
  search(new Set(), 0);
  return best;
}

/** cunits の移動候補ヘックス(現在地・town上・punits射程内・基準近傍) */
function destinationCandidates(
  ctx: Ctx, deps: FormationDeps, u: Unit, base: Unit, punits: Unit[], screenUnits: Unit[] = [],
): Array<{ tile: Tile; cost: number }> {
  const { g } = ctx;
  const out = new Map<string, { tile: Tile; cost: number }>();
  const cur = tileAt(g, u);
  if (cur) out.set(key(cur), { tile: cur, cost: 0 });
  if (u.acted) return [...out.values()];
  const reach = reachable(g, u);
  const scored: Array<{ tile: Tile; cost: number; score: number }> = [];
  for (const [k, cost] of reach) {
    const tile = g.tiles.get(k);
    if (!tile || equals(tile, u)) continue;
    if (liveUnits(g, ctx.side).concat(liveUnits(g, ctx.foe)).some((x) => x !== u && equals(x, tile))) continue;
    let score = -distance(tile, base);
    const town = townAt(g, tile);
    if (town?.owner === ctx.side) score += 10;
    score += TERRAINS[tile.terrain].defense * 3; // 防御効果の高い場所を優遇
    if (deps.isIndirectUnit(g, u.kind)) {
      // 敵戦車1ユニットで全滅する死地は候補から除外する
      const lethal = punits.some((p) => g.defs[p.kind].category === 'tank'
        && distance(p, tile) <= g.defs[p.kind].move + 1
        && Math.max(...g.defs[p.kind].weapons.map((w) => w.power * (w.vs?.[g.defs[u.kind].category] ?? 0))) >= u.hp + g.defs[u.kind].defense);
      if (lethal && town?.owner !== ctx.side) continue;
      // スクリーン役の隣接1ヘックスを射程に収める前進候補を高く評価する
      const maxRange = Math.max(...g.defs[u.kind].weapons.map((w) => w.range));
      const minRange = Math.min(...g.defs[u.kind].weapons.map((w) => w.minRange ?? 1));
      if (screenUnits.some((sc) => {
        const d = distance(tile, sc);
        return d >= minRange && d <= maxRange + 1;
      })) score += 8;
    }
    if (punits.some((p) => canEngageNextTurn(ctx, deps, u, p))) score += 2;
    if (deps.isIndirectUnit(g, u.kind)
      && punits.some((p) => distance(tile, p) >= 2 && distance(tile, p) <= Math.max(...g.defs[u.kind].weapons.map((w) => w.range)))) {
      score += 5;
    }
    scored.push({ tile, cost, score });
  }
  scored.sort((a, b) => b.score - a.score);
  for (const s of scored.slice(0, 5)) out.set(key(s.tile), { tile: s.tile, cost: s.cost });
  return [...out.values()];
}

/**
 * 前線形成を実行し、formation が配置を確定したcユニット集合を返す。
 * 返されたユニットは planner の単純判断(actCombatUnit)から外れる。
 */
export function planFormation(
  ctx: Ctx,
  deps: FormationDeps,
  engagedRefs: Set<Unit>,
): Set<Unit> {
  const { g, side, foe } = ctx;
  const handled = new Set<Unit>();
  const excluded = new Set<Unit>();
  const areaBudgetMs = Math.min(60000, Math.max(10000, g.settings.aiThinkMs));
  const overallDeadline = Date.now() + areaBudgetMs;

  for (;;) {
    if (Date.now() > overallDeadline) break;
    const ownCombat = liveUnits(g, side)
      .filter((u) => !u.carriedBy && !excluded.has(u) && deps.isCombatKind(g, u.kind));
    const foeCombat = liveUnits(g, foe)
      .filter((u) => !u.carriedBy && deps.isCombatKind(g, u.kind));

    // 1. 基準ヘックス: 攻撃可能なp(2以上)の火力合計最大、同数は価値合計
    let base: Unit | null = null;
    let baseFire = -1;
    let baseValue = -1;
    for (const c of ownCombat) {
      const attackers = foeCombat.filter((p) => !engagedRefs.has(p) && canEngageNextTurn(ctx, deps, p, c));
      if (attackers.length < 2) continue;
      const fire = attackers.reduce((s, p) => s + firepower(ctx, p), 0);
      const value = attackers.reduce((s, p) => s + residualOf(g, p), 0);
      if (fire > baseFire || (fire === baseFire && value > baseValue)) {
        base = c; baseFire = fire; baseValue = value;
      }
    }
    if (!base) break;

    // 2. cunits: 基準ヘックスへ移動/移動後射程内にできるcユニット
    const cunits = ownCombat.filter((c) => {
      if (c === base) return true;
      const reach = c.acted ? new Map<string, number>() : reachable(g, c);
      if (reach.has(key(base))) return true;
      const def = g.defs[c.kind];
      return def.weapons.some((w) => {
        const minR = w.minRange ?? 1;
        if (deps.isIndirectUnit(g, c.kind)) {
          const d = distance(c, base);
          return d >= minR && d <= w.range;
        }
        for (const k of reach.keys()) {
          const tile = g.tiles.get(k);
          if (tile && distance(tile, base) >= minR && distance(tile, base) <= w.range) return true;
        }
        return false;
      });
    });

    // 3. punits: cunits に次pターンで攻撃できるpユニット
    const punits0 = foeCombat.filter((p) => !engagedRefs.has(p)
      && cunits.some((c) => canEngageNextTurn(ctx, deps, p, c)));
    if (punits0.length === 0) break;

    // 役割分担: スクリーン役(category:tank・航空)と間接兵器だけ配置を決める。
    // 艦船は対象外。その他は配置を決めないが反撃・被攻撃評価には含める
    const isScreen = (c: Unit): boolean =>
      g.defs[c.kind].category === 'tank' || g.defs[c.kind].domain === 'air';
    const isIndirect = (c: Unit): boolean => deps.isIndirectUnit(g, c.kind);
    const indirectUnits = cunits.filter(isIndirect);
    const foeField = buildTownField(ctx, foe);
    const ownField = buildTownField(ctx, side);
    const pamount = gradientAmount(ctx, punits0, ownField);
    const camount = gradientAmount(ctx, cunits, foeField);

    // 6・7・9. c移動パターン総当たり
    const movable = cunits.filter((c) => !c.acted && g.defs[c.kind].domain !== 'sea'
      && (isScreen(c) || isIndirect(c)));
    const candidates = movable.map((c) => destinationCandidates(ctx, deps, c, base!, punits0, cunits.filter(isScreen)));
    let bestScore = -Infinity;
    let bestMoves: Array<{ unit: Unit; tile: Tile; cost: number }> = [];
    const tiedMoves: Array<Array<{ unit: Unit; tile: Tile; cost: number }>> = [];
    let protectBaseline = Infinity;
    const areaDeadline = Math.min(overallDeadline, Date.now() + areaBudgetMs);

    const evaluatePattern = (moves: Array<{ unit: Unit; tile: Tile; cost: number }>): void => {
      const saved = saveUnits(ctx);
      for (const m of moves) {
        if (!equals(m.tile, m.unit)) moveUnit(g, m.unit, m.tile, m.cost);
      }
      // c移動後に攻撃できるpを punits に加える
      const punits = foeCombat.filter((p) => !engagedRefs.has(p)
        && cunits.some((c) => canEngageNextTurn(ctx, deps, p, c)));
      // amount は最初の集合 punits0 で固定する(追加されたpは攻撃総当たりのみに使う)
      const pamount1 = gradientAmount(ctx, punits0, ownField);
      const camount1 = gradientAmount(ctx, cunits, foeField);
      const amountDiff = (camount - pamount) - (camount1 - pamount1);
      // pの攻撃総当たり(cost)。ctown上損失0
      const pScore = bestAttackScore(ctx, deps, punits, cunits, areaDeadline, true);
      const cost = pScore + amountDiff;
      // 7. 次cターンで punits に攻撃できるcユニットを加える
      const extra = ownCombat.filter((c) => !cunits.includes(c)
        && punits.some((p) => canEngageNextTurn(ctx, deps, c, p)));
      // 9. cの反撃総当たり
      const cScore = bestAttackScore(ctx, deps, [...cunits, ...extra], punits, areaDeadline, false);
      const score = cScore - cost;
      // 保護制約: 間接兵器(無ければ部隊全体)への敵攻撃スコアを stay より悪化させない
      const protectTargets = indirectUnits.length > 0 ? indirectUnits : cunits;
      const protectScore = bestAttackScore(ctx, deps, punits, protectTargets, areaDeadline, true);
      loadUnits(ctx, saved);
      if (protectBaseline === Infinity) protectBaseline = protectScore;
      if (protectScore > protectBaseline + 1e-9) return;
      if (score > bestScore + 1e-9) {
        bestScore = score;
        bestMoves = moves;
        tiedMoves.length = 0;
        tiedMoves.push(moves);
      } else if (Math.abs(score - bestScore) <= 1e-9 && tiedMoves.length < 20) {
        tiedMoves.push(moves);
      }
    };

    const searchPattern = (
      idx: number,
      moves: Array<{ unit: Unit; tile: Tile; cost: number }>,
      occupied: Set<string>,
    ): void => {
      if (Date.now() > areaDeadline) return;
      if (idx >= movable.length) {
        evaluatePattern(moves);
        return;
      }
      const unit = movable[idx];
      for (const cand of candidates[idx]) {
        const k = key(cand.tile);
        if (!equals(cand.tile, unit) && occupied.has(k)) continue; // 占有チェック
        occupied.add(k);
        moves.push({ unit, tile: cand.tile, cost: cand.cost });
        searchPattern(idx + 1, moves, occupied);
        moves.pop();
        occupied.delete(k);
        if (Date.now() > areaDeadline) return;
      }
    };
    // stay パターンを最初に評価し、保護制約の基準にする
    evaluatePattern(movable.map((unit) => ({ unit, tile: tileAt(g, unit)!, cost: 0 })));
    searchPattern(0, [], new Set());
    // 同一スコアが複数あればターンごとに配置を変える(攪乱)
    if (tiedMoves.length > 1) bestMoves = tiedMoves[g.turn % tiedMoves.length];

    // 採用パターンを実盤面へ適用する
    for (const m of bestMoves) {
      if (!equals(m.tile, m.unit)) {
        ctx.actions.push({ type: 'move', unit: idxOf(ctx, m.unit), hex: key(m.tile) });
        moveUnit(g, m.unit, m.tile, m.cost);
      }
      if (!m.unit.acted) {
        ctx.actions.push({ type: 'confirm', unit: idxOf(ctx, m.unit) });
        confirmUnit(g, m.unit);
      }
      handled.add(m.unit);
    }
    for (const c of cunits) excluded.add(c);
    if (bestMoves.length === 0) break;
  }
  return handled;
}
