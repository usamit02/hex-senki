// @ts-nocheck
// テストページ(battle_param_test.html)からの移植。公開APIの型は types.ts / index.ts 側。
import { THREE } from './shared';
/* ---- メッシュ統合（キャタピラと植生の木のみ）とマテリアル変換 ----
   ユニット本体は統合せずGLBのパーツ構造と元マテリアルのまま描画する。
   統合するのは戦車のキャタピラ（履帯リンク。aTrackS＝経路上の位置を持ち
   シェーダーで明暗スクロール）と、植生の木・低木（幹＋葉）だけ。
   マテリアルの色は頂点色へ焼き込む */
export function toLambert(mat){
  if(!mat || mat.isMeshLambertMaterial) return mat;
  const m = new THREE.MeshLambertMaterial({
    color: mat.color ? mat.color.clone() : new THREE.Color(0xffffff),
    map: mat.map || null,
    emissive: mat.emissive ? mat.emissive.clone() : new THREE.Color(0x000000),
    emissiveMap: mat.emissiveMap || null,
    transparent: !!mat.transparent, opacity: mat.opacity !== undefined ? mat.opacity : 1,
    alphaTest: mat.alphaTest || 0, side: mat.side, depthWrite: mat.depthWrite });
  m.name = mat.name || '';
  return m;
}
// items: { mesh, matrix（統合先ローカルへの変換）, trackS? }
export function mergeMeshes(items){
  const pos = [], nor = [], uv = [], col = [], faction = [], trackS = [], wheel = [], leaf = [];
  const metalRough = [], emissive = [];
  const idx = [];
  const v = new THREE.Vector3(), nm = new THREE.Matrix3(), c = new THREE.Color();
  let base = 0;
  for(const item of items){
    const mesh = item.mesh, geo = mesh.geometry;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const groups = geo.groups && geo.groups.length
      ? geo.groups : [{ start:0, count: geo.index ? geo.index.count
                                             : geo.attributes.position.count,
                        materialIndex:0 }];
    nm.getNormalMatrix(item.matrix);
    for(const gr of groups){
      const mat = mats[gr.materialIndex] || mats[0];
      const isFaction = mat && mat.name === 'faction';
      if(isFaction) c.setRGB(1, 1, 1);
      else if(mat && mat.color) c.copy(mat.color);
      else c.setRGB(1, 1, 1);
      // 質感復旧: 元マテリアルの金属度・粗さ・発光を頂点属性に保持し、
      // MeshStandardMaterial のシェーダーで差し替えて使う
      const metal = mat && mat.metalness !== undefined ? mat.metalness : 0;
      const rough = mat && mat.roughness !== undefined ? mat.roughness : 1;
      const em = mat && mat.emissive ? mat.emissive : null;
      const emI = mat && mat.emissiveIntensity !== undefined ? mat.emissiveIntensity : 1;
      const srcIdx = geo.index ? geo.index.array : null;
      const remap = new Map();
      for(let k = gr.start; k < gr.start + gr.count; k++){
        const vi = srcIdx ? srcIdx[k] : k;
        let ni = remap.get(vi);
        if(ni === undefined){
          ni = base++;
          remap.set(vi, ni);
          v.fromBufferAttribute(geo.attributes.position, vi).applyMatrix4(item.matrix);
          pos.push(v.x, v.y, v.z);
          v.fromBufferAttribute(geo.attributes.normal, vi).applyMatrix3(nm).normalize();
          nor.push(v.x, v.y, v.z);
          if(geo.attributes.uv) uv.push(geo.attributes.uv.getX(vi),
                                         geo.attributes.uv.getY(vi));
          else uv.push(0, 0);
          col.push(c.r, c.g, c.b);
          faction.push(isFaction ? 1 : 0);
          trackS.push(item.trackS !== undefined ? item.trackS : -1);
          const w = item.wheel || [0, 0, 0];
          wheel.push(w[0], w[1], w[2]);
          leaf.push(mat && mat.name === 'leaves' ? 1 : 0);
          metalRough.push(metal, rough);
          if(em) emissive.push(em.r * emI, em.g * emI, em.b * emI);
          else emissive.push(0, 0, 0);
        }
        idx.push(ni);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('aFaction', new THREE.Float32BufferAttribute(faction, 1));
  g.setAttribute('aTrackS', new THREE.Float32BufferAttribute(trackS, 1));
  g.setAttribute('aWheel', new THREE.Float32BufferAttribute(wheel, 3));
  g.setAttribute('aLeaf', new THREE.Float32BufferAttribute(leaf, 1));
  g.setAttribute('aMetalRough', new THREE.Float32BufferAttribute(metalRough, 2));
  g.setAttribute('aEmissive', new THREE.Float32BufferAttribute(emissive, 3));
  g.setIndex(idx);
  return g;
}
// root 配下のメッシュを統合アイテムとして集める。skip(node) が true の
// サブツリーは除外する。変換は root ローカル基準
export function collectMergeItems(root, skip, decorate){
  root.updateMatrixWorld(true);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const items = [];
  (function walk(node){
    if(node !== root && skip && skip(node)) return;
    if(node.isMesh){
      const item = { mesh:node,
        matrix:new THREE.Matrix4().multiplyMatrices(inv, node.matrixWorld) };
      if(decorate) decorate(node, item);
      items.push(item);
    }
    for(const ch of node.children) walk(ch);
  })(root);
  return items;
}
export function mergedMesh(items, name){
  const mesh = new THREE.Mesh(mergeMeshes(items), null);
  mesh.name = name;
  mesh.castShadow = true; mesh.receiveShadow = false;
  mesh.userData.mergedUnit = true;
  return mesh;
}
// キャタピラ統合メッシュ用マテリアル（1両に1つ。残骸の黒変色は color を落とすだけ）。
// uPhase は走行距離で、履帯の明暗スクロールに使う
export function makeUnitMaterial(pitch, opts){
  opts = opts || {};
  // 金属度・粗さ・発光は頂点属性（aMetalRough / aEmissive）で再現する
  const mat = new THREE.MeshStandardMaterial({ vertexColors:true,
    metalness:1, roughness:1,
    transparent:!!opts.transparent,
    opacity:opts.transparent ? 0.62 : 1,
    depthWrite:!opts.transparent,
    side:opts.doubleSide ? THREE.DoubleSide : THREE.FrontSide });
  mat.name = 'trackMerged';
  const uniforms = { uPhase:{ value:0 }, uTrackPitch:{ value:pitch || 0.1976 }, uEmissiveScale:{ value:1 },
                     uFactionColor:{ value:new THREE.Color(0.55, 0.56, 0.55) } };
  mat.userData.uniforms = uniforms;
  mat.onBeforeCompile = sh => {
    sh.uniforms.uPhase = uniforms.uPhase;
    sh.uniforms.uTrackPitch = uniforms.uTrackPitch;
    sh.uniforms.uFactionColor = uniforms.uFactionColor;
    sh.uniforms.uEmissiveScale = uniforms.uEmissiveScale;
    sh.vertexShader = 'attribute float aFaction;\nattribute float aTrackS;\n' +
      'attribute vec3 aWheel;\nattribute vec2 aMetalRough;\nattribute vec3 aEmissive;\n' +
      'varying float vFaction;\nvarying float vTrackS;\n' +
      'varying vec2 vMetalRough;\nvarying vec3 vEmissive;\n' +
      'uniform float uPhase;\n' + sh.vertexShader
      .replace('#include <beginnormal_vertex>',
        `#include <beginnormal_vertex>
         if(aWheel.z > 0.0){
           float wa = -uPhase * aWheel.z;
           float wc = cos(wa), ws = sin(wa);
           objectNormal.xy = mat2(wc, ws, -ws, wc) * objectNormal.xy;
         }`)
      .replace('#include <begin_vertex>',
        `#include <begin_vertex>
         vFaction = aFaction; vTrackS = aTrackS;
         vMetalRough = aMetalRough; vEmissive = aEmissive;
         if(aWheel.z > 0.0){
           float wa = -uPhase * aWheel.z;
           float wc = cos(wa), ws = sin(wa);
           vec2 rel = transformed.xy - aWheel.xy;
           transformed.xy = aWheel.xy + mat2(wc, ws, -ws, wc) * rel;
         }`);
    sh.fragmentShader = 'varying float vFaction;\nvarying float vTrackS;\n' +
      'varying vec2 vMetalRough;\nvarying vec3 vEmissive;\n' +
      'uniform float uPhase;\nuniform float uTrackPitch;\nuniform vec3 uFactionColor;\nuniform float uEmissiveScale;\n' +
      sh.fragmentShader
      .replace('#include <roughnessmap_fragment>',
        'float roughnessFactor = vMetalRough.y;')
      .replace('#include <metalnessmap_fragment>',
        'float metalnessFactor = vMetalRough.x;')
      .replace('#include <emissivemap_fragment>',
        '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += vEmissive * uEmissiveScale;')
      .replace('#include <color_fragment>',
        `#include <color_fragment>
         if(vFaction > 0.5) diffuseColor.rgb = uFactionColor * diffuseColor.rgb;
         if(vTrackS > -0.5){
           float band = fract((vTrackS - uPhase) / uTrackPitch);
           diffuseColor.rgb *= 0.80 + 0.28 * smoothstep(0.0, 0.45, band)
                                      * (1.0 - smoothstep(0.55, 1.0, band));
         }`);
  };
  mat.customProgramCacheKey = () => 'trackMergedStd';  // 透明・両面はプログラム共通でよい
  return mat;
}

