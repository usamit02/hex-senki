/**
 * BGM。ファイルダイアログで選んだ mp4 ファイルを、自軍ターン用と CPU ターン用に
 * それぞれ保持し、ターンの切り替わりに合わせてループ再生する。
 * ゲーム開始時は自動で鳴らさない。下ペインのボタンでプレイヤーが手動で開始し、
 * 停止・再開・曲の選びなおしも下ペインから行う。
 * ファイルはこのセッション限り(ページを閉じたら選びなおし)。
 */

export type BgmSide = 'p' | 'e';

interface BgmTrack {
  url: string;
  name: string;
  audio: HTMLAudioElement;
}

const tracks: Record<BgmSide, BgmTrack | null> = { p: null, e: null };
let enabled = false; // ユーザーが再生を開始したか(停止するとターン連動も止まる)
let turn: BgmSide = 'p'; // 現在どちらのターンか
let listener: (() => void) | null = null;

/** UI の表示(ボタンラベル・ファイル名)を更新するための通知先を登録する */
export function onBgmChange(fn: () => void): void {
  listener = fn;
}

function emit(): void {
  listener?.();
}

function playCurrent(): void {
  const t = tracks[turn];
  if (t) void t.audio.play().catch(() => { /* 形式非対応などは無音のまま */ });
}

function pauseAll(): void {
  for (const s of ['p', 'e'] as BgmSide[]) tracks[s]?.audio.pause();
}

/** ファイルダイアログで選んだファイルを、その陣営の BGM として設定する */
export function bgmSetFile(side: BgmSide, file: File): void {
  const old = tracks[side];
  if (old) {
    old.audio.pause();
    URL.revokeObjectURL(old.url);
  }
  const url = URL.createObjectURL(file);
  const audio = new Audio(url);
  audio.loop = true;
  audio.volume = 0.05; // 音量は対数的に効くため半分(0.5)ではほぼ変わらず、極端に小さくして調整中
  audio.preload = 'auto';
  tracks[side] = { url, name: file.name, audio };
  // 再生中にそのターンの曲を選びなおしたら、新しい曲へ切り替える
  if (enabled && turn === side) playCurrent();
  emit();
}

/** 再生開始(再開)。現在のターンの曲を、止めた位置から鳴らす */
export function bgmPlay(): void {
  enabled = true;
  playCurrent();
  emit();
}

/** 停止。位置は保持され、再開で続きから鳴る。ターン連動も止まる */
export function bgmStop(): void {
  enabled = false;
  pauseAll();
  emit();
}

/** ターンの切り替わり(main.ts から呼ぶ)。再生中なら曲も切り替える */
export function bgmSetTurn(side: BgmSide): void {
  turn = side;
  if (!enabled) return;
  pauseAll();
  playCurrent();
}

export function bgmState(): { enabled: boolean; names: Record<BgmSide, string | null> } {
  return { enabled, names: { p: tracks.p?.name ?? null, e: tracks.e?.name ?? null } };
}
