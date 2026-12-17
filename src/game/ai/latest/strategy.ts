import { distance, fromOffset, key, neighbors } from '../../hex';
import { calcDamage, moveCostOf } from '../../rules';
import { capitalOf, liveUnits, tileAt, townIncome } from '../../state';
import type { Cube, Game, Side, Tile, Unit } from '../../types';
import type { Personality } from '../types';
import type { Objective } from './planner';

/**
 * 戦略レイヤー(planner.ts の師団編成の上位)。2026-12-08 の仕様で占領計画を再構成した。
 * 中核は「歩兵の占領速度を最大に保ちつつ、歩兵を撃破されない」の一点。
 *
 * - 最速占領ルートの列挙: 各歩兵(徒歩・トラック・ヘリ、ダッシュ込み)×各 town について、
 *   実経路(地形込みの移動コスト)で占領完了ターンを計算する
 * - 護衛の要否判定: 各 town について、敵戦闘ユニットの到達ターンと歩兵の占領
 *   タイムラインを照合し、占領直後の敵ターンに歩兵を殺せる敵が実際に届く場合のみ
 *   「護衛が必要」と判定する。生存判定は歩兵単独ではなく、味方戦闘ユニットの
 *   反撃(返り討ち)まで含めた交換計算で行う: 敵が歩兵を殺しても返り討ちで
 *   割に合わない(潜った敵が撃破され、かつ歩兵より高価な)場合は安全とみなす
 * - 最悪ケースは想定しない: 敵の占領役が先着する town には送らないが、
 *   脅威のある town でも占領価値が高ければ割り当てはする(複数ルートの同時展開。
 *   1ルートが囮として敵を引き付ける展開を許す)
 * - 占領価値 = town収入 × 残りターン(評価窓は10ターン)。この収入×10ターンが
 *   犠牲予算の換算レートでもある(収入平均50の town ≒ 戦闘ユニット1体分)。
 *   目標の先にさらに town が連なっている方を優先する(チェーンの奥行きボーナス)
 * - フェーズ判定: 拡大期(占領レース)か戦闘期か。敵主力との接触予測ターンが、
 *   生産した戦闘ユニットの前線到着リードタイムを下回ったら戦闘期に移る
 * - 前線修理拠点: マップが大きいほど生産ユニットの前線到着に時間がかかるため、
 *   損傷ユニットは前線直後の town・空港で修理復帰させる必要がある。敵占領役と
 *   ほぼ同時期に届く(前線形成予想地点付近の)town・空港には、経済価値に
 *   修理拠点としての価値を上乗せし、首都に近い town より優先して占領目標にする
 *   (2026-12-15)。空港も占領割り当ての対象に含める
 * - 戦況(ahead): ユニット価値+収入×10 で相手を上回るかどうか
 *   (トラックの回収条件の厳しさがこれで変わる)
 */

export interface StrategyAssessment {
  phase: 'expansion' | 'combat';
  /** 経済+戦力で相手を上回っているか */
  ahead: boolean;
  ownPower: number;
  foePower: number;
  /** 敵主力クラスタの数 */
  foeClusters: number;
  /** 敵クラスタの重心と戦力 */
  frontPower: Array<{ at: Cube; power: number }>;
  /** 敵主力との接触まで(ターン)。接触済みは0、当面の脅威が無ければ Infinity */
  contactTurns: number;
  /** 生産した戦闘ユニットが前線に届くまで(ターン) */
  leadTurns: number;
  /** 敵の占領役より先着できる未占領 town の数 */
  viableTowns: number;
  /** ダッシュ計画に必要なトラック総数(既存+回収見込みのある新規) */
  dashDemand: number;
  /** 占領割り当て(歩兵→目標)。最速ルートと占領価値で決める(両フェーズ共通) */
  assignments: Map<Unit, Objective>;
  /** 占領目標ごとの護衛要否(到達範囲と交換計算で判定)。planner の師団編成が使う */
  escortNeeds: Map<Objective, boolean>;
}

/** 占領価値の評価窓(ターン)。town 1個の価値 = 収入 × このターン数 */
const VALUE_TURNS = 10;

const foeOf = (s: Side): Side => (s === 'p' ? 'e' : 'p');

/** 戦力指標(planner.ts の sidePowerTotal と同じ式: ユニット価値+収入×10) */
function powerOf(g: Game, side: Side): number {
  let p = 0;
  for (const u of liveUnits(g, side)) p += g.defs[u.kind].cost;
  for (const t of g.towns) if (t.owner === side) p += townIncome(t.population, g.incomeMedianPop) * 10;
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

/** 移動主体ごとの全ヘックス到達コスト。歩兵×town のペアごとに経路を引くと
 * 大マップ(town 150超・歩兵10体超)で思考時間が膨らむため、主体ごとに1回だけ
 * 全域ダイクストラを回して使い回す(値はペア計算と同一) */
type DistCache = Map<Unit, Map<string, number>>;
function distMapOf(g: Game, mover: Unit, cache: DistCache): Map<string, number> {
  const hit = cache.get(mover);
  if (hit) return hit;
  const dist = new Map<string, number>();
  const start = tileAt(g, mover);
  if (start) {
    const heap: Array<[number, Tile]> = [[0, start]];
    dist.set(key(start), 0);
    const pushHeap = (item: [number, Tile]): void => {
      heap.push(item);
      let i = heap.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heap[p][0] <= heap[i][0]) break;
        [heap[p], heap[i]] = [heap[i], heap[p]];
        i = p;
      }
    };
    while (heap.length) {
      const top = heap[0];
      const last = heap.pop()!;
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = i * 2 + 1;
          const r = l + 1;
          let m = i;
          if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
          if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
          if (m === i) break;
          [heap[m], heap[i]] = [heap[i], heap[m]];
          i = m;
        }
      }
      const [c, t] = top;
      if (c > (dist.get(key(t)) ?? Infinity)) continue;
      for (const n of neighbors(t)) {
        const nt = tileAt(g, n);
        if (!nt) continue;
        const step = moveCostOf(g, mover, nt);
        if (!Number.isFinite(step)) continue;
        const nc = c + step;
        if (nc < (dist.get(key(nt)) ?? Infinity)) { dist.set(key(nt), nc); pushHeap([nc, nt]); }
      }
    }
  }
  cache.set(mover, dist);
  return dist;
}

/** 徒歩で目標へ着くまでのターン数(実経路の移動コストから) */
function walkEta(g: Game, inf: Unit, at: Cube, cache: DistCache): number {
  const cost = distMapOf(g, inf, cache).get(key(at)) ?? Infinity;
  if (!Number.isFinite(cost)) return Infinity;
  return Math.max(1, Math.ceil(cost / Math.max(1, g.defs[inf.kind].move)));
}

/**
 * 輸送を使った場合の到着ターン数(実経路ベースの見積もり)。
 * 合流(互いに近づく)→搭乗→輸送側が目標の隣まで走って town の上へ降ろす、をターン単位で数える。
 * 駆動側の経路は実移動コストで測り、最後の1ステップ(town へ入る分)は
 * 「隣接から降ろす」分として差し引く
 */
function rideEta(g: Game, inf: Unit, at: Cube, carriers: Unit[], cache: DistCache): number {
  const infMove = Math.max(1, g.defs[inf.kind].move);
  const townTile = tileAt(g, at);
  let best = Infinity;
  for (const c of carriers) {
    const cm = Math.max(1, g.defs[c.kind].move);
    const total = distMapOf(g, c, cache).get(key(at)) ?? Infinity;
    const drive = Number.isFinite(total) && townTile ? Math.max(0, total - moveCostOf(g, c, townTile)) : Infinity;
    if (!Number.isFinite(drive)) continue;
    const meet = inf.carriedBy === c ? 0 : Math.ceil(distance(inf, c) / (infMove + cm));
    // 合流に使うターンの間、輸送側も目標方向へ進めるため、その分は駆動コストから差し引く
    const remaining = Math.max(0, drive - meet * cm);
    const eta = meet === 0 ? Math.max(1, Math.ceil(drive / cm)) : meet + Math.ceil(remaining / cm);
    if (eta < best) best = eta;
  }
  return best;
}

/** attacker が defender 種別に有効な武装を持つ場合の最大射程。有効な武装が無ければ -1 */
function rangeVs(g: Game, attacker: Unit, defenderKind: string): number {
  const cat = g.defs[defenderKind].category;
  let r = -1;
  for (const w of g.defs[attacker.kind].weapons) {
    if ((w.vs?.[cat] ?? 0) > 0) r = Math.max(r, w.range);
  }
  return r;
}

/**
 * attacker が、defenderAt にいる defender へ与えられる最大ダメージ(実ダメージ計算)。
 * 射程内に陣取れる前提で、距離に依存しないダメージだけを測る
 */
function bestDamageVs(g: Game, attacker: Unit, defender: Unit, defenderAt: Cube): number {
  const cat = g.defs[defender.kind].category;
  const saved = { x: defender.x, y: defender.y, z: defender.z };
  defender.x = defenderAt.x; defender.y = defenderAt.y; defender.z = defenderAt.z;
  let best = 0;
  for (const w of g.defs[attacker.kind].weapons) {
    if ((w.vs?.[cat] ?? 0) <= 0) continue;
    best = Math.max(best, calcDamage(g, attacker, defender, w));
  }
  defender.x = saved.x; defender.y = saved.y; defender.z = saved.z;
  return best;
}

/** mover が target の射撃位置(射程 range 以内)へ到達するターン数(実経路ベース) */
function arrivalTurn(g: Game, mover: Unit, target: Cube, range: number, cache: DistCache): number {
  const cost = distMapOf(g, mover, cache).get(key(target)) ?? Infinity;
  if (!Number.isFinite(cost)) return Infinity;
  const d = distance(mover, target);
  const perHex = d > 0 ? cost / d : 0;
  const reachCost = Math.max(0, cost - range * perHex);
  return Math.ceil(reachCost / Math.max(1, g.defs[mover.kind].move));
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

/**
 * 護衛の要否判定: 目標 town に最速で向かう歩兵(repInf、占領完了ターン eta)について、
 * 占領直後の敵ターンに歩兵を殺せる敵が実際に届くかを判定する。
 * 届く敵がいても、味方戦闘ユニットの反撃で潜った敵を撃破でき、かつ敵の方が
 * 高価なら、その攻撃は敵にとって割に合わないため「護衛は不要(安全)」とみなす
 */
function escortNeededFor(g: Game, side: Side, foe: Side, o: Objective, repInf: Unit, eta: number, cache: DistCache): boolean {
  if (!Number.isFinite(eta)) return false;
  // 潜ってくる敵: 占領完了までに射撃位置へ届き、歩兵を殺せるダメージを持つ敵戦闘ユニット
  interface Diver { e: Unit; dmg: number }
  const divers: Diver[] = [];
  let totalDmg = 0;
  for (const e of liveUnits(g, foe)) {
    if (e.carriedBy || g.defs[e.kind].weapons.length === 0) continue;
    const range = rangeVs(g, e, repInf.kind);
    if (range < 0) continue;
    const em = Math.max(1, g.defs[e.kind].move);
    // キューブ距離の楽観見積もりで届かない敵は、実経路を引くまでもなく対象外
    if (Math.ceil(Math.max(0, distance(e, o.at) - range) / em) > eta) continue;
    if (arrivalTurn(g, e, o.at, range, cache) > eta) continue;
    const dmg = bestDamageVs(g, e, repInf, o.at);
    if (dmg <= 0) continue;
    divers.push({ e, dmg });
    totalDmg += dmg;
  }
  if (totalDmg < repInf.hp) return false; // 集中攻撃でも殺せない
  // 反撃による抑止: 占領の翌ターンまでに射撃位置へ届く味方戦闘ユニットが、
  // 潜った敵を撃破できるなら、その敵の攻撃は割に合わないものとして数えない
  const friends = liveUnits(g, side).filter((f) => f !== repInf && f !== repInf.carriedBy
    && !f.carriedBy && g.defs[f.kind].weapons.length > 0);
  const cover: Array<{ f: Unit; used: boolean }> = [];
  for (const f of friends) {
    const range = Math.max(0, ...g.defs[f.kind].weapons.map((w) => w.range));
    const fm = Math.max(1, g.defs[f.kind].move);
    if (Math.ceil(Math.max(0, distance(f, o.at) - range) / fm) > eta + 1) continue;
    if (arrivalTurn(g, f, o.at, range, cache) > eta + 1) continue;
    cover.push({ f, used: false });
  }
  divers.sort((a, b) => b.dmg - a.dmg);
  let remaining = totalDmg;
  for (const d of divers) {
    const avail = cover.filter((c) => !c.used)
      .map((c) => ({ c, dmg: bestDamageVs(g, c.f, d.e, d.e) }))
      .filter((x) => x.dmg > 0)
      .sort((a, b) => b.dmg - a.dmg);
    let dealt = 0;
    const spent: Array<{ c: { f: Unit; used: boolean } }> = [];
    for (const x of avail) {
      if (dealt >= d.e.hp) break;
      dealt += x.dmg;
      spent.push(x);
    }
    // 返り討ちで撃破でき、かつ潜った敵の方が歩兵より高価な場合だけ抑止が効く
    if (dealt >= d.e.hp && g.defs[d.e.kind].cost > g.defs[repInf.kind].cost) {
      for (const x of spent) x.c.used = true;
      remaining -= d.dmg;
      if (remaining < repInf.hp) return false;
    }
  }
  return remaining >= repInf.hp;
}

/**
 * 空港・港の占領価値(収入換算)。生産可能エリア(首都から生産範囲内)にある、
 * jet/ship ユニットが存在する、生産要求が立つ(資金があり自軍の同種施設が
 * 生産範囲内に無い)拠点は最優先(最大級 town の収入水準90)。
 * それ以外は占領チェーン上の「ついで」として低く置く(10)。
 * 敵到達可能性が高い拠点は correctedValue の到達優位補正で相対的に上がる
 */
export function facilityCaptureValue(g: Game, side: Side, at: Cube, kind: 'airport' | 'port'): number {
  const cap = capitalOf(g, side);
  const inProduceArea = !!cap && distance(cap, at) <= g.produceRadiusHex;
  const hasUnit = liveUnits(g, side).some((u) => kind === 'airport'
    ? !!g.defs[u.kind].airportOnly
    : g.defs[u.kind].domain === 'sea');
  const facilities = kind === 'airport' ? g.airports : g.ports;
  const hasOwnInArea = !!cap && facilities.some((a) => a.owner === side && distance(cap, a.at) <= g.produceRadiusHex);
  const wantKind = Object.values(g.defs).find((d) => kind === 'airport' ? d.airportOnly : d.domain === 'sea');
  const productionDemand = !hasOwnInArea && !!wantKind && g.gold[side] >= wantKind.cost;
  return inProduceArea || hasUnit || productionDemand ? 90 : 10;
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

  // 占領ルートの列挙(実経路)と、敵の占領役の先着ターン。
  // 空港も占領割り当ての対象にする(航空ユニットの修理・補給拠点として前線で要る)
  const captureObjs = objectives.filter((o) => o.kind === 'capture' && (o.town || o.airport || o.port));
  /** 目標の収入換算。空港・港は優先度で決まる(facilityCaptureValue) */
  // 敵所有 town は収入の二重効果(自軍増+敵減)で中立の2倍の価値
  const incomeOfObj = (o: Objective): number => (o.town
    ? townIncome(o.town.population, g.incomeMedianPop) * (o.town.owner === foe ? 2 : 1)
    : facilityCaptureValue(g, side, o.at, o.port ? 'port' : 'airport'));
  const distCache: DistCache = new Map();
  const infantries = liveUnits(g, side).filter((u) => g.defs[u.kind].canCapture && !u.carriedBy);
  const carriers = liveUnits(g, side).filter((u) => (g.defs[u.kind].transport ?? 0) > 0 && u.hp > 0);
  const truckKind = Object.keys(g.defs).find((k) => (g.defs[k].transport ?? 0) > 0 && g.defs[k].weapons.length === 0);
  const truckCost = truckKind ? g.defs[truckKind].cost : Infinity;
  const existingTrucks = truckKind ? carriers.filter((u) => u.kind === truckKind).length : 0;
  // 輸送ユニットが1台も無い場合は、首都に「生産予定の仮想トラック」を置いて
  // rideEta を計算する。トラック需要は既存の輸送ユニットを使った短縮効果から
  // しか立たないため、0台のままだと短縮効果が常に0で需要が永久に立たない
  // (鶏卵問題)。生産の1ターンは ETA に加算して見積もる。
  // 歩兵が居ない開幕は従来どおり openingDash の概算が需要を担い、ここでは使わない
  const virtualTruck: Unit | null = carriers.length === 0 && truckKind && capTile
    ? ({ kind: truckKind, side, x: capTile.x, y: capTile.y, z: capTile.z, carriedBy: null } as unknown as Unit)
    : null;
  const rideCarriers = virtualTruck ? [virtualTruck] : carriers;
  // 回収条件: 優位なときは2倍、拮抗・不利なときは3倍の回収が見込める組にだけ新しいトラックを買う
  const paybackMul = (ahead ? 2 : 3) + (commander.supply >= 1.5 ? -0.5 : 0);

  // 敵の占領役(歩兵)が先着するターン数。これより遅い town には送らない
  // (敵戦闘ユニットの接近は占領そのものを妨げないため、ここでは数えない)
  const foeCaptureEtaOf = new Map<Objective, number>();
  for (const o of captureObjs) {
    let eta = Infinity;
    for (const e of liveUnits(g, foe)) {
      if (e.carriedBy || !g.defs[e.kind].canCapture) continue;
      eta = Math.min(eta, Math.ceil(distance(e, o.at) / Math.max(1, g.defs[e.kind].move)));
    }
    foeCaptureEtaOf.set(o, eta);
  }

  interface Pair { inf: Unit; o: Objective; walk: number; ride: number; eta: number; usesTruck: boolean; benefit: number; value: number }
  const pairs: Pair[] = [];
  const bestOurOf = new Map<Objective, number>();
  const repInfOf = new Map<Objective, Unit>();
  for (const o of captureObjs) {
    let bestOur = Infinity;
    for (const inf of infantries) {
      // 評価窓(10ターン)を大きく超える目標は実経路を引くまでもない
      const optimistic = Math.ceil(distance(inf, o.at) / Math.max(1, g.defs[inf.kind].move));
      if (optimistic > VALUE_TURNS + 2) continue;
      const walk = walkEta(g, inf, o.at, distCache);
      const rideRaw = rideEta(g, inf, o.at, rideCarriers, distCache);
      // 仮想トラックは生産に1ターンかかる分を加算する
      const ride = virtualTruck && Number.isFinite(rideRaw) ? rideRaw + 1 : rideRaw;
      const eta = Math.min(walk, ride);
      if (eta < bestOur) { bestOur = eta; repInfOf.set(o, inf); }
      pairs.push({ inf, o, walk, ride, eta, usesTruck: false, benefit: 0, value: 0 });
    }
    bestOurOf.set(o, bestOur);
  }

  // 先着できる town: 敵の占領役より先に(または同時に)占領を完了できる town
  let viableTowns = 0;
  for (const o of captureObjs) {
    if (o.town && (bestOurOf.get(o) ?? Infinity) <= (foeCaptureEtaOf.get(o) ?? Infinity)) viableTowns++;
  }

  // 護衛の要否(目標ごと)。最速で向かう歩兵を代表にして判定する
  const escortNeeds = new Map<Objective, boolean>();
  for (const o of captureObjs) {
    const rep = repInfOf.get(o);
    escortNeeds.set(o, rep ? escortNeededFor(g, side, foe, o, rep, bestOurOf.get(o) ?? Infinity, distCache) : false);
  }

  // 歩兵がまだ1体もいない開幕は、首都から仮想の歩兵で成否と必要台数だけ見積もる
  // (実ユニットへの割り当ては、歩兵が生産された次のターンから行う。見積もりは概算で足りる)
  let openingDash = 0;
  if (infantries.length === 0 && capTile) {
    const infKind = Object.keys(g.defs).find((k) => g.defs[k].canCapture);
    const truckMove = truckKind ? Math.max(1, g.defs[truckKind].move) : 0;
    if (infKind) {
      const im = Math.max(1, g.defs[infKind].move);
      let openingViable = 0;
      for (const o of captureObjs) {
        if (!o.town) continue;
        const d = distance(capTile, o.at);
        const walk = Math.ceil(d / im);
        if (walk > (foeCaptureEtaOf.get(o) ?? Infinity)) continue;
        openingViable++;
        if (truckMove > 0) {
          // 生産に1ターンかかり、その間に歩兵は徒歩で前進する前提の見積もり
          const ride = 1 + Math.ceil(Math.max(0, d - im - 1) / truckMove);
          // town が歩兵移動力×2ターン(6ヘックス)以内の間隔で連続する経路は
          // 徒歩で占領を連続できるため輸送不要。輸送はチェーンが途切れる
          // 長距離ジャンプ(2ターン以上短縮できる場合)にだけ割く
          const benefit = walk - ride >= 2 ? townIncome(o.town!.population, g.incomeMedianPop) * (walk - ride) : 0;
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
  // 新規購入は、敵の占領役より先着できる town への組にだけ行う
  for (const p of pairs) {
    p.benefit = p.walk - p.ride >= 2 ? incomeOfObj(p.o) * (p.walk - p.ride) : 0;
  }
  let freeTrucks = existingTrucks;
  let newTrucks = 0;
  for (const p of pairs.filter((x) => x.benefit > 0).sort((a, b) => b.benefit - a.benefit)) {
    if (freeTrucks > 0) { p.usesTruck = true; freeTrucks--; }
    else {
      const mul = existingTrucks + newTrucks < 2 ? 1 : paybackMul;
      const safe = p.ride <= (foeCaptureEtaOf.get(p.o) ?? Infinity);
      if (safe && p.benefit >= truckCost * mul) { p.usesTruck = true; newTrucks++; }
    }
    if (p.usesTruck) p.eta = p.ride;
  }

  // 割り当て: 占領価値(収入×残りターン + チェーンの奥行きボーナス + 前線修理拠点
  // ボーナス)の高い組から、歩兵と目標が重ならないよう貪欲に配る。複数ルートを
  // 同時展開するのが前提で、脅威のある town も(敵の占領役が先着しない限り)
  // 候補から外さない
  const chainOf = new Map<Objective, number>();
  for (const o of captureObjs) {
    let chain = 0;
    for (const u of captureObjs) {
      if (u !== o && u.town && distance(o.at, u.at) <= 8) chain += townIncome(u.town.population, g.incomeMedianPop);
    }
    chainOf.set(o, chain);
  }
  // 前線修理拠点ボーナス(2026-12-15): 敵占領役とほぼ同時期に届く town・空港は
  // 前線形成予想地点の直後にある修理・補給拠点になる。生産ユニットの前線到着に
  // 時間がかかる大マップほど、損傷ユニットをそこで修理復帰させる価値が大きいため、
  // 経済価値が多少劣っても優先する。首都に近い後方の拠点や、既に自軍拠点が
  // 近くにある場所では割り引く
  const foeCapTile = capitalOf(g, foe);
  const infMove = Math.max(1, ...Object.values(g.defs).filter((d) => d.canCapture).map((d) => d.move), 1);
  const capDist = capTile && foeCapTile ? distance(capTile, foeCapTile) : 0;
  const ownedBases: Cube[] = [
    ...g.towns.filter((t) => t.owner === side).map((t) => t.at),
    ...g.airports.filter((a) => a.owner === side).map((a) => a.at),
  ];
  const frontBonusOf = new Map<Objective, number>();
  for (const o of captureObjs) {
    // 前線らしさ: 敵占領役との到達ターン差が小さいほど前線に近い。
    // 敵歩兵がまだいない開幕は、両首都からの距離差で前線位置を推定する
    const etaGap = (foeCaptureEtaOf.get(o) ?? Infinity) - (bestOurOf.get(o) ?? Infinity);
    const capGap = capTile && foeCapTile
      ? (distance(foeCapTile, o.at) - distance(capTile, o.at)) / infMove
      : Infinity;
    const gap = Math.min(etaGap, capGap);
    // 敵より1〜2ターン早く届く位置が最も前線直後。後方(gap大)ほど下がり、
    // 敵が先着する位置(gap負)はそもそも割り当て対象外
    const frontness = Number.isFinite(gap) ? Math.max(0, 1 - Math.abs(gap - 1.5) / 4) : 0;
    if (frontness <= 0) { frontBonusOf.set(o, 0); continue; }
    // 修理能力: 段階制補給では city(人口10万以上)だけがHP回復、town(1万以上)は
    // 弾薬・燃料、village は燃料のみ。空港は航空ユニットの修理・補給拠点
    const repairTier = o.airport ? 0.8
      : !g.settings.supplyTiered ? 1
      : (o.town?.population ?? 0) >= 100000 ? 1
      : (o.town?.population ?? 0) >= 10000 ? 0.6 : 0.3;
    // 首都から遠い(前線に深い)拠点ほど、代替の修理場所として価値が高い
    const forward = capTile && capDist > 0
      ? Math.max(0, Math.min(1, distance(capTile, o.at) / (capDist / 2)))
      : 0;
    // 近くに既に自軍拠点があれば冗長なので割り引く
    const covered = ownedBases.some((b) => distance(b, o.at) <= 6);
    // マップが小さい(前線到着が速い)ほど修理拠点の価値は下がる
    const scaleMul = Math.min(1, leadTurns / 4);
    frontBonusOf.set(o, 240 * frontness * repairTier * (0.4 + 0.6 * forward) * scaleMul * (covered ? 0.3 : 1));
  }
  for (const p of pairs) {
    const income = incomeOfObj(p.o);
    const remaining = Math.max(0, VALUE_TURNS - p.eta);
    // 前線ボーナスは到着が遅いほど割り引く(遠い前線 town へ歩兵が直行して
    // 手前の town の占領チェーンを飛ばすと、占領速度そのものが落ちるため)
    p.value = p.eta <= (foeCaptureEtaOf.get(p.o) ?? Infinity)
      ? income * remaining + (chainOf.get(p.o) ?? 0) * Math.max(0, remaining - 2) * 0.5
        + (frontBonusOf.get(p.o) ?? 0) * (remaining / VALUE_TURNS)
      : -1;
  }
  const assignments = new Map<Unit, Objective>();
  const chosen = new Map<Unit, Pair>();
  const usedTowns = new Set<Objective>();
  // 方向分散: 価値の高い方向(大都市が連なる西側など)へ全歩兵が固まると、
  // 敵脅威の無い反対方向(千葉方面など)の中立 town が何十ターンも手つかずになる。
  // 既に選んだ目標の近くにある目標は割り引いて評価し、歩兵を複数方向へ配る
  const chosenAts: Cube[] = [];
  for (;;) {
    let best: Pair | null = null;
    let bestValue = 0;
    for (const p of pairs) {
      if (p.value <= 0) continue;
      if (assignments.has(p.inf) || usedTowns.has(p.o)) continue;
      let discount = 1;
      for (const at of chosenAts) {
        const d = distance(p.o.at, at);
        if (d <= 5) discount = Math.min(discount, 0.45);
        else if (d <= 9) discount = Math.min(discount, 0.7);
      }
      const v = p.value * discount;
      if (v > bestValue) { bestValue = v; best = p; }
    }
    if (!best) break;
    assignments.set(best.inf, best.o);
    chosen.set(best.inf, best);
    usedTowns.add(best.o);
    chosenAts.push(best.o.at);
  }
  const dashDemand = infantries.length === 0 ? openingDash : [...chosen.values()].filter((p) => p.usesTruck).length;

  // フェーズ: 先着できる town が残っていて、主力同士の接触が始まっていない間は拡大期。
  // それ以外は戦闘期(生産を戦闘ユニットへ全振りする)
  const phase: 'expansion' | 'combat' = viableTowns > 0 && contactTurns > 1 ? 'expansion' : 'combat';
  return {
    phase, ahead, ownPower, foePower,
    foeClusters: clusters.length, frontPower,
    contactTurns, leadTurns,
    viableTowns, dashDemand,
    assignments,
    escortNeeds,
  };
}
