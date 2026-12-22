import type { SaveEntry } from '../game/save';
import { bgmPlay, bgmState, bgmStop } from '../audio/bgm';

/** セーブ選択画面(起動時・ロード時)。一覧から選んで読み込む */

export interface SaveScreenHandlers {
  onLoad: (index: number) => boolean | Promise<boolean>;
  onDelete: (index: number) => void;
  onNewGame: () => void;
  onTutorial?: () => void;
  /** 起動時以外(ゲーム中)だけ閉じられるようにする */
  onClose?: () => void;
}

/** セーブ画面の中に案内・エラー文を出す(背面の下ペインは暗転で読めないため)。null で消す */
export function setSaveScreenError(text: string | null): void {
  const el = document.getElementById('save-error');
  if (!el) return;
  el.textContent = text ?? '';
  el.hidden = !text;
}

export function showSaveScreen(entries: SaveEntry[], handlers: SaveScreenHandlers): void {
  const screen = document.getElementById('save-screen');
  const list = document.getElementById('save-list');
  const newBtn = document.getElementById('save-new') as HTMLButtonElement | null;
  const closeBtn = document.getElementById('save-close') as HTMLButtonElement | null;
  if (!screen || !list || !newBtn) return;
  setSaveScreenError(null);
  // BGM停止ボタン(起動直後は下ペインに届かないため。表示のたびに状態を合わせる)
  const bgmBtn = document.getElementById('save-bgm-toggle') as HTMLButtonElement | null;
  if (bgmBtn) {
    const refresh = (): void => {
      bgmBtn.textContent = bgmState().enabled ? 'BGMを止める' : 'BGMを再生';
    };
    bgmBtn.onclick = () => {
      if (bgmState().enabled) bgmStop(); else bgmPlay();
      refresh();
      bgmBtn.blur();
    };
    refresh();
  }
  screen.hidden = false;

  const render = (items: SaveEntry[]): void => {
    list.innerHTML = '';
    items.forEach((e, i) => {
      const row = document.createElement('div');
      row.className = 'save-row';
      const info = document.createElement('span');
      const d = new Date(e.savedAt);
      info.textContent = `${e.data.mapName ?? e.label} / ターン${e.data.turn} / ${d.toLocaleString('ja-JP')}`;
      const load = document.createElement('button');
      load.type = 'button';
      load.textContent = '読み込む';
      load.onclick = () => {
        setSaveScreenError(null);
        // 非同期の読み込み(マップのファイル選択など)でも、成功したときだけ画面を閉じる
        void Promise.resolve(handlers.onLoad(i)).then((ok) => {
          if (ok) screen.hidden = true;
        });
      };
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '削除';
      del.onclick = () => {
        handlers.onDelete(i);
        render(items.filter((_, j) => j !== i));
        if (list.childElementCount === 0 && !handlers.onClose) handlers.onNewGame();
      };
      row.append(info, load, del);
      list.appendChild(row);
    });
  };
  render(entries);

  const tutorialBtn = document.getElementById('save-tutorial') as HTMLButtonElement | null;
  if (tutorialBtn) {
    tutorialBtn.hidden = !handlers.onTutorial;
    tutorialBtn.onclick = () => {
      screen.hidden = true;
      handlers.onTutorial?.();
    };
  }
  newBtn.onclick = () => {
    screen.hidden = true;
    handlers.onNewGame();
  };
  if (closeBtn) {
    closeBtn.hidden = !handlers.onClose;
    closeBtn.onclick = () => {
      screen.hidden = true;
      handlers.onClose?.();
    };
  }
}

export function hideSaveScreen(): void {
  const screen = document.getElementById('save-screen');
  if (screen) screen.hidden = true;
}
