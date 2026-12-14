import type { HexMapData, MapConfig, MapData, Side, ThemeId, UnitDefs } from './types';
import { MAX_MAP_COLS, MAX_MAP_ROWS } from './types';
import { validateUnitDefs } from './validate';

const base = import.meta.env.BASE_URL;

/** 起動時に自動で読み込む既定マップ(public/ に置く)。.hexmap 形式(地形+初期配置・首都を1ファイルに統合した JSON) */
export const DEFAULT_HEXMAP_FILE = 'default.hexmap';

async function fetchJson<T>(file: string): Promise<T> {
  const res = await fetch(`${base}${file}`);
  if (!res.ok) throw new Error(`${file} を読み込めません (${res.status})`);
  return (await res.json()) as T;
}

export async function loadUnitDefs(): Promise<UnitDefs> {
  const defs = await fetchJson<UnitDefs>('units.json');
  validateUnitDefs(defs);
  return defs;
}

/**
 * テーマ別ユニット定義を public/units.json から読む(エンドユーザーが別ツールで編集する想定)。
 * 形式: { "modern": {…}, "fantasy": {…}, "sengoku": {…}, "robot": {…} }
 * 旧形式(テーマキーの無い単一の定義集)は modern の定義として扱う。
 * ファイルが無い/壊れている場合は空を返し、呼び出し側が themes.ts の組み込み定義にフォールバックする。
 */
export async function loadThemeUnitDefs(): Promise<Partial<Record<ThemeId, UnitDefs>>> {
  try {
    const raw = await fetchJson<Record<string, unknown>>('units.json');
    const out: Partial<Record<ThemeId, UnitDefs>> = {};
    const themeIds: ThemeId[] = ['modern', 'fantasy', 'sengoku', 'robot'];
    const hasThemeKeys = themeIds.some((id) => raw[id] && typeof raw[id] === 'object');
    if (hasThemeKeys) {
      for (const id of themeIds) {
        const defs = raw[id] as UnitDefs | undefined;
        if (defs) {
          validateUnitDefs(defs);
          out[id] = defs;
        }
      }
    } else {
      const defs = raw as unknown as UnitDefs;
      validateUnitDefs(defs);
      out.modern = defs;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * データの無いマスを fill ヘックスとして補完する(.hexmap 側で fill を省略できるように)。
 * id は既存と重ならないよう最大値の続きから振る。center 座標は既存ヘックスの
 * 隣接間隔から外挿する(ゲーム内では geo は未使用なので近似でよい)
 */
function complementFillHexes(hexes: HexMapData['hexes']): HexMapData['hexes'] {
  const present = new Set(hexes.map((h) => `${h.col},${h.row}`));
  if (present.size >= MAX_MAP_COLS * MAX_MAP_ROWS) return hexes;
  let colStep = 4330;
  let rowStep = 5000;
  const byPos = new Map(hexes.map((h) => [`${h.col},${h.row}`, h] as const));
  for (const h of hexes) {
    const right = byPos.get(`${h.col + 1},${h.row}`);
    if (right) colStep = Math.abs(right.center_x - h.center_x) || colStep;
    const below = byPos.get(`${h.col},${h.row + 1}`);
    if (below) rowStep = Math.abs(h.center_y - below.center_y) || rowStep;
  }
  const ref = hexes[0];
  const baseX = ref.center_x - ref.col * colStep;
  const baseY = ref.center_y + ref.row * rowStep + (ref.col % 2 !== 0 ? rowStep / 2 : 0);
  let nextId = Math.max(...hexes.map((h) => h.id), 0) + 1;
  const out = [...hexes];
  for (let row = 0; row < MAX_MAP_ROWS; row++) {
    for (let col = 0; col < MAX_MAP_COLS; col++) {
      if (present.has(`${col},${row}`)) continue;
      out.push({
        id: nextId++,
        col,
        row,
        center_x: baseX + col * colStep,
        center_y: baseY - row * rowStep - (col % 2 !== 0 ? rowStep / 2 : 0),
        terrain: 'fill',
        road_score: 0,
        river_score: 0,
      });
    }
  }
  return out;
}

/**
 * .hexmap 形式(地形データとマップ設定を1つの JSON に統合したもの)を MapData へ変換する。
 * 首都指定は citys が正式形だが、cities に { p, e } の形で書かれたファイルも受け付ける
 */
export function parseHexmap(raw: unknown): MapData {
  const obj = (raw ?? {}) as MapConfig & HexMapData & { cities?: unknown };
  if (!Array.isArray(obj.hexes) || obj.hexes.length === 0) {
    throw new Error('.hexmap: hexes が空です');
  }
  const hexes = complementFillHexes(obj.hexes);
  const rawCities: unknown = obj.cities;
  const citys = obj.citys
    ?? (rawCities && typeof rawCities === 'object' && !Array.isArray(rawCities)
      ? (rawCities as Partial<Record<Side, string>>)
      : undefined);
  return {
    ...obj,
    citys,
    cities: Array.isArray(rawCities) ? rawCities : [],
    hexes,
    roads: obj.roads ?? [],
    rivers: obj.rivers ?? [],
    towns: obj.towns ?? [],
    airports: obj.airports ?? [],
    ports: obj.ports ?? [],
  };
}

/** 起動時に自動で読み込む既定マップ(public/default.hexmap) */
export async function loadMap(): Promise<MapData> {
  return parseHexmap(await fetchJson<unknown>(DEFAULT_HEXMAP_FILE));
}

/** public/ 以下の .hexmap をパス指定で読む(例: 'map/foo.hexmap') */
export async function loadMapFile(path: string): Promise<MapData> {
  return parseHexmap(await fetchJson<unknown>(path));
}

/** public/map/ に置かれた .hexmap のファイル名一覧(index.json はビルド/開発サーバーが自動生成する) */
export async function listMapFiles(): Promise<string[]> {
  const files = await fetchJson<unknown>('map/index.json');
  if (!Array.isArray(files)) return [];
  return files.filter((f): f is string => typeof f === 'string' && f.endsWith('.hexmap'));
}
