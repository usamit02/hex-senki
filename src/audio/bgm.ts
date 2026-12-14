/**
 * BGM。同梱の mp3 を場面ごとに自動でループ再生する。
 * - setting.mp3: ゲーム開始前と、新規ゲーム(設定)画面・ロード画面を開いている間
 * - player.mp3: プレイヤーターン
 * - cpu.mp3: CPUターン
 * 自軍・敵軍の曲は、下ペインからファイル選択した mp4 で差し替えられる(セッション限り)。
 * 下ペインのボタンで停止・再開もできる。ブラウザの自動再生制限で開始が弾かれた場合は、
 * 最初のクリック等の操作のタイミングで再生を再試行する。
 */

export type BgmSide = 'p' | 'e';
export type BgmPhase = 'setting' | BgmSide;

const BGM_VOLUME = 0.05; // 他の音楽プレイヤーと比べて大きすぎたため極端に小さく(本人の聴感で調整済み)

interface BgmTrack {
  audio: HTMLAudioElement;
  name: string;
  objectUrl: boolean; // ファイル選択で作った URL か(差し替え時に revoke する)
}

const BUNDLED: Record<BgmPhase, string> = { setting: 'setting.mp3', p: 'player.mp3', e: 'cpu.mp3' };
const tracks: Record<BgmPhase, BgmTrack | null> = { setting: null, p: null, e: null };
let enabled = true; // 既定は自動再生。下ペインのボタンで停止できる
let phase: BgmPhase = 'setting';
let listener: (() => void) | null = null;
let unlockArmed = false;

/** UI の表示(ボタンラベル・ファイル名)を更新するための通知先を登録する */
export function onBgmChange(fn: () => void): void {
  listener = fn;
}

function emit(): void {
  listener?.();
}

function track(phaseWanted: BgmPhase): BgmTrack {
  let t = tracks[phaseWanted];
  if (!t) {
    const audio = new Audio(`${import.meta.env.BASE_URL}${BUNDLED[phaseWanted]}`);
    audio.loop = true;
    audio.volume = BGM_VOLUME;
    audio.preload = 'auto';
    t = { audio, name: BUNDLED[phaseWanted], objectUrl: false };
    tracks[phaseWanted] = t;
  }
  return t;
}

function playCurrent(): void {
  if (!enabled) return;
  const t = track(phase);
  if (!t.audio.paused) return;
  void t.audio.play().catch(() => armUnlock());
}

/** 自動再生が弾かれたとき用: 次のユーザー操作で再生を再試行する */
function armUnlock(): void {
  if (unlockArmed) return;
  unlockArmed = true;
  const retry = (): void => {
    unlockArmed = false;
    window.removeEventListener('pointerdown', retry);
    playCurrent();
  };
  window.addEventListener('pointerdown', retry);
}

function pauseAll(except?: BgmPhase): void {
  for (const s of ['setting', 'p', 'e'] as BgmPhase[]) {
    if (s !== except) tracks[s]?.audio.pause();
  }
}

/** ファイルダイアログで選んだファイルを、その陣営の BGM として設定する(同梱曲の差し替え) */
export function bgmSetFile(side: BgmSide, file: File): void {
  const old = tracks[side];
  if (old) {
    old.audio.pause();
    if (old.objectUrl) URL.revokeObjectURL(old.audio.src);
  }
  const audio = new Audio(URL.createObjectURL(file));
  audio.loop = true;
  audio.volume = BGM_VOLUME;
  audio.preload = 'auto';
  tracks[side] = { audio, name: file.name, objectUrl: true };
  if (enabled && phase === side) playCurrent();
  emit();
}

/** 再生開始(再開)。現在の場面の曲を、止めた位置から鳴らす */
export function bgmPlay(): void {
  enabled = true;
  playCurrent();
  emit();
}

/** 停止。位置は保持され、再開で続きから鳴る。場面の切り替わりでも鳴らない */
export function bgmStop(): void {
  enabled = false;
  pauseAll();
  emit();
}

/** 場面の切り替わり(main.ts から呼ぶ)。再生中なら曲も切り替える */
export function bgmSetPhase(next: BgmPhase): void {
  phase = next;
  if (!enabled) return;
  pauseAll(next);
  playCurrent();
}

// 起動直後から設定画面の曲を鳴らす(自動再生が弾かれたら最初の操作で再試行する)
playCurrent();

export function bgmState(): { enabled: boolean; names: Record<BgmSide, string | null> } {
  return {
    enabled,
    names: {
      p: tracks.p?.name ?? BUNDLED.p,
      e: tracks.e?.name ?? BUNDLED.e,
    },
  };
}

/** 戦闘シーン用の一時停止。enabled の状態は変えず、現在の曲だけ止める */
export function bgmSuspend(): void {
  pauseAll();
}

/** 戦闘シーン終了後の再開。停止設定(enabled=false)なら鳴らさない */
export function bgmResume(): void {
  playCurrent();
}
