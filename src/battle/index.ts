/**
 * 戦闘シーンの公開APIとオーバーレイUI。
 * 描写エンジン(scene.ts 以下、Three.js を含む)は初回再生時に
 * 動的 import で遅延読み込みし、初期バンドルを膨らませない。
 * 下ペインで off の場合はエンジンもアセットも一切読み込まない。
 */
import type { BattleHooks, BattleParams } from './types';

export { canPlayBattleScene, forecastBattle, buildBattleParams } from './forecast';
export type { BattleForecast } from './forecast';
export { confirmAttack } from './popup';
export type { AttackChoice } from './popup';
export type { BattleParams } from './types';

const STORAGE_KEY = 'hex-senki-battle-scene';
let enabled: boolean = (() => {
  try { return localStorage.getItem(STORAGE_KEY) !== 'off'; } catch { return true; }
})();

export function isBattleSceneEnabled(): boolean {
  return enabled;
}

/** 下ペインへ戦闘シーンの on/off 切替を追加する(既定は on、CPU戦闘でも再生) */
export function initBattleSceneToggle(): void {
  const bar = document.querySelector('#pane-bottom .bar');
  if (!bar || document.getElementById('battle-scene-toggle')) return;
  const label = document.createElement('label');
  label.className = 'stat';
  label.title = '戦闘シーンを再生する(CPU戦闘でも再生)';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.id = 'battle-scene-toggle';
  input.checked = enabled;
  input.addEventListener('change', () => {
    enabled = input.checked;
    try { localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off'); } catch { /* 保存できなくても動作は続ける */ }
  });
  label.append(input, document.createTextNode(' 戦闘シーン'));
  bar.appendChild(label);
}

interface Overlay {
  root: HTMLDivElement;
  canvasBox: HTMLDivElement;
  phase: HTMLDivElement;
  names: HTMLDivElement;
  message: HTMLDivElement;
  pauseBtn: HTMLButtonElement;
  skipBtn: HTMLButtonElement;
}

let overlay: Overlay | null = null;

function ensureOverlay(): Overlay {
  if (overlay) return overlay;
  const root = document.createElement('div');
  root.id = 'battle-scene-overlay';
  root.hidden = true;
  root.style.cssText =
    'position:fixed;inset:0;z-index:55;background:#87ceeb;';
  const canvasBox = document.createElement('div');
  canvasBox.style.cssText = 'position:absolute;inset:0;';
  const panel = document.createElement('div');
  panel.style.cssText =
    'position:absolute;top:12px;left:12px;z-index:2;color:#fff;' +
    'background:rgba(15,23,42,0.72);border-radius:10px;padding:10px 14px;' +
    'font-size:14px;line-height:1.6;max-width:min(560px,90vw)';
  const title = document.createElement('div');
  title.textContent = '戦闘シーン';
  title.style.fontWeight = 'bold';
  const phase = document.createElement('div');
  const names = document.createElement('div');
  const controls = document.createElement('div');
  controls.style.cssText = 'display:flex;gap:8px;margin-top:8px';
  const pauseBtn = document.createElement('button');
  pauseBtn.type = 'button';
  pauseBtn.textContent = '一時停止';
  const skipBtn = document.createElement('button');
  skipBtn.type = 'button';
  skipBtn.textContent = 'スキップ';
  controls.append(pauseBtn, skipBtn);
  panel.append(title, phase, names, controls);
  const message = document.createElement('div');
  message.hidden = true;
  message.style.cssText =
    'position:absolute;inset:0;z-index:3;display:none;align-items:center;' +
    'justify-content:center;color:#fff;font-size:20px;font-weight:bold;' +
    'text-shadow:0 2px 8px rgba(0,0,0,0.7);pointer-events:none';
  root.append(canvasBox, panel, message);
  document.body.appendChild(root);
  overlay = { root, canvasBox, phase, names, message, pauseBtn, skipBtn };
  return overlay;
}

export interface BattleSceneHooks {
  /** 再生開始時(音楽一時停止・VOICEVOX取り消し等) */
  onStart?: () => void;
  /** 再生終了時(音楽再開等)。読み込み失敗時も呼ばれる */
  onEnd?: () => void;
}

/**
 * 戦闘シーンを再生し、終了／スキップで解決する Promise を返す。
 * 戻り値で返す情報はない。読み込みに失敗した場合は再生せず解決する
 * (ゲーム進行を止めない)。
 */
export async function playBattleScene(
  params: BattleParams, hooks: BattleSceneHooks = {},
): Promise<void> {
  const ov = ensureOverlay();
  // 前回の最後の場面が残った canvas を見せない。新しい戦闘の
  // 最初のフレームが描画されるまで隠し、読み込み中表示だけ出す
  ov.canvasBox.style.visibility = 'hidden';
  ov.root.hidden = false;
  ov.message.hidden = true;
  ov.message.style.display = 'none';
  ov.phase.textContent = '読み込み中…';
  ov.names.textContent = '';
  ov.pauseBtn.disabled = true;
  ov.skipBtn.disabled = true;
  hooks.onStart?.();
  try {
    const engine = await import('./scene');
    const displayHooks: BattleHooks = {
      setPhase: (t) => { ov.phase.textContent = t; },
      setNames: (t) => { ov.names.textContent = t; },
      setMessage: (t) => {
        ov.message.textContent = t ?? '';
        ov.message.hidden = t === null;
        ov.message.style.display = t === null ? 'none' : 'flex';
      },
      setControlsEnabled: (v) => {
        ov.pauseBtn.disabled = !v;
        ov.skipBtn.disabled = !v;
      },
      setPausedLabel: (v) => { ov.pauseBtn.textContent = v ? '再開' : '一時停止'; },
      onFirstFrame: () => { ov.canvasBox.style.visibility = 'visible'; },
    };
    engine.initBattleScene(ov.canvasBox, displayHooks);
    await Promise.all([
      engine.ensureModel(params.atk.model),
      engine.ensureModel(params.def.model),
      engine.ensureVegetation(),
    ]);
    ov.pauseBtn.onclick = () => {
      engine.setBattlePaused(!engine.isBattlePaused());
      ov.pauseBtn.blur();
    };
    ov.skipBtn.onclick = () => { engine.skipBattle(); ov.skipBtn.blur(); };
    const onKey = (e: KeyboardEvent): void => {
      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        engine.setBattlePaused(!engine.isBattlePaused());
      }
    };
    window.addEventListener('keydown', onKey);
    try {
      await engine.playBattle(params);
    } finally {
      window.removeEventListener('keydown', onKey);
      engine.setBattlePaused(false);
    }
  } catch (e) {
    console.error('戦闘シーンの再生に失敗しました', e);
  } finally {
    ov.canvasBox.style.visibility = 'hidden';
    ov.root.hidden = true;
    hooks.onEnd?.();
  }
}
