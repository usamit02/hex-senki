/**
 * BGM。同梱の mp3 を場面ごとに自動でループ再生する。
 * - setting.mp3: ゲーム開始前と、新規ゲーム(設定)画面・ロード画面を開いている間
 * - player.mp3: プレイヤーターン
 * - cpu.mp3: CPUターン
 * 自軍・敵軍の曲は、下ペインからファイル選択した mp3 等で差し替えられる。
 * 差し替えた曲は IndexedDB に保存し、セーブデータには参照(キーとファイル名)と
 * 音量を記録する。ロード時は自動で復元され、選び直しは不要。
 * 音量は下ペインのスライダーで、現在の音量(BGM_VOLUME)を最大として0まで下げられる。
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
  customKey?: string; // IndexedDB に保存した差し替え曲のキー(同梱曲は undefined)
}

/** セーブデータに記録する BGM 設定(曲本体は IndexedDB、ここは参照のみ) */
export interface BgmSaveState {
  volume: number; // 0〜1(1 = BGM_VOLUME)
  p?: { key: string; name: string };
  e?: { key: string; name: string };
}

const BUNDLED: Record<BgmPhase, string> = { setting: 'setting.mp3', p: 'player.mp3', e: 'cpu.mp3' };
const tracks: Record<BgmPhase, BgmTrack | null> = { setting: null, p: null, e: null };
let enabled = true; // 既定は自動再生。下ペインのボタンで停止できる
let volumeRatio = 1; // 0〜1。実際の音量は BGM_VOLUME × volumeRatio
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
    audio.volume = BGM_VOLUME * volumeRatio;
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

/** ファイルダイアログで選んだファイルを、その陣営の BGM として設定し、IndexedDB に保存する */
export function bgmSetFile(side: BgmSide, file: File): void {
  void (async () => {
    const key = await trackKey(file);
    try { await idbPut(key, file); } catch { /* 保存できなくても再生はする */ }
    setCustomTrack(side, file, file.name, key);
  })();
}

// ---------- 差し替え曲の IndexedDB 保存 ----------
const IDB_NAME = 'hexsenki-bgm';
const IDB_STORE = 'tracks';

function idbOpen(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(IDB_STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(key: string, blob: Blob): Promise<void> {
  const db = await idbOpen();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(blob, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

async function idbGet(key: string): Promise<Blob | null> {
  const db = await idbOpen();
  const blob = await new Promise<Blob | null>((resolve, reject) => {
    const req = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(key);
    req.onsuccess = () => resolve((req.result as Blob | undefined) ?? null);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return blob;
}

/** ファイル内容のハッシュをキーにする(同じ曲は1つだけ保存される) */
async function trackKey(file: File): Promise<string> {
  try {
    const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return `${file.name}-${file.size}-${file.lastModified}`;
  }
}

function setCustomTrack(side: BgmSide, blob: Blob, name: string, key: string): void {
  const old = tracks[side];
  if (old) {
    old.audio.pause();
    if (old.objectUrl) URL.revokeObjectURL(old.audio.src);
  }
  const audio = new Audio(URL.createObjectURL(blob));
  audio.loop = true;
  audio.volume = BGM_VOLUME * volumeRatio;
  audio.preload = 'auto';
  tracks[side] = { audio, name, objectUrl: true, customKey: key };
  if (enabled && phase === side) playCurrent();
  emit();
}

/** 音量を設定する(0〜1、1が最大=BGM_VOLUME)。全ての曲に即時反映する */
export function bgmSetVolume(ratio: number): void {
  volumeRatio = Math.min(1, Math.max(0, ratio));
  for (const s of ['setting', 'p', 'e'] as BgmPhase[]) {
    const t = tracks[s];
    if (t) t.audio.volume = BGM_VOLUME * volumeRatio;
  }
  emit();
}

/** セーブデータへ記録する現在の BGM 設定 */
export function bgmSaveState(): BgmSaveState {
  const out: BgmSaveState = { volume: volumeRatio };
  for (const side of ['p', 'e'] as BgmSide[]) {
    const t = tracks[side];
    if (t?.customKey) out[side] = { key: t.customKey, name: t.name };
  }
  return out;
}

/** セーブデータの BGM 設定を復元する(曲本体は IndexedDB から読む) */
export async function bgmRestore(saved: BgmSaveState | undefined): Promise<void> {
  if (!saved) return;
  bgmSetVolume(saved.volume ?? 1);
  for (const side of ['p', 'e'] as BgmSide[]) {
    const ref = saved[side];
    if (!ref) continue;
    if (tracks[side]?.customKey === ref.key) continue;
    try {
      const blob = await idbGet(ref.key);
      if (blob) setCustomTrack(side, blob, ref.name, ref.key);
    } catch {
      // 読めなければ同梱曲のまま続ける
    }
  }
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

export function bgmState(): { enabled: boolean; volume: number; names: Record<BgmSide, string | null> } {
  return {
    enabled,
    volume: volumeRatio,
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
