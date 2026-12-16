// @ts-nocheck
// テストページ(battle_param_test.html)からの移植。公開APIの型は types.ts / index.ts 側。
import { BS, JET_CAM_EL, JET_CAM_MIN_Y, JET_CAM_START_DIST, JET_CAM_START_EL, JET_CLOUD_SPEED, JET_COCKPIT_LOCAL, JET_COUNTER_APPROACH_DUR, JET_DISSIPATE_Y, JET_EVADE_DELAY, JET_SCATTER_EXTRA, MODEL_LABEL, SAM_CANISTER_START_ELEV, SAM_LAUNCH_ELEV, SAM_RAISE_DUR, SUBMERGED_Y, THREE, TRACK_LOOP, TRACK_PITCH, TYPE_LABEL, TYPE_SPEED, WEAPON_LABEL, assetUrl, clamp, clamp01, isIndirectWeapon, isMissileWeapon, lerp, mulberry32, smooth } from './shared';
import { AUTOCANNON_FLIGHT, AUTOCANNON_INTERVAL, AUTOCANNON_ROUNDS, WEAPON_FLIGHT, aimAt, applySamLauncher, buildSide, formationCenter, formationR, isJetAirSpec, isShipSpec, jetPoseAt, leadUnit, makePhase, normalizeParams, pickKillSet, portMooring, prepareArmoredTemplate, prepareCarrierTemplate, prepareDestroyerTemplate, prepareFerryTemplate, prepareHeliTemplate, prepareMissileBoatTemplate, prepareTransportTemplate, prepareJetTemplate, prepareSamTemplate, prepareSpgTemplate, prepareSubmarineTemplate, prepareTankTemplate, sideAimY, sideAz, sideDir, sideModel, sideSpec, sph, updateSideVisibility } from './models';
import { _p1, _p2, _p3, _v1, _v2, _v3, _v4, _vM, clearFlashes, spawnFlash, updateFlashes, updateParticleFactor } from './particles';
import { applyQuality, lookAtCamera } from './renderer';
import { SFX, sfxAutocannon, sfxExplosion, sfxRicochet, sfxSetPaused, sfxStartBattle, sfxStopAll, sfxThud, sfxUpdate, sfxVolley } from './sound';
import { TERRAIN_LABEL, TOWN_STAGE_LABEL, VEG_MODELS, applyVegetationVisibility, buildVegetation, populationStage, resetGrassSuppression, setupGrassSuppression, updateGrassSuppression, updateVegCulling } from './environment';
export function buildBattle(params){
  normalizeParams(params);
  if(BS.unitGroup) BS.scene.remove(BS.unitGroup);
  if(BS.projGroup) BS.scene.remove(BS.projGroup);
  BS.unitGroup=new THREE.Group(); BS.scene.add(BS.unitGroup);
  BS.projGroup=new THREE.Group(); BS.scene.add(BS.projGroup);
  BS.smokePool.reset(); BS.firePool.reset(); clearFlashes();
  BS.projectiles=[]; BS.phases=[]; BS.scheduledFx=[]; BS.simTime=0; BS.ended=false;
  BS.currentParams=params;
  applyVegetationVisibility(params);   // 地面色・テクスチャもここで切り替える

  const rng=mulberry32(20261210);
  BS.units.A=buildSide('A', params.atk, rng);
  BS.units.B=buildSide('B', params.def, rng);
  // 港ヘックスの艦船は港内に停泊させる（航行させず、揺れも最小限）
  for(const [side, spec, list] of [['A', params.atk, BS.units.A],
                                   ['B', params.def, BS.units.B]]){
    const mooring = portMooring(side, spec);
    if(mooring && list.length===1){
      const u=list[0];
      u.moored=true;
      u.group.position.set(mooring.x, u.baseY, mooring.z);
      u.group.rotation.y=mooring.yaw;
    }
  }

  // 潜水艦は魚雷が既定武装で、海中から撃つ。相手の爆雷を受ける場合も
  // 潜航状態にし、反撃で着弾するときも海中で着弾する。港内停泊時は
  // 浮上したままにする
  for(const [spec, oppSpec, list] of [[params.atk, params.def, BS.units.A],
                                      [params.def, params.atk, BS.units.B]]){
    if(spec.model!=='submarine' || !list.length) continue;
    const u=list[0];
    if(!u.moored && (spec.weapon==='torpedo'
                     || oppSpec.weapon==='depthCharge')){
      u.submerged=true;
      u.baseY=SUBMERGED_Y;
      u.group.position.y=SUBMERGED_Y;
    }
  }

  const setupPhase=(phase, defSpec, defList)=>{
    if(isShipSpec(defSpec)){
      phase.damage=phase.kills;
      phase.shipSunk=phase.kills>=defSpec.count;
      phase.killSet=phase.shipSunk ? new Set(defList) : new Set();
      // 艦船への着弾（損傷・沈没判定）を見せてから区間を終える。
      // 特に反撃は接近照準を省く分、着弾直後に終わって着弾したか
      // 分からなくならないよう、着弾後1.6秒は区間を続ける
      phase.tEnd=Math.max(phase.tEnd, phase.tImpact+1.6);
      if(phase.shipSunk) phase.tEnd+=2.4;  // 沈没描写の分だけ延ばす
    } else {
      phase.killSet=pickKillSet(defList, phase.kills);
    }
  };
  // 防御側が戦闘機のフェーズは、着弾時の離散と曲芸（1回転を
  // ゆっくり）を最後まで見せるため着弾区間を延ばす
  const extendJetScatter=(phase, defSpec)=>{
    if(defSpec.model==='jet' && defSpec.type==='air')
      phase.tEnd+=JET_SCATTER_EXTRA;
  };
  const p1=makePhase('A', params.atk.weapon, params.kills, true, 0, false);
  setupPhase(p1, params.def, BS.units.B);
  extendJetScatter(p1, params.def);
  BS.phases.push(p1);
  if(params.counterKills>0){
    const p2=makePhase('B', params.def.weapon, params.counterKills, false, p1.tEnd, true);
    if(params.def.model==='jet' && params.def.type==='air'){
      // 反撃側の戦闘機もコックピットアップから引いて発射する。
      // 通常の反撃（0.5秒）では引きが速すぎるため接近照準を延ばす
      p2.approach=true;
      const extra=JET_COUNTER_APPROACH_DUR-(p2.tFire-p2.t0);
      p2.tFire+=extra; p2.tCut+=extra; p2.tImpact+=extra; p2.tEnd+=extra;
    }
    setupPhase(p2, params.atk, BS.units.A);
    extendJetScatter(p2, params.atk);
    BS.phases.push(p2);
  }
  BS.T_END=BS.phases[BS.phases.length-1].tEnd;

  // 03式が間接ミサイルを撃つフェーズでは、発射時刻から逆算して
  // キャニスター起立の開始時刻を決める（攻撃側は接近照準の開始と
  // 同時、反撃側は反撃フェーズ開始より前から立て始める）
  for(const phase of BS.phases){
    if(phase.weapon!=='missileIndirect') continue;
    for(const u of BS.units[phase.atkSide]){
      if(u.model!=='sam') continue;
      u.samRaise = { start:phase.tFire - SAM_RAISE_DUR, dur:SAM_RAISE_DUR,
                     from:SAM_CANISTER_START_ELEV, to:SAM_LAUNCH_ELEV };
      applySamLauncher(u, 0);
    }
  }

  // 戦闘機がいる戦闘では低層雲を表示し、雲を速く流す
  BS.jetPresent = [params.atk, params.def]
    .some(s => s.model==='jet' && s.type==='air');
  if(BS.jetCloudMesh) BS.jetCloudMesh.visible = BS.jetPresent;
  BS.cloudScroll = 0; BS.cloudSpeedCurrent = 0;
  for(const mat of BS.cloudMats) mat.uniforms.uScroll.value = 0;
  // 戦闘機の離散区間をフェーズから決める。防御側は敵画面へのカット
  // （tCut）から0.3秒の間（何機いるか分かる程度）をおいて回避の
  // 曲芸を開始して離散する。反撃フェーズがある防御側は離散して戻り、
  // 集合した状態で反撃を発射する（登場時の接近はカメラ側で行う）
  BS.phases.forEach((phase, i)=>{
    for(const u of BS.units[phase.defSide]){
      if(u.model!=='jet' || u.type!=='air') continue;
      u.jetSegs = u.jetSegs || [];
      const next=BS.phases[i+1];
      u.jetSegs.push({ kind:'scatter', t0:phase.tCut+JET_EVADE_DELAY,
        t1: next ? next.tFire : phase.tEnd, ret: !!next });
    }
  });

  const lead=leadUnit(BS.units.A);
  for(const u of BS.units.A){
    u.initYaw=(rng()*2-1)*0.8;
    u.initElev=-0.03+rng()*0.13;
    if(u===lead){ u.initYaw=-0.55;
      u.initElev = params.atk.weapon==='indirect' ? 0.42
        : params.atk.weapon==='missileIndirect' ? 0.55 : 0.15;
      u.convDelay=0; u.convDur=1.35; }
    else { u.convDelay=rng()*0.7; u.convDur=1.6+rng()*0.6; }
    if(isIndirectWeapon(params.atk.weapon)){ u.convDelay*=0.8; u.convDur*=0.85; }
    aimAt(u, formationCenter(BS.units.B,_v1), params.atk.weapon);
    if(u.model==='sam') u.initYaw=0;  // キャニスターは旋回しない
    if(u.model==='jet' && u.type==='air') u.initYaw=0;  // 機首はポーズで制御
    if(!p1.approach){ u.initYaw=u.aimYaw; u.initElev=u.aimElev; }
    u.turret.rotation.y=u.initYaw; u.pivot.rotation.z=u.initElev;
  }
  for(const u of BS.units.B){
    aimAt(u, formationCenter(BS.units.A,_v1), params.def.weapon);
    u.initYaw=u.aimYaw; u.initElev=u.aimElev;
    u.turret.rotation.y=u.initYaw; u.pivot.rotation.z=u.initElev;
  }
  updateSideVisibility();
  updateNames();
  setupGrassSuppression();
}

export const projGeo={
  cannon:new THREE.CylinderGeometry(0.035,0.035,0.7,6),
  missile:new THREE.CylinderGeometry(0.09,0.09,1.6,8),
  missileIndirect:new THREE.CylinderGeometry(0.09,0.09,1.6,8),
  // 機関砲の曳光弾：進行方向に伸びた細長い棒状の光（芯＋外側のグロー）
  autocannon:new THREE.CylinderGeometry(0.012,0.012,1.2,6),
  autocannonGlow:new THREE.CylinderGeometry(0.033,0.033,1.03,8),
  indirect:new THREE.CylinderGeometry(0.045,0.045,0.8,6),
  torpedo:new THREE.CylinderGeometry(0.15,0.15,2.3,10),
  depthCharge:new THREE.CylinderGeometry(0.30,0.30,0.95,10)
};
for(const k of ['cannon','missile','missileIndirect','autocannon','autocannonGlow','indirect','torpedo','depthCharge'])
  projGeo[k].rotateX(Math.PI/2);
export const projMat={
  cannon:new THREE.MeshBasicMaterial({color:0xffc266}),
  missile:new THREE.MeshBasicMaterial({color:0xf2f2f2}),
  missileIndirect:new THREE.MeshBasicMaterial({color:0xf2f2f2}),
  autocannon:new THREE.MeshBasicMaterial({ vertexColors:true, transparent:true, opacity:0.95,
    blending:THREE.AdditiveBlending, depthWrite:false }),
  indirect:new THREE.MeshBasicMaterial({color:0xffc266}),
  torpedo:new THREE.MeshBasicMaterial({color:0x9fb4c0}),
  depthCharge:new THREE.MeshBasicMaterial({color:0x3c4650})
};
// 機関砲弾は芯＋グローを頂点色付き1ジオメトリに統合（90発で180→90描画）
export function mergeColoredGeometries(list){
  const pos=[], nor=[], col=[], idx=[]; let base=0;
  for(const {geo, color} of list){
    const p=geo.attributes.position, n=geo.attributes.normal;
    for(let i=0;i<p.count;i++){
      pos.push(p.getX(i),p.getY(i),p.getZ(i));
      nor.push(n.getX(i),n.getY(i),n.getZ(i));
      col.push(color[0],color[1],color[2]);
    }
    const ia=geo.index.array;
    for(let i=0;i<ia.length;i++) idx.push(ia[i]+base);
    base+=p.count;
  }
  const g=new THREE.BufferGeometry();
  g.setAttribute('position',new THREE.Float32BufferAttribute(pos,3));
  g.setAttribute('normal',new THREE.Float32BufferAttribute(nor,3));
  g.setAttribute('color',new THREE.Float32BufferAttribute(col,3));
  g.setIndex(idx);
  return g;
}
export const autocannonGeo=mergeColoredGeometries([
  { geo:projGeo.autocannonGlow, color:[0.30,0.14,0.02] },
  { geo:projGeo.autocannon, color:[1.0,0.95,0.55] }]);
export function predictedPos(unit, phase, atTime, out){
  out.copy(unit.group.position);
  if(unit.jetOffsetApplied) out.sub(unit.jetOffsetApplied);
  if(!unit.wrecked && unit.type!=='infantry'){
    const moveT=Math.max(0, atTime-phase.tCut);
    out.x += sideDir(unit.side)*TYPE_SPEED[unit.type]*moveT;
  }
  // 戦闘機は敵画面へのカットから0.3秒後に回避を始めるため、着弾時刻の
  // 回避オフセット分も狙点に含める
  if(unit.model==='jet' && unit.type==='air' && !unit.wrecked)
    out.add(jetPoseAt(unit, atTime).off);
  out.y += unit.model==='carrier' ? 5.5
    : unit.model==='destroyer' ? 4.0
    : unit.model==='submarine' ? 1.6
    : unit.model==='missile_boat' ? 2.2
    : unit.model==='transport' ? 3.2
    : unit.model==='ferry' ? 5.0
    : unit.model==='sam' ? 3.2
    : unit.type==='air' ? (unit.model==='heli' ? 1.6
        : unit.model==='jet' ? 1.7 : 0) : 1.3;
  return out;
}
export function spawnProjectile(phase, shooter, target, lethal, fireTime, spread, launchNode, fromOverride){
  let mesh;
  if(phase.weapon==='autocannon'){
    mesh=new THREE.Mesh(autocannonGeo, projMat.autocannon);
    mesh.renderOrder=25;
  } else {
    mesh=new THREE.Mesh(projGeo[phase.weapon], projMat[phase.weapon]);
  }
  mesh.visible=false;
  BS.projGroup.add(mesh);
  // 機関砲は各弾とも同じ飛翔時間にして、棒状の光が等間隔に連なるようにする
  const flight = phase.weapon==='autocannon'
    ? AUTOCANNON_FLIGHT
    : WEAPON_FLIGHT[phase.weapon] - (fireTime-phase.tFire);
  const t1=fireTime+Math.max(0.2,flight);
  const to=predictedPos(target, phase, t1, new THREE.Vector3());
  if(spread){
    // 艦船が標的の場合は船体の長手方向にだけ大きく散らし、横方向と
    // 高さの散布は抑えて、甲板・船体へ着弾したことが分かるようにする
    // （横にも大きく散らすと海面へ落ちて着弾していないように見える）
    const shipTarget=target.type==='ship';
    to.x+=(Math.random()-0.5)*spread;
    to.y+=(Math.random()-0.5)*spread*(shipTarget?0.12:0.4);
    to.z+=(Math.random()-0.5)*spread*(shipTarget?0.35:1);
  }
  // 魚雷は船体の水面下へ、爆雷は潜水艦のいる深さで爆発するよう
  // 着弾点の高さを決める（艦船以外が相手の場合は地表付近で爆発）
  if(phase.weapon==='torpedo'){
    to.y = target.submerged ? target.baseY+0.2
      : target.type==='ship' ? -0.9 : Math.max(0.6, to.y-0.7);
  } else if(phase.weapon==='depthCharge'){
    to.y = target.submerged ? target.baseY+0.4
      : target.model==='submarine' ? -3.0
      : target.type==='ship' ? -1.6 : 0.4;
  }
  BS.projectiles.push({ mesh, kind:phase.weapon, shooter, target, lethal,
    t0:fireTime, t1, from:null, to, ctrl:null, trailAcc:0,
    active:false, done:false, phase, launchNode:launchNode||null,
    fromOverride:fromOverride||null, splashed:false });
}
// 魚雷は艦首付近の水中から、爆雷は艦尾付近から投射する発射位置
export function weaponLaunchPos(shooter, weapon, index){
  const dir=sideDir(shooter.side);
  const halfLen=shooter.model==='carrier' ? 36
    : shooter.model==='destroyer' ? 23
    : shooter.model==='submarine' ? 12
    : shooter.model==='missile_boat' ? 7
    : shooter.model==='transport' ? 14
    : shooter.model==='ferry' ? 20 : 4;
  const pos=shooter.group.position;
  if(weapon==='torpedo')
    return new THREE.Vector3(pos.x+dir*halfLen,
      shooter.submerged ? shooter.baseY+0.2
        : shooter.type==='ship' ? -0.8 : 0.7,
      pos.z+(index%2===0?-1.3:1.3));
  if(weapon==='depthCharge')
    return new THREE.Vector3(pos.x-dir*halfLen*0.85,
      shooter.type==='ship' ? 4.2 : 2.0,
      pos.z+(index%2===0?-2.0:2.0));
  return null;
}
export function firePhase(phase){
  phase.fired=true;
  phase.fireCamPos.copy(BS.camera.position);
  formationCenter(BS.units[phase.atkSide], phase.fireCenter);
  phase.fireCenter.y+=sideAimY(phase.atkSide);
  const shooters=BS.units[phase.atkSide].filter(u=>!u.wrecked);
  const defenders=BS.units[phase.defSide].filter(u=>!u.wrecked);
  const killTargets=[...phase.killSet].sort((a,b)=>a.group.position.z-b.group.position.z);
  const sortedShooters=[...shooters].sort((a,b)=>a.group.position.z-b.group.position.z);
  const others=defenders.filter(u=>!phase.killSet.has(u))
                        .sort((a,b)=>a.group.position.z-b.group.position.z);
  const atkShip=isShipSpec(sideSpec(phase.atkSide));
  const defShip=isShipSpec(sideSpec(phase.defSide));
  const shots=[];
  if(atkShip && sortedShooters.length){
    // 艦船は1隻でも複数発撃つ（ミサイルは空母SeaRAM前後／護衛艦VLS左右／潜水艦デッキ左右から交互）
    const shooter=sortedShooters[0];
    const volley=phase.weapon==='autocannon' ? 1
      : phase.weapon==='torpedo' ? clamp(2+Math.ceil(phase.kills/2),3,6)
      : phase.weapon==='depthCharge' ? clamp(3+Math.ceil(phase.kills/2),4,6)
      : clamp(2+Math.ceil(phase.kills/2),3,6);
    for(let i=0;i<volley;i++){
      let target, lethal=false;
      if(defShip){
        target=defenders[0];
        lethal=phase.shipSunk && i===volley-1;
      } else if(i<killTargets.length){ target=killTargets[i]; lethal=true; }
      else if(others.length) target=others[i%others.length];
      else target=killTargets[i%Math.max(1,killTargets.length)];
      if(target) shots.push({ shooter, target, lethal, index:i });
    }
  } else if(phase.weapon==='missile'
      && isJetAirSpec(sideSpec(phase.atkSide))
      && isJetAirSpec(sideSpec(phase.defSide))){
    // 戦闘機同士のミサイルは全機真っ直ぐ水平に撃つため、射手と標的を
    // 横位置（z）の順位で対応付けて軌跡がばらけないようにする。
    // 撃墜対象は必ず含め、不足分は射手の横位置に近い機体で補う
    const chosen=new Set(killTargets);
    const byNear=[...others].sort((a,b)=>
      Math.min(...sortedShooters.map(s=>Math.abs(s.group.position.z-a.group.position.z)))
      -Math.min(...sortedShooters.map(s=>Math.abs(s.group.position.z-b.group.position.z))));
    for(const u of byNear){
      if(chosen.size>=sortedShooters.length) break;
      chosen.add(u);
    }
    const targets=[...chosen].sort((a,b)=>a.group.position.z-b.group.position.z);
    sortedShooters.forEach((shooter,i)=>{
      const target=targets[Math.min(i,targets.length-1)];
      if(target) shots.push({ shooter, target,
        lethal:phase.killSet.has(target), index:i });
    });
  } else {
    sortedShooters.forEach((shooter,i)=>{
      let target, lethal=false;
      if(defShip){
        target=defenders[0];
        lethal=phase.shipSunk && i===sortedShooters.length-1;
      } else if(i<killTargets.length){ target=killTargets[i]; lethal=true; }
      else if(others.length) target=others[(i-killTargets.length)%others.length];
      else target=killTargets[i%Math.max(1,killTargets.length)];
      if(target) shots.push({ shooter, target, lethal, index:i });
    });
  }
  for(const { shooter, target, lethal, index:i } of shots){
    shooter.recoil=0.0001;
    const spread=defShip ? 17 : 3.0;
    if(phase.weapon==='autocannon'){
      for(let k=0;k<AUTOCANNON_ROUNDS;k++){
        spawnProjectile(phase, shooter, target,
                        lethal && k===AUTOCANNON_ROUNDS-1,
                        phase.tFire + k*AUTOCANNON_INTERVAL + i*0.01,
                        defShip ? 15 : 3.0);
      }
    } else {
      // ミサイル系はランチャー（空母はSeaRAM前後、護衛艦はVLS左右、AH-1Sは左右）から交互に。
      // ランチャーのない地上モデル（対空ミサイル車両の代用）は砲口から
      const node = isMissileWeapon(phase.weapon)
        ? (i%2===0 ? shooter.missileL : shooter.missileR) : null;
      const fromOverride = (phase.weapon==='torpedo'
        || phase.weapon==='depthCharge')
        ? weaponLaunchPos(shooter, phase.weapon, i) : null;
      const stagger = (phase.weapon==='torpedo'
        || phase.weapon==='depthCharge') ? i*0.22
        : (atkShip ? i*0.13 : 0);
      spawnProjectile(phase, shooter, target, lethal,
                      phase.tFire + stagger,
                      defShip ? spread : 0, node, fromOverride);
    }
  }
  // 発射音は同時発射を合成音としてまとめる（機関砲は弾ごとに鳴らす）
  if(phase.weapon!=='autocannon')
    sfxVolley(phase.weapon, atkShip ? shots.length : shooters.length);
  if(isIndirectWeapon(phase.weapon)){
    // 間接系は飛翔中、敵編隊を見せない（着弾カットで初めて表示）
    for(const u of BS.units[phase.defSide]) u.group.visible=false;
  }
}
export function launchProjectile(p){
  p.active=true;
  if(p.kind==='autocannon') sfxAutocannon();
  p.from=new THREE.Vector3();
  if(p.fromOverride) p.from.copy(p.fromOverride);
  else (p.launchNode || p.shooter.muzzle).getWorldPosition(p.from);
  p.mesh.position.copy(p.from);
  p.mesh.visible=true;
  const dir=sideDir(p.shooter.side);
  if(isMissileWeapon(p.kind)){
    spawnFlash(p.from, 2.2, 0.1);
    // 戦闘機が撃つ／受けるミサイルは、軌跡が分かるよう白い煙を濃く引く
    const jetMissile=(p.shooter.model==='jet' && p.shooter.type==='air')
      || (p.target.model==='jet' && p.target.type==='air');
    for(let k=0;k<(jetMissile?22:14);k++)
      BS.smokePool.spawn(p.from.x,p.from.y,p.from.z,
        dir*(1+Math.random()*2),(Math.random()-0.5)*1.5,(Math.random()-0.5)*1.5,
        jetMissile?2.2:1.4,jetMissile?1.0:0.8,jetMissile?4.4:3.6,
        jetMissile?0.98:0.85,jetMissile?0.98:0.85,jetMissile?0.97:0.83,
        jetMissile?0.75:0.6,0.5,1.0);
    for(let k=0;k<8;k++)
      BS.firePool.spawn(p.from.x,p.from.y,p.from.z,
        -dir*(2+Math.random()*3),(Math.random()-0.5)*1.2,(Math.random()-0.5)*1.2,
        0.3,0.9,0.2,1.0,0.6,0.2,0.85,0,2.0);
  } else if(p.kind==='autocannon'){
    spawnFlash(p.from, 1.1, 0.05);
  } else if(p.kind==='torpedo'){
    // 魚雷発射：水中で泡を噴き出し、水面には白い航跡が出る
    for(let k=0;k<18;k++)
      BS.smokePool.spawn(p.from.x,p.from.y,p.from.z,
        dir*(0.5+Math.random()*1.5),0.8+Math.random()*1.2,
        (Math.random()-0.5)*1.4,
        1.5,0.7,2.2,0.85,0.93,0.97,0.65,0.35,0.7);
    if(p.from.y<0) for(let k=0;k<10;k++)
      BS.smokePool.spawn(p.from.x,0.18,p.from.z+(Math.random()-0.5)*2,
        dir*(1+Math.random()*2),0.25,(Math.random()-0.5)*1.2,
        1.8,0.9,2.8,0.95,0.98,1.0,0.6,0.25,0.8);
  } else if(p.kind==='depthCharge'){
    spawnFlash(p.from, 1.6, 0.07);
    for(let k=0;k<5;k++)
      BS.smokePool.spawn(p.from.x,p.from.y,p.from.z,
        dir*(1+Math.random()*2),0.8+Math.random()*0.8,
        (Math.random()-0.5)*1.2,
        0.8,0.6,2.0,0.8,0.8,0.78,0.5,0.7,1.0);
  } else {
    spawnFlash(p.from, 3.2, 0.09);
    for(let k=0;k<6;k++)
      BS.smokePool.spawn(p.from.x+dir*0.4,p.from.y,p.from.z,
        dir*(3+Math.random()*4),0.6+Math.random()*0.7,(Math.random()-0.5)*1.2,
        0.9,0.6,2.4,0.78,0.78,0.76,0.5,0.8,1.2);
    for(let k=0;k<4;k++)
      BS.firePool.spawn(p.from.x,p.from.y,p.from.z,
        dir*(2+Math.random()*3),(Math.random()-0.5)*1.5,(Math.random()-0.5)*1.5,
        0.18,0.8,0.2,1.0,0.62,0.2,0.8,0,2.0);
  }
  p.ctrl=p.from.clone().add(p.to).multiplyScalar(0.5);
  if(p.kind==='missile'){
    // 戦闘機同士は全機真っ直ぐ水平に撃つ（制御点を中点のままにして
    // 直線軌道にする）。それ以外は従来どおり少し膨らんだ軌道
    const jetVsJetMissile=p.shooter.model==='jet' && p.shooter.type==='air'
      && p.target.model==='jet' && p.target.type==='air';
    if(!jetVsJetMissile){ p.ctrl.y+=5; p.ctrl.z+=6; }
  }
  if(p.kind==='indirect'){ p.ctrl.y+=38; }
  if(p.kind==='depthCharge'){
    // 爆雷は山なりに投射され、着水してから沈んで水中で爆発する
    p.ctrl.x=lerp(p.from.x, p.to.x, 0.45);
    p.ctrl.z=lerp(p.from.z, p.to.z, 0.45);
    p.ctrl.y=Math.max(p.from.y, p.to.y)+30;
  }
  if(p.kind==='missileIndirect'){
    // 制御点を発射側寄りの高所に置き、垂直に近い発射から山なりに
    // 曲がって着弾する軌道にする
    p.ctrl.x=lerp(p.from.x, p.to.x, 0.16);
    p.ctrl.z=lerp(p.from.z, p.to.z, 0.30);
    p.ctrl.y=Math.max(p.from.y, p.to.y)+58;
    if(p.shooter.model==='sam'){
      // 03式はキャニスターの発射角70°とミサイルの初速方向を一致させる
      // （制御点への方向が仰角70°になるよう水平距離を逆算する）
      const horiz=Math.hypot(p.to.x-p.from.x, p.to.z-p.from.z);
      const dy=p.ctrl.y-p.from.y;
      const f=clamp(dy/(Math.tan(SAM_LAUNCH_ELEV)*Math.max(1,horiz)), 0.05, 0.5);
      p.ctrl.x=lerp(p.from.x, p.to.x, f);
      p.ctrl.z=lerp(p.from.z, p.to.z, f);
    }
    if(p.target.model==='jet' && p.shooter.type==='ground'){
      // 対空ミサイル（03式等）が高空の戦闘機を撃つ場合は、地上から
      // 攻撃を受けている描写にする：急角度で発射し、機体の下を
      // 進んでから下から着弾する3次ベジェ軌道にする（地上同士の
      // 山なり軌道は変えない）
      const horiz=Math.max(1, Math.hypot(p.to.x-p.from.x, p.to.z-p.from.z));
      p.ctrl.y=Math.min(p.to.y-8, p.from.y+42);
      const f=clamp((p.ctrl.y-p.from.y)
        /(Math.tan(SAM_LAUNCH_ELEV)*horiz), 0.05, 0.3);
      p.ctrl.x=lerp(p.from.x, p.to.x, f);
      p.ctrl.z=lerp(p.from.z, p.to.z, f);
      p.ctrl2=new THREE.Vector3(p.to.x-dir*42, p.to.y-46, p.to.z);
    }
  }
}
export function projectilePos(p, t, out){
  const q=clamp01((t-p.t0)/(p.t1-p.t0));
  if(p.ctrl2){
    // 3次ベジェ（対空ミサイルが戦闘機を下から撃つ軌道）
    const a=_p1.copy(p.from).lerp(p.ctrl,q);
    const b=_p2.copy(p.ctrl).lerp(p.ctrl2,q);
    const c=_p3.copy(p.ctrl2).lerp(p.to,q);
    a.lerp(b,q); b.lerp(c,q);
    out.copy(a).lerp(b,q);
  } else if(isMissileWeapon(p.kind)||p.kind==='indirect'
            ||p.kind==='depthCharge'){
    const a=_p1.copy(p.from).lerp(p.ctrl,q);
    const b=_p2.copy(p.ctrl).lerp(p.to,q);
    out.copy(a).lerp(b,q);
  } else {
    out.copy(p.from).lerp(p.to,q);
  }
  return out;
}
export function darkenWreck(u){
  // キャタピラ統合メッシュは1両専用マテリアルなので色を落とすだけ
  for(const mat of [u.trackMaterial, u.mergedGlassMaterial]){
    if(!mat) continue;
    mat.color.multiplyScalar(0.22);
    mat.userData.uniforms.uEmissiveScale.value = 0;
  }
  // 元パーツはマテリアルを複製してから暗くする（他機と共有しているため）
  u.group.traverse(o=>{
    if(o.isMesh && !o.userData.mergedUnit && o.name!=='ShadowProxy'){
      const mats = Array.isArray(o.material) ? o.material : [o.material];
      const cloned = mats.map(m => {
        const c = m.clone();
        if(c.color && !c.transparent) c.color.multiplyScalar(0.22);
        if('emissiveIntensity' in c) c.emissiveIntensity = 0;
        return c;
      });
      o.material = Array.isArray(o.material) ? cloned : cloned[0];
    }
  });
}

export function applyShipDamage(p){
  const u=p.target, phase=p.phase;
  if(phase.damageApplied) return false;
  phase.damageApplied=true;
  const before=u.hp;
  u.hp=Math.max(0, u.hp-phase.damage);
  u.damageRatio=clamp01(1-u.hp/(u.maxHp||10));
  u.listAngle=u.damageRatio*0.13;
  return before>0 && phase.damage>0;
}
// 沈没時の誘爆：通常の爆発に加え、弾薬庫に誘爆した感じの大爆発を
// 船体の数か所で時間差で起こし、爆発音も連続させる。BS.simTime で
// 発火させるため一時停止で止まり、seek 検証でも時刻を記録できる
export function scheduleSecondaryExplosions(u){
  const delays=[0.35, 0.8, 1.3, 1.9];
  const offsets=u.model==='carrier' ? [-27, -9, 11, 28]
    : u.model==='destroyer' ? [-18, -6, 7, 18]
    : u.model==='submarine' ? [-9, -3, 3, 9]
    : u.model==='missile_boat' ? [-5, -2, 2, 5]
    : u.model==='transport' ? [-11, -4, 4, 11]
    : u.model==='ferry' ? [-16, -5, 6, 16] : [-2.5, -0.8, 1.0, 2.6];
  delays.forEach((d, i) => BS.scheduledFx.push(
    { t:BS.simTime + d, unit:u, offset:offsets[i], index:i }));
}
export function triggerSecondaryExplosion(ev){
  const u=ev.unit;
  const yaw=u.group.rotation.y;
  const ax=Math.cos(yaw), az=-Math.sin(yaw);       // 船首方向
  const lx=-az, lz=ax;                              // 横方向
  const lat=(Math.random()-0.5)*(u.model==='carrier' ? 6
    : u.model==='destroyer' ? 3 : u.model==='submarine' ? 1.5
    : u.model==='missile_boat' ? 1.2 : u.model==='transport' ? 2
    : u.model==='ferry' ? 3 : 1);
  const pos=new THREE.Vector3(
    u.group.position.x + ax*ev.offset + lx*lat,
    u.submerged ? u.group.position.y+1.5
      : Math.max(1.2, u.group.position.y + (u.model==='carrier' ? 6
        : u.model==='destroyer' ? 4 : u.model==='submarine' ? 2
        : u.model==='missile_boat' ? 2.4 : u.model==='transport' ? 3.6
        : u.model==='ferry' ? 5.5 : 1.5)),
    u.group.position.z + az*ev.offset + lz*lat);
  if(u.submerged) underwaterImpactFx(pos, 1.4);
  const big=['carrier','destroyer','submarine','missile_boat','transport','ferry'].includes(u.model);
  spawnFlash(pos, big ? 15 : 8, 0.22);
  const nf=big ? 70 : 36;
  for(let k=0;k<nf;k++){
    const th=Math.random()*Math.PI*2, r=Math.random()*(big ? 7 : 3);
    BS.firePool.spawn(pos.x,pos.y+Math.random()*2,pos.z,
      Math.cos(th)*r,5+Math.random()*9,Math.sin(th)*r,
      0.7+Math.random()*0.7,big?3.0:1.8,0.4,1.0,
      0.45+Math.random()*0.35,0.15,0.95,1.0,1.8);
  }
  const ns=big ? 36 : 18;
  for(let k=0;k<ns;k++){
    const th=Math.random()*Math.PI*2, r=Math.random()*(big ? 6 : 2.5);
    BS.smokePool.spawn(pos.x,pos.y+Math.random()*3,pos.z,
      Math.cos(th)*r,3+Math.random()*5,Math.sin(th)*r,
      3.0+Math.random()*1.0,big?3.2:1.8,7.0,0.14,0.13,0.12,0.65,0.5,0.9);
  }
  sfxExplosion(6, false, 0, { secondary:true });
}
// 戦闘機の爆発霧散：炎上煙を引きつつゆっくり墜落し、地上20mくらいで
// 大きな閃光・炎・煙とともにモデルを消す
export function dissipateJet(u){
  const pos=u.group.position.clone();
  u.dissipated=true; u.falling=false;
  u.dissipateY=+pos.y.toFixed(2); u.dissipateT=+BS.simTime.toFixed(2);
  u.group.visible=false;
  sfxExplosion(1, true);
  spawnFlash(pos, 13.0, 0.18);
  for(let k=0;k<95;k++){
    const th=Math.random()*Math.PI*2, r=Math.random()*11;
    BS.firePool.spawn(pos.x+(Math.random()-0.5)*7,
      pos.y+(Math.random()-0.5)*4+Math.random()*0.8,
      pos.z+(Math.random()-0.5)*7,
      Math.cos(th)*r,2.5+Math.random()*5.5,Math.sin(th)*r,
      0.5+Math.random()*0.6,2.4,0.3,1.0,
      0.45+Math.random()*0.35,0.15,0.9,1.2,1.6);
  }
  for(let k=0;k<60;k++){
    const th=Math.random()*Math.PI*2, r=Math.random()*8;
    BS.smokePool.spawn(pos.x+(Math.random()-0.5)*8,
      pos.y+(Math.random()-0.5)*4+Math.random()*1.2,
      pos.z+(Math.random()-0.5)*8,
      Math.cos(th)*r,1.5+Math.random()*3,Math.sin(th)*r,
      2.2+Math.random()*0.8,2.6,7.0,0.16,0.15,0.14,0.6,0.5,0.8);
  }
}
// 水中爆発：炎の代わりに泡の柱が水面まで立ち上り、水面にも白い
// 盛り上がりが出る（魚雷・爆雷の着弾、潜航中の潜水艦への着弾）
export function underwaterImpactFx(pos, scale){
  const n=Math.round(42*scale);
  for(let k=0;k<n;k++){
    const th=Math.random()*Math.PI*2, r=Math.random()*3.2*scale;
    BS.smokePool.spawn(pos.x+(Math.random()-0.5)*3,
      pos.y+Math.random()*1.5, pos.z+(Math.random()-0.5)*3,
      Math.cos(th)*r, 2.6+Math.random()*3.4, Math.sin(th)*r,
      2.6+Math.random()*0.9, 1.5*scale, 4.6*scale,
      0.82,0.92,0.97, 0.62, 0.28, 0.75);
  }
  for(let k=0;k<Math.round(18*scale);k++)
    BS.smokePool.spawn(pos.x+(Math.random()-0.5)*6*scale, 0.22,
      pos.z+(Math.random()-0.5)*6*scale,
      (Math.random()-0.5)*2.4, 1.6+Math.random()*2.2,
      (Math.random()-0.5)*2.4,
      1.7, 0.9*scale, 2.2*scale, 0.95,0.98,1.0, 0.5, 1.3, 0.85);
}
export function impact(p){
  const pos=p.to;
  const targetShip=isShipSpec(sideSpec(p.phase.defSide));
  if(targetShip && !p.lethal){
    // 艦船への非沈没ダメージ：最初の着弾でHPを減らし、損傷表現を出す
    const first=applyShipDamage(p);
    if(p.kind==='autocannon') sfxRicochet();
    if(first && p.phase.damage>0){
      sfxExplosion(Math.max(1,p.phase.damage), false,
                   p.kind==='autocannon' ? 0.18 : 0,
                   { underwater:pos.y<-0.3 });
    } else if(p.kind!=='autocannon') sfxThud(p.kind);
    spawnFlash(pos, first?11.0:4.5, 0.18);
    if(pos.y<-0.3){
      // 水面下への着弾（魚雷・爆雷・潜航中の潜水艦）は泡の柱で表す
      underwaterImpactFx(pos, first?1.25:0.7);
      return;
    }
    const n=first?52:14;
    for(let k=0;k<n;k++){
      const th=Math.random()*Math.PI*2, r=Math.random()*5;
      BS.firePool.spawn(pos.x,pos.y+Math.random()*1.5,pos.z,
        Math.cos(th)*r,2+Math.random()*5,Math.sin(th)*r,
        0.5+Math.random()*0.6,2.2,0.4,1.0,0.45+Math.random()*0.35,0.15,0.9,1.0,1.8);
    }
    for(let k=0;k<(first?24:8);k++){
      const th=Math.random()*Math.PI*2, r=Math.random()*4;
      BS.smokePool.spawn(pos.x,pos.y+Math.random()*2,pos.z,
        Math.cos(th)*r,1.5+Math.random()*3,Math.sin(th)*r,
        2.4+Math.random()*0.8,2.2,6.0,0.16,0.15,0.14,0.6,0.5,0.9);
    }
    return;
  }
  if(p.lethal && !p.target.wrecked){
    const u=p.target;
    u.wrecked=true; u.smokeAcc=0;
    // 機関砲は着弾で跳弾音を鳴らし、爆発音は0.18秒遅れて重ねる
    if(p.kind==='autocannon'){
      sfxRicochet();
      sfxExplosion(p.phase.kills, false, 0.18);
    } else sfxExplosion(p.phase.kills, false, 0,
                        { underwater:pos.y<-0.3 });
    const jetAir=u.model==='jet' && u.type==='air';
    if(u.type==='ship'){
      applyShipDamage(p);
      u.sinking=true; u.sinkT=0; u.damageRatio=1;
      scheduleSecondaryExplosions(u);   // 沈没時のみ誘爆させる
    } else darkenWreck(u);
    if(jetAir){
      // 戦闘機の撃墜はすぐには霧散させず、炎上煙を引きつつ墜落させ、
      // 地上20mくらいで爆発霧散させる（何機撃墜したか分かるように）。
      // 回避オフセットは現在位置に焼き込み、落下開始で跳ねないようにする
      u.falling=true; u.fallT=0;
      u.jetOffsetApplied.set(0,0,0);
    } else if(u.type==='air'){ u.falling=true; u.fallT=0; }
    spawnFlash(pos, 8.0, 0.16);
    if(pos.y<-0.3) underwaterImpactFx(pos, 1.5);
    const nf=pos.y<-0.3 ? 14 : 42, ns=26;
    for(let k=0;k<nf;k++){
      const th=Math.random()*Math.PI*2, r=Math.random()*(jetAir?11:5.5);
      BS.firePool.spawn(pos.x+(Math.random()-0.5)*(jetAir?7:0),
        pos.y+(Math.random()-0.5)*(jetAir?4:0)+Math.random()*0.8,
        pos.z+(Math.random()-0.5)*(jetAir?7:0),
        Math.cos(th)*r,2.5+Math.random()*5.5,Math.sin(th)*r,
        0.5+Math.random()*0.6,jetAir?2.4:1.6,0.3,1.0,
        0.45+Math.random()*0.35,0.15,0.9,1.2,1.6);
    }
    for(let k=0;k<ns;k++){
      const th=Math.random()*Math.PI*2, r=Math.random()*(jetAir?8:4);
      BS.smokePool.spawn(pos.x+(Math.random()-0.5)*(jetAir?8:0),
        pos.y+(Math.random()-0.5)*(jetAir?4:0)+Math.random()*1.2,
        pos.z+(Math.random()-0.5)*(jetAir?8:0),
        Math.cos(th)*r,1.5+Math.random()*3,Math.sin(th)*r,
        2.2+Math.random()*0.8,jetAir?2.6:1.5,jetAir?7.0:5.0,
        0.16,0.15,0.14,0.6,0.5,0.8);
    }
  } else {
    // 機関砲の非撃破着弾は跳弾音のみ（小さな着弾音とは重ねない）
    if(p.kind==='autocannon') sfxRicochet(); else sfxThud(p.kind);
    const big=p.kind!=='autocannon';
    spawnFlash(pos, big?2.6:1.4, 0.1);
    if(pos.y<-0.3) underwaterImpactFx(pos, 0.9);
    const n=big?7:3;
    for(let k=0;k<n;k++)
      BS.smokePool.spawn(pos.x,pos.y,pos.z,
        (Math.random()-0.5)*2,1+Math.random()*1.6,(Math.random()-0.5)*2,
        1.1,0.7,2.6,0.55,0.52,0.48,0.55,0.6,1.0);
    for(let k=0;k<5;k++)
      BS.firePool.spawn(pos.x,pos.y,pos.z,
        (Math.random()-0.5)*3,Math.random()*2.5,(Math.random()-0.5)*3,
        0.3,0.7,0.15,1.0,0.55,0.18,0.8,1.0,2.0);
  }
}

export function currentPhase(){
  for(const p of BS.phases) if(BS.simTime < p.tEnd) return p;
  return BS.phases[BS.phases.length-1] || null;
}
export function updateCamera(){
  const phase=currentPhase();
  if(!phase) return;
  const t=BS.simTime;
  const atkList=BS.units[phase.atkSide], defList=BS.units[phase.defSide];
  if(t < phase.tFire){
    if(phase.approach && sideModel(phase.atkSide)==='jet'
       && sideSpec(phase.atkSide).type==='air'){
      // 戦闘機の登場：画面奥から近づかせず、上空斜め上からの1機の
      // コックピットアップから開始する。カメラが引きつつ斜め下からの
      // アングル（JET_CAM_EL）へ移動し、10機が映ったところで発射する。
      // 機体は編隊のまま進むため、地上は引き終わりで画面の下1/4ほどに
      // 遠景として入り、残りは青空になる
      const p=smooth((t-phase.t0)/(phase.tFire-phase.t0));
      formationCenter(atkList,_v1); _v1.y+=sideAimY(phase.atkSide);
      const alive=atkList.filter(u=>!u.wrecked);
      const frontAlive=alive.filter(u=>u.row===0);
      const lead=frontAlive[Math.floor(frontAlive.length/2)]
        || alive[0] || leadUnit(atkList);
      lead.group.updateWorldMatrix(true,false);
      const cockpit=lead.group.localToWorld(
        new THREE.Vector3(...JET_COCKPIT_LOCAL));
      const rBase=formationR(alive.length, 'jet');
      const startPos=cockpit.clone().add(sph(JET_CAM_START_DIST,
        sideAz(phase.atkSide,false), JET_CAM_START_EL, new THREE.Vector3()));
      const endPos=_v1.clone().add(sph(rBase*0.88,
        sideAz(phase.atkSide,true), JET_CAM_EL, new THREE.Vector3()));
      BS.camera.position.lerpVectors(startPos,endPos,p);
      lookAtCamera(cockpit.clone().lerp(_v1,p));
    } else if(phase.approach){
      const p=smooth((t-phase.t0)/(phase.tFire-phase.t0));
      leadUnit(atkList).muzzle.getWorldPosition(_vM);
      formationCenter(atkList,_v2); _v2.y+=sideAimY(phase.atkSide);
      _v1.copy(_vM).lerp(_v2,p);
      const atkModel = sideModel(phase.atkSide);
      const muzzleDist = atkModel==='carrier' ? 17
        : atkModel==='destroyer' ? 12
        : atkModel==='submarine' ? 7
        : atkModel==='missile_boat' ? 5
        : atkModel==='transport' ? 8
        : atkModel==='ferry' ? 11
        : atkModel==='heli' ? 5.0
        : atkModel==='jet' ? 7.0
        : atkModel==='sam' ? 8.0
        : atkModel==='spg' ? 3.6
        : atkModel==='armored' ? 3.2 : 2.8;
      const r=lerp(muzzleDist,
        formationR(atkList.filter(u=>!u.wrecked).length, sideModel(phase.atkSide)), p);
      const az=lerp(sideAz(phase.atkSide,false), sideAz(phase.atkSide,true), p);
      // 潜航中の潜水艦は海中のカメラで追う（水面下から見上げる）
      const atkSubmerged=atkList.some(u=>u.submerged);
      const el=atkSubmerged ? lerp(-3,7,p) : lerp(3,19,p);
      BS.camera.position.copy(_v1).add(sph(r,az,el,_v3));
      if(atkSubmerged) BS.camera.position.y=Math.min(BS.camera.position.y,-2.0);
      lookAtCamera(_v1);
    } else {
      formationCenter(atkList,_v1); _v1.y+=sideAimY(phase.atkSide);
      const r=formationR(atkList.filter(u=>!u.wrecked).length, sideModel(phase.atkSide));
      const atkSubmerged=atkList.some(u=>u.submerged);
      const el=(sideModel(phase.atkSide)==='jet'
        && sideSpec(phase.atkSide).type==='air') ? JET_CAM_EL
        : atkSubmerged ? 7 : 19;
      BS.camera.position.copy(_v1).add(sph(r,sideAz(phase.atkSide,true),el,_v3));
      if(atkSubmerged) BS.camera.position.y=Math.min(BS.camera.position.y,-2.0);
      lookAtCamera(_v1);
    }
  } else if(t < phase.tCut){
    BS.camera.position.copy(phase.fireCamPos);
    _v1.set(0,0,0); let alive=0;
    for(const p of BS.projectiles) if(p.active){ _v1.add(p.mesh.position); alive++; }
    if(alive>0){
      _v1.divideScalar(alive);
      const w=0.85*clamp01((t-phase.tFire)/(phase.tCut-phase.tFire));
      lookAtCamera(_v2.copy(phase.fireCenter).lerp(_v1,w));
    } else {
      formationCenter(defList,_v1); lookAtCamera(_v1);
    }
  } else {
    const p=smooth((t-phase.tCut)/(phase.tEnd-phase.tCut));
    formationCenter(defList,_v2); _v2.y+=sideAimY(phase.defSide);
    const rDef=formationR(defList.length, sideModel(phase.defSide));
    const defJet=sideModel(phase.defSide)==='jet'
      && sideSpec(phase.defSide).type==='air';
    // 潜航中の潜水艦への着弾は海中のカメラで見る
    const defSubmerged=defList.some(u=>u.submerged);
    const start=_v3.copy(_v2).add(sph(rDef,sideAz(phase.defSide,true),
      defJet ? JET_CAM_EL : defSubmerged ? 6 : 19,new THREE.Vector3()));
    let aim, endPos;
    if(phase.kills>0 && phase.killSet.size===0){
      // 艦船へダメージのみ（沈没なし）：損傷した1隻へ寄る
      aim=_v2.clone();
      const dist=sideModel(phase.defSide)==='carrier' ? 52
        : sideModel(phase.defSide)==='destroyer' ? 40
        : sideModel(phase.defSide)==='submarine' ? 28
        : sideModel(phase.defSide)==='missile_boat' ? 22
        : sideModel(phase.defSide)==='transport' ? 32
        : sideModel(phase.defSide)==='ferry' ? 44 : 24;
      const off = phase.defSide==='B'
        ? new THREE.Vector3(-dist*0.92, defSubmerged ? -0.5 : 15, 22)
        : new THREE.Vector3(dist*0.45, defSubmerged ? -0.5 : 16, dist*0.85);
      endPos=aim.clone().add(off);
    } else if(phase.kills>0){
      aim=new THREE.Vector3();
      for(const u of phase.killSet) aim.add(u.group.position);
      aim.divideScalar(phase.killSet.size);
      const defModel = sideModel(phase.defSide);
      aim.y+=defModel==='carrier' ? 5.5 : defModel==='destroyer' ? 4.0
        : defModel==='submarine' ? 1.6
        : defModel==='missile_boat' ? 2.2
        : defModel==='transport' ? 3.2
        : defModel==='ferry' ? 5.0
        : defModel==='sam' ? 3.2
        : defModel==='jet' ? 1.7 : 1.4;
      const dist=defModel==='carrier' ? 52
        : defModel==='destroyer' ? 40
        : defModel==='submarine' ? 28
        : defModel==='missile_boat' ? 22
        : defModel==='transport' ? 32
        : defModel==='ferry' ? 44
        : defModel==='heli' ? 20+phase.kills*3
        : defModel==='jet' ? 30+phase.kills*2
        : defModel==='sam' ? 18+phase.kills*2
        : (defModel==='spg' ? 16+phase.kills*2 : 12+phase.kills*1.5);
      // 戦闘機は機体の下から見上げ、地上を画面の下1/4ほどに収める
      const offY = defJet ? -dist*0.24
        : defSubmerged ? -0.5
        : sideModel(phase.defSide)==='carrier' ? 15
        : sideModel(phase.defSide)==='destroyer' ? 12
        : sideModel(phase.defSide)==='submarine' ? 8
        : sideModel(phase.defSide)==='missile_boat' ? 6
        : sideModel(phase.defSide)==='transport' ? 10
        : sideModel(phase.defSide)==='ferry' ? 13 : 3.5;
      const off = phase.defSide==='B'
        ? new THREE.Vector3(-dist*0.92, offY,
            sideModel(phase.defSide)==='carrier' ? 22
              : sideModel(phase.defSide)==='destroyer' ? 18
              : sideModel(phase.defSide)==='submarine' ? 12
              : sideModel(phase.defSide)==='missile_boat' ? 9
              : sideModel(phase.defSide)==='transport' ? 14
              : sideModel(phase.defSide)==='ferry' ? 19 : 4.6)
        : new THREE.Vector3(dist*0.45,
            defJet || defSubmerged ? offY
              : sideModel(phase.defSide)==='carrier' ? 16
              : sideModel(phase.defSide)==='destroyer' ? 13
              : sideModel(phase.defSide)==='submarine' ? 9
              : sideModel(phase.defSide)==='missile_boat' ? 7
              : sideModel(phase.defSide)==='transport' ? 11
              : sideModel(phase.defSide)==='ferry' ? 14 : 4.2,
            dist*0.85);
      endPos=aim.clone().add(off);
    } else {
      aim=_v2.clone();
      endPos=_v2.clone().add(sph(rDef*0.7,sideAz(phase.defSide,true),
        defJet ? JET_CAM_EL : defSubmerged ? 6 : 17,new THREE.Vector3()));
    }
    BS.camera.position.lerpVectors(start,endPos,p);
    if(defSubmerged) BS.camera.position.y=Math.min(BS.camera.position.y,-2.0);
    _v1.copy(_v2).lerp(aim,p);
    if(defJet){
      // 撃墜機を追って画面が下方向へスクロールし過ぎないよう、
      // 注視点は霧散高度（20m）で止め、カメラも地下へ行かせない
      _v1.y=Math.max(_v1.y, JET_DISSIPATE_Y);
      BS.camera.position.y=Math.max(BS.camera.position.y, JET_CAM_MIN_Y);
    }
    lookAtCamera(_v1);
  }
  // カメラが水面下なら背景と霧を海中の色にする
  const underwater=BS.camera.position.y<-0.5;
  BS.scene.background.set(underwater ? 0x0b3d66 : 0x87ceeb);
  BS.scene.fog.color.set(underwater ? 0x0b3d66 : 0x87ceeb);
  BS.scene.fog.near=underwater ? 45 : 300;
  BS.scene.fog.far=underwater ? 280 : 1700;
  if(BS.cloudMesh) BS.cloudMesh.visible=!underwater;
  if(BS.jetCloudMesh) BS.jetCloudMesh.visible=BS.jetPresent && !underwater;
}
export function phaseLabelText(){
  const phase=currentPhase();
  if(!phase) return '—';
  const pre=phase.isCounter?'反撃：':'';
  const t=BS.simTime;
  let seg;
  if(t<phase.tFire) seg=phase.approach?'1.接近照準':'2.発射';
  else if(t<phase.tCut) seg=(t<phase.tFire+0.15?'2.発射':'3.飛翔');
  else if(t<phase.tEnd) seg='4.着弾';
  else seg='終了';
  return pre+seg+'（'+WEAPON_LABEL[phase.weapon]+'）';
}

export function updateNames(){
  if(!BS.currentParams) return;
  BS.hooks.setNames(
    '攻撃側: '+BS.currentParams.atk.name+'（'+TYPE_LABEL[BS.currentParams.atk.type]+'・'+
    MODEL_LABEL[BS.currentParams.atk.model||'tank']+'・'+
    WEAPON_LABEL[BS.currentParams.atk.weapon]+'）'+
    (isShipSpec(BS.currentParams.atk)
      ? ' HP'+BS.currentParams.atk.count : '×'+BS.currentParams.atk.count)+
    '　防御側: '+BS.currentParams.def.name+'（'+TYPE_LABEL[BS.currentParams.def.type]+'・'+
    MODEL_LABEL[BS.currentParams.def.model||'tank']+'・'+
    WEAPON_LABEL[BS.currentParams.def.weapon]+'）'+
    (isShipSpec(BS.currentParams.def)
      ? ' HP'+BS.currentParams.def.count : '×'+BS.currentParams.def.count)+
    (BS.currentParams.terrain
      ? '　地形: '+(BS.currentParams.terrain.atk.airport
            || BS.currentParams.terrain.atk.port
            || BS.currentParams.terrain.atk.name
            || TERRAIN_LABEL[BS.currentParams.terrain.atk.terrain])
        +' → '+(BS.currentParams.terrain.def.airport
            || BS.currentParams.terrain.def.port
            || BS.currentParams.terrain.def.name
            || TERRAIN_LABEL[BS.currentParams.terrain.def.terrain])
      : '　市街: '+TOWN_STAGE_LABEL[populationStage(BS.currentParams.population)]+
        '（人口'+(BS.currentParams.population||0).toLocaleString()+'）'));
}
export function sideMoving(side, t){
  for(const p of BS.phases){
    if(p.atkSide===side && t>=p.t0 && t<p.tCut) return true;
    if(p.defSide===side && t>=p.tCut && t<p.tEnd) return true;
  }
  return false;
}
export function step(dt){
  if(BS.playing && !BS.ended){
    // 終了時刻で頭打ちにしない。飛翔中の弾が残っている間は時刻を
    // 進め続け、着弾処理が終わってから終了する（着弾前にシーンが
    // 終わってしまうことがないようにする保証）
    BS.simTime+=dt;
    const phase=currentPhase();
    // 戦闘機の戦闘では雲を飛行方向と逆に速く流す（一時停止では
    // step自体が呼ばれず、スキップ・終了後はplaying=falseで止まる）
    if(BS.jetPresent && phase){
      let focus=BS.simTime<phase.tCut ? phase.atkSide : phase.defSide;
      if(sideModel(focus)!=='jet'){
        const other=focus==='A'?'B':'A';
        if(sideModel(other)==='jet') focus=other;
      }
      BS.cloudSpeedCurrent=JET_CLOUD_SPEED;
      BS.cloudScroll-=sideDir(focus)*JET_CLOUD_SPEED*dt;
      for(const mat of BS.cloudMats) mat.uniforms.uScroll.value=BS.cloudScroll;
    } else BS.cloudSpeedCurrent=0;
    for(const p of BS.phases){
      if(!p.fired && BS.simTime>=p.tFire) firePhase(p);
    }
    updateSideVisibility();
    for(const side of ['A','B']){
      const moving=sideMoving(side, BS.simTime);
      for(const u of BS.units[side]){
        // 戦闘機の接近・離散オフセットは毎フレーム外してから通常の
        // 移動・揺れを計算し、後段で付け直す。爆発霧散した
        // 機体は霧散位置に凍結する（カメラの注視点が跳ねないように）
        if(u.dissipated){
          u.jetOffsetApplied.set(0,0,0);
        } else if(u.jetOffsetApplied && u.jetOffsetApplied.lengthSq()>0){
          u.group.position.sub(u.jetOffsetApplied);
          u.jetOffsetApplied.set(0,0,0);
        }
        // 03式キャニスター起立は BS.simTime 基準（時停止で止まり、
        // seek でも同じ角度になる）。撃破車両はその角度で止まる
        if(u.model==='sam') applySamLauncher(u, BS.simTime);
        if(u.falling){
          if(u.mixer){ u.rotorFactor=Math.max(0,u.rotorFactor-dt*0.7);
            u.mixer.update(dt*u.rotorFactor); }
          u.fallT+=dt;
          u.group.position.x += sideDir(side)*TYPE_SPEED.air*dt*Math.max(0,1-u.fallT*0.5);
          // 戦闘機は高空（55m）から落ちるが、画面の下方向スクロールが
          // 行き過ぎないよう高度はゆっくり落とす
          u.group.position.y -= (u.model==='jet'
            ? (3+8*u.fallT) : (2+9*u.fallT))*dt;
          u.group.rotation.z -= dt*0.55*sideDir(side);
          u.group.rotation.x += dt*0.8;
          if(u.model==='jet' && u.type==='air'
             && u.group.position.y<=JET_DISSIPATE_Y){
            // 地上20mくらいで爆発霧散させる
            dissipateJet(u);
          } else if(u.group.position.y<=0){
            u.group.position.y=0; u.falling=false; u.landed=true;
            sfxExplosion(1, true);
            spawnFlash(u.group.position.clone().add(_v1.set(0,1,0)), 7, 0.15);
            for(let k=0;k<24;k++)
              BS.smokePool.spawn(u.group.position.x,1,u.group.position.z,
                (Math.random()-0.5)*5,1.5+Math.random()*3,(Math.random()-0.5)*5,
                2.4,1.5,5.0,0.15,0.14,0.13,0.6,0.5,0.8);
          } else {
            // 炎上煙を引きながら墜落する（戦闘機は濃いめの尾を引く）
            const trailN=u.model==='jet' ? 3 : 1;
            for(let k=0;k<trailN;k++){
              BS.firePool.spawn(
                u.group.position.x+(Math.random()-0.5)*2,
                u.group.position.y+1+(Math.random()-0.5)*1.5,
                u.group.position.z+(Math.random()-0.5)*2,
                0,1,0,0.45,1.6,0.3,1.0,0.5,0.15,0.9,0,1.0);
              BS.smokePool.spawn(
                u.group.position.x+(Math.random()-0.5)*2.5,
                u.group.position.y+1.6+(Math.random()-0.5)*1.5,
                u.group.position.z+(Math.random()-0.5)*2.5,
                0,1.2,0,2.0,1.2,4.2,0.08,0.08,0.08,0.6,0.4,0.6);
            }
          }
          continue;
        }
        if(u.wrecked){
          if(u.mixer && u.model==='heli' && u.rotorFactor>0){
            u.rotorFactor=Math.max(0,u.rotorFactor-dt*0.5);
            u.mixer.update(dt*u.rotorFactor);
          }
          if(u.type==='ship' && u.sinking){
            // 傾斜しながら沈降する（甲板が水面下へ入るまで）
            u.sinkT+=dt;
            const q=smooth(u.sinkT/3.2);
            u.group.position.y=u.baseY-q*11;
            u.group.rotation.x=q*0.34;
            u.group.rotation.z=-q*0.10*sideDir(side);
            if(Math.random()<0.75){
              const pp=u.group.position;
              BS.smokePool.spawn(pp.x+(Math.random()-0.5)*46,0.6,
                pp.z+(Math.random()-0.5)*13,
                (Math.random()-0.5)*1.2,1.2+Math.random()*1.6,
                (Math.random()-0.5)*1.2,
                1.8,2.4,4.5,0.82,0.86,0.88,0.5,0.2,1.1);  // 泡・水しぶき
            }
          } else if(u.type==='ship'){
            u.group.rotation.x += (0.18-u.group.rotation.x)*Math.min(1,dt*0.8);
          }
          continue;
        }
        if(moving && !u.moored){
          // 反撃側戦闘機のコックピットアップ〜引き（2.4秒）は、全速だと
          // 敵を通り過ぎてしまうため前進を落とす（雲とカメラで速度感を出す）
          const speedFactor=u.type==='ship'
            ? 1-u.damageRatio*0.55
            : (phase && phase.isCounter && phase.approach
               && phase.atkSide===side
               && u.model==='jet' && u.type==='air') ? 0.25 : 1;
          u.group.position.x += sideDir(side)*TYPE_SPEED[u.type]*speedFactor*dt;
        }
        // 戦車のキャタピラ明暗スクロールとホイール回転（Driveクリップ）を
        // 走行距離に同期させる
        if(moving && u.model!=='heli' && u.type==='ground'){
          u.trackPhase += TYPE_SPEED[u.type]*dt;
          if(u.trackMaterial && TRACK_PITCH[u.model])
            u.trackMaterial.userData.uniforms.uPhase.value = u.trackPhase;
          if(u.mixer && BS.clips[u.model] && TRACK_LOOP[u.model])
            u.mixer.setTime((u.trackPhase/TRACK_LOOP[u.model])*BS.clips[u.model].duration
                            % BS.clips[u.model].duration);
          // 03式はDriveクリップがないため車輪を直接回す（半径0.65m）
          if(u.model==='sam' && u.wheels)
            for(const wheel of u.wheels) wheel.rotation.z = -u.trackPhase/0.65;
        }
        // AH-1Sのローターは停止中も回し続ける
        if(u.mixer && u.model==='heli') u.mixer.update(dt);
        const sw=u.sway, st=BS.simTime;
        const swayF=u.moored ? 0.3 : 1;   // 停泊中は揺れを最小限にする
        u.group.rotation.z=swayF*sw.pA*Math.sin(sw.pF*st+sw.pP)
          -(u.type==='ship' ? u.listAngle*0.35 : 0);
        u.group.rotation.x=swayF*sw.rA*Math.sin(sw.rF*st+sw.rP)
          +(u.type==='ship' ? u.listAngle : 0);
        u.group.position.y=u.baseY + swayF*(u.type==='ground'
          ? sw.bA*(0.5+0.5*Math.sin(sw.bF*st+sw.bP))
          : sw.bA*Math.sin(sw.bF*st+sw.bP));
        if(u.model==='jet' && u.type==='air'){
          const pose=jetPoseAt(u, BS.simTime);
          u.group.position.add(pose.off);
          u.jetOffsetApplied.copy(pose.off);
          u.group.rotation.x+=pose.roll;
          u.group.rotation.z+=pose.pitch;
          u.group.rotation.y=u.baseYaw+pose.yaw;
        }
        if(phase && phase.atkSide===side && phase.approach && BS.simTime<phase.tFire){
          const p=smooth((BS.simTime-phase.t0-u.convDelay)/u.convDur);
          u.turret.rotation.y = u.model==='sam'
            ? 0 : lerp(u.initYaw,u.aimYaw,p);
          u.pivot.rotation.z=lerp(u.initElev,u.aimElev,p);
        }
        if(u.recoil>0 && u.barrelParts){
          u.recoil+=dt;
          const s=u.recoil;
          const off=s<0.05?-0.38*(s/0.05):-0.38*Math.exp(-5*(s-0.05));
          for(const bp of u.barrelParts) bp.node.position.x=bp.baseX+off;
          if(s>1.2){ u.recoil=0;
            for(const bp of u.barrelParts) bp.node.position.x=bp.baseX; }
        }
      }
    }
    for(const p of BS.projectiles){
      if(p.done) continue;
      if(!p.active && BS.simTime>=p.t0) launchProjectile(p);
      if(!p.active) continue;
      if(BS.simTime>=p.t1){
        p.active=false; p.done=true; p.mesh.visible=false;
        impact(p);
        continue;
      }
      projectilePos(p, BS.simTime, p.mesh.position);
      projectilePos(p, Math.min(p.t1,BS.simTime+0.02), _v1);
      p.mesh.lookAt(_v1);
      // 爆雷の着水：水しぶきを上げてから沈んでいく
      if(p.kind==='depthCharge' && !p.splashed
         && p.mesh.position.y<0 && p.to.y<0){
        p.splashed=true;
        for(let k=0;k<16;k++)
          BS.smokePool.spawn(p.mesh.position.x,0.25,p.mesh.position.z,
            (Math.random()-0.5)*3,2.2+Math.random()*2.6,
            (Math.random()-0.5)*3,
            1.1,0.8,2.4,0.93,0.97,1.0,0.7,1.6,0.9);
      }
      if(p.kind!=='autocannon'){
        p.trailAcc+=dt;
        // 戦闘機が撃つ／受けるミサイルは白い煙を密に・長く引いて
        // 軌跡がはっきり分かるようにする
        const jetMissile=isMissileWeapon(p.kind)
          && ((p.shooter.model==='jet' && p.shooter.type==='air')
              || (p.target.model==='jet' && p.target.type==='air'));
        const interval=jetMissile?0.007
          : isMissileWeapon(p.kind)?0.012:0.010;
        while(p.trailAcc>interval){
          p.trailAcc-=interval;
          projectilePos(p, BS.simTime-p.trailAcc, _v2);
          if(jetMissile)
            BS.smokePool.spawn(_v2.x,_v2.y,_v2.z,
              (Math.random()-0.5)*0.4,0.15,(Math.random()-0.5)*0.4,
              2.6,1.15,4.8,0.98,0.98,0.97,0.72,0.12,0.45);
          else if(p.kind==='torpedo'){
            // 魚雷は水中の泡と、水面の白い航跡で進路が分かる
            BS.smokePool.spawn(_v2.x,_v2.y,_v2.z,
              (Math.random()-0.5)*0.5,0.9+Math.random()*0.6,
              (Math.random()-0.5)*0.5,
              1.6,0.65,2.0,0.86,0.94,0.98,0.6,0.3,0.7);
            if(_v2.y<0)
              BS.smokePool.spawn(_v2.x,0.16,_v2.z+(Math.random()-0.5)*0.8,
                (Math.random()-0.5)*0.6,0.18,(Math.random()-0.5)*0.6,
                2.2,0.7,1.8,0.96,0.98,1.0,0.38,0.22,0.8);
          } else if(p.kind==='depthCharge' && _v2.y<0){
            BS.smokePool.spawn(_v2.x,_v2.y,_v2.z,
              (Math.random()-0.5)*0.4,0.8,(Math.random()-0.5)*0.4,
              1.2,0.55,1.6,0.86,0.94,0.98,0.55,0.3,0.7);
          } else if(isMissileWeapon(p.kind))
            BS.smokePool.spawn(_v2.x,_v2.y,_v2.z,
              (Math.random()-0.5)*0.5,0.3,(Math.random()-0.5)*0.5,
              1.8,0.9,3.6,0.88,0.88,0.86,0.45,0.3,0.6);
          else
            BS.smokePool.spawn(_v2.x,_v2.y,_v2.z,
              (Math.random()-0.5)*0.4,0.35+Math.random()*0.3,(Math.random()-0.5)*0.4,
              1.4,0.6,2.6,0.8,0.8,0.78,0.5,0.4,0.6);
        }
      }
    }
    // 沈没時の誘爆など、遅延演出を BS.simTime で発火させる
    if(BS.scheduledFx.length){
      const due=BS.scheduledFx.filter(ev => BS.simTime>=ev.t);
      if(due.length){
        BS.scheduledFx=BS.scheduledFx.filter(ev => BS.simTime<ev.t);
        for(const ev of due) triggerSecondaryExplosion(ev);
      }
    }
    if(BS.simTime>=BS.T_END && BS.phases.every(p=>p.fired)
       && BS.projectiles.every(p=>p.done)) finishBattle(false);
  }
  for(const side of ['A','B']){
    for(const u of BS.units[side]){
      const damagedShip=u.type==='ship' && u.damageRatio>0 && !u.sinking;
      // 爆発霧散した戦闘機は残骸の黒煙を出さない（墜落中も炎上煙の尾で表す）
      if((!u.wrecked && !damagedShip) || u.falling || u.dissipated) continue;
      u.smokeAcc+=dt;
      // 損傷した艦船は残りHP割合で煙・炎の量が変わる
      const interval=damagedShip ? 0.16-u.damageRatio*0.11 : 0.09;
      while(u.smokeAcc>interval){
        u.smokeAcc-=interval;
        const p=u.group.position;
        const shipSpread=u.model==='carrier' ? 34
          : u.model==='destroyer' ? 22 : u.model==='submarine' ? 12
          : u.model==='missile_boat' ? 7 : u.model==='transport' ? 14
          : u.model==='ferry' ? 20 : 1.6;
        const smokeY=p.y+(u.model==='carrier' ? 8.5
          : u.model==='destroyer' ? 5.5 : u.model==='submarine' ? 2.5
          : u.model==='missile_boat' ? 3.2 : u.model==='transport' ? 4.5
          : u.model==='ferry' ? 7 : 2.3);
        if(u.submerged){
          // 潜航中の損傷は黒煙・炎ではなく、水面へ上がる泡で表す
          BS.smokePool.spawn(p.x+(Math.random()-0.5)*shipSpread, p.y+2.0,
            p.z+(Math.random()-0.5)*3,
            (Math.random()-0.5)*0.5,1.5+Math.random()*0.8,
            (Math.random()-0.5)*0.5,
            2.8,1.1,2.6,0.85,0.93,0.97,0.55,0.25,0.7);
          continue;
        }
        BS.smokePool.spawn(p.x+(Math.random()-0.5)*shipSpread, smokeY,
          p.z+(Math.random()-0.5)*(u.model==='carrier'?9
            : u.model==='destroyer'?5:u.model==='submarine'?3
            : u.model==='missile_boat'?2:u.model==='transport'?3.5
            : u.model==='ferry'?5:1.6),
          (Math.random()-0.5)*0.5,1.7+Math.random()*0.7,(Math.random()-0.5)*0.5,
          3.2,damagedShip?2.0:1.2,4.6,0.05,0.05,0.05,0.55,0.7,0.5);
        if(damagedShip && u.damageRatio>0.35 && Math.random()<u.damageRatio){
          BS.firePool.spawn(p.x+(Math.random()-0.5)*shipSpread, smokeY-1.5,
            p.z+(Math.random()-0.5)*(u.model==='destroyer'?4:8),
            0,1.4,0,0.55,2.4,0.4,1.0,0.5,0.16,0.9,0.4,1.6);
        }
      }
    }
  }
  sfxUpdate();
  BS.smokePool.update(dt); BS.firePool.update(dt); updateFlashes(dt);
  updateGrassSuppression();
  if(BS.phases.length) updateCamera();
  BS.currentPhaseLabel=BS.paused?'一時停止中':(BS.ended?'終了':phaseLabelText());
  BS.hooks.setPhase(BS.currentPhaseLabel+'　('+BS.simTime.toFixed(1)+'s)');
}

export function finishBattle(skipped){
  if(BS.ended) return;
  BS.ended=true; BS.playing=false;
  BS.scheduledFx=[];   // スキップ・終了で誘爆を残さない
  sfxStopAll();  // スキップ・終了で音を残さない
  if(SFX.ctx && SFX.ctx.state==='suspended') SFX.ctx.resume().catch(()=>{});
  BS.hooks.setControlsEnabled(false);
  if(BS.resolvePlay){ const r=BS.resolvePlay; BS.resolvePlay=null; r(); }
  
}
export function playBattle(params){
  applyQuality(params.quality || 'standard');
  return new Promise(resolve=>{
    BS.resolvePlay=resolve;
    
    BS.hooks.setMessage(null);
    if(params.atk.type==='infantry' || params.def.type==='infantry'){
      BS.currentParams=params; updateNames();
      applyVegetationVisibility(params);
      resetGrassSuppression();
      BS.hooks.setMessage('歩兵が絡む戦闘のため戦闘シーンなし');
      sfxStopAll();
      BS.phases=[]; BS.ended=true; BS.playing=false;
      BS.hooks.setPhase('戦闘シーンなし（歩兵）');
      BS.resolvePlay=null; resolve();
      
      return;
    }
    buildBattle(params);
    sfxStartBattle(params);
    BS.playing=true; BS.ended=false;
    BS.awaitingFirstFrame=true;  // 最初のフレーム描画後に canvas を表示する
    BS.hooks.setControlsEnabled(true);
    setBattlePaused(false);
  });
}


/* ============================================================
   ゲーム本体への接続部（オーバーレイ初期化・アセット遅延読み込み・再生制御）
   - モデルは初めて戦闘シーンになるユニットの分だけ都度読み込む
   - 植生アセットは初回再生時にまとめて読み込む
   ============================================================ */
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const PREPARE = {
  tank: prepareTankTemplate, spg: prepareSpgTemplate, carrier: prepareCarrierTemplate,
  destroyer: prepareDestroyerTemplate, submarine: prepareSubmarineTemplate,
  missile_boat: prepareMissileBoatTemplate, transport: prepareTransportTemplate,
  ferry: prepareFerryTemplate,
  heli: prepareHeliTemplate, jet: prepareJetTemplate, sam: prepareSamTemplate,
  armored: prepareArmoredTemplate,
};

let loopStarted = false;

/** オーバーレイ要素へ canvas を差し込み、描画ループを開始する（初回のみ） */
export function initBattleScene(container, hooks) {
  BS.hooks = { ...BS.hooks, ...hooks };
  if (!BS.renderer.domElement.parentElement) container.appendChild(BS.renderer.domElement);
  const resize = () => {
    BS.camera.aspect = window.innerWidth / window.innerHeight;
    BS.camera.updateProjectionMatrix();
    BS.renderer.setSize(window.innerWidth, window.innerHeight);
    updateParticleFactor();
  };
  window.removeEventListener('resize', resize);
  window.addEventListener('resize', resize);
  resize();
  if (loopStarted) return;
  loopStarted = true;
  const clock = new THREE.Clock();
  BS.renderer.setAnimationLoop(() => {
    const rawDt = clock.getDelta();
    const dt = Math.min(rawDt, 0.05);
    if (!BS.paused && BS.playing) step(dt);
    updateVegCulling();
    if (BS.currentQuality === 'light') {
      BS.renderer.shadowMap.needsUpdate = (BS.shadowFrame++ % 2 === 0);
    }
    BS.renderer.render(BS.scene, BS.camera);
    if (BS.awaitingFirstFrame && BS.playing) {
      BS.awaitingFirstFrame = false;
      BS.hooks.onFirstFrame();
    }
  });
}

/** 指定モデルのGLBを読み込み、テンプレートを準備する（読み込み済みなら何もしない） */
export function ensureModel(model) {
  if (BS.templates[model]) return Promise.resolve();
  if (!BS.modelPromises[model]) {
    BS.modelPromises[model] = new GLTFLoader()
      .loadAsync(assetUrl(`battle/model/${model}_battle.glb`))
      .then((gltf) => {
        BS.templates[model] = PREPARE[model](gltf.scene);
        if (model === 'tank' || model === 'spg') {
          const drive = gltf.animations.find((a) => a.name === 'Drive');
          BS.clips[model] = drive ? new THREE.AnimationClip('DriveWheels', drive.duration,
            drive.tracks.filter((t) => /^(Wheel|Sprocket|Idler|Roller)_/.test(t.name))) : null;
        } else if (model === 'armored') {
          BS.clips.armored = gltf.animations.find((a) => a.name === 'Drive') || null;
        } else if (model === 'heli') {
          BS.clips.heli = gltf.animations.find((a) => a.name === 'RotorSpin') || null;
        }
      })
      .catch((e) => { delete BS.modelPromises[model]; throw e; });
  }
  return BS.modelPromises[model];
}

/** 植生アセットを読み込み配置する（初回のみ） */
export function ensureVegetation() {
  if (BS.vegReady) return Promise.resolve();
  if (!BS.vegPromise) {
    BS.vegPromise = Promise.all(VEG_MODELS.map((m) => m.billboard
      ? new THREE.TextureLoader().loadAsync(m.file)
      : new GLTFLoader().loadAsync(m.file)))
      .then((assets) => { buildVegetation(assets); BS.vegReady = true; })
      .catch((e) => { BS.vegPromise = null; throw e; });
  }
  return BS.vegPromise;
}

export function setBattlePaused(v) {
  BS.paused = v;
  BS.hooks.setPausedLabel(v);
  sfxSetPaused(v);
}
export function isBattlePaused() { return BS.paused; }
export function skipBattle() { finishBattle(true); }
