/**
 * AI 同士の対戦(ベンチマーク)。ブラウザなしで、CPU対CPUの観戦と同じ手順を進める。
 *
 * 使い方(リポジトリのルートで):
 *   npx vite-node tools/bench-ai.ts <先手AI> <後手AI> <ターン数> <思考時間ms>
 *   例: npx vite-node tools/bench-ai.ts claude2 latest 30 20000
 *
 * AI は latest / claude / claude2。先手が有利なので、比べるときは先手と後手を入れ替えて、両方走らせること。
 * 環境変数(任意): COMP=1 編成を表示 / DUMP=<town名> その town の周りの部隊を表示 / STAT=1 燃料・弾薬・敵首都への距離を表示
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHexmap } from '../src/game/data';
import * as claude from '../src/game/ai/claude/planner';
import * as claude2 from '../src/game/ai/claude2/planner';
import * as latest from '../src/game/ai/latest/planner';
import { settleCaptures } from '../src/game/rules';
import { createGame } from '../src/game/state';
import { getTheme } from '../src/game/themes';
import { beginCpuTurn, finishEnemyTurn } from '../src/game/turn';
import { DEFAULT_SETTINGS } from '../src/game/types';

const [aiP = 'claude2', aiE = 'latest', capArg = '6', budgetArg = '20000'] = process.argv.slice(2);
const cap = Number(capArg);
const budgetMs = Number(budgetArg);
for (const id of [aiP, aiE]) if (!['latest', 'claude', 'claude2'].includes(id)) throw new Error(`未対応のAI: ${id}(latest / claude / claude2)`);

const map = parseHexmap(JSON.parse(readFileSync(resolve(process.cwd(), 'public/default.hexmap'), 'utf8')));
const g = createGame(getTheme('modern').defs, map, { ...DEFAULT_SETTINGS });

function play(ai: string, side: 'p' | 'e'): { ms: number; note: string } {
  const t0 = Date.now();
  if (ai === 'claude2') {
    const r = claude2.playTurn(g, side, { budgetMs, personality: claude2.PERSONALITIES.balanced });
    return { ms: Date.now() - t0, note: r.summary[0] ?? '' };
  }
  if (ai === 'claude') {
    const r = claude.playTurn(g, side, { budgetMs, personality: claude.PERSONALITIES.balanced });
    return { ms: Date.now() - t0, note: r.summary[0] ?? '' };
  }
  // latest は、実際のゲームと同じ逐次実行(単一案)で動かす
  const actions: Parameters<typeof latest.executePlan>[2] = [];
  latest.playTurn(g, side, { budgetMs, personality: latest.PERSONALITIES.balanced, stream: true, onAction: (a) => actions.push(a) });
  latest.executePlan(g, side, actions);
  return { ms: Date.now() - t0, note: '' };
}

const count = (s: 'p' | 'e'): number => g.units.filter((u) => u.side === s && u.hp > 0).length;
const towns = (s: 'p' | 'e'): number => g.towns.filter((t) => t.owner === s).length;
const material = (s: 'p' | 'e'): number =>
  Math.round(g.units.filter((u) => u.side === s && u.hp > 0).reduce((a, u) => a + g.defs[u.kind].cost * u.hp / g.defs[u.kind].hp, 0));

console.log(`先手=${aiP} 後手=${aiE} 上限=${cap}ターン 思考時間=${budgetMs}ms`);
for (let t = 1; t <= cap && !g.over; t++) {
  const a = play(aiP, 'p');
  settleCaptures(g, 'p');
  for (const u of g.units) if (u.side === 'p') { u.moved = true; u.acted = true; }
  if (g.over) break;
  beginCpuTurn(g);
  const b = play(aiE, 'e');
  finishEnemyTurn(g);
  if (process.env.COMP) {
    const comp = (side: 'p' | 'e'): string => {
      const m = new Map<string, number>();
      for (const u of g.units) if (u.side === side && u.hp > 0) m.set(g.defs[u.kind].short, (m.get(g.defs[u.kind].short) ?? 0) + 1);
      return [...m].map(([k, n]) => `${k}${n}`).join(' ');
    };
    console.log(`   編成 先手[${comp('p')}] 後手[${comp('e')}] 資金 ${g.gold.p}-${g.gold.e}`);
  }
  console.log(`T${g.turn - 1}: ${a.ms}ms/${b.ms}ms  ユニット ${count('p')}-${count('e')}  戦力 ${material('p')}-${material('e')}  town ${towns('p')}-${towns('e')}${a.note ? '  先手案: ' + a.note : ''}${b.note ? '  後手案: ' + b.note : ''}`);
}
if (g.over) console.log(`決着: ${g.message}`);
else console.log(`(打ち切り) town ${towns('p')}-${towns('e')} → ${towns('p') > towns('e') ? '先手' : towns('e') > towns('p') ? '後手' : '引き分け'}が優勢`);

if (process.env.DUMP) {
  const name = process.env.DUMP;
  const tw = g.towns.find((t) => t.name === name);
  if (tw) {
    const occ = g.units.find((u) => u.hp > 0 && u.x === tw.at.x && u.y === tw.at.y && u.z === tw.at.z);
    console.log(`[DUMP] ${name}: 所有=${tw.owner} 占拠ユニット=${occ ? occ.side + g.defs[occ.kind].short + occ.hp : 'なし'}`);
    for (const r of [2, 4, 6, 9]) {
      const near = (s: 'p' | 'e'): string => {
        const m = new Map<string, number>();
        for (const u of g.units) if (u.side === s && u.hp > 0 && Math.max(Math.abs(u.x - tw.at.x), Math.abs(u.y - tw.at.y), Math.abs(u.z - tw.at.z)) <= r) m.set(g.defs[u.kind].short, (m.get(g.defs[u.kind].short) ?? 0) + 1);
        return [...m].map(([k, n]) => `${k}${n}`).join(' ') || '-';
      };
      console.log(`[DUMP]  半径${r}: 自軍[${near('p')}] 敵[${near('e')}]`);
    }
  }
}

if (process.env.STAT) {
  const mine = g.units.filter((u) => u.side === 'p' && u.hp > 0);
  const fuelLow = mine.filter((u) => u.fuel < g.defs[u.kind].move).length;
  const fuelZero = mine.filter((u) => u.fuel <= 0).length;
  const ammoOut = mine.filter((u) => { const gs = g.defs[u.kind].weapons.filter((w) => w.ammo >= 0); return gs.length > 0 && gs.every((w) => (u.ammo[w.name] ?? 0) <= 0); }).length;
  const onTown = mine.filter((u) => g.towns.some((t) => t.owner === 'p' && t.at.x === u.x && t.at.y === u.y && t.at.z === u.z)).length;
  const ecap = g.towns.find((t) => t.capital === 'e');
  if (ecap) {
    const ds = mine.filter((u) => g.defs[u.kind].weapons.length > 0).map((u) => Math.max(Math.abs(u.x - ecap.at.x), Math.abs(u.y - ecap.at.y), Math.abs(u.z - ecap.at.z))).sort((a, b) => a - b);
    console.log(`[STAT] 敵首都までの距離: 最短${ds[0]} 上位10%=${ds[Math.floor(ds.length * 0.1)]} 中央値=${ds[Math.floor(ds.length / 2)]} 最長${ds[ds.length - 1]}`);
  }
  console.log(`[STAT] 自軍${mine.length}体: 燃料が1回分未満${fuelLow} 燃料で0${fuelZero} 弾切れ${ammoOut} 自軍townの上${onTown} 補給設定=${g.settings.supply}`);
}
