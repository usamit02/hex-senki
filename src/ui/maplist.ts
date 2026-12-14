import { listMapFiles, loadMapFile } from '../game/data';
import { SQRT3, fromOffset, toPixel } from '../game/hex';
import { getTheme } from '../game/themes';
import type { MapData } from '../game/types';

/**
 * マップ一覧ページ: public/map/ に置かれた .hexmap を、見取り図+題名+両首都名の
 * カードで並べ、選ばれたらそのマップで開始できるようにする。
 * ファイル名一覧は map/index.json(ビルド/開発サーバーが自動生成)から取る
 */

// 一度読んだマップは保持して、選び直しや開始時の再取得を避ける
const cache = new Map<string, MapData>();

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`#${id} が見つかりません`);
  return node as T;
}

/** カード用の見取り図を描く(左ペインの全体図と同じ流儀: 地形+都市・空港・港の点) */
function drawPreview(canvas: HTMLCanvasElement, data: MapData): void {
  const size = 30; // 盤面の HEX_SIZE と同じ座標系で計算し、最後にカード幅へ縮める
  const hexes = data.hexes.filter((h) => h.terrain !== 'fill');
  if (hexes.length === 0) return;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const h of hexes) {
    const p = toPixel(fromOffset(h.col, h.row), size);
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
  }
  const wld = { x: minX - size, y: minY - size, w: maxX - minX + size * 2, h: maxY - minY + size * 2 };
  const W = 440;
  const H = Math.max(80, Math.round((W * wld.h) / wld.w));
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext('2d');
  if (!c) return;
  const palette = getTheme('modern').palette;
  const sx = (px: number): number => ((px - wld.x) / wld.w) * W;
  const sy = (py: number): number => ((py - wld.y) / wld.h) * H;
  const cw = ((1.5 * size) / wld.w) * W;
  const ch = ((SQRT3 * size) / wld.h) * H;
  c.fillStyle = palette.bg;
  c.fillRect(0, 0, W, H);
  const byId = new Map(data.hexes.map((h) => [h.id, h]));
  for (const h of hexes) {
    const p = toPixel(fromOffset(h.col, h.row), size);
    c.fillStyle = palette[h.terrain as keyof typeof palette] ?? palette.plain;
    c.fillRect(sx(p.x) - cw / 2, sy(p.y) - ch / 2, Math.ceil(cw), Math.ceil(ch));
  }
  const mark = (hexId: number, color: string, r: number): void => {
    const h = byId.get(hexId);
    if (!h) return;
    const p = toPixel(fromOffset(h.col, h.row), size);
    c.fillStyle = color;
    c.beginPath();
    c.arc(sx(p.x), sy(p.y), r, 0, Math.PI * 2);
    c.fill();
  };
  for (const a of data.airports) mark(a.hex_id, '#bfe9ff', 2.6);
  for (const a of data.ports) mark(a.hex_id, '#57d7e8', 2.6);
  for (const t of data.towns) {
    const capital = t.name === data.citys?.p ? 'p' : t.name === data.citys?.e ? 'e' : null;
    mark(t.hex_id, capital === 'p' ? '#3f8fe0' : capital === 'e' ? '#e0483f' : '#e8e8e8', capital ? 4.2 : 2.2);
  }
}

export function showMapList(
  onPick: (fileName: string, data: MapData) => void,
  onBack: () => void,
): void {
  const root = el('map-list');
  const msg = el('map-list-msg');
  const grid = el('map-list-grid');
  root.hidden = false;
  grid.replaceChildren();
  msg.hidden = false;
  msg.textContent = '読み込み中…';
  el<HTMLButtonElement>('map-list-back').onclick = () => {
    root.hidden = true;
    onBack();
  };

  void (async () => {
    let files: string[];
    try {
      files = await listMapFiles();
    } catch {
      msg.textContent = 'マップ一覧を読み込めませんでした。';
      return;
    }
    if (files.length === 0) {
      msg.textContent = 'public/map/ にマップファイル(.hexmap)がありません。';
      return;
    }
    // 全マップを読んでカード化する(読めなかったものはカードに出さない)
    const entries = await Promise.all(files.map(async (file) => {
      try {
        let data = cache.get(file);
        if (!data) {
          data = await loadMapFile(`map/${file}`);
          cache.set(file, data);
        }
        return { file, data };
      } catch {
        return null;
      }
    }));
    if (root.hidden) return; // 読み込み中に戻られた
    const ok = entries.filter((e): e is { file: string; data: MapData } => e !== null);
    if (ok.length === 0) {
      msg.textContent = '読み込めるマップがありませんでした。';
      return;
    }
    msg.hidden = true;
    for (const { file, data } of ok) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'map-card';
      const canvas = document.createElement('canvas');
      drawPreview(canvas, data);
      const name = document.createElement('div');
      name.className = 'map-card-name';
      name.textContent = data.name ?? file.replace(/\.hexmap$/, '');
      const cap = document.createElement('div');
      cap.className = 'map-card-cap';
      cap.textContent = `プレイヤー首都: ${data.citys?.p ?? '未設定'} / CPU首都: ${data.citys?.e ?? '未設定'}`;
      card.append(canvas, name, cap);
      card.onclick = () => {
        root.hidden = true;
        onPick(file, data);
      };
      grid.appendChild(card);
    }
  })();
}
