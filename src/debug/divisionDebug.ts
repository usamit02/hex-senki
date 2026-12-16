/**
* 師団編成の可視化。
* ローカル実行(localhost)でのみ有効。削除するときはこのフォルダと、
* 各ファイルで「DEBUG(削除予定)」と印を付けた箇所を消すだけでよい。
* AI 側(latest/planner.ts)が師団編成直後に JSON 化可能な情報を送り、
* メインスレッドが盤面ラベルと状況表下の一覧へ表示する。
*/
import type { Cube, Game, Side, Unit} from '../game/types';

export interface DivisionDebugUnit {
/** セーブ形式 units 配列(生存ユニットのみ)のインデックス */
index: number;
kindName: string;
hp: number;
/** 現在ヘックスの脅威評価 threatAt */
threat: number;
}

export interface DivisionDebugInfo {
side: Side;
turn: number;
/** 行動順モード(priority / division / division-rev) */
mode: string;
phase: string | null;
ahead: boolean | null;
divisions: Array<{
id: number;
objectiveKind: 'capture' | 'defend';
objectiveName: string;
objectiveValue: number;
/** 敵が目標へ到達する実移動コスト */
enemyCost: number;
objectiveAt: Cube;
personalityName: string;
deficits: string[];
units: DivisionDebugUnit[];
}>;
/** 占領部隊の割り当て(師団外)。divId は護衛師団の番号 */
occupation: Array<{
unit: DivisionDebugUnit;
objectiveName: string;
objectiveAt: Cube;
divId: number | null;
}>;
/** 師団にも占領割り当てにも入っていない自軍ユニット */
unassigned: DivisionDebugUnit[];
}

/** ローカル実行か(デバッグ表示はこの場合のみ) */
export function isLocalDebug(): boolean {
const h = window.location.hostname;
return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

let latest: DivisionDebugInfo | null = null;
const labelOf = new Map<Unit, string>();

/** AI から届いた師団情報を保持し、盤面ラベル用にユニットへ対応付ける */
export function setDivisionDebug(g: Game, info: DivisionDebugInfo): void {
latest = info;
labelOf.clear();
const alive = g.units.filter((u) => u.hp > 0);
for (const d of info.divisions) {
for (const u of d.units) {
const unit = alive[u.index];
if (unit) labelOf.set(unit, `D${d.id}`);
}
}
for (const o of info.occupation) {
const unit = alive[o.unit.index];
if (unit) labelOf.set(unit, o.divId === null? '占': `占${o.divId}`);
}
renderDivisionDebugTable();
}

/** 盤面ラベル(ユニット右上)。対象外は null */
export function divisionLabel(u: Unit): string | null {
return labelOf.get(u)?? null;
}

/** 目標ヘックス右上のラベル一覧(占領目標は占x、防衛目標はDx) */
export function divisionHexLabels(): Array<{ at: Cube; text: string}> {
if (!latest) return [];
const byKey = new Map<string, { at: Cube; texts: string[]}>();
const add = (at: Cube, text: string): void => {
const k = `${at.x},${at.y},${at.z}`;
const e = byKey.get(k)?? { at, texts: []};
if (!e.texts.includes(text)) e.texts.push(text);
byKey.set(k, e);
};
for (const o of latest.occupation) {
add(o.objectiveAt, o.divId === null? '占': `占${o.divId}`);
}
for (const d of latest.divisions) {
// 占領目標は占x表示を優先し、同じ番号のDxは重ねない
const k = `${d.objectiveAt.x},${d.objectiveAt.y},${d.objectiveAt.z}`;
if (byKey.get(k)?.texts.includes(`占${d.id}`)) continue;
add(d.objectiveAt, `D${d.id}`);
}
return [...byKey.values()].map((e) => ({ at: e.at, text: e.texts.join('・')}));
}

const esc = (s: string): string =>
s.replace(/[&<>\"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'})[c]!);

function unitText(u: DivisionDebugUnit): string {
const lethal = u.threat >= u.hp? '⚠': '';
return `${esc(u.kindName)} HP${u.hp} 脅威${u.threat}${lethal}`;
}

/** 状況表の下に師団一覧表を出す(要素が無ければ作る) */
export function renderDivisionDebugTable(): void {
if (!isLocalDebug()) return;
const situation = document.getElementById('situation');
if (!situation) return;
let box = document.getElementById('division-debug');
if (!box) {
box = document.createElement('div');
box.id = 'division-debug';
situation.after(box);
}
if (!latest) {
box.innerHTML = '<h2>師団一覧(デバッグ)</h2><p class="note">AI思考後に表示</p>';
return;
}
const info = latest;
const rows = info.divisions.map((d) => {
const deficits = d.deficits.length? `<br>不足: ${d.deficits.map(esc).join('、')}`: '';
const units = d.units.map(unitText).join('<br>') || '(なし)';
return `<tr><th>D${d.id}</th><td>${d.objectiveKind === 'capture'? '占領': '防衛'}: ${esc(d.objectiveName)}` +
` (価値${Math.round(d.objectiveValue)} / 敵到達コスト${Number.isFinite(d.enemyCost)? Math.round(d.enemyCost): '∞'})` +
`<br>師団長性格: ${esc(d.personalityName)}${deficits}</td><td>${units}</td></tr>`;
}).join('');
const occ = info.occupation.map((o) =>
`<tr><th>${o.divId === null? '占': `占${o.divId}`}</th><td>占領: ${esc(o.objectiveName)}</td><td>${unitText(o.unit)}</td></tr>`).join('');
const unassigned = info.unassigned.length
? `<tr><th>-</th><td>未所属</td><td>${info.unassigned.map(unitText).join('<br>')}</td></tr>`: '';
box.innerHTML =
`<h2>師団一覧(デバッグ)</h2>` +
`<p class="note">${info.side === 'e'? '敵': '味方'} T${info.turn} / 順序 ${esc(info.mode)}` +
` / 局面 ${info.phase?? '-'} / 優位 ${info.ahead === null? '-': info.ahead? 'あり': 'なし'}` +
`<br>⚠は脅威≧残HP(その場では次ターン全滅見込み)</p>` +
`<table>${rows}${occ}${unassigned}</table>`;
}
