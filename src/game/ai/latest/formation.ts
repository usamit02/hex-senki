import { distance } from '../../hex';
import { confirmUnit } from '../../rules';
import { liveUnits } from '../../state';
import type { Unit } from '../../types';
import type { Ctx } from './planner';
import { damageValue } from './value';

/**
 * 前線形成層。pユニットと交戦可能状態になった際の配置を決める。
 * planner はマップ全体の配置、tactics は戦闘を仕掛ける役割で、
 * formation は「pが仕掛けにくい前線形成」を受け持つ。
 *
 * 発動条件: c複数ユニットが同一pユニットに対し次pターンで交戦可能な場合。
 * 1vs1 は planner の単純判断に任せる。対象は次pターン交戦可能ユニットのみ。
 * tactics が全ての検討・実行を終えた後に発動し、tactics が実際に交戦を
 * 実行したpユニット基準では発動しない(見送ったpユニットは formation が受け持つ)。
 * 行動済みcユニットも次pターンの反撃・ZOC形成評価に含める。
 * エリア定義は tactics と共通: 基準pユニットと、実移動コストで基準ヘックスに
 * 到達可能なcユニット群。基準ヘックスを射程に収める間接兵器も含める。
 *
 * 現時点では基本的な入れ物: 報復できる味方がいてp側の損得がマイナスになる
 * 配置では、ユニット単位の脅威判断で後退させず前線を維持する。
 * 配置の総当たり最適化は今後ここに実装する。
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

/** 1vs1のHP交換(地形防御なし)の最大ダメージ */
function bestDamageNoTerrain(ctx: Ctx, atk: Unit, def: Unit): number {
  let best = 0;
  for (const w of ctx.g.defs[atk.kind].weapons) {
    const vs = w.vs?.[ctx.g.defs[def.kind].category] ?? 0;
    if (vs > 0) best = Math.max(best, Math.round(w.power * vs) - ctx.g.defs[def.kind].defense);
  }
  return Math.max(0, best);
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
  const ownCombat = liveUnits(g, side).filter((u) => !u.carriedBy && deps.isCombatKind(g, u.kind));

  for (const p of liveUnits(g, foe)) {
    if (p.carriedBy || engagedRefs.has(p)) continue;
    // 次pターンで交戦可能なcユニット群(行動済み含む)
    const group = ownCombat.filter((c) => canEngageNextTurn(ctx, deps, c, p)
      || canEngageNextTurn(ctx, deps, p, c));
    if (group.length < 2) continue; // 1vs1 は planner の単純判断

    // pがこの群を攻撃した場合の損得: 与ダメージ価値 - 次cターンの報復価値。
    // マイナスなら p は仕掛けにくい配置として前線を維持する
    const retaliators = group.filter((c) => canEngageNextTurn(ctx, deps, c, p)
      && bestDamageNoTerrain(ctx, c, p) > 0);
    if (retaliators.length === 0) continue;
    const retaliationValue = retaliators.reduce(
      (s, c) => s + damageValue(g, p, bestDamageNoTerrain(ctx, c, p)), 0);
    const pGain = Math.max(...group.map((c) => damageValue(g, c, bestDamageNoTerrain(ctx, p, c))));
    if (pGain > retaliationValue) continue;

    // 前線維持: 未行動の群ユニットはその場で待機を確定し、後退させない。
    // 間接兵器も含め、処理順序は tactics と共用する前提の入れ物とする
    for (const c of group) {
      if (c.acted || c.hp <= 0 || handled.has(c)) continue;
      ctx.actions.push({ type: 'confirm', unit: idxOf(ctx, c) });
      confirmUnit(g, c);
      handled.add(c);
    }
  }
  return handled;
}
