// @ts-nocheck
// テストページ(battle_param_test.html)からの移植。公開APIの型は types.ts / index.ts 側。
import { BS, assetUrl, clamp, clamp01, isMissileWeapon, isShipModel } from './shared';
import { currentPhase, sideMoving } from './scene';
/* ============================================================
   効果音（添付mp3 8点を分析し、シーンを推定して割り当て。
   機関砲の着弾時の跳弾音は追加添付の sound/ricochet.mp3）
   - sound/ の mp3 を Web Audio のバッファ再生で鳴らす。読み込み前や
     失敗時は従来の手続き生成にフォールバックする。機関砲は録音の
     1発分を切り出して弾ごとに再生し、ローター・走行・艦船機関は
     録音の中間部をループ再生する（音量は従来どおり動的制御）
   - 発射・着弾・爆発は出来事に同期させ、同時発射／同時着弾は
     合成音としてまとめて音量を制御する（コンプレッサー併用）
   - ローター音・走行音・機関音はループ音源を両軍分だけ持ち、
     生存機数とカメラの注目側で音量を変える
   - AudioContext は再生ボタンのクリック等の操作で開始／再開する。
     停止中（自動再生制限）や seek 検証中は発音せず記録だけ残す
   ============================================================ */
export const SFX = { ctx:null, master:null, comp:null, noiseBuf:null,
  enabled:true, volume:0.7, voices:new Set(), loops:[], log:[], counts:{},
  battleId:0, explosionBurst:{ t:-9, count:0 }, thudWindow:{ t:-9, count:0 },
  ricochetWindow:{ t:-9, count:0 },
  seekGuard:false, buffers:{}, bufferState:{} };
// 添付mp3の分析によるシーン推定（ファイル名が失われていたため音で判定。
// 対応が違う場合はこの表のファイル名を入れ替えるだけでよい）
export const SFX_FILES = { cannon:assetUrl('battle/sound/cannon.mp3'), indirect:assetUrl('battle/sound/indirect.mp3'),
  missile:assetUrl('battle/sound/missile.mp3'), autocannon:assetUrl('battle/sound/autocannon.mp3'),
  explosion:assetUrl('battle/sound/explosion.mp3'), rotor:assetUrl('battle/sound/rotor.mp3'),
  track:assetUrl('battle/sound/track.mp3'), ship:assetUrl('battle/sound/ship.mp3'),
  ricochet:assetUrl('battle/sound/ricochet.mp3'), jet:assetUrl('battle/sound/jet.mp3') };
// ループ区間（秒）：録音の安定した中間部を使う
export const SFX_LOOP_SEG = { rotor:[1.6, 5.6], track:[0.25, 1.85], ship:[0.25, 1.45], jet:[1.0, 2.5] };
export function sfxLoadBuffers(){
  if(!SFX.ctx) return;
  for(const [name, url] of Object.entries(SFX_FILES)){
    if(SFX.bufferState[name]) continue;
    SFX.bufferState[name] = 'loading';
    fetch(url).then(r => { if(!r.ok) throw new Error(r.status);
        return r.arrayBuffer(); })
      .then(ab => SFX.ctx.decodeAudioData(ab))
      .then(buf => { SFX.buffers[name] = buf;
        SFX.bufferState[name] = 'loaded';
        // ループ音が生成音で鳴っていたら録音に切り替える
        if(BS.playing && !BS.ended && SFX_LOOP_SEG[name]
           && SFX.loops.some(l => l.kind === name && l.source !== 'file')){
          const loops = SFX.loops; SFX.loops = [];
          const t = SFX.ctx.currentTime;
          for(const loop of loops){ loop.gain.gain.setValueAtTime(0, t);
            for(const src of loop.sources){ try { src.stop(t + 0.03); } catch(e){} } }
          sfxStartLoops();
        }
      })
      .catch(() => { SFX.bufferState[name] = 'failed'; });
  }
}
// 録音バッファを1回再生する。opts: gain, offset, duration, rate, fadeOutAt, delay
export function sfxPlayBuffer(name, opts){
  const buf = SFX.buffers[name];
  if(!buf || !sfxCanPlay()) return false;
  opts = opts || {};
  return sfxVoice((ctx, t, out) => {
    const src = ctx.createBufferSource(); src.buffer = buf;
    src.playbackRate.value = opts.rate || 1;
    const g = ctx.createGain();
    const peak = opts.gain === undefined ? 0.9 : opts.gain;
    const offset = opts.offset || 0;
    const dur = opts.duration || (buf.duration - offset);
    g.gain.setValueAtTime(peak, t);
    if(opts.fadeOutAt !== undefined){
      g.gain.setValueAtTime(peak, t + opts.fadeOutAt);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    }
    src.connect(g); g.connect(out);
    src.start(t, offset, dur + 0.05);
    return [src];
  }, (opts.duration || buf.duration) + 0.1, opts.delay || 0);
}
export function sfxResetCounts(){
  SFX.counts = { volleyCannon:0, volleyIndirect:0, volleyMissile:0,
    volleyTorpedo:0, volleyDepthCharge:0,
    autocannon:0, explosion:0, explosionSuppressed:0, secondaryExplosion:0,
    thud:0, thudSuppressed:0, crash:0, loopStart:0,
    ricochet:0, ricochetSuppressed:0 };
}
sfxResetCounts();
export function sfxLog(type, detail, played){
  SFX.log.push({ type, t:+BS.simTime.toFixed(3), played:!!played, ...detail });
  if(SFX.log.length > 600) SFX.log.splice(0, SFX.log.length - 600);
}
export function sfxEnsure(){
  if(SFX.ctx) return SFX.ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if(!AC) return null;
  const ctx = new AC();
  SFX.ctx = ctx;
  SFX.comp = ctx.createDynamicsCompressor();
  SFX.comp.threshold.value = -16; SFX.comp.knee.value = 18;
  SFX.comp.ratio.value = 12; SFX.comp.attack.value = 0.003;
  SFX.comp.release.value = 0.24;
  SFX.master = ctx.createGain();
  SFX.master.connect(SFX.comp); SFX.comp.connect(ctx.destination);
  const len = ctx.sampleRate * 2;
  SFX.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
  const data = SFX.noiseBuf.getChannelData(0);
  for(let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  sfxApplyVolume(0);
  sfxLoadBuffers();
  return ctx;
}
export function sfxApplyVolume(ramp){
  if(!SFX.master) return;
  const g = SFX.enabled ? Math.pow(SFX.volume, 1.5) * 0.9 : 0;
  SFX.master.gain.setTargetAtTime(g, SFX.ctx.currentTime,
    ramp === undefined ? 0.03 : ramp);
}
export function sfxResume(){
  const ctx = sfxEnsure();
  if(ctx && ctx.state === 'suspended') ctx.resume().catch(()=>{});
}
export function sfxCanPlay(){
  return SFX.enabled && SFX.ctx && SFX.ctx.state === 'running' && !SFX.seekGuard;
}
export function sfxNoise(ctx){
  const s = ctx.createBufferSource();
  s.buffer = SFX.noiseBuf; s.loop = true;
  s.playbackRate.value = 0.9 + Math.random() * 0.2;
  return s;
}
export function sfxEnv(ctx, t, peak, attack, decay){
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  return g;
}
// build(ctx, t, out) が音源ノード配列を返す。終了時刻は ctx 時間で管理し、
// 一時停止（ctx 停止）中は後片付けも止まる
export function sfxVoice(build, dur, delay){
  if(!sfxCanPlay()) return false;
  const ctx = SFX.ctx, t = ctx.currentTime + (delay || 0);
  const out = ctx.createGain(); out.connect(SFX.master);
  const sources = build(ctx, t, out) || [];
  SFX.voices.add({ sources, out, endAt:t + dur });
  return true;
}
export function sfxVolley(weapon, shooters){
  const missile = isMissileWeapon(weapon);  // ミサイル（間接）もミサイル発射音
  const key = missile ? 'volleyMissile'
    : weapon === 'torpedo' ? 'volleyTorpedo'
    : weapon === 'depthCharge' ? 'volleyDepthCharge'
    : weapon === 'indirect' ? 'volleyIndirect' : 'volleyCannon';
  SFX.counts[key]++;
  // 録音があればそれを鳴らす（同時発射は音量と微小な重ねで表現）。
  // 魚雷はミサイル発射音を低く遅く、爆雷は間接射撃音を低くして流用する
  const fileName = missile || weapon === 'torpedo' ? 'missile'
    : weapon === 'indirect' || weapon === 'depthCharge' ? 'indirect'
    : 'cannon';
  if(SFX.buffers[fileName]){
    const gain = weapon === 'torpedo' ? 0.42
      : weapon === 'depthCharge' ? 0.55
      : Math.min(1.0, 0.55 + 0.05 * shooters);
    let played = sfxPlayBuffer(fileName, { gain,
      rate: weapon === 'torpedo' ? 0.68
        : weapon === 'depthCharge' ? 0.62 : 1,
      fadeOutAt: missile ? 2.1 : weapon === 'torpedo' ? 1.4 : undefined });
    if(played && shooters >= 6)
      setTimeout(() => sfxPlayBuffer(fileName,
        { gain:gain * 0.5, rate:0.94 }), 90);
    sfxLog('volley', { weapon, shooters, source:'file' }, played);
    return;
  }
  const played = sfxVoice((ctx, t, out) => {
    const sources = [];
    if(missile){
      // ミサイル：発射の衝撃＋噴射の唸り（帯域を上げるノイズ）を3層まで重ねる
      const layers = Math.min(3, Math.max(1, Math.ceil(shooters / 4)));
      for(let i = 0; i < layers; i++){
        const t0 = t + i * 0.07 + Math.random() * 0.02;
        const n = sfxNoise(ctx), bp = ctx.createBiquadFilter();
        bp.type = 'bandpass'; bp.Q.value = 1.1;
        bp.frequency.setValueAtTime(420, t0);
        bp.frequency.exponentialRampToValueAtTime(2600, t0 + 0.55);
        bp.frequency.exponentialRampToValueAtTime(900, t0 + 1.0);
        const g = sfxEnv(ctx, t0, 0.30 / Math.sqrt(layers), 0.07, 0.95);
        n.connect(bp); bp.connect(g); g.connect(out);
        n.start(t0); n.stop(t0 + 1.15); sources.push(n);
        const o = ctx.createOscillator(), og = sfxEnv(ctx, t0, 0.22, 0.005, 0.28);
        o.type = 'sine';
        o.frequency.setValueAtTime(120, t0);
        o.frequency.exponentialRampToValueAtTime(48, t0 + 0.3);
        o.connect(og); og.connect(out);
        o.start(t0); o.stop(t0 + 0.4); sources.push(o);
      }
    } else {
      // 主砲・間接射撃：10機同時でも合成音として最大4層にまとめる
      const indirect = weapon === 'indirect' || weapon === 'depthCharge'
        || weapon === 'torpedo';
      const layers = Math.min(4, Math.max(1, Math.ceil(shooters / 3)));
      for(let i = 0; i < layers; i++){
        const t0 = t + i * 0.035 + Math.random() * 0.02;
        const n = sfxNoise(ctx), lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(indirect ? 1500 : 2800, t0);
        lp.frequency.exponentialRampToValueAtTime(indirect ? 110 : 170,
          t0 + (indirect ? 0.9 : 0.55));
        const g = sfxEnv(ctx, t0,
          (indirect ? 0.95 : 0.85) / Math.sqrt(layers), 0.004,
          indirect ? 1.15 : 0.75);
        n.connect(lp); lp.connect(g); g.connect(out);
        n.start(t0); n.stop(t0 + (indirect ? 1.35 : 0.95)); sources.push(n);
        const o = ctx.createOscillator();
        const og = sfxEnv(ctx, t0, 0.65 / Math.sqrt(layers), 0.004,
          indirect ? 0.95 : 0.55);
        o.type = 'sine';
        o.frequency.setValueAtTime(indirect ? 72 : 96, t0);
        o.frequency.exponentialRampToValueAtTime(indirect ? 30 : 38,
          t0 + (indirect ? 0.9 : 0.55));
        o.connect(og); og.connect(out);
        o.start(t0); o.stop(t0 + (indirect ? 1.1 : 0.7)); sources.push(o);
      }
    }
    return sources;
  }, weapon === 'indirect' ? 1.6 : 1.3);
  sfxLog('volley', { weapon, shooters }, played);
}
export function sfxAutocannon(){
  SFX.counts.autocannon++;
  // 録音の連射（約12発/秒）から1発分を切り出して弾ごとに再生する
  if(SFX.buffers.autocannon){
    const played = sfxPlayBuffer('autocannon',
      { gain:0.5, offset:0.02, duration:0.085,
        rate:0.96 + Math.random() * 0.08 });
    sfxLog('autocannon', { source:'file' }, played);
    return;
  }
  const played = sfxVoice((ctx, t, out) => {
    const n = sfxNoise(ctx), bp = ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.frequency.value = 1900; bp.Q.value = 0.8;
    const g = sfxEnv(ctx, t, 0.16, 0.002, 0.05);
    n.connect(bp); bp.connect(g); g.connect(out);
    n.start(t); n.stop(t + 0.09);
    const o = ctx.createOscillator(), og = sfxEnv(ctx, t, 0.045, 0.002, 0.04);
    o.type = 'square';
    o.frequency.setValueAtTime(230, t);
    o.frequency.exponentialRampToValueAtTime(95, t + 0.045);
    o.connect(og); og.connect(out);
    o.start(t); o.stop(t + 0.07);
    return [n, o];
  }, 0.12);
  sfxLog('autocannon', {}, played);
}
// 機関砲の着弾時の跳弾音。添付録音（2.61秒、明るいノイズが持続）の
// 冒頭 0.10〜0.80秒を切り出して末尾をフェードアウトする。同時着弾が
// 多いため 0.12秒以内の発音は最大3発に制限し、2発目以降は音量を下げる
export function sfxRicochet(){
  const w = SFX.ricochetWindow;
  if(BS.simTime - w.t > 0.12){ w.t = BS.simTime; w.count = 0; }
  w.count++;
  if(w.count > 3){
    SFX.counts.ricochetSuppressed++;
    sfxLog('ricochet', { suppressed:true }, false);
    return;
  }
  SFX.counts.ricochet++;
  const gain = w.count === 1 ? 0.42 : 0.24;
  if(SFX.buffers.ricochet){
    const played = sfxPlayBuffer('ricochet',
      { gain, offset:0.10, duration:0.70, fadeOutAt:0.32,
        rate:0.94 + Math.random() * 0.12 });
    sfxLog('ricochet', { source:'file' }, played);
    return;
  }
  // 読み込み前・失敗時は金属的な跳弾音を手続き生成する
  const played = sfxVoice((ctx, t, out) => {
    const n = sfxNoise(ctx), bp = ctx.createBiquadFilter();
    bp.type = 'bandpass'; bp.Q.value = 2.2;
    bp.frequency.setValueAtTime(4200, t);
    bp.frequency.exponentialRampToValueAtTime(1400, t + 0.35);
    const g = sfxEnv(ctx, t, gain * 0.5, 0.003, 0.38);
    n.connect(bp); bp.connect(g); g.connect(out);
    n.start(t); n.stop(t + 0.5);
    const o = ctx.createOscillator(), og = sfxEnv(ctx, t, gain * 0.22, 0.003, 0.3);
    o.type = 'sine';
    o.frequency.setValueAtTime(3100, t);
    o.frequency.exponentialRampToValueAtTime(900, t + 0.32);
    o.connect(og); og.connect(out);
    o.start(t); o.stop(t + 0.42);
    return [n, o];
  }, 0.55);
  sfxLog('ricochet', { source:'synth' }, played);
}
export function sfxExplosion(kills, crash, delay, opts){
  const secondary = !!(opts && opts.secondary);   // 沈没時の誘爆
  const underwater = !!(opts && opts.underwater); // 水中爆発は低く鈍く
  if(crash) SFX.counts.crash++; else SFX.counts.explosion++;
  if(secondary) SFX.counts.secondaryExplosion++;
  // 同時着弾の束ね：0.15秒以内の爆発は最大4発まで鳴らし、残りは抑える
  const burst = SFX.explosionBurst;
  if(BS.simTime - burst.t > 0.15){ burst.t = BS.simTime; burst.count = 0; }
  burst.count++;
  if(burst.count > 4){
    SFX.counts.explosionSuppressed++;
    sfxLog(crash ? 'crash' : 'explosion',
      { kills, suppressed:true, secondary, delay:delay || 0 }, false);
    return;
  }
  const first = burst.count === 1;
  const peak = first ? Math.min(1.05, 0.72 + 0.055 * Math.min(kills, 6)) : 0.45;
  if(SFX.buffers.explosion){
    const played = sfxPlayBuffer('explosion',
      { gain:underwater ? peak*0.85 : peak,
        rate:(underwater ? 0.62 : 0.92) + Math.random() * 0.12,
        delay:delay || 0 });
    sfxLog(crash ? 'crash' : 'explosion',
      { kills, source:'file', secondary, delay:delay || 0 }, played);
    return;
  }
  const played = sfxVoice((ctx, t, out) => {
    const n = sfxNoise(ctx), lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(950, t);
    lp.frequency.exponentialRampToValueAtTime(58, t + 1.25);
    const g = sfxEnv(ctx, t, peak, 0.005, 1.45);
    n.connect(lp); lp.connect(g); g.connect(out);
    n.start(t); n.stop(t + 1.65);
    const o = ctx.createOscillator(), og = sfxEnv(ctx, t, peak * 0.8, 0.005, 1.1);
    o.type = 'sine';
    o.frequency.setValueAtTime(72, t);
    o.frequency.exponentialRampToValueAtTime(27, t + 1.05);
    o.connect(og); og.connect(out);
    o.start(t); o.stop(t + 1.25);
    const c = sfxNoise(ctx), hp = ctx.createBiquadFilter();
    hp.type = 'highpass'; hp.frequency.value = 1500;
    const cg = sfxEnv(ctx, t, peak * 0.28, 0.003, 0.2);
    c.connect(hp); hp.connect(cg); cg.connect(out);
    c.start(t); c.stop(t + 0.3);
    return [n, o, c];
  }, 1.85, delay || 0);
  sfxLog(crash ? 'crash' : 'explosion', { kills, secondary, delay:delay || 0 }, played);
}
export function sfxThud(kind){
  // 非撃破の着弾は小さな土煙の音。短時間に集中したら間引く
  const w = SFX.thudWindow;
  if(BS.simTime - w.t > 0.12){ w.t = BS.simTime; w.count = 0; }
  w.count++;
  if(w.count > 6){
    SFX.counts.thudSuppressed++;
    sfxLog('thud', { kind, suppressed:true }, false);
    return;
  }
  SFX.counts.thud++;
  const played = sfxVoice((ctx, t, out) => {
    const n = sfxNoise(ctx), lp = ctx.createBiquadFilter();
    lp.type = 'lowpass'; lp.frequency.value = 520;
    const g = sfxEnv(ctx, t, kind === 'autocannon' ? 0.07 : 0.17, 0.004, 0.2);
    n.connect(lp); lp.connect(g); g.connect(out);
    n.start(t); n.stop(t + 0.3);
    return [n];
  }, 0.35);
  sfxLog('thud', { kind }, played);
}
export function sfxLoopKind(spec){
  if(!spec) return null;
  if(spec.model === 'heli') return 'rotor';
  if(spec.model === 'jet') return 'jet';  // 戦闘機のエンジン音は jet.mp3 のループ
  if(spec.type === 'ground') return 'track';
  if(spec.type === 'ship' || isShipModel(spec.model)) return 'ship';
  if(spec.type === 'air') return 'air';
  return null;
}
export function sfxStartLoops(){
  if(!SFX.ctx || SFX.loops.length || !BS.currentParams) return;
  const ctx = SFX.ctx;
  for(const side of ['A', 'B']){
    const spec = side === 'A' ? BS.currentParams.atk : BS.currentParams.def;
    const kind = sfxLoopKind(spec);
    if(!kind) continue;
    const gain = ctx.createGain(); gain.gain.value = 0;
    gain.connect(SFX.master);
    const sources = [];
    if(SFX.buffers[kind] && SFX_LOOP_SEG[kind]){
      // 録音の中間部をループ再生（音量は sfxUpdate が動的制御）
      const src = ctx.createBufferSource();
      src.buffer = SFX.buffers[kind]; src.loop = true;
      src.loopStart = SFX_LOOP_SEG[kind][0];
      src.loopEnd = SFX_LOOP_SEG[kind][1];
      const lg = ctx.createGain(); lg.gain.value = 0.9;
      src.connect(lg); lg.connect(gain);
      src.start(0, SFX_LOOP_SEG[kind][0]);
      sources.push(src);
      SFX.loops.push({ side, kind, gain, sources, source:'file' });
      SFX.counts.loopStart++;
      sfxLog('loopStart', { side, kind, source:'file' },
        SFX.ctx.state === 'running');
      continue;
    }
    const am = ctx.createGain();
    am.connect(gain);
    const noise = sfxNoise(ctx);
    const filter = ctx.createBiquadFilter();
    if(kind === 'rotor'){ filter.type = 'bandpass';
      filter.frequency.value = 650; filter.Q.value = 0.6; am.gain.value = 0.55; }
    else if(kind === 'track'){ filter.type = 'lowpass';
      filter.frequency.value = 260; am.gain.value = 0.7; }
    else if(kind === 'ship'){ filter.type = 'lowpass';
      filter.frequency.value = 180; am.gain.value = 0.8; }
    else { filter.type = 'bandpass';
      filter.frequency.value = 900; filter.Q.value = 0.5; am.gain.value = 0.5; }
    noise.connect(filter); filter.connect(am);
    noise.start(); sources.push(noise);
    // 周期的なうなり（ローターのブレード通過、履帯の振動、波のうねり）
    const lfo = ctx.createOscillator(), lfoGain = ctx.createGain();
    lfo.frequency.value = kind === 'rotor' ? 9.6
      : kind === 'track' ? 6.5 : kind === 'ship' ? 0.4 : 0.8;
    lfoGain.gain.value = kind === 'rotor' ? 0.45
      : kind === 'track' ? 0.3 : 0.2;
    lfo.connect(lfoGain); lfoGain.connect(am.gain);
    lfo.start(); sources.push(lfo);
    const osc = ctx.createOscillator(), oscGain = ctx.createGain();
    osc.type = kind === 'track' ? 'sawtooth' : 'sine';
    osc.frequency.value = kind === 'rotor' ? 58
      : kind === 'track' ? 42 : kind === 'ship' ? 36 : 90;
    oscGain.gain.value = kind === 'rotor' ? 0.18
      : kind === 'track' ? 0.22 : 0.3;
    if(kind === 'track'){
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass'; lp.frequency.value = 120;
      osc.connect(lp); lp.connect(oscGain);
    } else osc.connect(oscGain);
    oscGain.connect(gain);
    osc.start(); sources.push(osc);
    SFX.loops.push({ side, kind, gain, sources });
    SFX.counts.loopStart++;
    sfxLog('loopStart', { side, kind }, SFX.ctx.state === 'running');
  }
}
export function sfxStopAll(){
  if(!SFX.ctx) return;
  const t = SFX.ctx.currentTime;
  for(const loop of SFX.loops){
    loop.gain.gain.cancelScheduledValues(t);
    loop.gain.gain.setValueAtTime(0, t);
    for(const s of loop.sources){ try { s.stop(t + 0.03); } catch(e){} }
  }
  SFX.loops = [];
  for(const v of SFX.voices){
    v.out.gain.cancelScheduledValues(t);
    v.out.gain.setValueAtTime(0, t);
    for(const s of v.sources){ try { s.stop(t + 0.03); } catch(e){} }
  }
  SFX.voices.clear();
}
export function sfxSyncUi(){
}
export function sfxStartBattle(params){
  SFX.battleId++;
  SFX.log = []; sfxResetCounts();
  SFX.explosionBurst = { t:-9, count:0 };
  SFX.thudWindow = { t:-9, count:0 };
  SFX.ricochetWindow = { t:-9, count:0 };
  if(params && params.sound){
    SFX.enabled = params.sound.enabled !== false;
    if(typeof params.sound.volume === 'number')
      SFX.volume = clamp(params.sound.volume, 0, 1);
    sfxSyncUi();
  }
  sfxStopAll();  // 前の再生の音を残さず重ねない
  if(SFX.enabled) sfxEnsure();  // 操作前は停止状態で作られ、操作で再開する
  if(SFX.ctx){ sfxApplyVolume(); sfxStartLoops(); }
}
export function sfxUpdate(){
  if(!SFX.ctx) return;
  const now = SFX.ctx.currentTime;
  for(const v of [...SFX.voices]){
    if(v.endAt < now){ v.out.disconnect(); SFX.voices.delete(v); }
  }
  if(!BS.playing || BS.ended || SFX.seekGuard || SFX.ctx.state !== 'running') return;
  const phase = currentPhase();
  if(!phase) return;
  const focus = BS.simTime < phase.tCut ? phase.atkSide : phase.defSide;
  for(const loop of SFX.loops){
    const list = BS.units[loop.side];
    const alive = list.filter(u => !u.wrecked || u.falling);
    const frac = loop.kind==='ship' && list.length===1
      ? clamp01((list[0].hp ?? 10) / (list[0].maxHp || 10))
      : list.length ? alive.length / list.length : 0;
    const base = loop.kind === 'rotor' ? 0.16
      : loop.kind === 'track' ? 0.13 : loop.kind === 'ship' ? 0.10 : 0.06;
    let move = 1;
    if(loop.kind === 'rotor'){
      move = alive.length
        ? alive.reduce((a, u) => a + (u.rotorFactor || 0), 0) / alive.length : 0;
    } else if(!sideMoving(loop.side, BS.simTime)
              || (loop.kind==='ship' && list[0] && list[0].moored)) move = 0.25;
    const target = base * frac * move * (loop.side === focus ? 1 : 0.35);
    loop.gain.gain.setTargetAtTime(target, now, 0.12);
  }
}
export function sfxSetPaused(v){
  if(!SFX.ctx) return;
  if(v){ if(SFX.ctx.state === 'running') SFX.ctx.suspend().catch(()=>{}); }
  else {
    sfxResume();
    if(BS.playing && !BS.ended && !SFX.loops.length) sfxStartLoops();
  }
}
export function sfxSetEnabled(v){
  SFX.enabled = !!v;
  sfxApplyVolume();
  if(SFX.enabled){
    sfxResume();
    if(BS.playing && !BS.ended && SFX.ctx && !SFX.loops.length) sfxStartLoops();
  }
}
export function sfxSetVolume(v){
  SFX.volume = clamp(v, 0, 1);
  sfxApplyVolume();
}
export function sfxInfo(){
  return { state:SFX.ctx ? SFX.ctx.state : 'none', enabled:SFX.enabled,
    volume:SFX.volume,
    masterGain:SFX.master ? +SFX.master.gain.value.toFixed(4) : null,
    battleId:SFX.battleId, counts:{ ...SFX.counts }, log:SFX.log.slice(),
    loops:SFX.loops.map(l => ({ side:l.side, kind:l.kind,
      gain:+l.gain.gain.value.toFixed(4) })),
    buffers:{ ...SFX.bufferState },
    voices:SFX.voices.size };
}

