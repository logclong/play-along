// Chord-timing detector: chroma features + forced alignment of a known chord sequence.
// Runs as a Web Worker (dsp.js) in the page; the functions are plain so they can be tested on their own.

let CAPO = 0;                         // capo fret: chord shapes are relative to it (set per song)
const PCN = {C:0, D:2, E:4, F:5, G:7, A:9, B:11};
const QUAL_UNUSED = {'':[0,4,7], 'maj':[0,4,7], 'm':[0,3,7], 'maj7':[0,4,7,11], 'm7':[0,3,7,10], '7':[0,4,7,10],
              'sus2':[0,2,7], 'sus4':[0,5,7], '6':[0,4,7,9], 'dim':[0,3,6], 'aug':[0,4,8], 'add9':[0,4,7,2], '9':[0,4,7,10,2]};

function normalize(v){ let s = 0; for (let i = 0; i < v.length; i++) s += v[i]*v[i]; s = Math.sqrt(s) || 1; for (let i = 0; i < v.length; i++) v[i] /= s; return v; }

// 12-bin template of the chord as it actually sounds (shape + capo). Each chord tone also
// contributes its overtones (octaves, 12th = fifth, 17th = major third), the way a real guitar does,
// so e.g. an E chord's G# overtone (D#) doesn't make it look like Emaj7.
const HARM = [[0, 1], [0, 0.6], [7, 0.36], [0, 0.22], [4, 0.13]];   // harmonics 1-5
// chord tones (semitones above the root) from the chord's quality text
function intervals(q){
  q = q.replace(/[()]/g, '');
  const minor = /^(m(?!aj)|min|-)/.test(q);
  let iv;
  if (/^(dim7|o7)/.test(q)) iv = [0, 3, 6, 9];
  else if (/^(m7b5|ø)/.test(q)) iv = [0, 3, 6, 10];
  else if (/^(dim|o)/.test(q)) iv = [0, 3, 6];
  else if (/^(aug|\+)/.test(q)) iv = [0, 4, 8];
  else if (/^5$/.test(q)) iv = [0, 7];
  else iv = minor ? [0, 3, 7] : [0, 4, 7];
  if (/sus2/.test(q)) iv[1] = 2; else if (/sus/.test(q)) iv[1] = 5;
  if (/(maj|M|Δ)(7|9|11|13)/.test(q)) iv.push(11);
  else if (/(^|[^a-z])(7|9|11|13)/.test(q.replace(/add\d+/, '')) || /^m(in)?(7|9|11|13)/.test(q)) iv.push(10);
  if (/6/.test(q) && !/b6/.test(q)) iv.push(9);
  if (/(9|add9|add2)/.test(q)) iv.push(2);
  if (/(11|add11|add4)/.test(q) && !/sus/.test(q)) iv.push(5);
  return [...new Set(iv)];
}
function template(name){
  const m = name.match(/^([A-G])([#b]?)([^*\/]*)(?:\/([A-G])([#b]?))?/);
  const pc = (l, a) => PCN[l] + (a === '#' ? 1 : a === 'b' ? -1 : 0);
  const root = (pc(m[1], m[2]) + CAPO + 120) % 12;
  const iv = intervals(m[3] || '');
  const w = [1, .8, .8, .7, .5, .5];
  const v = new Float64Array(12);
  iv.forEach((x, k) => HARM.forEach(([d, a]) => v[(root + x + d) % 12] += (w[k] || .5)*a));
  if (m[4]){ const bass = (pc(m[4], m[5]) + CAPO + 120) % 12; HARM.forEach(([d, a]) => v[(bass + d) % 12] += 0.9*a); }
  return normalize(v);
}

// Template from the exact voicing: frets (relative to capo) on low E..high E strings, each string
// contributing its fundamental and overtones. Falls back to the theory template without a shape.
const OPEN = [40, 45, 50, 55, 59, 64], HSEMI = [0, 12, 19, 24, 28];
function shapeTemplate(name, frets){
  if (!frets) return template(name);
  const v = new Float64Array(12);
  frets.forEach((f, s) => {
    if (typeof f !== 'number') return;
    const midi = OPEN[s] + f + CAPO;
    HSEMI.forEach((d, h) => v[(midi + d) % 12] += 1/(h+1));
  });
  const th = template(name);                 // blend in a little theory to tolerate other instruments
  for (let p = 0; p < 12; p++) v[p] = v[p] / Math.max(...v) + 0.25*th[p];
  return normalize(v);
}

function makeFFT(n){
  const bits = Math.log2(n), rev = new Uint32Array(n);
  for (let i = 0; i < n; i++){ let r = 0, x = i; for (let b = 0; b < bits; b++){ r = (r << 1) | (x & 1); x >>= 1; } rev[i] = r; }
  const cs = new Float64Array(n/2), sn = new Float64Array(n/2);
  for (let i = 0; i < n/2; i++){ cs[i] = Math.cos(2*Math.PI*i/n); sn[i] = -Math.sin(2*Math.PI*i/n); }
  return (re, im) => {
    for (let i = 0; i < n; i++){ const j = rev[i]; if (j > i){ let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= n; size <<= 1){
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) for (let j = 0; j < half; j++){
        const k = j*step, a = i + j, b = a + half;
        const tr = re[b]*cs[k] - im[b]*sn[k], ti = re[b]*sn[k] + im[b]*cs[k];
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  };
}

// x: mono samples at SR. Returns per-frame chroma (12 bins, tuning-corrected), spectral flux, RMS.
let GAMMA = 20, KAPPA = 15, NONE_SIM = 0.5, BETA = 0.5;
// Streaming feature extractor: push() audio in any chunk sizes, finish() returns the features.
// Only per-frame measurements are kept; audio samples are discarded as soon as they're analyzed.
function FeatureStream(SR){
  const N = 1 << Math.round(Math.log2(SR*0.37)), HOP = N/4;     // ~0.37 s window, ~0.09 s hop at any rate
  const fft = makeFFT(N), win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5*Math.cos(2*Math.PI*i/N);
  // each FFT bin -> 1/3-semitone bin (36 per octave); q % 3 == 0 is an exact A440 semitone
  const binQ = new Int16Array(N/2).fill(-1);
  for (let k = 1; k < N/2; k++){
    const f = k*SR/N; if (f < 80 || f > 2000) continue;
    const q = Math.round(3*(69 + 12*Math.log2(f/440)));
    binQ[k] = ((q % 36) + 36) % 36;
  }
  const c36 = [], flux = [], rms = [];
  const re = new Float64Array(N), im = new Float64Array(N);
  let prev = new Float32Array(N/2), cur = new Float32Array(N/2);
  let buf = new Float32Array(N*2), len = 0;

  function frame(o){
    let e = 0;
    for (let i = 0; i < N; i++){ const v = buf[o+i]; e += v*v; re[i] = v*win[i]; im[i] = 0; }
    rms.push(Math.sqrt(e/N));
    fft(re, im);
    const c = new Float32Array(36); let fl = 0;
    for (let k = 1; k < N/2; k++){
      const mag = Math.hypot(re[k], im[k]);
      const m = Math.log1p(mag);                       // strongly compressed: onset detection
      cur[k] = m;
      const d = m - prev[k]; if (d > 0) fl += d;
      if (binQ[k] >= 0) c[binQ[k]] += Math.log1p(GAMMA*mag/N);   // mildly compressed: chroma
    }
    flux.push(c36.length ? fl : 0); c36.push(c);
    const tmp = prev; prev = cur; cur = tmp;
  }
  return {
    SR, N, HOP,
    frames: () => c36.length,
    push(x){
      if (len + x.length > buf.length){ const nb = new Float32Array(Math.max(buf.length*2, len + x.length)); nb.set(buf.subarray(0, len)); buf = nb; }
      buf.set(x, len); len += x.length;
      let o = 0;
      while (o + N <= len){ frame(o); o += HOP; }
      buf.copyWithin(0, o, len); len -= o;
    },
    finish(){
      const T = c36.length;
      if (!T) throw new Error('Not enough audio to analyze.');
      // tuning: which third-of-a-semitone offset holds the most energy (handles recordings not at A440)
      const tot = [0, 0, 0];
      for (let t = 0; t < T; t++) for (let i = 0; i < 36; i++) tot[i % 3] += c36[t][i];
      const o = tot.indexOf(Math.max(...tot)), shift = o === 2 ? -1 : o;
      const raw = new Float32Array(T*12);
      for (let t = 0; t < T; t++) for (let p = 0; p < 12; p++){
        const c = 3*p + shift, r = c36[t];
        raw[t*12+p] = r[(c+36)%36] + 0.5*(r[(c+35)%36] + r[(c+37)%36]);
      }
      // light temporal smoothing, then unit-normalize each frame
      const chroma = new Float32Array(T*12), v = new Float64Array(12);
      for (let t = 0; t < T; t++){
        const a = Math.max(0, t-1), b = Math.min(T-1, t+1);
        for (let p = 0; p < 12; p++) v[p] = raw[a*12+p] + 2*raw[t*12+p] + raw[b*12+p];
        normalize(v);
        for (let p = 0; p < 12; p++) chroma[t*12+p] = v[p];
      }
      return {T, chroma, flux: Float32Array.from(flux), rms: Float32Array.from(rms), N, HOP, SR, hopSec: HOP/SR, tuningCents: shift*33};
    }
  };
}

function features(x, SR, onProg){
  const fs = FeatureStream(SR), CH = 1 << 16;
  for (let i = 0; i < x.length; i += CH){ fs.push(x.subarray(i, i + CH)); if (onProg) onProg(i / x.length); }
  return fs.finish();
}

// Beat tracking with a known tempo (dynamic programming, after Ellis 2007): picks a beat
// sequence that lands on strong onsets while keeping each gap close to the tempo's beat length,
// so it can follow small drifts in a live-feeling recording. Returns beat frame indices.
function beatGrid(flux, hopSec, bpm){
  const T = flux.length, P = 60 / bpm / hopSec;
  if (!(P > 1.5) || T < 4*P) return null;
  const W = Math.max(1, Math.round(0.5/hopSec)), cs = new Float64Array(T+1);
  for (let t = 0; t < T; t++) cs[t+1] = cs[t] + flux[t];
  const o = new Float64Array(T); let ss = 0;
  for (let t = 0; t < T; t++){ const a = Math.max(0, t-W), b = Math.min(T, t+W+1); o[t] = Math.max(0, flux[t] - (cs[b]-cs[a])/(b-a)); ss += o[t]*o[t]; }
  const sd = Math.sqrt(ss/T) || 1; for (let t = 0; t < T; t++) o[t] /= sd;
  const lo = Math.max(1, Math.floor(P*0.8)), hi = Math.ceil(P*1.25), ALPHA = 30;
  const sc = new Float64Array(T), bk = new Int32Array(T).fill(-1);
  for (let t = 0; t < T; t++){
    let m = 0, a = -1;
    for (let d = lo; d <= hi && t-d >= 0; d++){ const lr = Math.log(d/P); const v = sc[t-d] - ALPHA*lr*lr; if (v > m){ m = v; a = t-d; } }
    sc[t] = o[t] + m; bk[t] = a;
  }
  let t = T-1; for (let u = Math.max(0, T-hi); u < T; u++) if (sc[u] > sc[t]) t = u;
  const beats = []; while (t >= 0){ beats.push(t); t = bk[t]; }
  beats.reverse();
  while (beats[0] - P >= 0) beats.unshift(Math.round(beats[0] - P));                 // extend to the start
  while (beats[beats.length-1] + P < T) beats.push(Math.round(beats[beats.length-1] + P));   // and the end
  return {beats, P};
}

// Forced alignment: split the frames into the known chord order to maximize the total
// chord-template match. opts.anchors = {eventIndex: time in this audio's timeline} pins chords
// whose time is already known (synced lyrics, your own taps); the song is then aligned piece by
// piece between those pins, so only the chords in between are searched for.
// Repeated identical chords are aligned as one block, then split evenly and snapped to strums.
let LAMBDA = 1.0, BARPEN = 0.7;   // BARPEN: preference for chord lengths in whole half-bars (when tempo is known)            // chord-length prior strength (stops chords being crammed together)
function align(F, names, onProg, shapes, opts){
  opts = opts || {};
  CAPO = +opts.capo || 0;
  const BPB = +opts.beatsPerBar || 4;               // beats in a bar (time signature)
  const {T, chroma, flux, rms, N, HOP, SR, hopSec} = F;
  const sorted = Array.from(rms).sort((a, b) => a - b);
  const med = sorted[sorted.length >> 1] || 0;
  const silent = new Uint8Array(T);
  for (let t = 0; t < T; t++) silent[t] = rms[t] < 0.1*med ? 1 : 0;

  // chords with the same notes (E and its E* voicing) share one class
  const base = nm => nm.replace(/\*+$/, '');
  const uniq = [...new Set(names.map(base))], C = uniq.length;
  const tpl0 = uniq.map(nm => shapeTemplate(nm, shapes && shapes[nm]));

  // key search: if the recording isn't in the key the sheet implies (different capo or tuning),
  // shift every chord template by the best-matching number of semitones
  const rot = (v, k) => { const r = new Float64Array(12); for (let p = 0; p < 12; p++) r[(p+k)%12] = v[p]; return r; };
  let transpose = 0, bestS = -1, s0 = 0;
  for (let k = 0; k < 12; k++){
    const tp = tpl0.map(v => rot(v, k)); let S = 0;
    for (let t = 0; t < T; t++){ if (silent[t]) continue;
      let m = 0; for (let c = 0; c < C; c++){ let v = 0; for (let p = 0; p < 12; p++) v += chroma[t*12+p]*tp[c][p]; if (v > m) m = v; }
      S += m; }
    if (k === 0) s0 = S;
    if (S > bestS){ bestS = S; transpose = k; }
  }
  if (bestS < s0*1.03) transpose = 0;                       // only shift when clearly better
  const tpls = tpl0.map(v => rot(v, transpose));

  // per-frame log-probability of each chord (softmax over template matches, plus a "none" class
  // for silence / material not in the sheet), as prefix sums
  const pref = {}, prob = {};
  uniq.forEach(nm => { pref[nm] = new Float64Array(T+1); prob[nm] = new Float64Array(T+1); });
  names.forEach(nm => { pref[nm] = pref[base(nm)]; prob[nm] = prob[base(nm)]; });
  const NP = new Float64Array(T+1), sc = new Float64Array(C+1);
  for (let t = 0; t < T; t++){
    for (let c = 0; c < C; c++){
      let v = 0; for (let p = 0; p < 12; p++) v += chroma[t*12+p]*tpls[c][p];
      sc[c] = silent[t] ? 0 : v;
    }
    sc[C] = silent[t] ? 1 : NONE_SIM;
    let mx = -1e9; for (let c = 0; c <= C; c++) if (KAPPA*sc[c] > mx) mx = KAPPA*sc[c];
    let z = 0; for (let c = 0; c <= C; c++) z += Math.exp(KAPPA*sc[c] - mx);
    const lz = mx + Math.log(z);
    for (let c = 0; c < C; c++){
      const lp = KAPPA*sc[c] - lz;
      pref[uniq[c]][t+1] = pref[uniq[c]][t] + lp;
      prob[uniq[c]][t+1] = prob[uniq[c]][t] + Math.exp(lp);
    }
    NP[t+1] = NP[t] + (KAPPA*sc[C] - lz);
  }

  // strum strength at each frame (0..1, relative to the surrounding ~6 s)
  const W6 = Math.round(3/hopSec), on = new Float64Array(T+1);
  for (let t = 1; t < T; t++){
    if (flux[t] < flux[t-1] || (t+1 < T && flux[t] < flux[t+1])) continue;
    let mx = 0; for (let u = Math.max(0, t-W6); u <= Math.min(T-1, t+W6); u++) if (flux[u] > mx) mx = flux[u];
    on[t] = mx ? flux[t]/mx : 0;
  }
  const snap = s => {
    let best = s, bv = -1;
    for (let f = Math.max(1, s-3); f <= Math.min(T-1, s+3); f++){ const v = flux[f]*(1 - 0.08*Math.abs(f-s)); if (v > bv){ bv = v; best = f; } }
    return best;
  };
  const toTime = s => Math.max(0, Math.round(((s + 0.4)*HOP + N/2) / SR * 1000) / 1000);   // +0.4 frame: calibrated on synthetic strums
  const frameOf = tau => Math.max(0, Math.min(T, Math.round(tau*SR/HOP - N/(2*HOP) - 0.4)));
  const minPer = Math.max(1, Math.round(0.35/hopSec)), maxPer = Math.round(20/hopSec);
  const NEG = -1e300, M = names.length;

  // anchors: i -> number (hard pin, e.g. your tap) or {t, lo, hi} (soft pin: the chord must start
  // within [t+lo, t+hi], e.g. a lyric-timed chord, where the band may change before the singer)
  const anchors = opts.anchors || {}, prior = opts.prior, barCell = opts.barCell || [];
  const runs = [];
  for (let i = 0; i < M; i++){
    const r = runs[runs.length-1];
    if (r && r.name === names[i] && anchors[i] == null && !!barCell[i] === r.bar) r.n++; else runs.push({name:names[i], from:i, n:1, bar: !!barCell[i]});
  }
  const K = runs.length;
  let active = 0; for (let t = 0; t < T; t++) if (!silent[t]) active++;
  const muG = Math.max(minPer, active / M);
  runs.forEach(r => {
    const a = anchors[r.from];
    if (a != null){
      const A = typeof a === 'number' ? {t:a, lo:0, hi:0} : a;
      r.hard = typeof a === 'number' || (A.lo === 0 && A.hi === 0); r.t = A.t;
      r.wlo = frameOf(A.t + A.lo); r.whi = Math.max(r.wlo, frameOf(A.t + A.hi));
    }
    // expected length: from the prior timings (synced lyrics) when given, else the song average
    let exp = muG * r.n;
    if (prior){ const e1 = r.from + r.n, ta = prior[r.from], tb = e1 < M ? prior[e1] : null;
      if (ta != null && tb != null && tb > ta) exp = Math.max(minPer, (tb - ta) / hopSec); }
    r.exp = exp;
  });

  // with a known tempo, chord changes (other than your exact taps) may only happen on beats
  const grid = opts.bpm ? beatGrid(flux, hopSec, opts.bpm) : null;
  let onBeat = null, nearestBeat = null;
  if (grid){
    onBeat = new Uint8Array(T+1); grid.beats.forEach(b => { if (b >= 0 && b <= T) onBeat[b] = 1; });
    nearestBeat = new Int32Array(T+1);
    for (let t = 0, j = 0; t <= T; t++){
      while (j+1 < grid.beats.length && Math.abs(grid.beats[j+1] - t) <= Math.abs(grid.beats[j] - t)) j++;
      nearestBeat[t] = Math.max(0, Math.min(T, grid.beats[j]));
    }
    runs.forEach(r => {                                    // make sure every soft window holds a beat
      if (r.wlo == null || r.hard) return;
      let ok = false; for (let f = r.wlo; f <= r.whi; f++) if (onBeat[f]){ ok = true; break; }
      if (!ok){ const b = nearestBeat[Math.round((r.wlo + r.whi)/2)]; r.wlo = Math.min(r.wlo, b); r.whi = Math.max(r.whi, b); }
    });
  }
  const bonus = grid ? 0 : BETA;

  let prevRow = Float64Array.from(NP);                    // anything not in the sheet before the first chord
  const back = [];
  for (let k = 0; k < K; k++){
    const r = runs[k], P = pref[r.name];
    const lo = Math.max(1, Math.min(minPer*r.n, Math.round(r.exp*0.4)));
    const hi = Math.max(maxPer*r.n, Math.round(r.exp*2.5));
    const pen = new Float64Array(hi+1);
    for (let d = 1; d <= hi; d++){
      const lr = Math.log(d / r.exp); pen[d] = LAMBDA*lr*lr;
      if (grid && r.bar){
        // a bar-notated cell ("| Dmaj7 |") is one 4-beat bar: strongly prefer exactly n bars
        const bars = d / (BPB*grid.P), lb = Math.log(d / (BPB*grid.P*r.n));
        pen[d] = 3*Math.abs(bars - Math.round(bars)) + 4*lb*lb;
      } else if (grid){ const hb = d / (2*grid.P*r.n); pen[d] += BARPEN * 2*Math.abs(hb - Math.round(hb)); }
    }
    const row = new Float64Array(T+1).fill(NEG), bk = new Int32Array(T+1).fill(-1);
    const sLo = r.wlo != null ? r.wlo : 0, sHi = r.whi != null ? r.whi : T;
    for (let s = sLo; s <= sHi; s++){
      const v = prevRow[s]; if (v === NEG) continue;
      if (onBeat && !r.hard && !onBeat[s] && s !== 0) continue;
      const b0 = v - P[s] + bonus*on[s], tMax = Math.min(T, s + hi);
      for (let t = s + lo; t <= tMax; t++){
        const sc2 = b0 + P[t] - pen[t - s];
        if (sc2 > row[t]){ row[t] = sc2; bk[t] = s; }
      }
    }
    back.push(bk); prevRow = row;
    if (onProg && k % 4 === 0) onProg((k+1)/K);
  }
  let end = -1, bv = NEG;
  for (let t = 0; t <= T; t++){ if (prevRow[t] === NEG) continue; const v = prevRow[t] + NP[T] - NP[t]; if (v > bv){ bv = v; end = t; } }

  const times = new Array(M), conf = new Array(M);
  if (end < 0){                                            // pins couldn't all be satisfied: keep the prior
    for (let i = 0; i < M; i++){ times[i] = prior && prior[i] != null ? prior[i] : 0; conf[i] = 0; }
  } else {
    const starts = new Array(K);
    for (let k = K-1, t = end; k >= 0; k--){ starts[k] = back[k][t]; t = starts[k]; }
    for (let k = 0; k < K; k++){
      const r = runs[k], s = starts[k], e = k+1 < K ? starts[k+1] : end;
      const c = (prob[r.name][e] - prob[r.name][s]) / Math.max(1, e - s);
      for (let j = 0; j < r.n; j++){
        const i = r.from + j;
        if (j === 0 && r.hard) times[i] = Math.round(r.t*1000)/1000;
        else {
          // bar cells are laid out one bar each from the run's start (the last one rings on, e.g.
          // through a count-in); otherwise repeated chords split the run evenly
          const barwise = grid && r.bar && s + r.n*BPB*grid.P <= e + 2*grid.P;
          let f = Math.round(s + j*(barwise ? BPB*grid.P : (e - s)/r.n));
          f = grid ? (j === 0 ? s : nearestBeat[Math.min(T, f)]) : snap(f);
          if (j === 0 && r.wlo != null) f = Math.max(r.wlo, Math.min(r.whi, f));
          times[i] = toTime(f);
        }
        conf[i] = Math.round(c*100)/100;
      }
    }
  }
  for (let i = 1; i < M; i++) if (times[i] <= times[i-1]) times[i] = Math.round((times[i-1] + 0.05)*1000)/1000;
  return {times, conf, tuningCents: F.tuningCents, transpose: transpose > 6 ? transpose - 12 : transpose, beats: grid ? grid.beats.length : 0};
}

if (typeof window === 'undefined' && typeof self !== 'undefined' && typeof self.postMessage === 'function'){
  let stream = null, cached = null;                 // cached = features of the last analysis (no audio)
  const post = (stage, p) => self.postMessage({type:'progress', stage, p});
  const finish = (d) => {
    const r = align(cached, d.names, p => post('Aligning chords', p), d.shapes, {anchors: d.anchors, prior: d.prior, bpm: d.bpm, barCell: d.barCell, capo: d.capo, beatsPerBar: d.beatsPerBar});
    if (d.wantFeatures) r.features = cached;
    self.postMessage(Object.assign({type:'done'}, r));
  };
  self.onmessage = e => {
    const d = e.data;
    try {
      if (d.type === 'streamStart') stream = FeatureStream(d.SR);           // microphone mode
      else if (d.type === 'chunk'){ if (stream) stream.push(d.x); }
      else if (d.type === 'streamEnd'){ cached = stream.finish(); stream = null; d.wantFeatures = true; finish(d); }
      else if (d.type === 'load'){ cached = d.F; }
      else if (d.type === 'realign'){ if (!cached) throw new Error('nothing analyzed yet'); finish(d); }
      else { cached = features(d.x, d.SR, p => post('Analyzing audio', p)); d.wantFeatures = true; finish(d); }   // audio file
    } catch (err){ self.postMessage({type:'error', message: String(err && err.message || err)}); }
  };
}
