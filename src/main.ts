import './style.css';
import { executePlan } from './game/ai/v29/planner';
import type { AiAction } from './game/ai/types';
import { AiWorkerPool } from './game/ai/pool';
import type { AiThinkRequest } from './game/ai/protocol';
import { loadMap, loadMapFile, loadThemeUnitDefs, parseHexmap } from './game/data';
import { addSave, applySave, deleteSave, fingerprintMap, listSaves, loadStoredMap, makeSaveData, type SaveData } from './game/save';
import { setSaveScreenError, showSaveScreen } from './ui/savescreen';
import { confirmSelected, describeHex, describeIncome, describeUnit, describeUnitCompact, handleHexClick, undoSelectedMove, type InputDeps } from './ui/input';
import { createRenderer, setDivisionLabelProvider, type BoardCallbacks } from './view/render';
// DEBUG(削除予定): 師団編成の可視化(ローカル実行時のみ)
import { divisionHexLabels, divisionLabel, isLocalDebug, renderDivisionDebugTable, setDivisionDebug, type DivisionDebugInfo } from './debug/divisionDebug';
import { UnitModelLayer } from './view/render3d';
import { attack, canProduce, cargoList, disembarkActionable, disembarkUnit, moveUnit, produce, reachable, resupplyFromAdjacentSupply, resupplyNeighborsOfSupply, settleCaptures } from './game/rules';
import { buildBattleParams, canPlayBattleScene, confirmAttack, forecastBattle, initBattleSceneToggle, isBattleSceneEnabled, playBattleScene, type BattleParams } from './battle/index';
import { airportAt, capitalOf, createGame, income, resupplyOnOwnedTowns, spawn, tileAt, townAt, unitAt } from './game/state';
import { settleAirUnitsAtTurnStart } from './game/rules';
import { createTutorialPanel, TUTORIAL_LAYOUT, tutorialMap, tutorialSteps, type TutorialStep } from './ui/tutorial';
import { showSettingsScreen } from './ui/settings';
import { showMapList } from './ui/maplist';
import { playAttackSfx, playCaptureSfx, playExplosionSfx, playCarrierSfx, playMoveSfx, playRunSfx, playTurnSfx } from './audio/sfx';
import { bgmRestore, bgmResume, bgmSaveState, bgmSetPhase, bgmSuspend } from './audio/bgm';

// ---------- BGM の場面切り替え ----------
// 画面(設定・ロード)を開いている間は setting.mp3、閉じたら現在のターンの曲へ戻す。
// CPUターン中に画面を開閉してもターンの曲が勝手に切り替わらないよう、
// 「現在のターン」と「画面表示中」を分けて管理する
let bgmSide: 'p' | 'e' = 'p';
let bgmScreenOpen = false;
function applyBgmPhase(): void {
  bgmSetPhase(bgmScreenOpen ? 'setting' : bgmSide);
}
function setBgmSide(side: 'p' | 'e'): void {
  bgmSide = side;
  applyBgmPhase();
}
function setBgmScreen(open: boolean): void {
  bgmScreenOpen = open;
  applyBgmPhase();
}
import { checkVoicevox, dropQueuedPrio, dropStaleQueue, releaseDeferredInterrupt, setSpeechListener, setVoiceErrorHandler, speak, speakDeferred, stopSpeaking, unlockAudio, type SpeechChannel, type SpeechPriority } from './audio/voicevox';
import { getTheme } from './game/themes';
import { validateUnitDefs } from './game/validate';
import { DEFAULT_SETTINGS, type GameSettings } from './game/types';
import { beginCpuTurn, finishEnemyTurn } from './game/turn';
import { distance, fromOffset, key } from './game/hex';
import type { Game, MapData, ThemeId, Tile, Unit, UnitDefs } from './game/types';
import { createHud, type ContextAction } from './ui/ui';

const ENEMY_STEP_DELAY_MS = 450;
/** プレイヤー側委任の思考時間の上限(ms)。「もう打ってよい」でも打ち切れる */
const DELEGATION_BUDGET_MS = 30_000;

// AI思考用 Worker(思考はメインスレッドを止めない)
const aiPool = new AiWorkerPool(1);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

const container = document.getElementById('game-container');
if (!container) throw new Error('#game-container が見つかりません');
const renderer = createRenderer(container);
// DEBUG(削除予定): ローカル実行時のみ師団番号ラベルと一覧表を有効化する
if (isLocalDebug()) {
  setDivisionLabelProvider(divisionLabel, divisionHexLabels);
  renderDivisionDebugTable();
}

// ユニットの3Dモデル表示層(読み込めた場合だけ有効になる)
const modelLayer = new UnitModelLayer();
modelLayer.onAvailable = (ok) => {
  if (ok) refresh();
};

let game: Game | null = null;
let mapData: MapData;
/** 現在のマップの出所ファイル名(default マップは 'default.hexmap'、ダイアログで選んだ場合はそのファイル名) */
let mapFileName = 'default.hexmap';
/** public/units.json から読んだテーマ別ユニット定義(あれば themes.ts の組み込みより優先) */
let fileDefs: Partial<Record<ThemeId, UnitDefs>> = {};
let lastSettings: GameSettings = DEFAULT_SETTINGS;
let lastInfoHtml = '';

const current = (): Game => {
  if (!game) throw new Error('ゲームがまだ始まっていません');
  return game;
};

function refresh(): void {
  if (!game) return;
  const g = game;
  hud.hideUnitTip(); // 状態が変わったらホバーチップは消す(古い数値を残さない)
  // 交戦演出と効果音(rules が積んだイベントをここで消費する)
  if (g.pendingFx) {
    const fx = g.pendingFx;
    renderer.playBattleFx(fx.a, fx.d);
    playAttackSfx(fx.sfx);
    // 戦闘結果ポップアップ(数秒でフェードアウト)
    let html = `<b>${fx.aName}</b> の ${fx.weapon} → <b>${fx.dName}</b> に <b>${fx.damage}</b> ダメージ`;
    if (fx.destroyed) html += '<br>💥 ' + fx.dName + ' を全滅させた!';
    if (fx.counterDamage > 0) {
      html += `<br>反撃で <b>${fx.counterDamage}</b> ダメージを受けた`;
      if (fx.counterDestroyed) html += '<br>💥 ' + fx.aName + ' が全滅した…';
    }
    hud.showBattlePopup(html);
    if (fx.destroyed) {
      renderer.playExplosion(fx.d);
      playExplosionSfx();
    }
    if (fx.counterDestroyed) {
      renderer.playExplosion(fx.a);
      playExplosionSfx();
    }
    g.pendingFx = null;
  }
  if (g.pendingCapture) {
    renderer.playCaptureFx(g.pendingCapture.at, g.pendingCapture.side);
    playCaptureSfx();
    g.pendingCapture = null;
  }
  if (g.pendingCrashes.length > 0) {
    // 墜落の爆発アニメーションとメッセージ(ターン開始時の航空処理が積んだもの)
    for (const c of g.pendingCrashes) {
      renderer.playExplosion(c.at);
      playExplosionSfx();
    }
    g.message = g.pendingCrashes.map((c) => c.text).join(' ');
    g.pendingCrashes = [];
  }
  if (g.pendingMoveSfx) {
    playMoveSfx(g.pendingMoveSfx);
    g.pendingMoveSfx = null;
  }
  if (g.pendingRunSfx) {
    if (g.pendingRunSfx === 'carrier') playCarrierSfx(); else playRunSfx();
    g.pendingRunSfx = null;
  }
  renderer.draw(g);
  hud.update(g);
  // 左ペイン: 右クリックで固定した情報 > ユニット情報 > 選択中ヘックスの情報
  const selectedTile = g.selected ? tileAt(g, g.selected) : undefined;
  const infoHtml = g.pinnedInfo
    ?? (g.selected
      ? describeUnit(g, g.selected) + (selectedTile ? `<hr>${describeHex(g, selectedTile)}` : '')
      : g.selectedHex
        ? describeHex(g, g.selectedHex)
        : 'ヘックスやユニットをクリックすると情報が表示されます。');
  if (infoHtml !== lastInfoHtml) {
    lastInfoHtml = infoHtml;
    hud.showInfo(infoHtml);
  }
  hud.drawMinimap(g, renderer.getViewport(), renderer.worldSize());
  checkTutorialStep();
}

let loadingTimer: number | undefined;
/** 読み込み中表示を出す(マップが描かれるまでの真っ暗な間を埋める) */
function showLoading(): void {
  const el = document.getElementById('loading');
  if (el) el.hidden = false;
  window.clearTimeout(loadingTimer);
  // 盤面の描画完了通知が来ない場合の保険
  loadingTimer = window.setTimeout(hideLoading, 20000);
}
function hideLoading(): void {
  const el = document.getElementById('loading');
  if (el) el.hidden = true;
  window.clearTimeout(loadingTimer);
}

/** ブラウザが手空きになってから実行する(マップ描画の邪魔をしないための後回し用) */
function runWhenIdle(cb: () => void): void {
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(() => cb(), { timeout: 3000 });
  } else {
    setTimeout(cb, 1500);
  }
}

// ---------- チュートリアル ----------
let tutorialActive = false;
/** チュートリアルを呼んだ画面(終了時に戻る先) */
let tutorialOrigin: 'start' | 'save' = 'start';
/** チュートリアル開始前の状態(ロード画面から呼んだ場合に復元する) */
let tutorialSnapshot: { game: Game | null; mapData: MapData; mapFileName: string } | null = null;
let tutorialStepList: TutorialStep[] = [];
let tutorialStepIndex = 0;
const tutorialPanel = createTutorialPanel({
  onNext: () => advanceTutorialStep(),
  onExit: () => { void exitTutorial(); },
});

function showTutorialStep(): void {
  const step = tutorialStepList[tutorialStepIndex];
  if (!step) { tutorialPanel.hide(); return; }
  if (step.ensureEnemyJet && game
    && !game.units.some((u) => u.side === 'e' && u.kind === 'air_jet' && u.hp > 0)) {
    // 敵戦闘機が居なければ、対空ミサイルの射程内(3ヘックス先)に出現させる
    const sam = game.units.find((u) => u.side === 'p' && u.kind === 'ground_sam' && u.hp > 0);
    const base = sam ? tileAt(game, sam) : undefined;
    if (base) {
      for (const [dc, dr] of [[3, 0], [0, -3], [2, -2], [-3, 0], [0, 3]] as const) {
        const t = tileAt(game, fromOffset(base.col + dc, base.row + dr));
        if (t && !unitAt(game, t) && spawn(game, 'e', 'air_jet', t)) break;
      }
    }
  }
  if (step.ensureEnemySam && game
    && !game.units.some((u) => u.side === 'e' && u.kind === 'ground_sam' && u.hp > 0)) {
    const [ec, er] = TUTORIAL_LAYOUT.enemySam;
    for (const [dc, dr] of [[0, 0], [1, 0], [0, 1], [-1, 0], [0, -1]] as const) {
      const t = tileAt(game, fromOffset(ec + dc, er + dr));
      if (t && !unitAt(game, t) && spawn(game, 'e', 'ground_sam', t)) break;
    }
  }
  if (step.focusHex && game) {
    let t = tileAt(game, fromOffset(...step.focusHex));
    if (step.focusProduceHex && t && unitAt(game, t)) {
      // 首都が塞がっていたら、隣接する空きヘックスに合わせる
      const [cc, cr] = step.focusHex;
      for (const [dc, dr] of [[1, 0], [0, 1], [-1, 0], [0, -1], [1, -1], [-1, 1]] as const) {
        const cand = tileAt(game, fromOffset(cc + dc, cr + dr));
        if (cand && !unitAt(game, cand)) { t = cand; break; }
      }
    }
    if (t) {
      game.selectedHex = t;
      game.selected = unitAt(game, t) ?? null;
      game.reach = null;
      renderer.centerOnTile(t);
      refresh();
    }
  }
  if (step.focusKind && game) {
    const u = game.units.find((x) => x.side === 'p' && x.kind === step.focusKind && x.hp > 0 && !x.carriedBy);
    if (u) {
      game.selected = u;
      game.selectedHex = tileAt(game, u) ?? null;
      game.reach = u.moved ? null : reachable(game, u);
      renderer.centerOnTile(u);
      refresh();
    }
  }
  tutorialPanel.show(step.text, !!step.info);
  // VOICEVOX が接続されていれば WhiteCUL が読み上げる。未接続でも吹き出しで説明する
  if (game?.settings.voice) speak(step.text, 23, 'ally', 'objective', speechPhase);
  if (step.auto && game) {
    const g = game;
    void step.auto(g, {
      refresh,
      attackWithDialog: async (attacker, defender) => {
        const f = forecastBattle(g, attacker, defender);
        if (!f) { attack(g, attacker, defender); return; }
        const canAnimate = canPlayBattleScene(g, attacker, defender);
        let choice = await confirmAttack(g, attacker, defender, f, { animation: canAnimate });
        while (choice === 'cancel') {
          choice = await confirmAttack(g, attacker, defender, f, { animation: canAnimate });
        }
        const params = choice === 'animation' ? buildBattleParams(g, attacker, defender, f) : null;
        attack(g, attacker, defender);
        g.selected = null;
        g.reach = null;
        if (params) {
          g.pendingFx = null;
          refresh();
          await playBattleScene(params, {
            onStart: () => { bgmSuspend(); stopSpeaking(); },
            onEnd: () => bgmResume(),
          });
        }
      },
    });
  }
}

function advanceTutorialStep(): void {
  tutorialStepIndex++;
  if (tutorialStepIndex >= tutorialStepList.length) {
    void exitTutorial();
    return;
  }
  showTutorialStep();
}

/** 盤面の操作で進むステップの完了判定(refresh のたびに呼ぶ) */
let tutorialRecovering = false;
function checkTutorialStep(): void {
  if (!tutorialActive || !game) return;
  const step = tutorialStepList[tutorialStepIndex];
  if (!step || step.info || !step.done) return;
  // 戦闘機生産のステップでヘリを作ってしまったら、ツッコミを入れて消去し、戦闘機を生産する
  if (tutorialStepIndex === 1) {
    const heli = game.units.find((u) => u.side === 'p' && u.kind === 'air_heli' && u.hp > 0);
    if (heli) {
      const line = 'あれ、それヘリコプターだよ! ここでは戦闘機を作ってほしいんだ。ヘリは消して、戦闘機を生産しておくね。';
      tutorialPanel.show(line, false);
      if (game.settings.voice) speak(line, 23, 'ally', 'objective', speechPhase);
      game.units.splice(game.units.indexOf(heli), 1);
      const airportTile = tileAt(game, fromOffset(...TUTORIAL_LAYOUT.airport));
      if (airportTile) produce(game, 'p', 'air_jet', airportTile, true);
      renderer.draw(game);
      hud.update(game);
      // ツッコミを読めるよう少し待ってから次のステップへ
      window.setTimeout(() => {
        if (tutorialActive && tutorialStepIndex === 1) advanceTutorialStep();
      }, 3000);
      return;
    }
  }
  // 中間の町へ降車したら、ターン終了を押さなくても自動でターンを進めて占領を確定する
  const town = game.towns.find((t) => t.name === '中間の町');
  const inf = game.units.find((u) => u.side === 'p' && u.kind === 'ground_infantry' && u.hp > 0 && !u.carriedBy);
  if (town && town.owner !== 'p' && inf
    && inf.x === town.at.x && inf.y === town.at.y && inf.z === town.at.z) {
    tutorialEndTurn();
    return;
  }
  // 対空ミサイル生産ステップで別のユニットを作ったら、ツッコミを入れて生産を取り消す
  if (step.focusHex === TUTORIAL_LAYOUT.pCapital && !tutorialRecovering) {
    const wrong = game.units.find(
      (u) => u.side === 'p' && u.hp > 0
        && !['air_jet', 'ground_tank', 'ground_sam'].includes(u.kind),
    );
    if (wrong) {
      tutorialRecovering = true;
      const line = `あれ、それ${game.defs[wrong.kind].name}だよ! ここでは対空ミサイルを作ってほしいんだ。生産は取り消しておくね。`;
      tutorialPanel.show(line, false);
      if (game.settings.voice) speak(line, 23, 'ally', 'objective', speechPhase);
      game.gold.p += game.defs[wrong.kind].cost;
      game.units.splice(game.units.indexOf(wrong), 1);
      renderer.draw(game);
      hud.update(game);
      window.setTimeout(() => {
        tutorialRecovering = false;
        if (tutorialActive) showTutorialStep();
      }, 3000);
      return;
    }
  }
  if (step.done(game)) { advanceTutorialStep(); return; }
  // 目的を果たせず対象ユニットを行動済みにしてしまったら、ツッコミを入れて
  // 自動でターンを進め、もう一度動けるようにする
  if (step.watchKinds && !tutorialRecovering) {
    const stuck = game.units.some(
      (u) => u.side === 'p' && step.watchKinds!.includes(u.kind) && u.hp > 0 && u.acted && !u.carriedBy,
    );
    if (stuck) {
      tutorialRecovering = true;
      const line = 'あれ、目的を果たす前に行動済みになっちゃったね。ターンを進めて、もう一度動けるようにするよ。';
      tutorialPanel.show(line, false);
      if (game.settings.voice) speak(line, 23, 'ally', 'objective', speechPhase);
      window.setTimeout(() => {
        tutorialRecovering = false;
        if (!tutorialActive) return;
        tutorialEndTurn();
        showTutorialStep();
      }, 3000);
    }
  }
}

function stopTutorial(): void {
  tutorialActive = false;
  tutorialPanel.hide();
}

function startTutorial(origin: 'start' | 'save' = 'start'): void {
  tutorialOrigin = origin;
  tutorialSnapshot = { game, mapData, mapFileName };
  stopSpeaking();
  mapData = tutorialMap();
  mapFileName = 'tutorial';
  tutorialActive = true;
  tutorialStepList = tutorialSteps();
  tutorialStepIndex = 0;
  const settings: GameSettings = { ...DEFAULT_SETTINGS, theme: 'modern', voice: true, voiceSpeakerAlly: 23 };
  if (!startGame(settings, true)) { tutorialActive = false; return; }
  if (!game) return;
  // 味方空港は最初から所有済みにする(戦闘機をすぐ生産できるように)
  for (const a of game.airports) a.owner = 'p';
  cmdEnabled = false; // 案内はチュートリアルパネルで行う(師団長パネルと二重に出さない)
  game.message = 'チュートリアル開始。WhiteCULの案内に従って進めてください。';
  // 最初の生産に備えて、選択ヘックスを空港にしておく
  const airportTile = tileAt(game, fromOffset(...TUTORIAL_LAYOUT.airport));
  if (airportTile) {
    game.selectedHex = airportTile;
    game.selected = null;
  }
  centerOnCapital('p');
  refresh();
  showTutorialStep();
}

async function exitTutorial(): Promise<void> {
  stopTutorial();
  stopSpeaking();
  // 呼んだ画面へ戻る。開始前の状態があれば復元する
  if (tutorialSnapshot?.game) {
    game = tutorialSnapshot.game;
    mapData = tutorialSnapshot.mapData;
    mapFileName = tutorialSnapshot.mapFileName;
    tutorialSnapshot = null;
    refresh();
  } else {
    tutorialSnapshot = null;
    showLoading();
    await reloadDefaultMap();
    startGame(DEFAULT_SETTINGS, true);
    hideLoading();
  }
  if (tutorialOrigin === 'start') {
    showStartScreen();
  } else {
    const entries = listSaves();
    setBgmScreen(true);
    showSaveScreen(entries, {
      onLoad: async (i) => {
        const ok = await startFromSave(listSaves()[i].data);
        if (!ok) hideLoading();
        return ok;
      },
      onDelete: (i) => deleteSave(i),
      onTutorial: () => startTutorial('save'),
      onNewGame: () => newGame(),
      onClose: () => setBgmScreen(false),
    });
  }
}

/** 初回起動時の選択画面(チュートリアル / 標準マップ / マップを選ぶ) */
function showStartScreen(): void {
  hideLoading();
  setBgmScreen(true);
  const startScreen = document.getElementById('start-screen');
  if (!startScreen) { startGame(DEFAULT_SETTINGS, true); return; }
  startScreen.hidden = false;
  const hide = (): void => { startScreen.hidden = true; setBgmScreen(false); };
  const btn = (id: string): HTMLButtonElement | null =>
    document.getElementById(id) as HTMLButtonElement | null;
  const tut = btn('start-tutorial');
  if (tut) tut.onclick = () => { hide(); startTutorial('start'); };
  const std = btn('start-standard');
  if (std) std.onclick = () => { hide(); showLoading(); startGame(DEFAULT_SETTINGS, true); };
  const map = btn('start-map');
  if (map) map.onclick = () => { hide(); pickHexmapThen(() => startGame(DEFAULT_SETTINGS, true)); };
}

/** チュートリアル中のターン終了: CPUは動かさず、自軍の次ターンへ進める */
function tutorialEndTurn(): void {
  const g = current();
  settleCaptures(g, 'p');
  g.turn++;
  g.gold.p += income(g, 'p');
  for (const u of g.units) if (u.side === 'p') { u.moved = false; u.acted = false; }
  resupplyOnOwnedTowns(g, 'p');
  settleAirUnitsAtTurnStart(g, 'p');
  g.selected = null;
  g.reach = null;
  g.message = `第${g.turn}ターン。`;
  refresh();
}

function startGame(settings: GameSettings, fresh = false, skipRefresh = false): boolean {
  settings = { ...DEFAULT_SETTINGS, ...settings }; // 旧セーブなど新項目が無い設定でも既定値で補う
  lastSettings = settings;
  try {
    const theme = getTheme(settings.theme);
    const defs = fileDefs[settings.theme] ?? theme.defs;
    validateUnitDefs(defs);
    game = createGame(defs, mapData, settings);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    hud.showError(`ゲームを開始できませんでした: ${detail}`);
    hideLoading();
    return false;
  }
  spectating = false;
  hud.setSpectating(false);
  hud.setup(game);
  hud.clearLog();
  stopSpeaking();
  bgmSide = 'p';
  bgmScreenOpen = false;
  bgmSetPhase('p'); // ゲーム開始は自軍ターン(player.mp3)。画面表示もここで終わる
  // 音声ONのときは、開始時点で VOICEVOX へ接続できるか確認し、再生許可も得ておく
  cmdEnabled = settings.voice;
  if (game && game.allySpeaker === undefined) game.allySpeaker = settings.voiceSpeakerAlly;
  cmdSpeakers = { enemy: settings.voiceSpeaker, ally: game?.allySpeaker ?? settings.voiceSpeakerAlly };
  if (settings.voice) {
    unlockAudio();
    setVoiceErrorHandler((msg) => hud.showError(msg));
    const started = game;
    // 接続確認は合成テストまで行うため重い。マップ描画が終わってから後回しで実行する
    runWhenIdle(() => {
      if (game !== started) return;
      void checkVoicevox(settings.voiceSpeaker, settings.voiceSpeakerAlly).then((reason) => {
        if (reason && game === started) {
          hud.showError(`VOICEVOXを使用できません: ${reason}。音声は出ません(字幕ログは動作します)。`);
        }
      });
    });
  }
  renderer.start(game, boardCallbacks);
  // 3Dモデルは現代テーマのみ(他テーマは2D駒表示)
  if (settings.theme === 'modern') {
    modelLayer.start(() => game);
    // モデル読み込み(GLB解析+WebGL初期化)はマップ描画の後回しにする
    const started = game;
    runWhenIdle(() => {
      if (game === started && started) void modelLayer.loadModels(started.defs);
    });
  }
  if (fresh && game) {
    // 新規ゲーム開始時: 自首都のヘックスを選択状態にして、右ペイン(生産)を開く
    const cap = capitalOf(game, 'p');
    if (cap) {
      game.selectedHex = cap;
      game.selected = null;
    }
  }
  if (!skipRefresh) refresh();
  if (fresh) hud.openPane('right');
  return true;
}

/** セーブ読み込み中の案内・エラーを、下ペインとセーブ画面内の両方に出す(セーブ画面表示中は背面が暗転して下ペインが読めないため) */
function saveFlowMessage(text: string): void {
  hud.showError(text);
  setSaveScreenError(text);
}

/**
 * セーブしたときのマップを用意する。
 * 同じマップが読み込み済みならそのまま、default マップなら再取得し、
 * それ以外はファイル選択ダイアログでその .hexmap を選んでもらう。
 * 用意できなければ false(読み込み中止)
 */
async function ensureSaveMap(data: SaveData): Promise<boolean> {
  if (!data.mapFp) {
    // 旧方式のセーブ: マップ本体を保存していた頃の参照があれば、そこから復元を試みる
    if (data.mapKey) {
      const m = loadStoredMap(data.mapKey);
      if (m) {
        mapData = m;
        mapFileName = data.mapFile ?? 'default.hexmap';
        return true;
      }
    }
    return true; // マップ情報のない旧セーブは、現在のマップで読む(従来動作)
  }
  if (fingerprintMap(mapData) === data.mapFp) return true; // 既に同じマップが読み込まれている
  if (data.mapFile === 'default.hexmap') {
    // default マップのセーブは、マップ更新で指紋が変わっていても
    // 現在の default.hexmap でそのまま読む(ファイル選択は不要)
    if (mapFileName === 'default.hexmap') return true;
    try {
      mapData = await loadMap();
      mapFileName = 'default.hexmap';
      return true;
    } catch {
      // 取得できない場合はダイアログへ回す
    }
  }
  if (data.mapFile?.startsWith('map/')) {
    // public/map/ から開始したセーブは、ファイル名が一致していれば
    // 指紋を検証せず現在のそのファイルでそのまま読む
    if (mapFileName === data.mapFile) return true;
    try {
      mapData = await loadMapFile(data.mapFile);
      mapFileName = data.mapFile;
      return true;
    } catch {
      // 取得できない場合はダイアログへ回す
    }
  }
  const needMsg = `このセーブはマップ「${data.mapName ?? '不明'}」(ファイル: ${data.mapFile ?? '不明'})で保存されました。その .hexmap ファイルを選んでください。`;
  saveFlowMessage(needMsg);
  const file = await openHexmapPicker('マップファイルを選択', needMsg);
  if (!file) return false;
  try {
    const m = parseHexmap(JSON.parse(await file.text()) as unknown);
    if (fingerprintMap(m) !== data.mapFp) {
      saveFlowMessage(`選ばれたファイルは、このセーブのマップ「${data.mapName ?? '不明'}」とは異なるようです。読み込みを中止しました。`);
      return false;
    }
    mapData = m;
    mapFileName = file.name;
    return true;
  } catch (e) {
    saveFlowMessage(`.hexmap の読み込みに失敗しました(${e instanceof Error ? e.message : String(e)})。読み込みを中止しました。`);
    return false;
  }
}

/**
 * このセーブの読み込みに、マップファイルの選択が必要かどうか。
 * 現在読み込まれているマップ(起動直後は default)と同じなら不要
 */
function saveNeedsMapFile(data: SaveData): boolean {
  if (!data.mapFp) return false;
  if (data.mapFile === 'default.hexmap') return false; // 指紋が違っても現在の default で読む
  if (data.mapFile?.startsWith('map/')) return false; // public/map/ の同名ファイルで読む
  return fingerprintMap(mapData) !== data.mapFp;
}

/** セーブデータからゲームを開始する */
async function startFromSave(data: SaveData): Promise<boolean> {
  stopTutorial();
  if (!(await ensureSaveMap(data))) return false;
  showLoading(); // マップ描画が始まるまで表示し、盤面の初回描画で消える
  if (!startGame(data.settings, false, true)) return false;
  if (!game) return false;
  try {
    applySave(game, data);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    saveFlowMessage(`セーブデータを読み込めませんでした: ${detail}`);
    refresh();
    return false;
  }
  await bgmRestore(data.bgm); // 差し替え曲と音量を復元(選び直し不要)
  cmdSpeakers.ally = game.allySpeaker ?? game.settings.voiceSpeakerAlly;
  refresh();
  return true;
}

/** 既定マップ(public/default.hexmap)を読み直して現在のマップにする(失敗時は現在のマップのまま続ける) */
async function reloadDefaultMap(): Promise<void> {
  try {
    mapData = await loadMap();
    mapFileName = 'default.hexmap';
  } catch (e) {
    hud.showError(`default.hexmap を読み込めませんでした(${e instanceof Error ? e.message : String(e)})。現在のマップで続けます。`);
  }
}

/**
 * ローカルPCから .hexmap ファイルを選ばせる。選ばれたらその File、
 * キャンセルされたら null を返す。
 * ブラウザのファイルダイアログ自体の題名は変更できないため、先に題名付きの
 * 案内モーダルを出し、「ファイルを選択」のクリックでダイアログを開く
 */
function openHexmapPicker(title: string, desc?: string): Promise<File | null> {
  return new Promise((resolve) => {
    const modal = document.getElementById('map-picker');
    const titleEl = document.getElementById('map-picker-title');
    const descEl = document.getElementById('map-picker-desc');
    const openBtn = document.getElementById('map-picker-open') as HTMLButtonElement | null;
    const cancelBtn = document.getElementById('map-picker-cancel') as HTMLButtonElement | null;
    if (!modal || !titleEl || !descEl || !openBtn || !cancelBtn) {
      void openNativeHexmapPicker().then(resolve);
      return;
    }
    titleEl.textContent = title;
    descEl.textContent = desc ?? '';
    descEl.hidden = !desc;
    openBtn.textContent = 'ファイルを選択';
    const listBtn = document.getElementById('map-picker-list');
    const defaultBtn = document.getElementById('map-picker-default');
    if (listBtn) listBtn.hidden = true;
    if (defaultBtn) defaultBtn.hidden = true;
    cancelBtn.hidden = false;
    modal.hidden = false;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') finish(null);
    };
    const finish = (file: File | null): void => {
      modal.hidden = true;
      window.removeEventListener('keydown', onKey);
      openBtn.onclick = null;
      cancelBtn.onclick = null;
      resolve(file);
    };
    window.addEventListener('keydown', onKey);
    cancelBtn.onclick = () => finish(null);
    openBtn.onclick = () => {
      modal.hidden = true;
      void openNativeHexmapPicker().then(finish);
    };
  });
}

/** ブラウザ標準のファイルダイアログで .hexmap を選ばせる */
function openNativeHexmapPicker(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.hexmap';
    input.style.display = 'none';
    document.body.appendChild(input);
    let settled = false;
    const finish = (file: File | null): void => {
      if (!settled) {
        settled = true;
        input.remove();
        resolve(file);
      }
    };
    input.addEventListener('change', () => finish(input.files?.[0] ?? null));
    input.addEventListener('cancel', () => finish(null));
    // 'cancel' イベントに未対応のブラウザ向けの保険: ダイアログが閉じて少し待っても
    // 何も起きていなければキャンセル扱いにする(change が先に来た場合は settled で無効化される)
    window.addEventListener('focus', () => {
      setTimeout(() => {
        if (!settled && !input.files?.length) finish(null);
      }, 500);
    }, { once: true });
    // ファイルダイアログはブラウザの仕様でユーザーのクリック操作からでないと開けない。
    // 呼び出し側は必ずクリックの流れの中で呼ぶこと(起動時の自動ロードでは開けないため、
    // マップファイルが必要なセーブは boot 側でセーブ画面を経由させる)
    input.click();
  });
}

type MapChoice =
  | { kind: 'file'; file: File }
  | { kind: 'list'; fileName: string; data: MapData }
  | { kind: 'default' };

/**
 * 新規ゲームのマップ選択ポップアップ(題名「マップを選ぶ」)。
 * 「ファイルから」「一覧から」「標準マップ」の3択で、ファイル選択や一覧を
 * キャンセル/戻るした場合はこのポップアップへ戻る(Esc は標準マップ扱い)
 */
function openMapChooser(): Promise<MapChoice> {
  return new Promise((resolve) => {
    const modal = document.getElementById('map-picker');
    const titleEl = document.getElementById('map-picker-title');
    const descEl = document.getElementById('map-picker-desc');
    const openBtn = document.getElementById('map-picker-open') as HTMLButtonElement | null;
    const listBtn = document.getElementById('map-picker-list') as HTMLButtonElement | null;
    const defaultBtn = document.getElementById('map-picker-default') as HTMLButtonElement | null;
    const cancelBtn = document.getElementById('map-picker-cancel') as HTMLButtonElement | null;
    if (!modal || !titleEl || !descEl || !openBtn || !listBtn || !defaultBtn || !cancelBtn) {
      resolve({ kind: 'default' });
      return;
    }
    titleEl.textContent = 'マップを選ぶ';
    descEl.hidden = true;
    openBtn.textContent = 'ファイルから';
    openBtn.hidden = false;
    listBtn.hidden = false;
    defaultBtn.hidden = false;
    cancelBtn.hidden = true;
    modal.hidden = false;
    const cleanup = (): void => {
      modal.hidden = true;
      window.removeEventListener('keydown', onKey);
      openBtn.onclick = null;
      listBtn.onclick = null;
      defaultBtn.onclick = null;
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !modal.hidden) {
        cleanup();
        resolve({ kind: 'default' });
      }
    };
    window.addEventListener('keydown', onKey);
    openBtn.onclick = () => {
      modal.hidden = true;
      void openNativeHexmapPicker().then((file) => {
        if (file) {
          cleanup();
          resolve({ kind: 'file', file });
        } else {
          modal.hidden = false; // キャンセルしたら選択に戻る
        }
      });
    };
    listBtn.onclick = () => {
      modal.hidden = true;
      showMapList(
        (fileName, data) => {
          cleanup();
          resolve({ kind: 'list', fileName, data });
        },
        () => { modal.hidden = false; },
      );
    };
    defaultBtn.onclick = () => {
      cleanup();
      resolve({ kind: 'default' });
    };
  });
}

/**
 * 新規ゲームの前にマップを選ばせる(ファイル/一覧/標準マップ)。
 * どの場合も読み込みが終わってから next を呼ぶ
 */
function pickHexmapThen(next: () => void): void {
  void openMapChooser().then(async (choice) => {
    showLoading(); // マップ読み込み〜描画開始まで表示する
    if (choice.kind === 'file') {
      try {
        mapData = parseHexmap(JSON.parse(await choice.file.text()) as unknown);
        mapFileName = choice.file.name;
        next();
        return;
      } catch (e) {
        hud.showError(`.hexmap の読み込みに失敗しました(${e instanceof Error ? e.message : String(e)})。default.hexmap を読み込みます。`);
      }
    } else if (choice.kind === 'list') {
      mapData = choice.data;
      mapFileName = `map/${choice.fileName}`;
      next();
      return;
    }
    await reloadDefaultMap();
    next();
  });
}

function newGame(): void {
  stopTutorial();
  // まず .hexmap を選ばせ(キャンセル時は default.hexmap)、それから設定画面を開く。
  // ゲーム進行中なら、設定カードの外側クリックでキャンセルして元のゲームへ戻れる
  pickHexmapThen(() => {
    hideLoading();
    setBgmScreen(true); // 設定画面の間は setting.mp3
    showSettingsScreen(lastSettings, (s) => { showLoading(); return startGame(s, true); }, () => {
      if (game === null) return false;
      setBgmScreen(false); // キャンセルして元のゲームへ戻る
      return true;
    });
  });
}

// ---------- 読み上げの間引き ----------
// 序盤(部隊が少ない)はCPUの思考が一瞬で終わるため、作戦目標以外のセリフは
// 合成が終わる前にターンが替わってしまう。思考時間が短いと予想されるターンは
// 優先度の高いセリフだけを音声に回し、中盤以降(思考が長い)は種類を増やす。
// 字幕ログは常時すべて出す(間引くのは音声だけ)
type SpeechCaps = Record<SpeechPriority, number>;
let speechUsed: SpeechCaps = { objective: 0, combat: 0, production: 0, situation: 0 };
let lastThinkMs = 0;

/** プランナーの言語化を優先度に振り分ける(作戦目標 > 戦闘結果 > 生産 > 状況) */
function classifyLine(line: string): SpeechPriority {
  if (line.includes('生産')) return 'production';
  if (/占領|撃破|攻撃|撃墜|損傷|撃沈|制圧|確保/.test(line)) return 'combat';
  return 'objective';
}

/** AIの言語化: 字幕ログ(設定でONのとき)と VOICEVOX 音声(設定でONのとき)へ流す */
function narrate(g: Game, line: string, channel: SpeechChannel = 'enemy', prio?: SpeechPriority): void {
  if (g.settings.subtitles) hud.appendLog(line);
  if (!g.settings.voice) return;
  const p = prio ?? classifyLine(line);
  const side = channel === 'ally' ? 'p' : 'e';
  const caps = currentCaps(g, side);
  if (speechUsed[p] >= caps[p]) return; // このターンの音声枠を使い切った(字幕には出ている)
  speechUsed[p]++;
  const speaker = channel === 'ally'
    ? allyStyleSpeaker(g.allySpeaker ?? g.settings.voiceSpeakerAlly, line)
    : g.settings.voiceSpeaker;
  speak(line, speaker, channel, p, speechPhase);
}

/** 大戦果の演出: 合成を先行させた保留中のセリフ(コンボが決まるたびに1つ。マーカーと同順の FIFO) */
let pendingCheers: Array<{ id: number; line: string }> = [];

/** アルゴリズム確定の通知を受けて、直ちに音声合成だけを始める(再生はまだしない) */
function prepareCheer(g: Game, line: string, channel: SpeechChannel): void {
  if (!g.settings.voice) { pendingCheers.push({ id: -1, line }); return; }
  const speaker = channel === 'ally'
    ? allyStyleSpeaker(g.allySpeaker ?? g.settings.voiceSpeakerAlly, line)
    : g.settings.voiceSpeaker;
  pendingCheers.push({ id: speakDeferred(line, speaker, channel, speechPhase), line });
}

/** 交戦の移動・戦闘アニメーションが終わった時点(cheer マーカーの実行)で字幕を出し、
 * 音声は他の合成待ち・セリフキューに割り込んで直ちに再生する */
function releaseCheer(g: Game): void {
  const c = pendingCheers.shift();
  if (!c) return;
  if (g.settings.subtitles) hud.appendLog(c.line);
  if (c.id >= 0) releaseDeferredInterrupt(c.id);
}

/** ターン印: 半ターンごとに増える。自分のターンが再び来たら前ターン以前の行を破棄するために使う */
let speechPhase = 0;

let capsCache: { key: string; caps: SpeechCaps } = { key: '', caps: { objective: 0, combat: 0, production: 0, situation: 0 } };
function currentCaps(g: Game, side: 'p' | 'e'): SpeechCaps {
  const keyName = `${g.turn}:${side}`;
  if (capsCache.key !== keyName) {
    const totalUnits = g.units.filter((u) => u.hp > 0).length;
    let caps: SpeechCaps;
    if (g.turn <= 2 || totalUnits < 16 || (lastThinkMs > 0 && lastThinkMs < 8000)) {
      caps = { objective: 2, combat: 0, production: 0, situation: 0 };
    } else if (totalUnits >= 36 || lastThinkMs >= 30000) {
      caps = { objective: 6, combat: 6, production: 3, situation: 1 };
    } else {
      caps = { objective: 5, combat: 3, production: 2, situation: 1 };
    }
    capsCache = { key: keyName, caps };
    speechUsed = { objective: 0, combat: 0, production: 0, situation: 0 };
  }
  return capsCache.caps;
}

/** CPUターン開始時の状況読み上げ(状況表の内容を1行で。思考の待ち時間を持たせる) */
function narrateSituation(g: Game, channel: SpeechChannel = 'enemy'): void {
  // ターン印を進め、古いセリフを破棄する: 相手ターンへ1回食い込むのは許容するが、
  // 自分のターンが再び来た時点で、自分の前ターン以前のキューは削除する
  speechPhase++;
  dropStaleQueue(speechPhase - 1);
  // 古い状況行も外し、新しい状況行が優先度(最下位)の順番で流れるようにする
  dropQueuedPrio('situation');
  const pT = g.towns.filter((t) => t.owner === 'p').length;
  const eT = g.towns.filter((t) => t.owner === 'e').length;
  const pU = g.units.filter((u) => u.side === 'p' && u.hp > 0).length;
  const eU = g.units.filter((u) => u.side === 'e' && u.hp > 0).length;
  narrate(g, `第${g.turn}ターン。先手: 都市${pT}、部隊${pU}。後手: 都市${eT}、部隊${eU}。`, channel, 'situation');
}

// ---------- 司令官の立ち絵(VOICEVOX読み上げ連動) ----------
type CmdExpression = 'normal' | 'smile' | 'troubled';
let cmdEnabled = false;
let cmdSpeakers: Record<SpeechChannel, number> = { enemy: 8, ally: 3 };

/** 話者IDから立ち絵セットを引く(画像があるキャラクターのみ。他の声では吹き出しだけ出す) */
function portraitSet(speaker: number): { base: string; ext: string } | null {
  if (speaker === 8) return { base: 'portraits/tsumugi', ext: 'png' };
  if (speaker === 3) return { base: 'portraits/zunda', ext: 'jpg' };
  if (speaker >= 23 && speaker <= 26) return { base: 'portraits/whitecul', ext: 'png' }; // WhiteCUL(全スタイル共通)
  return null;
}

/**
 * 師団長(WhiteCUL)のスタイル使い分け: セリフ内容で ノーマル(23)/たのしい(24)/かなしい(25)/びえーん(26) を選ぶ。
 * WhiteCUL 以外の声を選んでいる場合はそのまま使う
 */
function allyStyleSpeaker(base: number, line: string): number {
  if (base < 23 || base > 26) return base;
  if (/全滅|陥落/.test(line)) return 26; // びえーん
  if (/撃破された|失った|危機|後退|苦しい|まずい/.test(line)) return 25; // かなしい
  if (/撃破|占領|確保|制圧|よし|いいぞ/.test(line)) return 24; // たのしい
  return 23; // ノーマル
}

function expressionFor(line: string): CmdExpression {
  if (/撃破された|失った|危機|後退|苦しい|まずい/.test(line)) return 'troubled';
  if (/撃破|占領|確保|制圧|よし|いいぞ/.test(line)) return 'smile';
  return 'normal';
}

interface CmdPanel {
  box: HTMLElement | null;
  img: HTMLImageElement | null;
  bubble: HTMLElement | null;
  expr: CmdExpression;
  mouthTimer: number | null;
  hideTimer: number | null;
}
const cmdPanels: Record<SpeechChannel, CmdPanel> = {
  enemy: { box: null, img: null, bubble: null, expr: 'normal', mouthTimer: null, hideTimer: null },
  ally: { box: null, img: null, bubble: null, expr: 'normal', mouthTimer: null, hideTimer: null },
};

function cmdSrc(channel: SpeechChannel, expr: CmdExpression, mouth: 'open' | 'closed'): string | null {
  const set = portraitSet(cmdSpeakers[channel]);
  return set ? `${set.base}-${expr}-${mouth}.${set.ext}` : null;
}

function stopMouth(p: CmdPanel): void {
  if (p.mouthTimer !== null) { clearInterval(p.mouthTimer); p.mouthTimer = null; }
}

function scheduleHide(p: CmdPanel, ms: number): void {
  if (p.hideTimer !== null) clearTimeout(p.hideTimer);
  p.hideTimer = window.setTimeout(() => {
    p.box?.classList.remove('show');
    p.hideTimer = null;
  }, ms);
}

function setupCommander(): void {
  cmdPanels.enemy = { ...cmdPanels.enemy, box: document.getElementById('commander'), img: document.getElementById('cmd-img') as HTMLImageElement | null, bubble: document.getElementById('cmd-bubble') };
  cmdPanels.ally = { ...cmdPanels.ally, box: document.getElementById('commander-ally'), img: document.getElementById('cmd-img-ally') as HTMLImageElement | null, bubble: document.getElementById('cmd-bubble-ally') };
  // 口パク・表情用の画像を先読みしておく(切り替え時のちらつき防止)
  for (const speaker of [8, 3, 23]) {
    const set = portraitSet(speaker);
    if (!set) continue;
    for (const e of ['normal', 'smile', 'troubled'] as CmdExpression[]) {
      for (const m of ['open', 'closed'] as const) { const im = new Image(); im.src = `${set.base}-${e}-${m}.${set.ext}`; }
    }
  }
  setSpeechListener({
    onLineStart(text, channel) {
      if (!cmdEnabled) return;
      const p = cmdPanels[channel];
      if (!p.box || !p.img || !p.bubble) return;
      if (p.hideTimer !== null) { clearTimeout(p.hideTimer); p.hideTimer = null; }
      p.expr = expressionFor(text);
      p.bubble.textContent = text;
      const closed = cmdSrc(channel, p.expr, 'closed');
      if (closed) {
        p.img.style.display = '';
        p.img.src = closed;
      } else {
        p.img.style.display = 'none'; // 立ち絵の無い声では吹き出しだけ出す
      }
      p.box.classList.add('show');
      // 口パク: その行の再生中だけ、口の開閉画像を交互に切り替える
      stopMouth(p);
      if (closed) {
        let open = false;
        p.mouthTimer = window.setInterval(() => {
          open = !open;
          const src = cmdSrc(channel, p.expr, open ? 'open' : 'closed');
          if (src && p.img) p.img.src = src;
        }, 150);
      }
    },
    onLineEnd(_text, channel) {
      // 行が終わったら口パクを止め、次の行がすぐ来ない場合は画面端へ引っ込める
      // (表示時間がセリフより長くなりすぎないように、行単位で出し入れする)
      const p = cmdPanels[channel];
      stopMouth(p);
      const closed = cmdSrc(channel, p.expr, 'closed');
      if (closed && p.img) p.img.src = closed;
      scheduleHide(p, 350);
    },
    onIdle() {
      for (const channel of ['enemy', 'ally'] as SpeechChannel[]) {
        const p = cmdPanels[channel];
        stopMouth(p);
        scheduleHide(p, 350);
      }
    },
  });
}

/**
 * 現在の盤面をセーブ形式で Worker へ送り、行動リストを受け取る。
 * 行動リストのユニット番号はセーブ形式(生存ユニットのみ)の番号なので、実ゲームの番号へ変換して返す
 */
interface ExecSpec {
  side: 'p' | 'e';
  /** カメラが行動ユニットを追う(敵ターン・観戦) */
  follow?: boolean;
  /** true になったら実行も思考も打ち切る(観戦の停止) */
  cancelled?: () => boolean;
}

/**
 * AIに思考を依頼し、確定した行動から逐次実行する。
 * 計画が全て固まるまで盤面が止まっていた方式をやめ、ユニット単位で
 * 「決まった手から動く」ようにした(読み上げと盤面の動きが合う)。
 * 思考(Worker)と実行(メイン)は並行して進み、両方終わったら戻る
 */
async function requestPlan(g: Game, partial: Omit<AiThinkRequest, 'save' | 'defs' | 'map'>, channel: SpeechChannel = 'enemy', exec?: ExecSpec): Promise<void> {
  pendingCheers = []; // 前ターンの保留セリフが残っていたら破棄する(音声側はターン印で掃除される)
  const save = makeSaveData(g);
  const alive = g.units.filter((u) => u.hp > 0);
  const toLive = (i: number): number => (alive[i] ? g.units.indexOf(alive[i]) : -1);
  /** セーブ形式のユニット番号を、実ゲームの番号へ変換する。変換できない手は null */
  const translate = (a: AiAction): AiAction | null => {
    switch (a.type) {
      case 'produce':
        return a;
      case 'move':
      case 'confirm': {
        const u = toLive(a.unit);
        return u >= 0 ? { ...a, unit: u } : null;
      }
      case 'attack': {
        const u = toLive(a.unit);
        const t = toLive(a.target);
        return u >= 0 && t >= 0 ? { ...a, unit: u, target: t } : null;
      }
      case 'board': {
        const u = toLive(a.unit);
        const c = toLive(a.carrier);
        return u >= 0 && c >= 0 ? { ...a, unit: u, carrier: c } : null;
      }
      case 'disembark': {
        const c = toLive(a.carrier);
        return c >= 0 ? { ...a, carrier: c } : null;
      }
      case 'cheer':
        return a;
    }
  };

  const queue: AiAction[] = [];
  let streamDone = false;
  let streamError: unknown = null;
  let wake: (() => void) | null = null;
  const notify = () => { const w = wake; wake = null; w?.(); };
  const enqueue = (a: AiAction) => {
    const t = translate(a);
    if (t) { queue.push(t); notify(); }
  };

  // 実行ループ: 届いた行動から1手ずつ、実エンジンで再検証しながら実行する
  let stopSent = false;
  const execLoop = (async () => {
    for (;;) {
      if (exec?.cancelled?.() && !stopSent) {
        stopSent = true;
        queue.length = 0;
        void aiPool.requestStop().catch(() => { /* 思考側の停止はベストエフォート */ });
      }
      while (queue.length > 0 && !g.over && !exec?.cancelled?.()) {
        const a = queue.shift()!;
        if (a.type === 'cheer') {
          // 大戦果マーカー: その交戦のアニメーションが終わった合図。字幕+音声を解禁する
          releaseCheer(g);
          await sleep(ENEMY_STEP_DELAY_MS);
          continue;
        }
        if (exec && (exec.side === 'e' || exec.follow)) {
          const subject: Tile | Unit | undefined = a.type === 'produce'
            ? g.tiles.get(a.hex)
            : g.units[a.type === 'disembark' ? a.carrier : a.unit];
          if (subject && !renderer.isVisible(subject)) {
            renderer.centerOnTile(subject);
            await sleep(120);
          }
        }
        // 戦闘シーン(CPU戦闘でも既定で再生。下ペインoff・対象外ユニットでは再生しない)。
        // 予測は実行前に取り、状態反映後にシーンを再生してから次の行動へ進む
        let battleParams: BattleParams | null = null;
        if (a.type === 'attack' && isBattleSceneEnabled()) {
          const atkU = g.units[a.unit];
          const defU = g.units[a.target];
          if (atkU && defU && atkU.hp > 0 && defU.hp > 0 && canPlayBattleScene(g, atkU, defU)) {
            const f = forecastBattle(g, atkU, defU);
            if (f) battleParams = buildBattleParams(g, atkU, defU, f);
          }
        }
        executePlan(g, exec?.side ?? partial.side, [a]);
        if (battleParams) {
          g.pendingFx = null; // シーンで見せるため盤面の交戦ポップアップは出さない
          refresh();
          await playBattleScene(battleParams, {
            onStart: () => { bgmSuspend(); stopSpeaking(); },
            onEnd: () => bgmResume(),
          });
        }
        refresh();
        await sleep(ENEMY_STEP_DELAY_MS);
      }
      if (streamDone) break;
      await new Promise<void>((r) => { wake = r; setTimeout(r, 250); });
    }
  })();

  const thinkT0 = Date.now();
  try {
    const res = await aiPool.think(
      { save, defs: g.defs, map: mapData, ...partial, stream: true, debug: isLocalDebug() },
      (line) => {
        // 状況読み上げ→戦略目標の順でそのまま喋る。以前はここで状況読み上げを
        // 待ち行列から外していたが、前ターンの残りの後ろに並んだ状況行まで消えてしまい、
        // 「状況表がキャンセルされる」原因になっていたため廃止した
        narrate(g, line, channel);
      },
      enqueue,
      (line) => { prepareCheer(g, line, channel); },
      // DEBUG(削除予定)
      isLocalDebug() ? (info) => setDivisionDebug(g, info as DivisionDebugInfo) : undefined,
    );
    // 逐次実行でなかった場合(念のための互換): 残りの行動をキューへ入れる
    for (const a of res.actions) enqueue(a);
  } catch (e) {
    streamError = e;
  } finally {
    streamDone = true;
    notify();
  }
  await execLoop;
  lastThinkMs = Date.now() - thinkT0; // 次ターンの読み上げ量の判断に使う
  if (streamError) throw streamError;
}

/** 指定陣営の首都を画面中央に表示する(拡大縮小は変えない) */
function centerOnCapital(side: 'p' | 'e'): void {
  const g = current();
  const t = [...g.tiles.values()].find((t) => t.city?.capital === side);
  if (t) {
    renderer.centerOnTile(t);
    refresh(); // ミニマップの表示範囲も追随させる
  }
}

function endTurn(): void {
  const g = current();
  if (g.busy) return;
  if (tutorialActive) { tutorialEndTurn(); return; }
  if (g.over) return;
  hud.closePane('right'); // 自ターン終了で生産ペインは自動で隠す(ピン留め中は除く)
  // 行動を終えた歩兵の占領を確定する(未確定のままターン終了した場合)
  settleCaptures(g, 'p');
  for (const u of g.units) if (u.side === 'p') { u.moved = true; u.acted = true; }
  if (g.over) return refresh();
  g.selected = null;
  g.reach = null;
  g.busy = true;
  beginCpuTurn(g);
  setBgmSide('e'); // BGM を CPU ターン用(cpu.mp3)に切り替える
  playTurnSfx('e'); // ターン切り替えのラッパ(CPUターンは重い下降調)
  g.message = '敵のターン…';
  refresh();
  // 敵のターン開始: 敵首都を画面中央に表示する
  centerOnCapital('e');
  // 思考が始まる前に状況表の内容を読み上げて、待ち時間を持たせる
  narrateSituation(g);

  void (async () => {
    try {
      await requestPlan(g, {
        side: 'e',
        budgetMs: g.settings.aiThinkMs,
        personality: g.settings.aiPersonality,
        ai: g.settings.aiE ?? 'latest',
      }, 'enemy', { side: 'e' });
    } catch (e) {
      // Worker が使えない環境ではゲームとして成立しないため、エラーで停止する
      const detail = e instanceof Error ? e.message : String(e);
      g.message = 'AI Worker を起動できませんでした。ゲームを停止します。';
      hud.showError(`AI Worker を起動できませんでした(${detail})。この環境ではゲームを続行できません。`);
      refresh();
      return;
    }
    finishEnemyTurn(g);
    setBgmSide('p'); // BGM を自軍ターン用(player.mp3)に戻す
    playTurnSfx('p'); // プレイヤーターンは明るい上昇調
    refresh();
    // プレイヤーのターン開始: 自軍首都を画面中央に表示する
    centerOnCapital('p');
  })();
}

/**
 * CPU対CPU観戦(AI設計テスト用。AIが完成したら削除予定の機能)。
 * 両陣営とも新AIが打ち、盤面で眺められる。
 * 条件は本番・ベンチマークと同じ: 思考時間は設定値そのまま(最大10分/ターン)、
 * ターン上限はベンチマーク定義 = fill を除く実マップの (短辺+長辺)/2。
 * 上限に達したら打ち切り、スコア(占領town数)で結果を表示する
 */
let spectating = false;

/** ベンチマーク定義の打ち切りターン数(fill を除く実マップの (短辺+長辺)/2) */
function spectateTurnCap(g: Game): number {
  let minC = Infinity, maxC = -Infinity, minR = Infinity, maxR = -Infinity;
  for (const t of g.tiles.values()) {
    if (t.terrain === 'fill') continue;
    minC = Math.min(minC, t.col); maxC = Math.max(maxC, t.col);
    minR = Math.min(minR, t.row); maxR = Math.max(maxR, t.row);
  }
  const w = maxC - minC + 1, h = maxR - minR + 1;
  return Math.round((Math.min(w, h) + Math.max(w, h)) / 2);
}

async function runSpectateLoop(): Promise<void> {
  const g = current();
  const budgetMs = g.settings.aiThinkMs;
  const turnCap = spectateTurnCap(g);
  let cutoff = false;
  try {
    while (spectating && !g.over) {
      if (g.turn > turnCap) { cutoff = true; break; }
      g.busy = true;
      playTurnSfx('p');
      centerOnCapital('p'); // ターン開始と同時に自首都を表示する
      g.message = `観戦中: 先手の第${g.turn}ターン(上限${turnCap}ターン)…`;
      refresh();
      // 観戦でも先手側は「プレイヤー側師団長」として、味方側の声・右下の立ち絵で喋る
      narrateSituation(g, 'ally');
      await requestPlan(g, { side: 'p', budgetMs, personality: g.settings.aiPersonality, ai: g.settings.aiP ?? 'latest' }, 'ally', { side: 'p', follow: true, cancelled: () => !spectating });
      if (g.over || !spectating) break;
      settleCaptures(g, 'p');
      for (const u of g.units) if (u.side === 'p') { u.moved = true; u.acted = true; }
      refresh();
      if (g.over || !spectating) break;
      beginCpuTurn(g);
      setBgmSide('e');
      playTurnSfx('e');
      centerOnCapital('e'); // ターンが入れ替わった時点で即座に敵首都へ移動する(思考を待たない)
      g.message = `観戦中: 後手の第${g.turn}ターン(上限${turnCap}ターン)…`;
      refresh();
      narrateSituation(g);
      await requestPlan(g, { side: 'e', budgetMs, personality: g.settings.aiPersonality, ai: g.settings.aiE ?? 'latest' }, 'enemy', { side: 'e', follow: true, cancelled: () => !spectating });
      finishEnemyTurn(g);
      setBgmSide('p');
      centerOnCapital('p'); // プレイヤーのターンになった時点で即座に自首都へ移動する
      refresh();
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    hud.showError(`観戦中にAI Workerを起動できませんでした(${detail})。観戦を停止します。`);
  }
  spectating = false;
  hud.setSpectating(false);
  if (cutoff && !g.over) {
    // 打ち切り: スコア(占領town数)で結果を表示して終了する
    const pTowns = g.towns.filter((t) => t.owner === 'p').length;
    const eTowns = g.towns.filter((t) => t.owner === 'e').length;
    const result = pTowns > eTowns ? '先手の勝ち' : eTowns > pTowns ? '後手の勝ち' : '引き分け';
    g.over = true;
    g.message = `打ち切り(第${turnCap}ターン): スコア 先手 ${pTowns} - ${eTowns} 後手。${result}です。`;
    hud.appendLog(`観戦結果(打ち切り): 先手 ${pTowns} - ${eTowns} 後手、${result}。`);
  } else if (!g.over) {
    g.busy = false;
    g.message = '観戦を終了しました。あなたのターンです。';
  }
  refresh();
}

function startSpectate(): void {
  const g = current();
  if (spectating || g.busy || g.over) return;
  spectating = true;
  hud.setSpectating(true);
  void runSpectateLoop();
}

function stopSpectate(): void {
  spectating = false;
  void aiPool.requestStop();
}

/** 目標ヘックスの表示名 */
function objectiveName(g: Game, t: Tile): string {
  const town = townAt(g, t);
  if (town) return town.name;
  const airport = airportAt(g, t);
  if (airport) return airport.name;
  if (t.city?.capital === 'e') return '敵首都';
  if (t.city?.capital === 'p') return '自軍首都';
  return '目標地点';
}

/** 師団の初期目標: 最寄りの未占領 town。無ければ敵首都 */
function defaultObjectiveKey(g: Game, u: Unit): string {
  let best: Tile | null = null;
  let bestDist = Infinity;
  for (const t of g.towns) {
    if (t.owner === 'p') continue;
    const tile = g.tilesById.get(t.hexId);
    if (!tile) continue;
    const d = distance(u, tile);
    if (d < bestDist) { bestDist = d; best = tile; }
  }
  if (!best) {
    for (const t of g.tiles.values()) {
      if (t.city?.capital === 'e') { best = t; break; }
    }
  }
  return best ? key(best) : key(u);
}

/** 師団長の指定/解除。全滅した師団(師団長未指定)があれば、そちらへ再指定する */
function toggleCommander(u: Unit): void {
  const g = current();
  const idx = g.units.indexOf(u);
  const existing = g.delegations.findIndex((d) => d.unit === idx);
  if (existing >= 0) {
    g.delegations.splice(existing, 1);
    g.message = '師団長を解除しました。';
    refresh();
    return;
  }
  const orphan = g.delegations.find((d) => d.unit < 0 || !g.units[d.unit] || g.units[d.unit].hp <= 0);
  if (orphan) {
    orphan.unit = idx;
    g.message = `${g.defs[u.kind].name} を師団長に再指定しました。`;
    refresh();
    return;
  }
  g.delegations.push({ unit: idx, objectiveKey: defaultObjectiveKey(g, u) });
  g.message = `${g.defs[u.kind].name} を師団長に指定しました。目標は師団パネルで変更できます。`;
  refresh();
}

/** 師団を委任実行する。師団長と周囲8ヘックス以内の未行動ユニットだけが動く(生産は委任しない) */
async function runDelegation(di: number): Promise<boolean> {
  const g = current();
  if (g.busy || g.over) return false;
  const del = g.delegations[di];
  if (!del || del.unit < 0) return false;
  const cmd = g.units[del.unit];
  if (!cmd || cmd.hp <= 0) {
    g.message = '師団長が全滅しています。部隊表の ⚑ で別のユニットを指定してください。';
    refresh();
    return false;
  }
  if (cmd.acted) {
    g.message = '師団長は行動済みのため、今ターンは委任できません。';
    refresh();
    return false;
  }
  const objTile = g.tiles.get(del.objectiveKey);
  if (!objTile) return false;
  // 範囲内の未行動ユニット(実ゲームのインデックス)を集め、セーブ形式のインデックスへ変換する
  const alive = g.units.filter((x) => x.hp > 0);
  const liveToSave = new Map<number, number>();
  alive.forEach((x, si) => liveToSave.set(g.units.indexOf(x), si));
  const scopeIndices: number[] = [];
  g.units.forEach((x, i) => {
    if (x.side === 'p' && x.hp > 0 && !x.acted && !x.carriedBy && distance(x, cmd) <= 8) {
      const si = liveToSave.get(i);
      if (si !== undefined) scopeIndices.push(si);
    }
  });
  g.busy = true;
  hud.setThinking(true);
  g.message = `師団${di + 1}が行動中…`;
  refresh();
  try {
    await requestPlan(g, {
      side: 'p',
      budgetMs: DELEGATION_BUDGET_MS,
      personality: 'balanced',
      ai: g.settings.aiP ?? 'latest',
      delegated: true,
      scopeIndices,
      fixedObjective: { at: { x: objTile.x, y: objTile.y, z: objTile.z }, name: objectiveName(g, objTile) },
    }, 'ally', { side: 'p' });
    settleCaptures(g, 'p');
    g.message = `師団${di + 1}の委任行動が終わりました。`;
  } catch {
    g.message = '委任に失敗しました。';
  }
  hud.setThinking(false);
  g.busy = false;
  refresh();
  return true;
}

/** 左右ペインの開閉に合わせて、盤面の表示範囲をペインの実幅ぶんずらす */
function applyPaneInsets(): void {
  const left = document.getElementById('pane-left');
  const right = document.getElementById('pane-right');
  renderer.setPaneInsets(
    left?.classList.contains('open') ? left.clientWidth : 0,
    right?.classList.contains('open') ? right.clientWidth : 0,
  );
}

const hud = createHud({
  onRightPaneToggle: (open) => {
    renderer.setProducePulse(open);
    if (open) {
      // 生産しやすいよう、自軍首都を表示範囲の中心へ寄せる(自ターン中のみ)。
      // この後に applyPaneInsets がペイン幅ぶんずらすので、首都はペインに隠れない位置に来る
      const g = game;
      if (g && !g.over && !g.busy) centerOnCapital('p');
    }
    applyPaneInsets();
  },
  onLeftPaneToggle: () => applyPaneInsets(),
  onProduce: (kind) => {
    const g = current();
    const t = g.selectedHex;
    if (t && produce(g, 'p', kind, t)) refresh();
  },
  onEndTurn: endTurn,
  onNewGame: newGame,
  onSave: () => {
    const g = game;
    if (!g) return;
    const label = mapData?.name ?? 'マップ';
    if (addSave(g, label, mapData, mapFileName, bgmSaveState())) {
      g.message = 'セーブしました。';
    } else {
      hud.showError('セーブは最大16件までです。ロード画面から不要なセーブを削除してください。');
      return;
    }
    refresh();
  },
  onLoad: () => {
    const entries = listSaves();
    if (entries.length === 0) {
      hud.showError('セーブデータがありません。');
      return;
    }
    setBgmScreen(true); // ロード画面の間は setting.mp3
    showSaveScreen(entries, {
      onLoad: async (i) => {
        const ok = await startFromSave(entries[i].data);
        if (!ok) hideLoading();
        return ok;
      },
      onDelete: (i) => deleteSave(i),
      onTutorial: () => startTutorial('save'),
      onNewGame: () => newGame(),
      onClose: () => setBgmScreen(false),
    });
  },
  onFitView: () => renderer.fitView(),
  onSelectUnit: (u) => {
    const g = current();
    g.pinnedInfo = null;
    g.selected = u;
    g.selectedHex = tileAt(g, u) ?? null;
    // 盤面クリックで選択したときと同じく、移動範囲を表示する(表示されないと次のクリックが行動確定になってしまう)
    if (!u.moved && !u.acted) {
      resupplyFromAdjacentSupply(g, u);
      resupplyNeighborsOfSupply(g, u); // 自分が補給ユニットなら、隣接する全ての自軍ユニットへ補給する
    }
    g.reach = u.moved || u.acted ? null : reachable(g, u);
    renderer.focusOn(u);
    refresh();
  },
  onMinimapPan: (fx, fy) => {
    const g = current();
    const world = renderer.worldSize();
    renderer.centerOnWorld(world.x + fx * world.w, world.y + fy * world.h);
    hud.drawMinimap(g, renderer.getViewport(), world);
  },
  onToggleCommander: (u) => toggleCommander(u),
  onSetObjective: (di, objectiveKey) => {
    const g = current();
    if (g.delegations[di]) g.delegations[di].objectiveKey = objectiveKey;
    refresh();
  },
  onSetAllySpeaker: (speaker) => {
    const g = current();
    g.allySpeaker = speaker;
    cmdSpeakers.ally = speaker; // 立ち絵も声に追随させる
    refresh();
  },
  onRunDelegation: (di) => {
    void runDelegation(di);
  },
  onReleaseDelegation: (di) => {
    const g = current();
    g.delegations.splice(di, 1);
    g.message = '師団を解散しました。';
    refresh();
  },
  onRunAllDelegations: () => {
    void (async () => {
      const g = current();
      for (let di = 0; di < g.delegations.length; di++) {
        if (g.over) break;
        await runDelegation(di);
      }
    })();
  },
  onStopThinking: () => {
    void aiPool.requestStop();
  },
  onShowIncome: () => {
    const g = current();
    hud.toggleIncome(describeIncome(g));
  },
  onStartSpectate: () => {
    startSpectate();
  },
  onStopSpectate: () => {
    stopSpectate();
  },
});

// カメラのスクロール・ズームに全体図の表示枠を追随させる
renderer.setCameraMoveHandler(() => {
  hud.hideUnitTip(); // カメラが動いたらホバーチップは消す(位置がずれるため)
  if (game) hud.drawMinimap(game, renderer.getViewport(), renderer.worldSize());
});

/**
 * プレイヤー攻撃の横取り。確認ポップアップを出し、OK／アニメーションで
 * 初めて状態へ反映する(キャンセルでは状態不変)。戦闘シーンの無い
 * 組み合わせ(歩兵・トラック・補給車等)ではアニメーションボタンなしで
 * OK／キャンセルのみ表示する。下ペインoffでは従来どおり即時攻撃。
 */
function onPlayerAttackRequest(attacker: Unit, defender: Unit): boolean {
  const g = current();
  if (!isBattleSceneEnabled()) return false;
  const canAnimate = canPlayBattleScene(g, attacker, defender);
  const f = forecastBattle(g, attacker, defender);
  if (!f) return false;
  g.busy = true;
  void (async () => {
    try {
      const choice = await confirmAttack(g, attacker, defender, f, { animation: canAnimate });
      if (choice === 'cancel') return;
      const params = choice === 'animation' ? buildBattleParams(g, attacker, defender, f) : null;
      attack(g, attacker, defender);
      g.selected = null;
      g.reach = null;
      if (params) {
        g.pendingFx = null;
        refresh();
        await playBattleScene(params, {
          onStart: () => { bgmSuspend(); stopSpeaking(); },
          onEnd: () => bgmResume(),
        });
      }
    } finally {
      g.busy = false;
      refresh();
    }
  })();
  return true;
}

const inputDeps: InputDeps = {
  getGame: current,
  refresh,
  onAttackRequest: onPlayerAttackRequest,
  // 降車候補が複数あるときの選択メニュー(移動と競合する場合は移動も選べる)
  onSelectCarrierRequest: (carrier, cargo, screen) => {
    const g = current();
    const actions = cargo.map((c) => ({
      label: `${g.defs[c.kind].name}(HP${c.hp})を選択`,
      run: () => {
        g.selected = c;
        g.reach = reachable(g, c);
        g.message = `${g.defs[c.kind].name}を選択。移動先をクリックすると発艦・降車します。`;
        refresh();
      },
    }));
    actions.push({
      label: `${g.defs[carrier.kind].name}を選択`,
      run: () => {
        g.selected = carrier;
        g.reach = carrier.moved ? null : reachable(g, carrier);
        g.message = `${g.defs[carrier.kind].name}を選択。移動先か攻撃対象をクリック。`;
        refresh();
      },
    });
    hud.showContext(screen.x, screen.y, '', actions);
    return true;
  },
  onDisembarkRequest: (carrier, tile, candidates, canMoveHere, screen) => {
    const g = current();
    const actions = candidates.map((c) => {
      const actionable = disembarkActionable(g, carrier, c);
      return {
        label: `${g.defs[c.kind].name}(HP${c.hp})を降車${actionable ? '(行動可)' : ''}`,
        run: () => {
          const launchDist = Math.abs(tile.x - carrier.x) + Math.abs(tile.y - carrier.y) + Math.abs(tile.z - carrier.z);
          if (disembarkUnit(g, carrier, tile, c)) {
            if (actionable && launchDist > 2) c.moved = true; // 直接発艦した分は移動済み
            if (actionable) {
              // 降車後に行動できる場合はそのユニットを選択して移動範囲を出す
              g.selected = c;
              g.reach = reachable(g, c);
            } else if (cargoList(g, carrier).length > 0) {
              g.selected = carrier;
              g.reach = carrier.moved ? null : reachable(g, carrier);
            } else {
              g.selected = null;
              g.reach = null;
            }
          }
          refresh();
        },
      };
    });
    if (canMoveHere) {
      actions.push({
        label: '移動',
        run: () => {
          moveUnit(g, carrier, tile, g.reach?.get(`${tile.x},${tile.y},${tile.z}`) ?? 0);
          g.reach = null;
          refresh();
        },
      });
    }
    hud.showContext(screen.x, screen.y, '', actions);
    return true;
  },
};

const boardCallbacks: BoardCallbacks = {
  onBoardReady: () => hideLoading(),
  onHexHover: (c, screen) => {
    const u = c ? unitAt(current(), c) : undefined;
    if (!u) { hud.hideUnitTip(); return; }
    hud.showUnitTip(screen.x, screen.y, describeUnitCompact(current(), u));
  },
  onHexClick: (c, screen) => {
    hud.hideContext();
    current().pinnedInfo = null; // 左クリックで右クリック固定表示を解除する
    handleHexClick(inputDeps, c, screen);
  },
  onHexRightClick: (c, screen) => {
    const g = current();
    if (!c) {
      hud.showContext(screen.x, screen.y, 'マップの外です', [
        { label: '全体表示', run: () => renderer.fitView() },
        { label: 'ターン終了', disabled: g.busy || g.over, run: endTurn },
      ]);
      return;
    }
    const t = tileAt(g, c);
    if (!t || t.terrain === 'fill') {
      hud.showContext(screen.x, screen.y, 'マップの外です', [
        { label: '全体表示', run: () => renderer.fitView() },
        { label: 'ターン終了', disabled: g.busy || g.over, run: endTurn },
      ]);
      return;
    }
    g.selectedHex = t;
    // ヘックス情報に、そのマスのユニット情報(燃料含む)も添える
    const occupant = unitAt(g, t);
    const html = occupant ? `${describeUnit(g, occupant)}<hr>${describeHex(g, t)}` : describeHex(g, t);
    // ユニットが居るヘックスでも、右クリックではヘックス情報を左ペインに固定表示する
    g.pinnedInfo = html;
    hud.showInfo(html);
    const actions: ContextAction[] = [];

    // 生産: メニュー内ではユニットを選ばず、そのヘックスを選択して右ペインを開く(生産は右ペインから)
    if (!g.busy && !g.over && !unitAt(g, t) && Object.keys(g.defs).some((kind) => canProduce(g, 'p', kind, t))) {
      actions.push({
        label: '生産する(右ペインを開く)',
        run: () => {
          g.selectedHex = t;
          refresh();
          hud.openPane('right');
        },
      });
    }

    const sel = g.selected;
    if (sel && sel.moved && !sel.acted && sel.from) {
      actions.push({ label: '移動を取り消す', run: () => undoSelectedMove(inputDeps) });
    }
    if (sel && !sel.acted) {
      actions.push({ label: '選択中の駒の行動を確定', run: () => confirmSelected(inputDeps) });
    }
    actions.push({ label: '全体表示', run: () => renderer.fitView() });
    actions.push({ label: 'ターン終了', disabled: g.busy || g.over, run: endTurn });
    hud.showContext(screen.x, screen.y, html, actions);
  },
};

matchMedia('(prefers-color-scheme: dark)').addEventListener('change', refresh);

async function boot(): Promise<void> {
  initBattleSceneToggle();
  setupCommander();
  // ゲーム内の右クリック(情報表示・生産メニュー)と競合するため、ブラウザ既定の右クリックメニューを抑止する
  // (テキスト入力欄の上だけは、貼り付け等のために既定メニューを残す)
  window.addEventListener('contextmenu', (e) => {
    if ((e.target as HTMLElement).closest('input, textarea')) return;
    e.preventDefault();
  });
  try {
    [mapData, fileDefs] = await Promise.all([loadMap(), loadThemeUnitDefs()]);
    // 起動時のセーブ判定: なければ通常起動、1件だけならそれを読み込み、複数なら選択画面を出す。
    // 設定画面は「新規ゲーム」を押したときにだけ表示する。
    // ただし、読み込みにマップファイルの選択が必要なセーブは、ファイルダイアログが
    // ユーザーのクリックからでないと開けないため、1件でも選択画面を経由させる
    const entries = listSaves();
    if (entries.length === 0) {
      showStartScreen();
    } else if (entries.length === 1 && !saveNeedsMapFile(entries[0].data)) {
      if (!(await startFromSave(entries[0].data))) startGame(DEFAULT_SETTINGS, true);
    } else {
      hideLoading();
      showSaveScreen(entries, {
        onLoad: async (i) => {
          const ok = await startFromSave(listSaves()[i].data);
          if (!ok) hideLoading();
          return ok;
        },
        onDelete: (i) => deleteSave(i),
        onTutorial: () => startTutorial('save'),
        onNewGame: () => pickHexmapThen(() => startGame(DEFAULT_SETTINGS, true)),
      });
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    hud.showError(`データの読み込みに失敗しました(${detail})。`);
    hideLoading();
  }
}

void boot();
