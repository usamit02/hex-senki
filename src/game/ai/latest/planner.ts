import { distance, equals, key, neighbors } from '../../hex';
import {
  attack, boardUnit, calcDamage, canAttackTarget, canBoard, canProduce, cargoList, confirmUnit,
  disembarkUnit, hasLongRangeWeapon, moveCostOf, moveUnit,
  pickWeapon, pickWeaponAfterMove, produce, reachable,
} from '../../rules';
import {
  airportAt, capitalOf, income, liveUnits, producibleHexKeys, tileAt, townAt, townIncome, unitAt,
} from '../../state';
import { TERRAINS } from '../../terrain';
import type { Airport, Cube, Game, Side, Tile, Town, Unit } from '../../types';

/**
 * 新CPU AI(師団方式)。
 * - 戦略層: 占領/防御目標を決め、ユニットを位置関係で師団に振り分け、カウンター編成で不足を判断して生産する
 * - 戦術層: 順序付き行動リストを実エンジンに適用しながら1体ずつ決める(撃破で開いたマスは次のユニットの経路探索に反映される)
 * - 複数の行動順を試し、最も評価の高いプランを残す。最後に実エンジンで再検証しながら実行する
 * - 歩兵・トラックは師団と別行動の占領専門。補給車は師団に混ぜる
 * 【最新版AI】(旧v32。今後は版を分けず、このファイルを更新し続ける)
 * 師団は town ではなく「経済価値の高い town を目指す味方歩兵」を基準に組み、
 * 戦闘ユニットは歩兵の護衛として同行する。歩兵が全滅している間だけ town 基準の
 * 占領師団にフォールバックする。防衛は「敵の到達可能性」の緊急度が高い拠点だけに絞り、
 * 到達コストは敵ユニットの種別ごとの実移動プロファイルで計算する(歩兵・トラックも含む)。
 * 自首都防衛専用の割り当てはしない(敵歩兵が自首都に届く時点で勝敗は決している前提。
 * 2026-12-08 仕様)。首都も他の town と同じ防衛判定に通す。
 * 判断基準の距離・コストの閾値は、units.json がエンドユーザーに編集され得るため
 * 特定データ向けの定数にせず、ユニット定義の中央値から導く。
 * 戦闘ユニットの定義は「占領不可 かつ 全武装の平均 power より高い武装を持つ種」で、
 * 輸送能力の有無を問わないため武装ヘリも戦闘ユニットとして生産・編成される。
 * 定義を満たす武装が弾切れになったユニットは師団を外れ、単独で補給を最優先する。
 * 補給車は予測型で維持する: 占領目標への到着時点で燃料切れになるユニットがいて、
 * 道中の town(占領が確実な将来の town を含む)で補給できない師団に1台つける。
 * 戦闘機(airportOnly フラグ)は補給車で補給できないため、この計算から除外する。
 * 空港タイプの種は、資金不足か維持上限(floor(燃料/移動力)×占領済み空港数)に達した場合、
 * 空港に縛られない航空ユニット(ヘリなど)を代替として生産する。
 * 占領目標のスコアは経済価値×敵到達優位の補正(敵が1ターン先着するごとに半減)。
 * 補給車は担当師団(構成員または最寄り占領師団への割り当て)がある師団には要求せず、
 * 総数は司令官の性格によらず自軍ユニット数の10%を上限とする。
 * 戦術判断は tactics.ts の連携交戦に移した: 突破口周辺に絞った多対多の実ダメージ比較で
 * 攻撃を決め、孤立した敵への単独攻撃も1対1の実数比較で行う(脅威ペナルティ0.22は廃止)。
 * 逐次実行(stream)は v29 と同じ。
 * 戦略レイヤー(strategy.ts)が師団編成の上に立つ: 占領割り当ては最速ルートの列挙と
 * 占領価値(収入×10ターン)で決め、護衛の要否は敵の到達範囲と歩兵のタイムラインの
 * 照合+反撃まで含めた交換計算で判定する(届かない目標に護衛は付けない)。
 * 接触予測とリードタイムの先読みで拡大期/戦闘期を切り替え、戦闘期は生産を
 * 戦闘ユニットへ全振りする。占領のダッシュ(搭乗→走行→降車を同一ターンに行う)も
 * プレイヤーと同じく使う。
 */

import type { AiAction, Personality, PlanOptions, PlanResult } from '../types';
export type { AiAction, Personality, PlanOptions, PlanResult } from '../types';
import { planTactics } from './tactics';
import { planFormation } from './formation';
import type { TacticsDeps } from './tactics';
import { assessStrategy, facilityCaptureValue, type StrategyAssessment } from './strategy';


export const PERSONALITIES: Record<string, Personality> = {
  balanced: { name: 'バランス型', aggression: 1, defense: 1, supply: 1, risk: 1, repair: 1 },
  aggressive: { name: '好戦的', aggression: 1.5, defense: 0.7, supply: 0.8, risk: 1.3, repair: 0.7 },
  supply: { name: '補給重視', aggression: 0.8, defense: 1, supply: 1.6, risk: 0.8, repair: 1.6 },
  defensive: { name: '守り重視', aggression: 0.6, defense: 1.6, supply: 1.1, risk: 0.6, repair: 1.2 },
  tricky: { name: '奇策好き', aggression: 1.1, defense: 0.9, supply: 0.9, risk: 1.5, repair: 0.9 },
  careless: { name: 'そそっかしい', aggression: 1, defense: 1, supply: 0.7, risk: 1.2, repair: 0.6 },
};



// ---------- 状態のスナップショット/復元(行動順の試行用) ----------
interface Snapshot {
  units: Array<Omit<Unit, 'carriedBy' | 'from'> & { carriedBy: number }>;
  townOwners: Array<Side | null>;
  airportOwners: Array<Side | null>;
  cityOwners: Array<[string, Side | null]>;
  gold: Record<Side, number>;
  over: boolean;
}

function snapshot(g: Game): Snapshot {
  const idx = new Map<Unit, number>();
  g.units.forEach((u, i) => idx.set(u, i));
  return {
    units: g.units.map((u) => ({
      x: u.x, y: u.y, z: u.z, side: u.side, kind: u.kind, hp: u.hp,
      ammo: { ...u.ammo }, fuel: u.fuel, moved: u.moved, acted: u.acted,
      carriedBy: u.carriedBy ? (idx.get(u.carriedBy) ?? -1) : -1,
    })),
    townOwners: g.towns.map((t) => t.owner),
    airportOwners: g.airports.map((a) => a.owner),
    cityOwners: [...g.tiles.values()].filter((t) => t.city).map((t) => [key(t), t.city!.owner] as [string, Side | null]),
    gold: { ...g.gold },
    over: g.over,
  };
}

function restore(g: Game, s: Snapshot): void {
  const units: Unit[] = s.units.map((u) => ({ ...u, ammo: { ...u.ammo }, carriedBy: null, from: null }));
  units.forEach((u, i) => {
    const c = s.units[i].carriedBy;
    u.carriedBy = c >= 0 ? units[c] : null;
  });
  g.units.length = 0;
  g.units.push(...units);
  g.towns.forEach((t, i) => { t.owner = s.townOwners[i]; });
  g.airports.forEach((a, i) => { a.owner = s.airportOwners[i]; });
  for (const [k, owner] of s.cityOwners) {
    const t = g.tiles.get(k);
    if (t?.city) t.city.owner = owner;
  }
  g.gold = { ...s.gold };
  g.over = s.over;
  g.selected = null;
  g.reach = null;
}

// ---------- 戦略層 ----------
export interface Objective {
  kind: 'capture' | 'defend';
  at: Cube;
  name: string;
  town: Town | null;
  airport: Airport | null;
  port?: Airport | null;
  capital: boolean;
  /** 経済価値(town は収入、空港・港は優先度で決まる収入換算、首都は+100) */
  value: number;
  /** 防衛目標の割り当て上限(配備数。defend のみ) */
  guard: number;
  /** 防衛目標の配備希望種(アンチパターン。defend のみ) */
  guardKinds?: string[];
  /** 対空専任の防衛目標(首都の平時配備)。対空ミサイルしか割り当てない */
  airOnly?: boolean;
  /** 敵がこの拠点へ到達する実移動コスト(地形込み)。防衛の緊急度の判定に使う */
  enemyCost: number;
}

interface Division {
  id: number;
  objective: Objective;
  /** 護衛師団の場合、護衛対象の占領部隊(歩兵またはその輸送ユニット) */
  escort?: Unit;
  units: Unit[];
  personality: Personality;
  /** この師団の担当区域で不足しているユニット種(カウンター編成の判断) */
  deficits: string[];
}

const foeOf = (s: Side): Side => (s === 'p' ? 'e' : 'p');

/** ユニットパラメータの中央値。units.json はエンドユーザーが編集し得るため、
 * 判断基準の定数を現行データに決め打ちせず、定義全体の中央値から導くために使う */
function medianOf(nums: number[]): number {
  if (nums.length === 0) return 0;
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

interface AiStats {
  /** 地上ユニットの移動力の中央値。「約Nターンで届く距離」の物差しに使う */
  medGroundMove: number;
  /** 全ユニット定義の全武装の power の平均値。「戦闘ユニット」の定義の物差しに使う */
  avgWeaponPower: number;
}
function aiStats(g: Game): AiStats {
  const groundMoves = Object.values(g.defs).filter((d) => d.domain === 'ground').map((d) => d.move);
  const powers = Object.values(g.defs).flatMap((d) => d.weapons.map((w) => w.power));
  return {
    medGroundMove: Math.max(1, medianOf(groundMoves)),
    avgWeaponPower: powers.length > 0 ? powers.reduce((s, v) => s + v, 0) / powers.length : 0,
  };
}

/**
 * 戦闘ユニットの定義: 占領できず、全ユニットの武装 power の平均値より高い武装を持つ種。
 * 輸送能力の有無は問わないため、武装したヘリコプターも戦闘ユニットになる
 * (無武装のトラック・補給車や、武装の弱い歩兵は入らない)
 */
function isCombatKind(g: Game, kind: string): boolean {
  const def = g.defs[kind];
  if (!def || def.canCapture) return false;
  const avg = aiStats(g).avgWeaponPower;
  return def.weapons.some((w) => w.power > avg);
}

/**
 * 間接射撃ユニット: 戦闘ユニットの定義に合致する武装(平均 power 超)の最小射程が2以上の種。
 * 現行データでは自走砲(榴弾砲 2-4)と対空(対空ミサイル 2-5)が該当し、直接射撃しかできない
 * 戦車・装甲車・戦闘機・ヘリ(すべて射程1)は含まない。役割は前線の後ろからの支援射撃なので、
 * 移動には専用の位置取りルールを適用する(actCombatUnit と tactics の報復計算で使う)
 */
export function isIndirectUnit(g: Game, kind: string): boolean {
  if (!isCombatKind(g, kind)) return false;
  const avg = aiStats(g).avgWeaponPower;
  return g.defs[kind].weapons.some((w) => w.power > avg && w.minRange >= 2);
}

/**
 * 戦闘ユニットだが、定義を満たす武装(平均 power 超)が全て弾切れのユニット。
 * 師団から外して単独で補給を最優先させる対象。補給設定 OFF では弾切れ自体が起きない。
 * 歩兵を搭載中の輸送ユニットは、輸送役の既存ルールを優先して対象にしない
 */
function isOutOfAmmoCombat(g: Game, u: Unit): boolean {
  if (!g.settings.supply) return false;
  if (cargoList(g, u).length > 0) return false;
  const def = g.defs[u.kind];
  if (!isCombatKind(g, u.kind)) return false;
  const avg = aiStats(g).avgWeaponPower;
  return !def.weapons.some((w) => w.power > avg && (w.ammo < 0 || (u.ammo[w.name] ?? 0) > 0));
}

/**
 * 敵ユニット全体から各ヘックスへの「到達コスト」マップ。
 * 地上敵は地形・道路・河川込みの実移動コスト(多始点ダイクストラ)、航空敵は直線距離で見積もる。
 * 防衛の緊急度は単純なヘックス距離ではなく、この到達可能性で測る。
 * 前方に味方の拠点がある場所は、敵がそこを突破しない限り届かない=緊急度が下がる
 */
function enemyReachMap(g: Game, side: Side, mode: 'all' | 'ground' | 'air' = 'all'): Map<string, number> {
  const foe = foeOf(side);
  const out = new Map<string, number>();
  const foes = liveUnits(g, foe).filter((e) => !e.carriedBy);
  if (mode !== 'air') {
    // 地上敵は種別ごとに、その種の実移動プロファイルで多始点ダイクストラを回し、最小を取る。
    // 以前は「最初の地上種」のプロファイルで全敵を展開していたため、歩兵・トラックの
    // 到達速度が別種(戦車など)の速度で見積もられていた
    const kinds = [...new Set(foes.filter((e) => g.defs[e.kind].domain === 'ground').map((e) => e.kind))];
    for (const kind of kinds) {
      const probe = { kind } as unknown as Unit;
      const local = new Map<string, number>();
      const pq: Array<[number, Tile]> = [];
      for (const e of foes) {
        if (e.kind !== kind) continue;
        const t = tileAt(g, e);
        if (t) { local.set(key(t), 0); pq.push([0, t]); }
      }
      while (pq.length) {
        let bi = 0;
        for (let i = 1; i < pq.length; i++) if (pq[i][0] < pq[bi][0]) bi = i;
        const [c, t] = pq.splice(bi, 1)[0];
        if (c > (local.get(key(t)) ?? Infinity)) continue;
        if (c > 80) continue; // 遠方は緊急度の最低値で十分
        for (const n of neighbors(t)) {
          const nt = tileAt(g, n);
          if (!nt) continue;
          const step = moveCostOf(g, probe, nt);
          if (!Number.isFinite(step)) continue;
          const nc = c + step;
          if (nc < (local.get(key(nt)) ?? Infinity)) { local.set(key(nt), nc); pq.push([nc, nt]); }
        }
      }
      for (const [k, v] of local) if (v < (out.get(k) ?? Infinity)) out.set(k, v);
    }
  }
  if (mode !== 'ground') {
    const airFoes = foes.filter((e) => g.defs[e.kind].domain === 'air');
    if (airFoes.length > 0) {
      for (const t of g.tiles.values()) {
        if (t.terrain === 'fill') continue;
        let d = Infinity;
        for (const e of airFoes) d = Math.min(d, distance(e, t));
        if (d < (out.get(key(t)) ?? Infinity)) out.set(key(t), d);
      }
    }
  }
  return out;
}

/** 自軍の地上部隊が各ヘックスへ到達する最小コスト(種別ごとの実移動プロファイルで展開し最小を取る) */
function ownGroundReachMap(g: Game, side: Side): Map<string, number> {
  const out = new Map<string, number>();
  const mine = liveUnits(g, side).filter((u) => !u.carriedBy && g.defs[u.kind].domain === 'ground');
  const kinds = [...new Set(mine.map((u) => u.kind))];
  for (const kind of kinds) {
    const probe = { kind } as unknown as Unit;
    const local = new Map<string, number>();
    const pq: Array<[number, Tile]> = [];
    for (const e of mine) {
      if (e.kind !== kind) continue;
      const t = tileAt(g, e);
      if (t) { local.set(key(t), 0); pq.push([0, t]); }
    }
    while (pq.length) {
      let bi = 0;
      for (let i = 1; i < pq.length; i++) if (pq[i][0] < pq[bi][0]) bi = i;
      const [c, t] = pq.splice(bi, 1)[0];
      if (c > (local.get(key(t)) ?? Infinity)) continue;
      if (c > 80) continue;
      for (const n of neighbors(t)) {
        const nt = tileAt(g, n);
        if (!nt) continue;
        const step = moveCostOf(g, probe, nt);
        if (!Number.isFinite(step)) continue;
        const nc = c + step;
        if (nc < (local.get(key(nt)) ?? Infinity)) { local.set(key(nt), nc); pq.push([nc, nt]); }
      }
    }
    for (const [k, v] of local) if (v < (out.get(k) ?? Infinity)) out.set(k, v);
  }
  return out;
}

/** 陣営の総合力(戦術フェーズの advantageFactor と同じ定義: 保有ユニットのコスト合計+占領town収入×10) */
function sidePowerTotal(g: Game, side: Side): number {
  let p = 0;
  for (const u of liveUnits(g, side)) p += g.defs[u.kind].cost;
  for (const t of g.towns) if (t.owner === side) p += townIncome(t.population, g.incomeMedianPop) * 10;
  return p;
}

/**
 * 優勢時の首都進軍補正。経済+ユニット価値で優位な側ほど、拠点防衛より敵首都への
 * 進軍を優先させる。終盤に経済大国が敵首都へ動かず、打ち切りまで守り切って勝つ
 * 展開は合理的だが面白くないため、優位が大きいほど補正を強める(防衛に穴が開く
 * ことも許容する)。戻り値は 1(互角以下)〜3(圧倒的優位)で、司令官の攻撃性で強まる
 */
function pushFactor(g: Game, side: Side, commander: Personality): number {
  const own = sidePowerTotal(g, side);
  const foeP = sidePowerTotal(g, foeOf(side));
  if (foeP <= 0 || own <= foeP) return 1;
  return Math.min(3, 1 + (own / foeP - 1) * commander.aggression);
}

/** 移動プロファイルで到達コストと経路を計算する(予算超過は展開しない) */
function reachFrom(g: Game, mover: Unit, budget: number): { dist: Map<string, number>; prev: Map<string, string> } {
  const dist = new Map<string, number>();
  const prev = new Map<string, string>();
  const pq: Array<[number, Tile]> = [];
  const start = tileAt(g, mover);
  if (!start) return { dist, prev };
  dist.set(key(start), 0);
  pq.push([0, start]);
  while (pq.length) {
    let bi = 0;
    for (let i = 1; i < pq.length; i++) if (pq[i][0] < pq[bi][0]) bi = i;
    const [c, t] = pq.splice(bi, 1)[0];
    if (c > (dist.get(key(t)) ?? Infinity)) continue;
    for (const n of neighbors(t)) {
      const nt = tileAt(g, n);
      if (!nt) continue;
      const step = moveCostOf(g, mover, nt);
      if (!Number.isFinite(step)) continue;
      const nc = c + step;
      if (nc > budget || nc >= (dist.get(key(nt)) ?? Infinity)) continue;
      dist.set(key(nt), nc);
      prev.set(key(nt), key(t));
      pq.push([nc, nt]);
    }
  }
  return { dist, prev };
}

function buildObjectives(g: Game, side: Side, commander: Personality = PERSONALITIES.balanced): Objective[] {
  const foe = foeOf(side);
  const out: Objective[] = [];
  const push = pushFactor(g, side, commander);
  const reach = enemyReachMap(g, side);
  const groundReach = enemyReachMap(g, side, 'ground');
  const incomeOf = (t: Town): number => townIncome(t.population, g.incomeMedianPop);

  // ---------- 防衛目標(2026-12-18 方針) ----------
  // planner の目標は大まかな流れ。実際の戦闘は tactics が位置関係で判断する。
  // 首都も通常 town と同様に扱う。緊急度・重要度・空港特例は無い。
  const avgGroundCombatMove = (() => {
    const moves = Object.entries(g.defs)
      .filter(([kind, d]) => d.domain === 'ground' && isCombatKind(g, kind))
      .map(([, d]) => d.move);
    return moves.length > 0 ? moves.reduce((a, b) => a + b, 0) / moves.length : aiStats(g).medGroundMove;
  })();
  const townIncomes = g.towns.map(incomeOf);
  const maxTownIncome = townIncomes.length > 0 ? Math.max(...townIncomes) : 100;
  const minTownIncome = townIncomes.length > 0 ? Math.min(...townIncomes) : 10;
  const anyJet = liveUnits(g, side).concat(liveUnits(g, foe))
    .some((u) => g.defs[u.kind].airportOnly);
  const anyShip = liveUnits(g, side).concat(liveUnits(g, foe))
    .some((u) => g.defs[u.kind].domain === 'sea');
  const airportValue = anyJet ? maxTownIncome : minTownIncome;
  const portValue = anyShip ? maxTownIncome : minTownIncome;

  interface DefCandidate {
    at: Cube; name: string; town: Town | null; airport: Airport | null; port: Airport | null;
    capital: boolean;
    /** 範囲内の収入項目キー(和集合の合算用) */
    rangeItems: Map<string, number>;
    amount1: number;
    threats: Unit[];
    hasGroundThreat: boolean;
    minThreatCost: number;
    guardKinds: string[];
  }
  const candidates: DefCandidate[] = [];
  const ownedFacilities: Array<{ at: Cube; name: string; town: Town | null; airport: Airport | null; port: Airport | null; capital: boolean }> = [
    ...g.towns.filter((t) => t.owner === side)
      .map((t) => ({ at: t.at, name: t.name, town: t, airport: null, port: null, capital: t.capital === side })),
    ...g.airports.filter((a) => a.owner === side)
      .map((a) => ({ at: a.at, name: a.name, town: null, airport: a, port: null, capital: false })),
    ...g.ports.filter((a) => a.owner === side)
      .map((a) => ({ at: a.at, name: a.name, town: null, airport: null, port: a, capital: false })),
  ];

  // 脅威ユニット: ①占領可能(搭乗中含む) ②地上戦闘。次々回敵ターンまでに
  // 到達可能か(敵の移動2回分)を実移動コストで測る
  interface ThreatInfo { unit: Unit; capturer: boolean; reach: { dist: Map<string, number>; prev: Map<string, string> }; budget: number }
  const threatInfos: ThreatInfo[] = [];
  for (const e of liveUnits(g, foe)) {
    const def = g.defs[e.kind];
    if (def.canCapture) {
      const mover = e.carriedBy ?? e;
      // 搭乗中は輸送側の移動2回分+降車後の歩兵移動1回分を到達範囲とする
      const budget = g.defs[mover.kind].move * 2 + (e.carriedBy ? def.move : 0);
      threatInfos.push({ unit: e, capturer: true, reach: reachFrom(g, mover, budget), budget });
    } else if (!e.carriedBy && def.domain === 'ground' && isCombatKind(g, e.kind)) {
      const budget = def.move * 2;
      threatInfos.push({ unit: e, capturer: false, reach: reachFrom(g, e, budget), budget });
    }
  }
  const ownCombat = liveUnits(g, side).filter((u) => !u.carriedBy && isCombatKind(g, u.kind));
  // 1vs1のHP交換(地形防御なし)で上回る攻撃を、経路ヘックスのいずれかへ
  // 次の自ターンに仕掛けられるか。重複計上は近似として許容する
  const damageNoTerrain = (atkKind: string, defKind: string): number => {
    let best = 0;
    for (const w of g.defs[atkKind].weapons) {
      const vs = w.vs?.[g.defs[defKind].category] ?? 0;
      if (vs > 0) best = Math.max(best, Math.round(w.power * vs) - g.defs[defKind].defense);
    }
    return best;
  };
  const canIntercept = (c: Unit, threat: Unit, pathKeys: string[]): boolean => {
    if (damageNoTerrain(c.kind, threat.kind) <= damageNoTerrain(threat.kind, c.kind)) return false;
    const cdef = g.defs[c.kind];
    for (const pk of pathKeys) {
      const t = g.tiles.get(pk);
      if (!t) continue;
      const d = distance(c, t);
      for (const w of cdef.weapons) {
        const vs = w.vs?.[g.defs[threat.kind].category] ?? 0;
        if (vs <= 0) continue;
        const minR = w.minRange ?? 1;
        if (d >= minR && d <= w.range) return true;
        if (minR <= 1 && d <= cdef.move + 1) return true;
      }
    }
    return false;
  };
  const pathKeysOf = (info: ThreatInfo, at: Cube): string[] => {
    const keys: string[] = [];
    let k: string | undefined = key(at);
    while (k) {
      keys.push(k);
      k = info.reach.prev.get(k);
    }
    return keys;
  };

  // 配備希望種: ①のみは対歩兵の戦闘ユニット最大2、②含む場合は敵該当+
  // 到達可能な敵航空のアンチパターンで最大敵と同数。予算は10ターン収入
  const counterKindInDomain = (enemyCategory: string, domain: string): string | null => {
    let best: string | null = null;
    let bestScore = 0;
    for (const [kind, def] of Object.entries(g.defs)) {
      if (def.domain !== domain || !isCombatKind(g, kind)) continue;
      for (const w of def.weapons) {
        const score = w.power * (w.vs?.[enemyCategory] ?? 0);
        if (score > bestScore) { bestScore = score; best = kind; }
      }
    }
    return best;
  };
  const deploymentKinds = (hasGround: boolean, threats: Unit[], center: Cube, budget10: number): string[] => {
    const kinds: string[] = [];
    let spent = 0;
    const tryAdd = (kind: string | null): void => {
      if (!kind) return;
      const cost = g.defs[kind].cost;
      if (spent + cost > budget10) return;
      kinds.push(kind);
      spent += cost;
    };
    if (!hasGround) {
      const infCat = threats.find((t) => g.defs[t.kind].canCapture);
      const kind = infCat ? counterKindInDomain(g.defs[infCat.kind].category, 'ground') : null;
      tryAdd(kind);
      tryAdd(kind);
      return kinds;
    }
    const enemies = [...threats];
    for (const e of liveUnits(g, foe)) {
      if (e.carriedBy || g.defs[e.kind].domain !== 'air' || !isCombatKind(g, e.kind)) continue;
      if (distance(e, center) <= g.defs[e.kind].move * 2) enemies.push(e);
    }
    for (const e of enemies) tryAdd(counterKindInDomain(g.defs[e.kind].category, 'ground'));
    return kinds;
  };

  const nextIncome = income(g, side);
  const ownCombatTotal = Math.max(1, ownCombat.length);
  for (const f of ownedFacilities) {
    const threats: Unit[] = [];
    let hasGroundThreat = false;
    let minThreatCost = Infinity;
    for (const info of threatInfos) {
      const cost = info.reach.dist.get(key(f.at));
      if (cost === undefined) continue;
      threats.push(info.unit);
      if (!info.capturer) hasGroundThreat = true;
      minThreatCost = Math.min(minThreatCost, cost);
    }
    if (threats.length === 0) continue;
    // 迎撃可能な味方が脅威と同数以上いれば防衛目標にしない
    const pathKeys = threatInfos
      .filter((info) => threats.includes(info.unit))
      .flatMap((info) => pathKeysOf(info, f.at));
    const interceptors = ownCombat.filter((c) =>
      threats.some((t) => canIntercept(c, t, pathKeys))).length;
    if (interceptors >= threats.length) continue;
    // 範囲: 中心から地上戦闘ユニットの平均移動力で到達できる範囲
    const rangeItems = new Map<string, number>();
    const probe = ownCombat.find((u) => g.defs[u.kind].domain === 'ground') ?? ownCombat[0];
    const rangeDist = probe
      ? reachFrom(g, { ...probe, x: f.at.x, y: f.at.y, z: f.at.z }, avgGroundCombatMove).dist
      : new Map<string, number>();
    for (const t of g.towns) {
      if (rangeDist.has(key(t.at))) rangeItems.set(`town:${key(t.at)}`, incomeOf(t));
    }
    for (const a of g.airports) {
      if (rangeDist.has(key(a.at))) rangeItems.set(`airport:${key(a.at)}`, airportValue);
    }
    for (const a of g.ports) {
      if (rangeDist.has(key(a.at))) rangeItems.set(`port:${key(a.at)}`, portValue);
    }
    const amount1 = [...rangeItems.values()].reduce((s, v) => s + v, 0);
    // 仮配備数で条件3を判定する(1ターン収入のamountで絞り込む)
    const provisional = deploymentKinds(hasGroundThreat, threats, f.at, amount1 * 10);
    if (amount1 <= nextIncome * (provisional.length / ownCombatTotal)) continue;
    candidates.push({
      ...f, rangeItems, amount1, threats, hasGroundThreat, minThreatCost,
      guardKinds: provisional,
    });
  }

  // 条件4: 脅威の原因ユニットが同じ候補を統合し、最も脅威の到達コストが
  // 低い候補のみを防衛目標とする。amountは範囲の和集合で合算する
  const parent = candidates.map((_, i) => i);
  const findRoot = (x: number): number => {
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
    return x;
  };
  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      if (candidates[i].threats.some((t) => candidates[j].threats.includes(t))) {
        const a = findRoot(i); const b = findRoot(j);
        if (a !== b) parent[a] = b;
      }
    }
  }
  const groups = new Map<number, DefCandidate[]>();
  candidates.forEach((c, i) => {
    const r = findRoot(i);
    groups.set(r, [...(groups.get(r) ?? []), c]);
  });
  for (const group of groups.values()) {
    const center = [...group].sort((a, b) => a.minThreatCost - b.minThreatCost)[0];
    const unionItems = new Map<string, number>();
    for (const c of group) for (const [k, v] of c.rangeItems) unionItems.set(k, v);
    const amount1 = [...unionItems.values()].reduce((s, v) => s + v, 0);
    const threats = [...new Set(group.flatMap((c) => c.threats))];
    const hasGround = group.some((c) => c.hasGroundThreat);
    const guardKinds = deploymentKinds(hasGround, threats, center.at, amount1 * 10);
    out.push({
      kind: 'defend', at: center.at, name: center.name, town: center.town,
      airport: center.airport, port: center.port, capital: center.capital,
      value: amount1, guard: guardKinds.length, guardKinds,
      enemyCost: center.minThreatCost,
    });
  }
  // 占領目標: 未占領・敵の town と空港
  // スコア補正: 経済価値に「敵の到達優位」を重ねる。敵の地上部隊の方が先に着ける town
  // (敵前線の奥にある高価値 town)は今は奪えないため、優位のターン数1につき価値を半減させる。
  // 自軍が前進すれば優位は縮んで補正は自動で解けるため、膠着時は手前の town を
  // 奪い返す目標が相対的に上がる(師団目標が近づく分、補給車の要求も自然に減る)
  const ownReach = ownGroundReachMap(g, side);
  const medMove = aiStats(g).medGroundMove;
  /** 自軍と敵の到達ターン差(正=敵が先着する分) */
  const gapAt = (at: Cube): number => {
    const foeT = (groundReach.get(key(at)) ?? Infinity) / medMove;
    const ourT = (ownReach.get(key(at)) ?? Infinity) / medMove;
    return ourT - foeT;
  };
  const correctedValue = (raw: number, at: Cube): number => {
    const gap = gapAt(at);
    if (!Number.isFinite(gap) || gap <= 0) return raw;
    return Math.max(1, raw * Math.pow(0.5, gap));
  };
  for (const t of g.towns) {
    if (t.owner === side) continue;
    const isCap = t.capital === foe;
    // 敵所有 town の占領は自軍収入増+敵収入減の二重効果があるため、
    // 中立 town の2倍の価値で数える。これが無いと中立都市が残っている間、
    // 師団目標が中立方向へ寄り、プレイヤー都市・前線へ向かわない
    const raw = incomeOf(t) * (t.owner === foe ? 2 : 1) + (isCap ? 100 : 0);
    let value = correctedValue(raw, t.at);
    if (isCap && push > 1 && Number.isFinite(gapAt(t.at))) {
      // 敵首都だけは、優勢時に到達優位の割り引きを緩め(push 1につき2ターン分)、
      // 価値そのものも push 倍に押し上げる。通常は敵陣の奥で価値が潰れて
      // 誰も向かわないが、優勢な側は守りを崩してでも落としにいかせる
      const gap = Math.max(0, gapAt(t.at) - (push - 1) * 2);
      value = Math.max(1, raw * Math.pow(0.5, gap)) * push;
    }
    out.push({ kind: 'capture', at: t.at, name: t.name, town: t, airport: null, capital: isCap, value, guard: 0, enemyCost: reach.get(key(t.at)) ?? Infinity });
  }
  for (const a of g.airports) {
    if (a.owner === side) continue;
    out.push({ kind: 'capture', at: a.at, name: a.name, town: null, airport: a, capital: false, value: correctedValue(facilityCaptureValue(g, side, a.at, 'airport'), a.at), guard: 0, enemyCost: reach.get(key(a.at)) ?? Infinity });
  }
  for (const a of g.ports) {
    if (a.owner === side) continue;
    out.push({ kind: 'capture', at: a.at, name: a.name, town: null, airport: null, port: a, capital: false, value: correctedValue(facilityCaptureValue(g, side, a.at, 'port'), a.at), guard: 0, enemyCost: reach.get(key(a.at)) ?? Infinity });
  }
  return out;
}


/** 目標付近の敵カテゴリ構成に対して、最も有効な自軍ユニット種を返す */
function counterKindFor(g: Game, enemyCategory: string): string | null {
  let best: string | null = null;
  let bestScore = 0;
  for (const [kind, def] of Object.entries(g.defs)) {
    if (!isCombatKind(g, kind)) continue;
    for (const w of def.weapons) {
      const score = w.power * (w.vs?.[enemyCategory] ?? 0);
      if (score > bestScore) { bestScore = score; best = kind; }
    }
  }
  return best;
}

/** 指定ユニットが目標ヘックスへ到達するまでの移動コスト(自種のプロファイルでダイクストラ) */
function travelCost(g: Game, mover: Unit, to: Cube): number {
  const probe = mover;
  const dist = new Map<string, number>();
  const pq: Array<[number, Tile]> = [];
  const start = tileAt(g, mover);
  if (!start) return Infinity;
  dist.set(key(start), 0);
  pq.push([0, start]);
  const goal = tileAt(g, to);
  if (!goal) return Infinity;
  while (pq.length) {
    let bi = 0;
    for (let i = 1; i < pq.length; i++) if (pq[i][0] < pq[bi][0]) bi = i;
    const [c, t] = pq.splice(bi, 1)[0];
    if (c > (dist.get(key(t)) ?? Infinity)) continue;
    if (equals(t, goal)) return c;
    for (const n of neighbors(t)) {
      const nt = tileAt(g, n);
      if (!nt) continue;
      const step = moveCostOf(g, probe, nt);
      if (!Number.isFinite(step)) continue;
      const nc = c + step;
      if (nc < (dist.get(key(nt)) ?? Infinity)) { dist.set(key(nt), nc); pq.push([nc, nt]); }
    }
  }
  return dist.get(key(goal)) ?? Infinity;
}

function buildDivisions(g: Game, side: Side, objectives: Objective[], commander: Personality, _turn: number, scopeUnits?: Set<Unit>, occTargets?: Map<Unit, Objective>, strategy?: StrategyAssessment | null): Division[] {
  const stats = aiStats(g);
  const foe = foeOf(side);
  // 戦況: 優位なときだけ「念のため」の護衛を許し、拮抗・不利では実脅威がある目標にだけ付ける
  // (戦略レイヤーがある場合は、そちらの護衛要否判定を優先する)
  const ahead = strategy ? strategy.ahead : sidePowerTotal(g, side) > sidePowerTotal(g, foe);
  const result: Division[] = [];
  const divByObjective = new Map<Objective, Division>();
  const mkDiv = (o: Objective, escort?: Unit): Division => {
    const d: Division = {
      id: result.length, objective: o, escort, units: [],
      personality: commander, // 師団司令官はゲーム設定に従う(師団ごとの性格差は設けない)
      deficits: [],
    };
    result.push(d);
    return d;
  };
  const getDiv = (o: Objective): Division => {
    let d = divByObjective.get(o);
    if (!d) { d = mkDiv(o); divByObjective.set(o, d); }
    return d;
  };
  if (objectives.length === 0) return [];
  const defendObjs = objectives.filter((o) => o.kind === 'defend');
  const captureObjs = objectives.filter((o) => o.kind === 'capture');
  const assigned = new Map<Objective, number>();
  const countOf = (o: Objective): number => assigned.get(o) ?? 0;
  const bump = (o: Objective): void => { assigned.set(o, countOf(o) + 1); };

  // 所属候補(戦闘ユニット)のプール
  const pool: Unit[] = [];
  for (const u of liveUnits(g, side)) {
    if (u.carriedBy || u.acted) continue;
    if (scopeUnits && !scopeUnits.has(u)) continue;
    const def = g.defs[u.kind];
    if (def.canCapture) continue; // 歩兵は占領専門の別行動
    if ((def.transport ?? 0) > 0 && def.weapons.length === 0) continue; // 無武装輸送も別行動
    if (isOutOfAmmoCombat(g, u)) continue; // 弾切れ戦闘ユニットは師団を外れ、単独で補給を最優先する
    pool.push(u);
  }
  const takeNearest = (from: Cube, pred?: (u: Unit) => boolean): Unit | null => {
    let best: Unit | null = null;
    let bd = Infinity;
    for (const u of pool) {
      if (pred && !pred(u)) continue;
      const d = distance(u, from);
      if (d < bd) { bd = d; best = u; }
    }
    if (best) pool.splice(pool.indexOf(best), 1);
    return best;
  };

  // 1) 防衛師団: 配備希望種(アンチパターン)を近い順に割り当てる。
  //    現ターンで攻撃可能なユニット、次の敵ターンで攻撃されるユニット、
  //    防衛目標より敵首都への移動コストが低いヘックスのユニット、
  //    他の防衛目標に割り当て済みのユニットは除外する。足りない分は
  //    deficits として生産要求に回す
  const foeCapital = capitalOf(g, foe);
  const canAttackNow = (u: Unit): boolean =>
    liveUnits(g, foe).some((e) => !e.carriedBy && canAttackTarget(g, u, e));
  for (const o of [...defendObjs].sort((a, b) => a.enemyCost - b.enemyCost)) {
    const div = getDiv(o);
    const capCostFromObjective = foeCapital && pool[0] ? travelCost(g, { ...pool[0], x: o.at.x, y: o.at.y, z: o.at.z } as Unit, foeCapital) : Infinity;
    const eligible = (u: Unit): boolean => {
      if (canAttackNow(u)) return false;
      if (threatAt(g, side, u, u.kind) > 0) return false;
      if (foeCapital && travelCost(g, u, foeCapital) < capCostFromObjective) return false;
      return true;
    };
    for (const kind of o.guardKinds ?? []) {
      const u = takeNearest(o.at, (x) => x.kind === kind && eligible(x))
        ?? takeNearest(o.at, (x) => isCombatKind(g, x.kind) && eligible(x));
      if (u) { div.units.push(u); bump(o); }
      else div.deficits.push(kind);
    }
  }

  // 3) 護衛師団: 占領部隊(歩兵)を基準に編成する。
  //    規模は (a) 味方総数×目標の重要度シェア (b) 目標付近の敵戦力
  //    (c) こちらが目標に着くまでに到達し得る敵戦力 から決め、
  //    距離の上限は設けず、占領部隊に近いユニットから強制的に所属させる
  interface Party { leader: Unit; inf: Unit; div: Division; expected: Unit[]; cap: number }
  const parties: Party[] = [];
  if (occTargets && occTargets.size > 0) {
    const totalValue = [...occTargets.values()].reduce((s, o) => s + o.value, 0);
    const totalCombat = pool.length
      + result.reduce((s, d) => s + d.units.length, 0);
    for (const [inf, obj] of occTargets) {
      const leader = inf.carriedBy ?? inf;
      const mover = leader; // 移動の主体(徒歩なら歩兵、搭載中なら輸送側)
      const etaTurns = Math.max(1, Math.ceil(travelCost(g, mover, obj.at) / Math.max(1, g.defs[mover.kind].move)));
      const nearR = stats.medGroundMove * 2;
      const expected = liveUnits(g, foe).filter((e) => !e.carriedBy
        && (distance(e, obj.at) <= nearR || distance(e, obj.at) <= etaTurns * g.defs[e.kind].move));
      const armedThreat = expected.filter((e) => g.defs[e.kind].weapons.length > 0).length;
      let cap: number;
      if (strategy) {
        // 護衛の規模は戦略レイヤーの要否判定に従う: 敵戦闘ユニットが占領完了までに
        // 実際に届き、反撃でも抑止できない目標にだけ、脅威+1 の護衛を付ける。
        // 届かない目標には付けない(戦闘ユニットは他の占領目標へ回す)
        const need = strategy.escortNeeds.get(obj) ?? armedThreat > 0;
        cap = need ? Math.min(totalCombat, armedThreat + 1) : 0;
      } else {
        const share = totalValue > 0 ? Math.round(totalCombat * (obj.value / totalValue)) : 0;
        // 護衛の規模: 優位なときは従来どおり(価値シェアと予想敵+1)。
        // 拮抗・不利なときは、武装した敵が実際に迫っている目標にだけ、その脅威+1を付ける
        cap = ahead
          ? Math.max(share, Math.min(totalCombat, expected.length + 1))
          : armedThreat > 0 ? Math.min(totalCombat, armedThreat + 1) : 0;
      }
      parties.push({ leader, inf, div: mkDiv(obj, leader), expected, cap });
    }
    // 重要度の高い目標から順に、近いユニットを割り当てる
    parties.sort((a, b) => b.div.objective.value - a.div.objective.value);
    for (const p of parties) {
      while (p.div.units.length < p.cap) {
        const u = takeNearest(p.leader);
        if (!u) break;
        p.div.units.push(u);
      }
    }
    // カウンター編成: 予想敵戦力に対して不足する種は、遠くても(他師団からでも)連れてくる。
    // それでも足りない分は deficits として生産に回す
    for (const p of parties) {
      // 護衛を付けない目標には不足を出さない
      // (生産が細切れの護衛に吸われて主力が育たないのを防ぐ)
      if (strategy ? p.cap <= 0 : (!ahead && p.expected.every((e) => g.defs[e.kind].weapons.length === 0))) continue;
      const cats = new Map<string, number>();
      for (const e of p.expected) {
        const c = g.defs[e.kind].category;
        cats.set(c, (cats.get(c) ?? 0) + 1);
      }
      for (const [cat, n] of [...cats.entries()].sort((a, b) => b[1] - a[1])) {
        const kind = counterKindFor(g, cat);
        if (!kind) continue;
        const need = Math.ceil(n / 2);
        const haveIn = (units: Unit[]): number => units.filter((u) => u.kind === kind).length;
        while (haveIn(p.div.units) < need) {
          let u = takeNearest(p.leader, (x) => x.kind === kind);
          if (!u) {
            // 他の(より重要度の低い)護衛師団から融通する
            for (const q of [...parties].reverse()) {
              if (q === p || q.div.units.length <= 1) continue;
              const cand = q.div.units.filter((x) => x.kind === kind)
                .sort((a, b) => distance(a, p.leader) - distance(b, p.leader))[0];
              if (cand) {
                q.div.units.splice(q.div.units.indexOf(cand), 1);
                u = cand;
                break;
              }
            }
          }
          if (!u) break;
          p.div.units.push(u);
        }
        if (haveIn(p.div.units) < need) p.div.deficits.push(kind);
      }
    }
  }

  // 4) 残りは護衛の必要な師団へ優先的に回す(上限なし)。戦略レイヤーがある場合は、
  // 護衛不要と判定された目標には付けず、不足している占領目標(town 基準)へ向かわせる。
  // 護衛が無ければ town 基準の占領にフォールバック
  for (const u of [...pool]) {
    pool.splice(pool.indexOf(u), 1);
    const hosts = strategy ? parties.filter((p) => p.cap > 0) : parties;
    if (hosts.length > 0) {
      const p = [...hosts].sort((a, b) => distance(u, a.leader) - distance(u, b.leader))[0];
      p.div.units.push(u);
      continue;
    }
    if (captureObjs.length > 0) {
      const bonus = (o: Objective): number => (o.capital ? 16 : o.town ? Math.min(18, o.value / 12) : 4);
      const o = [...captureObjs].sort((a, b) => (distance(u, a.at) - bonus(a)) - (distance(u, b.at) - bonus(b)))[0];
      getDiv(o).units.push(u);
      continue;
    }
    const anyDef = defendObjs
      .filter((o) => countOf(o) < o.guard)
      .sort((a, b) => distance(u, a.at) - distance(u, b.at))[0];
    if (anyDef) { getDiv(anyDef).units.push(u); bump(anyDef); }
  }

  // カウンター編成(護衛師団以外): 目標付近の敵カテゴリを見て不足種別を算出する
  for (const d of result) {
    if (d.escort) continue; // 護衛師団の不足は編成時に算出済み
    if (d.objective.kind === 'defend') continue; // 防衛師団の不足も編成時に算出済み
    const nearFoes = liveUnits(g, foe).filter((e) => !e.carriedBy && distance(e, d.objective.at) <= stats.medGroundMove * 2);
    const cats = new Map<string, number>();
    for (const e of nearFoes) {
      const c = g.defs[e.kind].category;
      cats.set(c, (cats.get(c) ?? 0) + 1);
    }
    for (const [cat, n] of [...cats.entries()].sort((a, b) => b[1] - a[1])) {
      const kind = counterKindFor(g, cat);
      if (!kind) continue;
      const haveCount = liveUnits(g, side).filter((u) => !u.carriedBy && u.kind === kind && distance(u, d.objective.at) <= stats.medGroundMove * 2).length;
      if (haveCount < Math.ceil(n / 2)) d.deficits.push(kind);
    }
    void commander;
  }
  return result;
}

// ---------- 評価 ----------
/**
 * そのヘックスに自軍ユニット(kind)が立つ場合に、来ターン敵から受ける見込みダメージ。
 * 純利益判定と脅威分散(2026-12-20 本人決定):
 * 敵ごとに、攻撃で得る価値から報復で失う価値を引いた純利益を狙いやすさとし、
 * 純利益が0以下の対象への脅威は0。脅威予算(与ダメージ)は狙いやすさに比例して
 * 対象へ配分する(敵1ユニットが攻撃できるのは1対象だけのため)。
 * これにより航空1機で多数のユニットや生産ヘックスが一律に死地判定されるのを避ける。
 */
function threatAt(g: Game, side: Side, at: Cube, kind: string): number {
  const foe = foeOf(side);
  const myDef = g.defs[kind];
  const tile = tileAt(g, at);
  const terrainDef = tile && myDef.domain === 'ground' ? TERRAINS[tile.terrain].defense : 0;
  const friends = liveUnits(g, side).filter((u) => !u.carriedBy);
  // 敵が対象を攻撃した後、味方が報復で与えられる最大ダメージ価値(最良の報復役1体)
  const retaliationValue = (enemy: Unit, targetAt: Cube): number => {
    const ed = g.defs[enemy.kind];
    let best = 0;
    for (const f of friends) {
      if (f === enemy) continue;
      const fd = g.defs[f.kind];
      for (const w of fd.weapons) {
        const vs = w.vs?.[ed.category] ?? 0;
        if (vs <= 0) continue;
        const minR = w.minRange ?? 1;
        const d = distance(f, targetAt);
        const canHit = isIndirectUnit(g, f.kind)
          ? d >= minR && d <= w.range + 1
          : d <= fd.move + w.range;
        if (!canHit) continue;
        const dmg = Math.max(0, Math.round(w.power * vs) - ed.defense);
        best = Math.max(best, dmg * (ed.cost / ed.hp));
      }
    }
    return best;
  };
  const damageOf = (e: Unit, targetAt: Cube, targetKind: string): number => {
    const ed = g.defs[e.kind];
    const td = g.defs[targetKind];
    const tTile = tileAt(g, targetAt);
    const tDef = tTile && td.domain === 'ground' ? TERRAINS[tTile.terrain].defense : 0;
    const d = distance(e, targetAt);
    let best = 0;
    for (const w of ed.weapons) {
      const vs = w.vs?.[td.category] ?? 0;
      if (vs <= 0) continue;
      const minR = w.minRange ?? 1;
      if (d >= minR && d <= w.range) best = Math.max(best, w.power * vs);
      else if ((w.range < 2 || minR <= 1) && d <= ed.move + 1) best = Math.max(best, w.power * vs);
    }
    return Math.max(0, Math.round(best) - (td.defense + tDef));
  };
  void terrainDef;
  const parts: number[] = [];
  for (const e of liveUnits(g, foe)) {
    if (e.carriedBy) continue;
    const ed = g.defs[e.kind];
    if (ed.weapons.length === 0) continue;
    const dmg = damageOf(e, at, kind);
    if (dmg <= 0) continue;
    const gain = dmg * (myDef.cost / myDef.hp);
    const wHere = Math.max(0, gain - retaliationValue(e, at));
    if (wHere <= 0) continue; // 純利益が無い攻撃は脅威にならない
    // 他の味方対象への狙いやすさ合計(脅威分散の分母)
    let sumW = wHere;
    for (const f of friends) {
      if (equals(f, at)) continue;
      const fd = g.defs[f.kind];
      const fDmg = damageOf(e, f, f.kind);
      if (fDmg <= 0) continue;
      const fGain = fDmg * (fd.cost / fd.hp);
      sumW += Math.max(0, fGain - retaliationValue(e, f));
    }
    parts.push(dmg * (wHere / sumW));
  }
  parts.sort((a, b) => b - a);
  return parts.slice(0, 3).reduce((s, v) => s + v, 0);
}

/** 盤面全体の自軍視点スコア(プラン同士の比較用) */
function evaluateState(g: Game, side: Side): number {
  const foe = foeOf(side);
  let score = 0;
  for (const u of liveUnits(g, side)) score += g.defs[u.kind].cost * (u.hp / g.defs[u.kind].hp);
  for (const u of liveUnits(g, foe)) score -= g.defs[u.kind].cost * (u.hp / g.defs[u.kind].hp);
  // town の価値は収入(人口)に比例させる。経済価値の大きい都市の占領・防衛を優先するため
  const townValue = (t: Town): number => 20 + townIncome(t.population, g.incomeMedianPop);
  for (const t of g.towns) {
    if (t.owner === side) score += townValue(t);
    else if (t.owner === foe) score -= townValue(t);
  }
  score += g.airports.filter((a) => a.owner === side).length * 40;
  score -= g.airports.filter((a) => a.owner === foe).length * 40;
  const foeCap = capitalOf(g, foe);
  if (foeCap?.city?.owner === side) score += 100000;
  const myCap = capitalOf(g, side);
  if (myCap?.city?.owner === foe) score -= 100000;
  return score;
}

/** 未占領の town・空港のヘックスか。占領できないユニットがここに居座ると歩兵が占領できなくなる */
function blocksCapture(g: Game, side: Side, t: Tile): boolean {
  const town = townAt(g, t);
  if (town) return town.owner !== side;
  const airport = airportAt(g, t);
  return !!airport && airport.owner !== side;
}

/** そのユニットが補給を受けられるヘックスか(ターン開始時の補給条件と同じ考え方) */
function isResupplyHex(g: Game, side: Side, u: Unit, t: Tile): boolean {
  const def = g.defs[u.kind];
  const town = townAt(g, t);
  const airport = airportAt(g, t);
  const onOwnedTown = !!town && town.owner === side;
  const onOwnedAirport = !!airport && !town && airport.owner === side;
  if (def.airportOnly) return onOwnedAirport;
  return def.domain === 'air' ? onOwnedTown || onOwnedAirport : onOwnedTown;
}

function nearestResupplyDist(g: Game, side: Side, u: Unit, from: Cube): number {
  let best = Infinity;
  for (const t of g.tiles.values()) {
    if (t.terrain === 'fill') continue;
    if (isResupplyHex(g, side, u, t)) best = Math.min(best, distance(from, t));
  }
  return best;
}

// ---------- 戦術層 ----------
export interface Ctx {
  g: Game;
  side: Side;
  foe: Side;
  commander: Personality;
  divisions: Division[];
  divOf: Map<Unit, Division>;
  objectives: Objective[];
  actions: AiAction[];
  summary: string[];
  rng: () => number;
  delegated: boolean;
  /** 占領専門部隊の割り当て(歩兵→目標)。全歩兵が同じ方向へ固まらないよう重複なく配る */
  occTargets: Map<Unit, Objective>;
  /** 委任時: 行動できるユニットの制限(null なら全ユニット) */
  scopeUnits: Set<Unit> | null;
  /** 目標ヘックスまでの実移動コスト表のキャッシュ(キー: 目標|ユニット種) */
  costCache: Map<string, Map<string, number>>;
  /** 戦略レイヤー(strategy.ts)の判定。委任・固定目標のときは null */
  strategy: StrategyAssessment | null;
}

/**
 * 目標ヘックスから逆向きにダイクストラし、各ヘックスから目標までの実移動コストを求める。
 * キューブ距離と違い、水や山で迂回する経路も正しく評価できる
 */
function costMapTo(ctx: Ctx, u: Unit, target: Cube): Map<string, number> {
  const cacheKey = `${key(target)}|${u.kind}`;
  const hit = ctx.costCache.get(cacheKey);
  if (hit) return hit;
  const { g } = ctx;
  const dist = new Map<string, number>();
  const start = tileAt(g, target);
  if (start) {
    dist.set(key(start), 0);
    const open: Array<{ at: Tile; cost: number }> = [{ at: start, cost: 0 }];
    while (open.length) {
      open.sort((a, b) => a.cost - b.cost);
      const { at, cost } = open.shift()!;
      if (cost > (dist.get(key(at)) ?? Infinity)) continue;
      if (cost > 400) continue;
      const enter = moveCostOf(g, u, at); // 隣のヘックスから at へ入るコスト
      if (!Number.isFinite(enter) || enter >= 255) continue;
      for (const n of neighbors(at)) {
        const t = tileAt(g, n);
        if (!t || t.terrain === 'fill') continue;
        const occ = unitAt(g, t);
        if (occ && occ.side !== u.side) continue; // 敵ユニットのヘックスは通過できない
        const nc = cost + enter;
        const k = key(t);
        if (nc < (dist.get(k) ?? Infinity)) {
          dist.set(k, nc);
          open.push({ at: t, cost: nc });
        }
      }
    }
  }
  ctx.costCache.set(cacheKey, dist);
  return dist;
}

const idxOf = (g: Game, u: Unit): number => g.units.indexOf(u);

/** 航空ユニットの燃料安全: 移動後に燃料切れで墜落せず、補給地点へ帰れる燃料を残す(全性格共通の最優先ルール) */
function fuelSafeAfter(ctx: Ctx, u: Unit, dest: Tile, cost: number): boolean {
  const { g, side } = ctx;
  if (!g.settings.supply) return true;
  const def = g.defs[u.kind];
  const after = u.fuel - cost;
  if (def.domain !== 'air') return true;
  if (after <= 0) return false; // 移動した時点で墜落する
  if (isResupplyHex(g, side, u, dest)) return true;
  const back = nearestResupplyDist(g, side, u, dest);
  return !Number.isFinite(back) || after >= back;
}

/** 修理対象とするHP割合のライン。師団で不足している種は粘り、余裕のある種は早めに下がる。性格でも上下する */
function repairThreshold(ctx: Ctx, u: Unit, div: Division | null): number {
  let t = 0.45 * ctx.commander.repair * (div?.personality.repair ?? 1);
  if (div) {
    if (div.deficits.includes(u.kind)) t *= 0.5;
    else if (div.units.filter((x) => x.kind === u.kind).length >= 3) t *= 1.4;
  }
  return Math.min(0.85, Math.max(0.1, t));
}

/** 到達可能な中で最も脅威が低いヘックスへ移動する(現在より安全な場合のみ)。補給移動の最終フォールバック */
function retreatToSafest(ctx: Ctx, u: Unit): boolean {
  const { g, side } = ctx;
  const myTile = tileAt(g, u);
  if (!myTile) return false;
  const reach = reachable(g, u);
  let best: Tile | null = null;
  let bestThreat = threatAt(g, side, myTile, u.kind);
  for (const [k, cost] of reach) {
    const t = g.tiles.get(k);
    if (!t || equals(t, u)) continue;
    if (!fuelSafeAfter(ctx, u, t, cost)) continue;
    if (!g.defs[u.kind].canCapture && blocksCapture(g, side, t)) continue;
    const th = threatAt(g, side, t, u.kind);
    if (th < bestThreat) { bestThreat = th; best = t; }
  }
  if (!best) return false;
  ctx.actions.push({ type: 'move', unit: idxOf(g, u), hex: key(best) });
  moveUnit(g, u, best, reach.get(key(best)) ?? 0);
  return true;
}

/**
 * 補給地点へ近づく移動。移動したら true。
 * 補給へ向かうユニットは単独行動で味方との連携が取れないため、通常の移動より強いガードで動く:
 * - 拠点の選定は敵脅威マップで補正する。敵前線の後方に取り残された自townのように、
 *   そのヘックス自体が致命傷圏内(脅威≧残HP)の拠点は選ばない。到着前に全滅するため。
 *   残った拠点は「距離+脅威」の小さい順に選ぶ
 * - 移動は致命傷ガードつき+脅威の減点を大きくし、できるだけ攻撃を受けないヘックスを選ぶ。
 *   それでも進めない場合は、到達可能な中で最も安全なヘックスへ下がる(固まらないため)
 */
function moveTowardResupply(ctx: Ctx, u: Unit): boolean {
  const { g, side } = ctx;
  let safe: Tile | null = null;
  let safeScore = Infinity;
  let any: Tile | null = null;
  let anyScore = Infinity;
  for (const t of g.tiles.values()) {
    if (t.terrain === 'fill' || !isResupplyHex(g, side, u, t)) continue;
    const th = threatAt(g, side, t, u.kind);
    const score = distance(u, t) + th;
    if (score < anyScore) { anyScore = score; any = t; }
    if (th < u.hp && score < safeScore) { safeScore = score; safe = t; }
  }
  const target = safe ?? any;
  if (!target || equals(target, u)) return false;
  if (moveTowardPoint(ctx, u, target, ctx.commander, true, 1)) return true;
  return retreatToSafest(ctx, u);
}

interface Scored { score: number; dest: Tile | null; cost: number; target: Unit | null }

function pickBest(ctx: Ctx, cands: Scored[], personality: Personality): Scored | null {
  if (cands.length === 0) return null;
  cands.sort((a, b) => b.score - a.score);
  // そそっかしい師団長は、ときどき次善の手を選ぶ
  if (personality.name === 'そそっかしい' && cands.length > 1 && ctx.rng() < 0.25) return cands[1];
  return cands[0];
}

/** 師団ユニット1体の行動(戦闘・前進・修理後退) */
function actCombatUnit(ctx: Ctx, u: Unit, div: Division | null): void {
  const { g, side, foe } = ctx;
  if (u.hp <= 0 || u.acted || u.carriedBy) return;
  // 戦術フェーズで追従移動したユニットは、このターンの行動はそれで終える(二重移動の防止)
  if (u.moved) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); return; }
  const def = g.defs[u.kind];
  const personality = div?.personality ?? ctx.commander;
  const objective = div?.objective ?? null;

  // 歩兵を搭載中は輸送役に徹する(降車まで戦闘を避ける)
  if (cargoList(g, u).length > 0) {
    actLoadedCarrier(ctx, u);
    return;
  }
  // ヘリの例外連携: トラックでは歩兵を拾えない状況なら、師団任務より輸送を優先する
  if ((def.transport ?? 0) > 0 && heliRescueTarget(ctx, u)) {
    const inf = heliRescueTarget(ctx, u)!;
    moveTowardPoint(ctx, u, inf, personality);
    if (!u.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); }
    return;
  }

  const foes = liveUnits(g, foe).filter((f) => !f.carriedBy);
  const reach = reachable(g, u);
  const myTile = tileAt(g, u)!;
  const cands: Scored[] = [];
  const stats = aiStats(g);
  /** 護衛対象との距離の物差し(地上移動力の中央値+1ヘックス) */
  const escortR = stats.medGroundMove + 1;

  // 護衛師団の役割は「歩兵そのもの」ではなく「歩兵の占領目標town」を守ること:
  // 歩兵より先行して town へ進軍し、周辺の脅威を排除して、歩兵が踏み込める状態を作る。
  // 師団に属していない場合は、近くの占領部隊の目標を自分の護衛目標とする
  let escortObj: Objective | null = div?.escort ? objective : null;
  if (!escortObj) {
    let bd = 14;
    for (const [inf, obj] of ctx.occTargets) {
      const p = inf.carriedBy ?? inf;
      if (p.hp <= 0) continue;
      const d = distance(u, p);
      if (d < bd) { bd = d; escortObj = obj; }
    }
  }

  // 航空ユニット: 燃料が心許なくなったら戦闘より帰投・補給を優先する(燃料切れ防止は最優先ルール)。
  // これが無いと、燃料不足で攻撃候補が次々に不成立になり、前線で滞空し続けて戦闘に参加できなくなる
  if (g.settings.supply && def.domain === 'air' && !isResupplyHex(g, side, u, myTile)) {
    const back = nearestResupplyDist(g, side, u, u);
    if (Number.isFinite(back) && u.fuel <= back + Math.ceil(def.move / 2)) {
      if (moveTowardResupply(ctx, u)) {
        if (!u.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); }
        return;
      }
    }
  }

  // 自軍拠点の位置(敵歩兵の脅威判定用)
  const myFacilityAts: Cube[] = [
    ...g.towns.filter((t) => t.owner === side).map((t) => t.at),
    ...g.airports.filter((a) => a.owner === side).map((a) => a.at),
  ];

  // 攻撃判断は戦術フェーズ(tactics.ts)が担当する: 突破口周辺での連携交戦と、
  // 孤立した敵への単独攻撃を、実ダメージの合計比較で決める(脅威ペナルティは使わない)。
  // ここでは移動(前進・追撃・修理後退・待機)だけを決める。

  // 修理後退: HPラインを割ったら補給地点へ下がる
  // (割に合う攻撃は戦術フェーズが既に実行しているため、ここで例外は設けない)
  // ただし例外が1つ: 護衛任務中で補給地点が遠く、前線復帰が大幅に遅れる場合は、
  // 致命的な損傷でなければ修理に回さず護衛を続ける(2026-12-08 仕様)
  const hpFrac = u.hp / def.hp;
  if (hpFrac < repairThreshold(ctx, u, div) && !isResupplyHex(g, side, u, myTile)) {
    const back = nearestResupplyDist(g, side, u, u);
    const returnTooSlow = !!div?.escort && hpFrac >= 0.25 && Number.isFinite(back) && back > def.move * 2;
    if (!returnTooSlow && moveTowardResupply(ctx, u)) {
      if (!u.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); }
      return;
    }
  }

  // 間接射撃ユニット(自走砲・対空)の位置取り: 役割は前線の後ろからの支援射撃。
  // 直接射撃の敵(接近しなければ撃てない敵)の到達圏(移動+射程)には入らず、
  // 味方戦闘ユニットより前には出ず、射程の端で前線の前方をカバーする位置を取る。
  // 敵の間接射撃は距離では防げないので、到達の脅威には数えない
  const indirect = isIndirectUnit(g, u.kind);
  const myMaxRange = Math.max(0, ...def.weapons.map((w) => w.range));
  const friends = liveUnits(g, side).filter((f) => f !== u && !f.carriedBy && f.hp > 0 && isCombatKind(g, f.kind));
  const directRangeVsMe = (e: Unit): number => Math.max(0, ...g.defs[e.kind].weapons
    .filter((w) => w.range <= 2 && (w.vs?.[def.category] ?? 0) > 0).map((w) => w.range));
  const directFoes = foes.filter((e) => directRangeVsMe(e) > 0);
  // 到達判定は距離の概算ではなく敵の実到達範囲で行う: 味方前線の ZOC で足止めされる
  // 敵は、射程圏内でも背後のヘックスには届かない(それが「前線の後ろ」の意味になる)
  const foeReach = new Map<Unit, Map<string, number>>();
  if (indirect) for (const e of directFoes) foeReach.set(e, reachable(g, e));
  const exposedAt = (t: Cube): boolean => {
    const saved = { x: u.x, y: u.y, z: u.z };
    u.x = t.x; u.y = t.y; u.z = t.z;
    let exposed = false;
    for (const e of directFoes) {
      const w0 = pickWeapon(g, e, u);
      if (w0 && calcDamage(g, e, u, w0) > 0) { exposed = true; break; }
      const reach = foeReach.get(e);
      if (!reach) continue;
      for (const [k] of reach) {
        const tt = g.tiles.get(k);
        if (!tt || equals(tt, e)) continue;
        const w = pickWeaponAfterMove(g, e, u, distance(tt, u));
        if (w && calcDamage(g, e, u, w) > 0) { exposed = true; break; }
      }
      if (exposed) break;
    }
    u.x = saved.x; u.y = saved.y; u.z = saved.z;
    return exposed;
  };
  const nearestDirectFoe = (t: Cube): { e: Unit | null; d: number } => {
    let e: Unit | null = null;
    let d = Infinity;
    for (const f of directFoes) { const dd = distance(t, f); if (dd < d) { d = dd; e = f; } }
    return { e, d };
  };
  /** 前線の後ろにいるか(最寄りの直接射撃の敵に対して、味方戦闘ユニットの方が前にいる) */
  const screenedAt = (t: Cube): boolean => {
    const { e, d } = nearestDirectFoe(t);
    if (!e) return true;
    return friends.some((f) => distance(f, e) <= d);
  };
  /** 味方前線のすぐ後ろ(3ヘックス以内で、味方の方が敵に近い)か。
   * この位置なら敵の到達圏内でも味方ZOCと反撃で守られ、射程カバーが成立する */
  const screenedCloseAt = (t: Cube): boolean => {
    const { e, d } = nearestDirectFoe(t);
    if (!e) return true;
    return friends.some((f) => distance(f, t) <= 3 && distance(f, e) < d);
  };
  const indirectOk = (t: Cube): boolean => screenedAt(t) && (!exposedAt(t) || screenedCloseAt(t));
  /** 射程カバー位置への加点: 味方最前線ユニットを射程内に収められる位置を優先する。
   * 対空が味方戦車の後方3〜4ヘックスにいれば、戦車を襲う敵戦闘機・ヘリを射程に収められる。
   * 自走砲も同様に味方前線の前方をカバーできる */
  const bandBonus = (t: Cube): number => {
    let bonus = 0;
    const { d } = nearestDirectFoe(t);
    if (Number.isFinite(d)) {
      if (d >= myMaxRange - 1 && d <= myMaxRange) bonus += 3;
      else if (d <= myMaxRange) bonus += 1.5;
    }
    let nearestFriend = Infinity;
    for (const f of friends) nearestFriend = Math.min(nearestFriend, distance(t, f));
    if (nearestFriend >= 2 && nearestFriend <= myMaxRange) bonus += 4;
    else if (nearestFriend === 1) bonus += 1;
    return bonus;
  };
  if (indirect) {
    // 単独行動の禁止: 味方戦闘ユニットが近くにいなければ、目標へは進まず味方へ寄る
    const nearestFriend = friends.reduce<Unit | null>((b, f) => (!b || distance(u, f) < distance(u, b) ? f : b), null);
    if (nearestFriend && distance(u, nearestFriend) > stats.medGroundMove) {
      moveTowardPoint(ctx, u, nearestFriend, personality, true);
      if (!u.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); }
      return;
    }
    // 既に良い位置(到達圏外・前線の後ろ・射程内)にいるなら動かない
    if (directFoes.length > 0 && indirectOk(myTile) && nearestDirectFoe(myTile).d <= myMaxRange) {
      ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) });
      confirmUnit(g, u);
      return;
    }
  }

  // 前進候補(師団目標へ。実移動コストの減少で評価する)
  // 占領目標の間近まで来ていて周囲に敵もいない場合、戦闘ユニットはその場で滞留せず、
  // 次の占領目標へ先行する(占領は歩兵の仕事。戦闘ユニットが小さな town の周りに張り付くのを防ぐ)
  let advanceObjective = objective;
  // 護衛: 自分の防衛目標に差し迫った脅威が無いなら、占領部隊の目標へ同行する
  if (escortObj && advanceObjective?.kind === 'defend' && advanceObjective.enemyCost > stats.medGroundMove * 3) {
    advanceObjective = escortObj;
  }
  if (!div?.escort && objective && objective.kind === 'capture' && distance(u, objective.at) <= 2
    && !foes.some((f) => distance(u, f) <= 4)) {
    let next: Objective | null = null;
    let nextDist = Infinity;
    for (const o of ctx.objectives) {
      if (o.kind !== 'capture' || equals(o.at, objective.at)) continue;
      const d = distance(u, o.at);
      if (d < nextDist) { nextDist = d; next = o; }
    }
    if (next) advanceObjective = next;
  }
  if (advanceObjective) {
    const objective = advanceObjective;
    const costs = costMapTo(ctx, u, objective.at);
    const curCost = costs.get(key(u)) ?? Infinity;
    let best: Tile | null = null;
    let bestScore = -Infinity;
    for (const [k, cost] of reach) {
      const t = g.tiles.get(k);
      if (!t || equals(t, u)) continue;
      if (!fuelSafeAfter(ctx, u, t, cost)) continue;
      if (blocksCapture(g, side, t)) continue; // 占領用ヘックスは歩兵のために空ける
      // 致命傷回避: 次ターン確実に全滅するマスへは前進しない。防衛目標のヘックス自体も
      // 例外にしない(多少の損害は許容するが、全滅するマスに居座って拠点を明け渡すのは防ぐ)。
      // 攻撃位置として割に合うかどうかは、戦術フェーズが実ダメージの合計で判断する。
      // ただし戦力・経済力で優位な場合はラインを緩める: 先攻が圧倒的に有利な
      // このゲームでは、優位な側が距離を保って後退し続けると一方的に仕掛けられる
      const lethalLine = u.hp * (ctx.strategy?.ahead ? 1.5 : 1);
      if (threatAt(g, side, t, u.kind) >= lethalLine) continue;
      // 間接射撃ユニットは、到達圏内や前線より前のマスには前進しない
      if (indirect && !indirectOk(t)) continue;
      const c = costs.get(k);
      if (c === undefined) continue;
      let score = (curCost - c) * 2;
      if (indirect) score += bandBonus(t);
      // 護衛師団は歩兵を待たず、目標 town の周辺に先行して陣取る(town 自体は歩兵のために空ける)
      if (escortObj) score += Math.max(0, escortR - distance(t, escortObj.at)) * 0.8;
      if (def.domain === 'ground') score += TERRAINS[t.terrain].defense * personality.defense;
      if (g.settings.supply && def.domain !== 'air' && u.fuel - cost <= 0 && !isResupplyHex(g, side, u, t)) score -= 5;
      // 防衛目標では、目標ヘックスそのものに居座ることを優先する(拠点を明け渡さない)
      if (objective.kind === 'defend' && equals(t, objective.at)) score += 3;
      if (score > bestScore) { bestScore = score; best = t; }
    }
    if (best) cands.push({ score: bestScore, dest: best, cost: reach.get(key(best)) ?? 0, target: null });
  }
  // 追撃候補: 近くの敵(突出した敵など)へ接近する動きも評価する。
  // これが無いと、ユニットは師団目標へしか動けず、目の前の敵を素通りしたり後退して見える
  {
    // 追撃相手は、拠点に迫る敵歩兵(占領役)を最優先し、次に最も近い敵を選ぶ
    let foeNear: Unit | null = null;
    let foeDist = Infinity;
    for (const f of foes) {
      if (!g.defs[f.kind].canCapture) continue;
      if (!myFacilityAts.some((at) => distance(f, at) <= 6)) continue;
      const d = distance(u, f);
      if (d < foeDist) { foeDist = d; foeNear = f; }
    }
    if (!foeNear) {
      for (const f of foes) {
        const d = distance(u, f);
        if (d < foeDist) { foeDist = d; foeNear = f; }
      }
    }
    if (foeNear && foeDist <= 10) {
      const costs = costMapTo(ctx, u, foeNear);
      const curCost = costs.get(key(u)) ?? Infinity;
      let best: Tile | null = null;
      let bestScore = -Infinity;
      for (const [k, cost] of reach) {
        const t = g.tiles.get(k);
        if (!t || equals(t, u)) continue;
        if (!fuelSafeAfter(ctx, u, t, cost)) continue;
        if (blocksCapture(g, side, t)) continue;
        if (threatAt(g, side, t, u.kind) >= u.hp * (ctx.strategy?.ahead ? 1.5 : 1)) continue; // 致命傷回避(前進と同じ物差し)
        // 間接射撃ユニットの追撃も、到達圏内や前線より前には出ない(射程の端まで)
        if (indirect && !indirectOk(t)) continue;
        const c = costs.get(k);
        if (c === undefined) continue;
        let score = (curCost - c) * 2 + 1.5;
        // 優位な側は目の前の敵から距離を取らず、交戦距離まで詰める(先攻優位)
        if (ctx.strategy?.ahead && foeDist <= 10) score += 4;
        if (indirect) score += bandBonus(t);
        if (score > bestScore) { bestScore = score; best = t; }
      }
      if (best) cands.push({ score: bestScore, dest: best, cost: reach.get(key(best)) ?? 0, target: null });
    }
  }
  // 間接射撃のカバー移動: 味方最前線ユニットが射程外なら、師団目標より
  // カバー位置(最前線の後方2〜射程ヘックス)への移動を優先する。
  // これが無いと対空・自走砲は目標方向に引っ張られて前線をカバーしないまま後退する
  if (indirect && friends.length > 0 && foes.some((f) => g.defs[f.kind].weapons.length > 0)) {
    const armedFoes = foes.filter((f) => g.defs[f.kind].weapons.length > 0);
    const frontFriend = friends.reduce((b, f) => {
      const df = Math.min(...armedFoes.map((e) => distance(f, e)));
      const db = Math.min(...armedFoes.map((e) => distance(b, e)));
      return df < db ? f : b;
    });
    if (distance(u, frontFriend) > myMaxRange) {
      let best: Tile | null = null;
      let bestScore = -Infinity;
      for (const [k, cost] of reach) {
        const t = g.tiles.get(k);
        if (!t || equals(t, u)) continue;
        if (!fuelSafeAfter(ctx, u, t, cost)) continue;
        if (blocksCapture(g, side, t)) continue;
        if (!indirectOk(t)) continue;
        const d = distance(t, frontFriend);
        if (d >= distance(u, frontFriend)) continue;
        const score = 8 - d + bandBonus(t);
        if (score > bestScore) { bestScore = score; best = t; }
      }
      if (best) cands.push({ score: bestScore, dest: best, cost: reach.get(key(best)) ?? 0, target: null });
    }
  }
  // 窮余の脱出: 現在地が致命的(次ターンに確実に全滅する)なのに、安全な前進・追撃の
  // 候補が1つも無い場合は、待機せず、到達可能な中で最も脅威が低いヘックスへ逃げる。
  // 燃料安全は絶対条件として維持する(燃料切れの特攻はさせない)
  if (cands.length === 0 && threatAt(g, side, myTile, u.kind) >= u.hp) {
    let bestT: Tile | null = null;
    let bestThreat = Infinity;
    let bestBack = Infinity;
    for (const [k, cost] of reach) {
      const t = g.tiles.get(k);
      if (!t || equals(t, u)) continue;
      if (!fuelSafeAfter(ctx, u, t, cost)) continue;
      if (blocksCapture(g, side, t)) continue; // 占領用ヘックスは歩兵のために空ける
      const th = threatAt(g, side, t, u.kind);
      const back = nearestResupplyDist(g, side, u, t);
      if (th < bestThreat || (th === bestThreat && back < bestBack)) {
        bestThreat = th; bestBack = back; bestT = t;
      }
    }
    if (bestT) cands.push({ score: 10, dest: bestT, cost: reach.get(key(bestT)) ?? 0, target: null });
  }
  // その場で待機(占領はしないが、地形防御と脅威で評価)
  {
    let score = 0;
    if (def.domain === 'ground') score += TERRAINS[myTile.terrain].defense * personality.defense;
    cands.push({ score, dest: null, cost: 0, target: null });
  }

  const chosen = pickBest(ctx, cands, personality);
  if (!chosen) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); return; }
  if (chosen.dest && !equals(chosen.dest, u)) {
    ctx.actions.push({ type: 'move', unit: idxOf(g, u), hex: key(chosen.dest) });
    moveUnit(g, u, chosen.dest, chosen.cost);
  }
  if (g.over) return;
  if (chosen.target && chosen.target.hp > 0 && canAttackTarget(g, u, chosen.target)) {
    ctx.actions.push({ type: 'attack', unit: idxOf(g, u), target: idxOf(g, chosen.target) });
    const before = chosen.target.hp;
    attack(g, u, chosen.target);
    if (before > 0 && chosen.target.hp <= 0) ctx.summary.push(`敵の${g.defs[chosen.target.kind].name}を撃破`);
    if (u.hp <= 0) ctx.summary.push(`味方の${def.name}が撃破された`);
  } else if (!u.acted) {
    ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) });
    confirmUnit(g, u);
  }
}

/** 指定地点へ、実移動コストが減る方向へ移動する。コストが減らなければ動かない。
 * threatWeight は脅威の減点の重み(通常 0.2。単独で動く補給移動などは大きくする) */
function moveTowardPoint(ctx: Ctx, u: Unit, point: Cube, personality: Personality, guarded = false, threatWeight = 0.2): boolean {
  const { g, side } = ctx;
  const costs = costMapTo(ctx, u, point);
  const cur = costs.get(key(u)) ?? Infinity;
  if (!Number.isFinite(cur) || cur === 0) return false;
  const reach = reachable(g, u);
  let best: Tile | null = null;
  let bestScore = -Infinity;
  for (const [k, cost] of reach) {
    const t = g.tiles.get(k);
    if (!t || equals(t, u)) continue;
    // 脅威ガード: そのマスで受ける見込みダメージが自軍のHP以上(=ほぼ確実に全滅)なら入らない。
    // 歩兵が占領だけを見て敵自走砲の射程や敵戦車の隣に飛び込む玉砕を防ぐ
    if (guarded && threatAt(g, side, t, u.kind) >= u.hp) continue;
    if (!fuelSafeAfter(ctx, u, t, cost)) continue;
    if (!g.defs[u.kind].canCapture && blocksCapture(g, side, t)) continue; // 占領用ヘックスは歩兵のために空ける
    const c = costs.get(k);
    if (c === undefined || c >= cur) continue;
    let score = (cur - c) * 2 - threatAt(g, side, t, u.kind) * threatWeight / personality.risk;
    if (g.defs[u.kind].domain === 'ground') score += TERRAINS[t.terrain].defense * 0.3;
    if (score > bestScore) { bestScore = score; best = t; }
  }
  if (best) {
    ctx.actions.push({ type: 'move', unit: idxOf(g, u), hex: key(best) });
    moveUnit(g, u, best, reach.get(key(best)) ?? 0);
    return true;
  }
  return false;
}

/** 目標へ近づけない場合の代替: 他の占領目標のうち、実際に近づけるものへ向かう。
 * 目標が地形で到達不能(河川の向こう等)だと、ユニットが何ターンもその場に固まるため */
function moveTowardAnyObjective(ctx: Ctx, u: Unit, personality: Personality, guarded = false): boolean {
  const objs = ctx.objectives
    .filter((o) => o.kind === 'capture')
    .sort((a, b) => (distance(u, a.at) - Math.min(10, a.value / 20)) - (distance(u, b.at) - Math.min(10, b.value / 20)));
  for (const o of objs) {
    if (moveTowardPoint(ctx, u, o.at, personality, guarded)) return true;
  }
  return false;
}

/** 搭載中の輸送ユニット(トラック・ヘリ共通): 占領目標の town へ運び、隣接したら降車させる */
function actLoadedCarrier(ctx: Ctx, u: Unit): void {
  const { g } = ctx;
  const cargo = cargoList(g, u)[0];
  if (!cargo) return;
  // 目標がどこであれ、隣に空いている占領目標があれば先に降ろす。
  // 「より価値の大きい都市」だけを見て隣の town を通り過ぎると、占領が何ターンも遅れる
  const cargoLethalAt = (at: Cube): boolean => threatAt(g, ctx.side, at, cargo.kind) >= cargo.hp;
  /** 降車できる状況なら降車して true。移動の前と後の両方で試す */
  const tryDisembark = (): boolean => {
    for (const o of ctx.objectives) {
      if (o.kind !== 'capture') continue;
      const t = tileAt(g, o.at);
      if (t && distance(u, t) === 1 && !unitAt(g, t)) {
        // 降ろした先で歩兵が確実に全滅するなら、今いる場所の方がマシな限り降ろさない
        if (cargoLethalAt(t) && !cargoLethalAt(u)) continue;
        ctx.actions.push({ type: 'disembark', carrier: idxOf(g, u), hex: key(t) });
        disembarkUnit(g, u, t);
        return true;
      }
    }
    const obj = ctx.occTargets.get(cargo) ?? nearestCaptureObjective(ctx, cargo);
    if (!obj) return false;
    const townTile = tileAt(g, obj.at);
    // 目標 town が隣で空いていれば降車(占領はターン終了時に確定する)
    if (townTile && distance(u, townTile) === 1 && !unitAt(g, townTile)) {
      if (!(cargoLethalAt(townTile) && !cargoLethalAt(u))) {
        ctx.actions.push({ type: 'disembark', carrier: idxOf(g, u), hex: key(townTile) });
        disembarkUnit(g, u, townTile);
        return true;
      }
    }
    if (townTile && equals(u, townTile)) {
      // 目標の真上にいる場合は隣の空きマスへ降ろす
      for (const n of neighbors(u)) {
        const t = tileAt(g, n);
        if (t && !unitAt(g, t) && t.terrain !== 'fill') {
          ctx.actions.push({ type: 'disembark', carrier: idxOf(g, u), hex: key(t) });
          disembarkUnit(g, u, t);
          return true;
        }
      }
    }
    return false;
  };
  if (tryDisembark()) return;
  const obj = ctx.occTargets.get(cargo) ?? nearestCaptureObjective(ctx, cargo);
  if (!obj) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); return; }
  if (!moveTowardPoint(ctx, u, obj.at, ctx.commander, true) && !moveTowardAnyObjective(ctx, u, ctx.commander, true)) {
    // どの目標へも近づけない(地形で孤立している等)なら、歩兵を降ろして徒歩に切り替える
    for (const n of neighbors(u)) {
      const t = tileAt(g, n);
      if (t && !unitAt(g, t) && t.terrain !== 'fill' && t.terrain !== 'water') {
        ctx.actions.push({ type: 'disembark', carrier: idxOf(g, u), hex: key(t) });
        disembarkUnit(g, u, t);
        return;
      }
    }
  }
  // 移動した後にもう一度降車を試みる(プレイヤーが使う「走って隣接→そのターンのうちに
  // 降ろす」手を再現する。これが無いと降車が常に翌ターンになり、占領が1ターン遅れる)
  if (tryDisembark()) return;
  if (!u.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); }
}

function nearestCaptureObjective(ctx: Ctx, from: Cube): Objective | null {
  let best: Objective | null = null;
  let bestDist = Infinity;
  for (const o of ctx.objectives) {
    if (o.kind !== 'capture') continue;
    // 距離だけでなく経済価値も見る(小さな town ばかり拾って大都市を放置しないため)
    const d = distance(from, o.at) - Math.min(10, o.value / 20) - (o.capital ? 6 : 0);
    if (d < bestDist) { bestDist = d; best = o; }
  }
  return best;
}

/** 歩兵が今の移動力で輸送ユニットに搭乗できるか(輸送側のヘックスは reachable から除外されるため隣接経由で判定) */
function boardCost(ctx: Ctx, inf: Unit, carrier: Unit): number | null {
  return boardCostOf(ctx.g, inf, carrier);
}

/** 徒歩で目標へ着くまでのターン数(地形込みの移動コストから) */
function walkTurnsTo(ctx: Ctx, inf: Unit, at: Cube): number {
  const def = ctx.g.defs[inf.kind];
  const cost = travelCost(ctx.g, inf, at);
  return Number.isFinite(cost) ? Math.ceil(cost / Math.max(1, def.move)) : Infinity;
}

/**
 * 輸送を使った場合の到着ターン数の見積もり(使える輸送ユニットの中で最良)。
 * 合流(互いに近づく)→搭乗→輸送側が目標の隣まで走る、をターン単位で概算する
 */
function rideTurnsTo(ctx: Ctx, inf: Unit, at: Cube): number {
  const { g, side } = ctx;
  const infDef = g.defs[inf.kind];
  let best = Infinity;
  for (const c of liveUnits(g, side)) {
    const cd = g.defs[c.kind];
    if ((cd.transport ?? 0) <= 0 || c.hp <= 0) continue;
    if (cargoList(g, c).length >= (cd.transport ?? 0)) continue;
    if (ctx.scopeUnits && !ctx.scopeUnits.has(c)) continue;
    const meet = inf.carriedBy === c ? 0 : Math.ceil(distance(inf, c) / Math.max(1, infDef.move + cd.move));
    // 最後の1ヘックスは、隣接まで走った輸送側が目標の上へ降ろす分(走行距離に数えない)
    const rideDist = Math.max(0, distance(inf, at) - meet * infDef.move - 1);
    const eta = meet + Math.ceil(rideDist / Math.max(1, cd.move));
    if (eta < best) best = eta;
  }
  return best;
}

/**
 * 輸送連携が必要な歩兵(輸送を使えば徒歩より早く目標へ着ける歩兵)。
 * 以前は「目標が移動力×3より遠い場合だけ」だったが、town 間隔が中距離のマップでは
 * 大半の移動が徒歩になり占領レースで遅れるため、到着ターンの比較で判定する
 */
function needyInfantry(ctx: Ctx, inf: Unit): Objective | null {
  const obj = ctx.occTargets.get(inf) ?? nearestCaptureObjective(ctx, inf);
  if (!obj) return null;
  const walk = walkTurnsTo(ctx, inf, obj.at);
  // town チェーンが連続する距離(徒歩2ターン=6ヘックス以内)は輸送不要。
  // 乗降の手間でかえって占領が遅れるため、徒歩で連続占領する
  if (walk <= 2) return null;
  // 今ターン搭乗できる輸送手段がある場合、搭乗と走行は同じターンにできるので、
  // その輸送手段が town へ運び入れるターン数と徒歩を比べる。
  // (rideTurnsTo は合流を別ターンと数えるため、歩兵の移動範囲内にトラックが
  // ある近距離のケースで連携を取りこぼしていた)
  for (const c of liveUnits(ctx.g, ctx.side)) {
    const cd = ctx.g.defs[c.kind];
    if ((cd.transport ?? 0) <= 0 || c.hp <= 0) continue;
    if (cargoList(ctx.g, c).length >= (cd.transport ?? 0)) continue;
    if (ctx.scopeUnits && !ctx.scopeUnits.has(c)) continue;
    if (boardCost(ctx, inf, c) === null) continue;
    const cost = travelCost(ctx.g, c, obj.at);
    if (!Number.isFinite(cost)) continue;
    const dash = Math.max(1, Math.ceil(cost / Math.max(1, cd.move)));
    if (dash <= walk - 2) return obj;
  }
  return rideTurnsTo(ctx, inf, obj.at) <= walk - 2 ? obj : null;
}

/** ヘリの例外連携の対象: トラックが近くにおらず、このヘリが拾いに行ける歩兵 */
function heliRescueTarget(ctx: Ctx, heli: Unit): Unit | null {
  const { g, side } = ctx;
  const trucks = liveUnits(g, side).filter((u) => (g.defs[u.kind].transport ?? 0) > 0 && g.defs[u.kind].weapons.length === 0);
  for (const inf of liveUnits(g, side)) {
    if (!g.defs[inf.kind].canCapture || inf.carriedBy || inf.acted) continue;
    if (ctx.scopeUnits && !ctx.scopeUnits.has(inf)) continue;
    if (!needyInfantry(ctx, inf)) continue;
    if (trucks.some((t) => t.hp > 0 && distance(t, inf) <= 12)) continue; // トラックが対応できる
    // 最も近い航空輸送がこのヘリのときだけ動く
    const airCarriers = liveUnits(g, side).filter((u) => (g.defs[u.kind].transport ?? 0) > 0 && g.defs[u.kind].domain === 'air' && u.hp > 0);
    const nearest = airCarriers.sort((a, b) => distance(a, inf) - distance(b, inf))[0];
    if (nearest === heli) return inf;
  }
  return null;
}

/** 占領専門部隊(歩兵・トラック)の行動 */
/**
 * 占領部隊への目標割り当て。「各自が最寄り」を選ぶと全歩兵が同じ方向の town の列に固まり、
 * 別方向の拠点が何十ターンも手つかずになるため、スコア(距離−価値ボーナス)が小さいペアから
 * 貪欲に、目標が重ならないよう配る。師団編成(護衛師団)でも使うため独立させた
 */
function assignOccTargets(g: Game, side: Side, objectives: Objective[], scopeUnits?: Set<Unit> | null, commander: Personality = PERSONALITIES.balanced): Map<Unit, Objective> {
  const out = new Map<Unit, Objective>();
  const inScope = (u: Unit): boolean => !scopeUnits || scopeUnits.has(u);
  const objs = objectives.filter((o) => o.kind === 'capture');
  const infantries = liveUnits(g, side).filter((u) => g.defs[u.kind].canCapture && !u.carriedBy && inScope(u));
  // 搭載中の歩兵にも目標を持たせる(輸送側が降車先を判断するため。位置は輸送側と同期している)
  const carried = liveUnits(g, side).filter((u) => g.defs[u.kind].canCapture && u.carriedBy && inScope(u));
  const pairs: Array<{ inf: Unit; o: Objective; s: number }> = [];
  for (const inf of [...infantries, ...carried]) {
    for (const o of objs) {
      pairs.push({ inf, o, s: distance(inf, o.at) - Math.min(10, o.value / 20) - (o.capital ? 6 : 0) });
    }
  }
  pairs.sort((a, b) => a.s - b.s);
  const taken = new Set<Objective>();
  // 優勢時は、敵首都に最も近い歩兵を(優位が大きい場合は2人まで)首都へ直行させる。
  // 通常のスコア判定は距離が支配的で、遠い敵首都は常に後回しになり、経済的に
  // 勝ち切った側が首都へ動かないまま打ち切りを迎えてしまうため
  const push = pushFactor(g, side, commander);
  const capObj = objs.find((o) => o.capital);
  if (push >= 1.5 && capObj) {
    const want = push >= 2.2 ? 2 : 1;
    const byNear = [...infantries, ...carried].sort((a, b) => distance(a, capObj.at) - distance(b, capObj.at));
    for (const inf of byNear.slice(0, want)) {
      out.set(inf, capObj);
      taken.add(capObj);
    }
  }
  for (const p of pairs) {
    if (out.has(p.inf)) continue;
    if (taken.has(p.o) && !p.o.capital) continue; // 敵首都だけは複数で向かってよい
    out.set(p.inf, p.o);
    taken.add(p.o);
  }
  return out;
}

function actOccupation(ctx: Ctx): void {
  const { g, side } = ctx;
  const inScope = (u: Unit): boolean => !ctx.scopeUnits || ctx.scopeUnits.has(u);
  const infantries = liveUnits(g, side).filter((u) => g.defs[u.kind].canCapture && !u.carriedBy && !u.acted && inScope(u));
  // 搭乗で「行動済み」になったトラックも、まだ移動していなければこのターンに走れる
  // (行動済みは移動を禁じるフラグではなく、プレイヤーも搭乗→走行→降車を1ターンで行う)。
  // 行動済みで除外すると、歩兵が乗ったターンのトラックが一切動かず占領が遅れる
  const trucks = liveUnits(g, side).filter((u) => (g.defs[u.kind].transport ?? 0) > 0 && g.defs[u.kind].weapons.length === 0 && inScope(u));

  // 目標割り当ては師団編成時に済んでいる(護衛師団と共通)。無い場合だけここで割り当てる
  if (ctx.occTargets.size === 0) {
    for (const [k, v] of assignOccTargets(g, side, ctx.objectives, ctx.scopeUnits, ctx.commander)) ctx.occTargets.set(k, v);
  }

  for (const inf of infantries) {
    if (inf.acted || inf.hp <= 0) continue;
    let obj = ctx.occTargets.get(inf) ?? nearestCaptureObjective(ctx, inf);
    if (!obj) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, inf) }); confirmUnit(g, inf); continue; }
    const reach = reachable(g, inf);
    let objTile = tileAt(g, obj.at);
    // 担当目標が届かなくても、移動範囲内に別の占領目標があればそちらを取る(機会損失の防止)
    if (!(objTile && reach.has(key(objTile)))) {
      for (const o of ctx.objectives) {
        if (o.kind !== 'capture') continue;
        const t = tileAt(g, o.at);
        if (t && reach.has(key(t))) { obj = o; objTile = t; break; }
      }
    }
    // 目標 town に入れるなら占領する。ただし、そのマスで確実に全滅する見込みで、
    // 今いるマスの方が安全なら、今ターンは踏み込まない(護衛が脅威を排除するのを待つ)。
    // 脅威はこのターンの味方の攻撃が終わった後の盤面で測るので、
    // 「ターン内に排除できる脅威」はここには残っていない
    const lethalHere = (at: Cube): boolean => threatAt(g, side, at, inf.kind) >= inf.hp;
    if (objTile && reach.has(key(objTile)) && !(lethalHere(objTile) && !lethalHere(inf))) {
      ctx.actions.push({ type: 'move', unit: idxOf(g, inf), hex: key(objTile) });
      moveUnit(g, inf, objTile, reach.get(key(objTile)) ?? 0);
      ctx.actions.push({ type: 'confirm', unit: idxOf(g, inf) });
      confirmUnit(g, inf);
      ctx.summary.push(`${obj.name}を占領`);
      continue;
    }
    if (!needyInfantry(ctx, inf)) {
      // 徒歩3ターン以内: そのまま前進(確実に死ぬマスは避ける)
      if (!moveTowardPoint(ctx, inf, obj.at, ctx.commander, true)) moveTowardAnyObjective(ctx, inf, ctx.commander, true);
      if (!inf.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, inf) }); confirmUnit(g, inf); }
      continue;
    }
    // 輸送連携を強制する: 最寄りのトラック(いなければヘリ)に搭乗を試みる
    const carriers = liveUnits(g, side).filter((u) => (g.defs[u.kind].transport ?? 0) > 0 && u.hp > 0 && inScope(u) && cargoList(g, u).length < (g.defs[u.kind].transport ?? 0));
    const sorted = carriers.sort((a, b) => distance(inf, a) - distance(inf, b));
    let boarded = false;
    for (const c of sorted) {
      const cost = boardCost(ctx, inf, c);
      if (cost !== null) {
        ctx.actions.push({ type: 'board', unit: idxOf(g, inf), carrier: idxOf(g, c) });
        boardUnit(g, inf, c, cost);
        boarded = true;
        break;
      }
    }
    if (boarded) continue;
    // 今ターン搭乗できない場合は、輸送側を追いかけず占領目標へ徒歩で進む。
    // 輸送側(トラック/ヘリ)の方が高速なので、迎えは輸送側から来させる。
    // 輸送側を追うと、搭載条件を満たさない(損傷したヘリ等)場合に歩兵が永遠に足止めされる
    if (!moveTowardPoint(ctx, inf, obj.at, ctx.commander, true)) moveTowardAnyObjective(ctx, inf, ctx.commander, true);
    if (!inf.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, inf) }); confirmUnit(g, inf); }
  }

  for (const truck of trucks) {
    if (truck.hp <= 0 || truck.moved) continue;
    if (cargoList(g, truck).length > 0) { actLoadedCarrier(ctx, truck); continue; }
    if (truck.acted) continue; // 空で行動済みのものはやることが無い(搭乗で行動済みになった場合は積荷がある)
    // 損傷した空トラックは修理を最優先する。搭載判定(搭載合計HP≦輸送側残HP×定員)に
    // より、HPが減ったトラックには満タンの歩兵が乗れないため、修理しないと
    // 歩兵の周りをうろつくだけで誰も搭乗できない状態が続く
    if (truck.hp < g.defs[truck.kind].hp) {
      const myTile = tileAt(g, truck);
      if (!(myTile && isResupplyHex(g, side, truck, myTile))) {
        moveTowardResupply(ctx, truck);
      }
      // 補給地点にいる場合はその場で待つ(ターン開始時の補給で修理される)
      if (!truck.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, truck) }); confirmUnit(g, truck); }
      continue;
    }
    // 空のトラックは、輸送が必要で実際に搭乗できる歩兵を拾いに行く
    const capacity = g.defs[truck.kind].transport ?? 0;
    const target = liveUnits(g, side).filter((u) => g.defs[u.kind].canCapture && !u.carriedBy && u.hp > 0 && inScope(u)
      && u.hp <= truck.hp * capacity && needyInfantry(ctx, u))
      .sort((a, b) => distance(truck, a) - distance(truck, b))[0];
    if (target) moveTowardPoint(ctx, truck, target, ctx.commander, true);
    else {
      // 拾う相手がいなければ、歩兵が向かっている占領目標の方向へ先行する
      const obj = [...ctx.occTargets.values()].sort((a, b) => distance(truck, a.at) - distance(truck, b.at))[0]
        ?? nearestCaptureObjective(ctx, truck);
      if (obj) moveTowardPoint(ctx, truck, obj.at, ctx.commander, true);
    }
    if (!truck.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, truck) }); confirmUnit(g, truck); }
  }
}

/** 補給車: 師団目標の後方に付き、脅威を避ける */
function actSupplyUnit(ctx: Ctx, u: Unit, div: Division | null): void {
  const { g, side } = ctx;
  if (u.acted || u.hp <= 0) return;
  const obj = div?.objective;
  if (obj) {
    const reach = reachable(g, u);
    let best: Tile | null = null;
    let bestScore = -Infinity;
    for (const [k, cost] of reach) {
      const t = g.tiles.get(k);
      if (!t || equals(t, u)) continue;
      if (!fuelSafeAfter(ctx, u, t, cost)) continue;
      if (blocksCapture(g, side, t)) continue;
      const score = -Math.abs(distance(t, obj.at) - 3) * 2 - threatAt(g, side, t, u.kind) * 0.5;
      if (score > bestScore) { bestScore = score; best = t; }
    }
    if (best && bestScore > -Math.abs(distance(u, obj.at) - 3) * 2) {
      ctx.actions.push({ type: 'move', unit: idxOf(g, u), hex: key(best) });
      moveUnit(g, u, best, reach.get(key(best)) ?? 0);
    }
  }
  if (!u.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); }
}

/**
 * 弾切れ戦闘ユニットの単独行動: 攻撃はせず、補給を最優先する。
 * 補給地点(town・空港)の上か補給車の隣にいればその場で補給を受け、
 * そうでなければ最も近い補給地点へ向かう(届かなければ最寄りの補給車へ)
 */
function actOutOfAmmo(ctx: Ctx, u: Unit): void {
  const { g, side } = ctx;
  if (u.acted || u.hp <= 0) return;
  const myTile = tileAt(g, u);
  const onResupply = !!myTile && isResupplyHex(g, side, u, myTile);
  if (!onResupply && myTile) {
    const nearSupplyVeh = neighbors(u).some((n) => {
      const t = tileAt(g, n);
      const o = t ? unitAt(g, t) : null;
      return !!o && o.side === side && o.hp > 0 && g.defs[o.kind].isSupply;
    });
    if (nearSupplyVeh) {
      // その場で移動扱いにすると、移動後処理で隣接補給車から補給を受けられる
      ctx.actions.push({ type: 'move', unit: idxOf(g, u), hex: key(myTile) });
      moveUnit(g, u, myTile, 0);
    } else if (!moveTowardResupply(ctx, u)) {
      let sup: Unit | null = null;
      let bd = Infinity;
      for (const o of liveUnits(g, side)) {
        if (o === u || !g.defs[o.kind].isSupply) continue;
        const d = distance(u, o);
        if (d < bd) { bd = d; sup = o; }
      }
      if (sup) moveTowardPoint(ctx, u, sup, ctx.commander, true);
    }
  }
  if (!u.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); }
}

// ---------- 補給車の維持(予測型) ----------

/** 未占領 town の占領確実性のマージン(ターン)。
 * aggression が高い司令官は占領可能性を高く見積もってマージンを小さく(最短1ターン)、
 * defense が高い司令官は低く見積もってマージンを大きく取る */
function captureMarginTurns(commander: Personality): number {
  return Math.min(4, Math.max(1, Math.round(2 - (commander.aggression - 1) + (commander.defense - 1))));
}

interface FutureResupply { at: Cube; etaTurns: number }

/** 将来の補給候補: 占領部隊が向かっている未占領 town のうち、占領が確実なもの。
 * 敵の到達より margin ターン以上早く着け、歩兵が踏み込める(脅威が歩兵HP未満)場合だけ数える */
function futureResupplyPoints(ctx: Ctx): FutureResupply[] {
  const { g, side } = ctx;
  const margin = captureMarginTurns(ctx.commander);
  const reach = enemyReachMap(g, side, 'ground');
  const stats = aiStats(g);
  const out: FutureResupply[] = [];
  const seen = new Set<string>();
  for (const [inf, obj] of ctx.occTargets) {
    if (obj.kind !== 'capture' || !obj.town || obj.town.owner === side) continue;
    if (seen.has(key(obj.at))) continue;
    seen.add(key(obj.at));
    const leader = inf.carriedBy ?? inf;
    if (leader.hp <= 0 || inf.hp <= 0) continue;
    const eta = Math.max(1, Math.ceil(travelCost(g, leader, obj.at) / Math.max(1, g.defs[leader.kind].move)));
    const foeTurns = Math.ceil((reach.get(key(obj.at)) ?? Infinity) / stats.medGroundMove);
    if (eta + margin > foeTurns) continue; // 敵が先に着き得る town は補給候補にしない
    if (threatAt(g, side, obj.at, inf.kind) >= inf.hp) continue; // 歩兵が踏み込めない town も候補にしない
    out.push({ at: obj.at, etaTurns: eta });
  }
  return out;
}

/** ユニットが目標へ進んだ場合、到着時点で燃料切れ(余裕1ターン分未満)になるか。
 * 道中の補給候補(所有済み town・空港と、占領が確実な将来の town)で回復しながら進む前提で予測する */
function unitArrivalDry(ctx: Ctx, u: Unit, target: Cube, ownedTowns: Cube[], ownedAirports: Cube[], future: FutureResupply[]): boolean {
  const { g, side } = ctx;
  const def = g.defs[u.kind];
  const move = Math.max(1, def.move);
  interface Pt { at: Cube; avail: number }
  const pts: Pt[] = [];
  for (const at of ownedTowns) pts.push({ at, avail: 0 });
  if (def.domain === 'air') for (const at of ownedAirports) pts.push({ at, avail: 0 });
  for (const f of future) pts.push({ at: f.at, avail: f.etaTurns });
  const costTo = (from: Cube, to: Cube): number => costMapTo(ctx, u, to).get(key(from)) ?? Infinity;
  let pos: Cube = u;
  let fuel = u.fuel;
  const myTile = tileAt(g, u);
  if (myTile && isResupplyHex(g, side, u, myTile)) fuel = def.fuel; // 今いる補給地点で回復してから出発する前提
  let turn = 0;
  for (;;) {
    const cT = costTo(pos, target);
    const arrTurn = turn + Math.ceil(cT / move);
    const tgtPt = pts.find((p) => equals(p.at, target));
    // 目標へ直行できる: 1ターン分の余裕を残して着ける、または目標自体が到着までに補給可能になる
    if (Number.isFinite(cT) && fuel - cT >= 0 && (fuel - cT >= move || (tgtPt !== undefined && tgtPt.avail <= arrTurn))) return false;
    // 途中の補給候補へ寄る(到着した時点で使えて、残燃料で届く候補のうち最も近いもの)
    let bestPt: Pt | null = null;
    let bestCost = Infinity;
    for (const p of pts) {
      if (equals(p.at, pos)) continue;
      const c = costTo(pos, p.at);
      if (!Number.isFinite(c) || c > fuel) continue;
      if (p.avail > turn + Math.ceil(c / move)) continue;
      if (c < bestCost) { bestCost = c; bestPt = p; }
    }
    if (!bestPt) return true; // 寄れる補給候補が無いのに、余裕を持って目標へ届かない=燃料切れになる
    fuel = def.fuel;
    pos = bestPt.at;
    turn += Math.ceil(bestCost / move);
    pts.splice(pts.indexOf(bestPt), 1);
    if (equals(pos, target)) return false;
  }
}

/** 師団に補給車が必要か: 補給車がおらず、目標到着時点で燃料切れになる戦闘ユニットがいる場合に true。
 * 戦闘機(airportOnly フラグ)は補給車から補給できないため、計算対象から除外する */
function divisionSupplyRisk(ctx: Ctx, div: Division, ownedTowns: Cube[], ownedAirports: Cube[], future: FutureResupply[]): boolean {
  const { g } = ctx;
  if (!g.settings.supply || div.objective.kind !== 'capture') return false;
  if (div.units.some((u) => u.hp > 0 && g.defs[u.kind].isSupply)) return false; // 既に補給車がついている
  for (const u of div.units) {
    if (u.hp <= 0 || u.carriedBy) continue;
    if (g.defs[u.kind].airportOnly) continue;
    if (!isCombatKind(g, u.kind)) continue;
    if (unitArrivalDry(ctx, u, div.objective.at, ownedTowns, ownedAirports, future)) return true;
  }
  return false;
}

/**
 * 空港タイプの戦闘種別(戦闘機など)の代替種を返す。代替が必要ない場合は null。
 * 代替が必要なのは次のどちらか:
 * - 資金がその種の価格に足りない
 * - 維持上限に達している。上限 = floor(燃料/移動力) × 占領済み空港数。
 *   燃料/移動力は「移動コストをフルに使っても燃料切れしないターン数」であり、
 *   空港は1ターンに1ユニットしか補給できない(空港ヘックスに立てるのは1体だけ)ため、
 *   1つの空港が支えられるのはそのターン数ぶんの機数まで、とみなす
 * 代替種は、その種が最も得意な敵カテゴリに対して最も有効な、
 * 空港タイプでない航空の戦闘種別(現代戦ではヘリ)。存在しないテーマでは代替なし
 */
function airSubstituteFor(ctx: Ctx, kind: string): string | null {
  const { g, side } = ctx;
  const def = g.defs[kind];
  if (!def?.airportOnly || !isCombatKind(g, kind)) return null;
  const ownedAirports = g.airports.filter((a) => a.owner === side).length;
  const cap = Math.floor(def.fuel / Math.max(1, def.move)) * ownedAirports;
  const have = liveUnits(g, side).filter((u) => u.kind === kind).length;
  // 空港ボトルネック: このターン生産できる空港ヘックスが無ければ代替する
  const airportAvailable = g.airports.some((a) => {
    if (a.owner !== side) return false;
    const t = tileAt(g, a.at);
    return !!t && canProduce(g, side, kind, t);
  });
  if (have < cap && g.gold[side] >= def.cost && airportAvailable) return null;
  // その種が最も得意な敵カテゴリを求める
  let bestCat: string | null = null;
  let bestOwn = -Infinity;
  for (const c of new Set(Object.values(g.defs).map((d) => d.category))) {
    let s = 0;
    for (const w of def.weapons) s = Math.max(s, w.power * (w.vs?.[c] ?? 0));
    if (s > bestOwn) { bestOwn = s; bestCat = c; }
  }
  if (!bestCat) return null;
  let sub: string | null = null;
  let bestScore = 0;
  for (const [k2, d2] of Object.entries(g.defs)) {
    if (k2 === kind || d2.domain !== 'air' || d2.airportOnly || !isCombatKind(g, k2)) continue;
    for (const w of d2.weapons) {
      const s = w.power * (w.vs?.[bestCat] ?? 0);
      if (s > bestScore) { bestScore = s; sub = k2; }
    }
  }
  return sub;
}

/**
 * 地上版の代替生産(戦闘機→ヘリの代替と同じ関係): 要求された種に資金が足りない場合、
 * 同じカテゴリでより安い戦闘種があればそれを代替にする(例: 戦車→軽戦車)。
 * 序盤で経済力が低いときや、師団の生産要求に資金が届かないときに使う
 */
function groundSubstituteFor(ctx: Ctx, kind: string): string | null {
  const { g, side } = ctx;
  const def = g.defs[kind];
  if (!def || def.airportOnly || !isCombatKind(g, kind)) return null;
  if (g.gold[side] >= def.cost) return null; // 資金が足りているなら代替しない
  let sub: string | null = null;
  for (const [k2, d2] of Object.entries(g.defs)) {
    if (k2 === kind || d2.category !== def.category || d2.cost >= def.cost) continue;
    if (!isCombatKind(g, k2)) continue;
    if (!sub || d2.cost > g.defs[sub].cost) sub = k2; // 同カテゴリで最も高価(=素の種に最も近い性能)の安い種
  }
  return sub;
}

/**
 * 補給車の担当師団を確認する: 師団の構成員である補給車はその師団の担当。
 * どの師団にも属していない補給車は、最も近い占領師団の担当とする(1台につき1師団)。
 * 担当補給車がいる師団は、補給車の生産要求を出さない
 */
function supplyCoveredDivisions(ctx: Ctx): Set<Division> {
  const { g, side } = ctx;
  const covered = new Set<Division>();
  const memberSupply = new Set<Unit>();
  for (const d of ctx.divisions) {
    for (const u of d.units) {
      if (g.defs[u.kind].isSupply) memberSupply.add(u);
      if (u.hp > 0 && g.defs[u.kind].isSupply) covered.add(d);
    }
  }
  const free = liveUnits(g, side).filter((u) => g.defs[u.kind].isSupply && !u.carriedBy && !memberSupply.has(u));
  const captureDivs = ctx.divisions.filter((d) => d.objective.kind === 'capture' && !covered.has(d));
  if (free.length === 0 || captureDivs.length === 0) return covered;
  const pairs: Array<{ s: Unit; d: Division; dist: number }> = [];
  for (const s of free) {
    for (const d of captureDivs) {
      let dist = distance(s, d.objective.at);
      for (const u of d.units) dist = Math.min(dist, distance(s, u));
      pairs.push({ s, d, dist });
    }
  }
  pairs.sort((a, b) => a.dist - b.dist);
  const used = new Set<Unit>();
  for (const p of pairs) {
    if (used.has(p.s) || covered.has(p.d)) continue;
    used.add(p.s);
    covered.add(p.d);
  }
  return covered;
}

// ---------- 生産 ----------

// ---------- 艦船(ship)の行動(2026-12-20 本人決定) ----------
/** 輸送艦・フェリー: 車両枠を持つ海上輸送。フェリーは港のみ乗降 */
const isSeaTransport = (g: Game, kind: string): boolean =>
  g.defs[kind].domain === 'sea' && (g.defs[kind].transports?.categories.includes('tank') ?? false);
const isCarrier = (g: Game, kind: string): boolean =>
  g.defs[kind].domain === 'sea' && !!g.defs[kind].transportRefill;
const isCombatShip = (g: Game, kind: string): boolean =>
  g.defs[kind].domain === 'sea' && !isSeaTransport(g, kind) && !isCarrier(g, kind)
  && g.defs[kind].weapons.length > 0;

/** 地形コストのダイクストラで到達ターン数を求める(ユニットは無視) */
function pathTurns(g: Game, from: Cube, to: Cube, move: number, sea: boolean): number {
  const dist = new Map<string, number>([[key(from), 0]]);
  const open: Array<{ at: Cube; cost: number }> = [{ at: from, cost: 0 }];
  while (open.length) {
    open.sort((a, b) => a.cost - b.cost);
    const cur = open.shift()!;
    if (equals(cur.at, to)) return Math.ceil(cur.cost / Math.max(1, move));
    if (cur.cost > (dist.get(key(cur.at)) ?? Infinity)) continue;
    for (const n of neighbors(cur.at)) {
      const t = tileAt(g, n);
      if (!t) continue;
      const step = sea
        ? (t.terrain === 'water' || t.port ? 1 : Infinity)
        : (t.facility || t.hasRoad ? 1 : TERRAINS[t.terrain].moveCost);
      if (!Number.isFinite(step)) continue;
      const nc = cur.cost + step;
      if (nc < (dist.get(key(n)) ?? Infinity)) {
        dist.set(key(n), nc);
        open.push({ at: n, cost: nc });
      }
    }
  }
  return Infinity;
}

/** 最も近い水ヘックス */
function nearestWater(g: Game, at: Cube): Tile | null {
  let best: Tile | null = null;
  let bd = Infinity;
  for (const t of g.tiles.values()) {
    if (t.terrain !== 'water' && !t.port) continue;
    const d = distance(at, t);
    if (d < bd) { bd = d; best = t; }
  }
  return best;
}

/**
 * 海路輸送で占領目標への到達が何ターン早まるか。
 * 陸路ターン数 − (乗船地までの陸路 + 海路 + 降車後陸路 + 乗降1ターン)
 */
function seaTransportSaving(
  g: Game, ground: Unit, objectiveAt: Cube, shipMove: number, ferry: boolean,
): number {
  const gd = g.defs[ground.kind];
  const land = pathTurns(g, ground, objectiveAt, gd.move, false);
  if (!Number.isFinite(land)) return Infinity;
  if (ferry) {
    // フェリーは2つの港を経由できる場合のみ
    let best = Infinity;
    for (const p1 of g.ports) {
      for (const p2 of g.ports) {
        if (p1 === p2) continue;
        const total = pathTurns(g, ground, p1.at, gd.move, false)
          + pathTurns(g, p1.at, p2.at, shipMove, true)
          + pathTurns(g, p2.at, objectiveAt, gd.move, false) + 1;
        best = Math.min(best, total);
      }
    }
    return land - best;
  }
  const w1 = nearestWater(g, ground);
  const w2 = nearestWater(g, objectiveAt);
  if (!w1 || !w2) return -Infinity;
  const sea = pathTurns(g, ground, w1, gd.move, false)
    + pathTurns(g, w1, w2, shipMove, true)
    + pathTurns(g, w2, objectiveAt, gd.move, false) + 1;
  return land - sea;
}

/** 輸送艦・フェリーの生産条件: 占領目標の地上戦闘生産要求があり、海路で2ターン以上短縮 */
function seaTransportWanted(ctx: Ctx, divisions: Division[], kind: string): boolean {
  const { g } = ctx;
  const ferry = !!g.defs[kind].transportPortOnly;
  for (const d of divisions) {
    if (d.objective.kind !== 'capture') continue;
    const groundDemand = d.deficits.some((k) => g.defs[k].domain === 'ground' && isCombatKind(g, k));
    const groundUnits = d.units.filter((u) => g.defs[u.kind].domain === 'ground' && isCombatKind(g, u.kind));
    if (!groundDemand && groundUnits.length === 0) continue;
    for (const u of groundUnits) {
      if (seaTransportSaving(g, u, d.objective.at, g.defs[kind].move, ferry) >= 2) return true;
    }
    if (groundDemand) {
      // 生産要求の地上戦闘ユニットは首都近傍から出る前提で短縮を見積もる
      const cap = capitalOf(g, ctx.side);
      if (cap) {
        const dummy = { x: cap.x, y: cap.y, z: cap.z } as Unit;
        const move = Math.max(...d.deficits.filter((k) => g.defs[k].domain === 'ground')
          .map((k) => g.defs[k].move), 1);
        const land = pathTurns(g, cap, d.objective.at, move, false);
        const w1 = nearestWater(g, cap);
        const w2 = nearestWater(g, d.objective.at);
        if (w1 && w2 && Number.isFinite(land)) {
          const sea = pathTurns(g, w1, w2, g.defs[kind].move, true) + 1;
          if (land - sea >= 2) return true;
        }
        void dummy;
      }
    }
  }
  return false;
}

/** 空母の生産条件 */
function carrierWanted(ctx: Ctx, divisions: Division[]): boolean {
  const { g, side } = ctx;
  for (const d of divisions) {
    if (d.objective.kind !== 'capture') continue;
    const jets = d.units.filter((u) => g.defs[u.kind].airportOnly);
    if (jets.length === 0) continue;
    const jetMove = Math.max(...jets.map((u) => g.defs[u.kind].move));
    const range = jetMove * 2;
    const waterNear = [...g.tiles.values()].some((t) =>
      (t.terrain === 'water' || t.port) && distance(t, d.objective.at) <= range);
    if (!waterNear) continue;
    const airportsNear = g.airports.filter((a) => a.owner === side
      && distance(a.at, d.objective.at) <= range).length;
    if (airportsNear === 0) return true;
    const jetDef = g.defs[jets[0].kind];
    const capPerAirport = Math.floor(jetDef.fuel / Math.max(1, jetDef.move));
    if (jets.length > capPerAirport * airportsNear) return true;
  }
  return false;
}

/** 艦船の行動。true を返したら通常の戦闘ユニット処理はしない */
function actShipUnit(ctx: Ctx, u: Unit, div: Division | null, divisions: Division[]): boolean {
  const { g, side } = ctx;
  if (g.defs[u.kind].domain !== 'sea' || u.acted || u.carriedBy) return false;
  const personality = div?.personality ?? ctx.commander;
  const confirm = (): void => {
    if (!u.acted) { ctx.actions.push({ type: 'confirm', unit: idxOf(g, u) }); confirmUnit(g, u); }
  };
  if (isSeaTransport(g, u.kind)) {
    const ferry = !!g.defs[u.kind].transportPortOnly;
    // 占領目標と、その師団の地上戦闘ユニットの間に水ヘックスがあり、
    // 輸送で2ターン以上早まる場合、その地上戦闘ユニットへ向かう
    for (const d of divisions) {
      if (d.objective.kind !== 'capture') continue;
      for (const ground of d.units) {
        if (g.defs[ground.kind].domain !== 'ground' || !isCombatKind(g, ground.kind)) continue;
        if (seaTransportSaving(g, ground, d.objective.at, g.defs[u.kind].move, ferry) < 2) continue;
        if (ferry) {
          // 2つの港を経由できる場合のみ、地上戦闘ユニットに近い港へ移動する
          const ports = [...g.ports].sort((a, b) => distance(a.at, ground) - distance(b.at, ground));
          if (ports.length < 2) continue;
          moveTowardPoint(ctx, u, ports[0].at, personality, true);
        } else {
          moveTowardPoint(ctx, u, ground, personality, true);
        }
        confirm();
        return true;
      }
    }
    confirm();
    return true;
  }
  if (isCarrier(g, u.kind)) {
    // 占領目標へ移動する(到達可能な水ヘックスへ)
    const target = div?.objective.kind === 'capture' ? div.objective
      : divisions.find((d) => d.objective.kind === 'capture')?.objective;
    if (target) moveTowardPoint(ctx, u, target.at, personality, true);
    confirm();
    return true;
  }
  if (isCombatShip(g, u.kind)) {
    // 第1目的: 輸送艦・フェリー・空母の護衛(対空・対艦射程でカバー)
    const escortTargets = liveUnits(g, side).filter((f) => f !== u && !f.carriedBy
      && (isSeaTransport(g, f.kind) || isCarrier(g, f.kind)));
    const coverRange = Math.max(...g.defs[u.kind].weapons
      .filter((w) => (w.vs?.jet ?? 0) > 0 || (w.vs?.ship ?? 0) > 0 || (w.vs?.sub ?? 0) > 0)
      .map((w) => w.range), 1);
    if (escortTargets.length > 0) {
      const target = escortTargets.sort((a, b) => distance(a, u) - distance(b, u))[0];
      if (distance(u, target) > coverRange) moveTowardPoint(ctx, u, target, personality, true);
      confirm();
      return true;
    }
    // 護衛対象が無いとき: 師団目標townを対空射程内にできる場合、対空ユニットとして参加
    const aaRange = Math.max(...g.defs[u.kind].weapons
      .filter((w) => (w.vs?.jet ?? 0) > 0).map((w) => w.range), 0);
    const objective = div?.objective ?? divisions[0]?.objective;
    if (objective && aaRange > 0) {
      const water = nearestWater(g, objective.at);
      if (water && distance(water, objective.at) <= aaRange) {
        if (distance(u, objective.at) > aaRange) moveTowardPoint(ctx, u, water, personality, true);
        confirm();
        return true;
      }
    }
    confirm();
    return true;
  }
  return false;
}

function planProduction(ctx: Ctx, divisions: Division[]): void {
  const { g, side } = ctx;
  if (ctx.delegated) return; // 生産は委任できない
  if (!g.settings.production) return;
  const capTile = capitalOf(g, side);
  const combatKinds = Object.keys(g.defs).filter((k) => isCombatKind(g, k));
  // 補給車の維持(予測型)のための準備: 補給候補と、この呼び出しで補給車をつけた師団の記録
  const supplyKind = Object.keys(g.defs).find((k) => g.defs[k].isSupply);
  const suppliedDivs = new Set<Division>();
  let producedSupply = 0;
  const futurePts = supplyKind ? futureResupplyPoints(ctx) : [];
  const ownedTowns: Cube[] = g.towns.filter((t) => t.owner === side).map((t) => t.at);
  const ownedAirports: Cube[] = g.airports.filter((a) => a.owner === side).map((a) => a.at);
  const countOf = (kind: string): number => liveUnits(g, side).filter((u) => u.kind === kind).length;
  // 拡大期の先行枠(戦闘ユニット1体)で生産済みかどうか。この呼び出し内だけの状態
  let earlyCombatDone = false;
  for (let iter = 0; iter < 20; iter++) {
    if (liveUnits(g, side).length >= g.settings.maxUnits) return;
    // 欲しい種の優先順位: 先行枠(フェーズで異なる) → 師団の不足(不足の多い師団から)
    // → 補給車 → 対空カウンター(敵航空の半数まで) → 汎用(現在数が少ない種から)
    const capturers = liveUnits(g, side).filter((u) => g.defs[u.kind].canCapture);
    const infantryKind = Object.keys(g.defs).find((k) => g.defs[k].canCapture);
    // 占領部隊の相方(トラック)の種
    const truckKind = Object.keys(g.defs).find((k) => (g.defs[k].transport ?? 0) > 0 && g.defs[k].weapons.length === 0);
    // 歩兵の維持数: 戦略レイヤーがある場合はフェーズとマップ規模で決める。
    // town が多い大マップ(tokyo_bay は157)では、先に占領しなければ経済力で負けるため
    // 歩兵を12体前後まで運用するのが適正で、上限は town 総数に比例させる
    // (town 12個につき歩兵1体、上限16・下限6)。拡大期は先着できる town の数
    // (viableTowns)の1/4を目安にし、戦闘期も取れる town が多く残っていれば
    // 補充用より多めに維持する(前線修理拠点の確保も歩兵の仕事のため)。
    // 戦略レイヤーが無い場合は「まだ占領していない拠点の数」から決める(序盤は多め、終盤は少なめ)
    const unownedCount = ctx.objectives.filter((o) => o.kind === 'capture').length;
    const infantryCapByScale = Math.max(6, Math.min(18, Math.round(g.towns.length / 10)));
    // 戦闘期でも、先着できる town が大量に残っている間は歩兵を絞らない。
    // 歩兵100に対して town 1個の複利利益(収入×10ターン)は数百あり、
    // 生産場所に空きがある限り増やす方が得になる
    const desiredInfantry = ctx.strategy
      ? ctx.strategy.phase === 'expansion'
        ? Math.max(2, Math.min(infantryCapByScale, Math.ceil(ctx.strategy.viableTowns / 4)))
        : Math.max(2, Math.min(infantryCapByScale, Math.ceil(ctx.strategy.viableTowns / 5)))
      : Math.max(2, Math.min(5, 2 + Math.ceil(unownedCount / 10)));
    // 前線形成とのバランス: 歩兵だけ増やして戦闘ユニットが薄いと歩兵を撃破される。
    // 戦闘ユニットが歩兵の1/3に満たない間は歩兵の追加生産を止め、先に戦闘
    // ユニット(師団の不足・汎用)を生産する。生産ループは1体ごとに再評価するので、
    // 比率が戻れば同じターン内でも歩兵生産が再開する
    const combatCount = liveUnits(g, side).filter((u) => g.defs[u.kind].weapons.length > 0 && !g.defs[u.kind].canCapture).length;
    const infantryPacingOk = capturers.length < 6 || combatCount * 3 >= capturers.length;
    // トラックの維持数: ダッシュ計画に必要な台数まで(回収見込みの判定は
    // 戦略レイヤー側で済んでいる)。戦闘期も、敵脅威の無い方向への占領ダッシュや
    // 損傷トラックの代替に要るため、需要がある分は買う(上限6)
    // 輸送側が過剰だと戦闘ユニットが薄くなる。歩兵4体に輸送1台程度を上限にする
    // (歩兵16ならトラック4台。プレイヤーの運用はトラック3+輸送ヘリ1)
    const truckCap = Math.max(2, Math.ceil(desiredInfantry / 4));
    const wantTrucks = ctx.strategy
      ? Math.min(truckCap, ctx.strategy.dashDemand)
      : 2;
    const expansion = ctx.strategy?.phase === 'expansion';
    const foeAir = liveUnits(g, ctx.foe).filter((u) => g.defs[u.kind].domain === 'air');
    // 汎用生産の候補順(現在数が少ない種から)。敵に航空ユニットがいない間は、
    // 対空専任の種(航空カテゴリへのカウンター種)を最後尾に回す。序盤に対空ミサイルへ
    // 資金を割くと、敵主力への対抗生産が遅れて致命傷になる。他の種が上限・資金で
    // 尽きた後(経済や戦力に余裕がある場合)にだけ生産される。敵航空が現れれば
    // 通常順に戻り、対空カウンター枠(後半で追加)と合わせて即応する
    const airCats = [...new Set(Object.values(g.defs).filter((d) => d.domain === 'air').map((d) => d.category))];
    const antiAirKinds = new Set(airCats.map((c) => counterKindFor(g, c)).filter((k): k is string => !!k));
    const generic = [...combatKinds].sort((a, b) => countOf(a) - countOf(b) || g.defs[a].cost - g.defs[b].cost);
    if (foeAir.length === 0 && antiAirKinds.size > 0) {
      // 安定ソートで対空専任だけを後ろへ(同グループ内の順序は保つ)
      generic.sort((a, b) => (antiAirKinds.has(a) ? 1 : 0) - (antiAirKinds.has(b) ? 1 : 0));
    }
    const divs = [...divisions].sort((a, b) => b.deficits.length - a.deficits.length);
    type Pref = { kind: string; div: Division | null; orig?: string; early?: boolean };
    // 後半(両フェーズ共通の従来順): 師団の不足 → 補給車 → 対空カウンター
    const tail: Pref[] = [];
    for (const d of divs) for (const k of d.deficits) tail.push({ kind: k, div: d });
    // 補給車の維持(予測型): 目標到着時点で燃料切れになる戦闘ユニットがいて道中で補給できない師団には、
    // 補給車を1台つける。優先度は師団の不足種別の後(戦闘ユニットの生産を邪魔しない)
    if (supplyKind) {
      // 補給車の総数上限: 補給重視の司令官であっても自軍ユニット数の10%まで
      const supplyCap = Math.max(1, Math.floor(liveUnits(g, side).length * 0.10));
      // 担当補給車がいる師団(構成員、または未所属の補給車が担当に付いた師団)は要求を出さない
      const covered = supplyCoveredDivisions(ctx);
      for (const d of ctx.divisions) {
        if (suppliedDivs.has(d) || covered.has(d)) continue;
        if (countOf(supplyKind) >= supplyCap) break;
        if (divisionSupplyRisk(ctx, d, ownedTowns, ownedAirports, futurePts)) tail.push({ kind: supplyKind, div: d });
      }
      // 補給重視の司令官は、全部隊数の10%(最低1台)を維持目標として上乗せ生産する(総数上限の範囲内)
      if (ctx.commander.supply >= 1.5) {
        const keep = Math.min(Math.max(1, Math.ceil(liveUnits(g, side).length * 0.10)), supplyCap);
        const anyCaptureDiv = ctx.divisions.find((d) => d.objective.kind === 'capture');
        if (anyCaptureDiv && countOf(supplyKind) + producedSupply < keep) tail.push({ kind: supplyKind, div: anyCaptureDiv });
      }
    }
    if (foeAir.length > 0) {
      const ck = counterKindFor(g, g.defs[foeAir[0].kind].category);
      // 需要上限つき: 対空カウンターは敵航空の半数ぶんまでしか作らない
      if (ck && countOf(ck) < Math.ceil(foeAir.length / 2)) tail.push({ kind: ck, div: null });
    }
    // 先行枠: 拡大期は「歩兵1体目 → トラック(dashDemand まで) → 戦闘ユニット1体
    // → 歩兵の維持」の順にする。歩兵の維持を先頭に置くと、生産可能ヘックスの
    // 少ない首都(海岸の苫小牧は5マス)では歩兵だけで埋まってトラックも戦闘
    // ユニットも第1ターンに出なくなる。戦闘期は従来順(歩兵の維持 → トラック)
    const prefs: Pref[] = [];
    if (expansion) {
      if (infantryKind && capturers.length === 0) prefs.push({ kind: infantryKind, div: null });
      if (truckKind && capturers.length > 0 && countOf(truckKind) < wantTrucks) prefs.push({ kind: truckKind, div: null });
      if (!earlyCombatDone) {
        let firstDef: Pref | null = null;
        for (const d of divs) {
          if (d.deficits.length > 0) { firstDef = { kind: d.deficits[0], div: d }; break; }
        }
        if (firstDef) prefs.push({ ...firstDef, early: true });
        else if (generic.length > 0) prefs.push({ kind: generic[0], div: null, early: true });
      }
      if (infantryKind && capturers.length < desiredInfantry && infantryPacingOk) prefs.push({ kind: infantryKind, div: null });
    } else {
      if (infantryKind && capturers.length < desiredInfantry) prefs.push({ kind: infantryKind, div: null });
      if (truckKind && capturers.length > 0 && countOf(truckKind) < wantTrucks) prefs.push({ kind: truckKind, div: null });
    }
    prefs.push(...tail);
    for (const k of generic) {
      prefs.push({ kind: k, div: null });
    }
    // 拡大期は、間接射撃の種(自走砲など)を生産しない: 移動後に撃てないため
    // 占領速度に寄与せず、拡大する戦線に付いていけない(戦車・装甲車で代用する。
    // 膠着が予想される戦闘期では従来どおり生産してよい)。
    // 例外: 敵に航空ユニットがいる場合の対空ミサイルは、序盤で唯一の対抗手段に
    // なり得るため妨げない(戦闘機は序盤では高価すぎる)
    if (ctx.strategy?.phase === 'expansion') {
      for (let i = prefs.length - 1; i >= 0; i--) {
        const k = prefs[i].kind;
        if (!isIndirectUnit(g, k)) continue;
        if (foeAir.length > 0 && antiAirKinds.has(k)) continue;
        prefs.splice(i, 1);
      }
    }
    // 空港タイプの種(戦闘機など)は、資金不足または維持上限に達している場合、
    // 空港に縛られない航空ユニット(ヘリなど)を代替として生産する。
    // 地上の種も同様に、資金不足なら同カテゴリの安い戦闘種(戦車→軽戦車など)を代替にする
    for (const p of prefs) {
      const sub = airSubstituteFor(ctx, p.kind) ?? groundSubstituteFor(ctx, p.kind);
      if (sub) { p.orig = p.kind; p.kind = sub; }
    }
    if (prefs.length === 0) return;
    // 編成バランス: 戦闘ユニットの1種が全体の4割を超えないよう、上限に達した種は後回しにする
    const combatTotal = combatKinds.reduce((s, k) => s + countOf(k), 0);
    const kindCap = Math.max(2, Math.ceil(Math.max(1, combatTotal) * 0.4));
    const belowCap = (p: { kind: string }): boolean => g.defs[p.kind].canCapture || p.kind === supplyKind || countOf(p.kind) < kindCap;
    const hexKeys = new Set<string>(producibleHexKeys(g, side));
    for (const a of g.airports) if (a.owner === side) {
      const t = g.tiles.get(key(a.at));
      if (t) hexKeys.add(key(t));
    }
    for (const a of g.ports) if (a.owner === side) {
      const t = g.tiles.get(key(a.at));
      if (t) hexKeys.add(key(t));
    }
    // 候補を優先順に試し、生産できるヘックスがある最初の候補を採用する。
    // 以前は最優先候補(戦闘機・艦船など)に生産場所が無いと生産全体を打ち切っており、
    // 資金も生産場所も空いているのに何も生産しないターンが発生していた
    // 輸送ユニット総数(トラック+輸送ヘリ)の上限。輸送側ばかり増えると
    // 歩兵の周りをうろつくだけで戦闘ユニットが薄くなる
    const transportCap = Math.max(4, Math.ceil(desiredInfantry / 3));
    const transportTotal = liveUnits(g, side).filter((u) => (g.defs[u.kind].transport ?? 0) > 0 && g.defs[u.kind].domain !== 'sea').length;
    let pick: Pref | null = null;
    let bestTile: Tile | null = null;
    const triedKinds = new Set<string>();
    for (const pass of [true, false]) {
      for (const p of prefs) {
        if (pass && !belowCap(p)) continue;
        if (g.defs[p.kind].cost > g.gold[side]) continue;
        if ((g.defs[p.kind].transport ?? 0) > 0 && g.defs[p.kind].domain !== 'sea' && transportTotal >= transportCap) continue;
        // 編成制約: 航空戦闘ユニット+tank ＞ formationの被スクリーン役(間接兵器)
        if (isIndirectUnit(g, p.kind)) {
          const own = liveUnits(g, side).filter((u) => !u.carriedBy);
          const screenCount = own.filter((u) =>
            (g.defs[u.kind].domain === 'air' && isCombatKind(g, u.kind))
            || g.defs[u.kind].category === 'tank').length;
          const indirectCount = own.filter((u) => isIndirectUnit(g, u.kind)).length;
          if (indirectCount + 1 > screenCount) continue;
        }
        if (isSeaTransport(g, p.kind) && !seaTransportWanted(ctx, divisions, p.kind)) continue;
        if (isCarrier(g, p.kind) && !carrierWanted(ctx, divisions)) continue;
        if (triedKinds.has(p.kind)) continue;
        triedKinds.add(p.kind);
        // 生産ヘックス: 対象師団の目標(なければ首都)に最も近い生産可能ヘックス
        const target: Cube = p.div?.objective.at ?? capTile ?? { x: 0, y: 0, z: 0 };
        let cand: Tile | null = null;
        let bestDist = Infinity;
        for (const k of hexKeys) {
          const t = g.tiles.get(k);
          if (!t || !canProduce(g, side, p.kind, t)) continue;
          // 死地では生産しない: 生産直後は行動済みで動けず、次の敵ターンに
          // 確実に全滅するヘックス(戦車に囲まれたtown、対空射程内の空港など)は避ける
          if (threatAt(g, side, t, p.kind) >= g.defs[p.kind].hp) continue;
          const d = distance(t, target) + threatAt(g, side, t, p.kind) * 0.5;
          if (d < bestDist) { bestDist = d; cand = t; }
        }
        if (cand) { pick = p; bestTile = cand; break; }
      }
      if (pick) break;
    }
    if (!pick || !bestTile) return; // 買えて生産場所もある候補が無い
    const kind = pick.kind;
    const forDiv = pick.div;
    ctx.actions.push({ type: 'produce', kind, hex: key(bestTile) });
    if (!produce(g, side, kind, bestTile)) return;
    ctx.summary.push(`${g.defs[kind].name}を生産`);
    if (pick.early) earlyCombatDone = true; // 拡大期の先行枠で戦闘ユニットを出した
    // 生産した分、その師団の不足から該当種を解消したものとする
    if (forDiv) forDiv.deficits = forDiv.deficits.filter((k) => k !== kind);
    // 代替で生産した場合は、元の種(戦闘機など)の不足も解消したものとする(同じ師団に二重に作らない)
    if (forDiv && pick.orig) forDiv.deficits = forDiv.deficits.filter((k) => k !== pick.orig);
    if (supplyKind && kind === supplyKind) { if (forDiv) suppliedDivs.add(forDiv); producedSupply++; }
  }
}



// ---------- プランの試行と実行 ----------
type OrderMode = 'priority' | 'division' | 'division-rev';

/** 戦術層(tactics.ts)へ渡すプランナー内部ヘルパー */
const TACTICS_DEPS: TacticsDeps = { isCombatKind, isIndirectUnit, isOutOfAmmoCombat, fuelSafeAfter, blocksCapture, moveTowardPoint, threatAt };

function runAttempt(g: Game, side: Side, opts: PlanOptions, commander: Personality, mode: OrderMode): { actions: AiAction[]; summary: string[] } {
  const scopeUnits = opts.scopeIndices
    ? new Set(opts.scopeIndices.map((i) => g.units[i]).filter((u): u is Unit => !!u && u.hp > 0))
    : null;
  const objectives: Objective[] = opts.fixedObjective
    ? [{
        kind: 'capture', at: opts.fixedObjective.at, name: opts.fixedObjective.name,
        town: townAt(g, opts.fixedObjective.at) ?? null,
        airport: airportAt(g, opts.fixedObjective.at) ?? null, capital: false,
        value: 40, guard: 0, enemyCost: Infinity,
      }]
    : buildObjectives(g, side, commander);
  const strategy = opts.fixedObjective ? null : assessStrategy(g, side, objectives, commander);
  const occTargets = opts.fixedObjective ? new Map<Unit, Objective>() : assignOccTargets(g, side, objectives, scopeUnits, commander);
  // 戦略レイヤーの最適化した割り当て(最速ルートと占領価値で決めた組)を優先する
  if (strategy) {
    for (const [inf, o] of strategy.assignments) occTargets.set(inf, o);
  }
  const divisions = buildDivisions(g, side, objectives, commander, g.turn, scopeUnits ?? undefined, occTargets, strategy);
  // DEBUG(削除予定): 師団編成の可視化用情報をメインスレッドへ送る
  if (opts.onDebug) {
    const alive = g.units.filter((u) => u.hp > 0);
    const idx = new Map(alive.map((u, i) => [u, i] as const));
    const du = (u: Unit) => ({
      index: idx.get(u) ?? -1, kindName: g.defs[u.kind].name, hp: u.hp,
      threat: threatAt(g, side, u, u.kind),
    });
    const assigned = new Set<Unit>();
    for (const d of divisions) for (const u of d.units) assigned.add(u);
    for (const u of occTargets.keys()) assigned.add(u);
    opts.onDebug({
      side, turn: g.turn, mode,
      phase: strategy?.phase ?? null, ahead: strategy?.ahead ?? null,
      divisions: divisions.map((d) => ({
        id: d.id, objectiveKind: d.objective.kind, objectiveName: d.objective.name,
        objectiveValue: d.objective.value, enemyCost: d.objective.enemyCost,
        escortName: d.escort ? g.defs[d.escort.kind].name : null,
        objectiveAt: { x: d.objective.at.x, y: d.objective.at.y, z: d.objective.at.z },
        personalityName: d.personality.name,
        deficits: d.deficits.map((k) => g.defs[k]?.name ?? k),
        units: d.units.map(du),
      })),
      occupation: [...occTargets.entries()].map(([u, o]) => ({
        unit: du(u), objectiveName: o.name,
        objectiveAt: { x: o.at.x, y: o.at.y, z: o.at.z },
        // 護衛師団の番号(護衛対象が本人、無ければ同じ目標の師団)
        divId: (divisions.find((d) => d.escort === u)
          ?? divisions.find((d) => d.objective.at.x === o.at.x && d.objective.at.y === o.at.y && d.objective.at.z === o.at.z))?.id ?? null,
      })),
      unassigned: alive.filter((u) => u.side === side && !assigned.has(u)).map(du),
    });
  }
  const divOf = new Map<Unit, Division>();
  for (const d of divisions) for (const u of d.units) divOf.set(u, d);
  let seed = (opts.seed ?? 1) >>> 0;
  const rng = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const ctx: Ctx = {
    g, side, foe: foeOf(side), commander, divisions, divOf, objectives,
    actions: [], summary: [], rng, delegated: !!opts.delegated, occTargets, scopeUnits, costCache: new Map(), strategy,
  };

  // 生産は自ターンの最終フェーズで行う(移動・攻撃で損害が確定してから、
  // 実際に必要になった種別を選ぶため)。行動順の組み立てと実行はその後ろに回す

  // 行動順を組み立てる
  type Item = { u: Unit; div: Division | null } | { occupation: true };
  const items: Item[] = [];
  const divUnits: Array<{ u: Unit; div: Division }> = [];
  for (const d of divisions) for (const u of d.units) divUnits.push({ u, div: d });
  if (mode === 'priority') {
    const longRange = divUnits.filter(({ u }) => hasLongRangeWeapon(g, u) && liveUnits(g, ctx.foe).some((f) => !f.carriedBy && canAttackTarget(g, u, f)));
    const rest = divUnits.filter(({ u }) => !longRange.some((x) => x.u === u));
    const supply = rest.filter(({ u }) => g.defs[u.kind].isSupply);
    const combat = rest.filter(({ u }) => !g.defs[u.kind].isSupply);
    items.push(...longRange, ...combat, ...supply, { occupation: true });
  } else {
    const foeCap = capitalOf(g, ctx.foe);
    const sorted = [...divisions].sort((a, b) => {
      if (a.objective.kind !== b.objective.kind) return a.objective.kind === 'defend' ? -1 : 1;
      const da = foeCap ? distance(a.objective.at, foeCap) : 0;
      const db = foeCap ? distance(b.objective.at, foeCap) : 0;
      return da - db;
    });
    if (mode === 'division-rev') sorted.reverse();
    for (const d of sorted) for (const u of d.units) items.push({ u, div: d });
    items.push({ occupation: true });
  }

  // 逐次実行モード: ユニット1体分の行動が確定するたびに、未送信分を送る
  let flushed = 0;
  const flush = () => {
    if (!opts.onAction) return;
    for (; flushed < ctx.actions.length; flushed++) opts.onAction(ctx.actions[flushed]);
  };

  // 弾切れ戦闘ユニットは師団に所属していないので、師団の行動より先に単独で補給へ向かわせる
  for (const u of liveUnits(g, side)) {
    if (g.over) break;
    if (opts.stream && (opts.shouldStop?.() || (opts.deadlineMs !== undefined && Date.now() > opts.deadlineMs))) break;
    if (u.hp <= 0 || u.acted || u.carriedBy) continue;
    if (scopeUnits && !scopeUnits.has(u)) continue;
    if (!isOutOfAmmoCombat(g, u)) continue;
    actOutOfAmmo(ctx, u);
    flush();
  }

  // 戦術フェーズ: 師団の行動より前に、戦闘ユニットだけを師団横断で連携交戦させる。
  // 攻撃の判断はここで尽きるため、後段の actCombatUnit は移動だけを決める
  const engagedRefs = planTactics(ctx, {
    ...TACTICS_DEPS,
    // 大戦果の演出は逐次実行モードでのみ通知する(非逐次では試行が複数回走り、
    // 採用されなかった試行のセリフまで合成が始まってしまうため)
    notifyCheer: opts.stream && opts.onCheer ? (line) => opts.onCheer!(line) : undefined,
  }, opts.stream
    ? () => !!(opts.shouldStop?.() || (opts.deadlineMs !== undefined && Date.now() > opts.deadlineMs))
    : undefined);
  flush();

  // 前線形成フェーズ: tactics が全ての検討・実行を終えた後に発動する。
  // formation が配置を確定したユニットは planner の単純判断から外れる
  const formationHandled = planFormation(ctx, { isCombatKind, isIndirectUnit }, engagedRefs);
  flush();

  for (const item of items) {
    if (g.over) break;
    // 逐次実行モードでは、打ち切り(停止ボタン・期限)をユニット単位で確認する
    if (opts.stream && (opts.shouldStop?.() || (opts.deadlineMs !== undefined && Date.now() > opts.deadlineMs))) break;
    if ('occupation' in item) { actOccupation(ctx); flush(); continue; }
    const { u, div } = item;
    if (u.hp <= 0 || u.acted || u.carriedBy || formationHandled.has(u)) continue;
    if (g.defs[u.kind].domain === 'sea' && actShipUnit(ctx, u, div, divisions)) { /* 艦船専用 */ }
    else if (g.defs[u.kind].isSupply) actSupplyUnit(ctx, u, div);
    else actCombatUnit(ctx, u, div);
    flush();
  }

  // 師団に属していない艦船(フェリー等)も行動させる
  for (const u of liveUnits(g, side)) {
    if (g.defs[u.kind].domain !== 'sea' || u.acted || u.carriedBy || formationHandled.has(u)) continue;
    actShipUnit(ctx, u, null, divisions);
    flush();
  }

  // 最終フェーズ: 生産。戦闘結果(損害・撃破)が確定した盤面で、不足種別を選び直す
  if (!g.over) {
    const freshObjectives = opts.fixedObjective ? objectives : buildObjectives(g, side, commander);
    const freshDivisions = buildDivisions(g, side, freshObjectives, commander, g.turn, scopeUnits ?? undefined, occTargets, strategy);
    planProduction(ctx, freshDivisions);
  }
  flush();
  return { actions: ctx.actions, summary: ctx.summary };
}

/** 最終プランを実エンジンで1手ずつ再検証しながら実行する。検証に失敗した手は飛ばす */
export function executePlan(g: Game, side: Side, actions: AiAction[]): AiAction[] {
  const applied: AiAction[] = [];
  // この実行中に搭乗を受けた輸送ユニットは、行動済みでもまだ移動していなければ走行できる
  // (搭乗で輸送側が行動済みになるのは表示上の扱いで、プレイヤーも搭乗→走行→降車を
  // 1ターンで行える)。これを落とすと、積んだトラックがその場に止まり占領が1ターン遅れる
  const boardedCarriers = new Set<number>();
  for (const a of actions) {
    if (g.over) break;
    if (a.type === 'produce') {
      const t = g.tiles.get(a.hex);
      if (t && canProduce(g, side, a.kind, t, true) && produce(g, side, a.kind, t, true)) applied.push(a);
    } else if (a.type === 'move') {
      const u = g.units[a.unit];
      const t = g.tiles.get(a.hex);
      if (!u || !t || u.hp <= 0 || u.carriedBy) continue;
      if (u.acted && !(boardedCarriers.has(a.unit) && !u.moved)) continue;
      const reach = reachable(g, u);
      const cost = reach.get(a.hex);
      if (cost === undefined) continue;
      moveUnit(g, u, t, cost);
      applied.push(a);
    } else if (a.type === 'attack') {
      const u = g.units[a.unit];
      const d = g.units[a.target];
      if (!u || !d || u.hp <= 0 || d.hp <= 0 || u.acted || u.carriedBy || d.carriedBy) continue;
      if (!canAttackTarget(g, u, d)) continue;
      attack(g, u, d);
      applied.push(a);
    } else if (a.type === 'board') {
      const inf = g.units[a.unit];
      const carrier = g.units[a.carrier];
      if (!inf || !carrier || inf.hp <= 0 || carrier.hp <= 0) continue;
      const cost = boardCostOf(g, inf, carrier);
      if (cost === null) continue;
      boardUnit(g, inf, carrier, cost);
      boardedCarriers.add(a.carrier);
      applied.push(a);
    } else if (a.type === 'disembark') {
      const carrier = g.units[a.carrier];
      const t = g.tiles.get(a.hex);
      if (!carrier || !t || carrier.hp <= 0) continue;
      if (disembarkUnit(g, carrier, t)) applied.push(a);
    } else if (a.type === 'confirm') {
      const u = g.units[a.unit];
      if (!u || u.hp <= 0 || u.acted || u.carriedBy) continue;
      confirmUnit(g, u);
      applied.push(a);
    }
  }
  return applied;
}

/** 搭乗コストの判定(executePlan 用に ctx から独立させたもの) */
function boardCostOf(g: Game, inf: Unit, carrier: Unit): number | null {
  if (!canBoard(g, inf, carrier)) return null;
  if (equals(inf, carrier)) return 0;
  const ct = tileAt(g, carrier);
  if (!ct) return null;
  const def = g.defs[inf.kind];
  const budget = g.settings.supply ? Math.min(def.move, inf.fuel) : def.move;
  const reach = reachable(g, inf);
  let best: number | null = null;
  for (const n of neighbors(carrier)) {
    const c = reach.get(key(n));
    if (c === undefined) continue;
    const total = c + moveCostOf(g, inf, ct);
    if (total <= budget && (best === null || total < best)) best = total;
  }
  return best;
}

/**
 * 1ターン分の思考と実行。複数の行動順を試し、最良のプランを実エンジンで再検証してから実行する。
 * 思考時間の上限を超えたら、それまでに得た最良プランで打つ(anytime性)
 */
export function playTurn(g: Game, side: Side, opts: PlanOptions = {}): PlanResult {
  const budgetMs = opts.budgetMs ?? 10_000;
  const commander = opts.personality ?? PERSONALITIES.balanced;
  const t0 = Date.now();
  const snap = snapshot(g);
  // 言語化: 作戦の概要を、計算に入る前に伝える
  const narrate = opts.onNarration;
  if (narrate) {
    const objectives = opts.fixedObjective
      ? [{ name: opts.fixedObjective.name }]
      : buildObjectives(g, side, commander).filter((o) => o.kind === 'capture').slice(0, 3);
    const names = objectives.map((o) => o.name).join('、');
    narrate(`目標は ${names || '現状維持'} だ。`);
    const confObjectives = opts.fixedObjective
      ? [{ kind: 'capture', at: opts.fixedObjective.at, name: opts.fixedObjective.name, town: null, airport: null, capital: false, value: 40, guard: 0, enemyCost: Infinity } as Objective]
      : buildObjectives(g, side, commander);
    const divisions = buildDivisions(g, side, confObjectives, commander, g.turn, undefined,
      opts.fixedObjective ? undefined : assignOccTargets(g, side, confObjectives, null, commander));
    divisions.filter((d) => d.units.length > 0).slice(0, 4).forEach((d, i) => {
      narrate(`第${i + 1}師団、${d.objective.name}方面。${d.units.length}部隊。`);
    });
  }
  // 逐次実行モード: 最初の案(priority順)を、確定したユニットから順に流す。
  // 実行が始まった盤面は取り返せないため、複数案の競わせは行わない
  if (opts.stream && opts.onAction) {
    const res = runAttempt(g, side, { ...opts, deadlineMs: t0 + budgetMs }, commander, 'priority');
    restore(g, snap);
    if (opts.onNarration) {
      const lines = [...new Set(res.summary)].slice(0, 5);
      for (const line of lines) opts.onNarration(`${line}。`);
    }
    return { actions: [], summary: res.summary };
  }
  const modes: OrderMode[] = ['priority', 'division', 'division-rev'];
  let best: { score: number; actions: AiAction[]; summary: string[] } | null = null;
  for (const mode of modes) {
    if (best && (Date.now() - t0 > budgetMs || opts.shouldStop?.())) break;
    restore(g, snap);
    const res = runAttempt(g, side, opts, commander, mode);
    const score = evaluateState(g, side);
    if (!best || score > best.score) best = { score, actions: res.actions, summary: res.summary };
    if (g.over) break;
  }
  restore(g, snap);
  const applied = executePlan(g, side, best?.actions ?? []);
  if (opts.onNarration && best) {
    const lines = [...new Set(best.summary)].slice(0, 5);
    for (const line of lines) opts.onNarration(`${line}。`);
  }
  return { actions: applied, summary: best?.summary ?? [] };
}
