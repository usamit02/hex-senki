/**
 * プレイヤー攻撃時の確認ポップアップ。
 * 双方の撃破数及び残数(艦船はダメージと残HP)を表示し、
 * OK(アニメーションなしで攻撃)／アニメーション(戦闘シーン再生)／
 * キャンセル(状態を変えない)を選ばせる。戦闘シーンの無い組み合わせ
 * (歩兵・トラック等)ではアニメーションボタンを出さず OK／キャンセルのみ。
 * 表示時点では計算のみで、
 * 状態への反映は呼び出し側が OK／アニメーション確定時に行う。
 */
import type { Game, Unit } from '../game/types';
import type { BattleForecast } from './forecast';

export type AttackChoice = 'ok' | 'animation' | 'cancel';

const esc = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function sideFlag(side: Unit['side']): string {
  const color = side === 'p' ? '#3f8fe0' : '#e0483f';
  return `<span aria-hidden="true" style="color:${color}">⚑</span>`;
}

function hpRow(side: Unit['side'], current: number, hpAfter: number): string {
  const remaining = Math.max(0, hpAfter);
  const damage = Math.max(0, current - remaining);
  return `${sideFlag(side)}<span>${current}</span><span>−</span><span>${damage}</span><span>=</span><span>${remaining}</span>`;
}

let dialogEl: HTMLDivElement | null = null;

function ensureDialog(): HTMLDivElement {
  if (dialogEl) return dialogEl;
  dialogEl = document.createElement('div');
  dialogEl.id = 'battle-confirm';
  dialogEl.hidden = true;
  dialogEl.style.cssText =
    'position:fixed;inset:0;z-index:60;display:flex;align-items:center;' +
    'justify-content:center;background:rgba(0,0,0,0.45);';
  dialogEl.innerHTML =
    '<div style="background:#1f2937;color:#f9fafb;border:1px solid #4b5563;' +
    'border-radius:10px;padding:18px 22px;min-width:320px;max-width:90vw;' +
    'box-shadow:0 10px 40px rgba(0,0,0,0.6);font-size:15px;line-height:1.7">' +
    '<div id="battle-confirm-body" style="text-align:center"></div>' +
    '<div style="display:flex;gap:10px;justify-content:flex-end;margin-top:16px">' +
    '<button type="button" data-choice="cancel">キャンセル</button>' +
    '<button type="button" data-choice="ok">OK</button>' +
    '<button type="button" data-choice="animation">アニメーション</button>' +
    '</div></div>';
  document.body.appendChild(dialogEl);
  return dialogEl;
}

/** 攻撃確認ポップアップを表示し、選択結果を返す */
export function confirmAttack(
  g: Game, a: Unit, d: Unit, f: BattleForecast,
  opts: { animation?: boolean } = {},
): Promise<AttackChoice> {
  const el = ensureDialog();
  const body = el.querySelector('#battle-confirm-body');
  if (body) {
    body.innerHTML =
      '<div style="font-weight:bold;margin-bottom:8px">' +
      `${sideFlag(a.side)} ${esc(g.defs[a.kind].name)}　vs　${sideFlag(d.side)} ${esc(g.defs[d.kind].name)}` +
      '</div>' +
      '<div style="display:grid;grid-template-columns:1.5em minmax(4ch,max-content) auto minmax(4ch,max-content) auto minmax(4ch,max-content);' +
      'justify-content:center;align-items:center;text-align:center;font-variant-numeric:tabular-nums;line-height:1.8">' +
      hpRow(a.side, a.hp, f.atkHpAfter) +
      hpRow(d.side, d.hp, f.defHpAfter) +
      '</div>';
  }
  const animBtn = el.querySelector<HTMLButtonElement>('button[data-choice="animation"]');
  if (animBtn) animBtn.style.display = opts.animation === false ? 'none' : '';
  el.hidden = false;
  el.style.display = 'flex';
  return new Promise((resolve) => {
    const done = (choice: AttackChoice): void => {
      el.hidden = true;
      el.style.display = 'none';
      el.removeEventListener('click', onClick);
      resolve(choice);
    };
    const onClick = (ev: Event): void => {
      const btn = (ev.target as HTMLElement).closest('button[data-choice]');
      if (btn) done(btn.getAttribute('data-choice') as AttackChoice);
    };
    el.addEventListener('click', onClick);
  });
}
