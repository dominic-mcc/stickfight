import { Random } from '../core/Random.js';

/**
 * Low-level synthesis toolkit. Pure Web Audio, no game knowledge.
 *
 * Everything here is built around one constraint: there are no audio files, so
 * every texture — wood, cloth, dirt, monster throat, reverb tail — has to be
 * manufactured from oscillators and noise. The helpers below are the vocabulary
 * the sound bank writes in.
 */

const NOISE_SECONDS = 2.0;
const noiseRng = new Random(0x51ce);

/* -------------------------------------------------------------------------- */
/* noise                                                                       */
/* -------------------------------------------------------------------------- */

function fillWhite(d) {
  for (let i = 0; i < d.length; i++) d[i] = noiseRng.range(-1, 1);
}

/** Paul Kellet's economy pink filter — ~ -3dB/oct, the "natural" noise colour. */
function fillPink(d) {
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < d.length; i++) {
    const w = noiseRng.range(-1, 1);
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520;
    b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.0168980;
    d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.28;
    b6 = w * 0.115926;
  }
}

/** Integrated white — heavy low end, the body of thumps and distant rumble. */
function fillBrown(d) {
  let last = 0;
  for (let i = 0; i < d.length; i++) {
    last = (last + 0.02 * noiseRng.range(-1, 1)) / 1.02;
    d[i] = last * 3.5;
  }
}

/**
 * Band-limited random control signal, normalised to ±1.
 *
 * White noise through a lowpass loses almost all of its amplitude (a 70Hz
 * lowpass on 24kHz of white noise keeps about 5% of the RMS), which makes
 * "depth in cents" a lie — you ask for 30 cents of jitter and get 1.6. This
 * buffer is generated at control rate and normalised instead, so a modulation
 * depth means what it says. One new random target every 256 samples, smoothed
 * with a cosine ramp: ~187Hz at playbackRate 1, and useful down to 20Hz.
 */
function fillControlNoise(d) {
  const STEP = 256;
  let prev = noiseRng.range(-1, 1);
  let next = noiseRng.range(-1, 1);
  let max = 0;
  for (let i = 0; i < d.length; i++) {
    const k = i % STEP;
    if (k === 0 && i > 0) { prev = next; next = noiseRng.range(-1, 1); }
    const u = 0.5 - 0.5 * Math.cos(Math.PI * (k / STEP));
    d[i] = prev + (next - prev) * u;
    const a = Math.abs(d[i]);
    if (a > max) max = a;
  }
  if (max > 0) for (let i = 0; i < d.length; i++) d[i] /= max;
}

/**
 * Noise buffers are generated once per context and shared by every voice.
 * Two channels of *decorrelated* noise matter more than they look: mono noise
 * played through a panner collapses to a point, stereo noise keeps width.
 */
export function getNoise(ac, kind = 'white') {
  let cache = ac.__noiseCache;
  if (!cache) cache = ac.__noiseCache = new Map();
  let buf = cache.get(kind);
  if (buf) return buf;

  const len = Math.floor(ac.sampleRate * NOISE_SECONDS);
  buf = ac.createBuffer(2, len, ac.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    if (kind === 'pink') fillPink(d);
    else if (kind === 'brown') fillBrown(d);
    else if (kind === 'control') fillControlNoise(d);
    else fillWhite(d);
  }
  cache.set(kind, buf);
  return buf;
}

/**
 * A looping noise source started at a random offset. The random offset is the
 * cheapest variation trick there is: the same "sound" never draws the same
 * samples twice, so machine-gun repeats stop phasing into an obvious loop.
 */
export function noiseSource(ac, kind, rng, rate = 1) {
  const s = ac.createBufferSource();
  s.buffer = getNoise(ac, kind);
  s.loop = true;
  s.playbackRate.value = rate;
  s.__offset = rng ? rng.range(0, NOISE_SECONDS * 0.9) : 0;
  return s;
}

/** Start a source created by noiseSource() at its randomized read offset. */
export function startNoise(s, t) {
  s.start(t, s.__offset ?? 0);
}

/* -------------------------------------------------------------------------- */
/* nodes                                                                       */
/* -------------------------------------------------------------------------- */

export function gain(ac, v = 1) {
  const g = ac.createGain();
  g.gain.value = v;
  return g;
}

export function biquad(ac, type, freq, q = 1, gainDb = 0) {
  const f = ac.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  if (gainDb) f.gain.value = gainDb;
  return f;
}

export function osc(ac, type, freq, detuneCents = 0) {
  const o = ac.createOscillator();
  o.type = type;
  o.frequency.value = freq;
  if (detuneCents) o.detune.value = detuneCents;
  return o;
}

export function stereoPan(ac, v = 0) {
  const p = ac.createStereoPanner();
  p.pan.value = v;
  return p;
}

/* -------------------------------------------------------------------------- */
/* voice source                                                                */
/* -------------------------------------------------------------------------- */

const glottalCache = new WeakMap();

/**
 * A glottal source, not a synth waveform.
 *
 * This is the single biggest reason formant synthesis reads as "synthesized
 * throat": a sawtooth is a mathematically perfect ramp with a 1/n spectrum and
 * every harmonic in phase, and no larynx has ever produced one. A real voice is
 * a *pulse train* — the folds slam shut, and the sharp discontinuity at closure
 * is what excites the vocal tract. The spectrum that comes out has a 1/n² tilt
 * with a broad low-frequency lobe, not a flat ramp.
 *
 * Built here as a Rosenberg glottal-flow pulse, differentiated (lip radiation
 * is a first derivative), then Fourier-analysed into a PeriodicWave. Cached per
 * context per shape, so the cost is paid once.
 *
 * `oq` is the open quotient — the fraction of the cycle the folds are apart.
 * Low (0.4) is pressed and buzzy: shouting, growling. High (0.75) is breathy
 * and relaxed. `sq` is the speed quotient, opening time over closing time; a
 * high value means a faster slam and therefore more high harmonics.
 */
export function glottalWave(ac, oq = 0.58, sq = 2.8) {
  let m = glottalCache.get(ac);
  if (!m) glottalCache.set(ac, m = new Map());
  const key = `${oq.toFixed(2)}_${sq.toFixed(2)}`;
  const hit = m.get(key);
  if (hit) return hit;

  const N = 512, H = 44;
  const open = clamp(oq, 0.2, 0.9);
  const T1 = Math.max(2, Math.round(N * open * sq / (1 + sq)));
  const T2 = Math.max(2, Math.round(N * open / (1 + sq)));
  const g = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    if (i < T1) g[i] = 0.5 * (1 - Math.cos(Math.PI * i / T1));
    else if (i < T1 + T2) g[i] = Math.cos((Math.PI * (i - T1)) / (2 * T2));
    else g[i] = 0;
  }
  // lip radiation ≈ d/dt: this is what puts the closure spike in the waveform
  const d = new Float64Array(N);
  for (let i = 0; i < N; i++) d[i] = g[i] - g[(i - 1 + N) % N];

  const real = new Float32Array(H + 1);
  const imag = new Float32Array(H + 1);
  for (let k = 1; k <= H; k++) {
    let re = 0, im = 0;
    for (let i = 0; i < N; i++) {
      const a = (-2 * Math.PI * k * i) / N;
      re += d[i] * Math.cos(a);
      im += d[i] * Math.sin(a);
    }
    // Source tilt. The differentiated pulse on its own is close to an impulse
    // train — a near-flat spectrum, which measured a 5.3kHz centroid on the
    // small monsters and read as fizz rather than voice. Real glottal flow
    // rolls off; this restores roughly -12dB/octave above the sixth harmonic,
    // which is where the tilt of an actual larynx sits.
    const tilt = 1 / (1 + Math.pow(k / 6, 1.35));
    real[k] = (re * 2 * tilt) / N;
    imag[k] = (im * 2 * tilt) / N;
  }
  const w = ac.createPeriodicWave(real, imag, { disableNormalization: false });
  m.set(key, w);
  return w;
}

/** Oscillator running a glottal pulse wave. */
export function voiceOsc(ac, freq, oq, sq) {
  const o = ac.createOscillator();
  o.setPeriodicWave(glottalWave(ac, oq, sq));
  o.frequency.value = freq;
  return o;
}

/**
 * Band-limited random modulation of a param — jitter and shimmer.
 *
 * A voice's pitch is never steady. Cycle-to-cycle variation of 0.3–1% is normal
 * speech; 2–4% is what the ear calls rough, growly, inhuman. A sine LFO cannot
 * produce it — vibrato is periodic and reads as *musical*, jitter is stochastic
 * and reads as *alive*. `depth` is in the param's own units.
 */
export function jitter(ac, param, { depth, rate = 0.42, t, stopAt, rng }) {
  const s = noiseSource(ac, 'control', rng, rate);
  const g = gain(ac, depth);
  s.connect(g).connect(param);
  s.start(t, s.__offset);
  s.stop(stopAt);
  return s;
}

/** Connect a list of nodes head-to-tail; returns the tail. */
export function chain(...nodes) {
  for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);
  return nodes[nodes.length - 1];
}

/* -------------------------------------------------------------------------- */
/* shaping                                                                     */
/* -------------------------------------------------------------------------- */

const curveCache = new Map();

/**
 * Asymmetric-ish soft clip. Distortion on a sub thump isn't a stylistic choice:
 * laptop speakers can't reproduce 45Hz at all, so the harmonics the clipper adds
 * are the only reason a heavy hit reads as "heavy" outside of headphones.
 */
export function saturationCurve(drive = 3, n = 2048) {
  const key = `s${drive.toFixed(2)}`;
  let c = curveCache.get(key);
  if (c) return c;
  c = new Float32Array(n);
  const norm = Math.tanh(drive);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    c[i] = Math.tanh(x * drive) / norm;
  }
  curveCache.set(key, c);
  return c;
}

/** Harder, more "broken speaker" character — for monster growls and wood cracks. */
export function distortionCurve(amount = 20, n = 2048) {
  const key = `d${amount.toFixed(2)}`;
  let c = curveCache.get(key);
  if (c) return c;
  c = new Float32Array(n);
  const k = amount;
  const deg = Math.PI / 180;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    c[i] = ((3 + k) * x * 20 * deg) / (Math.PI + k * Math.abs(x));
  }
  curveCache.set(key, c);
  return c;
}

/**
 * Zero-latency safety ceiling.
 *
 * A DynamicsCompressor cannot be a true brickwall: even at ratio 20 with a 1ms
 * attack, the first millisecond of a sharp transient goes straight through.
 * Measured offline, twelve loud sounds inside 120ms pushed the master to 1.12
 * and clipped 65 samples. A waveshaper has no attack time at all, so this is
 * the only stage that can actually guarantee the ceiling.
 *
 * Linear below `threshold` (so nothing normal is touched), tanh above it,
 * asymptotic to 1.0. At 0.75 the curve is transparent for every single sound in
 * the bank and only engages when several stack.
 */
export function limitCurve(threshold = 0.75, n = 4096) {
  const key = `l${threshold.toFixed(3)}`;
  let c = curveCache.get(key);
  if (c) return c;
  c = new Float32Array(n);
  const span = 1 - threshold;
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    const a = Math.abs(x);
    const y = a <= threshold ? a : threshold + span * Math.tanh((a - threshold) / span);
    c[i] = Math.sign(x) * y;
  }
  curveCache.set(key, c);
  return c;
}

export function shaper(ac, curve, oversample = '2x') {
  const w = ac.createWaveShaper();
  w.curve = curve;
  w.oversample = oversample;
  return w;
}

/* -------------------------------------------------------------------------- */
/* envelopes                                                                   */
/* -------------------------------------------------------------------------- */

const FLOOR = 1e-4;

/**
 * Percussive envelope: exponential up, exponential down. Exponential rather than
 * linear because ears hear amplitude logarithmically — a linear decay sounds
 * like it hangs then cuts, an exponential one sounds like a real object.
 * Returns the time the envelope is finished.
 */
export function perc(param, t, peak, attack = 0.002, decay = 0.12) {
  const p = Math.max(peak, FLOOR * 2);
  param.cancelScheduledValues(t);
  param.setValueAtTime(FLOOR, t);
  param.exponentialRampToValueAtTime(p, t + attack);
  param.exponentialRampToValueAtTime(FLOOR, t + attack + decay);
  param.setValueAtTime(0, t + attack + decay + 0.002);
  return t + attack + decay + 0.002;
}

/** Full ADSR with an explicit hold time. Returns the release-finished time. */
export function adsr(param, t, { a = 0.01, d = 0.09, s = 0.55, hold = 0.1, r = 0.2, peak = 1 } = {}) {
  const pk = Math.max(peak, FLOOR * 2);
  const sus = Math.max(pk * s, FLOOR * 2);
  param.cancelScheduledValues(t);
  param.setValueAtTime(FLOOR, t);
  param.exponentialRampToValueAtTime(pk, t + a);
  param.exponentialRampToValueAtTime(sus, t + a + d);
  const rel = t + a + d + hold;
  param.setValueAtTime(sus, rel);
  param.exponentialRampToValueAtTime(FLOOR, rel + r);
  param.setValueAtTime(0, rel + r + 0.002);
  return rel + r + 0.002;
}

/** Exponential parameter sweep, clamped away from zero so ramps stay legal. */
export function sweep(param, t, from, to, dur, exp = true) {
  const a = Math.max(Math.abs(from), FLOOR) * Math.sign(from || 1);
  const b = Math.max(Math.abs(to), FLOOR) * Math.sign(to || 1);
  param.cancelScheduledValues(t);
  param.setValueAtTime(a, t);
  if (exp && a > 0 && b > 0) param.exponentialRampToValueAtTime(b, t + dur);
  else param.linearRampToValueAtTime(b, t + dur);
  return t + dur;
}

/** Three-point sweep — up then down. The shape of anything that passes you by. */
export function arcSweep(param, t, from, mid, to, dur) {
  const up = dur * 0.42;
  sweep(param, t, from, mid, up);
  param.exponentialRampToValueAtTime(Math.max(to, FLOOR), t + dur);
  return t + dur;
}

/* -------------------------------------------------------------------------- */
/* modulation                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Attach an LFO to a param. Returns the oscillator so the caller can stop it.
 * `depth` is in the param's own units (cents for detune, Hz for frequency).
 */
export function lfo(ac, param, rate, depth, t, stopAt, type = 'sine') {
  const o = osc(ac, type, rate);
  const g = gain(ac, depth);
  o.connect(g).connect(param);
  o.start(t);
  o.stop(stopAt);
  return { osc: o, gain: g };
}

/* -------------------------------------------------------------------------- */
/* reverb                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Procedural impulse response.
 *
 * The two things that stop a synthetic IR from sounding like a noise burst:
 *  1. a handful of discrete early reflections in the first ~70ms, decorrelated
 *     per channel — that's what the ear reads as "room size";
 *  2. a lowpass whose cutoff falls as the tail decays, so high frequencies die
 *     first exactly as air absorption makes them.
 */
export function makeImpulseResponse(ac, {
  seconds = 2.1, decay = 2.6, preDelay = 0.011, damping = 0.62, seed = 0x1e7,
} = {}) {
  const sr = ac.sampleRate;
  const len = Math.max(1, Math.floor(sr * seconds));
  const pd = Math.floor(preDelay * sr);
  const buf = ac.createBuffer(2, len, sr);
  const rng = new Random(seed);

  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    const span = Math.max(1, len - pd);
    for (let i = pd; i < len; i++) {
      const t = (i - pd) / span;
      const cut = 0.62 - damping * 0.5 * t;
      lp += cut * (rng.range(-1, 1) - lp);
      d[i] = lp * Math.pow(1 - t, decay);
    }
    const taps = 11;
    for (let k = 0; k < taps; k++) {
      const idx = pd + Math.floor(rng.range(0.003, 0.072) * sr);
      if (idx < len) d[idx] += rng.sign() * rng.range(0.22, 0.68) * (1 - k / taps);
    }
  }
  return buf;
}

/* -------------------------------------------------------------------------- */
/* misc maths                                                                  */
/* -------------------------------------------------------------------------- */

export const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;

export function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0 || 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Stable string hash — lets an unknown monster kind still get a consistent voice. */
export function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0);
}
