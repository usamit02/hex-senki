/**
 * プレイヤー攻撃時の確認ポップアップ。
 * 双方の撃破数及び残数(艦船はダメージと残HP)を表示し、
 * OK(アニメーションなしで攻撃)／アニメーション(戦闘シーン再生)／
 * キャンセル(状態を変えない)を選ばせる。表示時点では計算のみで、
 * 状態への反映は呼び出し側が OK／アニメーション確定時に行う。
 */
import type { Game, Unit } from '../game/types';
import type { BattleForecast } from './forecast';

export type AttackChoice = 'ok' | 'animation' | 'cancel';

const esc = (s: string): string =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function sideLine(
  g: Game, u: Unit, target: Unit, weaponName: string | null,
  damage: number, hpAfter: number, isCounter: boolean,
): string {
  const def = g.defs[u.kind];
  const isShip = g.defs[target.kind].domain === 'sea';
  const label = isCounter ? '反撃' : '攻撃';
  if (!weaponName) return `${esc(def.name)}: ${label}なし`;
  if (isShip) {
    const after = Math.max(0, hpAfter);
    return `${isCounter ? '反撃: ' : ''}${esc(def.name)} の ${esc(weaponName)}: ダメージ ${damage}` +
      `(残HP ${after}/${g.defs[target.kind].hp}${hpAfter <= 0 ? '・沈没' : ''})`;
  }
  const kills = Math.max(0, Math.min(target.hp, damage));
  const rest = Math.max(0, hpAfter);
  return `${isCounter ? '反撃: ' : ''}${esc(def.name)} の ${esc(weaponName)}: 撃破 ${kills}機(残り ${rest}機` +
    `${hpAfter <= 0 ? '・全滅' : ''})`;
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
    '<div style="font-weight:bold;margin-bottom:8px">戦闘</div>' +
    '<div id="battle-confirm-body"></div>' +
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
): Promise<AttackChoice> {
  const el = ensureDialog();
  const body = el.querySelector('#battle-confirm-body');
  if (body) {
    body.innerHTML =
      sideLine(g, a, d, f.weapon.name, f.damage, f.defHpAfter, false) + '<br>' +
      (f.counterWeapon
        ? sideLine(g, d, a, f.counterWeapon.name, f.counterDamage, f.atkHpAfter, true)
        : `${esc(g.defs[d.kind].name)}: 反撃なし`);
  }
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
