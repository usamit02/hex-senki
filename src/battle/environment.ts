// @ts-nocheck
// テストページ(battle_param_test.html)からの移植。公開APIの型は types.ts / index.ts 側。
import { BS, THREE, TYPE_SPEED, assetUrl, clamp, mulberry32, smooth } from './shared';
import { collectMergeItems, mergeMeshes, toLambert } from './merge';
import { isShipSpec, sideDir } from './models';
import { grassViewDist, registerQualityTexture, townTreeViewDist } from './renderer';
import { mergeColoredGeometries } from './scene';
/* ---- 植生（事前生成GLBを InstancedMesh で複製配置） ----
   木・低木は EZ-Tree をオフラインで生成してGLB化したもの（遠景用は強めに
   軽量化した同方式）、草束は十字板ポリゴン。配置はシード固定。
   近景の木・低木は、編隊の進路上や射線下（両軍の間）にも入れる
   （ユニットが一時的に隠れるのは許容）。ただしユニットの初期位置に幹が
   めり込む配置と、開始の砲口アップを完全に塞ぐ配置だけは避ける。
   遠景の木は林の背景になるよう数百本を置く。
   草は地面テクスチャの土台の上に、戦場中央部を中心にガウス分布で密度を
   落としながら配置する。葉・草には個体ごとに色のばらつきを付ける。
   影は落とさない。 */
export const VEG_MODELS = [
  { file:assetUrl('battle/vegetation/tree_oak_a.glb'),  count:40, kind:'nearTree' },
  { file:assetUrl('battle/vegetation/tree_oak_b.glb'),  count:16,  kind:'nearTree' },
  { file:assetUrl('battle/vegetation/tree_aspen.glb'),  count:44, kind:'nearTree' },
  { file:assetUrl('battle/vegetation/tree_pine_a.glb'), count:36, kind:'nearTree' },
  { file:assetUrl('battle/vegetation/tree_pine_b.glb'), count:32, kind:'nearTree' },
  { file:assetUrl('battle/vegetation/bush_a.glb'),      count:64, kind:'bush' },
  // 遠景の木は、遠景木モデル（tree_far_a/b.glb）から同じ照明でレンダリングした
  // 絵を十字板に貼ったビルボード（1本4三角形）。寸法は元モデルの実測値
  // 内側880本は従来の楕円リング（半径185〜705m）、外側1760本は半径650〜1450mの
  // 外周リング。航空戦の高いカメラから見ても森が地平線の先まで続いて見えるよう、
  // 外側ほどビルボードを大きく描く（霧で境界を馴染ませる）
  { file:assetUrl('battle/vegetation/tree_far_a.png'),  count:1440, innerCount:480, kind:'farTree',
    billboard:{ w:8.64, h:10.0 } },
  { file:assetUrl('battle/vegetation/tree_far_b.png'),  count:1200, innerCount:400, kind:'farTree',
    billboard:{ w:5.67, h:11.5 } },
  { file:assetUrl('battle/vegetation/grass_a.glb'),     count:9900, kind:'grass', tint:[1.06,1.08,1.00] },
  { file:assetUrl('battle/vegetation/grass_b.glb'),     count:9900, kind:'grass', tint:[1.13,1.12,1.04] },
  { file:assetUrl('battle/vegetation/grass_c.glb'),     count:9900, kind:'grass', tint:[0.98,1.03,0.96] },
];
// 植生は空間区画（格子）ごとに InstancedMesh を分割し、画面外の区画は
// フラスタムカリングで描かない。草束はさらに、区画中心がカメラから
// 表示距離（標準340m／軽量260m）より遠い区画を省略する
// （遠景は地面テクスチャが担う）
export const VEG_CELL_SIZE = { grass:80, nearTree:90, bush:90, farTree:220 };
export function updateVegCulling(){
  const gd = grassViewDist(), td = townTreeViewDist();
  for(const c of BS.vegCells){
    if(c.kind !== 'grass') continue;
    const dx = c.cx - BS.camera.position.x, dz = c.cz - BS.camera.position.z;
    c.mesh.visible = dx*dx + dz*dz < gd*gd;
  }
  // 市街の街路樹・小さい木も、遠い区画は省略する
  // （標準380m／軽量280m。霧の手前で消える距離）
  for(const c of BS.townTreeCells){
    const dx = c.cx - BS.camera.position.x, dz = c.cz - BS.camera.position.z;
    c.mesh.visible = dx*dx + dz*dz < td*td;
  }
}
// ユニットの初期位置（戦車・AH-1S、両軍・両列、最大10機分）と
// 先頭機の砲口付近。幹がここにめり込む／砲口アップを塞ぐ配置だけ避ける
export const VEG_KEEP_OUT = (() => {
  const pts = [];
  for (const x of [-81, -75, -65, 60, 70, 76])
    for (const z of [-32, -24, -16, -12, -8, -4, 0, 4, 8, 12, 16, 20, 24, 32, 40])
      pts.push([x, z, 49]);            // 半径7m
  pts.push([-57, 0, 81], [52, 0, 81]); // 両軍先頭機の砲口付近（半径9m）
  // カメラの引き終わり・移動経路付近（半径13m）。前景の木が画の主役に
  // ならないよう、カメラのすぐそばだけは空ける
  for (const [x, z] of [[-52, 12], [-48, 24], [47, 12], [38, 24], [-26, 49], [16, 49]])
    pts.push([x, z, 169]);
  return pts;
})();
export function buildVegetation(assets){
  const rng = mulberry32(20261211);
  BS.vegGroup = new THREE.Group();
  BS.vegCells = [];
  BS.grassInstances = [];
  BS.grassCandidates = [];
  BS.vegInstances = [];
  BS.vegSpecies = {};
  const placedNear = [], placedFar = new Map();  // 遠景は空間ハッシュ
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(),
        e = new THREE.Euler(), v = new THREE.Vector3(), sc = new THREE.Vector3(),
        col = new THREE.Color();
  let instances = 0, triangles = 0, drawCalls = 0;
  let nearTrees = 0, farTrees = 0, grassCount = 0;
  assets.forEach((asset, gi) => {
    const spec = VEG_MODELS[gi];
    const matrices = [], colors = [], positions = [];
    let guard = 0;
    while (matrices.length < spec.count && guard++ < spec.count * 80){
      let x, z, s;
      if (spec.kind === 'grass'){
        x = (rng()*2-1)*270; z = (rng()*2-1)*216;
        // 戦場中央部を中心にガウス分布で密度を落とす（σx=82m, σz=66m）。
        // 中央の密度は約0.87束/m²（平均間隔約1.1m）でほぼ隙間なく埋まり、
        // 遠景は地面テクスチャが担う
        const p = Math.exp(-0.5*((x/82)**2 + (z/66)**2));
        if (rng() > p) continue;
        s = 0.75 + rng()*0.45;
      } else if (spec.kind === 'nearTree'){
        // 近景: 戦場内部（編隊の進路・射線下を含む、45%）、カメラ（+z側）の
        // 反対側の背景帯（33%）、両軍の後方（各11%）。
        // ユニットが一時的に木に隠れるのは許容し、初期位置への幹のめり込みと
        // 砲口アップの完全な遮蔽だけ避ける
        const r = rng();
        // 内部はカメラ側（+z）の前景を避け、射線帯より奥（z<=10）に寄せる
        if (r < 0.45){ x = -118 + rng()*236; z = -64 + rng()*74; }
        else if (r < 0.78){ x = -155 + rng()*310; z = -(54 + Math.pow(rng(),1.3)*52); }
        else if (r < 0.89){ x = -(102 + rng()*55); z = -48 + rng()*96; }
        else { x = 98 + rng()*55; z = -48 + rng()*96; }
        if (VEG_KEEP_OUT.some(p => (p[0]-x)**2 + (p[1]-z)**2 < p[2])) continue;
        if (placedNear.some(p => (p[0]-x)**2 + (p[1]-z)**2 < 49)) continue;
        placedNear.push([x, z]);
        s = 0.8 + rng()*0.55;
      } else if (spec.kind === 'farTree'){
        // 遠景: 楕円リング状に林の背景を作る。カメラ側（+z）は薄くし、
        // 背景側（-z）に寄せる。霧（300〜1700m）で遠方は自然に霞む。
        // 内側（innerCount本）は従来の半径185〜705m、外側は半径650〜1450mの
        // 外周リングで、地平線方向まで森を続ける。外側ほど大きく描き、
        // 高いカメラから見ても地平線付近が地面だけにならないようにする
        const outer = matrices.length >= (spec.innerCount || 0);
        const ang = rng()*Math.PI*2;
        const r = outer ? 650 + Math.pow(rng(),0.8)*800
                        : 185 + Math.pow(rng(),0.75)*520;
        x = Math.cos(ang)*r; z = Math.sin(ang)*r*0.85;
        if (rng() < 0.72) z = -Math.abs(z);
        if (Math.abs(x) < 165 && Math.abs(z) < 115) continue;
        // 最小間隔は距離に応じて広げる（外側は大きく描く分だけ疎でよい）。
        // 本数が多いため空間ハッシュで近傍だけ調べる
        const minD = outer ? 14 + r*0.012 : 6;
        const cell = 32, gx = Math.floor(x/cell), gz = Math.floor(z/cell);
        let tooClose = false;
        for (let ix = gx-1; ix <= gx+1 && !tooClose; ix++)
          for (let iz = gz-1; iz <= gz+1 && !tooClose; iz++){
            const bucket = placedFar.get(ix + ',' + iz);
            if (!bucket) continue;
            for (const p of bucket)
              if ((p[0]-x)**2 + (p[1]-z)**2 < minD*minD){ tooClose = true; break; }
          }
        if (tooClose) continue;
        const key = gx + ',' + gz;
        if (!placedFar.has(key)) placedFar.set(key, []);
        placedFar.get(key).push([x, z]);
        s = (1.0 + rng()*0.7) * (outer ? 1 + Math.min(0.9, (r-650)/800) : 1);
      } else {  // bush: 戦場内部（進路・射線下を含む、55%）と周辺リング状（45%）
        if (rng() < 0.55){ x = -115 + rng()*230; z = -62 + rng()*72; }
        else {
          const ang = rng()*Math.PI*2;
          const r = 95 + Math.pow(rng(),1.5)*170;
          x = Math.cos(ang)*r; z = Math.sin(ang)*r*0.82;
        }
        if (VEG_KEEP_OUT.some(p => (p[0]-x)**2 + (p[1]-z)**2 < p[2])) continue;
        if (placedNear.some(p => (p[0]-x)**2 + (p[1]-z)**2 < 36)) continue;
        placedNear.push([x, z]);
        s = 0.8 + rng()*0.55;
      }
      e.set((rng()*2-1)*0.02, rng()*Math.PI*2, (rng()*2-1)*0.02);
      q.setFromEuler(e);
      // 草束カードは少し縮小してアルファ重なり描画の塗り面積を減らす
      if(spec.kind === 'grass') m4.compose(v.set(x, 0, z), q, sc.set(s*0.82, s*0.92, s*0.82));
      else m4.compose(v.set(x, 0, z), q, sc.set(s, s, s));
      matrices.push(m4.clone());
      positions.push([x, z]);
      // 個体ごとの色ばらつき（明るさ±6%・色味の微差。幅は狭く保つ）
      const b = 0.94 + rng()*0.12;
      colors.push([b*(0.97+rng()*0.06), b, b*(0.94+rng()*0.08)]);
    }
    if (spec.kind === 'nearTree') nearTrees += matrices.length;
    else if (spec.kind === 'farTree') farTrees += matrices.length;
    else if (spec.kind === 'grass') grassCount += matrices.length;
    // 描画部品（ジオメトリ・マテリアル・個体色の有無）を集める
    const parts = [];
    if (spec.billboard){
      // 十字板ビルボード。テクスチャは本編と同じ照明・トーンマッピングで
      // レンダリング済みのため、材質は無照明（MeshBasicMaterial）＋
      // toneMapped:false で二重の色変換を避ける。霧は効かせる
      const { w, h } = spec.billboard;
      const p1 = new THREE.PlaneGeometry(w, h); p1.translate(0, h/2, 0);
      const p2 = p1.clone(); p2.rotateY(Math.PI/2);
      asset.colorSpace = THREE.SRGBColorSpace;
      registerQualityTexture(asset, 8, 4);
      const mat = new THREE.MeshBasicMaterial({ map:asset, alphaTest:0.4,
        side:THREE.DoubleSide, toneMapped:false });
      parts.push({ geometry:mergeCrossPlanes(p1, p2), material:mat, colorize:true });
    } else if (spec.kind === 'grass'){
      asset.scene.traverse(o => {
        if (!o.isMesh) return;
        const mat = toLambert(o.material);
        // 種類ごとの色味（判別できる違いは残し、地面色からの浮きは抑える）
        mat.color.setRGB(spec.tint[0], spec.tint[1], spec.tint[2]);
        // 法線は上向き固定。両面表示の裏面で法線が反転すると太陽光が当たらず
        // 濃い緑に沈むため、草束だけ反転を無効化して地面と同じ照明にする。
        // あわせてカメラ至近の草束はアルファを落として、画面を埋める
        // 大きなカードの重なり描画を減らす（alphaTestで穴あきに消える。
        // フェード範囲は画質で切り替え、標準では狭くする）
        mat.onBeforeCompile = sh => {
          sh.uniforms.uNearFade = BS.nearFadeUniforms.grass;
          sh.fragmentShader = 'uniform vec2 uNearFade;\n' + sh.fragmentShader
            .replace('#include <normal_fragment_begin>',
              'float faceDirection = gl_FrontFacing ? 1.0 : -1.0;\n' +
              'vec3 normal = normalize( vNormal );\n' +
              'vec3 nonPerturbedNormal = normal;')
            .replace('#include <alphatest_fragment>',
              'diffuseColor.a *= mix(0.10, 1.0, smoothstep(uNearFade.x, uNearFade.y, length(vViewPosition)));\n' +
              '#include <alphatest_fragment>');
        };
        mat.customProgramCacheKey = () => 'grassCard';
        parts.push({ geometry:o.geometry, material:mat, colorize:true });
      });
    } else {
      // 木・低木は幹＋葉を頂点色付き1ジオメトリへ統合し、区画ごとの
      // 描画を2回→1回にする。葉だけテクスチャとアルファ抜きを効かせる
      let leafMat = null;
      asset.scene.traverse(o => {
        if(!o.isMesh) return;
        const mats = Array.isArray(o.material) ? o.material : [o.material];
        for(const m of mats) if(m.name === 'leaves') leafMat = m;
      });
      const items = collectMergeItems(asset.scene, null, null);
      const mat = new THREE.MeshLambertMaterial({
        vertexColors:true, map: leafMat ? leafMat.map : null,
        alphaTest:0.35, side:THREE.DoubleSide });
      mat.name = 'treeMerged';
      mat.onBeforeCompile = sh => {
        sh.uniforms.uNearFade = BS.nearFadeUniforms.leaf;
        sh.vertexShader = 'attribute float aLeaf;\nvarying float vLeaf;\n' +
          sh.vertexShader.replace('#include <begin_vertex>',
            '#include <begin_vertex>\nvLeaf = aLeaf;');
        sh.fragmentShader = 'varying float vLeaf;\nuniform vec2 uNearFade;\n' + sh.fragmentShader
          .replace('#include <map_fragment>',
            `#ifdef USE_MAP
               vec4 sampledDiffuseColor = texture2D( map, vMapUv );
               if(vLeaf > 0.5) diffuseColor *= sampledDiffuseColor;
             #endif`)
          .replace('#include <alphatest_fragment>',
            'if(vLeaf > 0.5) diffuseColor.a *= mix(0.15, 1.0, ' +
            'smoothstep(uNearFade.x, uNearFade.y, length(vViewPosition)));\n' +
            '#include <alphatest_fragment>');
      };
      mat.customProgramCacheKey = () => 'treeMerged';
      parts.push({ geometry:mergeMeshes(items), material:mat, colorize:true });
    }
    // 村の街路樹用に、近景の木のジオメトリ／マテリアルを樹種ごとに保持する
    if ((spec.kind === 'nearTree' || spec.kind === 'farTree') && parts.length)
      BS.vegSpecies[spec.file] = { geometry:parts[0].geometry, material:parts[0].material };
    // 空間区画ごとに分割する。区画単位でフラスタムカリングが効き、
    // 画面外の区画は描画命令も頂点処理も発生しない
    const cellSize = VEG_CELL_SIZE[spec.kind];
    const cells = new Map();
    positions.forEach(([x, z], i) => {
      const key = Math.floor(x/cellSize) + ',' + Math.floor(z/cellSize);
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(i);
    });
    for (const idxs of cells.values()){
      let cx = 0, cz = 0;
      for (const i of idxs){ cx += positions[i][0]; cz += positions[i][1]; }
      cx /= idxs.length; cz /= idxs.length;
      for (const part of parts){
        const inst = new THREE.InstancedMesh(part.geometry, part.material, idxs.length);
        idxs.forEach((src, k) => {
          inst.setMatrixAt(k, matrices[src]);
          if (part.colorize){
            const c = colors[src];
            inst.setColorAt(k, col.setRGB(c[0], c[1], c[2]));
          }
        });
        inst.instanceMatrix.needsUpdate = true;
        if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
        inst.castShadow = false; inst.receiveShadow = false;
        inst.computeBoundingSphere();  // 区画単位のフラスタムカリング用
        BS.vegGroup.add(inst);
        BS.vegCells.push({ mesh:inst, cx, cz, kind:spec.kind });
        if (spec.kind === 'grass'){
          idxs.forEach((src, k) => BS.grassInstances.push({
            mesh:inst, index:k, x:positions[src][0], z:positions[src][1],
            matrix:matrices[src], hidden:false, candidate:false,
            cityHidden:false,
            hash:((src * 2654435761 + gi * 2246822519) >>> 0) / 4294967296 }));
        } else {
          // 市街描写で範囲内の木を間引くため、1本ごとに記録する。
          // hash は間引き判定用の固定乱数（段階を変えても同じ木が残る）
          idxs.forEach((src, k) => BS.vegInstances.push({
            mesh:inst, index:k, x:positions[src][0], z:positions[src][1],
            matrix:matrices[src], kind:spec.kind, file:spec.file, hidden:false,
            hash:((src * 2654435761 + gi * 40503) >>> 0) / 4294967296 }));
        }
        drawCalls++;
        const g = part.geometry;
        triangles += ((g.index ? g.index.count : g.attributes.position.count) / 3)
                     * idxs.length;
      }
    }
    instances += matrices.length;
  });
  BS.vegStats = { instances, triangles, drawCalls, nearTrees, farTrees,
               grass:grassCount, cells:BS.vegCells.length };
  BS.scene.add(BS.vegGroup);
  updateVegCulling();
}
// 十字板2枚を1ジオメトリに結合する（位置・法線・UV・インデックス）
export function mergeCrossPlanes(a, b){
  const geos = [a.toNonIndexed(), b.toNonIndexed()];
  const total = geos.reduce((n, g) => n + g.attributes.position.count, 0);
  const pos = new Float32Array(total*3), nor = new Float32Array(total*3),
        uv = new Float32Array(total*2);
  let o3 = 0, o2 = 0;
  for (const g of geos){
    pos.set(g.attributes.position.array, o3);
    nor.set(g.attributes.normal.array, o3);
    uv.set(g.attributes.uv.array, o2);
    o3 += g.attributes.position.count*3;
    o2 += g.attributes.position.count*2;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return geo;
}
export function applyVegetationVisibility(params){
  const ship = isShipSpec(params.atk) || isShipSpec(params.def);
  const terrain = params.terrain || null;
  // 地形背景を使う場合は艦船でも海岸・陸側の描写を出す（両軍とも海なら水面のみ）。
  // 地形背景なしの従来動作では、艦船は植生・市街を表示しない
  const vegOn = params.vegetation !== false && (!ship || !!terrain);
  if (BS.vegGroup) BS.vegGroup.visible = vegOn;
  const bothWater = terrain && terrain.atk.terrain === 'water'
                    && terrain.def.terrain === 'water';
  // 地面：艦船（地形なし）または両軍とも海は水面色、植生オンは草地
  // テクスチャ、オフは従来の単色草原色。海岸の場合は草地の上に
  // 地形オーバーレイで海側を描く
  const map = (vegOn && !bothWater) ? BS.grassGroundTex : null;
  if (BS.groundMat.map !== map){ BS.groundMat.map = map; BS.groundMat.needsUpdate = true; }
  BS.groundMat.color.set((ship && !terrain) || bothWater ? 0x2e7fc2
                      : (vegOn ? 0xffffff : 0x82cf4e));
  // 半透明の海面は海上場面（地形なしの艦船戦、または両軍とも海）だけ。
  // 海岸の地形背景では陸側まで覆わないよう表示しない
  BS.seaSurface.visible = (ship && !terrain) || !!bothWater;
  if (terrain && vegOn){
    applyTerrainStage(terrain, params);
  } else {
    if (BS.terrainGroup){ BS.scene.remove(BS.terrainGroup); BS.terrainGroup = null; }
    BS.terrainKey = null;
    BS.currentFacilityZones = [];
    BS.terrainStats = { ...BS.terrainStats, active:false };
    // 市・町・村の描写（植生オフ・艦船では表示しない。森は人口0のときだけ）。
    // 航空タイプの有無で建物配置が変わるため params ごと渡す
    applyTownStage(vegOn && !ship ? populationStage(params.population) : 'none',
                   params);
  }
}

/* ---- 市・町・村の描写（人口パラメータで3段階） ----
   区分は補給最難関ルールと同じ：人口0＝なし（森のみ）、1〜9,999＝村、
   10,000〜99,999＝町、100,000以上＝市。初期値は人口30,000（町）。
   市・町では森（近景の木・低木・遠景ビルボード）と草束を一切描写せず、
   建物と道路に置き換える。村は道路と家の配置を従来どおりとし、木は
   点在させず道路脇に街路樹として並べる（同じ道では樹種を統一し、道
   ごとに別の樹種。森の木・遠景ビルボードは村でも表示しない）。
   人口0のときだけ従来どおり森を描く。
   建物はビル4種・一般家屋3種をページ内手続き生成し（窓は手続き生成
   テクスチャ、新規アセットなし）、種類ごとに InstancedMesh で配置する。
   市・町の道路は従来の半分（街路間隔を約2倍）とし、広くなった区画内は
   一般住宅の格子で埋めつくす（ビルは区画の要所に置き、市はビル中心・
   町は家屋中心の印象を保つ）。走行ライン（地上ユニットの進路範囲）上
   には建物を置かないが、両軍の間の弾道下には家を描写する。航空タイプ
   の側は走行ラインの制約を外し、機体の下にも家を描写する（飛行範囲内
   の高いビルは家に置き換えて機体と干渉させない）。開始の砲口アップを
   塞ぐ配置は避ける */
export const TOWN_STAGE_LABEL = { none:'なし（森のみ）', village:'村', town:'町', city:'市' };
export function populationStage(pop){
  pop = Math.max(0, Math.floor(pop || 0));
  if (pop <= 0) return 'none';
  if (pop < 10000) return 'village';
  if (pop < 100000) return 'town';
  return 'city';
}
// 地上ユニットの走行ライン範囲（建物を置かない矩形、両軍分）。
// 攻撃側は x=-65/-75 から最大約30m前進、防御側は x=60/70 から最大約15m
// 前進する（反撃含む）ため、車体前端＋余裕を見てこの範囲を空ける。
// 両軍の間（x=-28〜38）は弾道下として家を描写する
export const TOWN_LANE_RECTS = [
  { side:'A', x0:-98, x1:-28, z:34 },
  { side:'B', x0:38, x1:94, z:34 },
];
// 点と線分（{x0,z0,x1,z1}）の距離。地形背景の道路との干渉判定用
export function distToSegment(x, z, s){
  const dx = s.x1 - s.x0, dz = s.z1 - s.z0;
  const len2 = dx*dx + dz*dz;
  let t = len2 ? ((x - s.x0)*dx + (z - s.z0)*dz)/len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(x - (s.x0 + dx*t), z - (s.z0 + dz*t));
}

// 建物の外壁テクスチャ（窓グリッドを手続き生成）。ビルは階数・窓数で
// 種類差を付け、家屋は窓と玄関ドアを描く
export function makeFacadeTexture(opt){
  const W = 512, H = 512;   // 標準画質の余裕を使って外壁テクスチャを高解像度化
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  const rng = mulberry32(opt.seed || 1);
  g.fillStyle = opt.wall; g.fillRect(0, 0, W, H);
  // 壁の色むら
  for (let i = 0; i < 700; i++){
    g.fillStyle = `rgba(${rng() < 0.5 ? '255,255,255' : '0,0,0'},${0.025 + rng()*0.04})`;
    g.fillRect(rng()*W, rng()*H, 12 + rng()*60, 8 + rng()*36);
  }
  if (opt.sign){  // 商業ビル下部の看板帯
    g.fillStyle = opt.sign; g.fillRect(0, H*0.82, W, H*0.18);
    g.fillStyle = 'rgba(255,255,255,0.85)';
    for (let i = 0; i < 7; i++) g.fillRect(28 + i*68, H*0.865, 40, 18);
  }
  const cols = opt.cols, rows = opt.rows;
  const cw = W/cols, ch = (opt.sign ? H*0.82 : H)/rows;
  for (let r = 0; r < rows; r++) for (let colI = 0; colI < cols; colI++){
    const x = colI*cw + cw*0.22, y = r*ch + ch*0.24;
    const w = cw*0.56, h = ch*0.52;
    const lit = rng();
    // 窓枠（暗い縁取り）と窓面、中央の桟まで描く
    g.fillStyle = 'rgba(40,44,48,0.85)';
    g.fillRect(x - 3, y - 3, w + 6, h + 6);
    g.fillStyle = lit < 0.16 ? '#cfe3ee' : (lit < 0.3 ? '#7d99a8' : opt.win);
    g.fillRect(x, y, w, h);
    g.fillStyle = 'rgba(255,255,255,0.28)';
    g.fillRect(x, y, w, h*0.3);   // 窓上部の反射
    g.fillStyle = 'rgba(40,44,48,0.55)';
    g.fillRect(x + w/2 - 1.5, y, 3, h);        // 縦の桟
    g.fillRect(x, y + h/2 - 1.5, w, 3);        // 横の桟
    if (opt.balcony){             // マンションのバルコニー手すり
      g.fillStyle = 'rgba(70,70,72,0.8)';
      g.fillRect(colI*cw + cw*0.08, y + h + 2, cw*0.84, 6);
      for (let b = 0; b < 6; b++)
        g.fillRect(colI*cw + cw*0.12 + b*cw*0.14, y + h + 2, 3, 10);
    }
  }
  if (opt.door){  // 家屋の玄関ドア
    g.fillStyle = opt.door;
    g.fillRect(W*0.44, H*0.68, W*0.12, H*0.32);
    g.fillStyle = 'rgba(255,255,255,0.5)';
    g.fillRect(W*0.44, H*0.68, W*0.12, 6);
    g.fillStyle = 'rgba(0,0,0,0.35)';
    g.fillRect(W*0.44, H*0.68, 4, H*0.32);
    g.fillRect(W*0.56 - 4, H*0.68, 4, H*0.32);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return registerQualityTexture(tex, 8, 4);
}
// 家屋の切妻屋根（稜線はx方向）。壁の箱の上に重ねて使う
export function makeRoofGeometry(w, h, d){
  const hw = w/2, hd = d/2;
  // 頂点: 軒4点＋稜線2点。面は斜面2＋妻面2（底面なし）
  const A=[-hw,0,-hd], B=[hw,0,-hd], C=[hw,0,hd], D=[-hw,0,hd],
        E=[-hw,h,0], F=[hw,h,0];
  const tris = [A,B,F, A,F,E,   // 北斜面
                C,D,E, C,E,F,   // 南斜面
                D,A,E,          // 西妻面
                B,C,F];         // 東妻面
  const pos = [], nor = [], uv = [];
  const va = new THREE.Vector3(), vb = new THREE.Vector3(), vc = new THREE.Vector3(),
        ab = new THREE.Vector3(), ac = new THREE.Vector3(), n = new THREE.Vector3();
  for (let i = 0; i < tris.length; i += 3){
    va.fromArray(tris[i]); vb.fromArray(tris[i+1]); vc.fromArray(tris[i+2]);
    ab.subVectors(vb, va); ac.subVectors(vc, va); n.crossVectors(ab, ac).normalize();
    for (const p of [tris[i], tris[i+1], tris[i+2]]){
      pos.push(p[0], p[1], p[2]); nor.push(n.x, n.y, n.z); uv.push(0, 0);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return geo;
}
// 建物の種類（ビル4種・一般家屋3種）。size は基準寸法（幅・高さ・奥行 m）
export const BUILDING_TYPES = [
  { kind:'building', size:[18,36,18], roof:0x4c565e,
    facade:{ wall:'#9aa7b4', win:'#2e4a5e', cols:6, rows:12, seed:11 } },   // オフィスビル
  { kind:'building', size:[22,22,16], roof:0x5d5a52,
    facade:{ wall:'#b8ab98', win:'#3a4a52', cols:7, rows:7, seed:22 } },    // 中層ビル
  { kind:'building', size:[26,12,20], roof:0x6a6257,
    facade:{ wall:'#c4b49a', win:'#33505e', cols:8, rows:3, seed:33,
             sign:'#a03a30' } },                                            // 商業ビル
  { kind:'building', size:[20,28,14], roof:0x55504c,
    facade:{ wall:'#b09a8a', win:'#3d4c55', cols:6, rows:9, seed:44,
             balcony:true } },                                              // マンション
  { kind:'house', size:[9,5.5,8], roofH:3.0, roof:0x5a4636,
    facade:{ wall:'#e3d7c3', win:'#4a5a63', cols:3, rows:2, seed:55,
             door:'#6a4a33' } },                                            // 一般家屋A
  { kind:'house', size:[8,6.5,9], roofH:3.4, roof:0x7a3f34,
    facade:{ wall:'#d8cdb8', win:'#46525c', cols:3, rows:2, seed:66,
             door:'#4c4238' } },                                            // 一般家屋B
  { kind:'house', size:[10,4.5,8], roofH:2.6, roof:0x44505a,
    facade:{ wall:'#cfd4cd', win:'#50606a', cols:4, rows:1, seed:77,
             door:'#5d5348' } },                                            // 一般家屋C（平屋寄り）
];
export function buildingParts(){
  if (BS.buildingPartsCache) return BS.buildingPartsCache;
  BS.buildingPartsCache = BUILDING_TYPES.map(t => {
    const [w, h, d] = t.size;
    const wallMat = new THREE.MeshLambertMaterial({ map:makeFacadeTexture(t.facade) });
    const roofMat = new THREE.MeshLambertMaterial({ color:t.roof });
    const box = new THREE.BoxGeometry(w, h, d);
    box.translate(0, h/2, 0);
    // BoxGeometry のグループ順は +x,-x,+y,-y,+z,-z。上面だけ屋根色にする
    const parts = [{ geometry:box,
                     material:[wallMat, wallMat, roofMat, roofMat, wallMat, wallMat] }];
    if (t.kind === 'house'){
      const roof = makeRoofGeometry(w*1.08, t.roofH, d*1.12);
      roof.translate(0, h - 0.05, 0);
      parts.push({ geometry:roof,
                   material:new THREE.MeshLambertMaterial({ color:t.roof,
                     side:THREE.DoubleSide }) });
    }
    return { kind:t.kind, size:t.size, parts };
  });
  return BS.buildingPartsCache;
}
// 道路と舗装。アスファルト帯＋破線の中央線を頂点色付き1ジオメトリに統合する
export function buildRoads(stage, cfg, opts){
  const items = [];
  const xMin = opts && opts.xMin !== undefined ? opts.xMin : -Infinity;
  const xMax = opts && opts.xMax !== undefined ? opts.xMax : Infinity;
  const landCheck = opts && opts.landCheck;
  const plane = (w, d, x, z, y, color) => {
    // 地形背景で片側だけ市街の場合に、道路・舗装をその側へ切り取る
    const lo = Math.max(x - w/2, xMin), hi = Math.min(x + w/2, xMax);
    if (hi - lo <= 0.1) return;
    w = hi - lo; x = (lo + hi)/2;
    if (landCheck){
      // 海側へ舗装・道路がはみ出さないよう、15m格子に割って陸の分だけ描く
      const nx = Math.max(1, Math.ceil(w/15)), nz = Math.max(1, Math.ceil(d/15));
      for (let i = 0; i < nx; i++) for (let j = 0; j < nz; j++){
        const cx = x - w/2 + w*(i + 0.5)/nx, cz = z - d/2 + d*(j + 0.5)/nz;
        if (!landCheck(cx, cz)) continue;
        const g = new THREE.PlaneGeometry(w/nx + 0.05, d/nz + 0.05);
        g.rotateX(-Math.PI/2); g.translate(cx, y, cz);
        items.push({ geo:g, color });
      }
      return;
    }
    const g = new THREE.PlaneGeometry(w, d);
    g.rotateX(-Math.PI/2); g.translate(x, y, z);
    items.push({ geo:g, color });
  };
  const ASPHALT = [0.16, 0.16, 0.17], LINE = [0.85, 0.85, 0.80],
        PAVE = stage === 'city' ? [0.42, 0.44, 0.42] : [0.48, 0.50, 0.44];
  let roadCount = 0;
  if (stage === 'village'){
    // 村は幹線1本＋交差する道2本だけ。舗装面は作らない
    plane(cfg.areaX*2 + 60, 7, 0, 0, 0.03, ASPHALT); roadCount++;
    for (const x of [-90, 70]){
      plane(6, cfg.areaZ*2 + 40, x, 0, 0.03, ASPHALT); roadCount++;
    }
    for (let x = -cfg.areaX; x <= cfg.areaX; x += 9)
      plane(3.2, 0.28, x, 0, 0.05, LINE);
  } else {
    // 市街範囲の舗装（弾道下・機体下にも家が建つため全面を舗装する。
    // 草束は市・町では表示しない）
    const { areaX, areaZ } = cfg;
    plane(areaX*2, areaZ*2, 0, 0, 0.015, PAVE);
    // 格子状の街路。中央の幹線（z=0）は少し広くする
    for (let z = -Math.floor(areaZ/cfg.spacing)*cfg.spacing;
         z <= areaZ; z += cfg.spacing){
      plane(areaX*2, z === 0 ? 10 : cfg.roadW, 0, z, 0.03, ASPHALT); roadCount++;
      for (let x = -areaX + 4; x <= areaX - 4; x += 9)
        plane(3.2, 0.28, x, z, 0.05, LINE);
    }
    for (let x = -Math.floor(areaX/cfg.spacing)*cfg.spacing;
         x <= areaX; x += cfg.spacing){
      plane(cfg.roadW, areaZ*2, x, 0, 0.032, ASPHALT); roadCount++;
      for (let z = -areaZ + 4; z <= areaZ - 4; z += 9)
        plane(0.28, 3.2, x, z, 0.052, LINE);
    }
  }
  const mesh = new THREE.Mesh(mergeColoredGeometries(items),
    new THREE.MeshLambertMaterial({ vertexColors:true,
      polygonOffset:true, polygonOffsetFactor:-6, polygonOffsetUnits:-6 }));
  mesh.receiveShadow = true;
  return { mesh, roadCount };
}
export const TOWN_CONFIG = {
  // spacing: 街路間隔（従来の約2倍＝道路は半分）。housePitch: 住宅格子の間隔
  // buildingSlots: 1区画あたりのビル候補位置。heightScale: ビルの高さ倍率
  city:    { areaX:320, areaZ:240, spacing:84, roadW:8, heightScale:1.15,
             housePitch:13.2, buildingOff:21 },
  town:    { areaX:285, areaZ:215, spacing:96, roadW:7, heightScale:0.9,
             housePitch:14, buildingOff:24 },
  village: { areaX:200, areaZ:150, spacing:0, roadW:7, buildingRatio:0,
             heightScale:1.0, houses:26 },
};
// 村の街路樹。道ごとに樹種を統一し、別の道では別の樹種にする
export const VILLAGE_STREET_TREES = [
  { road:'幹線（z=0）', file:assetUrl('battle/vegetation/tree_aspen.glb'), scale:0.9 },
  { road:'交差西（x=-90）', file:assetUrl('battle/vegetation/tree_oak_a.glb'), scale:0.95 },
  { road:'交差東（x=70）', file:assetUrl('battle/vegetation/tree_pine_a.glb'), scale:0.75 },
];

// 市・町の街路樹の樹種。道ごとにこの順で割り当て、同じ道では統一し、
// 隣の道とは別の樹種にする（三角形数の多い tree_oak_b は使わない）
export const CITY_STREET_SPECIES = [
  { file:assetUrl('battle/vegetation/tree_aspen.glb'),  scale:0.85 },
  { file:assetUrl('battle/vegetation/tree_oak_a.glb'),  scale:0.9 },
  { file:assetUrl('battle/vegetation/tree_pine_a.glb'), scale:0.72 },
  { file:assetUrl('battle/vegetation/tree_pine_b.glb'), scale:0.66 },
];
// 樹高約2mの小さい木（町・村の一般家屋のまわり用）。既存の低木モデルは
// 1本約1,960三角形と重いため、幹＋葉球4つの手続き生成をインスタンシング
// する（fpsに余裕が出たため球の分割を上げて輪郭を滑らかにした）。
// 新規アセットなし
export function smallTreeGeometry(){
  if (BS.smallTreeGeoCache) return BS.smallTreeGeoCache;
  const trunk = new THREE.CylinderGeometry(0.045, 0.075, 0.95, 8);
  trunk.translate(0, 0.475, 0);
  const ball = (r, x, y, z, sy) => {
    const g = new THREE.SphereGeometry(r, 10, 7);
    g.scale(1, sy, 1); g.translate(x, y, z);
    return g;
  };
  BS.smallTreeGeoCache = mergeColoredGeometries([
    { geo:trunk, color:[0.16, 0.10, 0.06] },
    { geo:ball(0.62, 0, 1.42, 0, 0.88), color:[0.055, 0.20, 0.045] },
    { geo:ball(0.42, 0.40, 1.12, 0.14, 0.85), color:[0.075, 0.26, 0.055] },
    { geo:ball(0.38, -0.38, 1.20, -0.16, 0.85), color:[0.045, 0.17, 0.04] },
    { geo:ball(0.30, 0.10, 1.78, -0.10, 0.9), color:[0.065, 0.23, 0.05] },
  ]);
  return BS.smallTreeGeoCache;
}
// 木のリスト（{x,z,rot,s,tint}）を空間区画ごとに分割して InstancedMesh 化する。
// 画面外の区画はフラスタムカリングで描かない（三角形数・命令数対策）
export function addTreeInstances(group, geometry, material, list, cellRegistry){
  if (!geometry || !list.length) return;
  const cells = new Map();
  for (const p of list){
    const key = Math.floor(p.x/45) + ',' + Math.floor(p.z/45);
    if (!cells.has(key)) cells.set(key, []);
    cells.get(key).push(p);
  }
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(),
        e = new THREE.Euler(), v = new THREE.Vector3(),
        sc = new THREE.Vector3(), col = new THREE.Color();
  for (const cellList of cells.values()){
    const inst = new THREE.InstancedMesh(geometry, material, cellList.length);
    cellList.forEach((p, k) => {
      e.set(0, p.rot, 0); q.setFromEuler(e);
      m4.compose(v.set(p.x, 0, p.z), q, sc.set(p.s, p.s, p.s));
      inst.setMatrixAt(k, m4);
      inst.setColorAt(k, col.setScalar(p.tint));
    });
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    inst.castShadow = false; inst.receiveShadow = false;
    inst.computeBoundingSphere();
    group.add(inst);
    if (cellRegistry){
      let cx = 0, cz = 0;
      for (const p of cellList){ cx += p.x; cz += p.z; }
      cellRegistry.push({ mesh:inst, cx:cx/cellList.length,
                          cz:cz/cellList.length });
    }
  }
}
export function buildTown(stage, variant, opts){
  opts = opts || {};
  const cfg = TOWN_CONFIG[stage];
  const seedOff = opts.seed || 0;
  const xMin = opts.xMin !== undefined ? opts.xMin : -Infinity;
  const xMax = opts.xMax !== undefined ? opts.xMax : Infinity;
  const inX = x => x >= xMin + 4 && x <= xMax - 4;
  // 地形背景用：海側へ建物・木を置かない陸判定と、延伸道路との干渉回避
  const landCheck = opts.landCheck || null;
  const avoidRoadSegs = opts.avoidRoadSegments || opts.avoidSegments || [];
  const avoidRiverSegs = opts.avoidRiverSegments || [];
  const avoidSegs = [...avoidRoadSegs, ...avoidRiverSegs];
  // 空港・港の施設範囲（滑走路・岸壁等）に建物・木を置かない
  const avoidZones = opts.avoidFacilityZones || [];
  const nearAvoidRoad = (x, z, margin) =>
    avoidSegs.some(s => distToSegment(x, z, s) < margin)
    || inFacilityZone(x, z, avoidZones, margin);
  const rng = mulberry32((stage === 'city' ? 20261221
                      : stage === 'town' ? 20261222 : 20261223) + seedOff);
  const group = new THREE.Group();
  const roads = buildRoads(stage, cfg, opts);
  group.add(roads.mesh);
  // 建物の配置先（種類ごとの行列リスト）を決める
  const types = buildingParts();
  const buildingIdx = types.map((t, i) => t.kind === 'building' ? i : -1)
                           .filter(i => i >= 0);
  const houseIdx = types.map((t, i) => t.kind === 'house' ? i : -1)
                        .filter(i => i >= 0);
  const placements = types.map(() => []);   // {x,z,rot,sx,sy,sz,tint}
  let buildings = 0, houses = 0, buildingArea = 0, houseArea = 0;
  let streetTrees = 0, streetTreeSpecies = null;
  let smallTrees = 0, smallTreePerHouse = null;
  const treeCells = [];
  const streetTreePos = [];     // 街路樹の位置（小さい木との重なり判定用）
  // 走行ライン・砲口アップの判定（市・町の建物／街路樹／小さい木で共用。
  // 航空タイプの側は走行ラインの制約なし＝機体下にも置く）
  const airA = variant.includes('A'), airB = variant.includes('B');
  const onLane = (x, z) => TOWN_LANE_RECTS.some(r =>
    !(r.side === 'A' ? airA : airB)
    && x >= r.x0 && x <= r.x1 && Math.abs(z) < r.z);
  const nearMuzzle = (x, z) =>
    (x + 60)**2 + z*z < 100 || (x - 55)**2 + z*z < 100;
  const placedFootprints = [];  // ビルの占有矩形（住宅格子との重なり判定用）
  const addPlacement = (ti, x, z, rot, sx, sy, sz) => {
    if (!inX(x)) return;
    if (landCheck && !landCheck(x, z)) return;
    // 延伸道路・川の上に建物をはみ出させない（占有矩形で判定）
    const c = Math.abs(Math.cos(rot)), sn = Math.abs(Math.sin(rot));
    const hw = (c*types[ti].size[0]*sx + sn*types[ti].size[2]*sz)/2;
    const hd = (sn*types[ti].size[0]*sx + c*types[ti].size[2]*sz)/2;
    if (avoidRoadSegs.some(s => footprintOnSegment(x, z, hw, hd, s, 3.5, 0.8))
        || avoidRiverSegs.some(s => footprintOnSegment(x, z, hw, hd, s, 8.6, 0.8))
        || footprintInFacilityZone(x, z, hw, hd, avoidZones, 0.8))
      return;
    placements[ti].push({ x, z, rot, sx, sy, sz, tint:0.9 + rng()*0.18 });
    const area = types[ti].size[0]*sx * types[ti].size[2]*sz;
    if (types[ti].kind === 'building'){ buildings++; buildingArea += area; }
    else { houses++; houseArea += area; }
  };
  if (stage === 'village'){
    // 一般家屋のみ、幹線沿いとその周辺にまばらに点在させる。
    // 道路と家の配置は従来どおり（乱数列と除外条件を変えない）
    const housePos = [];
    let guard = 0;
    while (houses < cfg.houses && guard++ < cfg.houses*60){
      const alongMain = rng() < 0.62;
      const x = (rng()*2 - 1) * cfg.areaX;
      const z = alongMain ? (rng() < 0.5 ? -1 : 1) * (13 + rng()*46)
                          : (rng()*2 - 1) * cfg.areaZ;
      if (Math.abs(z) < 10) continue;   // 幹線の路上には置かない
      const rot = (rng()*2 - 1) * 0.35 + (rng() < 0.5 ? 0 : Math.PI/2);
      if (Math.abs(x) < 108 && Math.abs(z) < 32) continue;  // 従来の回廊
      if (VEG_KEEP_OUT.some(p => (p[0]-x)**2 + (p[1]-z)**2 < p[2] + 120)) continue;
      rng();  // 従来のビル／家屋判定（buildingRatio=0）の乱数消費を維持
      const ti = houseIdx[Math.floor(rng()*houseIdx.length)];
      const s = 0.85 + rng()*0.3;
      const sy = (0.8 + rng()*0.5) * cfg.heightScale;
      addPlacement(ti, x, z, rot, s, sy, s);
      housePos.push([x, z]);
    }
    // 街路樹：道路脇に等間隔で並べ、同じ道では樹種を統一する。
    // 家に近すぎる位置は少しずらして避ける
    const treeRng = mulberry32(20261224 + seedOff);
    const treeLists = VILLAGE_STREET_TREES.map(() => []);
    const addTree = (roadIdx, x, z) => {
      if (!inX(x)) return;
      if (landCheck && !landCheck(x, z)) return;
      if (nearAvoidRoad(x, z, 6)) return;
      if (housePos.some(p => Math.abs(p[0]-x) < 7 && Math.abs(p[1]-z) < 7)) return;
      treeLists[roadIdx].push({ x, z, rot:treeRng()*Math.PI*2,
        s:VILLAGE_STREET_TREES[roadIdx].scale * (0.92 + treeRng()*0.16),
        tint:0.94 + treeRng()*0.12 });
    };
    for (let x = -165; x <= 165; x += 30)        // 幹線の両脇（30m間隔）
      for (const z of [-5.5, 5.5]) addTree(0, x, z);
    for (let z = -154; z <= 154; z += 44)        // 交差する道の両脇（44m間隔）
      for (const dx of [-5.5, 5.5]){
        addTree(1, -90 + dx, z);
        addTree(2, 70 + dx, z);
      }
    VILLAGE_STREET_TREES.forEach((spec, i) => {
      const asset = BS.vegSpecies[spec.file];
      const list = treeLists[i];
      if (!asset || !list.length) return;
      addTreeInstances(group, asset.geometry, asset.material, list, treeCells);
      for (const p of list) streetTreePos.push([p.x, p.z]);
      streetTrees += list.length;
    });
    streetTreeSpecies = VILLAGE_STREET_TREES.map(s => s.road + '=' + s.file);
  } else {
    // 市・町：道路は半分（街路間隔は約2倍）。区画の要所にビルを置き、
    // 空きは一般住宅の格子で埋めつくす
    const anyAir = airA || airB;
    const S = cfg.spacing, off = cfg.buildingOff;
    const blocks = [];
    for (let bx = -Math.floor(cfg.areaX/S)*S + S/2; bx < cfg.areaX; bx += S)
      for (let bz = -Math.floor(cfg.areaZ/S)*S + S/2; bz < cfg.areaZ; bz += S)
        blocks.push([bx, bz]);
    // 1) ビル候補（区画の四隅寄り。町は1〜2棟だけ）
    for (const [bx, bz] of blocks){
      let slots = [[-off,-off],[off,-off],[-off,off],[off,off]]
        .sort(() => rng() - 0.5);
      if (stage === 'town')
        slots = slots.slice(0, rng() < 0.55 ? 2 : 1);
      for (const [dx, dz] of slots){
        const x = bx + dx, z = bz + dz;
        if (onLane(x, z) || nearMuzzle(x, z)) continue;
        // 両軍の間の弾道下は家にする（ビルは置かない）
        if (x > -28 && x < 38 && Math.abs(z) < 34) continue;
        const core = Math.abs(x) < 118 && Math.abs(z) < 54;
        // 航空戦では飛行範囲内の高いビルを家に置き換える（機体下は家）
        if (anyAir && core) continue;
        // 戦場中心部では低い商業ビルだけにし、砲口アップと視界を塞がない
        const ti = core ? buildingIdx[2]
                        : buildingIdx[Math.floor(rng()*buildingIdx.length)];
        const s = 0.85 + rng()*0.3;
        const rot = rng() < 0.5 ? 0 : Math.PI/2;
        const sy = (core ? 0.85 + rng()*0.25
                         : (0.8 + rng()*0.5) * cfg.heightScale);
        addPlacement(ti, x, z, rot, s, sy, s);
        const hw = (rot === 0 ? types[ti].size[0] : types[ti].size[2]) * s/2 + 1.2;
        const hd = (rot === 0 ? types[ti].size[2] : types[ti].size[0]) * s/2 + 1.2;
        placedFootprints.push({ x, z, hw, hd });
      }
    }
    // 2) 一般住宅の格子で区画の空きを埋めつくす（ビルと重なる位置は除く）
    const pitch = cfg.housePitch;
    const half = Math.floor((S/2 - cfg.roadW/2 - 5) / pitch);
    for (const [bx, bz] of blocks){
      for (let i = -half; i <= half; i++)
        for (let j = -half; j <= half; j++){
          const x = bx + i*pitch + (rng()*2 - 1)*0.4;
          const z = bz + j*pitch + (rng()*2 - 1)*0.4;
          if (onLane(x, z) || nearMuzzle(x, z)) continue;
          if (placedFootprints.some(f =>
                Math.abs(f.x - x) < f.hw + 4.5 && Math.abs(f.z - z) < f.hd + 4.5))
            continue;
          const ti = houseIdx[Math.floor(rng()*houseIdx.length)];
          const s = 0.85 + rng()*0.25;
          const rot = rng() < 0.5 ? 0 : Math.PI/2;
          addPlacement(ti, x, z, rot, s, 0.85 + rng()*0.35, s);
        }
    }
  }
  // 建物の占有矩形（木を壁・屋根にめり込ませないための判定用）
  const footprints = [];
  placements.forEach((list, ti) => {
    for (const p of list){
      const c = Math.abs(Math.cos(p.rot)), sn = Math.abs(Math.sin(p.rot));
      footprints.push({ x:p.x, z:p.z, kind:types[ti].kind,
        hw:(c*types[ti].size[0]*p.sx + sn*types[ti].size[2]*p.sz)/2,
        hd:(sn*types[ti].size[0]*p.sx + c*types[ti].size[2]*p.sz)/2 });
    }
  });
  const inBuilding = (x, z, margin) => footprints.some(f =>
    Math.abs(f.x - x) < f.hw + margin && Math.abs(f.z - z) < f.hd + margin);
  // 路上かどうか（木を道路の上に置かない）
  const onRoad = (x, z) => {
    if (stage === 'village')
      return (Math.abs(z) < 4.4 && Math.abs(x) < cfg.areaX + 30)
          || ((Math.abs(x + 90) < 3.9 || Math.abs(x - 70) < 3.9)
              && Math.abs(z) < cfg.areaZ + 20);
    const S = cfg.spacing;
    const rz = Math.round(z/S)*S, rx = Math.round(x/S)*S;
    return (Math.abs(x) <= cfg.areaX && Math.abs(z - rz) < (rz === 0 ? 5 : cfg.roadW/2) + 0.9)
        || (Math.abs(z) <= cfg.areaZ && Math.abs(x - rx) < cfg.roadW/2 + 0.9);
  };
  // 町・村：一般家屋のまわりに樹高約2mの小さい木を生やす
  // （1軒あたり町0〜2本、村3〜5本。ビルと市には生やさない）
  const smallTreeList = [];
  if (stage === 'town' || stage === 'village'){
    const treeRng = mulberry32((stage === 'town' ? 20261225 : 20261226) + seedOff);
    let perMin = Infinity, perMax = 0;
    for (const f of footprints){
      if (f.kind !== 'house') continue;
      const want = stage === 'town' ? Math.floor(treeRng()*3)
                                    : 3 + Math.floor(treeRng()*3);
      let placed = 0;
      const tryPlace = (ang, extra, relax) => {
        const dx = Math.cos(ang), dz = Math.sin(ang);
        const ext = Math.sqrt((f.hw*dx)**2 + (f.hd*dz)**2);
        const x = f.x + dx*(ext + extra), z = f.z + dz*(ext + extra);
        if (!inX(x)) return false;
        if (landCheck && !landCheck(x, z)) return false;
        if (nearAvoidRoad(x, z, 5)) return false;
        if (onRoad(x, z) || inBuilding(x, z, 0.7)) return false;
        if (stage === 'town' && (onLane(x, z) || nearMuzzle(x, z))) return false;
        if (!relax && smallTreeList.some(p =>
              (p.x - x)**2 + (p.z - z)**2 < 2.9)) return false;
        if (streetTreePos.some(p => (p[0] - x)**2 + (p[1] - z)**2 < 6.3))
          return false;
        smallTreeList.push({ x, z, rot:treeRng()*Math.PI*2,
          s:0.85 + treeRng()*0.35, tint:0.88 + treeRng()*0.24 });
        placed++;
        return true;
      };
      for (let a = 0; a < 60 && placed < want; a++)
        tryPlace(treeRng()*Math.PI*2, 1.0 + treeRng()*1.6, false);
      // 村は3本以上を保証する（家がまばらなので通常はここに来ない）
      for (let a = 0; a < 16 && placed < want; a++)
        tryPlace(a*Math.PI/8 + treeRng()*0.2, 1.7, true);
      perMin = Math.min(perMin, placed);
      perMax = Math.max(perMax, placed);
    }
    smallTrees = smallTreeList.length;
    smallTreePerHouse = [perMin === Infinity ? 0 : perMin, perMax];
    addTreeInstances(group, smallTreeGeometry(),
      new THREE.MeshLambertMaterial({ vertexColors:true }), smallTreeList,
      treeCells);
  }
  // 市・町：道路や建物の配置はそのままに、道沿いに街路樹を並べる。
  // 村と同じ対称配列（道路を挟んで両側が向かい合う）で18m間隔にし、
  // 本数は従来（千鳥・36m間隔）の約2倍。同じ道では樹種を統一し、
  // 別の道では別の樹種にする
  if (stage === 'city' || stage === 'town'){
    const treeRng = mulberry32((stage === 'city' ? 20261227 : 20261228) + seedOff);
    const S = cfg.spacing;
    const lists = CITY_STREET_SPECIES.map(() => []);
    const speciesUsed = [];
    const addStreetTree = (spIdx, x, z) => {
      if (!inX(x)) return;
      if (landCheck && !landCheck(x, z)) return;
      if (nearAvoidRoad(x, z, 6)) return;
      if (onLane(x, z) || nearMuzzle(x, z)) return;
      if (inBuilding(x, z, 1.6)) return;
      if (smallTreeList.some(p => (p.x - x)**2 + (p.z - z)**2 < 6.3)) return;
      lists[spIdx].push({ x, z, rot:treeRng()*Math.PI*2,
        s:CITY_STREET_SPECIES[spIdx].scale * (0.9 + treeRng()*0.2),
        tint:0.92 + treeRng()*0.14 });
      streetTreePos.push([x, z]);
    };
    // 横の道（z=一定）。中央の幹線（z=0）は少し広い
    let roadIdx = 0;
    for (let z = -Math.floor(cfg.areaZ/S)*S; z <= cfg.areaZ; z += S, roadIdx++){
      const sp = roadIdx % CITY_STREET_SPECIES.length;
      const off = (z === 0 ? 5 : cfg.roadW/2) + 1.5;
      let n0 = lists[sp].length;
      for (const side of [-1, 1])
        for (let x = -cfg.areaX + 18; x <= cfg.areaX - 12; x += 18){
          // 交差点の近くには置かない
          const rx = Math.round(x/S)*S;
          if (Math.abs(x - rx) < cfg.roadW/2 + 4) continue;
          addStreetTree(sp, x, z + side*off);
        }
      speciesUsed.push('横道z=' + z + '=' + CITY_STREET_SPECIES[sp].file
                       + '×' + (lists[sp].length - n0));
    }
    // 縦の道（x=一定）。横の道と樹種が重ならないよう割り当てをずらす
    roadIdx = 0;
    for (let x = -Math.floor(cfg.areaX/S)*S; x <= cfg.areaX; x += S, roadIdx++){
      const sp = (roadIdx + 2) % CITY_STREET_SPECIES.length;
      const off = cfg.roadW/2 + 1.5;
      let n0 = lists[sp].length;
      for (const side of [-1, 1])
        for (let z = -cfg.areaZ + 18; z <= cfg.areaZ - 12; z += 18){
          const rz = Math.round(z/S)*S;
          if (Math.abs(z - rz) < cfg.roadW/2 + 4) continue;
          addStreetTree(sp, x + side*off, z);
        }
      speciesUsed.push('縦道x=' + x + '=' + CITY_STREET_SPECIES[sp].file
                       + '×' + (lists[sp].length - n0));
    }
    CITY_STREET_SPECIES.forEach((spec, i) => {
      const asset = BS.vegSpecies[spec.file];
      if (!asset) return;
      addTreeInstances(group, asset.geometry, asset.material, lists[i], treeCells);
      streetTrees += lists[i].length;
    });
    streetTreeSpecies = speciesUsed;
  }
  // 種類ごとに InstancedMesh 化（部品ごとに1描画。ビルは面グループ分）
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(),
        e = new THREE.Euler(), v = new THREE.Vector3(), sc = new THREE.Vector3(),
        col = new THREE.Color();
  types.forEach((t, ti) => {
    const list = placements[ti];
    if (!list.length) return;
    for (const part of t.parts){
      const inst = new THREE.InstancedMesh(part.geometry, part.material, list.length);
      list.forEach((p, k) => {
        e.set(0, p.rot, 0); q.setFromEuler(e);
        m4.compose(v.set(p.x, 0, p.z), q, sc.set(p.sx, p.sy, p.sz));
        inst.setMatrixAt(k, m4);
        inst.setColorAt(k, col.setScalar(p.tint));
      });
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      inst.castShadow = true; inst.receiveShadow = true;
      inst.computeBoundingSphere();
      group.add(inst);
    }
  });
  // 検証用: 弾道下（両軍の間）の家数と、走行ライン上の建物数
  let centralHouses = 0, laneBuildings = 0;
  placements.forEach((list, ti) => {
    for (const pl of list){
      if (types[ti].kind === 'house'
          && pl.x > -28 && pl.x < 38 && Math.abs(pl.z) < 34) centralHouses++;
      if (TOWN_LANE_RECTS.some(r => pl.x >= r.x0 && pl.x <= r.x1
          && Math.abs(pl.z) < r.z)) laneBuildings++;
    }
  });
  return { group, buildings, houses, roads:roads.roadCount,
           streetTrees, streetTreeSpecies, streetTreePos,
           smallTrees, smallTreePerHouse,
           treeCells,
           buildingArea:Math.round(buildingArea),
           houseArea:Math.round(houseArea), centralHouses, laneBuildings };
}
// 段階に応じて森と草を切り替える。市・町・村とも森は一切出さない
// （村の木は街路樹として市街グループ側で描く）。草束は市・町では
// 全て隠し、村では道路の上だけ隠す。人口0は全て戻す
export function applyTownVegetation(stage){
  const dirty = new Set();
  let treesVisible = 0, treesHidden = 0;
  for (const t of BS.vegInstances){
    const hide = stage !== 'none';   // 市町村では森を描写しない
    if (hide) treesHidden++; else treesVisible++;
    if (t.terrainScale !== undefined && t.terrainScale !== (hide ? 0 : 1)){
      // 地形背景で拡大／非表示にした木を従来表示へ戻す
      t.terrainScale = hide ? 0 : 1;
      t.hidden = hide;
      t.mesh.setMatrixAt(t.index, hide ? _zeroMatrix : t.matrix);
      dirty.add(t.mesh);
    } else if (hide !== t.hidden){
      t.hidden = hide;
      t.mesh.setMatrixAt(t.index, hide ? _zeroMatrix : t.matrix);
      dirty.add(t.mesh);
    }
  }
  let grassCityHidden = 0;
  const cfg = TOWN_CONFIG[stage];
  for (const g of BS.grassInstances){
    let hide = false;
    if (stage === 'city' || stage === 'town'){
      hide = true;   // 市・町では草を表示しない
    } else if (cfg && stage === 'village'){
      hide = (Math.abs(g.z) < 5.5 && Math.abs(g.x) < cfg.areaX + 30)
          || ((Math.abs(g.x + 90) < 4.5 || Math.abs(g.x - 70) < 4.5)
              && Math.abs(g.z) < cfg.areaZ + 20);
    }
    if (hide) grassCityHidden++;
    if (hide !== g.cityHidden){
      g.cityHidden = hide;
      // 候補草（ユニット進路範囲内）の表示は updateGrassSuppression が
      // 最終決定する。ここでは隠す方向だけ即時反映し、戻す方向は
      // 候補外のものだけ反映する
      if (hide || !g.candidate){
        g.hidden = hide;
        g.mesh.setMatrixAt(g.index, hide ? _zeroMatrix : g.matrix);
        dirty.add(g.mesh);
      }
    }
  }
  for (const m of dirty) m.instanceMatrix.needsUpdate = true;
  return { treesVisible, treesHidden, grassCityHidden };
}
export function applyTownStage(stage, params){
  // 航空タイプの側は走行ラインの制約を外して機体下にも家を置くため、
  // 段階だけでなく航空の有無でも構築し直す
  const variant = params
    ? ((params.atk.type === 'air' ? 'A' : '')
       + (params.def.type === 'air' ? 'B' : '')) || 'ground'
    : 'ground';
  const key = stage + ':' + variant;
  if (key === BS.townKey){
    if (BS.townGroup) BS.townGroup.visible = stage !== 'none';
    return;
  }
  BS.townKey = key;
  if (BS.townGroup){ BS.scene.remove(BS.townGroup); BS.townGroup = null; }
  const veg = applyTownVegetation(stage);
  if (stage === 'none'){
    BS.townTreeCells = [];
    BS.townStats = { stage, variant, buildings:0, houses:0, roads:0,
                  streetTrees:0, streetTreeSpecies:null, smallTrees:0,
                  smallTreePerHouse:null,
                  buildingArea:0, houseArea:0, centralHouses:0, laneBuildings:0, ...veg };
    return;
  }
  const built = buildTown(stage, variant);
  BS.townTreeCells = built.treeCells;
  BS.townGroup = built.group;
  BS.scene.add(BS.townGroup);
  BS.townStats = { stage, variant, buildings:built.buildings, houses:built.houses,
                roads:built.roads, streetTrees:built.streetTrees,
                streetTreeSpecies:built.streetTreeSpecies,
                streetTreePos:built.streetTreePos,
                smallTrees:built.smallTrees,
                smallTreePerHouse:built.smallTreePerHouse,
                buildingArea:built.buildingArea, houseArea:built.houseArea,
                centralHouses:built.centralHouses,
                laneBuildings:built.laneBuildings, ...veg };
}

/* ---- 地形背景（敵味方ヘックス＋周囲8ヘックス） ----
   default.hexmap（同じフォルダにコピー）をミニマップで選び、攻撃側→
   隣接する防御側ヘックスを指定すると、両軍＋周囲8ヘックスの地形・人口・
   道路／河川を自動抽出して params.terrain で渡す。シーン内では攻撃側を
   左・防御側を右に正規化し、周囲8ヘックスを攻撃方向に応じて回転配置
   する（縮尺圧縮は割り切る）。ユニットのヘックスは現状品質（森の近景木・
   市町村の建物と街路樹）、背景ヘックスは簡略化（遠景ビルボード・簡略建物）。
   隣接ヘックスが海ならその方向は地平線まで海、陸なら地平線まで陸にする
   （最近傍パッチの領域を地平線まで延ばすマスク＋砂浜。海岸線は両ユニットの
   真ん中を基本に、奥のヘックス形状に合わせて曲げる）。道路はユニットの
   ヘックスが道路の場合に村と同じデザインで描き、隣接ヘックスにも道路が
   あればその方向へ地平線まで延伸する（2つは両方向＋交差点、3つ以上は
   1方向のみ）。道路上に草・木は生やさず、街路樹を並べる。
   境界は地面色と密度の遷移で自然にし、
   市町村だけくっきり分ける。景色の乱数の種はヘックスIDから決める */
export const TERRAIN_LABEL = { plain:'平地', forest:'森', mountain:'山', water:'海',
                        marsh:'沼' };
export function terrainPatches(terrain){
  const mk = (info, role, cx, cz) => ({
    info, role, cx, cz,
    stage:populationStage(info.population),
    kind:populationStage(info.population) !== 'none'
      ? populationStage(info.population) : info.terrain });
  return [ mk(terrain.atk, 'atk', -62, 0), mk(terrain.def, 'def', 62, 0),
           ...(terrain.around || []).map(i => mk(i, 'around', i.dx, i.dz)) ];
}
export function nearestPatch(patches, x, z){
  let best = patches[0], bestD = Infinity;
  for (const p of patches){
    const d = (p.cx-x)**2 + (p.cz-z)**2;
    if (d < bestD){ bestD = d; best = p; }
  }
  return best;
}
export const BROADLEAF_FILES = [assetUrl('battle/vegetation/tree_oak_a.glb'), assetUrl('battle/vegetation/tree_oak_b.glb'),
                         assetUrl('battle/vegetation/tree_aspen.glb')];
export function onLaneRect(x, z){
  return TOWN_LANE_RECTS.some(r => x >= r.x0 && x <= r.x1 && Math.abs(z) < r.z);
}
// 海／陸の分類。最近傍パッチの領域（ボロノイ）をそのまま地平線まで延ばす
// ことで、隣接ヘックスが海ならその方向は地平線まで海、陸なら地平線まで
// 陸になる。海岸線は両ユニットの真ん中（x=0）が基本で、奥の陸／海
// ヘックスの領域に沿って曲がる。中心から離れるほど座標をうねらせて
// 海岸線を自然に曲げる（ユニット付近ではうねらせない）
export function makeWaterClassifier(patches, seed){
  const rng = mulberry32((seed || 20261211) ^ 0x5ea5);
  const ph = [rng()*6.28, rng()*6.28, rng()*6.28, rng()*6.28];
  return (x, z) => {
    const d0 = Math.hypot(x, z);
    const amp = smooth((d0 - 70)/180);
    const wx = x + amp*(16*Math.sin(z*0.008 + ph[0])
                        + 10*Math.sin(z*0.021 + ph[1]));
    const wz = z + amp*(16*Math.sin(x*0.008 + ph[2])
                        + 10*Math.sin(x*0.019 + ph[3]));
    return nearestPatch(patches, wx, wz).kind === 'water';
  };
}
// 地平線まで届く海／陸マスク（3000m四方）。海は不透明、陸は草色の斑点、
// 海と陸の境界には砂浜を描く。seaSandCanvas は陸を透明にした版で、
// 地形オーバーレイの上に重ねてパッチ色のはみ出しを消すために使う
export function buildHorizonMask(patches, seed){
  const isWater = makeWaterClassifier(patches, seed);
  const S = 1024, EXT = 1500;
  const cls = new Uint8Array(S*S);
  for (let j = 0; j < S; j++){
    const z = (j + 0.5)/S*2*EXT - EXT;
    for (let i = 0; i < S; i++){
      const x = (i + 0.5)/S*2*EXT - EXT;
      cls[j*S + i] = isWater(x, z) ? 1 : 0;
    }
  }
  // 砂浜：境界から2ピクセル（約6m）以内
  const sand = new Uint8Array(S*S);
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++){
    const c = cls[j*S + i];
    let edge = false;
    for (let dj = -2; dj <= 2 && !edge; dj++)
      for (let di = -2; di <= 2; di++){
        const ii = i + di, jj = j + dj;
        if (ii < 0 || jj < 0 || ii >= S || jj >= S) continue;
        if (cls[jj*S + ii] !== c){ edge = true; break; }
      }
    sand[j*S + i] = edge ? 1 : 0;
  }
  const mkCanvas = landOpaque => {
    const c = document.createElement('canvas'); c.width = S; c.height = S;
    const g = c.getContext('2d');
    const img = g.createImageData(S, S);
    const rng = mulberry32((seed || 20261211) ^ 0x9a17);
    for (let k = 0; k < S*S; k++){
      const o = k*4, n = rng();
      if (sand[k]){
        img.data[o] = 216; img.data[o+1] = 196; img.data[o+2] = 150;
        img.data[o+3] = 235;
      } else if (cls[k]){
        img.data[o] = 44 + n*8; img.data[o+1] = 124 + n*10;
        img.data[o+2] = 192 + n*12; img.data[o+3] = 255;
      } else if (landOpaque){
        // 両軍とも海のときに陸の領域を草原として描く（斑点で質感を付ける）
        img.data[o] = 118 + n*26; img.data[o+1] = 196 + n*22;
        img.data[o+2] = 72 + n*18; img.data[o+3] = 255;
      } else {
        img.data[o+3] = 0;
      }
    }
    g.putImageData(img, 0, 0);
    return c;
  };
  const tex = new THREE.CanvasTexture(mkCanvas(true));
  tex.colorSpace = THREE.SRGBColorSpace;
  registerQualityTexture(tex, 8, 4);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2*EXT, 2*EXT),
    new THREE.MeshLambertMaterial({ map:tex, transparent:true,
      depthWrite:false,
      // 地面（y=0）との高さ差は6mmしかなく、遠方では深度精度が足りず
      // 海の地平線側に陸（草地）がちらつくため、深度を手前へずらす
      polygonOffset:true, polygonOffsetFactor:-2, polygonOffsetUnits:-2 }));
  mesh.rotation.x = -Math.PI/2;
  mesh.position.y = 0.006;
  mesh.receiveShadow = true;
  mesh.renderOrder = 0;
  return { mesh, isWater, seaSandCanvas:mkCanvas(false) };
}
// 同一直線上で重なる区間を統合する（両側から同じ線を描く場合の二重防止）
export function mergeCollinearSegments(segments){
  const merged = [];
  for (const s of segments){
    const dx = s.x1 - s.x0, dz = s.z1 - s.z0, len = Math.hypot(dx, dz);
    if (!len) continue;
    const ux = dx/len, uz = dz/len;
    let done = false;
    for (const m of merged){
      const mdx = m.x1 - m.x0, mdz = m.z1 - m.z0, mlen = Math.hypot(mdx, mdz);
      const mux = mdx/mlen, muz = mdz/mlen;
      if (Math.abs(ux*mux + uz*muz) < 0.999) continue;
      const dist = Math.abs((s.x0 - m.x0)*(-muz) + (s.z0 - m.z0)*mux);
      if (dist > 0.5) continue;
      const t0 = (s.x0 - m.x0)*mux + (s.z0 - m.z0)*muz;
      const t1 = (s.x1 - m.x0)*mux + (s.z1 - m.z0)*muz;
      if (Math.min(t0, t1) > mlen + 1 || Math.max(t0, t1) < -1) continue;
      const lo = Math.min(0, t0, t1), hi = Math.max(mlen, t0, t1);
      const bx = m.x0, bz = m.z0;
      m.x0 = bx + mux*lo; m.z0 = bz + muz*lo;
      m.x1 = bx + mux*hi; m.z1 = bz + muz*hi;
      done = true;
      break;
    }
    if (!done) merged.push({ ...s });
  }
  return merged;
}
// 道路の延伸計画。ユニットのヘックスに道路があり、隣接ヘックスにも
// 道路があるとき、その方向へ地平線までまっすぐ描く。隣接道路が2つなら
// 両方向に描いて交差点を設け、3つ以上ならどれか1方向のみ描く
// （平行して道路が走っている可能性が高いため。相手ユニット方向を優先し、
// 次に背後方向、それ以外は北寄りを選ぶ。マップ上の配置との差は割り切る）
export function planTerrainRoads(patches){
  const segments = [], intersections = [], info = [];
  for (const p of [patches[0], patches[1]]){
    if (!p.info.road || p.kind === 'water'){
      info.push({ side:p.role, hex:p.info.id, road:false,
                  adjacentRoads:[], selected:[] });
      continue;
    }
    const cands = [];
    for (const q of patches){
      if (q === p) continue;
      const dx = q.cx - p.cx, dz = q.cz - p.cz, d = Math.hypot(dx, dz);
      if (d > 135 || !q.info.road || q.kind === 'water') continue;
      cands.push({ q, dx:dx/d, dz:dz/d });
    }
    let selected = cands;
    if (cands.length >= 3){
      const score = c => c.q.role !== 'around' ? 0
        : (p.role === 'atk' ? (c.dx < -0.9 ? 1 : 2)
                            : (c.dx > 0.9 ? 1 : 2));
      selected = [[...cands].sort((a, b) =>
        score(a) - score(b) || a.dz - b.dz)[0]];
    }
    info.push({ side:p.role, hex:p.info.id, road:true,
                adjacentRoads:cands.map(c => c.q.info.id),
                selected:selected.map(c => c.q.info.id),
                intersection:selected.length === 2 });
    if (selected.length === 2) intersections.push({ x:p.cx, z:p.cz });
    if (!selected.length){
      // 隣接道路なし：自軍側の半分だけ従来どおり描く
      segments.push(p.role === 'atk' ? { x0:-150, z0:0, x1:0, z1:0 }
                                     : { x0:0, z0:0, x1:150, z1:0 });
    } else {
      for (const c of selected){
        segments.push({ x0:p.cx, z0:p.cz,
                        x1:p.cx + c.dx*1500, z1:p.cz + c.dz*1500 });
        // 反対方向へはヘックスの縁まで短く延ばす（交差点の腕）
        const opp = selected.some(o => o !== c
          && o.dx*c.dx + o.dz*c.dz < -0.9);
        if (!opp) segments.push({ x0:p.cx, z0:p.cz,
                                  x1:p.cx - c.dx*78, z1:p.cz - c.dz*78 });
      }
    }
  }
  // 市街の幹線（z=0）と重なる区間は市街側の道路に任せて切り取る
  // （二重描画で黒くなるのを防ぐ）
  let clipped = [];
  for (const s of segments){
    let parts = [s];
    if (Math.abs(s.z0) < 0.1 && Math.abs(s.z1) < 0.1){
      for (const p of [patches[0], patches[1]]){
        if (p.stage === 'none') continue;
        const areaX = TOWN_CONFIG[p.stage].areaX;
        const rx0 = p.role === 'atk' ? -areaX : 0;
        const rx1 = p.role === 'atk' ? 0 : areaX;
        const next = [];
        for (const part of parts){
          const lo = Math.min(part.x0, part.x1), hi = Math.max(part.x0, part.x1);
          if (hi <= rx0 || lo >= rx1){ next.push(part); continue; }
          if (lo < rx0) next.push({ x0:lo, z0:0, x1:rx0, z1:0 });
          if (hi > rx1) next.push({ x0:rx1, z0:0, x1:hi, z1:0 });
        }
        parts = next;
      }
    }
    clipped.push(...parts.filter(s2 =>
      Math.hypot(s2.x1 - s2.x0, s2.z1 - s2.z0) > 4));
  }
  const merged = mergeCollinearSegments(clipped);
  return { segments:merged, intersections, info };
}
// 川の経路計画。隣接ヘックス同士が川なら繋がっていると仮定するが、
// 各ヘックスから隣接方向へ地平線まで直線を引く方式は使わない（方向が
// 一致しない川同士が交差して見えるため）。代わりに川ヘックスを頂点、
// 隣接する川／海を辺とするグラフを作り、各頂点では接続候補の中から
// 最も直線的に繋がる2方向だけを選ぶ。直線に繋がる組み合わせがあれば
// それだけを繋ぎ、なければ角度が最も穏やかな（内角が最大の）組み合わせ
// だけを繋いで、他の枝は無視する。辺は両端のヘックスが互いに選んだ
// 場合だけ採用し、採用された辺をヘックス中心を通る1本の経路として
// 曲げて描く。隣接ヘックス側から手前へ直線を延ばすこともしない。
// 経路の端が背景ヘックスで、接続候補がその1つだけの場合は、川が
// 画面外へ続くものとして地平線まで延ばす。接続候補が複数あって
// 曲がって終わる端は、そのヘックスで止め、その先は描かない。
// ユニット側の端は従来どおり短い区間だけ延ばす。隣接する川がない
// 場合は従来どおり短い区間だけ描く（ユニット側は編隊の背後）
export function planTerrainRivers(patches){
  const nodes = patches.filter(p => p.info.river && p.kind !== 'water')
    .map(patch => ({ patch, cands:[], selected:[], connected:[],
                     mode:'isolated', angleDeg:null }));
  const nodeByPatch = new Map(nodes.map(n => [n.patch, n]));
  // 隣接判定は表示位置の距離ではなく、row/col から求めたキューブ座標の
  // 隣接関係で行う（背景スロットの圧縮で距離が変わるため）
  const cubeOf = info => {
    const z = info.row - (info.col >> 1);
    return { x:info.col, y:-info.col - z, z };
  };
  const adjacent = (a, b) => {
    const ca = cubeOf(a.info), cb = cubeOf(b.info);
    return Math.max(Math.abs(ca.x - cb.x), Math.abs(ca.y - cb.y),
                    Math.abs(ca.z - cb.z)) === 1;
  };
  for (const n of nodes){
    const p = n.patch;
    for (const q of patches){
      if (q === p || !adjacent(p, q)) continue;
      // 隣接する川、または海（河口）へ繋がっていると仮定する
      if (!q.info.river && q.kind !== 'water') continue;
      if (q.kind !== 'water' && !nodeByPatch.has(q)) continue;
      const dx = q.cx - p.cx, dz = q.cz - p.cz, d = Math.hypot(dx, dz) || 1;
      n.cands.push({ q, dx:dx/d, dz:dz/d, water:q.kind === 'water' });
    }
    if (n.cands.length <= 1){
      n.selected = n.cands;
      n.mode = n.cands.length ? 'single' : 'isolated';
    } else {
      // 候補の組み合わせごとに内角を求め、最も直線に近いものを選ぶ。
      // 同点の場合はユニットのヘックスを含む組み合わせ、東西方向に
      // 近い組み合わせ、ヘックスIDの小さい順に決める（決定論的）
      const pairs = [];
      for (let i = 0; i < n.cands.length; i++)
        for (let j = i + 1; j < n.cands.length; j++){
          const a = n.cands[i], b = n.cands[j];
          const dot = clamp(a.dx*b.dx + a.dz*b.dz, -1, 1);
          pairs.push({ pair:[a, b], dot,
            unit:(a.q.role !== 'around' || b.q.role !== 'around') ? 0 : 1,
            axis:-(Math.abs(a.dx) + Math.abs(b.dx)),
            ids:[a.q.info.id, b.q.info.id].sort((x, y) => x - y) });
        }
      pairs.sort((a, b) =>
        (Math.abs(a.dot - b.dot) > 1e-9 ? a.dot - b.dot : 0)
        || a.unit - b.unit || a.axis - b.axis
        || a.ids[0] - b.ids[0] || a.ids[1] - b.ids[1]);
      const best = pairs[0];
      n.selected = best.pair;
      n.angleDeg = Math.round(Math.acos(best.dot)*180/Math.PI);
      n.mode = n.angleDeg >= 170 ? 'straight'
        : (n.cands.length > 2 ? 'gentle-bend' : 'bend');
    }
  }
  // 辺は両端が互いに選んだ場合だけ採用する。無視された枝の先の
  // ヘックスから手前へ描くこともしない。海は常に接続を受け入れる
  for (const n of nodes){
    n.connected = n.selected.filter(c => c.water
      || nodeByPatch.get(c.q).selected.some(o => o.q === n.patch));
  }
  const info = nodes.map(n => ({
    role:n.patch.role, hex:n.patch.info.id,
    adjacentRivers:n.cands.map(c => c.q.info.id),
    selected:n.selected.map(c => c.q.info.id),
    connected:n.connected.map(c => c.q.info.id),
    ignored:n.cands.filter(c => !n.connected.includes(c))
      .map(c => c.q.info.id),
    mode:n.mode, angleDeg:n.angleDeg,
    confluence:false }));
  const landEdges = n => n.connected.filter(c => !c.water);
  const waterEdge = n => n.connected.find(c => c.water) || null;
  // 経路端の延長点。接続候補が1つだけの端だけ延ばす（背景は地平線まで、
  // ユニット側は短く）。候補が複数あって曲がって終わる端は延ばさない
  const extensionPoint = (n, neighborPatch) => {
    if (n.cands.length !== 1) return null;
    const dx = n.patch.cx - neighborPatch.cx;
    const dz = n.patch.cz - neighborPatch.cz;
    const d = Math.hypot(dx, dz) || 1;
    const len = n.patch.role === 'around' ? 1500 : 78;
    return { x:n.patch.cx + dx/d*len, z:n.patch.cz + dz/d*len,
             extension:true };
  };
  // 頂点列の角を二次ベジェで丸める（直線区間はそのまま）。曲げ量は
  // 隣接区間の長さに応じて決めるため、同じヘックスでは同じ経路になる
  const smoothPoints = (points, closed) => {
    if (points.length < 3) return points;
    const out = [];
    const corner = (prev, cur, next) => {
      const v0x = prev.x - cur.x, v0z = prev.z - cur.z;
      const v1x = next.x - cur.x, v1z = next.z - cur.z;
      const l0 = Math.hypot(v0x, v0z), l1 = Math.hypot(v1x, v1z);
      if (!l0 || !l1){ out.push(cur); return; }
      const dot = (v0x*v1x + v0z*v1z)/(l0*l1);
      if (dot < -0.999){ out.push(cur); return; }   // 直線は曲げない
      const trim = Math.min(42, l0*0.35, l1*0.35);
      const p0 = { x:cur.x + v0x/l0*trim, z:cur.z + v0z/l0*trim };
      const p1 = { x:cur.x + v1x/l1*trim, z:cur.z + v1z/l1*trim };
      out.push(p0);
      const steps = Math.max(2, Math.ceil(trim/6));
      for (let i = 1; i < steps; i++){
        const t = i/steps, u = 1 - t;
        out.push({ x:u*u*p0.x + 2*u*t*cur.x + t*t*p1.x,
                   z:u*u*p0.z + 2*u*t*cur.z + t*t*p1.z });
      }
      out.push(p1);
    };
    if (closed){
      for (let i = 0; i < points.length; i++)
        corner(points[(i + points.length - 1) % points.length], points[i],
               points[(i + 1) % points.length]);
      out.push({ ...out[0] });
    } else {
      out.push(points[0]);
      for (let i = 1; i < points.length - 1; i++)
        corner(points[i - 1], points[i], points[i + 1]);
      out.push(points[points.length - 1]);
    }
    return out;
  };
  const paths = [], segments = [], terminals = [], pathInfo = [];
  const addPath = (controlPoints, hexIds, closed) => {
    const points = smoothPoints(controlPoints, closed);
    const pathIndex = paths.length;
    let seed = 20261211;
    for (const id of hexIds)
      seed = (Math.imul(seed ^ id, 2654435761) >>> 0);
    paths.push({ points, controlPoints, hexIds, closed:!!closed, seed });
    for (let i = 1; i < points.length; i++)
      segments.push({ x0:points[i - 1].x, z0:points[i - 1].z,
                      x1:points[i].x, z1:points[i].z, pathIndex });
    pathInfo.push({ hexIds, closed:!!closed,
                    points:controlPoints.map(p =>
                      [Math.round(p.x), Math.round(p.z)]) });
    return pathIndex;
  };
  const visited = new Set();
  for (const startNode of nodes){
    if (visited.has(startNode)) continue;
    // 連結成分を集める（採用された辺だけを辿る）
    const comp = [], stack = [startNode];
    visited.add(startNode);
    while (stack.length){
      const n = stack.pop();
      comp.push(n);
      for (const c of landEdges(n)){
        const m = nodeByPatch.get(c.q);
        if (!visited.has(m)){ visited.add(m); stack.push(m); }
      }
    }
    if (comp.length === 1){
      const n = comp[0], p = n.patch;
      const w = waterEdge(n);
      if (w){
        const ext = extensionPoint(n, w.q);
        const pts = [...(ext ? [ext] : []), { x:p.cx, z:p.cz },
                     { x:w.q.cx, z:w.q.cz }];
        const pi = addPath(pts, [p.info.id, w.q.info.id]);
        if (!ext) terminals.push({ x:p.cx, z:p.cz, pathIndex:pi });
      } else if (!n.cands.length){
        // 隣接する川がない場合は従来どおり短い区間だけ描く
        const pts = p.role !== 'around'
          ? [{ x:p.cx + (p.role === 'atk' ? -42 : 42), z:-72 },
             { x:p.cx + (p.role === 'atk' ? -42 : 42), z:72 }]
          : [{ x:p.cx, z:p.cz - 72 }, { x:p.cx, z:p.cz + 72 }];
        addPath(pts, [p.info.id]);
      }
      // 候補はあるが全て無視された枝は描かない
      continue;
    }
    // 成分内を端から辿って頂点列にする（各頂点の接続は最大2つ）
    const endpoints = comp.filter(n => landEdges(n).length !== 2);
    const closed = endpoints.length === 0;
    let cur = closed ? comp[0] : endpoints[0];
    let prev = null;
    const order = [];
    while (cur){
      order.push(cur);
      const next = landEdges(cur)
        .map(c => nodeByPatch.get(c.q)).find(m => m !== prev);
      prev = cur;
      cur = next || null;
      if (cur === order[0]) break;
    }
    const pts = [], hexIds = [];
    const addEnd = (n, neighborPatch, atStart) => {
      const w = waterEdge(n);
      if (w){
        const wp = { x:w.q.cx, z:w.q.cz };
        if (atStart){ pts.unshift(wp); hexIds.unshift(w.q.info.id); }
        else { pts.push(wp); hexIds.push(w.q.info.id); }
        return;
      }
      const ext = extensionPoint(n, neighborPatch);
      if (ext){
        if (atStart) pts.unshift(ext); else pts.push(ext);
      }
    };
    for (const n of order){
      pts.push({ x:n.patch.cx, z:n.patch.cz });
      hexIds.push(n.patch.info.id);
    }
    if (!closed){
      addEnd(order[0], order[1].patch, true);
      addEnd(order[order.length - 1], order[order.length - 2].patch, false);
    }
    const pi = addPath(pts, hexIds, closed);
    if (!closed){
      // 延長も海への接続もなくヘックス中心で終わる端は、端部を丸める
      const first = order[0], last = order[order.length - 1];
      if (!waterEdge(first) && !extensionPoint(first, order[1].patch))
        terminals.push({ x:first.patch.cx, z:first.patch.cz, pathIndex:pi });
      if (!waterEdge(last)
          && !extensionPoint(last, order[order.length - 2].patch))
        terminals.push({ x:last.patch.cx, z:last.patch.cz, pathIndex:pi });
    }
  }
  return { paths, segments, confluences:[], terminals, info, pathInfo };
}
// ユニット側市町村の格子道路（buildRoads が描く帯）の範囲一覧。
// 市街範囲はユニットのヘックスより広く背景ヘックス側へも伸びるため、
// 背景市町村の建物や草がその道路上に乗らないよう配置判定に使う
export function townGridRoadBands(patches){
  const bands = [];
  for (const p of [patches[0], patches[1]]){
    if (p.stage === 'none') continue;
    const cfg = TOWN_CONFIG[p.stage];
    const xMin = p.role === 'atk' ? -360 : 0;
    const xMax = p.role === 'atk' ? 0 : 360;
    if (p.stage === 'village'){
      const lo = Math.max(-cfg.areaX - 30, xMin), hi = Math.min(cfg.areaX + 30, xMax);
      if (hi > lo) bands.push({ axis:'h', at:0, w:7, lo, hi });
      for (const x of [-90, 70])
        if (x >= xMin && x <= xMax)
          bands.push({ axis:'v', at:x, w:6, lo:-cfg.areaZ - 20, hi:cfg.areaZ + 20 });
    } else {
      const S = cfg.spacing;
      const lo = Math.max(-cfg.areaX, xMin), hi = Math.min(cfg.areaX, xMax);
      for (let z = -Math.floor(cfg.areaZ/S)*S; z <= cfg.areaZ; z += S)
        bands.push({ axis:'h', at:z, w:z === 0 ? 10 : cfg.roadW, lo, hi });
      for (let x = -Math.floor(cfg.areaX/S)*S; x <= cfg.areaX; x += S)
        if (x >= lo && x <= hi)
          bands.push({ axis:'v', at:x, w:cfg.roadW, lo:-cfg.areaZ, hi:cfg.areaZ });
    }
  }
  return bands;
}
// 点が格子道路の帯から margin 以内にあるか
export function onTownGridRoad(x, z, bands, margin){
  return bands.some(b => {
    const along = b.axis === 'h' ? x : z, across = b.axis === 'h' ? z : x;
    const dAlong = along < b.lo ? b.lo - along : along > b.hi ? along - b.hi : 0;
    const dAcross = Math.max(0, Math.abs(across - b.at) - b.w/2);
    return Math.hypot(dAlong, dAcross) < margin;
  });
}
// 建物の占有矩形（半幅hw・半奥行hd）が格子道路の帯と重なるか
export function footprintOnTownGridRoad(x, z, hw, hd, bands, margin){
  return bands.some(b => b.axis === 'h'
    ? (x + hw + margin > b.lo && x - hw - margin < b.hi
       && Math.abs(z - b.at) < b.w/2 + hd + margin)
    : (z + hd + margin > b.lo && z - hd - margin < b.hi
       && Math.abs(x - b.at) < b.w/2 + hw + margin));
}
// 建物の占有矩形が線分（延伸道路・川）の帯と重なるか。
// 線分の法線方向へ矩形を投影した半幅で判定する
export function footprintOnSegment(x, z, hw, hd, s, halfWidth, margin){
  const dx = s.x1 - s.x0, dz = s.z1 - s.z0, len = Math.hypot(dx, dz);
  if (!len) return false;
  const nx = -dz/len, nz = dx/len;
  const proj = hw*Math.abs(nx) + hd*Math.abs(nz);
  return distToSegment(x, z, s) < halfWidth + proj + margin;
}
// 既存の植生インスタンスを、地形パッチに応じて表示／間引きする。
// ユニットの森は走行ラインのみ間引き、山は広葉樹のみ大きく、沼はまばら
// （従来の約1/3）、平地・海・市町村では森の木を出さない。背景は密度を
// 落とす。道路の上と海の上には木・草を生やさない
export function applyTerrainVegetation(patches, roadSegments, isWater, riverSegments,
                                 facilityZones){
  const dirty = new Set();
  let treesVisible = 0, treesHidden = 0, marshTrees = 0;
  const townBands = townGridRoadBands(patches);
  const onRoad = (x, z) => (roadSegments
    && roadSegments.some(s => distToSegment(x, z, s) < 4.6))
    || onTownGridRoad(x, z, townBands, 0.9);
  const onRiver = (x, z) => riverSegments
    && riverSegments.some(s => distToSegment(x, z, s) < 9.5);
  const m4 = new THREE.Matrix4(), pos = new THREE.Vector3(),
        quat = new THREE.Quaternion(), scl = new THREE.Vector3();
  for (const t of BS.vegInstances){
    const patch = nearestPatch(patches, t.x, t.z);
    const unit = patch.role !== 'around';
    const broad = BROADLEAF_FILES.includes(t.file);
    let show = false, scaleUp = 1;
    if (t.kind === 'farTree'){
      if (patch.kind === 'forest' || patch.kind === 'mountain') show = true;
      else if (patch.kind === 'marsh') show = t.hash < 0.05;  // 従来0.15の1/3
    } else {  // nearTree / bush
      if (patch.kind === 'forest')
        show = unit ? !onLaneRect(t.x, t.z) : t.hash < 0.35;
      else if (patch.kind === 'mountain'){
        show = broad && (unit ? !onLaneRect(t.x, t.z) : t.hash < 0.5);
        if (unit) scaleUp = 1.35;   // 山は木を大きく
      } else if (patch.kind === 'marsh')
        show = t.hash < (unit ? 0.1 : 0.06);  // 従来0.3／0.18の1/3
    }
    if (show && (onRoad(t.x, t.z) || onRiver(t.x, t.z)
                 || inFacilityZone(t.x, t.z, facilityZones, 1)
                 || (isWater && isWater(t.x, t.z))))
      show = false;
    if (show){
      treesVisible++;
      if (patch.kind === 'marsh') marshTrees++;
    } else treesHidden++;
    const wantScale = show ? scaleUp : 0;
    if (t.terrainScale !== wantScale){
      t.terrainScale = wantScale;
      t.hidden = !show;
      if (!show) t.mesh.setMatrixAt(t.index, _zeroMatrix);
      else if (scaleUp === 1) t.mesh.setMatrixAt(t.index, t.matrix);
      else {
        t.matrix.decompose(pos, quat, scl);
        scl.multiplyScalar(scaleUp);
        t.mesh.setMatrixAt(t.index, m4.compose(pos, quat, scl));
      }
      dirty.add(t.mesh);
    }
  }
  let grassHidden = 0;
  for (const g of BS.grassInstances){
    const patch = nearestPatch(patches, g.x, g.z);
    let hide = false;
    if (patch.kind === 'city' || patch.kind === 'town'
        || patch.kind === 'water') hide = true;
    else if (patch.kind === 'village')
      hide = Math.abs(g.z) < 5.5
          || Math.abs(g.x + 90) < 4.5 || Math.abs(g.x - 70) < 4.5;
    else if (patch.kind === 'marsh') hide = g.hash >= 0.5;  // 草は半分くらい
    if (!hide && (onRoad(g.x, g.z) || onRiver(g.x, g.z)
                  || inFacilityZone(g.x, g.z, facilityZones, 0.5)
                  || (isWater && isWater(g.x, g.z))))
      hide = true;   // 道路・川の上と海の上に草は生やさない
    if (hide) grassHidden++;
    if (hide !== g.cityHidden){
      g.cityHidden = hide;
      if (hide || !g.candidate){
        g.hidden = hide;
        g.mesh.setMatrixAt(g.index, hide ? _zeroMatrix : g.matrix);
        dirty.add(g.mesh);
      }
    }
  }
  for (const m of dirty) m.instanceMatrix.needsUpdate = true;
  return { treesVisible, treesHidden, grassHidden, marshTrees };
}
// 地面オーバーレイ（地形色の遷移・川・沼の水面）。
// 境界は放射グラデーションで自然にぼかし、市町村だけくっきりさせる。
// 海と砂浜は地平線マスク（seaSandCanvas）を重ねて描き、奥のヘックスの
// 形状に合わせて海岸線を曲げる。道路はジオメトリで別に描く
export function buildTerrainOverlay(terrain, patches, rng, seaSandCanvas){
  const W = 1024, H = 768, X = 360, Z = 270;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  const px = x => (x + X)/(2*X)*W, py = z => (z + Z)/(2*Z)*H;
  const mScale = W/(2*X);
  const COLORS = { plain:'rgba(140,210,90,0.20)', forest:'rgba(46,96,40,0.38)',
    mountain:'rgba(122,108,70,0.45)', marsh:'rgba(70,140,128,0.50)',
    water:'rgba(46,127,194,0.94)', village:'rgba(150,160,120,0.16)',
    town:'rgba(122,128,112,0.55)', city:'rgba(107,112,107,0.60)' };
  const ordered = [...patches].sort((a, b) =>
    (a.role === 'around' ? 0 : 1) - (b.role === 'around' ? 0 : 1));
  for (const p of ordered){
    const col = COLORS[p.kind] || COLORS.plain;
    const sharp = p.stage === 'city' || p.stage === 'town';
    const r = 78*mScale;
    const gr = g.createRadialGradient(px(p.cx), py(p.cz), r*(sharp ? 0.82 : 0.25),
                                      px(p.cx), py(p.cz), r);
    gr.addColorStop(0, col);
    gr.addColorStop(1, col.replace(/[\d.]+\)$/, '0)'));
    g.fillStyle = gr;
    g.beginPath(); g.arc(px(p.cx), py(p.cz), r, 0, Math.PI*2); g.fill();
    if (p.kind === 'marsh'){
      // 水面に草が半分くらい：小さな水たまりを散らす
      for (let i = 0; i < 46; i++){
        const a = rng()*Math.PI*2, rr = Math.sqrt(rng())*62;
        const x = p.cx + Math.cos(a)*rr, z = p.cz + Math.sin(a)*rr*0.85;
        g.fillStyle = 'rgba(52,130,170,0.55)';
        g.beginPath();
        g.ellipse(px(x), py(z), (4+rng()*9)*mScale, (2.5+rng()*5)*mScale,
                  rng()*Math.PI, 0, Math.PI*2);
        g.fill();
      }
    }
  }
  // 海と砂浜：地平線マスクの該当範囲を重ねる。パッチ色が海側へ
  // はみ出していてもここで消え、海岸線は奥のヘックスに沿って曲がる
  if (seaSandCanvas){
    const S = seaSandCanvas.width, EXT = 1500;
    const sx = (-X + EXT)/(2*EXT)*S, sy = (-Z + EXT)/(2*EXT)*S;
    const sw = 2*X/(2*EXT)*S, sh = 2*Z/(2*EXT)*S;
    g.drawImage(seaSandCanvas, sx, sy, sw, sh, 0, 0, W, H);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  registerQualityTexture(tex, 8, 4);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2*X, 2*Z),
    new THREE.MeshLambertMaterial({ map:tex, transparent:true,
      depthWrite:false,
      polygonOffset:true, polygonOffsetFactor:-4, polygonOffsetUnits:-4 }));
  mesh.rotation.x = -Math.PI/2;
  mesh.position.y = 0.012;
  mesh.receiveShadow = true;
  mesh.renderOrder = 1;
  return mesh;
}
// 延伸道路の描画。村の道路と同じデザイン（アスファルト帯＋破線の中央線、
// 頂点色付きジオメトリ。不透明なので重なっても黒くならない）。
// 街路樹は両脇に対称配列で並べ、同じ道では樹種を統一する
export function buildTerrainRoads(roadPlan, rng, isWater, treeCells, facilityZones){
  const group = new THREE.Group();
  const items = [];
  const ASPHALT = [0.16, 0.16, 0.17], LINE = [0.85, 0.85, 0.80];
  const planeAlong = (cx, cz, len, wid, ang, y, color) => {
    const g = new THREE.PlaneGeometry(len, wid);
    g.rotateX(-Math.PI/2); g.rotateY(-ang); g.translate(cx, y, cz);
    items.push({ geo:g, color });
  };
  const treeLists = CITY_STREET_SPECIES.map(() => []);
  let streetTrees = 0;
  roadPlan.segments.forEach((s, segIdx) => {
    const dx = s.x1 - s.x0, dz = s.z1 - s.z0, len = Math.hypot(dx, dz);
    const ux = dx/len, uz = dz/len, ang = Math.atan2(dz, dx);
    // 海の区間には道路を描かない（海岸で止まる）。25mごとに判定する
    for (let t = 0; t < len; t += 25){
      const segLen = Math.min(25, len - t);
      const cx = s.x0 + ux*(t + segLen/2), cz = s.z0 + uz*(t + segLen/2);
      if (isWater && isWater(cx, cz)) continue;
      if (inFacilityZone(cx, cz, facilityZones, 0)) continue;
      planeAlong(cx, cz, segLen + 0.05, 7, ang, 0.036, ASPHALT);
    }
    for (let t = 4.5; t < len - 2; t += 9){
      const x = s.x0 + ux*t, z = s.z0 + uz*t;
      if (isWater && isWater(x, z)) continue;
      if (inFacilityZone(x, z, facilityZones, 0)) continue;
      // 交差点の中では中央線を止める
      if (roadPlan.intersections.some(p =>
            Math.hypot(p.x - x, p.z - z) < 8)) continue;
      planeAlong(x, z, 3.2, 0.28, ang, 0.056, LINE);
    }
    // 街路樹：両脇5.5m、30m間隔の対称配列（村の幹線と同じ）
    const sp = segIdx % CITY_STREET_SPECIES.length;
    for (let t = 15; t < len - 8; t += 30){
      for (const side of [-1, 1]){
        const x = s.x0 + ux*t - uz*side*5.5;
        const z = s.z0 + uz*t + ux*side*5.5;
        if (onLaneRect(x, z)) continue;
        if (VEG_KEEP_OUT.some(p => (p[0]-x)**2 + (p[1]-z)**2 < p[2])) continue;
        if (isWater && isWater(x, z)) continue;
        if (inFacilityZone(x, z, facilityZones, 2)) continue;
        if (roadPlan.intersections.some(p =>
              Math.hypot(p.x - x, p.z - z) < 13)) continue;
        if (roadPlan.segments.some((o, oi) => oi !== segIdx
              && distToSegment(x, z, o) < 7)) continue;
        treeLists[sp].push({ x, z, rot:rng()*Math.PI*2,
          s:CITY_STREET_SPECIES[sp].scale * (0.9 + rng()*0.2),
          tint:0.92 + rng()*0.14 });
        streetTrees++;
      }
    }
  });
  // 交差点の舗装（腕の継ぎ目を埋める）
  for (const p of roadPlan.intersections)
    planeAlong(p.x, p.z, 9.5, 9.5, 0, 0.037, ASPHALT);
  if (items.length){
    const mesh = new THREE.Mesh(mergeColoredGeometries(items),
      new THREE.MeshLambertMaterial({ vertexColors:true,
        polygonOffset:true, polygonOffsetFactor:-7, polygonOffsetUnits:-7 }));
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  CITY_STREET_SPECIES.forEach((spec, i) => {
    const asset = BS.vegSpecies[spec.file];
    if (!asset || !treeLists[i].length) return;
    addTreeInstances(group, asset.geometry, asset.material,
                     treeLists[i], treeCells);
  });
  return { group, streetTrees };
}
// 川の描画。経路は planTerrainRivers が決めた1本の曲線（ヘックス中心を
// 通り、方向が一致しない箇所では隣接ヘックスへ曲がる）で、その先へ
// 直線を延ばしたり、隣接ヘックス側から手前へ描いたりしない。幅は
// 道路（7m）の約2倍＝14mで、両端に砂浜のような河原、中央は海と同じ色の
// 水面という構成。境目の色は海岸の砂浜と同じ方式に揃える：海岸は砂色
// （sRGB 216,196,150）を alpha 235 の帯として草地と水面の上に重ね、
// テクスチャ補間でぼやけて自然に見える。川も色は砂色と水面色の2色だけを
// 使い、河原の帯は草側・水側の両端で alpha を 0 へ落としてぼかす
// （中間色の帯は不自然になるため使わない）。中心線と幅の決定論的な
// うねりは従来どおりで、種は経路のヘックスIDから決めるため、同じ
// ヘックスでは同じ景色になる。海の区間は描かず海岸で止まる。
// 別の川と交差する箇所では、河原の帯が他方の川の水面の上に横切って
// 描かれないよう、河原の頂点 alpha を他方の川の中心線への距離で
// フェードさせる（水面の幅の中では 0、外側の岸では従来どおり）。
// 道路が川を渡る場合は道路が橋のように上を通る
export function buildTerrainRivers(riverPlan, isWater, facilityZones){
  const items = [];   // {geo, cols} cols は頂点ごとの [r,g,b,a]（線形色）
  // 頂点色は線形色空間として扱われるため、海／砂浜のsRGB色を線形化する
  const BANK = [0.69, 0.56, 0.30];                 // 河原（海岸の砂浜と同じ色）
  const WATER = [0.023, 0.216, 0.545];             // 海と同じ水面色
  const SAND_ALPHA = 235/255;                      // 海岸の砂浜と同じ不透明度
  // 水面リボン（不透明）。河原の alpha フェードの下に隠れる分だけ広く取る
  const WATER_LAYER = [4.6, 0.028, 0.9, 0.13];    // [半幅, y, うねり振幅, 幅変動率]
  // 河原リボンの断面プロファイル [中心からの符号付き距離, alpha]。
  // 外側は草地へ、内側は水面へ alpha を落として、海岸の砂浜のように
  // ぼやけさせる
  const BANK_PROFILE = [[-8.6, 0], [-7.3, SAND_ALPHA], [-5.2, SAND_ALPHA],
                        [-4.0, 0], [4.0, 0], [5.2, SAND_ALPHA],
                        [7.3, SAND_ALPHA], [8.6, 0]];
  const BANK_Y = 0.030, BANK_AMP = 1.3, BANK_VAR = 0.14;
  const paths = riverPlan.paths || [];
  // 他方の川の中心線への距離（自経路は除く）。交差部で河原が他方の
  // 水面に乗らないための alpha 係数と、サンプル細分化の判定に使う
  const otherDist = (x, z, ownPath) => {
    let dMin = Infinity;
    for (const s of riverPlan.segments){
      if (s.pathIndex === ownPath) continue;
      const d = distToSegment(x, z, s);
      if (d < dMin) dMin = d;
    }
    return dMin;
  };
  const bankFactor = (x, z, ownPath) =>
    smooth((otherDist(x, z, ownPath) - 4.4)/1.6);
  // 断面プロファイル付きリボン。pts: [{x, z, hw, nx, nz}]（hw は基準半幅
  // 7.3m に対する倍率として扱い、プロファイルの距離に掛ける）。
  // alphaFn があれば頂点ごとに alpha へ係数を掛ける（交差部の河原用）
  const ribbon = (pts, y, color, profile, alphaFn) => {
    if (pts.length < 2) return;
    const pos = [], nor = [], cols = [], idx = [];
    const m = profile.length;   // 断面の頂点数
    pts.forEach((p, i) => {
      for (let k = 0; k < m; k++){
        const d = profile[k][0]*p.hw;
        const vx = p.x + p.nx*d, vz = p.z + p.nz*d;
        pos.push(vx, y, vz);
        nor.push(0, 1, 0);
        cols.push(color[0], color[1], color[2],
                  profile[k][1] * (alphaFn ? alphaFn(vx, vz) : 1));
      }
      if (i > 0){
        const a = (i - 1)*m, b = i*m;
        for (let k = 0; k < m - 1; k++)
          idx.push(a + k, a + k + 1, b + k, a + k + 1, b + k + 1, b + k);
      }
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    g.setIndex(idx);
    items.push({ geo:g, cols });
  };
  for (let pi = 0; pi < paths.length; pi++){
    const path = paths[pi];
    const pts = path.points;
    if (pts.length < 2) continue;
    // 経路の累積長と、弧長位置での中心・接線を求める
    const cum = [0];
    for (let i = 1; i < pts.length; i++)
      cum.push(cum[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x,
                                       pts[i].z - pts[i - 1].z));
    const total = cum[cum.length - 1];
    if (!total) continue;
    let segI = 1;
    const at = t => {
      while (segI < pts.length - 1 && cum[segI] < t) segI++;
      const l = cum[segI] - cum[segI - 1] || 1;
      const f = clamp((t - cum[segI - 1])/l, 0, 1);
      const a = pts[segI - 1], b = pts[segI];
      const dx = b.x - a.x, dz = b.z - a.z, dl = Math.hypot(dx, dz) || 1;
      return { x:a.x + dx*f, z:a.z + dz*f, ux:dx/dl, uz:dz/dl };
    };
    // 種は経路のヘックスIDから（同じ経路では常に同じうねり）
    const rng = mulberry32(path.seed || 20261211);
    const ph = Array.from({ length:12 }, () => rng()*Math.PI*2);
    const wave = (t, amp, k) => amp * (Math.sin(t*0.11 + ph[k])
      + 0.6*Math.sin(t*0.043 + ph[k + 1])
      + 0.35*Math.sin(t*0.23 + ph[k + 2])) / 1.95;
    // 層ごとの中心点列（うねりの位相は従来の層割り当てを踏襲する：
    // 水面は旧・水面層、河原は旧・河原層の位相）
    const layers = [
      { half:WATER_LAYER[0], y:WATER_LAYER[1], amp:WATER_LAYER[2],
        varRate:WATER_LAYER[3], k:9, color:WATER,
        profile:[[-1, 1], [1, 1]] },   // 距離は hw への倍率（単色・不透明）
      { half:7.3, y:BANK_Y, amp:BANK_AMP, varRate:BANK_VAR, k:3, color:BANK,
        bank:true, profile:BANK_PROFILE.map(([d, a]) => [d/7.3, a]) },
    ];
    for (const L of layers){
      segI = 1;
      let run = [];
      const alphaFn = L.bank ? (x, z) => bankFactor(x, z, pi) : null;
      const flush = () => { ribbon(run, L.y, L.color, L.profile, alphaFn);
                            run = []; };
      for (let t = 0; ; ){
        const c = at(t);
        // 海の区間と空港・港の施設範囲では描かない。判定は中心線で行う
        if ((isWater && isWater(c.x, c.z))
            || inFacilityZone(c.x, c.z, facilityZones, 2)) flush();
        else {
          const nx = -c.uz, nz = c.ux;
          const off = wave(t, L.amp, L.k);
          const hw = L.half * (1 + L.varRate*Math.sin(t*0.07 + ph[L.k + 1])
                               + L.varRate*0.5*Math.sin(t*0.031 + ph[L.k + 2]));
          run.push({ x:c.x + nx*off, z:c.z + nz*off, hw, nx, nz });
        }
        if (t >= total) break;
        // 河原は他方の川との交差部の近くでサンプルを細かくし、alpha の
        // フェードが滑らかになるようにする
        const step = (L.bank && otherDist(c.x, c.z, pi) < 28) ? 2 : 6;
        t = Math.min(total, t + step);
      }
      flush();
    }
  }
  // ヘックス中心で終わる経路端を丸める円盤（縁をうねらせ、水面の上に
  // 河原の alpha フェードを重ねる。色構成はリボンと同じ）
  for (const p of riverPlan.terminals || []){
    if (isWater && isWater(p.x, p.z)) continue;
    if (inFacilityZone(p.x, p.z, facilityZones, 2)) continue;
    const rng = mulberry32(((Math.round(p.x)*73856093)
                          ^ (Math.round(p.z)*19349663)) >>> 0);
    const ph1 = rng()*6.28, ph2 = rng()*6.28;
    const disc = (profile, y, color, alphaFn) => {
      // profile: [半径, alpha] の列（中心から外側へ）
      const pos = [], nor = [], cols = [], idx = [];
      const seg = 24;
      profile.forEach(([r, a], ri) => {
        for (let i = 0; i <= seg; i++){
          const ang = i/seg*Math.PI*2;
          const rr = r * (1 + 0.10*Math.sin(ang*3 + ph1)
                            + 0.06*Math.sin(ang*5 + ph2));
          const vx = p.x + Math.cos(ang)*rr, vz = p.z + Math.sin(ang)*rr;
          pos.push(vx, y, vz);
          nor.push(0, 1, 0);
          cols.push(color[0], color[1], color[2],
                    a * (alphaFn ? alphaFn(vx, vz) : 1));
          if (ri > 0 && i > 0){
            const a0 = (ri - 1)*(seg + 1) + i - 1, b0 = ri*(seg + 1) + i - 1;
            idx.push(a0, a0 + 1, b0, a0 + 1, b0 + 1, b0);   // 上面を向ける
          }
        }
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
      g.setIndex(idx);
      items.push({ geo:g, cols });
    };
    disc([[0, 1], [4.3, 1]], 0.029, WATER);
    // 河原の環は他方の川の水面の上に乗る部分をフェードさせる
    disc([[3.9, 0], [5.0, SAND_ALPHA], [7.0, SAND_ALPHA], [8.3, 0]],
         0.031, BANK, (x, z) => bankFactor(x, z, p.pathIndex));
  }
  if (!items.length) return new THREE.Group();
  // 頂点 alpha 付きで統合する（mergeColoredGeometries は alpha 非対応）
  const pos = [], nor = [], col = [], idx = [];
  let base = 0;
  for (const { geo, cols } of items){
    const p = geo.attributes.position, nn = geo.attributes.normal;
    for (let i = 0; i < p.count; i++){
      pos.push(p.getX(i), p.getY(i), p.getZ(i));
      nor.push(nn.getX(i), nn.getY(i), nn.getZ(i));
      col.push(cols[i*4], cols[i*4 + 1], cols[i*4 + 2], cols[i*4 + 3]);
    }
    const ia = geo.index.array;
    for (let i = 0; i < ia.length; i++) idx.push(ia[i] + base);
    base += p.count;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
  geo.setIndex(idx);
  const mesh = new THREE.Mesh(geo,
    new THREE.MeshLambertMaterial({ vertexColors:true, transparent:true,
      depthWrite:false,
      polygonOffset:true, polygonOffsetFactor:-5, polygonOffsetUnits:-5 }));
  mesh.receiveShadow = true;
  mesh.renderOrder = 2;   // 地形オーバーレイ（renderOrder 1）の上
  const group = new THREE.Group();
  group.add(mesh);
  return group;
}
// 空港・港の施設配置。ユニットのヘックスでは走行ライン（|z|<34）と
// 開始アップを塞がないよう、施設は編隊の奥（-z側）へ置く。背景
// ヘックスでは戦場中心から外向きに置き、簡略化する。港の水域は
// 最寄りの海ヘックス方向へ向け、海岸線の扱いと矛盾させない
// （海が近くにない場合は奥側に港湾水域を描く）。
// ローカル座標は x=滑走路／岸壁の長手方向、-z=施設の奥（港は水域側）
export function facilityLayout(patches){
  const zones = [];
  for (const p of patches){
    const kinds = [];
    if (p.info.airport) kinds.push(['airport', p.info.airport]);
    if (p.info.port) kinds.push(['port', p.info.port]);
    for (const [kind, name] of kinds){
      let dx = 0, dz = -1;   // ユニットのヘックスは編隊の奥（-z）
      if (kind === 'port'){
        let best = null, bestD = Infinity;
        for (const q of patches){
          if (q === p || q.kind !== 'water') continue;
          const d = (q.cx - p.cx)**2 + (q.cz - p.cz)**2;
          if (d < bestD){ bestD = d; best = q; }
        }
        if (best){
          const d = Math.hypot(best.cx - p.cx, best.cz - p.cz) || 1;
          dx = (best.cx - p.cx)/d; dz = (best.cz - p.cz)/d;
        } else if (p.role === 'around'){
          const d = Math.hypot(p.cx, p.cz) || 1;
          dx = p.cx/d; dz = p.cz/d;
        }
      } else if (p.role === 'around'){
        const d = Math.hypot(p.cx, p.cz) || 1;
        dx = p.cx/d; dz = p.cz/d;   // 背景は戦場中心から外向き
      }
      // ローカル -z が方向 (dx,dz) を向く回転
      const rot = Math.atan2(-dx, -dz);
      const simplified = p.role === 'around';
      const rects = kind === 'airport'
        ? (simplified
            ? [[-50,-64,50,-44],[-42,-43,42,-34],[-52,-102,52,-64]]
            : [[-68,-70,68,-46],[-57,-45,57,-35],[-60,-104,62,-68]])
        : (simplified
            ? [[-54,-46,54,-26],[-62,-102,62,-46]]
            : [[-68,-56,68,-32],[-76,-126,76,-54]]);
      zones.push({ patch:p, kind, name, simplified,
                   cx:p.cx, cz:p.cz, rot,
                   cos:Math.cos(rot), sin:Math.sin(rot), rects });
    }
  }
  return zones;
}
export function facilityLocal(zone, x, z){
  const dx = x - zone.cx, dz = z - zone.cz;
  return [dx*zone.cos - dz*zone.sin, dx*zone.sin + dz*zone.cos];
}
export function inFacilityZone(x, z, zones, margin){
  if (!zones || !zones.length) return false;
  margin = margin || 0;
  return zones.some(zone => {
    const [lx, lz] = facilityLocal(zone, x, z);
    return zone.rects.some(r => lx >= r[0] - margin && lx <= r[2] + margin
                             && lz >= r[1] - margin && lz <= r[3] + margin);
  });
}
export function footprintInFacilityZone(x, z, hw, hd, zones, margin){
  if (!zones || !zones.length) return false;
  const pts = [[x, z], [x - hw, z - hd], [x + hw, z - hd],
               [x - hw, z + hd], [x + hw, z + hd]];
  return pts.some(([px, pz]) => inFacilityZone(px, pz, zones, margin));
}
// 空港・港の描写（手続き生成・新規アセットなし）。
// 空港：滑走路（標識付き）・誘導路・エプロン・ターミナル／格納庫・管制塔。
// 港：港湾水域・岸壁・ガントリークレーン・コンテナ・倉庫・防波堤・灯台。
// 背景ヘックスでは本数と大きさを落として簡略化する
export function buildFacilities(zones){
  const group = new THREE.Group();
  const stats = [];
  const ASPHALT = [0.13, 0.13, 0.14], CONCRETE = [0.34, 0.35, 0.34],
        CONCRETE2 = [0.27, 0.28, 0.27], WHITE = [0.85, 0.85, 0.82],
        YELLOW = [0.72, 0.48, 0.04], WALL = [0.42, 0.44, 0.45],
        WALL2 = [0.36, 0.38, 0.40], ROOF = [0.16, 0.18, 0.20],
        GLASS = [0.05, 0.12, 0.16], STEEL = [0.22, 0.25, 0.28],
        WATER = [0.023, 0.216, 0.545], RED = [0.42, 0.08, 0.05],
        ORANGE = [0.72, 0.30, 0.04];
  for (const zone of zones){
    const groundParts = [], struct = [];
    const plane = (w, d, x, z, y, color) => {
      const g = new THREE.PlaneGeometry(w, d);
      g.rotateX(-Math.PI/2); g.translate(x, y, z);
      groundParts.push({ geo:g, color });
    };
    const box = (w, h, d, x, yBase, z, color, rotY) => {
      const g = new THREE.BoxGeometry(w, h, d);
      if (rotY) g.rotateY(rotY);
      g.translate(x, yBase + h/2, z);
      struct.push({ geo:g, color });
    };
    const cyl = (rT, rB, h, x, yBase, z, color, seg) => {
      const g = new THREE.CylinderGeometry(rT, rB, h, seg || 10);
      g.translate(x, yBase + h/2, z);
      struct.push({ geo:g, color });
    };
    const rng = mulberry32((zone.patch.info.id * 2654435761
                            ^ (zone.kind === 'airport' ? 0xa17 : 0x907)) >>> 0);
    let detail = {};
    if (zone.kind === 'airport'){
      const S = zone.simplified;
      const rwLen = S ? 96 : 132, rwWid = S ? 16 : 20, rwZ = S ? -54 : -58;
      plane(rwLen + 8, rwWid + 6, 0, rwZ, 0.040, CONCRETE2);       // 路肩
      plane(rwLen, rwWid, 0, rwZ, 0.048, ASPHALT);                 // 滑走路
      for (const side of [-1, 1])                                  // 両端の標識
        for (let i = -2; i <= 2; i++)
          plane(7, 1.4, side*(rwLen/2 - 6), rwZ + i*3.2, 0.058, WHITE);
      for (let x = -rwLen/2 + 14; x <= rwLen/2 - 14; x += 12)      // 中心線
        plane(6, 0.7, x, rwZ, 0.058, WHITE);
      for (const side of [-1, 1])                                  // 側線
        plane(rwLen - 2, 0.5, 0, rwZ + side*(rwWid/2 - 0.8), 0.058, WHITE);
      const twZ = S ? -38.5 : -40;                                 // 誘導路
      plane(rwLen*0.84, 7, 0, twZ, 0.044, CONCRETE2);
      plane(rwLen*0.84, 0.45, 0, twZ, 0.056, YELLOW);
      for (const cx of [-rwLen*0.32, rwLen*0.32]){                 // 連絡誘導路
        plane(7, Math.abs(rwZ - twZ), cx, (rwZ + twZ)/2, 0.044, CONCRETE2);
        plane(0.45, Math.abs(rwZ - twZ), cx, (rwZ + twZ)/2, 0.056, YELLOW);
      }
      const apZ = S ? -76 : -77;                                   // エプロン
      plane(S ? 84 : 104, S ? 20 : 18, 0, apZ, 0.042, CONCRETE);
      // ターミナル／格納庫
      const termX = S ? -16 : -20, termW = S ? 34 : 48;
      box(termW, S ? 8 : 11, 13, termX, 0, S ? -93 : -94, WALL);
      box(termW + 2, 0.8, 15, termX, S ? 8 : 11, S ? -93 : -94, ROOF);
      box(termW - 4, 3.2, 0.4, termX, S ? 3.4 : 4.6, (S ? -93 : -94) + 6.7, GLASS);
      const hangar = (x, w, h, d, z) => {
        box(w, h, d, x, 0, z, WALL2);
        const roof = makeRoofGeometry(w*1.04, h*0.42, d*1.08);
        roof.setIndex([...Array(roof.attributes.position.count).keys()]);
        roof.translate(x, h - 0.05, z);
        struct.push({ geo:roof, color:ROOF });
        box(w*0.72, h*0.66, 0.4, x, 0, z + d/2 + 0.1, STEEL);     // 格納庫扉
      };
      hangar(S ? 24 : 34, S ? 24 : 30, S ? 7 : 9, S ? 14 : 16, S ? -93 : -94);
      if (!S) hangar(-56, 20, 7, 13, -93);
      // 管制塔
      const towerX = S ? 42 : 58, towerH = S ? 16 : 24;
      box(4.5, towerH, 4.5, towerX, 0, apZ - 4, WALL);
      box(8, 3.6, 8, towerX, towerH, apZ - 4, GLASS);
      box(9, 0.7, 9, towerX, towerH + 3.6, apZ - 4, ROOF);
      cyl(0.08, 0.08, 5, towerX, towerH + 4.3, apZ - 4, STEEL, 6);
      // 駐機中の機体（胴体＋主翼＋尾翼の簡略形）
      if (!S){
        const px = 16, pz = apZ + 1;
        const fus = new THREE.CylinderGeometry(1.7, 1.7, 26, 12);
        fus.rotateZ(Math.PI/2); fus.translate(px, 3.4, pz);
        struct.push({ geo:fus, color:[0.72, 0.73, 0.74] });
        box(7, 0.35, 24, px - 1, 3.1, pz, [0.55, 0.57, 0.60]);
        box(3.4, 4.6, 0.35, px - 12, 4.6, pz, [0.30, 0.42, 0.62]);
        cyl(0.5, 0.5, 1.6, px + 7, 0, pz, STEEL, 8);
        cyl(0.5, 0.5, 1.6, px - 6, 0, pz, STEEL, 8);
      }
      // 吹き流し
      cyl(0.09, 0.09, 6, -rwLen/2 + 4, 0, twZ + 6, STEEL, 6);
      const sock = new THREE.ConeGeometry(0.55, 3.2, 8);
      sock.rotateZ(Math.PI/2); sock.translate(-rwLen/2 + 5.8, 5.7, twZ + 6);
      struct.push({ geo:sock, color:ORANGE });
      detail = { runwayLength:rwLen, towerHeight:towerH };
    } else {
      const S = zone.simplified;
      const qLen = S ? 104 : 132;                                  // 岸壁の長さ
      const quayZ = S ? -46 : -54;                                 // 岸壁の水際
      const bwZ = quayZ - (S ? 48 : 62);                           // 防波堤の位置
      plane(qLen, S ? 56 : 72, 0, quayZ - (S ? 28 : 36), 0.020, WATER);
      // 長辺の岸壁（コンクリート舗装＋安全線＋係船柱）
      plane(qLen, S ? 13 : 20, 0, quayZ + (S ? 6.5 : 10), 0.046, CONCRETE);
      plane(qLen, 0.6, 0, quayZ + 1.2, 0.058, YELLOW);             // 安全線
      for (let x = -qLen/2 + 6; x <= qLen/2 - 6; x += 12)          // 係船柱
        cyl(0.45, 0.55, 0.9, x, 0, quayZ + 0.8, STEEL, 8);
      // 港内の短辺2つの岸壁（長辺と同じ感じ：コンクリート舗装＋安全線＋
      // 係船柱。水際には舗装と面一の垂直面だけを入れ、防波堤のような
      // 立ち上がりは付けない）
      const sideLen = quayZ - bwZ;                                 // 短辺の長さ
      for (const side of [-1, 1]){
        const edgeX = side * qLen/2;                               // 水際
        plane(8, sideLen, edgeX + side*4, (quayZ + bwZ)/2, 0.046, CONCRETE);
        plane(0.6, sideLen, edgeX + side*1.2, (quayZ + bwZ)/2, 0.058, YELLOW);
        box(0.8, 2.6, sideLen, edgeX + side*0.4, -2.55,
            (quayZ + bwZ)/2, CONCRETE2);                           // 水際の垂直面
        for (let z = bwZ + 6; z <= quayZ - 6; z += 12)             // 係船柱
          cyl(0.45, 0.55, 0.9, edgeX + side*0.8, 0, z, STEEL, 8);
      }
      // 防波堤（中央に開口）と灯台
      for (const side of [-1, 1])
        box(qLen/2 - 14, 2.2, 5, side*(qLen/4 + 7), -0.4, bwZ, CONCRETE2);
      cyl(1.1, 1.5, 8, 15, 1.2, bwZ, WHITE, 10);
      cyl(1.15, 1.15, 1.8, 15, 5.4, bwZ, RED, 10);
      cyl(0.9, 0.9, 1.6, 15, 9.2, bwZ, GLASS, 10);
      // コンテナ1個を細かく描く（波板の縦リブ・天板リブ・四隅の柱・
      // 上下の枠・妻面の観音扉とロック棒）。色は実物寄りに落とした
      // バリエーションで、影になるリブは少し暗くする
      let containerParts = 0;
      const shade = (c, f) => c.map(v => Math.min(1, v * f));
      const container = (x, yBase, z, color) => {
        const L = 12, H = 2.6, W = 2.44;
        const dark = shade(color, 0.72), light = shade(color, 1.12);
        box(L - 0.24, H - 0.24, W - 0.24, x, yBase + 0.12, z, color); containerParts++;
        // 長手側面の波板リブ（両面）
        for (const sz of [-1, 1]){
          for (let dx = -L/2 + 0.55; dx <= L/2 - 0.5; dx += 0.72){
            box(0.34, H - 0.34, 0.14, x + dx, yBase + 0.17,
                z + sz*(W/2 - 0.02), dark);
            containerParts++;
          }
          // 上下の側枠
          box(L, 0.20, 0.18, x, yBase + H - 0.20, z + sz*(W/2 - 0.03), light);
          box(L, 0.24, 0.18, x, yBase, z + sz*(W/2 - 0.03), dark);
          containerParts += 2;
        }
        // 天板のリブ
        for (let dx = -L/2 + 0.7; dx <= L/2 - 0.6; dx += 1.05){
          box(0.42, 0.10, W - 0.3, x + dx, yBase + H - 0.05, z, light);
          containerParts++;
        }
        // 四隅の柱と隅金具
        for (const sx of [-1, 1]) for (const sz of [-1, 1]){
          box(0.30, H, 0.30, x + sx*(L/2 - 0.15), yBase,
              z + sz*(W/2 - 0.15), dark);
          box(0.42, 0.30, 0.42, x + sx*(L/2 - 0.16), yBase + H - 0.30,
              z + sz*(W/2 - 0.16), STEEL);
          box(0.42, 0.30, 0.42, x + sx*(L/2 - 0.16), yBase,
              z + sz*(W/2 - 0.16), STEEL);
          containerParts += 3;
        }
        // 妻面（+x側）の観音扉：扉2枚・中央の合わせ目・ロック棒4本・把手
        for (const sz of [-1, 1]){
          box(0.14, H - 0.36, W/2 - 0.22, x + L/2 + 0.02, yBase + 0.18,
              z + sz*(W/4 - 0.02), shade(color, 0.92));
          containerParts++;
          for (const dz of [-0.42, 0.42]){
            cyl(0.045, 0.045, H - 0.42, x + L/2 + 0.16, yBase + 0.21,
                z + sz*W/4 + dz, STEEL, 6);
            box(0.10, 0.34, 0.10, x + L/2 + 0.20, yBase + 0.95,
                z + sz*W/4 + dz, STEEL);
            containerParts += 2;
          }
        }
        box(0.16, H - 0.3, 0.12, x + L/2 + 0.05, yBase + 0.15, z, dark);
        containerParts++;
        // 反対側妻面の波板
        for (let dz = -W/2 + 0.35; dz <= W/2 - 0.3; dz += 0.45){
          box(0.14, H - 0.34, 0.24, x - L/2 - 0.02, yBase + 0.17, z + dz, dark);
          containerParts++;
        }
      };
      // ガントリークレーン
      const crane = (x) => {
        const topY = S ? 18 : 24;
        for (const dx of [-7, 7]) for (const dz of [-9, 9])
          box(1.4, topY, 1.4, x + dx, 0, quayZ + 11 + dz, STEEL);
        box(16, 1.8, 2, x, topY, quayZ + 2, STEEL);
        box(16, 1.8, 2, x, topY, quayZ + 20, STEEL);
        box(2, 1.8, 34, x, topY + 1.8, quayZ + 4, STEEL);           // ブーム
        box(4, 3, 4, x + 4, topY - 3.4, quayZ + 8, WALL2);          // 運転室
        box(0.25, topY - 6, 0.25, x, 5, quayZ - 4, STEEL);          // 吊りワイヤ
        container(x, 2.4, quayZ - 4, [0.42, 0.16, 0.10]);            // 吊りコンテナ
      };
      crane(S ? 0 : -34);
      if (!S) crane(34);
      // コンテナ置き場（1つ1つ細かく描写して積み重ねる）
      const contColors = [[0.10,0.24,0.44],[0.48,0.16,0.10],
                          [0.12,0.34,0.20],[0.46,0.46,0.44],[0.55,0.36,0.08],
                          [0.16,0.36,0.42],[0.40,0.22,0.34]];
      let containers = 0;
      const rows = S ? 1 : 2;
      for (let r = 0; r < rows; r++)
        for (let x = -qLen/2 + 14; x <= qLen/2 - 14; x += 13){
          if (Math.abs(x) < 12 && S) continue;   // クレーンの足元を空ける
          const stack = 1 + Math.floor(rng()*3);
          for (let k = 0; k < stack; k++){
            container(x, k*2.6, quayZ + 15 + r*4,
                      contColors[Math.floor(rng()*contColors.length)]);
            containers++;
          }
        }
      // 倉庫
      const warehouse = (x, w) => {
        box(w, 8, 13, x, 0, quayZ + 12, WALL2);
        const roof = makeRoofGeometry(w*1.03, 3, 14);
        roof.setIndex([...Array(roof.attributes.position.count).keys()]);
        roof.translate(x, 7.95, quayZ + 12);
        struct.push({ geo:roof, color:ROOF });
        for (let i = -1; i <= 1; i++)
          box(4.5, 4.5, 0.4, x + i*w/3.4, 0, quayZ + 5.3, STEEL);
      };
      warehouse(S ? -38 : -52, S ? 24 : 28);
      if (!S) warehouse(52, 28);
      detail = { quayLength:qLen, cranes:S ? 1 : 2, containers,
                   containerParts, shortSideQuays:2 };
    }
    const local = new THREE.Group();
    local.position.set(zone.cx, 0, zone.cz);
    local.rotation.y = zone.rot;
    if (groundParts.length){
      const mesh = new THREE.Mesh(mergeColoredGeometries(groundParts),
        new THREE.MeshLambertMaterial({ vertexColors:true,
          polygonOffset:true, polygonOffsetFactor:-8, polygonOffsetUnits:-8 }));
      mesh.receiveShadow = true;
      mesh.renderOrder = 2;
      local.add(mesh);
    }
    if (struct.length){
      const mesh = new THREE.Mesh(mergeColoredGeometries(struct),
        new THREE.MeshLambertMaterial({ vertexColors:true }));
      mesh.castShadow = true; mesh.receiveShadow = true;
      local.add(mesh);
    }
    group.add(local);
    stats.push({ role:zone.patch.role, hex:zone.patch.info.id,
                 kind:zone.kind, name:zone.name,
                 simplified:zone.simplified, ...detail });
  }
  return { group, stats };
}

// 地形グループ構築（地平線マスク＋オーバーレイ＋道路＋川＋追加の木＋
// 背景の簡略建物）。種はヘックスID由来なので同じヘックスでは同じ景色になる
export function buildTerrainGroup(terrain, patches, roadPlan, horizon, riverPlan,
                           facilityZones){
  const rng = mulberry32(terrain.seed || 20261211);
  const group = new THREE.Group();
  // 地平線マスク：隣接ヘックスが海ならその方向は地平線まで海、陸なら
  // 地平線まで陸。海岸線は奥のヘックス形状に合わせて曲がり砂浜が付く
  group.add(horizon.mesh);
  group.add(buildTerrainOverlay(terrain, patches, rng, horizon.seaSandCanvas));
  const treeCells = [];
  group.add(buildTerrainRivers(riverPlan, horizon.isWater, facilityZones));
  const roads = buildTerrainRoads(roadPlan, rng, horizon.isWater, treeCells,
                                  facilityZones);
  group.add(roads.group);
  const facilities = buildFacilities(facilityZones || []);
  group.add(facilities.group);
  const lists = {};   // file -> [{x,z,rot,s,tint}]
  let extraTrees = 0, checksum = 0;
  const addTree = (file, x, z, s) => {
    if (!BS.vegSpecies[file]) return;
    (lists[file] = lists[file] || []).push(
      { x, z, rot:rng()*Math.PI*2, s, tint:0.92 + rng()*0.14 });
    extraTrees++;
    checksum = (checksum + Math.round(x*10)*31 + Math.round(z*10)*17) >>> 0;
  };
  const scatter = (patch, count, files, sMin, sMax, laneThin) => {
    let placed = 0, guard = 0;
    while (placed < count && guard++ < count*40){
      const a = rng()*Math.PI*2, rr = Math.sqrt(rng());
      const x = patch.cx + Math.cos(a)*rr*58;
      const z = patch.cz + Math.sin(a)*rr*50;
      if (laneThin && onLaneRect(x, z)) continue;
      if (horizon.isWater(x, z)) continue;
      if (roadPlan.segments.some(s => distToSegment(x, z, s) < 6)) continue;
      if (riverPlan.segments.some(s => distToSegment(x, z, s) < 9)) continue;
      if (inFacilityZone(x, z, facilityZones, 2)) continue;
      if (VEG_KEEP_OUT.some(p => (p[0]-x)**2 + (p[1]-z)**2 < p[2])) continue;
      addTree(files[Math.floor(rng()*files.length)], x, z,
              sMin + rng()*(sMax - sMin));
      placed++;
    }
    return placed;
  };
  let marshExtraTrees = 0;
  for (const p of patches){
    const unit = p.role !== 'around';
    if (p.kind === 'mountain'){
      // 山：広葉樹のみで大きく密に（ユニット側は近景モデル、背景はビルボード）
      if (unit) scatter(p, 80, BROADLEAF_FILES, 1.2, 1.65, true);
      else scatter(p, 42, [assetUrl('battle/vegetation/tree_far_a.png')], 1.3, 1.9, false);
    } else if (p.kind === 'forest'){
      if (unit) scatter(p, 24, [...BROADLEAF_FILES,
        assetUrl('battle/vegetation/tree_pine_a.glb'), assetUrl('battle/vegetation/tree_pine_b.glb')],
        0.85, 1.3, true);
      else scatter(p, 32, [assetUrl('battle/vegetation/tree_far_a.png'),
        assetUrl('battle/vegetation/tree_far_b.png')], 1.0, 1.6, false);
    } else if (p.kind === 'marsh'){
      // 沼の木は従来の約1/3（ユニット側16→5本、背景9→3本）
      marshExtraTrees += unit
        ? scatter(p, 5, BROADLEAF_FILES, 0.75, 1.05, true)
        : scatter(p, 3, [assetUrl('battle/vegetation/tree_far_a.png')], 0.9, 1.3, false);
    }
  }
  for (const [file, list] of Object.entries(lists)){
    const asset = BS.vegSpecies[file];
    addTreeInstances(group, asset.geometry, asset.material, list, treeCells);
  }
  // 背景市町村の簡略建物（影なし・少なめ。ユニット側は現行の市街描写）
  const types = buildingParts();
  const buildingIdx = types.map((t, i) => t.kind === 'building' ? i : -1)
                           .filter(i => i >= 0);
  const houseIdx = types.map((t, i) => t.kind === 'house' ? i : -1)
                        .filter(i => i >= 0);
  const placements = types.map(() => []);
  let bgBuildings = 0, bgOnRoad = 0;
  const townBands = townGridRoadBands(patches);
  for (const p of patches){
    if (p.role === 'around' && p.stage !== 'none'){
      const count = p.stage === 'city' ? 24 : p.stage === 'town' ? 16 : 6;
      const bRatio = p.stage === 'city' ? 0.5 : p.stage === 'town' ? 0.2 : 0;
      for (let i = 0, guard = 0; i < count && guard++ < count*60; i++){
        const a = rng()*Math.PI*2, rr = Math.sqrt(rng());
        const x = p.cx + Math.cos(a)*rr*56;
        const z = p.cz + Math.sin(a)*rr*48;
        const pool = rng() < bRatio ? buildingIdx : houseIdx;
        const ti = pool[Math.floor(rng()*pool.length)];
        const s = 0.85 + rng()*0.3;
        const rot = rng() < 0.5 ? 0 : Math.PI/2;
        const hw = (rot === 0 ? types[ti].size[0] : types[ti].size[2]) * s/2;
        const hd = (rot === 0 ? types[ti].size[2] : types[ti].size[0]) * s/2;
        // 海側や道路（市街の格子道路・延伸道路）・川の上に建物を
        // はみ出させない。中心距離ではなく占有矩形で判定する
        if (horizon.isWater(x, z)) { i--; continue; }
        if (footprintOnTownGridRoad(x, z, hw, hd, townBands, 0.8)
            || footprintInFacilityZone(x, z, hw, hd, facilityZones, 0.8)
            || roadPlan.segments.some(s =>
                 footprintOnSegment(x, z, hw, hd, s, 3.5, 0.8))
            || riverPlan.segments.some(s =>
                 footprintOnSegment(x, z, hw, hd, s, 8.6, 0.8))){
          bgOnRoad++; i--; continue;
        }
        placements[ti].push({ x, z, rot,
          sx:s, sy:(0.8 + rng()*0.4), sz:s, tint:0.9 + rng()*0.18 });
        bgBuildings++;
        checksum = (checksum + Math.round(x*10)*13 + Math.round(z*10)*7) >>> 0;
      }
    }
  }
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(),
        e = new THREE.Euler(), v = new THREE.Vector3(),
        sc = new THREE.Vector3(), col = new THREE.Color();
  types.forEach((t, ti) => {
    const list = placements[ti];
    if (!list.length) return;
    for (const part of t.parts){
      const inst = new THREE.InstancedMesh(part.geometry, part.material, list.length);
      list.forEach((pl, k) => {
        e.set(0, pl.rot, 0); q.setFromEuler(e);
        m4.compose(v.set(pl.x, 0, pl.z), q, sc.set(pl.sx, pl.sy, pl.sz));
        inst.setMatrixAt(k, m4);
        inst.setColorAt(k, col.setScalar(pl.tint));
      });
      inst.instanceMatrix.needsUpdate = true;
      if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
      inst.castShadow = false; inst.receiveShadow = true;
      inst.computeBoundingSphere();
      group.add(inst);
    }
  });
  return { group, treeCells, extraTrees, bgBuildings, bgOnRoad, checksum,
           marshExtraTrees, roadStreetTrees:roads.streetTrees,
           facilities:facilities.stats };
}
export function applyTerrainStage(terrain, params){
  const airKey = (params.atk.type === 'air' ? 'A' : '')
               + (params.def.type === 'air' ? 'B' : '');
  const facilitySig = [terrain.atk, terrain.def, ...(terrain.around || [])]
    .map(i => (i.airport ? 'A' : '') + (i.port ? 'P' : '')).join(',');
  const key = 'terrain:' + terrain.atk.id + '>' + terrain.def.id + ':' + airKey
            + ':' + facilitySig;
  if (key === BS.terrainKey && BS.terrainGroup){
    BS.terrainGroup.visible = true;
    if (BS.townGroup) BS.townGroup.visible = true;
    // 港内停泊の配置に使うため、施設ゾーンだけは毎回求め直す
    BS.currentFacilityZones = facilityLayout(terrainPatches(terrain));
    return;
  }
  BS.terrainKey = key;
  BS.townKey = null;   // 従来の市街構築キャッシュは無効化する
  if (BS.terrainGroup){ BS.scene.remove(BS.terrainGroup); BS.terrainGroup = null; }
  if (BS.townGroup){ BS.scene.remove(BS.townGroup); BS.townGroup = null; }
  const patches = terrainPatches(terrain);
  const facilityZones = facilityLayout(patches);
  BS.currentFacilityZones = facilityZones;
  const horizon = buildHorizonMask(patches, terrain.seed);
  const roadPlan = planTerrainRoads(patches);
  const riverPlan = planTerrainRivers(patches);
  const veg = applyTerrainVegetation(patches, roadPlan.segments,
                                     horizon.isWater, riverPlan.segments,
                                     facilityZones);
  // ユニット側の市町村は現行品質の市街描写を、その側だけに切り取って置く
  const townSides = [];
  const allTreeCells = [];
  let agg = { buildings:0, houses:0, roads:0, streetTrees:0, smallTrees:0,
              buildingArea:0, houseArea:0, centralHouses:0, laneBuildings:0 };
  const sides = [ { patch:patches[0], variant:params.atk.type === 'air' ? 'A' : 'ground',
                    xMin:-360, xMax:0 },
                  { patch:patches[1], variant:params.def.type === 'air' ? 'B' : 'ground',
                    xMin:0, xMax:360 } ];
  const townRoot = new THREE.Group();
  for (const side of sides){
    if (side.patch.stage === 'none') continue;
    const built = buildTown(side.patch.stage, side.variant,
      { seed:side.patch.info.id*7919, xMin:side.xMin, xMax:side.xMax,
        landCheck:(x, z) => !horizon.isWater(x, z),
        avoidRoadSegments:roadPlan.segments,
        avoidRiverSegments:riverPlan.segments,
        avoidFacilityZones:facilityZones });
    townRoot.add(built.group);
    townSides.push(side.patch.stage);
    allTreeCells.push(...built.treeCells);
    for (const k of Object.keys(agg)) agg[k] += built[k] || 0;
  }
  BS.townGroup = townRoot;
  BS.scene.add(BS.townGroup);
  const built = buildTerrainGroup(terrain, patches, roadPlan, horizon,
                                  riverPlan, facilityZones);
  BS.terrainGroup = built.group;
  BS.scene.add(BS.terrainGroup);
  BS.townTreeCells = [...allTreeCells, ...built.treeCells];
  BS.townStats = { stage:townSides.join('+') || 'none', variant:airKey || 'ground',
                ...agg, streetTreeSpecies:null, smallTreePerHouse:null,
                treesVisible:veg.treesVisible, treesHidden:veg.treesHidden,
                grassCityHidden:veg.grassHidden };
  BS.terrainStats = { active:true, seed:terrain.seed,
                   atk:terrain.atk, def:terrain.def, around:terrain.around,
                   extraTrees:built.extraTrees, bgBuildings:built.bgBuildings,
                   bgOnRoad:built.bgOnRoad,
                   checksum:built.checksum,
                   treesVisible:veg.treesVisible, treesHidden:veg.treesHidden,
                   grassHidden:veg.grassHidden,
                   marshTrees:veg.marshTrees,
                   marshExtraTrees:built.marshExtraTrees,
                   roadPlan:roadPlan.info,
                   roadSegments:roadPlan.segments.length,
                   roadStreetTrees:built.roadStreetTrees,
                   riverPlan:riverPlan.info,
                   riverPaths:riverPlan.pathInfo,
                   riverSegments:riverPlan.segments.length,
                   facilities:built.facilities };
}

/* 草束をユニットの車体内部・足回りから生やさないための動的非表示。
   進路範囲内の草束（候補）だけを毎フレーム判定し、生存ユニット
   （落下中の機体を含む）の足元にあるものを縮小して消す。
   撃破されて停止した残骸は判定から外れるため、残骸の足元の草は
   再表示され、残骸から草が生える描写になる */
export const _zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
export function unitFootprint(u){
  if(u.model === 'heli') return { halfLen:6.9, halfWid:1.9, centerOff:-2.2 };
  if(u.model === 'spg') return { halfLen:3.9, halfWid:1.75, centerOff:-0.2 };  // 車体7.35m
  if(u.model === 'jet') return { halfLen:7.8, halfWid:5.4, centerOff:0 };
  if(u.model === 'sam') return { halfLen:5.8, halfWid:2.2, centerOff:-0.5 };
  if(u.model === 'armored') return { halfLen:4.2, halfWid:1.7, centerOff:-0.1 };
  return { halfLen:4.3, halfWid:1.9, centerOff:0 };
}
export function resetGrassSuppression(){
  const dirty = new Set();
  for (const g of BS.grassInstances){
    // 市街範囲の草（cityHidden）はリセットでも表示に戻さない
    if (g.hidden !== g.cityHidden){
      g.mesh.setMatrixAt(g.index, g.cityHidden ? _zeroMatrix : g.matrix);
      dirty.add(g.mesh);
    }
    g.hidden = g.cityHidden; g.candidate = false;
  }
  for (const m of dirty) m.instanceMatrix.needsUpdate = true;
  BS.grassCandidates = [];
}
export function setupGrassSuppression(){
  resetGrassSuppression();
  if (!BS.vegGroup || !BS.vegGroup.visible) return;
  // 各陣営の移動時間（攻撃側は接近〜飛翔、防御側は着弾区間）から進路範囲を求める
  const travel = { A:0, B:0 };
  for (const p of BS.phases){
    travel[p.atkSide] += p.tCut - p.t0;
    travel[p.defSide] += p.tEnd - p.tCut;
  }
  const killSetAll = new Set();
  for (const p of BS.phases) for (const u of p.killSet) killSetAll.add(u);
  for (const side of ['A','B']){
    for (const u of BS.units[side]){
      if (u.type === 'ship' || u.type === 'infantry') continue;
      // 航空ユニットは撃破されて落下・着地する場合だけ足元が問題になる
      if (u.type === 'air' && !killSetAll.has(u)) continue;
      const fp = unitFootprint(u), dir = sideDir(side);
      const startX = u.group.position.x + dir*fp.centerOff;
      let dist = travel[side] * TYPE_SPEED[u.type];
      if (u.type === 'air') dist += 22;  // 落下中の前進分
      const x0 = Math.min(startX, startX + dir*dist) - fp.halfLen - 1;
      const x1 = Math.max(startX, startX + dir*dist) + fp.halfLen + 1;
      const z0 = u.group.position.z - fp.halfWid - 1;
      const z1 = u.group.position.z + fp.halfWid + 1;
      for (const g of BS.grassInstances){
        if (!g.candidate && g.x >= x0 && g.x <= x1 && g.z >= z0 && g.z <= z1){
          g.candidate = true;
          BS.grassCandidates.push(g);
        }
      }
    }
  }
  updateGrassSuppression();
}
export function updateGrassSuppression(){
  if (!BS.grassCandidates.length) return;
  const dirty = new Set();
  const all = [...BS.units.A, ...BS.units.B];
  for (const g of BS.grassCandidates){
    let hidden = g.cityHidden;
    for (const u of all){
      if (u.wrecked && !u.falling) continue;   // 残骸からは草を生やす
      if (u.group.position.y > 3) continue;    // 上空の機体は対象外
      const fp = unitFootprint(u), dir = sideDir(u.side);
      const cx = u.group.position.x + dir*fp.centerOff;
      if (Math.abs(g.x - cx) < fp.halfLen &&
          Math.abs(g.z - u.group.position.z) < fp.halfWid){ hidden = true; break; }
    }
    if (hidden !== g.hidden){
      g.hidden = hidden;
      g.mesh.setMatrixAt(g.index, hidden ? _zeroMatrix : g.matrix);
      dirty.add(g.mesh);
    }
  }
  for (const m of dirty) m.instanceMatrix.needsUpdate = true;
}
export class ParticlePool {
  constructor(max, blending){
    this.max=max; this.count=0;
    this.pos=new Float32Array(max*3); this.vel=new Float32Array(max*3);
    this.col=new Float32Array(max*3); this.sizeA=new Float32Array(max);
    this.alphaA=new Float32Array(max); this.life=new Float32Array(max);
    this.maxLife=new Float32Array(max); this.size0=new Float32Array(max);
    this.size1=new Float32Array(max); this.alpha0=new Float32Array(max);
    this.grav=new Float32Array(max); this.drag=new Float32Array(max);
    const geo=new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos,3));
    geo.setAttribute('aColor', new THREE.BufferAttribute(this.col,3));
    geo.setAttribute('aSize', new THREE.BufferAttribute(this.sizeA,1));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(this.alphaA,1));
    geo.setDrawRange(0,0);
    this.mat=new THREE.ShaderMaterial({
      uniforms:{ uMap:{value:BS.softTex}, uFactor:{value:600} },
      vertexShader:`attribute vec3 aColor; attribute float aSize; attribute float aAlpha;
        varying vec3 vC; varying float vA; uniform float uFactor;
        void main(){ vC=aColor; vA=aAlpha;
          vec4 mv=modelViewMatrix*vec4(position,1.0);
          gl_PointSize=aSize*uFactor/max(1.0,-mv.z);
          gl_Position=projectionMatrix*mv; }`,
      fragmentShader:`uniform sampler2D uMap; varying vec3 vC; varying float vA;
        void main(){ float a=texture2D(uMap,gl_PointCoord).a*vA;
          if(a<0.004) discard; gl_FragColor=vec4(vC,a); }`,
      transparent:true, depthWrite:false, blending });
    this.geo=geo;
    this.points=new THREE.Points(geo,this.mat);
    this.points.frustumCulled=false; this.points.renderOrder=20;
    BS.scene.add(this.points);
  }
  spawn(px,py,pz,vx,vy,vz,life,s0,s1,r,g,b,a0,grav=0,drag=0){
    if(this.count>=this.max) return;
    const i=this.count++;
    this.pos.set([px,py,pz],i*3); this.vel.set([vx,vy,vz],i*3); this.col.set([r,g,b],i*3);
    this.life[i]=life; this.maxLife[i]=life; this.size0[i]=s0; this.size1[i]=s1;
    this.alpha0[i]=a0; this.grav[i]=grav; this.drag[i]=drag;
  }
  update(dt){
    let n=this.count;
    for(let i=0;i<n;i++){
      this.life[i]-=dt;
      if(this.life[i]<=0){
        n--; this.count=n;
        for(let k=0;k<3;k++){ this.pos[i*3+k]=this.pos[n*3+k];
          this.vel[i*3+k]=this.vel[n*3+k]; this.col[i*3+k]=this.col[n*3+k]; }
        this.life[i]=this.life[n]; this.maxLife[i]=this.maxLife[n];
        this.size0[i]=this.size0[n]; this.size1[i]=this.size1[n];
        this.alpha0[i]=this.alpha0[n]; this.grav[i]=this.grav[n]; this.drag[i]=this.drag[n];
        i--; continue;
      }
      const d=Math.max(0,1-this.drag[i]*dt);
      this.vel[i*3]*=d; this.vel[i*3+2]*=d;
      this.vel[i*3+1]=this.vel[i*3+1]*d+this.grav[i]*dt;
      this.pos[i*3]+=this.vel[i*3]*dt;
      this.pos[i*3+1]+=this.vel[i*3+1]*dt;
      this.pos[i*3+2]+=this.vel[i*3+2]*dt;
      if(this.pos[i*3+1]<0.2) this.pos[i*3+1]=0.2;
      const p=1-this.life[i]/this.maxLife[i];
      this.sizeA[i]=this.size0[i]+(this.size1[i]-this.size0[i])*p;
      this.alphaA[i]=this.alpha0[i]*(1-p)*(p<0.08?p/0.08:1.0);
    }
    this.geo.setDrawRange(0,this.count);
    for(const k of ['position','aColor','aSize','aAlpha']) this.geo.attributes[k].needsUpdate=true;
  }
  reset(){ this.count=0; this.geo.setDrawRange(0,0); }
}
BS.smokePool=new ParticlePool(6000,THREE.NormalBlending);
BS.firePool=new ParticlePool(2000,THREE.AdditiveBlending);
