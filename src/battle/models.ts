// @ts-nocheck
// テストページ(battle_param_test.html)からの移植。公開APIの型は types.ts / index.ts 側。
import { BS, CARRIER_SCALE, JET_ALT, JET_SCATTER_SCALE, JET_SCREEN_DIRS, MODEL_ROW_GAP, MODEL_SPACING, SAM_CANISTER_START_ELEV, SAM_LAUNCH_ELEV, THREE, TRACK_PITCH, clamp, clamp01, defaultWeaponForModel, isIndirectWeapon, isShipModel, lerp, mulberry32, smooth } from './shared';
import { collectMergeItems, makeUnitMaterial, mergeMeshes } from './merge';
import { currentPhase } from './scene';
export function sph(r,azDeg,elDeg,out){
  const az=THREE.MathUtils.degToRad(azDeg), el=THREE.MathUtils.degToRad(elDeg);
  out.set(r*Math.cos(el)*Math.cos(az), r*Math.sin(el), r*Math.cos(el)*Math.sin(az));
  return out;
}
export function formationR(count, model){
  if(model==='carrier') return 64;  // 縮尺0.32で全長約79.6mの1隻が収まる距離
  if(model==='destroyer') return 46;  // 縮尺0.32で全長約51.5mの1隻が収まる距離
  if(model==='submarine') return 30;  // 縮尺0.32で全長約26.9mの1隻が収まる距離
  if(model==='missile_boat') return 22;  // 縮尺0.32で全長約16.0mの1隻が収まる距離
  if(model==='transport') return 34;  // 縮尺0.32で全長約31.4mの1隻が収まる距離
  if(model==='ferry') return 48;  // 全長約140m相当に正規化し縮尺0.32で約44.8m
  const cols=Math.ceil(count/2), width=Math.max(0,(cols-1)*MODEL_SPACING[model||'tank']);
  if(model==='heli') return 20 + width*0.78;
  if(model==='jet') return 24 + width*0.78;  // 10機で約71m（全長15.6m・横間隔15m）
  if(model==='spg') return 18 + width*0.65;  // 10機で約47m（全長12.43m・横間隔11m）
  if(model==='sam') return 20 + width*0.65;  // 10両で約43m（全長11.43m・横間隔9m）
  return 15 + width*0.6;
}
// 空母・護衛艦・潜水艦モデルは、タイプ欄が地上等のままでも艦船として
// 扱う。モデルだけ替えてタイプを替え忘れると、1隻なのに撃破対象に
// 入って残骸の黒変色が付き、反撃側が撃破済み扱いで弾が出なくなるため
export function isShipSpec(spec){
  return !!spec && (spec.type === 'ship' || isShipModel(spec.model));
}
export function sideSpec(side){
  return BS.currentParams ? (side==='A'?BS.currentParams.atk:BS.currentParams.def) : null;
}
export function sideAimY(side){
  const m = sideModel(side);
  return m==='carrier' ? 5.5 : m==='destroyer' ? 4.0 : m==='submarine' ? 1.6
    : m==='missile_boat' ? 2.2 : m==='transport' ? 3.2 : m==='ferry' ? 5.0
    : m==='sam' ? 3.2 : m==='armored' ? 1.2 : 1.0;
}
export function sideModel(side){
  if(!BS.currentParams) return 'tank';
  return (side==='A'?BS.currentParams.atk:BS.currentParams.def).model || 'tank';
}
export function sideAz(side, far){ return side==='A' ? (far?48:32) : (far?132:148); }
export function sideDir(side){ return side==='A' ? 1 : -1; }
export function formationCenter(list, out){
  out.set(0,0,0);
  const alive=list.filter(u=>!u.wrecked);
  const src=alive.length?alive:list;
  // 戦闘機の接近・離散オフセットを除いた編隊本来の中心を返す
  // （カメラや照準が離散する機体を追いかけて画面外へ出ないように）
  for(const u of src){
    out.add(u.group.position);
    if(u.jetOffsetApplied) out.sub(u.jetOffsetApplied);
  }
  out.divideScalar(src.length);
  return out;
}

/* テンプレート準備: ユニットはGLBのパーツ構造と元マテリアルのまま描画する。
   例外は戦車のキャタピラ（履帯リンク）だけで、統合メッシュ＋明暗スクロールに
   置き換える。ホイール類は元の独立パーツのままDriveクリップで回転させる。
   影は低ポリプロキシだけが落とす（本体を影パスへ描く負荷対策として維持） */
export const shadowProxyMat = new THREE.MeshBasicMaterial({
  colorWrite:false, depthWrite:false, depthTest:false });
export function makeShadowProxy(boxes){
  const pos = [], nor = [], idx = []; let base = 0;
  for(const [sx, sy, sz, cx, cy, cz] of boxes){
    const g = new THREE.BoxGeometry(sx, sy, sz);
    g.translate(cx, cy, cz);
    const p = g.attributes.position, n = g.attributes.normal;
    for(let i = 0; i < p.count; i++){
      pos.push(p.getX(i), p.getY(i), p.getZ(i));
      nor.push(n.getX(i), n.getY(i), n.getZ(i));
    }
    const ia = g.index.array;
    for(let i = 0; i < ia.length; i++) idx.push(ia[i] + base);
    base += p.count;
    g.dispose();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setIndex(idx);
  const mesh = new THREE.Mesh(geo, shadowProxyMat);
  mesh.name = 'ShadowProxy';
  mesh.castShadow = true; mesh.receiveShadow = false;
  mesh.renderOrder = -1;
  return mesh;
}
// 履帯リンクだけを集めて統合ジオメトリを作る（aTrackS＝経路上の位置付き）
export function buildTrackGeometry(sceneRoot, pitch){
  sceneRoot.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(sceneRoot.matrixWorld).invert();
  const items = [];
  sceneRoot.traverse(node => {
    if(!node.isMesh) return;
    // 祖先（自身含む）の履帯リンク名から経路位置を求める
    let link = null;
    for(let n = node; n; n = n.parent){
      link = /^TrackLink_[LR]_(\d+)$/.exec(n.name);
      if(link) break;
    }
    if(!link) return;
    items.push({ mesh:node,
      matrix:new THREE.Matrix4().multiplyMatrices(inv, node.matrixWorld),
      trackS:(parseInt(link[1]) - 1) * pitch });
  });
  return mergeMeshes(items);
}
export function prepareTrackedTemplate(sceneRoot, model, shadowBoxes){
  // 履帯リンクの独立パーツを取り除き、統合メッシュに置き換える
  const trackMesh = new THREE.Mesh(buildTrackGeometry(sceneRoot, TRACK_PITCH[model]), null);
  trackMesh.name = 'MergedTrack';
  trackMesh.userData.mergedUnit = true;
  const links = [];
  sceneRoot.traverse(n => { if(/^TrackLink_[LR]_\d+$/.test(n.name)) links.push(n); });
  for(const n of links) if(n.parent) n.parent.remove(n);
  sceneRoot.add(trackMesh);
  sceneRoot.add(makeShadowProxy(shadowBoxes));
  return sceneRoot;
}
export function prepareTankTemplate(sceneRoot){
  return prepareTrackedTemplate(sceneRoot, 'tank', [
    [6.48, 1.5, 3.2, 0.34, 0.75, 0],     // 車体
    [3.7, 0.9, 2.9, 0.4, 1.95, 0]]);    // 砲塔
}
export function prepareSpgTemplate(sceneRoot){
  return prepareTrackedTemplate(sceneRoot, 'spg', [
    [7.35, 1.7, 3.2, -0.2, 0.85, 0],     // 車体
    [4.41, 2.0, 2.95, -0.55, 2.9, 0]]);  // 大型砲塔（上面3.90m）
}
export function prepareCarrierTemplate(sceneRoot){
  // 影プロキシは実寸座標で置き、ユニット側の縮尺（0.32）で一緒に縮む
  sceneRoot.add(makeShadowProxy([
    [248, 20, 38, 0, 10, 0],        // 船体＋飛行甲板
    [52, 34, 13, -6, 37, 13]]));    // アイランド
  return sceneRoot;
}
export function prepareDestroyerTemplate(sceneRoot){
  return prepareShipTemplate(sceneRoot, [
    [161, 10, 21, 0, 3, 0],         // 船体
    [72, 18, 20, 4, 16, 0],         // 上部構造
    [10, 20, 8, 18, 35, 0]]);       // マスト
}
export function prepareMissileBoatTemplate(sceneRoot){
  return prepareShipTemplate(sceneRoot, [
    [50, 4, 8.4, 0, 1, 0],          // 船体
    [16, 6, 7, 2, 5, 0],            // 艦橋
    [3, 9, 3, 6, 11, 0]]);          // マスト
}
export function prepareTransportTemplate(sceneRoot){
  return prepareShipTemplate(sceneRoot, [
    [98, 8, 14, 0, 2, 0],           // 船体
    [30, 10, 12, -6, 9, 0],         // 艦橋・上部構造
    [4, 12, 4, 2, 18, 0]]);         // マスト
}
export function prepareFerryTemplate(sceneRoot){
  // フェリーGLBは素のSketchfabモデルで、寸法・向き・原点が他艦と違う。
  // マテリアル統合後に全長約140m相当へ正規化し、中心と喫水を合わせる
  prepareShipTemplate(sceneRoot, []);
  const box = new THREE.Box3().setFromObject(sceneRoot);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const inner = new THREE.Group();
  inner.name = 'FerryNormalized';
  for(const child of [...sceneRoot.children]) inner.add(child);
  const length = Math.max(size.x, size.z);
  const s = length > 0 ? 140 / length : 1;
  inner.scale.setScalar(s);
  if(size.z > size.x) inner.rotation.y = Math.PI / 2;
  inner.position.set(-center.x * s, -box.min.y * s - 6, -center.z * s);
  if(size.z > size.x){
    // 回転後はローカルz中心がワールドxへ移るため中心合わせを回し直す
    inner.position.set(center.z * s, -box.min.y * s - 6, -center.x * s);
  }
  sceneRoot.add(inner);
  sceneRoot.add(makeShadowProxy([
    [140, 10, 22, 0, 2, 0],         // 船体
    [90, 14, 20, -8, 12, 0]]));     // 上部構造
  return sceneRoot;
}
function prepareShipTemplate(sceneRoot, shadowBoxes){
  // 護衛艦は添付GLBを約1.9MBへ変換したもの（約25.5万三角形。
  // 繰り返し部品はインスタンスのまま残っている）を使うため、
  // 部品のままでは描画命令数が多すぎる。マテリアル単位で頂点を
  // 焼き込んで統合し、命令数を
  // マテリアル数（約34）程度に抑える。発射マーカーは残し、照準は
  // ダミーの AimPivot で受ける（艦自体は回さない）
  sceneRoot.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(sceneRoot.matrixWorld).invert();
  const segments = [];
  const groups = new Map();  // material -> {material, corners}
  sceneRoot.traverse(node => {
    if(!node.isMesh) return;
    const geo = node.geometry;
    const mats = Array.isArray(node.material) ? node.material : [node.material];
    const parts = geo.groups && geo.groups.length ? geo.groups
      : [{ start:0,
           count: geo.index ? geo.index.count
                            : geo.attributes.position.count,
           materialIndex:0 }];
    const matrix = new THREE.Matrix4().multiplyMatrices(inv, node.matrixWorld);
    const normalMatrix = new THREE.Matrix3().getNormalMatrix(matrix);
    for(const part of parts){
      const material = mats[part.materialIndex || 0] || mats[0];
      if(!groups.has(material)) groups.set(material, { material, corners:0 });
      groups.get(material).corners += part.count;
      segments.push({ geo, material, matrix, normalMatrix,
                      start:part.start, count:part.count });
    }
  });
  for(const g of groups.values()){
    g.pos = new Float32Array(g.corners * 3);
    g.nor = new Float32Array(g.corners * 3);
    g.uv = new Float32Array(g.corners * 2);
    g.cursor = 0;
  }
  const v = new THREE.Vector3(), nv = new THREE.Vector3();
  for(const seg of segments){
    const g = groups.get(seg.material);
    const posAttr = seg.geo.attributes.position;
    const norAttr = seg.geo.attributes.normal;
    const uvAttr = seg.geo.attributes.uv;
    const index = seg.geo.index;
    for(let i = 0; i < seg.count; i++){
      const vi = index ? index.getX(seg.start + i) : seg.start + i;
      v.fromBufferAttribute(posAttr, vi).applyMatrix4(seg.matrix);
      nv.fromBufferAttribute(norAttr, vi).applyMatrix3(seg.normalMatrix)
        .normalize();
      const c = g.cursor++;
      g.pos[c*3] = v.x; g.pos[c*3+1] = v.y; g.pos[c*3+2] = v.z;
      g.nor[c*3] = nv.x; g.nor[c*3+1] = nv.y; g.nor[c*3+2] = nv.z;
      g.uv[c*2] = uvAttr ? uvAttr.getX(vi) : 0;
      g.uv[c*2+1] = uvAttr ? uvAttr.getY(vi) : 0;
    }
  }
  const markers = {};
  for(const name of ['MissileL', 'MissileR', 'Muzzle'])
    markers[name] = sceneRoot.getObjectByName(name);
  for(const child of [...sceneRoot.children]) sceneRoot.remove(child);
  for(const g of groups.values()){
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(g.pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(g.nor, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(g.uv, 2));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, g.material);
    mesh.name = 'MergedShip_' + (g.material.name || 'material');
    mesh.frustumCulled = true;
    sceneRoot.add(mesh);
  }
  for(const name of ['MissileL', 'MissileR', 'Muzzle'])
    if(markers[name]) sceneRoot.add(markers[name]);
  const aimPivot = new THREE.Object3D(); aimPivot.name = 'AimPivot';
  sceneRoot.add(aimPivot);
  // 影プロキシは実寸座標で置き、ユニット側の縮尺（0.32）で一緒に縮む
  if(shadowBoxes.length) sceneRoot.add(makeShadowProxy(shadowBoxes));
  return sceneRoot;
}
export function prepareSubmarineTemplate(sceneRoot){
  // 潜水艦は部品28個と少ないため統合はしない。照準はダミーの
  // AimPivot で受ける（艦自体は回さない。ミサイルはセイル後方
  // デッキの MissileL/R から交互に発射）
  const aimPivot = new THREE.Object3D(); aimPivot.name = 'AimPivot';
  sceneRoot.add(aimPivot);
  // 影プロキシは実寸座標で置き、ユニット側の縮尺（0.32）で一緒に縮む
  sceneRoot.add(makeShadowProxy([
    [84, 8, 12, 0, 0, 0],           // 船体
    [12, 6, 5, 19, 6, 0]]));        // セイル
  return sceneRoot;
}
export function prepareHeliTemplate(sceneRoot){
  sceneRoot.add(makeShadowProxy([
    [5.5, 1.8, 1.6, 1.8, 1.9, 0],        // 胴体
    [7.0, 0.7, 0.7, -4.5, 2.2, 0],       // テールブーム
    [1.2, 0.3, 3.3, 0.8, 1.4, 0]]));     // スタブウィング
  return sceneRoot;
}
// 部品数の多い新モデル（戦闘機・03式・25式）は、可動部ごとに静止部を
// 統合メッシュ化する。色・金属度・粗さ・発光・factionは mergeMeshes の
// 頂点属性で保持され、半透明部（キャノピー・センサーガラス）は別に統合する
export function isTransparentMesh(mesh){
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some(m => m && m.transparent);
}
export const MERGE_KEEP_NAMES = new Set(['Muzzle', 'MissileL', 'MissileR']);
// parent 配下（excludeRoots のサブツリーを除く）のメッシュを統合し、
// 元パーツを取り除いて統合メッシュを parent に付ける
export function mergePartition(parent, excludeRoots, name){
  const excluded = new Set(excludeRoots || []);
  const items = collectMergeItems(parent,
    node => excluded.has(node),
    (node, item) => { item.transparent = isTransparentMesh(node); });
  const opaque = items.filter(i => !i.transparent);
  const transparent = items.filter(i => i.transparent);
  for(const child of [...parent.children]){
    if(excluded.has(child) || MERGE_KEEP_NAMES.has(child.name)) continue;
    // 可動部・マーカーを含む子は残す（通常は直接の子）
    let keep = false;
    child.traverse(n => {
      if(excluded.has(n) || MERGE_KEEP_NAMES.has(n.name)) keep = true;
    });
    if(!keep) parent.remove(child);
  }
  const addMerged = (list, kind) => {
    if(!list.length) return;
    const mesh = new THREE.Mesh(mergeMeshes(list), null);
    mesh.name = name + (kind === 'transparent' ? 'Glass' : '');
    mesh.userData.mergedUnit = true;
    mesh.userData.mergedKind = kind;
    mesh.frustumCulled = true;
    parent.add(mesh);
  };
  addMerged(opaque, 'opaque');
  addMerged(transparent, 'transparent');
}
export function prepareJetTemplate(sceneRoot){
  // 照準の首振り用に全体を AimGroup に入れ、俯仰はダミーの AimPivot で受ける
  // （機体自体は水平のまま。ミサイル発射位置は MissileL/R）
  const aimGroup = new THREE.Group(); aimGroup.name = 'AimGroup';
  for(const child of [...sceneRoot.children]) aimGroup.add(child);
  sceneRoot.add(aimGroup);
  const aimPivot = new THREE.Object3D(); aimPivot.name = 'AimPivot';
  aimGroup.add(aimPivot);
  mergePartition(aimGroup, [aimPivot], 'MergedJet');
  sceneRoot.add(makeShadowProxy([
    [10.5, 0.8, 2.2, 0, 1.3, 0],       // 胴体
    [2.2, 0.4, 8.6, -1.0, 1.2, 0]]));  // 主翼
  return sceneRoot;
}
export function prepareSamTemplate(sceneRoot){
  // 車輪部品（名前で車軸・左右が分かるもの＋元のタイヤ/リム/ハブ）を
  // 車軸中心の Wheel ノードへ集め、走行時に回転できるようにする
  const wheelCenters = [3.9, 2.45, -1.9, -3.35];  // 車軸x（半径0.65m）
  const wheels = [];
  for(let axle = 0; axle < 4; axle++){
    for(const sideSign of [-1, 1]){
      const wheel = new THREE.Group();
      wheel.name = 'Wheel_' + axle + '_' + (sideSign < 0 ? 'L' : 'R');
      wheel.position.set(wheelCenters[axle], 0.65, sideSign * 1.05);
      sceneRoot.add(wheel);
      wheels.push({ wheel, axle, sideSign });
    }
  }
  sceneRoot.updateMatrixWorld(true);
  const partRe = /^(Tread|Sidewall|RimRing|HubCap|WheelBolt|RimHole|Valve)_(\d+)_(-?1)(?:_|$)/;
  const assigned = [];
  for(const child of [...sceneRoot.children]){
    if(!child.isMesh) continue;
    let target = null;
    const m = partRe.exec(child.name);
    if(m){
      target = wheels.find(w => w.axle === parseInt(m[2])
        && w.sideSign === parseInt(m[3]));
    } else if(/^(tire|rim|hub)_\d+$/.test(child.name)){
      const c = new THREE.Box3().setFromObject(child).getCenter(new THREE.Vector3());
      let best = 1e9;
      for(const w of wheels){
        const d = (c.x - w.wheel.position.x) ** 2
                + (c.z - w.wheel.position.z) ** 2;
        if(d < best){ best = d; target = w; }
      }
    }
    if(target) assigned.push([target.wheel, child]);
  }
  for(const [wheel, child] of assigned) wheel.attach(child);
  for(const { wheel } of wheels) mergePartition(wheel, [], 'Merged' + wheel.name);
  // 発射機は構造上旋回できず、LauncherPivot でキャニスターを上下に
  // 動かすだけ。水平に近い輸送姿勢から発射角まで立てる
  // （俯仰の照準値はダミーの AimPivot で受ける）
  const launcherBase = sceneRoot.getObjectByName('LauncherBase');
  const launcherPivot = sceneRoot.getObjectByName('LauncherPivot');
  const aimPivot = new THREE.Object3D(); aimPivot.name = 'AimPivot';
  sceneRoot.add(aimPivot);
  if(launcherPivot) mergePartition(launcherPivot, [], 'MergedLauncher');
  mergePartition(sceneRoot,
    [launcherBase, aimPivot, ...wheels.map(w => w.wheel)].filter(Boolean),
    'MergedSamHull');
  sceneRoot.add(makeShadowProxy([
    [11.4, 2.6, 3.2, 0, 1.6, 0]]));     // 車体
  // キャニスターの影は起立に追随させるため LauncherPivot の子にする
  // （ローカル座標ではキャニスターは +Y 方向へ伸びる）
  if(launcherPivot)
    launcherPivot.add(makeShadowProxy([
      [1.8, 5.5, 2.6, -0.85, 2.75, 0]]));
  return sceneRoot;
}
export function prepareArmoredTemplate(sceneRoot){
  const turret = sceneRoot.getObjectByName('Turret');
  const barrel = sceneRoot.getObjectByName('Barrel');
  const wheels = [];
  sceneRoot.traverse(n => { if(/^Wheel_(\d+_[LR]|[FMR][LR])$/.test(n.name)) wheels.push(n); });
  for(const wheel of wheels) mergePartition(wheel, [], 'Merged' + wheel.name);
  if(barrel) mergePartition(barrel, [], 'MergedBarrel');
  if(turret) mergePartition(turret,
    [sceneRoot.getObjectByName('BarrelPivot')].filter(Boolean), 'MergedTurret');
  mergePartition(sceneRoot, [turret, ...wheels].filter(Boolean), 'MergedArmoredHull');
  sceneRoot.add(makeShadowProxy([
    [7.8, 1.9, 3.0, 0, 1.1, 0],        // 車体
    [3.2, 1.0, 2.6, 0.2, 2.4, 0]]));   // 砲塔
  return sceneRoot;
}

export function buildUnit(side, spec, row, col, zPos, rng){
  const type=spec.type, model=spec.model||'tank';
  const root=BS.templates[model].clone(true);
  // 本体は元パーツ・元マテリアルのまま。影は低ポリプロキシだけが落とす。
  // 統合メッシュ（キャタピラ／新モデルの静止部）だけ1両専用マテリアル
  // （明暗スクロール・残骸の黒変色用）。半透明統合部は別マテリアル
  const isMergedModel = ['jet','sam','armored'].includes(model);
  const trackMaterial = (model==='heli' || isShipModel(model))
    ? null : makeUnitMaterial(TRACK_PITCH[model],
        isMergedModel ? { doubleSide:true } : null);
  const mergedGlassMaterial = isMergedModel
    ? makeUnitMaterial(null, { transparent:true, doubleSide:true }) : null;
  let mergedMeshCount = 0;
  // 陣営色: faction マテリアルと統合メッシュの uFactionColor を陣営色へ差し替える
  const factionColor = spec.side==='e' ? new THREE.Color(0xdc2626) : new THREE.Color(0x2563eb);
  if(trackMaterial) trackMaterial.userData.uniforms.uFactionColor.value.copy(factionColor).multiplyScalar(1.8);
  if(mergedGlassMaterial) mergedGlassMaterial.userData.uniforms.uFactionColor.value.copy(factionColor).multiplyScalar(1.8);
  root.traverse(o=>{
    if(!o.isMesh) return;
    if(o.material && o.material.name==='faction'){
      o.material=o.material.clone(); o.material.color.copy(factionColor);
    }
    o.receiveShadow = o.name!=='ShadowProxy';
    if(o.name!=='ShadowProxy') o.castShadow=false;
    if(o.name==='MergedTrack') o.material=trackMaterial;
    if(o.userData.mergedKind){
      mergedMeshCount++;
      o.material = o.userData.mergedKind==='transparent'
        ? mergedGlassMaterial : trackMaterial;
    }
  });
  let turret, pivot, muzzle, missileL=null, missileR=null, rotorDisc=null;
  let barrelParts=null, wheels=null, launcherPivot=null;
  if(model==='heli'){
    turret=root.getObjectByName('GunTurret');
    turret.rotation.order='YZX';  // 旋回(Y)→俯仰(Z)の順に効かせる
    pivot=turret;
    // フェリー等、武装マーカーの無い艦船は照準ダミーを発射点の代わりにする
    muzzle=root.getObjectByName('Muzzle') || turret;
    missileL=root.getObjectByName('MissileL');
    missileR=root.getObjectByName('MissileR');
    rotorDisc=root.getObjectByName('RotorDisc');
    // ローターは半透明ブレード＋半透明円盤で高速回転を表現する
    for(const name of ['MainRotor','TailRotor']){
      const node=root.getObjectByName(name);
      if(node) node.traverse(o=>{
        if(o.isMesh){ o.material=o.material.clone();
          o.material.transparent=true; o.material.opacity=0.38; }
      });
    }
    if(rotorDisc) rotorDisc.traverse(o=>{
      if(o.isMesh){ o.material=o.material.clone();
        o.material.transparent=true; o.material.opacity=0.14;
        o.material.depthWrite=false; o.material.side=THREE.DoubleSide; }
    });
  } else if(model==='jet'){
    turret=root.getObjectByName('AimGroup');
    pivot=root.getObjectByName('AimPivot');
    muzzle=root.getObjectByName('Muzzle');
    missileL=root.getObjectByName('MissileL');
    missileR=root.getObjectByName('MissileR');
    barrelParts=[];
  } else if(model==='sam'){
    // 発射機は旋回せず、キャニスターは輸送姿勢から発射角まで
    // まっすぐ立てるだけ（俯仰の照準値はダミーで受ける）
    turret=root.getObjectByName('LauncherBase');
    launcherPivot=root.getObjectByName('LauncherPivot');
    pivot=root.getObjectByName('AimPivot');
    muzzle=root.getObjectByName('Muzzle');
    missileL=root.getObjectByName('MissileL');
    missileR=root.getObjectByName('MissileR');
    barrelParts=[];
    wheels=[];
    root.traverse(n=>{ if(/^Wheel_(\d+_[LR]|[FMR][LR])$/.test(n.name)) wheels.push(n); });
  } else if(isShipModel(model)){
    // 護衛艦の照準はダミーで受け、艦自体は回さない
    // （ミサイルは前部VLSの MissileL/R から交互に発射）
    turret=model==='carrier'
      ? (root.getObjectByName('CIWS_Fwd') || root)
      : root.getObjectByName('AimPivot');
    pivot=turret;
    // フェリー等、武装マーカーの無い艦船は照準ダミーを発射点の代わりにする
    muzzle=root.getObjectByName('Muzzle') || turret;
    missileL=root.getObjectByName(model==='carrier' ? 'SeaRAM_Fwd' : 'MissileL');
    missileR=root.getObjectByName(model==='carrier' ? 'SeaRAM_Aft' : 'MissileR');
    barrelParts=[];
  } else {
    turret=root.getObjectByName('Turret');
    pivot=root.getObjectByName('BarrelPivot');
    muzzle=root.getObjectByName('Muzzle');
    missileL=root.getObjectByName('MissileL');
    missileR=root.getObjectByName('MissileR');
    // 反動は砲身まわりのパーツとMuzzleをまとめて前後させる
    barrelParts = pivot.children.map(n => ({ node:n, baseX:n.position.x }));
    if(model==='armored'){
      wheels=[];
      root.traverse(n=>{ if(/^Wheel_(\d+_[LR]|[FMR][LR])$/.test(n.name)) wheels.push(n); });
    }
  }
  const rowGap = MODEL_ROW_GAP[model];
  const x = isShipModel(model) ? (side==='A'?-64:64)
    : side==='A' ? (row===0?-65:-65-rowGap) : (row===0?60:60+rowGap);
  let baseY=0;
  if(type==='air') baseY = model==='jet'
    ? JET_ALT + row*4 + (col%3)*2   // 戦闘機は高空（55m前後）
    : 16 + row*3 + (col%3)*1.5;     // AH-1Sは従来どおり低空
  if(type==='ship') baseY=isShipModel(model) ? 0 : -0.4;
  if(isShipModel(model)) root.scale.setScalar(CARRIER_SCALE);  // 艦船は全て同じ縮尺0.32
  root.position.set(x, baseY, zPos);
  if(side==='B') root.rotation.y=Math.PI;
  const u={ side, type, model, row, col, group:root, turret, pivot, muzzle,
    missileL, missileR, rotorDisc, barrelParts, wheels, launcherPivot,
    mergedMeshCount, trackMaterial, mergedGlassMaterial, trackPhase:0,
    wrecked:false, falling:false, fallT:0, landed:false, dissipated:false,
    dissipateY:null, dissipateT:null,
    smokeAcc:0, recoil:0,
    baseY, initYaw:0, initElev:0, aimYaw:0, aimElev:0, convDelay:0, convDur:1,
    // 03式キャニスターの仰角（水平=0）。間接ミサイルのときは輸送姿勢
    // 12°から登場し、発射角70°まで立てる。ミサイルを撃たない場合
    // （機銃での攻撃・反撃、攻撃を受けるだけ）は水平状態にする
    launcherElev: model==='sam'
      ? (spec.weapon==='missileIndirect' ? SAM_CANISTER_START_ELEV : 0)
      : null,
    samRaise:null,
    // 戦闘機の離散（simTime基準の決定的オフセット＋曲芸飛行）。
    // 航空タイプの戦闘機だけに付ける（地上タイプ代用時は従来動作）
    jetSegs:null, jetOffsetApplied:new THREE.Vector3(),
    jetScatterVec:null, jetScatterScreen:null, jetScatterYaw:0,
    jetScatterDelay:0, jetManeuverDur:2.4, jetManeuverAngleDeg:0,
    jetManeuver:0, jetRollDir:1,
    baseYaw: side==='B' ? Math.PI : 0,
    sway:null, mixer:null, rotorFactor:1,
    hp: type==='ship' ? clamp(spec.count || 10, 1, 10) : null,
    maxHp: type==='ship' ? 10 : null,
    damageRatio:0, sinking:false, sinkT:0, listAngle:0, moored:false,
    submerged:false,
    aimHeight: model==='carrier' ? 6.5
      : model==='destroyer' ? 4.5
      : model==='submarine' ? 1.8
      : model==='missile_boat' ? 2.4
      : model==='transport' ? 3.6
      : model==='ferry' ? 5.5
      : model==='heli' ? 1.0
      : model==='spg' ? 3.0
      : model==='jet' ? 1.7
      : model==='sam' ? 3.2
      : model==='armored' ? 1.9 : 1.95 };
  if(model==='jet' && type==='air'){
    // 登場時は編隊のまま進み、カメラがコックピットアップから引く。
    // 離散先は画面基準の
    // 方向カテゴリ（奥・手前・上・下・左右の組み合わせ）を全機に
    // 1つずつ割り当て、着弾時の回避でバラバラに離散させる。乱数は
    // 機体番号から決定的に作り、他のユニットの揺れ乱数には影響させない
    const jr=mulberry32((side==='A'?1000:2000)+row*37+col*101+7);
    const idx=row===0 ? col : Math.ceil(spec.count/2)+col;
    // 画面基準ベクトル（右・上・手前）をワールド座標へ変換する。
    // カメラ方位は離散時（着弾カメラ）の実カメラに合わせる
    const screenVec=(base, azDeg)=>{
      const az=THREE.MathUtils.degToRad(azDeg);
      const right=new THREE.Vector3(Math.sin(az),0,-Math.cos(az));
      const towardCam=new THREE.Vector3(Math.cos(az),0,Math.sin(az));
      const sx=base[0]*(78+jr()*48)+(jr()*2-1)*10;
      // 下方向は高度55mから地面に潜らない範囲に収める
      const sy=clamp(base[1]*(72+jr()*42)+(jr()*2-1)*8, -38, 62);
      // 手前はカメラを通り過ぎない範囲、奥は遠くまで散らす
      const sz=base[2]>0 ? base[2]*(58+jr()*26)
                         : base[2]*(82+jr()*42);
      const world=right.multiplyScalar(sx)
        .add(towardCam.multiplyScalar(sz));
      world.y=sy;
      return { world, screen:[+sx.toFixed(1),+sy.toFixed(1),+sz.toFixed(1)] };
    };
    const sc=screenVec(
      JET_SCREEN_DIRS[(idx*7+3+(side==='B'?2:0))%JET_SCREEN_DIRS.length],
      sideAz(side,true));
    u.jetScatterVec=sc.world; u.jetScatterScreen=sc.screen;
    // 離散の進行方向へ機首を向ける量（大きすぎない範囲で）
    const headingYaw=(vel)=>{
      let yaw=Math.atan2(-vel.z, vel.x)-u.baseYaw;
      while(yaw>Math.PI) yaw-=Math.PI*2;
      while(yaw<-Math.PI) yaw+=Math.PI*2;
      return clamp(yaw,-0.65,0.65);
    };
    u.jetScatterYaw=headingYaw(u.jetScatterVec);
    u.jetScatterDelay=jr()*0.15;  // 回避開始（カット+0.3秒）から少しだけずらす
    u.jetManeuverDur=3.2+jr()*0.9;  // 1回だけの動きを3.2〜4.1秒かけてゆっくり
    u.jetManeuver=(idx*2+(side==='B'?1:0))%3;  // 0:ロール 1:スピン 2:急旋回
    u.jetRollDir=jr()<0.5?-1:1;
  }
  if(model==='sam'){
    if(turret) turret.rotation.y = 0;  // キャニスターは旋回しない
    if(launcherPivot)
      launcherPivot.rotation.z = u.launcherElev - Math.PI/2;
  }
  if(model==='heli'){
    const mixer=new THREE.AnimationMixer(root);
    const action=mixer.clipAction(BS.clips.heli);
    action.setLoop(THREE.LoopRepeat);
    action.timeScale=2.4;  // 0.5秒1回転のクリップを約4.8回転/秒で回す
    action.play(); u.mixer=mixer;
  } else if(BS.clips[model]){
    // ホイール類は元の独立パーツをDriveクリップ（ホイール分のみ）で回転させる。
    // 位相は走行距離に同期させる（1ループ＝履帯リンク8コマ分）
    const mixer=new THREE.AnimationMixer(root);
    const action=mixer.clipAction(BS.clips[model]);
    action.setLoop(THREE.LoopRepeat);
    action.play(); u.mixer=mixer;
    mixer.setTime(0);
  }
  if(type==='ground'){
    u.sway={ pA:0.008+rng()*0.012, pF:4.5+rng()*4.0, pP:rng()*Math.PI*2,
             rA:0.006+rng()*0.010, rF:3.8+rng()*3.4, rP:rng()*Math.PI*2,
             bA:0.03+rng()*0.05,  bF:7.0+rng()*5.0,  bP:rng()*Math.PI*2 };
  } else if(type==='air'){
    u.sway={ pA:0.015+rng()*0.015, pF:0.7+rng()*0.5, pP:rng()*Math.PI*2,
             rA:0.04+rng()*0.04,  rF:0.5+rng()*0.4,  rP:rng()*Math.PI*2,
             bA:0.3+rng()*0.4,    bF:0.6+rng()*0.5,  bP:rng()*Math.PI*2 };
  } else {
    // 艦船（空母・護衛艦とも）は小舟のように揺れないよう、振幅を
    // 従来の1/5、周期を従来の2倍（周波数は半分）にして重厚感を出す。
    // 港内停泊時はさらに0.3倍になる（step側の swayF）
    u.sway={ pA:0.0008+rng()*0.0008, pF:0.175+rng()*0.1,  pP:rng()*Math.PI*2,
             rA:0.003+rng()*0.0024,  rF:0.2+rng()*0.125,  rP:rng()*Math.PI*2,
             bA:0.02+rng()*0.024,    bF:0.2+rng()*0.15,   bP:rng()*Math.PI*2 };
  }
  return u;
}
export function buildSide(side, spec, rng){
  const list=[];
  // 艦船は機数の概念がなく1隻だけ描写する（空母・護衛艦・潜水艦モデル選択時も1隻）
  if(spec.type==='ship' || isShipModel(spec.model)){
    const u=buildUnit(side, spec, 0, 0, 0, rng);
    BS.unitGroup.add(u.group);
    list.push(u);
    return list;
  }
  const spacing=MODEL_SPACING[spec.model||'tank'];
  const nf=Math.ceil(spec.count/2), nr=spec.count-nf;
  for(let row=0;row<2;row++){
    const n=row===0?nf:nr;
    for(let i=0;i<n;i++){
      const z=(i-(n-1)/2)*spacing + (row===1?spacing/2:0);
      const u=buildUnit(side, spec, row, i, z, rng);
      BS.unitGroup.add(u.group);
      list.push(u);
    }
  }
  return list;
}
export function leadUnit(list){
  const front=list.filter(u=>u.row===0);
  return front[Math.floor(front.length/2)] || list[0];
}
export function pickKillSet(defList, kills){
  const sorted=[...defList].sort((a,b)=>
    (b.row-a.row) || (Math.abs(a.group.position.z)-Math.abs(b.group.position.z)));
  return new Set(sorted.slice(0,kills));
}
export function aimAt(u, targetPos, weapon){
  const p=u.group.position;
  const dx=targetPos.x-p.x, dz=targetPos.z-p.z;
  // 港内停泊の艦船は岸壁に平行な向きになるため、実際の向きで照準する
  const groupYaw = u.group.rotation.y;
  let yaw=-Math.atan2(dz,dx)-groupYaw;
  while(yaw>Math.PI) yaw-=Math.PI*2;
  while(yaw<-Math.PI) yaw+=Math.PI*2;
  // 03式のキャニスターは構造上上下しかできないため旋回させない。
  // 戦闘機は照準グループが機体全体のため、機首向きは接近・回避ポーズで
  // 制御し、照準では回さない（登場時の正面が崩れないように）
  u.aimYaw = (u.model==='sam'
    || (u.model==='jet' && u.type==='air')) ? 0 : yaw;
  if(weapon==='indirect') u.aimElev=0.65;
  else if(weapon==='missileIndirect')
    // ランチャーを立てる（空母はSeaRAM自体が傾かないため控えめに。
    // 03式はキャニスターを発射角70°まで立ててから発射し、
    // 戦闘機は機体水平のまま発射する）
    u.aimElev = isShipModel(u.model) ? 0.12
      : u.model==='sam' ? SAM_LAUNCH_ELEV : 0.9;
  else if(weapon==='missile') u.aimElev=0.12;
  else if(weapon==='torpedo') u.aimElev=0;
  else if(weapon==='depthCharge') u.aimElev=0.5;
  else u.aimElev=Math.atan2((targetPos.y+1.3)-(p.y+u.aimHeight), Math.hypot(dx,dz));
}

// autocannon の FLIGHT は「最終弾の着弾までの目安」（各弾の飛翔時間は別途固定）
// indirect は接近照準を含めて総尺が標準ケースと同程度（約5秒）になるよう圧縮
export const WEAPON_FLIGHT={ cannon:0.78, missile:1.56, missileIndirect:1.7,
                      autocannon:1.45, indirect:1.3,
                      torpedo:2.3, depthCharge:2.5 };
export const WEAPON_TRACK ={ cannon:0.5,  missile:1.0,  missileIndirect:1.1,
                      autocannon:0.9,  indirect:0.9,
                      torpedo:1.5, depthCharge:1.3 };
export const AUTOCANNON_ROUNDS=9, AUTOCANNON_INTERVAL=0.06, AUTOCANNON_FLIGHT=0.95;
export function makePhase(atkSide, weapon, kills, approach, t0, isCounter){
  const approachDur = approach
    ? ((isIndirectWeapon(weapon) || weapon==='torpedo'
        || weapon==='depthCharge') ? 2.8 : 3.0) : 0.5;
  const tFire=t0+approachDur;
  const tCut=tFire+WEAPON_TRACK[weapon];
  const tImpact=tFire+WEAPON_FLIGHT[weapon];
  const tEnd=Math.max(tImpact+0.8, tCut+(kills>0?1.5:0.8));
  return { atkSide, defSide: atkSide==='A'?'B':'A', weapon, kills, approach,
           isCounter, t0, tFire, tCut, tImpact, tEnd,
           damage:0, shipSunk:false, damageApplied:false,
           fired:false, killSet:new Set(), fireCamPos:new THREE.Vector3(),
           fireCenter:new THREE.Vector3() };
}
export function normalizeParams(params){
  for(const key of ['atk','def']){
    const spec=params[key];
    if(!spec.model)
      spec.model = spec.type==='air' ? 'heli'
        : spec.type==='ship' ? 'carrier' : 'tank';
    if(!spec.weapon) spec.weapon=defaultWeaponForModel(spec.model);
    if(isShipModel(spec.model)) spec.type='ship';
    spec.count=clamp(parseInt(spec.count)||10,1,10);
    if(spec.type==='ship') spec.hp=spec.count;  // 艦船の count はHP（耐久度）
  }
  const atkShip=isShipSpec(params.atk), defShip=isShipSpec(params.def);
  // 撃破数：防御側が艦船ならダメージ（HPまで）、攻撃側が艦船なら
  // 1隻でも複数発撃てるため射撃側機数では制限しない
  const maxKills = defShip ? params.def.count
    : atkShip ? params.def.count
    : Math.min(params.def.count, params.atk.count);
  params.kills=clamp(parseInt(params.kills)||0,0,maxKills);
  const defSunk = defShip && params.kills>=params.def.count;
  const maxCounter = defSunk ? 0
    : atkShip ? params.atk.count
    : Math.min(params.atk.count,
               defShip ? 10 : params.def.count-params.kills);
  params.counterKills=clamp(parseInt(params.counterKills)||0,0,maxCounter);
  return params;
}
// 港ヘックスの艦船（空母・護衛艦・潜水艦）の停泊位置。港内水域の長辺岸壁に平行に、
// 岸壁から船幅分だけ離して収める（縮尺は通常どおり0.32で、空母全長
// 約79.6m・護衛艦全長約51.5mは岸壁長132m・水域の奥行き62mに収まる）。
// 地形背景が無効（植生オフ含む）な場合や背景ヘックスの港では停泊させない
export function portMooring(side, spec){
  if(spec.type!=='ship' && !isShipModel(spec.model)) return null;
  const role = side==='A' ? 'atk' : 'def';
  const zone = BS.currentFacilityZones.find(z => z.kind==='port'
    && z.patch.role===role && !z.simplified);
  if(!zone) return null;
  const lz = -64;   // 港ローカル座標：岸壁の水際 z=-54 から10m沖
  return { x:zone.cx + lz*zone.sin, z:zone.cz + lz*zone.cos,
           yaw:zone.rot + (side==='B' ? Math.PI : 0) };
}
// 03式キャニスターの起立。発射時刻から起立時間（2.8秒）を逆算した
// 時刻に輸送姿勢12°から一定速度で立て始め、発射時に発射角70°と
// 一致させる。反撃側も同じ方式で、反撃フェーズ開始前（前の区間中）
// から立て始める。撃破された車両はその角度で止まる
export function applySamLauncher(u, t){
  if(u.turret) u.turret.rotation.y = 0;  // 旋回角は常に0（上下のみ）
  if(!u.launcherPivot || !u.samRaise || u.wrecked) return;
  const q = clamp01((t - u.samRaise.start) / u.samRaise.dur);
  u.launcherElev = lerp(u.samRaise.from, u.samRaise.to, q);
  u.launcherPivot.rotation.z = u.launcherElev - Math.PI/2;
}
// 戦闘機の離散ポーズ（simTime基準で決定的。一時停止・seekでも同じ
// 位置・姿勢になる）。登場時は編隊のまま進み、カメラがコックピット
// アップから引いて10機が映ったところで発射する。着弾時は敵画面への
// カットから0.3秒の間をおいて回避を開始し、撃破機以外がロール／
// スピン／急旋回のどれか1回だけをゆっくり行いながら離散する
// （全機が画面外へ出るほどは離れない）。反撃する側は離散して戻り、
// 編隊に集合した状態で反撃を発射する
export const _jetPose={ off:new THREE.Vector3(), roll:0, pitch:0, yaw:0 };
export function jetPoseAt(u, t){
  const pose=_jetPose;
  pose.off.set(0,0,0); pose.roll=0; pose.pitch=0; pose.yaw=0;
  u.jetManeuverAngleDeg=0;
  if(!u.jetSegs || u.wrecked || u.falling || u.dissipated) return pose;
  for(const seg of u.jetSegs){
    if(t<seg.t0 || t>seg.t1) continue;
    if(seg.kind==='scatter'){
      const segLen=Math.max(0.1, seg.t1-seg.t0);
      const q=clamp01((t-seg.t0)/segLen);
      // 反撃側は離散して戻る（sin）、そうでなければ離れ続ける。
      // 離散量は全機が画面外へ出ない程度に抑え、動きもゆっくりにする
      const amp=(seg.ret ? Math.sin(Math.PI*q) : Math.pow(q,1.35))
        *JET_SCATTER_SCALE;
      pose.off.copy(u.jetScatterVec).multiplyScalar(amp);
      if(u.jetManeuver===2) pose.off.y+=Math.sin(Math.PI*q)*4;
      // 曲芸は各機どれか1回だけ。開始を少しずらし、3.2〜4.1秒かけて
      // ゆっくり行う（区間が短い場合は区間内に収まる長さにする）
      const mDur=Math.min(u.jetManeuverDur,
        Math.max(0.9, segLen-u.jetScatterDelay));
      const mq=clamp01((t-seg.t0-u.jetScatterDelay)/mDur);
      const a=u.jetRollDir*Math.PI*2*(0.55*mq+0.45*smooth(mq));
      if(u.jetManeuver===0){ pose.roll=a;       // ロール1回転
        u.jetManeuverAngleDeg=+(a*180/Math.PI).toFixed(1);
      } else if(u.jetManeuver===1){ pose.yaw=a; // スピン1回転
        u.jetManeuverAngleDeg=+(a*180/Math.PI).toFixed(1);
      } else {
        // 急旋回1回：大きくバンクしながら機首を振って戻す
        // （ループは動きが不自然なため廃止）
        const swing=Math.sin(Math.PI*mq);
        pose.yaw+=u.jetRollDir*1.35*swing;
        pose.roll=u.jetRollDir*1.05*swing;
        pose.pitch=0.18*swing;
        u.jetManeuverAngleDeg=+(u.jetRollDir*1.35*swing*180/Math.PI).toFixed(1);
      }
      // 離散方向へ機首を向ける（スピン機は回転そのものが向きになる）
      if(u.jetManeuver!==1)
        pose.yaw+=u.jetScatterYaw*(seg.ret ? Math.sin(Math.PI*q)
                                           : smooth(Math.min(1,q*1.6)));
    }
    break;
  }
  return pose;
}
// 検証用：離散の画面基準方向、曲芸の割り当て・角度、霧散高度
export function jetInfo(u){
  if(!u.jetScatterVec) return {};
  const pose=jetPoseAt(u, BS.simTime);
  return { jetScatterScreen:u.jetScatterScreen,
    dissipated:!!u.dissipated, visible:u.group.visible,
    jetFalling:!!u.falling, jetPosY:+u.group.position.y.toFixed(1),
    jetDissipateY:u.dissipateY, jetDissipateT:u.dissipateT,
    jetManeuver:u.jetManeuver, jetRollDir:u.jetRollDir,
    jetScatterDelay:+u.jetScatterDelay.toFixed(2),
    jetManeuverDur:+u.jetManeuverDur.toFixed(2),
    jetManeuverAngleDeg:u.jetManeuverAngleDeg,
    jetPoseOff:pose.off.toArray().map(v=>+v.toFixed(1)),
    jetPoseRollDeg:+(pose.roll*180/Math.PI).toFixed(1),
    jetPosePitchDeg:+(pose.pitch*180/Math.PI).toFixed(1),
    jetPoseYawDeg:+(pose.yaw*180/Math.PI).toFixed(1) };
}
export const isJetAirSpec = spec => !!spec && spec.model==='jet' && spec.type==='air';
// 戦闘機同士のときは間接射撃と同じように相手側を描かない。発射側の
// 画面（接近〜飛翔）では敵を描かず、着弾カットで初めて敵を描く。
// 着弾シーンでも相手側（射撃側）を描かないため、反撃の着弾シーンで
// 敵戦闘機が手前に入り込むこともない。間接系の従来の非表示
// （発射〜着弾カット）もここで一括管理する。爆発霧散した機体は
// 再表示しない
export function updateSideVisibility(){
  const phase=currentPhase();
  if(!phase || !BS.currentParams) return;
  const jetVsJet=isJetAirSpec(BS.currentParams.atk)
    && isJetAirSpec(BS.currentParams.def);
  for(const side of ['A','B']) for(const u of BS.units[side]){
    let vis=!u.dissipated;
    if(jetVsJet && side!==(BS.simTime<phase.tCut ? phase.atkSide : phase.defSide))
      vis=false;
    if(side===phase.defSide && BS.simTime<phase.tCut
       && isIndirectWeapon(phase.weapon) && BS.simTime>=phase.tFire)
      vis=false;
    u.group.visible=vis;
  }
}
