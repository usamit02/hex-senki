// @ts-nocheck
// テストページ(battle_param_test.html)からの移植。公開APIの型は types.ts / index.ts 側。
import { BS, THREE } from './shared';
export function updateParticleFactor(){
  const f=BS.renderer.domElement.height*0.5/Math.tan(THREE.MathUtils.degToRad(BS.camera.fov*0.5));
  BS.smokePool.mat.uniforms.uFactor.value=f; BS.firePool.mat.uniforms.uFactor.value=f;
}
export function makeFlashTexture(){
  const c=document.createElement('canvas'); c.width=c.height=256;
  const g=c.getContext('2d');
  const grad=g.createRadialGradient(128,128,0,128,128,128);
  grad.addColorStop(0,'rgba(255,255,240,1)');
  grad.addColorStop(0.25,'rgba(255,210,110,0.9)');
  grad.addColorStop(0.6,'rgba(255,130,40,0.35)');
  grad.addColorStop(1,'rgba(255,110,20,0)');
  g.fillStyle=grad; g.fillRect(0,0,256,256);
  return new THREE.CanvasTexture(c);
}
BS.flashTex=makeFlashTexture(); BS.flashes=[];
export function spawnFlash(pos,scale,life){
  const spr=new THREE.Sprite(new THREE.SpriteMaterial({ map:BS.flashTex,
    blending:THREE.AdditiveBlending, depthWrite:false, transparent:true }));
  spr.position.copy(pos); spr.scale.set(scale,scale,1); spr.renderOrder=30;
  BS.scene.add(spr); BS.flashes.push({spr,life,maxLife:life,s0:scale*0.6,s1:scale});
}
export function updateFlashes(dt){
  for(let i=BS.flashes.length-1;i>=0;i--){
    const f=BS.flashes[i]; f.life-=dt;
    if(f.life<=0){ BS.scene.remove(f.spr); f.spr.material.dispose(); BS.flashes.splice(i,1); continue; }
    const p=1-f.life/f.maxLife, s=f.s0+(f.s1-f.s0)*p;
    f.spr.scale.set(s,s,1); f.spr.material.opacity=1-p;
  }
}
export function clearFlashes(){
  for(const f of BS.flashes){ BS.scene.remove(f.spr); f.spr.material.dispose(); }
  BS.flashes.length=0;
}

export const _v1=new THREE.Vector3(),_v2=new THREE.Vector3(),_v3=new THREE.Vector3(),_v4=new THREE.Vector3(),_vM=new THREE.Vector3();
export const _p1=new THREE.Vector3(),_p2=new THREE.Vector3(),_p3=new THREE.Vector3();  // projectilePos専用（出力先と競合させない）

