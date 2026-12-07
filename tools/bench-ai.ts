/**
 * AI 同士の対戦(ベンチマーク)。ブラウザなしで、CPU対CPUの観戦と同じ手順を進める。
 *
 * 使い方(リポジトリのルートで):
 *   npx vite-node tools/bench-ai.ts <先手AI> <後手AI> <ターン数> <思考時間ms>
 *   例: npx vite-node tools/bench-ai.ts claude latest 12 60000
 *
 * AI は latest / claude。先手が有利なので、比べるときは先手と後手を入れ替えて、両方走らせること。
 * ターンが進むほど、claude は時間がかかる(候補案ごとに、敵の応手まで進めるため)。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHexmap } from '../src/game/data';
import * as claude from '../src/game/ai/claude/planner';
import * as latest from '../src/game/ai/latest/planner';
import { settleCaptures } from '../src/game/rules';
import { createGame } from '../src/game/state';
import { getTheme } from '../src/game/themes';
import { beginCpuTurn, finishEnemyTurn } from '../src/game/turn';
import { DEFAULT_SETTINGS } from '../src/game/types';

const [aiP = 'claude', aiE = 'latest', capArg = '6', budgetArg = '20000'] = process.argv.slice(2);
const cap = Number(capArg);
const budgetMs = Number(budgetArg);
for (const id of [aiP, aiE]) if (id !== 'latest' && id !== 'claude') throw new Error(`未対応のAI: ${id}(latest / claude)`);

const map = parseHexmap(JSON.parse(readFileSync(resolve(process.cwd(), 'public/default.hexmap'), 'utf8')));
const g = createGame(getTheme('modern').defs, map, { ...DEFAULT_SETTINGS });

function play(ai: string, side: 'p' | 'e'): { ms: number; note: string } {
  const t0 = Date.now();
  if (ai === 'claude') {
    const r = claude.playTurn(g, side, { budgetMs, personality: claude.PERSONALITIES.balanced });
    return { ms: Date.now() - t0, note: r.summary.find((s) => s.startsWith('試した案'))?.replace('試した案: ', '') ?? '' };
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
  console.log(`T${g.turn - 1}: ${a.ms}ms/${b.ms}ms  ユニット ${count('p')}-${count('e')}  戦力 ${material('p')}-${material('e')}  town ${towns('p')}-${towns('e')}${a.note ? '  先手案: ' + a.note : ''}${b.note ? '  後手案: ' + b.note : ''}`);
}
if (g.over) console.log(`決着: ${g.message}`);
else console.log(`(打ち切り) town ${towns('p')}-${towns('e')} → ${towns('p') > towns('e') ? '先手' : towns('e') > towns('p') ? '後手' : '引き分け'}が優勢`);
