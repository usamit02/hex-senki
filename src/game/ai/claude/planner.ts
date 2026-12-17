import { distance, key } from '../../hex';
import { settleCaptures } from '../../rules';
import { capitalOf, income, liveUnits, resupplyOnOwnedTowns, townIncome } from '../../state';
import type { Cube, Game, Side, Town, Unit } from '../../types';
import { executePlan, playTurn as latestPlayTurn, PERSONALITIES as LATEST_PERSONALITIES } from '../latest/planner';
import type { AiAction, PlanOptions, PlanResult } from '../types';
export type { AiAction, Personality, PlanOptions, PlanResult } from '../types';

/**
 * Claude 版 AI(探索型)。latest の AI を「方針の候補を作る部品」と「敵の応手を予測する部品」として使い、
 * 自軍の候補案ごとに「自軍が動く → 敵が latest の AI で応手する」まで盤面を進め、応手後の評価が最も高い案を選ぶ。
 * - 敵の次ターンを実際に動かして評価するため、孤立して各個撃破される配置や、手薄になった首都を、案ごとに見分けられる。
 * - 戦闘は決定論的(乱数なし)なので、1回の試行で結果が確定する。
 * - 候補案: 標準(latest の方針)/ 全軍を1つの目標に集中させる案(価値の高い目標ごと)。
 * latest のコードは変更しない。
 */

export const PERSONALITIES = LATEST_PERSONALITIES;

const FOCUS_TARGETS = 4;                 // 集中案の目標の数
const SUB_BUDGET_MS = 30_000;            // 1回の試行(自軍の案・敵の応手)に使う時間の上限
const TIME_SHARE = 0.85;                 // 全体の思考時間のうち、候補の試行に使える割合

const foeOf = (s: Side): Side => (s === 'p' ? 'e' : 'p');

// ---------- 盤面の保存と復元(latest 内部の snapshot と同じ内容) ----------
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

// ---------- 評価(応手後の盤面を、自軍の視点で採点する) ----------
function evaluate(g: Game, side: Side): number {
  const foe = foeOf(side);
  let score = 0;
  for (const u of liveUnits(g, side)) score += g.defs[u.kind].cost * (u.hp / g.defs[u.kind].hp);
  for (const u of liveUnits(g, foe)) score -= g.defs[u.kind].cost * (u.hp / g.defs[u.kind].hp);
  const townValue = (t: Town): number => 20 + townIncome(t.population, g.incomeMedianPop);
  for (const t of g.towns) {
    if (t.owner === side) score += townValue(t);
    else if (t.owner === foe) score -= townValue(t);
  }
  score += g.airports.filter((a) => a.owner === side).length * 40;
  score -= g.airports.filter((a) => a.owner === foe).length * 40;
  if (capitalOf(g, foe)?.city?.owner === side) score += 100000;
  if (capitalOf(g, side)?.city?.owner === foe) score -= 100000;
  return score;
}

// ---------- 候補案 ----------
interface Candidate {
  label: string;
  opts: Partial<PlanOptions>;
}

/** 自軍の重心(戦闘に出ているユニットの平均位置) */
function centroid(units: Unit[]): Cube | null {
  if (units.length === 0) return null;
  let x = 0, y = 0, z = 0;
  for (const u of units) { x += u.x; y += u.y; z += u.z; }
  const n = units.length;
  return { x: Math.round(x / n), y: Math.round(y / n), z: Math.round(z / n) };
}

/** 集中案の目標: 敵の首都と、敵または無主の town・空港のうち、価値が高く近いもの */
function focusTargets(g: Game, side: Side): Array<{ at: Cube; name: string }> {
  const foe = foeOf(side);
  const mine = liveUnits(g, side);
  const c = centroid(mine);
  if (!c) return [];
  const cands: Array<{ at: Cube; name: string; score: number }> = [];
  for (const t of g.towns) {
    if (t.owner === side) continue;
    const value = 20 + townIncome(t.population, g.incomeMedianPop) + (t.capital === foe ? 200 : 0) + (t.airport ? 40 : 0);
    cands.push({ at: t.at, name: t.name, score: value / (6 + distance(c, t.at)) });
  }
  for (const a of g.airports) {
    if (a.owner === side) continue;
    cands.push({ at: a.at, name: a.name, score: 40 / (6 + distance(c, a.at)) });
  }
  cands.sort((p, q) => q.score - p.score);
  const picked: Array<{ at: Cube; name: string }> = [];
  for (const cd of cands) {
    // 近すぎる目標は同じ方面なので、案を重複させない
    if (picked.every((p) => distance(p.at, cd.at) > 5)) picked.push({ at: cd.at, name: cd.name });
    if (picked.length >= FOCUS_TARGETS) break;
  }
  return picked;
}

function buildCandidates(g: Game, side: Side): Candidate[] {
  const list: Candidate[] = [{ label: '標準', opts: {} }];
  for (const t of focusTargets(g, side)) {
    list.push({ label: `集中: ${t.name}`, opts: { fixedObjective: { at: t.at, name: t.name } } });
  }
  return list;
}

// ---------- 1案を、敵の応手まで進めて評価する ----------
interface Trial {
  label: string;
  score: number;
  actions: AiAction[];
  summary: string[];
}

function runLatest(g: Game, side: Side, opts: PlanOptions): { actions: AiAction[]; summary: string[] } {
  const actions: AiAction[] = [];
  const res = latestPlayTurn(g, side, { ...opts, stream: true, onAction: (a) => actions.push(a) });
  return { actions, summary: res.summary };
}

function trial(g: Game, side: Side, snap: Snapshot, c: Candidate, base: PlanOptions): Trial {
  restore(g, snap);
  const mine = runLatest(g, side, { ...base, ...c.opts, delegated: false });
  const applied = executePlan(g, side, mine.actions);
  // 自軍のターンを終える(占領の確定)→ 敵のターンを始める(収入・行動リセット・補給)
  settleCaptures(g, side);
  for (const u of g.units) if (u.side === side) { u.moved = true; u.acted = true; }
  if (!g.over) {
    const foe = foeOf(side);
    g.gold[foe] += income(g, foe);
    for (const u of g.units) if (u.side === foe) u.moved = u.acted = false;
    resupplyOnOwnedTowns(g, foe);
    const reply = runLatest(g, foe, { budgetMs: base.budgetMs, personality: PERSONALITIES.balanced });
    executePlan(g, foe, reply.actions);
    settleCaptures(g, foe);
  }
  return { label: c.label, score: evaluate(g, side), actions: applied, summary: mine.summary };
}

/**
 * 1ターン分の思考。候補案を、敵の応手まで試して、評価の最も高い案を実エンジンに適用して返す。
 * 思考時間の上限(budgetMs)を超えたら、それまでの最良案で打つ。標準案だけは必ず試す
 */
export function playTurn(g: Game, side: Side, opts: PlanOptions = {}): PlanResult {
  const budgetMs = opts.budgetMs ?? 10_000;
  const t0 = Date.now();
  const snap = snapshot(g);
  const base: PlanOptions = {
    budgetMs: Math.min(SUB_BUDGET_MS, budgetMs),
    personality: opts.personality ?? PERSONALITIES.balanced,
    delegated: opts.delegated,
    scopeIndices: opts.scopeIndices,
    fixedObjective: opts.fixedObjective,
  };

  // プレイヤー側の委任(目標や担当が指定されている)は、指定どおりに動かす(探索しない)
  if (opts.delegated || opts.scopeIndices || opts.fixedObjective) {
    const mine = runLatest(g, side, { ...base, onNarration: opts.onNarration, onCheer: opts.onCheer });
    return { actions: executePlan(g, side, mine.actions), summary: mine.summary };
  }

  const candidates = buildCandidates(g, side);
  let best: Trial | null = null;
  const log: string[] = [];
  for (const c of candidates) {
    if (best && (Date.now() - t0 > budgetMs * TIME_SHARE || opts.shouldStop?.())) break;
    const r = trial(g, side, snap, c, base);
    log.push(`${r.label}=${Math.round(r.score)}`);
    if (!best || r.score > best.score) best = r;
  }
  restore(g, snap);
  const applied = executePlan(g, side, best?.actions ?? []);
  if (opts.onNarration && best) opts.onNarration(`作戦案は「${best.label}」で行く。`);
  const summary = best?.summary ?? [];
  if (log.length > 0) summary.push(`試した案: ${log.join(' / ')}`);
  return { actions: applied, summary };
}
