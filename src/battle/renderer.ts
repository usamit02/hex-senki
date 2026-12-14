// @ts-nocheck
// テストページ(battle_param_test.html)からの移植。公開APIの型は types.ts / index.ts 側。
import { BS, THREE, mulberry32 } from './shared';
import { updateParticleFactor } from './particles';
BS.renderer = new THREE.WebGLRenderer({ antialias:true });
// 画質「標準」（初期値）: ピクセル比上限2.0。applyQuality() で切り替える
BS.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2.0));
BS.renderer.setSize(window.innerWidth, window.innerHeight);
BS.renderer.shadowMap.enabled = true;
BS.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
BS.renderer.shadowMap.autoUpdate = true;  // 軽量時は1フレームおきに更新する
BS.renderer.toneMapping = THREE.ACESFilmicToneMapping;
BS.renderer.toneMappingExposure = 1.05;
// canvas は initBattleRenderer() でオーバーレイへ差し込む

BS.scene = new THREE.Scene();
BS.scene.background = new THREE.Color(0x87ceeb);
BS.scene.fog = new THREE.Fog(0x87ceeb, 300, 1700);
// near は砲口アップ（最短約2.8m）に影響しない範囲で大きめに取り、
// 遠方の地面・海面の深度精度を稼ぐ（地平線付近のちらつき対策）
BS.camera = new THREE.PerspectiveCamera(50, window.innerWidth/window.innerHeight, 0.5, 2600);
BS.camera.position.set(-50, 8, 20);

BS.lastCameraLook = new THREE.Vector3();  // 検証用に注視点を保持する
export function lookAtCamera(target){
  BS.lastCameraLook.copy(target);
  BS.camera.lookAt(target);
}

BS.scene.add(new THREE.HemisphereLight(0xd6ecff, 0x6f9a48, 0.95));
BS.sun = new THREE.DirectionalLight(0xffffff, 2.2);
BS.sun.position.set(60, 90, 40);
BS.sun.castShadow = true;
BS.sun.shadow.mapSize.set(4096, 4096);
BS.sun.shadow.camera.left=-110; BS.sun.shadow.camera.right=110;
BS.sun.shadow.camera.top=80; BS.sun.shadow.camera.bottom=-80;
BS.sun.shadow.camera.near=10; BS.sun.shadow.camera.far=320;
BS.sun.shadow.bias=-0.0005;
BS.scene.add(BS.sun);

// 画質選択: 標準（初期値）／軽量（内蔵GPU向け）。
// 軽量はピクセル比上限1.0・影1024px PCF・影は1フレームおき更新・
// 草束の表示距離260m・市街の木の表示距離280m・異方性も低めのまま。
// 標準はピクセル比上限2.0・影4096px PCFSoft・影は毎フレーム更新・
// 草束340m・市街の木380mまで描き、異方性と至近フェードも高品質側にする
// テクスチャの異方性フィルタは画質で切り替える（標準で高く、軽量で低く）
BS.qualityTextures = [];
export function registerQualityTexture(tex, standardAniso, lightAniso){
  BS.qualityTextures.push({ tex, standardAniso, lightAniso });
  tex.anisotropy = Math.min(BS.currentQuality === 'light' ? lightAniso : standardAniso,
                            BS.renderer.capabilities.getMaxAnisotropy());
  return tex;
}
// 草束・葉カードの至近フェード範囲。標準では狭くして至近でも消えにくくし、
// 軽量では従来の広い範囲で重なり描画を減らす
BS.nearFadeUniforms = {
  grass:{ value:new THREE.Vector2(1.2, 4.5) },
  leaf:{ value:new THREE.Vector2(1.5, 5.0) },
};
export function grassViewDist(){ return BS.currentQuality === 'light' ? 260 : 340; }
export function townTreeViewDist(){ return BS.currentQuality === 'light' ? 280 : 380; }
export function applyQuality(quality){
  quality = quality === 'light' ? 'light' : 'standard';
  if(quality === BS.currentQuality && BS.applyQualityDone) return;
  BS.currentQuality = quality; BS.applyQualityDone = true;
  const light = quality === 'light';
  BS.renderer.setPixelRatio(Math.min(window.devicePixelRatio, light ? 1.0 : 2.0));
  BS.renderer.setSize(window.innerWidth, window.innerHeight);
  BS.renderer.shadowMap.type = light ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;
  BS.renderer.shadowMap.autoUpdate = !light;
  BS.renderer.shadowMap.needsUpdate = true;
  const size = light ? 1024 : 4096;
  if(BS.sun.shadow.mapSize.x !== size){
    BS.sun.shadow.mapSize.set(size, size);
    if(BS.sun.shadow.map){ BS.sun.shadow.map.dispose(); BS.sun.shadow.map = null; }
  }
  for (const q of BS.qualityTextures){
    q.tex.anisotropy = Math.min(light ? q.lightAniso : q.standardAniso,
                                BS.renderer.capabilities.getMaxAnisotropy());
    q.tex.needsUpdate = true;
  }
  BS.nearFadeUniforms.grass.value.set(light ? 2.0 : 1.2, light ? 7.0 : 4.5);
  BS.nearFadeUniforms.leaf.value.set(light ? 2.5 : 1.5, light ? 8.0 : 5.0);
  BS.scene.traverse(o => { if(o.material) o.material.needsUpdate = true; });
  if(typeof updateParticleFactor === 'function') updateParticleFactor();
}

/* 草地の地面テクスチャ（手続き生成、タイル化可能）。
   色むらの斑点＋細かい斑点＋短い草の筋をシード固定で描く。
   要素はタイル境界で折り返して描くため継ぎ目が出ない。
   細部主体で大きな斑点は薄くし、繰り返し周期（約12.5m）が目立たないようにする */
export function makeGrassGroundTexture(){
  const S = 1024;   // 標準画質の余裕を使って地面テクスチャを高解像度化
  const c = document.createElement('canvas'); c.width = c.height = S;
  const g = c.getContext('2d');
  const rng = mulberry32(20261212);
  g.fillStyle = '#82cf4e'; g.fillRect(0, 0, BS, S);
  // 境界にかかる要素だけ折り返して描く
  const wrapped = (x, y, r, fn) => {
    const xs = [0]; if (x < r) xs.push(S); if (x > S - r) xs.push(-S);
    const ys = [0]; if (y < r) ys.push(S); if (y > S - r) ys.push(-S);
    for (const dx of xs) for (const dy of ys) fn(x + dx, y + dy);
  };
  // 大きな色むら（薄く）
  for (let i = 0; i < 120; i++){
    const x = rng()*S, y = rng()*S, r = 90 + rng()*230, dark = rng() < 0.5;
    wrapped(x, y, r, (px, py) => {
      const gr = g.createRadialGradient(px, py, 0, px, py, r);
      gr.addColorStop(0, dark ? 'rgba(92,168,58,0.08)' : 'rgba(160,218,104,0.08)');
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr;
      g.beginPath(); g.arc(px, py, r, 0, Math.PI*2); g.fill();
    });
  }
  // 中くらいの斑点
  for (let i = 0; i < 900; i++){
    const x = rng()*S, y = rng()*S, r = 10 + rng()*40, dark = rng() < 0.55;
    wrapped(x, y, r, (px, py) => {
      const gr = g.createRadialGradient(px, py, 0, px, py, r);
      gr.addColorStop(0, dark ? 'rgba(86,160,54,0.13)' : 'rgba(150,212,96,0.13)');
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr;
      g.beginPath(); g.arc(px, py, r, 0, Math.PI*2); g.fill();
    });
  }
  // 色幅は狭めに: 薄い緑は地面と同化せず、濃い緑は浮かない範囲で種類は残す
  const greens = ['#5da63e','#67b244','#74bd4a','#8bd05c','#a2dd72','#579e3a'];
  // 細かい斑点
  for (let i = 0; i < 26000; i++){
    const x = rng()*S, y = rng()*S, w = 2 + rng()*4.4;
    g.fillStyle = greens[(rng()*greens.length)|0];
    g.globalAlpha = 0.35 + rng()*0.45;
    wrapped(x, y, 8, (px, py) => g.fillRect(px, py, w, w*0.8));
  }
  // 短い草の筋
  g.lineWidth = 1.6;
  for (let i = 0; i < 20000; i++){
    const x = rng()*S, y = rng()*S, len = 6 + rng()*9;
    const ang = -Math.PI/2 + (rng()*2 - 1)*0.55;
    const dx = Math.cos(ang)*len, dy = Math.sin(ang)*len;
    g.strokeStyle = greens[(rng()*greens.length)|0];
    g.globalAlpha = 0.45 + rng()*0.45;
    wrapped(x, y, 18, (px, py) => {
      g.beginPath(); g.moveTo(px, py); g.lineTo(px + dx, py + dy); g.stroke();
    });
  }
  g.globalAlpha = 1;
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(240, 240);            // 3000m平面に240回 → 1タイル約12.5m
  tex.colorSpace = THREE.SRGBColorSpace;
  return registerQualityTexture(tex, 16, 4);
}
BS.grassGroundTex = makeGrassGroundTexture();
// 地面は深度を後ろへずらし、地平線マスク等の薄い重ね面と遠方で
// Zファイティングして海／陸がちらつくのを防ぐ（重ね面側は負のオフセット）
BS.groundMat = new THREE.MeshLambertMaterial({ color:0xffffff, map:BS.grassGroundTex,
  polygonOffset:true, polygonOffsetFactor:2, polygonOffsetUnits:2 });
BS.ground = new THREE.Mesh(new THREE.PlaneGeometry(3000,3000), BS.groundMat);
BS.ground.rotation.x = -Math.PI/2;
BS.ground.receiveShadow = true;
BS.scene.add(BS.ground);
// 半透明の海面（両面）。艦船同士の海上場面でだけ表示し、水面下の
// カメラから見上げたときに海面が分かるようにする。魚雷の航跡や
// 潜航中の潜水艦はこの下を進む
BS.seaSurface = new THREE.Mesh(new THREE.PlaneGeometry(3000,3000),
  new THREE.MeshBasicMaterial({ color:0x1b6fb8, transparent:true,
    opacity:0.30, side:THREE.DoubleSide, depthWrite:false }));
BS.seaSurface.rotation.x = -Math.PI/2;
BS.seaSurface.position.y = 0.06;
BS.seaSurface.renderOrder = 3;
BS.seaSurface.visible = false;
BS.scene.add(BS.seaSurface);

export function makeSoftTexture() {
  const c=document.createElement('canvas'); c.width=c.height=256;
  const g=c.getContext('2d');
  const grad=g.createRadialGradient(128,128,0,128,128,128);
  grad.addColorStop(0,'rgba(255,255,255,1)');
  grad.addColorStop(0.4,'rgba(255,255,255,0.55)');
  grad.addColorStop(1,'rgba(255,255,255,0)');
  g.fillStyle=grad; g.fillRect(0,0,256,256);
  return new THREE.CanvasTexture(c);
}
BS.softTex = makeSoftTexture();
// 雲はビルボード板のインスタンシング1描画。uScroll でX方向へ流し、
// ±750mで折り返す。戦闘機の戦闘では飛行方向と逆に速く流して
// スピード感を出し、それ以外は静止する（従来どおり）
BS.cloudMats = [];
export function makeCloudLayer(offsets, scales, alphas){
  const geo = new THREE.InstancedBufferGeometry();
  const quad = new THREE.PlaneGeometry(1, 1);
  geo.index = quad.index;
  geo.setAttribute('position', quad.attributes.position);
  geo.setAttribute('uv', quad.attributes.uv);
  geo.setAttribute('aOffset', new THREE.InstancedBufferAttribute(new Float32Array(offsets), 3));
  geo.setAttribute('aScale', new THREE.InstancedBufferAttribute(new Float32Array(scales), 2));
  geo.setAttribute('aAlpha', new THREE.InstancedBufferAttribute(new Float32Array(alphas), 1));
  geo.instanceCount = alphas.length;
  const mat = new THREE.ShaderMaterial({
    uniforms:{ uMap:{ value:BS.softTex }, uScroll:{ value:0 } },
    vertexShader:`attribute vec3 aOffset; attribute vec2 aScale; attribute float aAlpha;
      uniform float uScroll;
      varying vec2 vUv; varying float vA;
      void main(){ vUv=uv; vA=aAlpha;
        vec3 off = aOffset;
        off.x = mod(aOffset.x + uScroll + 750.0, 1500.0) - 750.0;
        vec4 mv = modelViewMatrix * vec4(off, 1.0);
        mv.xy += position.xy * aScale;
        gl_Position = projectionMatrix * mv; }`,
    fragmentShader:`uniform sampler2D uMap; varying vec2 vUv; varying float vA;
      void main(){ float a = texture2D(uMap, vUv).a * vA;
        if(a < 0.004) discard;
        gl_FragColor = vec4(1.0, 1.0, 1.0, a); }`,
    transparent:true, depthWrite:false });
  BS.cloudMats.push(mat);
  const clouds = new THREE.Mesh(geo, mat);
  clouds.frustumCulled = false;
  BS.scene.add(clouds);
  return clouds;
}
{
  const rng = mulberry32(777);
  const offsets = [], scales = [], alphas = [];
  for (let c=0;c<14;c++){
    let cx=0,cz=0;
    do { cx=(rng()*2-1)*620; cz=(rng()*2-1)*620; } while (Math.abs(cx)<170 && Math.abs(cz)<170);
    const cy=85+rng()*85, puffs=4+Math.floor(rng()*3);
    for (let k=0;k<puffs;k++){
      offsets.push(cx+(rng()*2-1)*55, cy+(rng()*2-1)*7, cz+(rng()*2-1)*22);
      scales.push(60+rng()*70, 15+rng()*13);
      alphas.push(0.55+rng()*0.35);
    }
  }
  BS.cloudMesh = makeCloudLayer(offsets, scales, alphas);
  // 戦闘機用の低層雲：機体の高度帯（55m前後）の上下を速く流れ、
  // 高空のスピード感を出す。戦闘機がいない戦闘では表示しない
  const rng2 = mulberry32(20261213);
  const o2 = [], s2 = [], a2 = [];
  for (let c=0;c<30;c++){
    const cx=(rng2()*2-1)*700;
    const cz=(rng2()*2-1)*340;
    const cy=26+rng2()*58, puffs=3+Math.floor(rng2()*3);
    for (let k=0;k<puffs;k++){
      o2.push(cx+(rng2()*2-1)*42, cy+(rng2()*2-1)*6, cz+(rng2()*2-1)*18);
      s2.push(34+rng2()*52, 8+rng2()*11);
      a2.push(0.32+rng2()*0.34);
    }
  }
  BS.jetCloudMesh = makeCloudLayer(o2, s2, a2);
  BS.jetCloudMesh.visible = false;
}
