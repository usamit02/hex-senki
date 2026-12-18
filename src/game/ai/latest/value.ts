import { townIncome } from '../../state';
import type { Game, Side, Unit } from '../../types';
import { facilityCaptureValue } from './strategy';

/**
 * 価値関数(formation / tactics 共用)。
 * pc双方複数ユニットの価値交換を同じ通貨(ゴールド換算)で測るための部品を集める。
 * town 価値は収入×10ターン(平均収入50×10が戦闘ユニット平均価格と釣り合う換算)。
 */

/** 1HPあたりの価値(ゴールド換算) */
export const perHp = (g: Game, kind: string): number => g.defs[kind].cost / g.defs[kind].hp;

/** ユニット残存価値(コスト×残HP/最大HP)。撃破ボーナスは置かない:
 * 撃破した敵が報復できない効果は報復シミュレーションで自動的に入る */
export const residualOf = (g: Game, u: Unit): number =>
  u.hp > 0 ? g.defs[u.kind].cost * u.hp / g.defs[u.kind].hp : 0;

/** 陣営の総合価値(ユニット残存価値+town収入×10+空港・港の優先価値×10) */
export function sideValue(g: Game, side: Side): number {
  let v = 0;
  for (const u of g.units) if (u.side === side && u.hp > 0) v += residualOf(g, u);
  for (const t of g.towns) if (t.owner === side) v += townIncome(t.population, g.incomeMedianPop) * 10;
  for (const a of g.airports) if (a.owner === side) v += facilityCaptureValue(g, side, a.at, 'airport') * 10;
  for (const a of g.ports) if (a.owner === side) v += facilityCaptureValue(g, side, a.at, 'port') * 10;
  return v;
}

/** ダメージの価値(対象の1HP価値×ダメージ。残HPで頭打ち) */
export function damageValue(g: Game, target: Unit, damage: number): number {
  return perHp(g, target.kind) * Math.min(damage, Math.max(0, target.hp));
}
