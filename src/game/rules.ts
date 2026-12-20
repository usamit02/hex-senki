import { distance, equals, key, neighbors, pos, setPos } from './hex';
import { airportAt, capitalOf, cheapestCost, liveUnits, producibleHexKeys, refillAmmo, spawn, tileAt, townAt, unitAt } from './state';
import { TERRAINS, moveCostFor } from './terrain';
import type { Cube, Game, Side, Tile, Unit, WeaponDef } from './types';

const sideName = (s: Side): string => (s === 'p' ? 'あなた' : '敵');

/** 河川の移動コスト(移動できない) */
export const RIVER_MOVE_COST = 255;

/**
 * 移動コスト。
 * - fill は誰も通行できない
 * - 航空は地形・道路・河川を無視して常に1
 * - 艦船(sea)は water と港のヘックスのみ移動力1で入れ、それ以外には一切入れない
 * - 地上: 道路と河川の両方があるヘックスは橋で1、道路のみは1、河川のみは255(通行不可)、それ以外は地形コスト
 */
export function moveCostOf(g: Game, u: Unit, t: Tile): number {
  if (t.terrain === 'fill') return Infinity;
  if (g.defs[u.kind].domain === 'air') return 1;
  if (g.defs[u.kind].domain === 'sea') return t.terrain === 'water' || t.port ? 1 : Infinity;
  if (t.facility) return 1; // towns・空港のヘックスは河川や水であってもコスト1
  if (t.hasRoad) return 1; // 道路のみ=1、道路+河川=橋で1
  if (t.hasRiver) return RIVER_MOVE_COST;
  return moveCostFor(g.defs[u.kind], t.terrain);
}

/** 防御側の実効防御: 本体の防御力 + (地上ユニットのみ)地形の防御ボーナス。航空は地形ボーナスなし */
export function effectiveDefense(g: Game, defender: Unit, at: Tile): number {
  const def = g.defs[defender.kind];
  const terrainBonus = def.domain === 'ground' ? TERRAINS[at.terrain].defense : 0;
  return def.defense + terrainBonus;
}

/** 武装ごとの相性倍率。vs に記載のない相手には使えない武装として扱い、0 を返す */
export function weaponVs(w: WeaponDef, defenderCategory: string): number {
  return w.vs?.[defenderCategory] ?? 0;
}

/** その距離で使える武装のうち、最も有効なもの(残弾切れは使えない)。無ければ null */
/**
 * 武装選択: 全滅できる武装が複数あれば残弾数の多い方を選び、
 * 全滅できないときは一番ダメージを与えられる武装を選ぶ
 */
function selectWeapon(g: Game, attacker: Unit, defender: Unit, candidates: WeaponDef[], counter = false): WeaponDef | null {
  if (candidates.length === 0) return null;
  const lethal = candidates.filter((w) => calcDamage(g, attacker, defender, w, counter) >= defender.hp);
  if (lethal.length > 0) {
    const ammoLeft = (w: WeaponDef): number => (w.ammo < 0 ? Infinity : (attacker.ammo[w.name] ?? 0));
    return lethal.reduce((a, b) => (ammoLeft(b) > ammoLeft(a) ? b : a));
  }
  return candidates.reduce((a, b) => (calcDamage(g, attacker, defender, b, counter) > calcDamage(g, attacker, defender, a, counter) ? b : a));
}

export function pickWeapon(g: Game, attacker: Unit, defender: Unit, distOverride?: number, counter = false): WeaponDef | null {
  const dist = distOverride ?? distance(attacker, defender);
  const dCat = g.defs[defender.kind].category;
  const candidates = g.defs[attacker.kind].weapons.filter((w) =>
    dist >= w.minRange && dist <= w.range
    && weaponVs(w, dCat) > 0
    && !(g.settings.supply && w.ammo >= 0 && (attacker.ammo[w.name] ?? 0) <= 0));
  return selectWeapon(g, attacker, defender, candidates, counter);
}

/**
 * 移動後に使える武装。
 * 射程1の武装は従来どおり。射程2以上でも最小射程1以下の武装(艦船のミサイル・魚雷等)は
 * 移動後も撃てるが、移動後の射程は1に限る。最小射程2以上の武装(自走砲・対空ミサイル等)は
 * 移動前しか撃てない。
 */
export function pickWeaponAfterMove(g: Game, attacker: Unit, defender: Unit, distOverride?: number): WeaponDef | null {
  const dist = distOverride ?? distance(attacker, defender);
  const dCat = g.defs[defender.kind].category;
  const candidates = g.defs[attacker.kind].weapons.filter((w) => {
    if (w.range >= 2 && w.minRange > 1) return false;
    const effRange = w.range >= 2 && w.minRange <= 1 ? 1 : w.range;
    return dist >= w.minRange && dist <= effRange
      && weaponVs(w, dCat) > 0
      && !(g.settings.supply && w.ammo >= 0 && (attacker.ammo[w.name] ?? 0) <= 0);
  });
  return selectWeapon(g, attacker, defender, candidates);
}

/** 射程2以上の武装を持つユニットか(自走砲など) */
export function hasLongRangeWeapon(g: Game, u: Unit): boolean {
  return g.defs[u.kind].weapons.some((w) => w.range >= 2);
}

/** その相手を攻撃できる武装があるか。移動後は射程1の武装でのみ攻撃できる */
export function canAttackTarget(g: Game, a: Unit, d: Unit): boolean {
  return (a.moved ? pickWeaponAfterMove(g, a, d) : pickWeapon(g, a, d)) !== null;
}

/** HPが機数・人数を表すテーマか(現代戦・戦国)。この2テーマでは攻撃力がHPに比例して低下し、搭載可否もHPで判定する */
export function isHpCountTheme(g: Game): boolean {
  return g.settings.theme === 'modern' || g.settings.theme === 'sengoku';
}

/** ダメージ計算: 武装の攻撃力×相性 - 実効防御、最低1。反撃は追加で-2。乱数は使わない(結果は固定) */
export function calcDamage(g: Game, attacker: Unit, defender: Unit, weapon: WeaponDef, counter = false): number {
  const defTile = tileAt(g, defender);
  const effDef = defTile ? effectiveDefense(g, defender, defTile) : g.defs[defender.kind].defense;
  let base = weapon.power * weaponVs(weapon, g.defs[defender.kind].category);
  // 現代戦・戦国では、攻撃力は攻撃側の現在HP(機数・人数)に比例して低下する
  if (isHpCountTheme(g)) base *= attacker.hp / g.defs[attacker.kind].hp;
  // 戦闘結果は乱数なしで固定する(パラメータと地形だけで決まる。CPU AI の高速化のため)
  const raw = Math.round(base) - effDef - (counter ? 2 : 0);
  return Math.max(1, raw);
}

/**
 * 輸送ユニットが受けたダメージと同率で、搭載中ユニットのHPも減る(全テーマ共通)。
 * 輸送側が全滅した場合は呼び出し側で道連れ処理をするので、ここでは生存時のみ扱う
 */
export function damageCargoProportional(g: Game, carrier: Unit, dmg: number): void {
  if (dmg <= 0 || carrier.hp <= 0) return;
  const rate = dmg / g.defs[carrier.kind].hp;
  for (const c of cargoList(g, carrier)) {
    const loss = Math.round(rate * g.defs[c.kind].hp);
    if (loss > 0) c.hp = Math.max(0, c.hp - loss);
  }
}

/**
 * ZOC: そのヘックスが敵ユニットに隣接しているか(航空ユニットは地上のZOCを無視する扱い)。
 * weak モードでは、自ユニットに有効な攻撃力を持たない敵は ZOC を及ぼさない。
 * 「有効な攻撃力」= 射程1で使えて、威力×相性倍率 が 2 以上の武器を持つこと
 * (トラック・補給車のような無武装ユニットや、対戦車に小銃しかない歩兵は、戦車を足止めできない)
 */
export function inEnemyZoc(g: Game, u: Unit, at: Cube): boolean {
  const mode = g.settings.zoc;
  if (mode === 'off') return false;
  if (g.defs[u.kind].domain === 'air') return false;
  for (const n of neighbors(at)) {
    const t = tileAt(g, n);
    if (!t) continue;
    const e = unitAt(g, t);
    if (!e || e.side === u.side || e.hp <= 0) continue;
    if (mode === 'on') return true;
    const myCategory = g.defs[u.kind].category;
    const hasEffectiveWeapon = g.defs[e.kind].weapons.some(
      (w) => w.minRange <= 1 && w.range >= 1 && w.power * weaponVs(w, myCategory) >= 2,
    );
    if (hasEffectiveWeapon) return true;
  }
  return false;
}

/** 補給ユニットに隣接していれば残弾を全回復する。回復したら true */
export function resupplyFromAdjacentSupply(g: Game, u: Unit): boolean {
  if (!g.settings.supply || u.carriedBy) return false;
  // 戦闘機は補給ユニットからも補給できない(空港でのみ補充・補給できる)
  if (g.defs[u.kind].airportOnly) return false;
  // 艦船は港でのみ補給修理できる(補給ユニットからは補給できない)
  if (g.defs[u.kind].domain === 'sea') return false;
  for (const n of neighbors(u)) {
    const t = tileAt(g, n);
    if (!t) continue;
    const other = unitAt(g, t);
    if (other && other.side === u.side && other.hp > 0 && g.defs[other.kind].isSupply) {
      const before = JSON.stringify(u.ammo);
      refillAmmo(g, u);
      return JSON.stringify(u.ammo) !== before;
    }
  }
  return false;
}

/** 補給ユニットが行動したら、隣接する全ての自軍ユニット(最大6)へ補給する。補給した数を返す */
export function resupplyNeighborsOfSupply(g: Game, supplyUnit: Unit): number {
  if (!g.settings.supply || supplyUnit.carriedBy) return 0;
  if (!g.defs[supplyUnit.kind].isSupply) return 0;
  let count = 0;
  for (const n of neighbors(supplyUnit)) {
    const t = tileAt(g, n);
    if (!t) continue;
    const other = unitAt(g, t);
    if (!other || other.side !== supplyUnit.side || other.hp <= 0) continue;
    // 戦闘機は補給ユニットからも補給できない(空港でのみ補充・補給できる)
    if (g.defs[other.kind].airportOnly) continue;
    // 艦船は港でのみ補給修理できる(補給ユニットからは補給できない)
    if (g.defs[other.kind].domain === 'sea') continue;
    const before = JSON.stringify(other.ammo);
    const beforeFuel = other.fuel;
    refillAmmo(g, other);
    if (JSON.stringify(other.ammo) !== before || other.fuel !== beforeFuel) count++;
  }
  return count;
}

/** 駒が移動できるマスと、その移動コスト。移動力と燃料の両方の範囲内。ZOC有効時は敵隣接ヘックスに入ったらそこで移動終了 */
export function reachable(g: Game, u: Unit): Map<string, number> {
  const def = g.defs[u.kind];
  const budget = g.settings.supply ? Math.min(def.move, u.fuel) : def.move;
  const res = new Map<string, number>([[key(u), 0]]);
  const open: Array<{ at: Cube; cost: number }> = [{ at: pos(u), cost: 0 }];
  while (open.length) {
    open.sort((a, b) => a.cost - b.cost);
    const { at, cost } = open.shift()!;
    if (cost > (res.get(key(at)) ?? Infinity)) continue;
    if (!equals(at, u) && inEnemyZoc(g, u, at)) continue; // ZOCヘックスからは先へ進めない
    for (const n of neighbors(at)) {
      const t = tileAt(g, n);
      if (!t) continue;
      const other = unitAt(g, t);
      if (other && other.side !== u.side) continue;
      const nc = cost + moveCostOf(g, u, t);
      if (nc > budget) continue;
      const k = key(t);
      const old = res.get(k);
      if (old === undefined || nc < old) {
        res.set(k, nc);
        open.push({ at: t, cost: nc });
      }
    }
  }
  const start = key(u);
  for (const k of [...res.keys()]) {
    if (k === start) continue;
    const t = g.tiles.get(k);
    if (t && unitAt(g, t)) res.delete(k);
  }
  return res;
}

export function inRange(g: Game, a: Unit, d: Unit): boolean {
  return canAttackTarget(g, a, d);
}

/** 輸送ユニットに搭乗中のユニット一覧 */
export function cargoList(g: Game, carrier: Unit): Unit[] {
  return g.units.filter((u) => u.carriedBy === carrier && u.hp > 0);
}

/** 輸送ユニットに搭乗中の歩兵(いなければ null) */
export function cargoOf(g: Game, carrier: Unit): Unit | null {
  return cargoList(g, carrier)[0] ?? null;
}

/**
 * 搭載枠の判定。transports.categories に一致する兵科は追加枠、
 * 一致せず占領できるユニットは歩兵枠(transport の数)に入る。どちらでもなければ null。
 * 枠は互いに独立で、定員もHP判定も枠ごとに数える
 */
export function transportSlotOf(
  g: Game, carrier: Unit, passenger: Unit,
): { capacity: number; cargo: Unit[] } | null {
  const carrierDef = g.defs[carrier.kind];
  const passengerDef = g.defs[passenger.kind];
  const inExtra = (u: Unit): boolean =>
    !!carrierDef.transports && carrierDef.transports.categories.includes(g.defs[u.kind].category);
  if (inExtra(passenger)) {
    return {
      capacity: carrierDef.transports!.capacity,
      cargo: cargoList(g, carrier).filter(inExtra),
    };
  }
  if (passengerDef.canCapture) {
    return {
      capacity: carrierDef.transport ?? 0,
      cargo: cargoList(g, carrier).filter((u) => !inExtra(u)),
    };
  }
  return null;
}

/**
 * ユニットが輸送ユニットに搭乗できるか(輸送側の行動前後は問わない)。
 * 乗降場所の地形判定は呼び出し側(到達範囲・降車先)で行う
 */
export function canBoard(g: Game, inf: Unit, carrier: Unit): boolean {
  if (inf.hp <= 0 || inf.carriedBy || inf.acted) return false;
  if (carrier.hp <= 0 || carrier.side !== inf.side) return false;
  if (cargoList(g, inf).length > 0) return false; // 搭載中のユニットがある輸送ユニットは搭乗できない(入れ子禁止)
  const slot = transportSlotOf(g, carrier, inf);
  if (!slot || slot.capacity <= 0) return false;
  if (slot.cargo.length >= slot.capacity) return false; // その枠の定員まで
  // フェリー等は港ヘックスでのみ乗降できる
  if (g.defs[carrier.kind].transportPortOnly && !tileAt(g, carrier)?.port) return false;
  // 現代戦・戦国では HP は機数・人数を表すため、その枠の搭載合計HPが
  // 輸送側残HP×枠の定員を越える搭載はできない(搭乗時のみ判定)
  if (isHpCountTheme(g)) {
    const cargoHp = slot.cargo.reduce((sum, c) => sum + c.hp, 0);
    if (cargoHp + inf.hp > carrier.hp * slot.capacity) return false;
  }
  return true;
}

/**
 * 降車したユニットがそのターン行動できるか。
 * 輸送側がこのターンまだ移動も攻撃もしておらず、かつターン開始時から
 * 搭載されていたユニットだけが、降車後に通常どおり行動できる
 */
export function disembarkActionable(g: Game, carrier: Unit, cargo: Unit): boolean {
  if (carrier.moved || carrier.acted) return false;
  return cargo.boardedTurn === undefined || cargo.boardedTurn < g.turn;
}

/** 搭乗する。搭乗ユニットは盤面から消えて行動済みになる。輸送側の行動は消費しない */
export function boardUnit(g: Game, inf: Unit, carrier: Unit, cost = 0): void {
  if (g.settings.supply) inf.fuel = Math.max(0, inf.fuel - cost);
  // 空母等は搭乗したユニットの燃料・弾薬をその場で補充する(HPは回復しない)
  if (g.defs[carrier.kind].transportRefill) {
    inf.fuel = g.defs[inf.kind].fuel;
    refillAmmo(g, inf);
  }
  setPos(inf, carrier);
  inf.carriedBy = carrier;
  inf.boardedTurn = g.turn;
  inf.moved = true;
  inf.acted = true;
  inf.from = null;
  g.pendingRunSfx = g.defs[inf.kind].domain === 'air' ? 'carrier' : 'run';
  g.message = `${g.defs[inf.kind].name}が${g.defs[carrier.kind].name}に搭乗しました。`;
}

/** 降車する(対象未指定なら先頭の搭載ユニット)。輸送側の行動は消費しない */
export function disembarkUnit(g: Game, carrier: Unit, t: Tile, target?: Unit): boolean {
  const cargo = target ?? cargoOf(g, carrier);
  if (!cargo || cargo.carriedBy !== carrier || cargo.hp <= 0) return false;
  if (unitAt(g, t)) return false;
  if (moveCostOf(g, cargo, t) >= Infinity) return false; // 降車先は搭乗ユニットが移動可能な地形のみ
  // フェリー等は港ヘックスでのみ乗降できる
  if (g.defs[carrier.kind].transportPortOnly && !tileAt(g, carrier)?.port) return false;
  const actionable = disembarkActionable(g, carrier, cargo);
  cargo.carriedBy = null;
  setPos(cargo, t);
  cargo.moved = !actionable;
  cargo.acted = !actionable;
  cargo.from = null;
  g.pendingRunSfx = g.defs[cargo.kind].domain === 'air' ? 'carrier' : 'run';
  g.message = `${g.defs[cargo.kind].name}が${g.defs[carrier.kind].name}から降車しました${actionable ? '(行動できます)' : ''}。`;
  return true;
}

export function moveUnit(g: Game, u: Unit, t: Tile, cost = 0): void {
  const town = townAt(g, t);
  u.from = {
    pos: pos(u),
    cityOwner: t.city ? t.city.owner : null,
    townHexId: town ? town.hexId : null,
    townOwner: town ? town.owner : null,
  };
  setPos(u, t);
  u.moved = true;
  // 搭乗中のユニットも一緒に移動する
  for (const c of cargoList(g, u)) setPos(c, t);
  if (g.settings.supply) {
    // 燃料はマイナスにもなる。墜落の判定は移動時ではなく次ターン開始時に行う
    // (settleAirUnitsAtTurnStart)。補給できる場所で行動を終えれば墜落を免れる
    u.fuel -= cost;
    // 航空は移動で使った燃料を記録し、滞空コストはその差額だけを引く(二重に引かない)
    if (g.defs[u.kind].domain === 'air') u.airSpent = (u.airSpent ?? 0) + cost;
  }
  // 輸送ユニットが全滅したら搭乗中のユニットも全滅する
  if (u.hp <= 0) for (const c of cargoList(g, u)) c.hp = 0;
  g.pendingMoveSfx = g.defs[u.kind].moveSfx;

  // 移動後: 補給ユニットに隣接していれば残弾回復
  resupplyFromAdjacentSupply(g, u);
  // 移動後: 自分が補給ユニットなら、隣接する全ての自軍ユニットへ補給する
  resupplyNeighborsOfSupply(g, u);
  // 占領は移動しただけでは発生しない。行動を終えた時点(確定・攻撃後・ターン終了時)に tryCapture で判定する
}

/**
 * ターン開始時の航空ユニット処理(補給ON時のみ)。town・空港での補給
 * (resupplyOnOwnedTowns)の後に呼ぶ前提で、次の順に行う:
 * 1. 補給車に隣接していれば燃料・弾薬を補充する(空港限定の機種は対象外)
 * 2. 燃料がマイナスのユニットは墜落する(搭載ユニットも道連れ)。
 *    爆発アニメーションとメッセージは pendingCrashes 経由で画面側が行う
 * 3. 滞空コストとして、1ターンの燃料消費が少なくとも移動力の半分(端数は切り上げ)に
 *    なるよう差額を消費する。半分以上移動した場合は追加消費なし(移動分と二重に引かない)。
 *    補給できる場所(戦闘機は自軍空港、その他航空は自軍town・空港)にいる場合は
 *    着陸しているものとして滞空コストはかからない(生産直後も減らない)
 */
export function settleAirUnitsAtTurnStart(g: Game, side: Side): void {
  if (!g.settings.supply) return;
  let crashed = false;
  for (const u of liveUnits(g, side)) {
    if (g.defs[u.kind].domain !== 'air' || u.carriedBy) continue; // 空母等に搭載中は対象外
    resupplyFromAdjacentSupply(g, u);
    if (u.fuel < 0) {
      g.pendingCrashes.push({ at: pos(u), text: `${sideName(u.side)}の${g.defs[u.kind].name}は燃料切れで墜落した。` });
      u.hp = 0;
      for (const c of cargoList(g, u)) c.hp = 0;
      crashed = true;
    }
  }
  if (crashed) checkGameOver(g);
  // 滞空コストは生存したユニットだけが払う。前ターンに移動で使った分は差し引く
  for (const u of liveUnits(g, side)) {
    const def = g.defs[u.kind];
    if (def.domain !== 'air' || u.carriedBy) continue; // 空母等に搭載中は滞空コストなし
    // 補給できる場所にいる場合は着陸中として滞空コストなし(townと同一ヘックスの空港は空港として扱わない)
    const town = townAt(g, u);
    const airport = airportAt(g, u);
    const onOwnedTown = !!town && town.owner === side;
    const onOwnedAirport = !!airport && !town && airport.owner === side;
    const landed = def.airportOnly ? onOwnedAirport : (onOwnedTown || onOwnedAirport);
    if (!landed) {
      const due = Math.ceil(def.move / 2);
      u.fuel -= Math.max(0, due - (u.airSpent ?? 0));
    }
    u.airSpent = 0;
  }
}

/**
 * 占領判定: 歩兵(canCapture)が未占領/敵の town 上で行動を終えたら、その town を獲得する。
 * 占領できたら表示名(例: 都市「札幌市」)を返し、できなければ null。
 * 攻撃後に全滅した場合は呼ばれない(呼び出し側で生存を確認する)。
 */
export function tryCapture(g: Game, u: Unit): string | null {
  if (u.hp <= 0 || !g.defs[u.kind].canCapture) return null;
  const t = tileAt(g, u);
  if (!t) return null;
  const airport = g.airports.find((a) => a.hexId === t.id);
  if (airport && airport.owner !== u.side) {
    airport.owner = u.side;
    g.pendingCapture = { at: { x: t.x, y: t.y, z: t.z }, side: u.side };
    checkGameOver(g);
    return `空港「${airport.name}」`;
  }
  const port = g.ports.find((a) => a.hexId === t.id);
  if (port && port.owner !== u.side) {
    port.owner = u.side;
    g.pendingCapture = { at: { x: t.x, y: t.y, z: t.z }, side: u.side };
    checkGameOver(g);
    return `港「${port.name}」`;
  }
  const town = townAt(g, t);
  if (town && town.owner !== u.side) {
    town.owner = u.side;
    if (t.city) t.city.owner = u.side;
    g.pendingCapture = { at: { x: t.x, y: t.y, z: t.z }, side: u.side };
    checkGameOver(g);
    return `${town.capital ? '首都' : '都市'}「${town.name}」`;
  }
  if (!town && t.city && t.city.owner !== u.side) {
    t.city.owner = u.side;
    checkGameOver(g);
    return t.city.capital ? '城' : '村';
  }
  return null;
}

/** ターン終了時などに、その陣営の全歩兵の占領を確定させる */
export function settleCaptures(g: Game, side: Side): void {
  for (const u of liveUnits(g, side)) {
    const label = tryCapture(g, u);
    if (label) g.message = `${sideName(side)}が${label}を占領しました。`;
  }
}

export function undoMove(g: Game, u: Unit): void {
  const f = u.from;
  if (!f) return;
  const t = tileAt(g, u);
  if (t?.city) t.city.owner = f.cityOwner;
  if (f.townHexId !== null) {
    const town = g.towns.find((tw) => tw.hexId === f.townHexId);
    if (town) town.owner = f.townOwner;
  }
  setPos(u, f.pos);
  u.moved = false;
  u.from = null;
  g.message = '移動を取り消しました。';
}

export function confirmUnit(g: Game, u: Unit): void {
  u.moved = u.acted = true;
  u.from = null;
  const label = tryCapture(g, u);
  g.message = label
    ? `${sideName(u.side)}が${label}を占領しました。`
    : 'この駒の行動を確定しました。';
}

export function attack(g: Game, a: Unit, d: Unit): void {
  const A = g.defs[a.kind];
  const D = g.defs[d.kind];
  const w = a.moved ? pickWeaponAfterMove(g, a, d) : pickWeapon(g, a, d);
  if (!w) return;
  if (g.settings.supply && w.ammo >= 0) a.ammo[w.name] = (a.ammo[w.name] ?? w.ammo) - 1;
  const dmg = calcDamage(g, a, d, w);
  d.hp -= dmg;
  let counterDmg = 0;
  let m = `${a.side === 'p' ? 'あなたの' : '敵の'}${A.name}が${w.name}で${dmg}ダメージを与えた。`;
  if (d.hp <= 0) {
    for (const c of cargoList(g, d)) c.hp = 0;
    m += `${D.name}を倒した!`;
  } else {
    damageCargoProportional(g, d, dmg); // 搭載中ユニットも同率でHPが減る
    if (g.settings.counter) {
      const cw = pickWeapon(g, d, a, undefined, true);
      if (cw) {
        if (g.settings.supply && cw.ammo >= 0) d.ammo[cw.name] = (d.ammo[cw.name] ?? cw.ammo) - 1;
        const counter = calcDamage(g, d, a, cw, true);
        counterDmg = counter;
        a.hp -= counter;
        m += ` 反撃(${cw.name})で${counter}ダメージ。`;
        if (a.hp <= 0) {
          for (const c of cargoList(g, a)) c.hp = 0;
          m += `${A.name}が倒れた。`;
        } else {
          damageCargoProportional(g, a, counter);
        }
      }
    }
  }
  a.moved = a.acted = true;
  a.from = null;
  g.pendingFx = {
    a: pos(a), d: pos(d), sfx: w.sfx, id: ++g.fxSeq,
    aName: A.name, dName: D.name, weapon: w.name, damage: dmg,
    destroyed: d.hp <= 0, counterDamage: counterDmg, counterDestroyed: a.hp <= 0,
  };
  // 攻撃後に生き残っていれば、その場の town を占領する(反撃で全滅した場合は占領しない)
  if (a.hp > 0) {
    const label = tryCapture(g, a);
    if (label) m += ` ${label}を占領した。`;
  }
  g.message = m;
  checkGameOver(g);
}

export function checkGameOver(g: Game): void {
  if (g.over) return;
  const broke = (s: Side): boolean => liveUnits(g, s).length === 0 && g.gold[s] < cheapestCost(g);
  const annihilated = (s: Side): boolean => liveUnits(g, s).length === 0 && capitalOf(g, s) === null;
  const pCap = capitalOf(g, 'p');
  const eCap = capitalOf(g, 'e');
  if ((pCap && pCap.city?.owner === 'e') || broke('p') || annihilated('p')) {
    g.over = true;
    g.message = '敗北…。「新規ゲーム」で再挑戦できます。';
  } else if ((eCap && eCap.city?.owner === 'p') || broke('e') || annihilated('e')) {
    g.over = true;
    g.message = '勝利!「新規ゲーム」でもう一度遊べます。';
  }
}

/** そのヘックスにその駒を生産できるか(場所・地形・資金・上限) */
export function canProduce(g: Game, side: Side, kind: string, t: Tile, aiExecution = false): boolean {
  const def = g.defs[kind];
  if (!def || g.over) return false;
  if (!g.settings.production) return false;
  // 敵ターン中(busy)にプレイヤーが手動で生産するのを防ぐガード。
  // AI実行(観戦モードの p 側など)は対象外 — 観戦中は常時 busy のため、これに引っかかると p が一切生産できなくなる
  if (side === 'p' && g.busy && !aiExecution) return false;
  if (g.gold[side] < def.cost) return false;
  if (liveUnits(g, side).length >= g.settings.maxUnits) return false;
  if (unitAt(g, t)) return false;
  if (t.terrain === 'fill') return false;
  // 生産場所のルール:
  // - 空港タイプ(戦闘機など)は、首都から15km以内にある自軍空港のヘックスでのみ生産できる
  // - 艦船(sea)は、首都から15km以内にある自軍港のヘックスでのみ生産できる
  // - その他の航空ユニット(ヘリ等)は通常の生産範囲に加えて空港でも生産できる
  // - 地上ユニットは空港・港では何も起きず、通常の生産範囲のみ
  const cap = capitalOf(g, side);
  const withinCapital = !!cap && distance(cap, t) <= g.produceRadiusHex;
  const airport = g.airports.find((a) => a.hexId === t.id);
  // town と同一ヘックスの空港は空港として扱わない(編集アプリでも同一ヘックス不可)
  const atOwnedAirport = t.airport && !townAt(g, t) && airport?.owner === side;
  const port = g.ports.find((a) => a.hexId === t.id);
  const atOwnedPort = t.port && !townAt(g, t) && port?.owner === side;
  // 空港タイプ(戦闘機など)は空港以外では生産できない(airport フラグで判定する)
  if (def.airportOnly) {
    if (!atOwnedAirport || !withinCapital) return false;
  } else if (def.domain === 'sea') {
    if (!atOwnedPort || !withinCapital) return false;
  } else if (def.domain === 'air') {
    if (!producibleHexKeys(g, side).has(key(t)) && !atOwnedAirport) return false;
  } else {
    if (!producibleHexKeys(g, side).has(key(t))) return false;
  }
  // 地上ユニットは通行できない地形(水)には生産できない。航空はどこでも可
  if (def.domain === 'ground' && !Number.isFinite(TERRAINS[t.terrain].moveCost)) return false;
  return true;
}

export function produce(g: Game, side: Side, kind: string, t: Tile, aiExecution = false): boolean {
  if (!canProduce(g, side, kind, t, aiExecution)) return false;
  g.gold[side] -= g.defs[kind].cost;
  spawn(g, side, kind, t);
  g.message = `${sideName(side)}が${g.defs[kind].name}を生産しました。`;
  return true;
}

