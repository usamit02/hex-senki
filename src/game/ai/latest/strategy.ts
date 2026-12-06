import { distance, fromOffset } from '../../hex';
import { capitalOf, liveUnits, tileAt, townIncome } from '../../state';
import type { Cube, Game, Side, Unit } from '../../types';
import type { Personality } from '../types';
import type { Objective } from './planner';

/**
 * 戦略レイヤー(planner.ts の師団編成の上位)。
 * 師団が「歩兵の行く先に付いていく」だけだと、town が少なく遠いマップでは
 * 戦力が薄く広がって各個撃破されるため、ここで盤面全体を見て作戦を決める。
 *
 * - フェーズ判定: 拡大期(占領レース)か戦闘期か。切り替えは先読みで決める:
 *   敵主力との接触予測ターンが、生産した戦闘ユニットの前線到着リードタイムを
 *   下回ったら戦闘期に移る(その時点から作らないと接触に間に合わないため)
 * - 拡大期: 歩兵+トラックの組で、どの town をいつ取るかの割り当てを最適化する。
 *   トラックは「短縮ターン数×town収入」で回収できる組にだけ使う
 * - 戦況(ahead): ユニット価値+収入×10 でプレイヤーを上回るかどうか。
 *   護衛の要否や回収条件の厳しさがこれで変わる(planner.ts 側で使う)
 * - 敵クラスタ: 武装した敵を距離で連結した集団。戦闘期の方面数の上限と、
 *   局地優位(1.3倍)の計算に使う
 */

export interface StrategyAssessment {
  phase: 'expansion' | 'combat';
  /** 経済+戦力で相手を上回っているか */
  ahead: boolean;
  ownPower: number;
  foePower: number;
  /** 敵主力クラスタの数(戦闘期に戦力を配る方面数の上限) */
  foeClusters: number;
  /** 敵クラスタの重心と戦力 */
  frontPower: Array<{ at: Cube; power: number }>;
  /** 敵主力との接触まで(ターン)。接触済みは0、当面の脅威が無ければ Infinity */
  contactTurns: number;
  /** 生産した戦闘ユニットが前線に届くまで(ターン) */
  leadTurns: number;
  /** 拡大対象として成り立つ(敵より先着できる)未占領 town の数 */
  viableTowns: number;
  /** ダッシュ計画に必要なトラック総数(既存+回収見込みのある新規) */
  dashDemand: number;
  /** 拡大期の占領割り当て(歩兵→目標)。戦闘期では空 */
  assignments: Map<Unit, Objective>;
}

const foeOf = (s: Side): Side => (s === 'p' ? 'e' : 'p');

/** 戦力指標(planner.ts の sidePowerTotal と同じ式: ユニット価値+収入×10) */
function powerOf(g: Game, side: Side): number {
  let p = 0;
  for (const u of liveUnits(g, side)) p += g.defs[u.kind].cost;
  for (const t of g.towns) if (t.owner === side) p += townIncome(t.population) * 10;
  return p;
}

function medianOf(nums: number[]): number {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function medGroundMove(g: Game): number {
  const moves = Object.values(g.defs).filter((d) => d.domain === 'ground' && d.move > 0).map((d) => d.move);
  return Math.max(1, medianOf(moves));
}

interface Cluster { units: Unit[]; power: number; at: Cube; move: number }

/** 武装したユニットを、互いの距離が LINK 以内の連結でクラスタに分ける */
function clustersOf(g: Game, side: Side): Cluster[] {
  const LINK = 8;
  const units = liveUnits(g, side).filter((u) => !u.carriedBy && g.defs[u.kind].weapons.length > 0);
  const parent = units.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < units.length; i++) {
    for (let j = i + 1; j < units.length; j++) {
      if (distance(units[i], units[j]) <= LINK) {
        const a = find(i);
        const b = find(j);
        if (a !== b) parent[a] = b;
      }
    }
  }
  const groups = new Map<number, Unit[]>();
  units.forEach((u, i) => {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), u]);
  });
  return [...groups.values()].map((us) => {
    let col = 0;
    let row = 0;
    for (const u of us) {
      const t = tileAt(g, u);
      if (t) { col += t.col; row += t.row; }
    }
    return {
      units: us,
      power: us.reduce((s, u) => s + g.defs[u.kind].cost * (u.hp / g.defs[u.kind].hp), 0),
      at: fromOffset(Math.round(col / us.length), Math.round(row / us.length)),
      move: Math.max(1, medianOf(us.map((u) => g.defs[u.kind].move))),
    };
  });
}

/** 徒歩で目標へ着くまでのターン数(キューブ距離ベースの概算。戦略層ではこれで足りる) */
function walkEta(g: Game, inf: Unit, at: Cube): number {
  return Math.ceil(distance(inf, at) / Math.max(1, g.defs[inf.kind].move));
}

/** 輸送を使った場合の到着ターン数の概算(合流→搭乗→輸送側が走る→隣接から降車して踏む) */
function rideEta(g: Game, inf: Unit, at: Cube, carriers: Unit[]): number {
  const infMove = Math.max(1, g.defs[inf.kind].move);
  let best = Infinity;
  for (const c of carriers) {
    const cm = Math.max(1, g.defs[c.kind].move);
    const meet = inf.carriedBy === c ? 0 : Math.ceil(distance(inf, c) / (infMove + cm));
    // 最後の1ヘックスは、隣接まで走った輸送側が town の上へ降ろす分(走行距離に数えない)
    const eta = meet + Math.ceil(Math.max(0, distance(inf, at) - meet * infMove - 1) / cm);
    if (eta < best) best = eta;
  }
  return best;
}

export function assessStrategy(g: Game, side: Side, objectives: Objective[], commander: Personality): StrategyAssessment {
  const foe = foeOf(side);
  const ownPower = powerOf(g, side);
  const foePower = powerOf(g, foe);
  const ahead = ownPower > foePower;
  const clusters = clustersOf(g, foe);
  const frontPower = clusters.map((c) => ({ at: c.at, power: c.power }));
  const medMove = medGroundMove(g);
  const capTile = capitalOf(g, side);

  // 接触予測: 敵の主力クラスタ(戦力300以上)が、自軍の town・主力クラスタへ届くまで。
  // 先行する歩兵同士の小競り合いは接触に数えない(それは占領レースそのもの)
  const MAIN_POWER = 300;
  const mainClusters = clusters.filter((c) => c.power >= MAIN_POWER);
  const ownMain = clustersOf(g, side).filter((c) => c.power >= MAIN_POWER);
  const assetTargets: Cube[] = [
    ...g.towns.filter((t) => t.owner === side).map((t) => t.at),
    ...ownMain.map((c) => c.at),
  ];
  let contactTurns = Infinity;
  for (const c of mainClusters) {
    for (const t of assetTargets) {
      const d = distance(c.at, t);
      const turns = d <= c.move + 2 ? 0 : Math.ceil((d - 2) / c.move);
      if (turns < contactTurns) contactTurns = turns;
    }
  }

  // リードタイム: 戦場(首都と最寄りの敵主力の中間)まで、生産した戦闘ユニットが届くターン数。
  // 敵主力がまだ無ければ敵首都方向を戦場とみなす
  let leadTurns = 2;
  if (capTile) {
    let frontAt: Cube | null = null;
    let bestD = Infinity;
    for (const c of mainClusters.length > 0 ? mainClusters : clusters) {
      const d = distance(capTile, c.at);
      if (d < bestD) { bestD = d; frontAt = c.at; }
    }
    if (!frontAt) {
      const foeCap = capitalOf(g, foe);
      if (foeCap) frontAt = { x: foeCap.x, y: foeCap.y, z: foeCap.z };
    }
    if (frontAt) {
      const ft = tileAt(g, frontAt);
      const zone = ft ? fromOffset(Math.round((capTile.col + ft.col) / 2), Math.round((capTile.row + ft.row) / 2)) : frontAt;
      leadTurns = Math.max(1, Math.ceil(distance(capTile, zone) / medMove));
    }
  }

  // 拡大の成否判定と割り当て(組ごとの到着ターンと収支で決める)
  const captureObjs = objectives.filter((o) => o.kind === 'capture' && o.town);
  const infantries = liveUnits(g, side).filter((u) => g.defs[u.kind].canCapture && !u.carriedBy);
  const carriers = liveUnits(g, side).filter((u) => (g.defs[u.kind].transport ?? 0) > 0 && u.hp > 0);
  const truckKind = Object.keys(g.defs).find((k) => (g.defs[k].transport ?? 0) > 0 && g.defs[k].weapons.length === 0);
  const truckCost = truckKind ? g.defs[truckKind].cost : Infinity;
  const existingTrucks = truckKind ? carriers.filter((u) => u.kind === truckKind).length : 0;
  // 回収条件: 優位なときは2倍、拮抗・不利なときは3倍の回収が見込める組にだけ新しいトラックを買う
  const paybackMul = (ahead ? 2 : 3) + (commander.supply >= 1.5 ? -0.5 : 0);
  const horizon = Math.max(3, Math.min(10, Number.isFinite(contactTurns) ? contactTurns + 2 : 10));

  // town ごとに、敵(武装・歩兵とも)が先着するまでのターン数と、自軍の最速到着ターン数
  const foeEtaOf = new Map<Objective, number>();
  for (const o of captureObjs) {
    let eta = Infinity;
    for (const e of liveUnits(g, foe)) {
      if (e.carriedBy) continue;
      const ed = g.defs[e.kind];
      if (ed.weapons.length === 0 && !ed.canCapture) continue;
      eta = Math.min(eta, Math.ceil(distance(e, o.at) / Math.max(1, ed.move)));
    }
    foeEtaOf.set(o, eta);
  }

  interface Pair { inf: Unit; o: Objective; walk: number; ride: number; eta: number; usesTruck: boolean; benefit: number; value: number }
  const pairs: Pair[] = [];
  const bestOurOf = new Map<Objective, number>();
  for (const o of captureObjs) {
    let bestOur = Infinity;
    for (const inf of infantries) {
      const walk = walkEta(g, inf, o.at);
      const ride = rideEta(g, inf, o.at, carriers);
      bestOur = Math.min(bestOur, walk, ride);
      pairs.push({ inf, o, walk, ride, eta: walk, usesTruck: false, benefit: 0, value: 0 });
    }
    bestOurOf.set(o, bestOur);
  }

  // 安全に取れる town: 敵の妨害より margin ターン以上早く着ける town。
  // 接触がリードタイム圏内に入ったら margin を広げ、際どい拡大から順に畳んでいく
  const margin = contactTurns <= leadTurns ? 2 : 1;
  let viableTowns = 0;
  for (const o of captureObjs) {
    if ((bestOurOf.get(o) ?? Infinity) + margin <= (foeEtaOf.get(o) ?? Infinity)) viableTowns++;
  }

  // 歩兵がまだ1体もいない開幕は、首都から仮想の歩兵で成否と必要台数だけ見積もる
  // (実ユニットへの割り当ては、歩兵が生産された次のターンから行う)
  let openingDash = 0;
  if (infantries.length === 0 && capTile) {
    const infKind = Object.keys(g.defs).find((k) => g.defs[k].canCapture);
    const truckMove = truckKind ? Math.max(1, g.defs[truckKind].move) : 0;
    if (infKind) {
      const im = Math.max(1, g.defs[infKind].move);
      let openingViable = 0;
      for (const o of captureObjs) {
        const d = distance(capTile, o.at);
        const walk = Math.ceil(d / im);
        if (walk + margin > (foeEtaOf.get(o) ?? Infinity)) continue;
        openingViable++;
        if (truckMove > 0) {
          // 生産に1ターンかかり、その間に歩兵は徒歩で前進する前提の見積もり
          const ride = 1 + Math.ceil(Math.max(0, d - im - 1) / truckMove);
          const benefit = townIncome(o.town!.population) * Math.max(0, walk - ride);
          const mul = openingDash < 2 ? 1 : paybackMul;
          if (benefit >= truckCost * mul) openingDash++;
        }
      }
      if (openingViable > viableTowns) viableTowns = openingViable;
      openingDash = Math.min(openingDash, 3);
    }
  }

  // トラックの配分: 既存分は無料、それを超える分は回収が見込める組から順に。
  // 最初の2台までは最低限の輸送網として回収条件を緩め(トラックは使い回せるため、
  // 最初のダッシュだけで元を取る必要はない)、3台目以降は厳しくする。
  // 新規購入は、安全に取れる town への組にだけ行う
  for (const p of pairs) {
    p.benefit = p.ride < p.walk ? townIncome(p.o.town!.population) * (p.walk - p.ride) : 0;
  }
  let freeTrucks = existingTrucks;
  let newTrucks = 0;
  for (const p of pairs.filter((x) => x.benefit > 0).sort((a, b) => b.benefit - a.benefit)) {
    if (freeTrucks > 0) { p.usesTruck = true; freeTrucks--; }
    else {
      const mul = existingTrucks + newTrucks < 2 ? 1 : paybackMul;
      const safe = p.ride + margin <= (foeEtaOf.get(p.o) ?? Infinity);
      if (safe && p.benefit >= truckCost * mul) { p.usesTruck = true; newTrucks++; }
    }
    if (p.usesTruck) p.eta = p.ride;
  }

  // 割り当て: 評価(収入×残り期間)の高い組から、歩兵と town が重ならないよう貪欲に配る。
  // 敵が先着する town には配らない
  for (const p of pairs) {
    const income = townIncome(p.o.town!.population);
    p.value = p.eta <= (foeEtaOf.get(p.o) ?? Infinity) ? income * Math.max(0, horizon - p.eta) : -1;
  }
  pairs.sort((a, b) => b.value - a.value);
  const assignments = new Map<Unit, Objective>();
  const chosen = new Map<Unit, Pair>();
  const usedTowns = new Set<Objective>();
  for (const p of pairs) {
    if (p.value <= 0) continue;
    if (assignments.has(p.inf) || usedTowns.has(p.o)) continue;
    assignments.set(p.inf, p.o);
    chosen.set(p.inf, p);
    usedTowns.add(p.o);
  }
  const dashDemand = infantries.length === 0 ? openingDash : [...chosen.values()].filter((p) => p.usesTruck).length;

  // フェーズ: 安全に取れる town が残っていて、主力同士の接触が始まっていない間は拡大期。
  // それ以外は戦闘期(生産を戦闘ユニットへ全振りし、方面を絞る)
  const phase: 'expansion' | 'combat' = viableTowns > 0 && contactTurns > 1 ? 'expansion' : 'combat';
  return {
    phase, ahead, ownPower, foePower,
    foeClusters: clusters.length, frontPower,
    contactTurns, leadTurns,
    viableTowns, dashDemand,
    assignments: phase === 'expansion' ? assignments : new Map(),
  };
}
