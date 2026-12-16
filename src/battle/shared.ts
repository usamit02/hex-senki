// @ts-nocheck
// 戦闘シーン共通: 定数・ユーティリティ・共有状態。
// テストページ(battle_param_test.html)から移植した描写コードは、モジュール間で
// 共有する可変状態を S に集約する。公開APIの型は types.ts 側で定義する。
import * as THREE from 'three';
export { THREE };
export function assetUrl(path) {
  return import.meta.env.BASE_URL + path;
}
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const clamp01 = v => Math.min(1, Math.max(0, v));
export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export const smooth = v => { v = clamp01(v); return v * v * (3 - 2 * v); };
export const lerp = (a, b, p) => a + (b - a) * p;
export const TYPE_LABEL = { ground:'地上', air:'航空', ship:'艦船', infantry:'歩兵' };
export const WEAPON_LABEL = { cannon:'主砲', missile:'ミサイル',
  missileIndirect:'ミサイル（間接）', autocannon:'機関砲', indirect:'間接射撃',
  torpedo:'魚雷', depthCharge:'爆雷' };
// ミサイル系（直接／間接）と間接系（間接射撃／ミサイル（間接））の判定
export const isMissileWeapon = w => w==='missile' || w==='missileIndirect';
export const isIndirectWeapon = w => w==='indirect' || w==='missileIndirect';
export const TYPE_SPEED = { ground:6.0, air:12.0, ship:2.5, infantry:0 };
export const MODEL_LABEL = { tank:'10式戦車', heli:'AH-1S', spg:'99式自走砲', carrier:'空母',
  destroyer:'護衛艦（まや型）', submarine:'潜水艦',
  missile_boat:'ミサイル艇（はやぶさ）', transport:'輸送艦（みうら）', ferry:'フェリー',
  jet:'戦闘機（F-35B）', sam:'03式中距離地対空誘導弾', armored:'87式偵察警戒車' };
// 武装の既定はモデル連動（手動で武装を選んだ後は上書きしない）
export const MODEL_DEFAULT_WEAPON = { tank:'cannon', heli:'missile', spg:'indirect',
  carrier:'missileIndirect', destroyer:'missileIndirect',
  submarine:'torpedo', missile_boat:'missileIndirect', transport:'cannon', ferry:'autocannon',
  jet:'missile', sam:'missileIndirect',
  armored:'autocannon' };
export const defaultWeaponForModel = model => MODEL_DEFAULT_WEAPON[model] || 'cannon';
export const CARRIER_SCALE = 0.32;  // 空母実寸248.8mをシーン用に縮小（全長約79.6m）
export const DESTROYER_SCALE = CARRIER_SCALE;  // 護衛艦も同じ縮尺（実寸161m→全長約51.5m）
export const SUBMARINE_SCALE = CARRIER_SCALE;  // 潜水艦も同じ縮尺（全長84m→全長約26.9m）
export const SHIP_MODELS = ['carrier','destroyer','submarine','missile_boat','transport','ferry'];
export const isShipModel = model => SHIP_MODELS.includes(model);
// 潜水艦が魚雷を撃つ場合（相手の爆雷を受ける場合も含む）は潜航状態で
// 描写する。海面y=0に対して船体全体が水面下に入る深さ
export const SUBMERGED_Y = -6.0;
// 03式のキャニスター起立: 登場時は輸送姿勢（水平から12°、GLBの
// LauncherLower 倒伏78°相当）から、間接ミサイルの発射角70°まで
// 一定速度で立てる。起立時間は接近照準と同じ2.8秒で、開始時刻は
// 発射時刻から逆算する（反撃側も同じ速度で間に合うよう逆算）
export const SAM_CANISTER_START_ELEV = 12 * Math.PI / 180;
export const SAM_LAUNCH_ELEV = 70 * Math.PI / 180;
export const SAM_RAISE_DUR = 2.8;
// 戦闘機（F-35B）は高空を飛ぶ描写にする：高度55m前後を飛び、カメラは
// 機体の下から仰角-12°で見上げるため、地上は画面の下1/4ほどに遠景と
// して入り、残りは青空になる。雲は飛行方向と逆に55m/sで流して
// スピード感を出す（AH-1Sの高度16m前後の描写は変えない）
export const JET_ALT = 55;
export const JET_CAM_EL = -12;
export const JET_CLOUD_SPEED = 55;
// 戦闘機の登場は画面奥から近づかせず、上空斜め上からの1機の
// コックピットアップから開始する。カメラが引きつつ斜め下からの
// アングルへ移動し、10機が映ったところで発射する（機体自体は
// 編隊のまま進む）。反撃側も同じカメラワークにするため、戦闘機が
// 反撃するフェーズだけ接近照準を2.4秒取る
export const JET_COCKPIT_LOCAL = [4.7, 1.9, 0];  // 機体ローカルのコックピット位置
export const JET_CAM_START_DIST = 8.5;           // コックピットアップの距離（m）
export const JET_CAM_START_EL = 34;              // 開始時は斜め上から見下ろす
export const JET_COUNTER_APPROACH_DUR = 2.4;     // 反撃側のコックピットアップ〜引き
export const JET_DISSIPATE_Y = 20;               // 撃墜機が爆発霧散する高度（m）
export const JET_CAM_MIN_Y = 9;                  // 着弾カメラが地下へ行かない下限（m）
// 戦闘機の離散先の画面基準方向（x:画面右、y:画面上、
// z:カメラへ向かう手前。負のzは画面の奥）。全機に1つずつ割り当て、
// 着弾時の回避でバラバラの方向へ離散させる
export const JET_SCREEN_DIRS = [
  [ 0.15, 0.55,-1.00],  // 奥・上
  [-0.20,-0.50,-1.00],  // 奥・下
  [ 0.30, 0.60, 0.75],  // 手前・上
  [-0.35,-0.55, 0.70],  // 手前・下
  [-1.00, 0.45,-0.25],  // 左・上
  [ 1.00,-0.40,-0.20],  // 右・下
  [-1.00,-0.35, 0.35],  // 左・下
  [ 1.00, 0.50, 0.30],  // 右・上
  [ 0.55,-0.15,-1.00],  // 奥・右
  [-0.55, 0.20, 0.80],  // 手前・左
];
// 着弾時の回避は敵画面へのカットから0.3秒の間をおいて開始し、
// 各機1回だけの曲芸をゆっくり見せるため、防御側が戦闘機の
// フェーズは着弾区間を延ばす（撃墜機が炎上煙を引きつつゆっくり
// 墜落して高度20mくらいで爆発霧散するまでの時間も含まれる）
export const JET_EVADE_DELAY = 0.3;
export const JET_SCATTER_EXTRA = 2.6;
export const JET_SCATTER_SCALE = 0.34;  // 全機が画面外へ出ない程度の離散量
export const MODEL_SPACING = { tank:8, heli:16, spg:11, carrier:0, destroyer:0, submarine:0, missile_boat:0, transport:0, ferry:0, jet:15, sam:9, armored:8 };  // 横間隔（AH-1Sはローター直径13.4m、99式は全長12.43m、F-35Bは全幅10.79mのため広げる）
export const MODEL_ROW_GAP = { tank:10, heli:16, spg:14, carrier:0, destroyer:0, submarine:0, missile_boat:0, transport:0, ferry:0, jet:18, sam:15, armored:11 };  // 列間隔（99式・F-35B・03式は全長が長いため広げる）
export const TRACK_PITCH = { tank:0.1976, spg:0.1986 };     // 履帯リンクのピッチ（明暗スクロールの周期）
export const TRACK_LOOP = { tank:1.581, spg:1.589, armored:3.644 };  // Drive1ループで進む距離（戦車・99式はリンク8コマ分、25式は車輪1回転＝円周）

export const BS = {
  renderer: null, scene: null, camera: null, sun: null, lastCameraLook: null,
  currentQuality: 'standard', shadowFrame: 0, qualityTextures: [], nearFadeUniforms: null,
  grassGroundTex: null, groundMat: null, ground: null, seaSurface: null, softTex: null,
  cloudScroll: 0, cloudSpeedCurrent: 0, jetPresent: false, cloudMats: [],
  jetCloudMesh: null, cloudMesh: null, applyQualityDone: false,
  vegGroup: null, vegStats: { instances:0, triangles:0, drawCalls:0, nearTrees:0, farTrees:0, grass:0, townTrees:0 },
  vegCells: [], grassInstances: [], grassCandidates: [], vegInstances: [], vegSpecies: {}, townTreeCells: [],
  townGroup: null, townKey: null,
  townStats: { stage:'none', variant:'ground', buildings:0, houses:0, roads:0, streetTrees:0, smallTrees:0, checksum:0 },
  buildingPartsCache: null, smallTreeGeoCache: null,
  terrainGroup: null, terrainKey: null, currentFacilityZones: [],
  terrainStats: { active:false, seed:null, atk:null, def:null, around:[], extraTrees:0, bgBuildings:0, checksum:0,
    treesVisible:0, treesHidden:0, grassHidden:0, marshTrees:0, marshExtraTrees:0,
    roadPlan:null, roadSegments:0, roadStreetTrees:0, riverPlan:null, riverSegments:0, facilities:[] },
  templates: { tank:null, heli:null, spg:null, carrier:null, destroyer:null, submarine:null, missile_boat:null, transport:null, ferry:null, jet:null, sam:null, armored:null },
  clips: { tank:null, heli:null, spg:null, carrier:null, destroyer:null, submarine:null, missile_boat:null, transport:null, ferry:null, jet:null, sam:null, armored:null },
  units: { A:[], B:[] }, phases: [], projectiles: [], scheduledFx: [],
  unitGroup: null, projGroup: null,
  simTime: 0, T_END: 0, paused: false, playing: false, ended: false,
  currentParams: null, currentPhaseLabel: '—', resolvePlay: null,
  smokePool: null, firePool: null, flashTex: null, flashes: [],
  vegReady: false, vegPromise: null, modelPromises: {},
  hooks: {
    setPhase: (_t) => {}, setNames: (_t) => {}, setMessage: (_t) => {},
    setControlsEnabled: (_v) => {}, setPausedLabel: (_v) => {}, onFirstFrame: () => {},
  },
};
