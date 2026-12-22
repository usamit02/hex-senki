import { fromOffset, key } from './hex';
import { parseHexmap } from './data';
import type { Game, GameSettings, MapData, Side, Unit } from './types';

/**
 * 進行セーブ。localStorage に最大16件まで保存する。
 * 保存するのは設定・ターン・資金・ユニット配置(HP/残弾/燃料)・town所有と、
 * セーブしたときのマップの識別情報(ファイル名とフィンガープリント)だけ。
 * マップ本体は保存しない。ロード時は、同じマップが読み込み済みならそのまま、
 * default マップなら再取得し、それ以外はファイル選択ダイアログで
 * そのマップの .hexmap ファイルを選んでもらう(main.ts の ensureSaveMap)。
 */

export const MAX_SAVES = 16;
const STORAGE_KEY = 'hexsenki.saves.v1';

export interface SaveData {
  version: 1;
  settings: GameSettings;
  turn: number;
  gold: Record<Side, number>;
  units: Array<{
    side: Side;
    kind: string;
    col: number;
    row: number;
    hp: number;
    ammo: Record<string, number>;
    fuel: number;
    moved: boolean;
    acted: boolean;
    carriedBy?: number | null;
    boardedTurn?: number;
  }>;
  towns: Array<{ hexId: number; owner: Side | null }>;
  airports?: Array<{ hexId: number; owner: Side | null }>;
  ports?: Array<{ hexId: number; owner: Side | null }>;
  /** セーブしたときのマップのフィンガープリント(fingerprintMap)。旧セーブには無い */
  mapFp?: string;
  /** セーブしたときのマップのファイル名(ダイアログで選んでもらう際の案内用) */
  mapFile?: string;
  /** マップ名(表示用) */
  mapName?: string;
  /** 旧方式(マップ本体を localStorage に保存していた頃)の参照。読み込み時の移行用に残す */
  mapKey?: string;
  /** プレイヤー側の師団指定。unit は保存時の units 配列(生存ユニットのみ)のインデックス。-1 は師団長未指定 */
  delegations?: Array<{ unit: number; objectiveKey: string }>;
  /** 師団長の声(師団パネルで選択)。未保存なら設定画面の値を使う */
  allySpeaker?: number;
  /** BGM設定(音量と差し替え曲の参照。曲本体は IndexedDB に保存) */
  bgm?: { volume: number; p?: { key: string; name: string }; e?: { key: string; name: string } };
}

export interface SaveEntry {
  savedAt: number;
  label: string;
  data: SaveData;
}

export function listSaves(): SaveEntry[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as SaveEntry[];
    return Array.isArray(parsed) ? parsed.filter((e) => e && e.data && e.data.version === 1) : [];
  } catch {
    return [];
  }
}

function writeSaves(entries: SaveEntry[]): void {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
}

/** 現在のゲームからセーブデータを作る */
export function makeSaveData(g: Game): SaveData {
  const tileByCube = new Map<string, { col: number; row: number }>();
  for (const t of g.tiles.values()) tileByCube.set(key(t), t);
  const aliveUnits = g.units.filter((u) => u.hp > 0);
  const indexOf = new Map(aliveUnits.map((u, i) => [u, i] as const));
  return {
    version: 1,
    settings: { ...g.settings },
    turn: g.turn,
    gold: { ...g.gold },
    units: aliveUnits
      .map((u) => {
        const t = tileByCube.get(key(u));
        return {
          side: u.side,
          kind: u.kind,
          col: t?.col ?? 0,
          row: t?.row ?? 0,
          hp: u.hp,
          ammo: { ...u.ammo },
          fuel: u.fuel,
          moved: u.moved,
          acted: u.acted,
          carriedBy: u.carriedBy ? (indexOf.get(u.carriedBy) ?? null) : null,
          boardedTurn: u.boardedTurn,
        };
      }),
    towns: g.towns.map((t) => ({ hexId: t.hexId, owner: t.owner })),
    airports: g.airports.map((a) => ({ hexId: a.hexId, owner: a.owner })),
    ports: g.ports.map((a) => ({ hexId: a.hexId, owner: a.owner })),
    delegations: (g.delegations ?? []).map((d) => {
      const u = d.unit >= 0 ? g.units[d.unit] : undefined;
      return { unit: u && u.hp > 0 ? (indexOf.get(u) ?? -1) : -1, objectiveKey: d.objectiveKey };
    }),
    allySpeaker: g.allySpeaker,
  };
}

const MAP_KEY_PREFIX = 'hexsenki.map.';

/** マップ内容のフィンガープリント(同一マップなら同じキーになる) */
function mapFingerprint(json: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < json.length; i++) {
    h ^= json.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${json.length.toString(36)}-${(h >>> 0).toString(36)}`;
}

/**
 * マップのフィンガープリントを計算する。fill ヘックスは読み込み時に補完されるため
 * 除いて判定する(fill 入りのファイルと省略したファイルが同じマップとして一致する)
 */
export function fingerprintMap(map: MapData): string {
  const slim = { ...map, hexes: map.hexes.filter((h) => h.terrain !== 'fill') };
  return mapFingerprint(JSON.stringify(slim));
}

/** 旧方式で保存したマップ本体を読み戻す。無ければ null */
export function loadStoredMap(fp: string): MapData | null {
  try {
    const raw = localStorage.getItem(MAP_KEY_PREFIX + fp);
    if (!raw) return null;
    return parseHexmap(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

/** どのセーブからも参照されていないマップデータを削除する */
function pruneStoredMaps(): void {
  try {
    const used = new Set(listSaves().map((e) => e.data.mapKey).filter(Boolean));
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && k.startsWith(MAP_KEY_PREFIX) && !used.has(k.slice(MAP_KEY_PREFIX.length))) {
        localStorage.removeItem(k);
      }
    }
  } catch {
    // 整理できなくても本処理は続行する
  }
}

/** セーブを追加する。16件を超える場合は false。map を渡すと、そのマップの識別情報(指紋・名前・ファイル名)だけをセーブに残す */
export function addSave(g: Game, label: string, map?: MapData, mapFile?: string, bgm?: SaveData['bgm']): boolean {
  const entries = listSaves();
  if (entries.length >= MAX_SAVES) return false;
  const data = makeSaveData(g);
  if (map) {
    data.mapFp = fingerprintMap(map);
    data.mapName = map.name;
    data.mapFile = mapFile;
  }
  if (bgm) data.bgm = bgm;
  entries.push({ savedAt: Date.now(), label, data });
  writeSaves(entries);
  pruneStoredMaps();
  return true;
}

export function deleteSave(index: number): void {
  const entries = listSaves();
  entries.splice(index, 1);
  writeSaves(entries);
  pruneStoredMaps();
}

/** セーブデータをゲームへ反映する(createGame 直後のゲームに呼ぶ) */
export function applySave(g: Game, data: SaveData): void {
  g.turn = data.turn;
  g.gold = { ...data.gold };
  const units: Unit[] = [];
  for (const su of data.units) {
    const def = g.defs[su.kind];
    if (!def) continue;
    const c = fromOffset(su.col, su.row);
    const t = g.tiles.get(key(c));
    if (!t || t.terrain === 'fill') continue;
    units.push({
      x: c.x, y: c.y, z: c.z,
      side: su.side, kind: su.kind, hp: Math.min(su.hp, def.hp),
      ammo: { ...su.ammo }, fuel: Math.min(su.fuel, def.fuel),
      moved: su.moved, acted: su.acted, carriedBy: null, boardedTurn: su.boardedTurn, from: null,
    });
  }
  g.units = units;
  // 搭乗関係を復元する(保存時のユニット配列のインデックスで結ぶ)
  units.forEach((u, i) => {
    const ci = data.units[i]?.carriedBy;
    if (ci !== null && ci !== undefined && units[ci]) u.carriedBy = units[ci];
  });
  for (const st of data.towns) {
    const town = g.towns.find((t) => t.hexId === st.hexId);
    if (town) {
      town.owner = st.owner;
      const tile = g.tilesById.get(st.hexId);
      if (tile?.city) tile.city.owner = st.owner;
    }
  }
  for (const sa of data.airports ?? []) {
    const airport = g.airports.find((a) => a.hexId === sa.hexId);
    if (airport) airport.owner = sa.owner;
  }
  for (const sa of data.ports ?? []) {
    const port = g.ports.find((a) => a.hexId === sa.hexId);
    if (port) port.owner = sa.owner;
  }
  // 師団指定を復元する(保存時の units は生存ユニットのみで、復元後も同じ並びになる)
  g.delegations = (data.delegations ?? []).map((d) => ({
    unit: d.unit >= 0 && units[d.unit] ? d.unit : -1,
    objectiveKey: d.objectiveKey,
  }));
  g.allySpeaker = data.allySpeaker;
  g.selected = null;
  g.selectedHex = null;
  g.reach = null;
  g.message = `セーブデータを読み込みました(ターン ${g.turn})。`;
}
