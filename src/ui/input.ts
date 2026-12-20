import { distance, key, neighbors } from '../game/hex';
import { attack, boardUnit, canBoard, cargoList, confirmUnit, disembarkActionable, disembarkUnit, inRange, moveCostOf, moveUnit, reachable, resupplyFromAdjacentSupply, resupplyNeighborsOfSupply, undoMove } from '../game/rules';
import { income, linesAt, producibleHexKeys, tileAt, townAt, townIncome, unitAt } from '../game/state';
import { TERRAINS } from '../game/terrain';
import { getTheme } from '../game/themes';
import type { Cube, Game, Tile, Unit } from '../game/types';

export interface InputDeps {
  getGame(): Game;
  refresh(): void;
  /** プレイヤー攻撃の横取り(戦闘シーン確認ポップアップ等)。true を返したら通常の即時攻撃はしない */
  onAttackRequest?: (attacker: Unit, defender: Unit) => boolean;
  /**
   * 降車候補が複数あるとき(または移動と競合するとき)の選択メニュー。
   * true を返したらメニューを出したものとして通常処理はしない
   */
  onDisembarkRequest?: (
    carrier: Unit, tile: Tile, candidates: Unit[], canMoveHere: boolean,
    screen: { x: number; y: number },
  ) => boolean;
  /** 行動可能な搭載ユニットがいる輸送ユニット選択時の選択メニュー */
  onSelectCarrierRequest?: (
    carrier: Unit, cargo: Unit[], screen: { x: number; y: number },
  ) => boolean;
}

/** 左クリックのゲーム操作(Phaser 側から呼ぶ) */
export function handleHexClick(
  { getGame, refresh, onAttackRequest, onDisembarkRequest, onSelectCarrierRequest }: InputDeps,
  h: Cube,
  screen: { x: number; y: number } = { x: 0, y: 0 },
): void {
  const g = getGame();
  if (g.over || g.busy) return;
  const t = tileAt(g, h);
  if (!t) {
    g.selected = null;
    g.selectedHex = null;
    g.reach = null;
    refresh();
    return;
  }
  if (t.terrain === 'fill') {
    // fill(埋め草)はマップ外と同じ扱い: 選択しない
    g.selected = null;
    g.selectedHex = null;
    g.reach = null;
    refresh();
    return;
  }
  // ユニットの有無によらず、クリックしたヘックスを選択状態にする
  g.selectedHex = t;

  const u = unitAt(g, t);
  const sel = g.selected;
  if (sel) {
    if (u === sel && !sel.acted) {
      confirmUnit(g, sel);
      g.selected = null;
      g.reach = null;
      refresh();
      return;
    }
    if (u && u.side === 'e' && !sel.acted && inRange(g, sel, u)) {
      if (onAttackRequest?.(sel, u)) return;
      attack(g, sel, u);
      g.selected = null;
      g.reach = null;
      refresh();
      return;
    }
    // 降車: 輸送ユニットを選択中に隣の空きヘックスをクリックしたら搭載ユニットを降ろす。
    // 候補が複数ある場合や、輸送側の移動と競合する場合は選択メニューを出す
    // (競合しない場合はメニューなしで即降車)
    if (!u && distance(sel, t) === 1) {
      const candidates = cargoList(g, sel).filter((c) => moveCostOf(g, c, t) < Infinity);
      const canMoveHere = !!g.reach?.has(key(t)) && !sel.moved;
      if (candidates.length > 0 && (candidates.length > 1 || canMoveHere)) {
        if (onDisembarkRequest?.(sel, t, candidates, canMoveHere, screen)) return;
      } else if (candidates.length === 1) {
        const cargo = candidates[0];
        const actionable = disembarkActionable(g, sel, cargo);
        if (disembarkUnit(g, sel, t, cargo)) {
          if (actionable) {
            // 降車後に行動できる場合はそのユニットを選択して移動範囲を出す
            g.selected = cargo;
            g.reach = reachable(g, cargo);
          } else if (cargoList(g, sel).length > 0) {
            // まだ搭載ユニットが残っていれば輸送側の選択を維持して続けて降ろせるようにする
            g.reach = sel.moved ? null : reachable(g, sel);
          } else {
            g.selected = null;
            g.reach = null;
          }
          refresh();
          return;
        }
      }
    }
    // 空母等の発艦: 前ターンから搭載し行動可能な搭載ユニットは、輸送側の行動前でも
    // 搭載ユニットの移動範囲内のヘックスへ直接降車(発艦)できる
    if (!u && distance(sel, t) > 1) {
      const launchable = cargoList(g, sel).filter((c) => disembarkActionable(g, sel, c)
        && reachable(g, c).has(key(t)));
      if (launchable.length > 0 && onDisembarkRequest?.(sel, t, launchable, !!g.reach?.has(key(t)) && !sel.moved, screen)) return;
    }
    if (!u && sel.carriedBy && g.reach?.has(key(t))) {
      const carrier = sel.carriedBy;
      if (disembarkUnit(g, carrier, t, sel)) {
        if (distance(carrier, t) > 1) sel.moved = true;
        g.reach = sel.moved ? null : reachable(g, sel);
      }
      refresh();
      return;
    }
    if (!u && g.reach?.has(key(t)) && !sel.moved) {
      moveUnit(g, sel, t, g.reach?.get(key(t)) ?? 0);
      g.reach = null;
      refresh();
      return;
    }
    // 搭乗: ユニットを選択中に味方の輸送ユニットをクリックしたら搭乗する。
    // 輸送側の行動前後は問わないが、輸送ユニットのヘックスかその隣接ヘックスまで
    // 移動範囲で届くことが条件(艦船は水上にいるため、陸の車両は海岸から直接乗り込む)
    if (u && u.side === 'p' && canBoard(g, sel, u)) {
      // 輸送ユニットを一時的に盤面から外して到達コストを測る
      const idx = g.units.indexOf(u);
      g.units.splice(idx, 1);
      const reach = reachable(g, sel);
      g.units.splice(idx, 0, u);
      let cost = reach.get(key(t));
      for (const n of neighbors(t)) {
        const c = reach.get(key(n));
        if (c !== undefined && (cost === undefined || c < cost)) cost = c;
      }
      if (cost !== undefined) {
        boardUnit(g, sel, u, cost);
        g.selected = null;
        g.reach = null;
        refresh();
        return;
      }
    }
  }

  // 搭載ユニットがいる輸送ユニットは、移動・行動済みでも降車のために選択できる
  if (u && u.side === 'p' && !u.acted && cargoList(g, u).some((c) => disembarkActionable(g, u, c))) {
    const cargo = cargoList(g, u).filter((c) => disembarkActionable(g, u, c));
    if (onSelectCarrierRequest?.(u, cargo, screen)) return;
  }
  if (u && u.side === 'p' && (!(u.moved && u.acted) || cargoList(g, u).length > 0)) {
    resupplyFromAdjacentSupply(g, u); // 移動前: 補給ユニットに隣接していれば残弾回復
    resupplyNeighborsOfSupply(g, u); // 自分が補給ユニットなら、隣接する全ての自軍ユニットへ補給する
    g.selected = u;
    g.reach = u.moved ? null : reachable(g, u);
    g.message = u.moved && u.acted
      ? `${g.defs[u.kind].name}を選択。隣の空きマスをクリックすると搭載ユニットを降車できます。`
      : `${g.defs[u.kind].name}を選択。移動先か攻撃対象をクリック。もう一度クリックすると行動を確定。`;
  } else {
    g.selected = null;
    g.reach = null;
  }
  refresh();
}

export function undoSelectedMove({ getGame, refresh }: InputDeps): boolean {
  const g = getGame();
  const s = g.selected;
  if (!s || !s.moved || s.acted || !s.from) return false;
  undoMove(g, s);
  g.reach = reachable(g, s);
  refresh();
  return true;
}

export function confirmSelected({ getGame, refresh }: InputDeps): boolean {
  const g = getGame();
  const s = g.selected;
  if (!s || s.acted) return false;
  confirmUnit(g, s);
  g.selected = null;
  g.reach = null;
  refresh();
  return true;
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const ownerName = (o: 'p' | 'e' | null): string => (o === 'p' ? 'あなた' : o === 'e' ? '敵' : '未占領');

/** 右クリックで表示するヘックス情報(都市・部隊・地形・道路河川・生産可否) */
export function describeHex(g: Game, t: Tile): string {
  const lines: string[] = [];
  const town = townAt(g, t);
  if (town) {
    lines.push(`<strong>🏙 ${esc(town.name)}${town.capital ? '(首都)' : ''}</strong>`);
    lines.push(`人口: ${town.population.toLocaleString('ja-JP')}人 / 占領: ${ownerName(town.owner)}`);
    lines.push(`収入: +${townIncome(town.population, g.incomeMedianPop)}/ターン(占領時)`);
    lines.push('占領できるのは占領可能なユニットのみ');
  }
  const u = unitAt(g, t);
  const terrain = TERRAINS[t.terrain];
  lines.push(`地形: ${terrain.label}(地上の移動コスト ${terrain.moveCost === Infinity ? '通行不可' : terrain.moveCost} / 地上の防御 +${terrain.defense}、航空は地形無視)`);
  const airport = g.airports.find((a) => a.hexId === t.id);
  if (airport) lines.push(`空港「${airport.name}」: 所有 ${airport.owner === 'p' ? '味方' : airport.owner === 'e' ? '敵' : 'なし'}。戦闘機の生産・補充・補給が可能(ヘリも可)${town ? '(townと同一ヘックスのため空港としては扱わない)' : ''}`);
  if (t.hasRoad && t.hasRiver) lines.push('橋: 道路と河川が重なるため移動コスト1');
  else if (t.hasRoad) lines.push('道路あり: 移動コスト1');
  else if (t.hasRiver) lines.push('河川あり: 地上は移動不可(コスト255)');
  lines.push(`座標: col ${t.col} / row ${t.row} / ヘックス #${t.id}`);
  if (!town && t.city) {
    lines.push(`拠点: ${t.city.capital ? '城(首都)' : '村'} / 所有: ${ownerName(t.city.owner)}`);
  }
  for (const l of linesAt(g, t)) {
    lines.push(`${l.kind === 'road' ? '道路' : '河川'}: ${esc(l.name)}`);
  }
  if (!u && producibleHexKeys(g, 'p').has(key(t))) {
    lines.push('<strong>生産可能ヘックス</strong>(下のメニューから生産)');
  }
  return lines.join('<br>');
}

/** 収入表: 占領済みの市町村を人口の多い順に、人口と収入額つきで一覧にする */
export function describeIncome(g: Game): string {
  const rows = g.towns
    .filter((t) => t.owner === 'p')
    .sort((a, b) => b.population - a.population)
    .map((t) => `<tr><td>${esc(t.name)}${t.capital ? '(首都)' : ''}</td><td class="num">${t.population.toLocaleString('ja-JP')}</td><td class="num">+${townIncome(t.population, g.incomeMedianPop)}</td></tr>`);
  if (rows.length === 0) return '<b>収入表</b><br>占領済みの市町村がありません。';
  return `<b>収入表(占領済み市町村)</b><table class="income-table"><tr><th>市町村</th><th>人口</th><th>収入</th></tr>${rows.join('')}<tr><th>合計</th><th></th><th class="num">+${income(g, 'p')}</th></tr></table>`;
}

/** ユニット情報の簡易表示(ホバーチップ用)。例: 燃料10/40武装2/5,10/10 */
export function describeUnitCompact(g: Game, u: Unit): string {
  const def = g.defs[u.kind];
  let s = `燃料${u.fuel}/${def.fuel}`;
  if (def.weapons.length > 0) {
    const parts = def.weapons.map((w) =>
      !g.settings.supply || w.ammo < 0 ? '∞' : `${u.ammo[w.name] ?? 0}/${w.ammo}`);
    s += `武装${parts.join(',')}`;
  }
  const cargos = cargoList(g, u);
  if (cargos.length > 0) {
    // 同じ種はまとめて「戦車×2・歩兵×6」の形にする
    const counts = new Map<string, number>();
    for (const c of cargos) {
      const label = g.defs[c.kind].name + (disembarkActionable(g, u, c) ? '(行動可)' : '');
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const parts = [...counts.entries()].map(([label, n]) =>
      n > 1 ? `${label}×${n}` : label);
    s += ` 搭載:${parts.join('・')}`;
  }
  return s;
}

/** ユニット情報(左ペイン表示用)。武装と残弾も出す */
export function describeUnit(g: Game, u: Unit): string {
  const cargos = cargoList(g, u);
  const extra: string[] = [];
  if (u.carriedBy) extra.push(`${g.defs[u.carriedBy.kind].name}に搭乗中`);
  {
    const def = g.defs[u.kind];
    const inExtra = (c: Unit): boolean =>
      !!def.transports && def.transports.categories.includes(g.defs[c.kind].category);
    const slotLine = (label: string, capacity: number, list: Unit[]): string =>
      `${label} ${list.length}/${capacity}${list.length > 0 ? `: ${list.map((c) => `${g.defs[c.kind].name}(HP${c.hp}${disembarkActionable(g, u, c) ? '・行動可' : ''})`).join('・')}` : ''}`;
    const slots: string[] = [];
    if (def.transports) slots.push(slotLine('指定兵科枠', def.transports.capacity, cargos.filter(inExtra)));
    if (def.transport) slots.push(slotLine('歩兵枠', def.transport, cargos.filter((c) => !inExtra(c))));
    if (slots.length > 0) {
      extra.push(`搭載状況: ${slots.join(' / ')}`);
      extra.push(`搭載は搭載したいユニットでこのユニットをクリック、降車は隣の空きマスをクリック${def.transportPortOnly ? '(乗降は港のみ)' : ''}`);
    }
  }
  const def = g.defs[u.kind];
  const t = tileAt(g, u);
  const theme = getTheme(g.settings.theme);
  const lines = [
    `<b>${def.name}</b>(${u.side === 'p' ? '味方' : '敵'})`,
    `HP ${u.hp}/${def.hp} / 移動 ${def.move} / 防御 ${def.defense} / 燃料 ${u.fuel}/${def.fuel} / ${def.domain === 'air' ? '航空' : '地上'}`,
    `位置: col ${t?.col ?? '?'} / row ${t?.row ?? '?'}(${t ? theme.terrainLabels[t.terrain] : '?'})`,
    `状態: ${u.acted ? '行動済み' : u.moved ? '移動済み(攻撃・確定が可能)' : '未行動'}`,
  ];
  for (const e of extra) lines.push(e);
  if (def.canCapture) lines.push('このユニットは town を占領できます。');
  if (def.isSupply) lines.push('補給ユニット: 隣接する味方の残弾・燃料を回復します。');
  if (def.weapons.length === 0) {
    lines.push('武装なし(攻撃できません)');
  } else {
    for (const w of def.weapons) {
      const ammo = !g.settings.supply || w.ammo < 0 ? '∞' : `${u.ammo[w.name] ?? 0}/${w.ammo}`;
      lines.push(`武装: ${w.name}(威力${w.power} 射程${w.minRange}〜${w.range} 残弾${ammo})`);
    }
  }
  return lines.join('<br>');
}
