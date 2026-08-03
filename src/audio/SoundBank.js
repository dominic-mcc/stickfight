import {
  noiseSource, gain, biquad, osc, stereoPan, chain,
  saturationCurve, distortionCurve, shaper, perc, adsr, sweep, arcSweep, lfo,
  mtof, clamp, lerp, hashString, voiceOsc, jitter,
} from './Synth.js';

/**
 * The sound design. Every entry renders a short graph of oscillators, noise and
 * filters into the voice's output node and returns how long it will ring for.
 *
 * The rule that keeps procedural audio from sounding cheap is applied
 * everywhere below: nothing is a constant. Pitch, filter Q, decay length, noise
 * read offset and stereo placement all get a random nudge on every trigger, so
 * a hundred hits in a row are a hundred slightly different hits. Where a value
 * is deliberately *not* randomized (the sub thump's fundamental, UI clicks) it's
 * because identity matters more than variety there.
 *
 * Voice facade passed to every renderer:
 *   g = { ac, out, send(node, amount), rng, t }
 */

/* -------------------------------------------------------------------------- */
/* shared building blocks                                                      */
/* -------------------------------------------------------------------------- */

/**
 * Filtered-noise air movement. The frequency arc (low -> high -> low) is the
 * whole illusion: it's the spectral signature of something passing the ear, and
 * it reads as speed far more strongly than volume does.
 */
function airWhoosh(g, { t, dur, low, peak, q, level, kind = 'white', pan = 0 }) {
  const { ac, rng } = g;
  const src = noiseSource(ac, kind, rng, rng.range(0.9, 1.12));
  const bp = biquad(ac, 'bandpass', low, q);
  const hp = biquad(ac, 'highpass', low * 0.55, 0.7);
  const amp = gain(ac, 0);
  const pn = stereoPan(ac, pan);

  chain(src, bp, hp, amp, pn).connect(g.out);
  arcSweep(bp.frequency, t, low, peak, low * 0.72, dur);
  // Q opens as the swing peaks — tighter band = more "cutting through air"
  sweep(bp.Q, t, q * 0.7, q * 1.6, dur * 0.5);

  // Slightly slower attack than you'd think: an instant whoosh sounds like a
  // click. The ramp is the wind-up.
  amp.gain.setValueAtTime(1e-4, t);
  amp.gain.exponentialRampToValueAtTime(level, t + dur * 0.46);
  amp.gain.exponentialRampToValueAtTime(1e-4, t + dur);
  amp.gain.setValueAtTime(0, t + dur + 0.005);

  src.start(t, src.__offset);
  src.stop(t + dur + 0.02);
  return { end: t + dur + 0.02, tail: amp };
}

/** Short pitched "knock" — the pitched part of any impact with a body. */
function knock(g, { t, freq, drop, decay, level, wave = 'triangle', drive = 2.2 }) {
  const { ac } = g;
  const o = osc(ac, wave, freq);
  const sh = shaper(ac, saturationCurve(drive));
  const amp = gain(ac, 0);
  chain(o, sh, amp).connect(g.out);
  sweep(o.frequency, t, freq, freq * drop, decay * 0.75);
  perc(amp.gain, t, level, 0.0012, decay);
  o.start(t);
  o.stop(t + decay + 0.05);
  return t + decay + 0.05;
}

/** Resonant wood body: two narrow bandpasses ringing on a noise transient. */
function woodBody(g, { t, f1, f2, q, decay, level }) {
  const { ac, rng } = g;
  const src = noiseSource(ac, 'white', rng);
  const sum = gain(ac, 1);
  for (const [f, w] of [[f1, 1], [f2, 0.62]]) {
    const bp = biquad(ac, 'bandpass', f * rng.range(0.94, 1.06), q * rng.range(0.85, 1.2));
    const gg = gain(ac, w);
    chain(src, bp, gg).connect(sum);
  }
  const amp = gain(ac, 0);
  sum.connect(amp).connect(g.out);
  perc(amp.gain, t, level, 0.0015, decay);
  src.start(t, src.__offset);
  src.stop(t + decay + 0.05);
  return { end: t + decay + 0.05, out: amp };
}

/** Bright transient. Every impact needs one or it sounds like it happened next door. */
function transient(g, { t, hp, decay, level }) {
  const { ac, rng } = g;
  const src = noiseSource(ac, 'white', rng);
  const f = biquad(ac, 'highpass', hp, 0.8);
  const amp = gain(ac, 0);
  chain(src, f, amp).connect(g.out);
  perc(amp.gain, t, level, 0.0006, decay);
  src.start(t, src.__offset);
  src.stop(t + decay + 0.03);
  return t + decay + 0.03;
}

/** Sub thump. Saturated on purpose — see saturationCurve()'s note. */
function sub(g, { t, from, to, decay, level }) {
  const { ac } = g;
  const o = osc(ac, 'sine', from);
  const sh = shaper(ac, saturationCurve(2.6));
  const lp = biquad(ac, 'lowpass', 260, 0.8);
  const amp = gain(ac, 0);
  chain(o, sh, lp, amp).connect(g.out);
  sweep(o.frequency, t, from, to, decay * 0.8);
  perc(amp.gain, t, level, 0.004, decay);
  o.start(t);
  o.stop(t + decay + 0.06);
  return t + decay + 0.06;
}

/**
 * Brass-ish voice used by the fanfare and the failure trombone. A sawtooth
 * through a filter that opens *with* the amplitude is the entire trick to
 * synthesized brass — the brightness has to track the breath.
 */
function brassNote(g, { t, freq, dur, level, vibDepth = 14, vibRate = 5.4, glideFrom = 0, wah = 0, dest }) {
  const { ac, rng } = g;
  const o = osc(ac, 'sawtooth', glideFrom || freq);
  const sh = shaper(ac, distortionCurve(6));
  const lp = biquad(ac, 'lowpass', 400, 3.2);
  const bp = biquad(ac, 'bandpass', 780, 1.1);   // brass formant bite
  const amp = gain(ac, 0);
  const mix = gain(ac, 1);

  o.connect(sh);
  sh.connect(lp);
  lp.connect(mix);
  lp.connect(bp);
  bp.connect(mix);            // parallel, so the bite adds without thinning the body
  mix.connect(amp).connect(dest || g.out);

  if (glideFrom) sweep(o.frequency, t, glideFrom, freq, Math.min(0.09, dur * 0.4));
  lfo(ac, o.detune, vibRate * rng.range(0.92, 1.08), vibDepth, t, t + dur + 0.1);

  // filter envelope: snap open on the attack, settle back as the note sustains
  sweep(lp.frequency, t, 420, freq * 6 + 900, 0.055);
  lp.frequency.exponentialRampToValueAtTime(freq * 2.6 + 400, t + dur);
  if (wah > 0) lfo(ac, lp.frequency, 3.1, freq * 2.2 * wah, t, t + dur + 0.1);

  adsr(amp.gain, t, { a: 0.035, d: 0.09, s: 0.78, hold: Math.max(0.02, dur - 0.2), r: 0.14, peak: level });
  o.start(t);
  o.stop(t + dur + 0.3);
  return t + dur + 0.3;
}

/** FM bell — inharmonic ratio, index decaying faster than amplitude. */
function fmBell(g, { t, freq, dur, level, ratio = 3.51, index = 6, dest }) {
  const { ac, rng } = g;
  const car = osc(ac, 'sine', freq);
  const mod = osc(ac, 'sine', freq * ratio * rng.range(0.995, 1.005));
  const idx = gain(ac, 0);
  const amp = gain(ac, 0);
  mod.connect(idx).connect(car.frequency);
  car.connect(amp).connect(dest || g.out);

  perc(idx.gain, t, freq * index, 0.002, dur * 0.28);
  perc(amp.gain, t, level, 0.003, dur);
  car.start(t); mod.start(t);
  car.stop(t + dur + 0.1); mod.stop(t + dur + 0.1);
  return t + dur + 0.1;
}

/**
 * Inharmonic metal. Six partials at irrational-ish ratios, each with its own
 * decay — long for the low ones, short for the high. That decay spread is the
 * difference between "a bell" and "a stack of sine waves": real metal loses its
 * top end first.
 */
const METAL_RATIOS = [1, 2.76, 5.40, 8.93, 11.34, 13.79];
function metalHit(g, { t, freq, dur, level, dest, ratios = METAL_RATIOS }) {
  const { ac, rng } = g;
  const sum = gain(ac, 1);
  sum.connect(dest || g.out);
  for (let i = 0; i < ratios.length; i++) {
    const f = freq * ratios[i] * rng.range(0.985, 1.016);
    const o = osc(ac, 'sine', f);
    const a = gain(ac, 0);
    chain(o, a).connect(sum);
    const d = dur * Math.pow(0.62, i) * rng.range(0.85, 1.2);
    perc(a.gain, t, level * Math.pow(0.72, i), 0.0009, d);
    o.start(t);
    o.stop(t + d + 0.05);
  }
  // strike noise: without it the bell has no hand hitting it
  transient(g, { t, hp: rng.range(3400, 6000), decay: 0.014, level: level * 0.5 });
  return { end: t + dur + 0.1, out: sum };
}

/**
 * A thin wooden clack — the sound of two dry sticks meeting. Two very high-Q
 * bandpasses on a 1.5ms noise burst, nothing else. Short enough that a scatter
 * of them reads as debris rather than as a chord.
 */
function woodClack(g, { t, f, decay = 0.05, level = 0.4, dest }) {
  const { ac, rng } = g;
  const src = noiseSource(ac, 'white', rng);
  const sum = gain(ac, 1);
  for (const [mul, w] of [[1, 1], [1.94, 0.5], [3.31, 0.22]]) {
    const bp = biquad(ac, 'bandpass', f * mul * rng.range(0.95, 1.06), rng.range(14, 26));
    const gg = gain(ac, w);
    chain(src, bp, gg).connect(sum);
  }
  const amp = gain(ac, 0);
  // Three bandpasses at Q 14–26 pass roughly 8% of the noise's energy. Measured
  // offline, a clack authored at level 0.5 was arriving at 0.04 — inaudible
  // under anything. The makeup is not a fudge, it's the filter bank's inverse.
  const makeup = gain(ac, 6);
  chain(sum, amp, makeup).connect(dest || g.out);
  perc(amp.gain, t, level, 0.0008, decay * rng.range(0.8, 1.25));
  src.start(t, src.__offset);
  src.stop(t + decay + 0.06);
  return { end: t + decay + 0.06, out: makeup };
}

/**
 * Dust. Soft-attacked noise whose band collapses downward — the spectral shape
 * of a cloud expanding and settling. Never give this a fast attack; a puff with
 * a transient is a hiss, not a puff.
 */
function dustPuff(g, { t, dur = 0.42, level = 0.3, from = 2600, to = 420, dest }) {
  const { ac, rng } = g;
  const src = noiseSource(ac, 'pink', rng, rng.range(0.9, 1.15));
  const bp = biquad(ac, 'bandpass', from, 0.85);
  const amp = gain(ac, 0);
  chain(src, bp, amp).connect(dest || g.out);
  sweep(bp.frequency, t, from * rng.range(0.85, 1.2), to, dur);
  amp.gain.setValueAtTime(1e-4, t);
  amp.gain.exponentialRampToValueAtTime(level, t + dur * 0.16);
  amp.gain.exponentialRampToValueAtTime(1e-4, t + dur);
  amp.gain.setValueAtTime(0, t + dur + 0.004);
  src.start(t, src.__offset);
  src.stop(t + dur + 0.03);
  return { end: t + dur + 0.05, out: amp };
}

/**
 * Whistle: a sine with a strong pitch trajectory, a breathy noise twin an
 * octave up, and vibrato that deepens toward the end. Cartoon rise/falls live
 * or die on the vibrato — a clean sweep sounds like a test tone.
 */
function whistle(g, { t, from, to, dur, level = 0.22, vib = 22, dest }) {
  const { ac, rng } = g;
  const o = osc(ac, 'sine', from);
  const amp = gain(ac, 0);
  chain(o, amp).connect(dest || g.out);
  sweep(o.frequency, t, from, to, dur);
  const l = osc(ac, 'sine', 5.5 * rng.range(0.85, 1.2));
  const lg = gain(ac, 0);
  l.connect(lg).connect(o.detune);
  lg.gain.setValueAtTime(2, t);
  lg.gain.linearRampToValueAtTime(vib, t + dur);
  l.start(t); l.stop(t + dur + 0.05);
  perc(amp.gain, t, level, dur * 0.14, dur * 0.9);
  o.start(t); o.stop(t + dur + 0.06);

  // breath twin — a real whistle is half air
  const ns = noiseSource(ac, 'white', rng);
  const bp = biquad(ac, 'bandpass', from * 2, 6);
  const na = gain(ac, 0);
  chain(ns, bp, na).connect(dest || g.out);
  sweep(bp.frequency, t, from * 2, to * 2, dur);
  perc(na.gain, t, level * 0.34, dur * 0.2, dur * 0.85);
  ns.start(t, ns.__offset);
  ns.stop(t + dur + 0.05);
  return { end: t + dur + 0.08, out: amp };
}

/** Wet impact: a lowpassed splat with a pitched squelch riding under it. */
function squelch(g, { t, level = 0.4, dur = 0.22, base = 260, dest }) {
  const { ac, rng } = g;
  const ns = noiseSource(ac, 'white', rng, rng.range(0.85, 1.2));
  const lp = biquad(ac, 'lowpass', 2200, 1.6);
  const amp = gain(ac, 0);
  chain(ns, lp, amp).connect(dest || g.out);
  sweep(lp.frequency, t, 3200 * rng.range(0.85, 1.2), 420, dur);
  perc(amp.gain, t, level, 0.0018, dur);
  ns.start(t, ns.__offset);
  ns.stop(t + dur + 0.05);

  const o = osc(ac, 'triangle', base);
  const sh = shaper(ac, saturationCurve(2.2));
  const oa = gain(ac, 0);
  chain(o, sh, oa).connect(dest || g.out);
  sweep(o.frequency, t, base * rng.range(0.9, 1.15), base * 0.32, dur * 0.8);
  perc(oa.gain, t, level * 0.8, 0.003, dur * 0.9);
  o.start(t); o.stop(t + dur + 0.06);
  return { end: t + dur + 0.08, out: amp };
}

/* -------------------------------------------------------------------------- */
/* monster voices                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Formant synthesis on a **glottal source**.
 *
 * Three narrow bandpasses at vowel formants is the classic recipe, and on its
 * own it produces the thing every reviewer calls "synthesized throat". Four
 * things separate this from that, and all four are audible:
 *
 *  1. **Source.** `voiceOsc` runs a differentiated Rosenberg glottal pulse, not
 *     a sawtooth. A saw has a 1/n spectrum with every harmonic in phase; a real
 *     larynx produces a pulse train with a 1/n² tilt and a closure spike. The
 *     `oq` (open quotient) per kind is the difference between a pressed shout
 *     and a breathy wheeze, and it is a property of the *source*, not a filter.
 *  2. **Jitter and shimmer.** Cycle-to-cycle pitch wander of 1.5–4%, stochastic,
 *     not a sine LFO. Vibrato reads as musical; jitter reads as alive. This is
 *     the measurement that separates a voice from an oscillator, and the bank
 *     is tuned against it (see `jit` below, in percent).
 *  3. **F4 and spectral tilt.** Three formants in a vacuum is a vocoder. Real
 *     tracts have a fourth resonance up in the 3–4kHz "singer's formant" region
 *     and a continuous tilt between them, so the bands don't sit on silence.
 *  4. **Aspirated onset.** Breath reaches the mouth before phonation does. A
 *     voice that starts with the fundamental already at full level is a synth
 *     patch being gated.
 *
 * `lvl` compensates for how much energy survives the filter bank. The five
 * monsters that actually exist (src/ai/Kinds.js) get hand-tuned throats; the
 * generic names below them stay so an id from anywhere still lands somewhere.
 *
 *   blob  "Gloop"  — wobbling bag of custard, wide vibrato, heavy tremolo
 *   stilt "Lankin" — tall, thin, nasal; high F2/F3, almost no chest, and a
 *                    nasal anti-formant that hollows out his midrange
 *   runt           — small, fast, squeaky, over-caffeinated, very jittery
 *   baron          — huge, slow, chesty; a subwoofer with opinions
 *   totem          — hollow carved wood; a rigid resonator, not a throat, so he
 *                    gets the *least* jitter of anyone — wood doesn't waver
 */
const KINDS = {
  blob:   { base: 118, oq: 0.74, sq: 1.9, f: [300,  700, 1520], f4: 2900, q: [4.5, 5.5, 7], grit: 6,  vib: 3.0, am: 19, lvl: 1.55, sub: 0.45, jit: 3.4, tilt: -5, nasal: 0 },
  stilt:  { base: 268, oq: 0.66, sq: 3.2, f: [380, 2150, 3250], f4: 3900, q: [10, 14, 15],  grit: 11, vib: 8.4, am: 6,  lvl: 1.1, sub: 0.05, jit: 2.2, tilt: 3,  nasal: 1150 },
  runt:   { base: 392, oq: 0.50, sq: 3.6, f: [560, 2380, 3600], f4: 4300, q: [9, 12, 14],   grit: 14, vib: 11.5, am: 22, lvl: 0.95, sub: 0.0, jit: 4.2, tilt: 5,  nasal: 0 },
  baron:  { base:  74, oq: 0.44, sq: 2.4, f: [270,  820, 1780], f4: 2600, q: [7, 8.5, 9],   grit: 28, vib: 3.2, am: 8,  lvl: 0.8, sub: 1.0, jit: 1.8, tilt: -7, nasal: 0 },
  totem:  { base: 146, oq: 0.62, sq: 2.6, f: [430, 1290, 2560], f4: 3400, q: [16, 19, 21],  grit: 9,  vib: 2.2, am: 4,  lvl: 1.6, sub: 0.35, jit: 0.7, tilt: 1,  nasal: 0 },

  grunt:  { base: 196, oq: 0.58, sq: 2.8, f: [520, 1180, 2450], f4: 3300, q: [7, 9, 11],   grit: 12, vib: 5.4, am: 0,  lvl: 1.0, sub: 0.25, jit: 2.4, tilt: 0, nasal: 0 },
  brute:  { base:  84, oq: 0.46, sq: 2.3, f: [300,  880, 1900], f4: 2700, q: [8, 9, 9],    grit: 26, vib: 3.6, am: 9,  lvl: 0.85, sub: 0.9, jit: 2.0, tilt: -6, nasal: 0 },
  runner: { base: 332, oq: 0.64, sq: 3.1, f: [420, 2050, 3150], f4: 3800, q: [9, 13, 13],  grit: 10, vib: 9.2, am: 0,  lvl: 1.05, sub: 0.0, jit: 3.0, tilt: 4, nasal: 0 },
  spiker: { base: 244, oq: 0.54, sq: 3.0, f: [700, 1520, 3350], f4: 4000, q: [12, 15, 16], grit: 18, vib: 6.6, am: 24, lvl: 1.7, sub: 0.1, jit: 3.2, tilt: 2, nasal: 900 },
  flyer:  { base: 436, oq: 0.70, sq: 3.4, f: [640, 2380, 3850], f4: 4600, q: [10, 12, 15], grit: 8,  vib: 12.5, am: 31, lvl: 1.15, sub: 0.0, jit: 4.6, tilt: 6, nasal: 0 },
};
// Longest first: 'runner' must be tested before 'runt' would ever be, and
// substring matching on the short names is what makes the fallback stable.
const KIND_KEYS = Object.keys(KINDS).sort((a, b) => b.length - a.length);

function kindSpec(kind) {
  if (!kind) return KINDS.grunt;
  const k = String(kind).toLowerCase();
  if (KINDS[k]) return KINDS[k];
  for (const key of KIND_KEYS) if (k.includes(key)) return KINDS[key];
  // Unknown kind still gets a *stable* voice rather than a default one, so a
  // monster type this system has never heard of is still audibly its own thing.
  return KINDS[KIND_KEYS[hashString(k) % KIND_KEYS.length]];
}

const EMOTION = {
  hurt:   { contour: [[0, 1.28], [0.09, 1.0], [1, 0.70]], dur: 0.30, lvl: 0.85, noise: 0.34, bright: 1.12, vib: 1.0, growl: 0 },
  die:    { contour: [[0, 1.06], [0.28, 0.88], [1, 0.40]], dur: 0.98, lvl: 0.95, noise: 0.52, bright: 0.86, vib: 1.7, growl: 0.3 },
  notice: { contour: [[0, 0.78], [0.42, 1.0], [1, 1.42]], dur: 0.34, lvl: 0.62, noise: 0.22, bright: 1.28, vib: 0.6, growl: 0 },
  attack: { contour: [[0, 0.86], [0.16, 1.14], [1, 0.94]], dur: 0.52, lvl: 1.0, noise: 0.46, bright: 1.02, vib: 0.9, growl: 1 },
  spawn:  { contour: [[0, 0.52], [0.55, 1.22], [1, 0.92]], dur: 0.46, lvl: 0.7, noise: 0.3, bright: 1.15, vib: 1.2, growl: 0.2 },
  // panic: starts high, keeps climbing, and wobbles. Cowardice has a shape.
  flee:   { contour: [[0, 1.15], [0.35, 1.52], [1, 1.86]], dur: 0.44, lvl: 0.66, noise: 0.4, bright: 1.34, vib: 2.1, growl: 0 },
  // a jeer: two-syllable, down then up. Reads as "nyeeeh" without any words.
  taunt:  { contour: [[0, 1.24], [0.30, 0.82], [0.62, 1.30], [1, 1.06]], dur: 0.58, lvl: 0.7, noise: 0.28, bright: 1.2, vib: 1.4, growl: 0.1 },
};

function monsterVoice(g, o, emo) {
  const { ac, rng } = g;
  const t = g.t;
  const spec = kindSpec(o.kind);
  const em = EMOTION[emo] ?? EMOTION.hurt;

  const base = spec.base * (o.pitch ?? 1) * rng.range(0.90, 1.11);
  const dur = em.dur * rng.range(0.86, 1.16);
  const bright = em.bright * rng.range(0.92, 1.1);
  const end = t + dur + 0.12;

  // --- source --------------------------------------------------------------
  // Effort tightens the glottis: an attack roar is pressed (low open quotient),
  // a dying wheeze is breathy (high). Same throat, different vocal effort.
  const oq = clamp(spec.oq * (1 - em.growl * 0.18 + (emo === 'die' ? 0.22 : 0)), 0.24, 0.88);
  const src = voiceOsc(ac, base * em.contour[0][1], oq, spec.sq);
  const drive = shaper(ac, distortionCurve(spec.grit * (1 + em.growl * 0.8)));
  const pre = gain(ac, 0.55);
  chain(src, pre, drive);

  // pitch contour
  let prev = base * em.contour[0][1];
  src.frequency.setValueAtTime(prev, t);
  for (let i = 1; i < em.contour.length; i++) {
    const [frac, mul] = em.contour[i];
    prev = Math.max(20, base * mul);
    src.frequency.exponentialRampToValueAtTime(prev, t + dur * frac);
  }

  // vibrato is the *performance*; jitter is the *instrument*. Both, or it reads
  // as an oscillator doing an impression of a voice.
  lfo(ac, src.detune, spec.vib * em.vib * rng.range(0.85, 1.2), 26 * em.vib, t, end);
  const jitPct = spec.jit * (1 + em.growl * 0.5) * rng.range(0.8, 1.25);
  jitter(ac, src.detune, {
    depth: jitPct * 17.3,             // percent of a semitone-ish → cents
    rate: rng.range(0.3, 0.62),
    t, stopAt: end, rng,
  });

  // --- formant bank --------------------------------------------------------
  const sum = gain(ac, 1);
  // Three narrow bandpasses throw away most of the source's energy, so the bank
  // needs real makeup gain to sit alongside the impacts instead of under them.
  const makeup = gain(ac, 6.7 * spec.lvl);
  // A tilt across the whole voice. Real tracts don't hand you three isolated
  // bands: there is a continuous slope between them, and its sign is most of
  // what makes a voice read as "dark and large" or "thin and small".
  const tilt = biquad(ac, 'highshelf', 1400, 0.7, (spec.tilt ?? 0) + (bright - 1) * 8);
  // a little unfiltered source keeps the voice from sounding like a telephone —
  // real throats leak broadband too
  const dry = gain(ac, 0.09);
  const weights = [1, 0.7, 0.42];
  for (let i = 0; i < 3; i++) {
    const f0 = spec.f[i] * bright * rng.range(0.94, 1.07);
    const bp = biquad(ac, 'bandpass', f0, spec.q[i] * rng.range(0.85, 1.18));
    const bg = gain(ac, weights[i]);
    chain(drive, bp, bg).connect(sum);
    // F1 rises and F2 falls: the acoustic shape of a mouth opening.
    const target = i === 0 ? f0 * 1.35 : f0 * (i === 1 ? 0.78 : 0.9);
    sweep(bp.frequency, t, f0, target, dur);
  }
  // F4: the singer's-formant region. Almost inaudible on its own and the reason
  // the voice stops sounding like it is coming out of a filter bank.
  if (spec.f4) {
    const bp4 = biquad(ac, 'bandpass', spec.f4 * bright * rng.range(0.95, 1.06), 6);
    chain(drive, bp4, gain(ac, 0.2)).connect(sum);
  }
  chain(drive, dry).connect(sum);

  // Nasal anti-formant. A zero, not a pole — the nasal cavity *subtracts* a
  // band. Lankin is the only monster with a nose worth modelling.
  let bankOut = sum;
  if (spec.nasal) {
    const notch = biquad(ac, 'notch', spec.nasal * bright * rng.range(0.94, 1.07), 2.2);
    sum.connect(notch);
    bankOut = notch;
  }

  // breath / grit layer
  if (em.noise > 0) {
    const ns = noiseSource(ac, 'pink', rng);
    const nf = biquad(ac, 'bandpass', spec.f[1] * bright * rng.range(0.8, 1.25), 2.2);
    const ng = gain(ac, 0);
    chain(ns, nf, ng).connect(sum);
    perc(ng.gain, t, em.noise * 0.5, 0.012, dur * 0.9);
    sweep(nf.frequency, t, spec.f[1] * bright, spec.f[1] * bright * 0.6, dur);
    ns.start(t, ns.__offset);
    ns.stop(t + dur + 0.1);
  }

  // --- amplitude, with optional growl tremolo ------------------------------
  // `mod` sits at unity and carries every *multiplicative* modulation. This
  // matters: an LFO summed straight into the envelope's own gain param adds an
  // absolute offset, so a growl that should be ±44% of a loud note is still
  // ±0.22 absolute when the note has decayed to nothing — the wobble outlives
  // the voice. Multiplying instead means the tremolo tracks the envelope.
  const mod = gain(ac, 1);
  const amp = gain(ac, 0);
  chain(bankOut, tilt, makeup, mod, amp).connect(g.out);

  // Shimmer: amplitude wobble, the twin of jitter. Deliberately slower and
  // shallower — a voice whose loudness lurches as hard as its pitch sounds
  // broken rather than alive.
  jitter(ac, mod.gain, { depth: 0.055 * spec.jit, rate: rng.range(0.16, 0.3), t, stopAt: end, rng });

  // Aspiration: breath reaches the mouth before the folds start. Cheap, and the
  // single clearest tell that a voice was *started* rather than gated.
  {
    const ns = noiseSource(ac, 'white', rng);
    const bf = biquad(ac, 'bandpass', spec.f[1] * bright * rng.range(0.85, 1.2), 1.4);
    const ng = gain(ac, 0);
    chain(ns, bf, ng).connect(amp);
    const lead = Math.min(0.045, dur * 0.16);
    perc(ng.gain, t, 0.5 * (1 + em.noise), 0.006, lead * 1.6);
    ns.start(t, ns.__offset);
    ns.stop(t + lead * 2 + 0.05);
  }

  // chest: a lowpassed octave-down twin of the pitch contour, summed *after*
  // the formant makeup so its level is honest. Formants alone give a voice a
  // mouth; this is what gives it a ribcage, and it is the single biggest
  // difference between a big monster and a small one.
  if ((spec.sub ?? 0) > 0.02) {
    const so = osc(ac, 'sine', base * 0.5 * em.contour[0][1]);
    const ssh = shaper(ac, saturationCurve(2.0));
    const slp = biquad(ac, 'lowpass', 320, 0.9);
    const sa = gain(ac, 0);
    chain(so, ssh, slp, sa).connect(amp);
    let sp = base * 0.5 * em.contour[0][1];
    so.frequency.setValueAtTime(sp, t);
    for (let i = 1; i < em.contour.length; i++) {
      sp = Math.max(18, base * 0.5 * em.contour[i][1]);
      so.frequency.exponentialRampToValueAtTime(sp, t + dur * em.contour[i][0]);
    }
    perc(sa.gain, t, 0.62 * spec.sub, 0.014, dur * 0.85);
    so.start(t);
    so.stop(t + dur + 0.12);
  }
  const trem = spec.am * (0.4 + em.growl);
  if (trem > 0.5) lfo(ac, mod.gain, trem * rng.range(0.9, 1.1), 0.44, t, end, 'triangle');

  const lvl = em.lvl * 0.5;
  if (emo === 'die') {
    // long asymmetric fade — dying should sag, not stop
    amp.gain.setValueAtTime(1e-4, t);
    amp.gain.exponentialRampToValueAtTime(lvl, t + 0.02);
    amp.gain.exponentialRampToValueAtTime(lvl * 0.55, t + dur * 0.55);
    amp.gain.exponentialRampToValueAtTime(1e-4, t + dur);
    amp.gain.setValueAtTime(0, t + dur + 0.005);

    // Vocal fry on the way out. As subglottal pressure drops the folds stop
    // closing cleanly and start skipping every other cycle — a real, named
    // phenomenon (diplophonia), and the reason a dying creature sounds like it
    // is running out of air rather than being faded out by a mixer.
    const fry = osc(ac, 'square', base * 0.5);
    const flp = biquad(ac, 'lowpass', 900, 1.6);
    const fa = gain(ac, 0);
    chain(fry, flp, fa).connect(amp);
    sweep(fry.frequency, t + dur * 0.4, base * 0.5, base * 0.22, dur * 0.6);
    fa.gain.setValueAtTime(1e-4, t + dur * 0.4);
    fa.gain.exponentialRampToValueAtTime(0.12, t + dur * 0.72);
    fa.gain.exponentialRampToValueAtTime(1e-4, t + dur);
    fa.gain.setValueAtTime(0, t + dur + 0.004);
    jitter(ac, fry.detune, { depth: 140, rate: 0.9, t, stopAt: end, rng });
    fry.start(t + dur * 0.4);
    fry.stop(t + dur + 0.05);
  } else {
    perc(amp.gain, t, lvl, emo === 'notice' ? 0.02 : 0.008, dur);
  }

  src.start(t);
  src.stop(t + dur + 0.12);
  g.send(amp, emo === 'die' ? 0.3 : 0.16);

  let tailEnd = end;

  // deflating "pffff" on death — the comedy beat that sells it
  if (emo === 'die') {
    const dt0 = t + dur * 0.62;
    const ns = noiseSource(ac, 'white', rng);
    const lp = biquad(ac, 'lowpass', 2600, 1.4);
    const ng = gain(ac, 0);
    chain(ns, lp, ng).connect(g.out);
    sweep(lp.frequency, dt0, 2800, 320, 0.7);
    perc(ng.gain, dt0, 0.16, 0.05, 0.62);
    ns.start(dt0, ns.__offset);
    ns.stop(dt0 + 0.75);
    tailEnd = Math.max(tailEnd, dt0 + 0.8);
  }
  return tailEnd - t;
}

/* -------------------------------------------------------------------------- */
/* surfaces                                                                    */
/* -------------------------------------------------------------------------- */

const SURFACES = {
  dirt:  { thump: 78, tf: 'lowpass',  freq: 1150, q: 1.1,  decay: 0.085, grain: 0.55, wet: 0.10, kind: 'pink' },
  grass: { thump: 72, tf: 'highpass', freq: 1750, q: 0.7,  decay: 0.125, grain: 0.85, wet: 0.08, kind: 'white' },
  stone: { thump: 94, tf: 'bandpass', freq: 2450, q: 2.6,  decay: 0.062, grain: 0.65, wet: 0.30, kind: 'white' },
  wood:  { thump: 88, tf: 'bandpass', freq: 900,  q: 11.0, decay: 0.115, grain: 0.5,  wet: 0.16, kind: 'white' },
  sand:  { thump: 66, tf: 'lowpass',  freq: 820,  q: 0.9,  decay: 0.10,  grain: 0.7,  wet: 0.05, kind: 'brown' },
};

function surfaceSpec(name) {
  if (!name) return SURFACES.dirt;
  const k = String(name).toLowerCase();
  return SURFACES[k] ?? SURFACES.dirt;
}

/* -------------------------------------------------------------------------- */
/* the bank                                                                    */
/* -------------------------------------------------------------------------- */

const PENT = [0, 3, 5, 7, 10];   // E minor pentatonic — matches the music's key

/**
 * Every pitched cue below is authored in E minor because that is where the
 * score starts. The score now changes key each wave, so each of them takes the
 * current transposition through `o.key` — a combo chime a minor third below
 * the bass line is not a stylistic choice, it is a wrong note.
 */
const keyOf = (o) => (Number.isFinite(o?.key) ? o.key : 0);

export function createSoundBank() {
  /** @type {Map<string, {render:Function, spatial:boolean, gain:number, cooldown:number, priority:number, bus:string}>} */
  const defs = new Map();
  const def = (id, render, opts = {}) => {
    defs.set(id, {
      render,
      spatial: opts.spatial !== false,
      gain: opts.gain ?? 1,
      cooldown: opts.cooldown ?? 0.012,
      priority: opts.priority ?? 1,
      // Post-fader reverb send, 0..1. Proportional to the sound's own output
      // level, so this number means the same thing for every cue — unlike the
      // in-renderer `g.send()` taps, which are for sending *part* of a sound
      // (the dust but not the crack) and whose absolute level depends on where
      // in the graph they were tapped.
      wet: opts.wet ?? 0.12,
      // 'foley' rides its own bus so footsteps, props and dust can be pushed
      // under an impact instead of competing with it
      bus: opts.bus ?? 'sfx',
    });
  };

  /*
   * Anti-machine-gun. Randomising pitch by ±12% is not enough on its own: the
   * ear locks onto *structure*, and a hundred hits built from the same three
   * layers at the same three ratios still read as one sample being retriggered.
   * These tables change which resonances exist at all, and the round-robin
   * guarantees consecutive triggers never draw the same one — a plain random
   * pick repeats about a third of the time, which is exactly when it's audible.
   */
  const rotator = (n) => {
    let last = -1;
    return (rng) => {
      let i = rng.int(0, n - 2);
      if (i >= last) i++;          // sample from the n-1 that aren't `last`
      last = i;
      return i;
    };
  };

  // [knock freq, knock drop, body f1, body f2, body Q, decay scale]
  const LIGHT_VARIANTS = [
    [330, 0.42, 1450, 2650, 8.5, 1.0],    // centre of the stick
    [408, 0.5,  1960, 3480, 11,  0.82],   // nearer the tip: brighter, shorter
    [268, 0.36, 1120, 2010, 6.5, 1.22],   // near the grip: duller, longer
    [356, 0.62, 1680, 2280, 14,  0.9],    // glancing: tighter, more ring
  ];
  const HEAVY_VARIANTS = [
    [178, 0.34, 880,  1760, 9.5, 1.0],
    [206, 0.4,  1080, 2140, 12,  0.86],
    [148, 0.28, 690,  1330, 7.5, 1.26],
    [190, 0.48, 960,  1520, 15,  0.94],
  ];
  const pickLight = rotator(LIGHT_VARIANTS.length);
  const pickHeavy = rotator(HEAVY_VARIANTS.length);

  /* --- stick ------------------------------------------------------------- */

  def('whoosh', (g, o) => {
    const { rng } = g;
    const speed = clamp(o.speed ?? 0.7, 0, 1.4);
    const heavy = !!o.heavy;
    // faster swing = shorter, brighter, tighter. Duration falling with speed is
    // what makes the whoosh feel like it tracks the animation instead of
    // sitting on top of it.
    const dur = lerp(heavy ? 0.40 : 0.28, heavy ? 0.26 : 0.155, speed) * rng.range(0.9, 1.12);
    const low = (heavy ? 210 : 320) * rng.range(0.88, 1.14);
    const peak = lerp(heavy ? 1500 : 2100, heavy ? 3000 : 4600, speed) * rng.range(0.86, 1.16);
    const w = airWhoosh(g, {
      t: g.t, dur, low, peak,
      q: rng.range(1.15, 2.2),
      level: (heavy ? 0.5 : 0.34) * lerp(0.6, 1.15, speed),
      pan: o.position ? 0 : rng.range(-0.35, 0.35),
    });
    g.send(w.tail, 0.10);

    if (heavy) {
      // low-frequency air displacement — only the heavy swing gets weight
      const ns = noiseSource(g.ac, 'brown', rng);
      const lp = biquad(g.ac, 'lowpass', 190, 1.3);
      const amp = gain(g.ac, 0);
      chain(ns, lp, amp).connect(g.out);
      perc(amp.gain, g.t, 0.30, dur * 0.5, dur * 0.7);
      sweep(lp.frequency, g.t, 130, 300, dur);
      ns.start(g.t, ns.__offset);
      ns.stop(g.t + dur + 0.1);
    }
    return dur + 0.1;
  }, { gain: 1.9, cooldown: 0.03, priority: 2, wet: 0.1 });

  /**
   * A swing that hit nothing. Combat emits this separately from the swing
   * itself, and it needs to *sound* like nothing happened: the same air, but
   * longer, emptier, and with a tail that keeps going after the arc should have
   * stopped. Hearing the difference between a connect and a whiff without
   * looking is worth more than any amount of extra detail on the hit.
   */
  def('swing_whiff', (g, o) => {
    const { ac, rng } = g;
    const t = g.t;
    const dur = rng.range(0.3, 0.42);
    const w = airWhoosh(g, {
      t, dur, low: 260 * rng.range(0.88, 1.16),
      peak: rng.range(1500, 2400),        // duller than a connecting swing
      q: rng.range(0.9, 1.5), level: 0.3,
      pan: o.position ? 0 : rng.range(-0.3, 0.3),
    });
    // the empty follow-through
    const ns = noiseSource(ac, 'brown', rng);
    const lp = biquad(ac, 'lowpass', 700, 1.1);
    const amp = gain(ac, 0);
    chain(ns, lp, amp).connect(g.out);
    sweep(lp.frequency, t + dur * 0.5, 900, 240, 0.3);
    perc(amp.gain, t + dur * 0.5, 0.16, 0.05, 0.3);
    ns.start(t + dur * 0.5, ns.__offset);
    ns.stop(t + dur + 0.4);
    g.send(w.tail, 0.22);                 // wetter, because nothing stopped it
    return dur + 0.45;
  }, { gain: 4.5, cooldown: 0.04, priority: 1, wet: 0.16 });

  /* --- impacts ------------------------------------------------------------ */

  def('hit_light', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const p = o.pitch ?? 1;
    const [kf, kd, f1, f2, q, ds] = LIGHT_VARIANTS[pickLight(rng)];
    // A wooden "thock" is three things stacked inside 200ms: a pitched click
    // (the stick), a resonant body (the thing it hit), and a bright transient.
    knock(g, {
      t, freq: kf * p * rng.range(0.9, 1.12), drop: kd,
      decay: rng.range(0.075, 0.105) * ds, level: 0.72, drive: 2.6,
    });
    const body = woodBody(g, {
      t, f1: f1 * p * rng.range(0.92, 1.09), f2: f2 * rng.range(0.93, 1.08),
      q: q * rng.range(0.85, 1.18), decay: rng.range(0.05, 0.085) * ds, level: 0.86,
    });
    transient(g, { t, hp: rng.range(3200, 5200), decay: 0.012, level: 0.9 });
    // The tick. Measured through the master chain, a landed light hit had 1.7%
    // of its spectral energy above 4kHz and 79% below 200 — all weight, no
    // crack, which is precisely what "the impact reads soft" sounds like. Wood
    // on anything makes a very short, very high click at the instant of
    // contact, and it is the layer the ear uses to place the moment of impact.
    transient(g, { t, hp: rng.range(7000, 10500), decay: 0.0035, level: 0.75 });
    sub(g, { t, from: 96 * rng.range(0.9, 1.1), to: 58, decay: 0.075, level: 0.42 });
    g.send(body.out, 0.16);
    return 0.28;
  }, { gain: 2.4, cooldown: 0.018, priority: 4, wet: 0.24 });

  def('hit_heavy', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const p = o.pitch ?? 1;
    const [kf, kd, f1, f2, q, ds] = HEAVY_VARIANTS[pickHeavy(rng)];
    knock(g, {
      t, freq: kf * p * rng.range(0.9, 1.12), drop: kd,
      decay: rng.range(0.16, 0.24) * ds, level: 0.8, wave: 'triangle', drive: 3.4,
    });
    const body = woodBody(g, {
      t, f1: f1 * p * rng.range(0.92, 1.09), f2: f2 * rng.range(0.93, 1.08),
      q: q * rng.range(0.85, 1.18), decay: rng.range(0.13, 0.2) * ds, level: 0.92,
    });
    transient(g, { t, hp: rng.range(2400, 4200), decay: 0.02, level: 1.0 });
    transient(g, { t, hp: rng.range(6000, 9000), decay: 0.005, level: 0.8 });
    sub(g, { t, from: 74 * rng.range(0.92, 1.08), to: 36, decay: rng.range(0.24, 0.34), level: 0.88 });

    // second crack 22-38ms later: the ear reads a doubled transient as mass,
    // and it's why heavy hits sound like they broke something.
    const t2 = t + rng.range(0.022, 0.038);
    woodBody(g, {
      t: t2, f1: 620 * rng.range(0.9, 1.1), f2: 1240 * rng.range(0.9, 1.1),
      q: rng.range(9, 14), decay: 0.1, level: 0.3,
    });
    g.send(body.out, 0.3);
    return 0.5;
  }, { gain: 1.7, cooldown: 0.02, priority: 5, wet: 0.3 });

  def('deflect', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const f = 620 * (o.pitch ?? 1) * rng.range(0.9, 1.15);
    knock(g, { t, freq: f, drop: 0.85, decay: 0.09, level: 0.34, drive: 3 });
    // inharmonic FM ring = "that bounced off something solid"
    fmBell(g, { t, freq: f * 1.6, dur: 0.42, level: 0.24, ratio: 2.41, index: 4 });
    transient(g, { t, hp: 4200, decay: 0.016, level: 0.3 });
    return 0.55;
  }, { gain: 3.6, cooldown: 0.02, priority: 3, wet: 0.28 });

  def('player_hurt', (g, o) => {
    const { rng } = g;
    const t = g.t;
    // dull body blow, not a wooden hit: low knock + smothered noise
    knock(g, { t, freq: 140 * rng.range(0.9, 1.1), drop: 0.4, decay: 0.13, level: 0.4, wave: 'sine', drive: 1.8 });
    sub(g, { t, from: 82, to: 40, decay: 0.26, level: 0.6 });
    const ns = noiseSource(g.ac, 'pink', rng);
    const lp = biquad(g.ac, 'lowpass', 1600, 1.1);
    const amp = gain(g.ac, 0);
    chain(ns, lp, amp).connect(g.out);
    perc(amp.gain, t, 0.34, 0.004, 0.16);
    sweep(lp.frequency, t, 2400, 500, 0.2);
    ns.start(t, ns.__offset);
    ns.stop(t + 0.3);
    g.send(amp, 0.24);
    return 0.4;
  }, { gain: 1.9, spatial: false, cooldown: 0.08, priority: 5, wet: 0.14 });

  /* --- monsters ----------------------------------------------------------- */

  def('monster_hurt',   (g, o) => monsterVoice(g, o, 'hurt'),   { gain: 2.5, cooldown: 0.05, priority: 3, wet: 0.06 });
  def('monster_die',    (g, o) => monsterVoice(g, o, 'die'),    { gain: 1.6, cooldown: 0.02, priority: 5, wet: 0.06 });
  def('monster_notice', (g, o) => monsterVoice(g, o, 'notice'), { gain: 2.8, cooldown: 0.12, priority: 2, wet: 0.1 });
  def('monster_attack', (g, o) => monsterVoice(g, o, 'attack'), { gain: 2.4, cooldown: 0.09, priority: 3, wet: 0.08 });
  def('monster_spawn',  (g, o) => monsterVoice(g, o, 'spawn'),  { gain: 2.1, cooldown: 0.05, priority: 2, wet: 0.1 });

  /* --- locomotion --------------------------------------------------------- */

  def('footstep', (g, o) => {
    const { ac, rng } = g;
    const t = g.t;
    const s = surfaceSpec(o.surface);
    const speed = clamp(o.speed ?? 0.5, 0, 1);
    const lvl = lerp(0.30, 1.0, speed * speed);   // squared: walking is much quieter than running

    // body thump
    const o1 = osc(ac, 'sine', s.thump * rng.range(0.88, 1.14));
    const amp1 = gain(ac, 0);
    chain(o1, amp1).connect(g.out);
    sweep(o1.frequency, t, s.thump * 1.35, s.thump * 0.7, 0.05);
    perc(amp1.gain, t, 0.34 * lvl, 0.002, 0.07 + speed * 0.02);
    o1.start(t);
    o1.stop(t + 0.16);

    // surface grain
    const ns = noiseSource(ac, s.kind, rng, rng.range(0.9, 1.15));
    const f = biquad(ac, s.tf, s.freq * rng.range(0.85, 1.2), s.q * rng.range(0.85, 1.2));
    const amp2 = gain(ac, 0);
    chain(ns, f, amp2).connect(g.out);
    const dec = s.decay * rng.range(0.8, 1.25);
    perc(amp2.gain, t, s.grain * 0.4 * lvl, 0.0015, dec);
    ns.start(t, ns.__offset);
    ns.stop(t + dec + 0.06);
    g.send(amp2, s.wet);

    // grass gets a second scuff a few ms later — foliage doesn't compress cleanly
    if (s === SURFACES.grass && rng.chance(0.7)) {
      const t2 = t + rng.range(0.03, 0.07);
      const ns2 = noiseSource(ac, 'white', rng);
      const f2 = biquad(ac, 'highpass', 2600 * rng.range(0.85, 1.2), 0.7);
      const a2 = gain(ac, 0);
      chain(ns2, f2, a2).connect(g.out);
      perc(a2.gain, t2, 0.14 * lvl, 0.002, 0.06);
      ns2.start(t2, ns2.__offset);
      ns2.stop(t2 + 0.1);
    }
    return 0.3;
    // priority 1, not 0: the player's own stride outranks scattered debris.
  }, { gain: 4.6, cooldown: 0.045, priority: 1, bus: 'foley', wet: 0.07 });

  def('land', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const s = surfaceSpec(o.surface);
    sub(g, { t, from: 88, to: 42, decay: 0.2, level: 0.5 });
    const b = woodBody(g, { t, f1: s.freq * 0.6, f2: s.freq * 1.3, q: 3, decay: 0.13, level: 0.4 });
    transient(g, { t, hp: 2600, decay: 0.02, level: 0.22 });
    g.send(b.out, s.wet + 0.1);
    return 0.4;
  }, { gain: 2.0, cooldown: 0.06, priority: 3, wet: 0.16 });

  def('dodge', (g, o) => {
    const { ac, rng } = g;
    const t = g.t;
    const dur = 0.30 * rng.range(0.92, 1.1);
    // cloth, not air: band centred lower, sweeping *down* as the body settles
    const src = noiseSource(ac, 'pink', rng);
    const bp = biquad(ac, 'bandpass', 900, 1.5);
    const amp = gain(ac, 0);
    const pn = stereoPan(ac, 0);
    chain(src, bp, amp, pn).connect(g.out);
    sweep(bp.frequency, t, 1100 * rng.range(0.9, 1.15), 240, dur);
    perc(amp.gain, t, 0.36, dur * 0.18, dur * 0.85);
    // sweep the pan across the dodge direction — motion you can hear
    const dx = clamp((o.dir?.x ?? 0) * 1.4, -0.8, 0.8);
    pn.pan.setValueAtTime(-dx * 0.6, t);
    pn.pan.linearRampToValueAtTime(dx * 0.8, t + dur);
    src.start(t, src.__offset);
    src.stop(t + dur + 0.05);

    // low "fwoomp" of displaced air
    const lo = osc(ac, 'sine', 150);
    const la = gain(ac, 0);
    chain(lo, la).connect(g.out);
    sweep(lo.frequency, t, 165 * rng.range(0.9, 1.1), 62, dur * 0.8);
    perc(la.gain, t, 0.26, 0.02, dur * 0.7);
    lo.start(t);
    lo.stop(t + dur + 0.1);
    g.send(amp, 0.12);
    return dur + 0.15;
  }, { gain: 2.4, spatial: false, cooldown: 0.05, priority: 3, wet: 0.08 });

  /* --- ui ----------------------------------------------------------------- */

  def('ui_click', (g) => {
    const { ac, rng } = g;
    const t = g.t;
    const o1 = osc(ac, 'square', 1760 * rng.range(0.98, 1.02));
    const a1 = gain(ac, 0);
    const lp = biquad(ac, 'lowpass', 5200, 0.8);
    chain(o1, lp, a1).connect(g.out);
    perc(a1.gain, t, 0.26, 0.0008, 0.022);
    o1.start(t); o1.stop(t + 0.06);

    const o2 = osc(ac, 'sine', 880);
    const a2 = gain(ac, 0);
    chain(o2, a2).connect(g.out);
    perc(a2.gain, t, 0.22, 0.001, 0.05);
    o2.start(t); o2.stop(t + 0.1);
    return 0.12;
  }, { gain: 2.4, spatial: false, cooldown: 0.02, priority: 2, wet: 0.0 });

  def('ui_hover', (g) => {
    const { ac, rng } = g;
    const t = g.t;
    const o1 = osc(ac, 'sine', 2350 * rng.range(0.97, 1.03));
    const a1 = gain(ac, 0);
    chain(o1, a1).connect(g.out);
    perc(a1.gain, t, 0.18, 0.002, 0.045);
    o1.start(t); o1.stop(t + 0.09);
    return 0.1;
  }, { gain: 3.0, spatial: false, cooldown: 0.03, priority: 0, wet: 0.0 });

  /* --- combo / flow ------------------------------------------------------- */

  def('combo', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const count = Math.max(1, Math.floor(o.count ?? 1));
    // climb the pentatonic scale, one degree per combo step, capped at two
    // octaves so a 30-hit chain doesn't turn into a dog whistle
    const deg = Math.min(count - 1, 12);
    const k = keyOf(o);
    const midi = 64 + k + PENT[deg % 5] + 12 * Math.min(2, Math.floor(deg / 5));
    const f = mtof(midi) * rng.range(0.997, 1.003);
    const bright = clamp(count / 10, 0, 1);

    fmBell(g, { t, freq: f, dur: 0.6 + bright * 0.5, level: 0.22 + bright * 0.1, ratio: 3.51, index: 4 + bright * 5 });
    fmBell(g, { t: t + 0.012, freq: f * 2.005, dur: 0.35, level: 0.09 + bright * 0.07, ratio: 1.98, index: 3 });

    if (count >= 5 && count % 5 === 0) {
      // milestone sparkle: quick ascending flourish so the player *knows*
      for (let i = 0; i < 3; i++) {
        const nd = deg + i + 1;
        const nm = 64 + k + PENT[nd % 5] + 12 * Math.min(2, Math.floor(nd / 5));
        fmBell(g, { t: t + 0.07 + i * 0.055, freq: mtof(nm) * 2, dur: 0.3, level: 0.11, ratio: 4.02, index: 5 });
      }
    }
    return 1.3;
  }, { gain: 2.0, spatial: false, cooldown: 0.03, priority: 4, wet: 0.26 });

  def('wave_start', (g, o) => {
    const { ac, rng } = g;
    const t = g.t;
    const k = keyOf(o);
    const roots = [52, 55, 59];  // E3 G3 B3 — the tonic triad, announced
    for (let i = 0; i < roots.length; i++) {
      const tt = t + i * 0.115;
      brassNote(g, {
        t: tt, freq: mtof(roots[i] + k) * rng.range(0.998, 1.002),
        dur: i === 2 ? 0.62 : 0.13, level: 0.2, vibDepth: 9,
      });
    }
    // war drum under the fanfare
    for (let i = 0; i < 3; i++) {
      sub(g, { t: t + i * 0.115, from: 96, to: 46, decay: 0.22, level: 0.4 });
    }
    // cymbal swell into the last stab
    const ns = noiseSource(ac, 'white', rng);
    const hp = biquad(ac, 'highpass', 5200, 0.7);
    const amp = gain(ac, 0);
    chain(ns, hp, amp).connect(g.out);
    amp.gain.setValueAtTime(1e-4, t);
    amp.gain.exponentialRampToValueAtTime(0.16, t + 0.23);
    amp.gain.exponentialRampToValueAtTime(1e-4, t + 0.9);
    amp.gain.setValueAtTime(0, t + 0.92);
    ns.start(t, ns.__offset);
    ns.stop(t + 0.95);
    g.send(amp, 0.4);
    return 1.4;
  }, { gain: 1.15, spatial: false, cooldown: 0.5, priority: 5, wet: 0.24 });

  def('wave_clear', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const k = keyOf(o);
    const notes = [64, 68, 71, 76];  // E major-ish lift — resolution, not tension
    for (let i = 0; i < notes.length; i++) {
      fmBell(g, {
        t: t + i * 0.085, freq: mtof(notes[i] + k) * rng.range(0.998, 1.002),
        dur: 1.1 - i * 0.12, level: 0.2, ratio: 3.01, index: 3.5,
      });
    }
    return 1.8;
  }, { gain: 1.7, spatial: false, cooldown: 0.5, priority: 5, wet: 0.3 });

  /* --- the joke ------------------------------------------------------------ */

  def('fail_trombone', (g) => {
    const { ac } = g;
    const t = g.t;
    // wah–wah–wah–waaaah. Portamento between notes is what makes it a trombone
    // and not four detuned saws.
    const notes = [58, 57, 56, 55];
    const step = 0.26;
    let prev = 0;
    for (let i = 0; i < notes.length; i++) {
      const last = i === notes.length - 1;
      const f = mtof(notes[i]);
      brassNote(g, {
        t: t + i * step,
        freq: f,
        dur: last ? 1.15 : step - 0.035,
        level: last ? 0.26 : 0.22,
        vibDepth: last ? 42 : 11,
        vibRate: last ? 6.2 : 5.0,
        glideFrom: prev || f * 1.06,
        wah: last ? 0.5 : 0.18,   // plunger mute wobble on the punchline
      });
      prev = f;
    }
    // the final slide off the bottom
    const tEnd = t + notes.length * step + 0.55;
    const o1 = osc(ac, 'sawtooth', mtof(55));
    const lp = biquad(ac, 'lowpass', 1200, 4);
    const amp = gain(ac, 0);
    chain(o1, lp, amp).connect(g.out);
    sweep(o1.frequency, tEnd, mtof(55), mtof(43), 0.75);
    sweep(lp.frequency, tEnd, 1400, 420, 0.75);
    perc(amp.gain, tEnd, 0.22, 0.02, 0.8);
    lfo(ac, o1.detune, 6.5, 55, tEnd, tEnd + 0.9);
    o1.start(tEnd);
    o1.stop(tEnd + 0.95);
    g.send(amp, 0.45);
    return (tEnd - t) + 1.0;
  }, { gain: 1.5, spatial: false, cooldown: 1.0, priority: 6, wet: 0.22 });

  /* --- generic ------------------------------------------------------------ */

  def('pickup', (g, o) => {
    const t = g.t;
    const base = mtof(72 + keyOf(o)) * (o.pitch ?? 1);
    for (let i = 0; i < 3; i++) {
      fmBell(g, { t: t + i * 0.06, freq: base * Math.pow(2, PENT[i] / 12), dur: 0.4, level: 0.16, ratio: 2.0, index: 3 });
    }
    return 0.7;
  }, { gain: 2.2, cooldown: 0.05, priority: 2, wet: 0.24 });

  /* --- props -------------------------------------------------------------- */
  /*
   * Every prop in the arena was silent until now: world/Props.js emits
   * prop_barrel / prop_crate / prop_hay / prop_stick / prop_break on every
   * collision and break, and none of them resolved. A barrel you can boot
   * across the arena that makes no noise is the loudest bug in the mix.
   *
   * The four materials are differentiated the way real ones are — not by pitch,
   * but by *how long they ring and how much of the energy is noise*:
   *   barrel  hollow, tuned, long ring        (air column)
   *   crate   boxy, mid ring, some rattle     (thin panels)
   *   hay     no ring at all, pure damped dust
   *   stick   dry, bright, ~40ms, no body
   */

  def('prop_barrel', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const p = clamp(o.pitch ?? 1, 0.6, 1.6);
    // the shell being struck
    knock(g, { t, freq: 168 * p * rng.range(0.9, 1.12), drop: 0.55, decay: 0.09, level: 0.5, drive: 2.4 });
    // the air column inside it — the whole reason a barrel isn't a crate
    const body = woodBody(g, {
      t, f1: 122 * p * rng.range(0.95, 1.06), f2: 243 * p * rng.range(0.94, 1.07),
      q: rng.range(18, 30), decay: rng.range(0.28, 0.44), level: 0.72,
    });
    woodBody(g, {
      t, f1: 640 * rng.range(0.9, 1.12), f2: 1180 * rng.range(0.9, 1.1),
      q: rng.range(7, 13), decay: rng.range(0.07, 0.12), level: 0.34,
    });
    transient(g, { t, hp: rng.range(2600, 4400), decay: 0.016, level: 0.34 });
    sub(g, { t, from: 82 * rng.range(0.92, 1.1), to: 44, decay: 0.19, level: 0.5 });
    // iron hoops answer a beat later
    if (rng.chance(0.55)) {
      metalHit(g, { t: t + rng.range(0.012, 0.03), freq: 470 * rng.range(0.9, 1.15), dur: 0.24, level: 0.1 });
    }
    g.send(body.out, 0.26);
    return 0.62;
  }, { gain: 1.95, cooldown: 0.035, priority: 2, bus: 'foley', wet: 0.16 });

  def('prop_crate', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const p = clamp(o.pitch ?? 1, 0.6, 1.6);
    knock(g, { t, freq: 250 * p * rng.range(0.88, 1.16), drop: 0.45, decay: 0.06, level: 0.44, drive: 2.8 });
    const body = woodBody(g, {
      t, f1: 340 * p * rng.range(0.9, 1.14), f2: 810 * rng.range(0.9, 1.12),
      q: rng.range(9, 16), decay: rng.range(0.1, 0.17), level: 0.6,
    });
    transient(g, { t, hp: rng.range(3000, 5200), decay: 0.013, level: 0.32 });
    sub(g, { t, from: 96, to: 56, decay: 0.1, level: 0.34 });
    // loose planks: one or two late clacks, never on a grid
    const n = rng.chance(0.6) ? 2 : 1;
    for (let i = 0; i < n; i++) {
      woodClack(g, { t: t + rng.range(0.02, 0.085), f: rng.range(900, 2100), decay: 0.035, level: 0.16 });
    }
    g.send(body.out, 0.2);
    return 0.42;
  }, { gain: 2.3, cooldown: 0.03, priority: 2, bus: 'foley', wet: 0.14 });

  def('prop_hay', (g, o) => {
    const { ac, rng } = g;
    const t = g.t;
    // Hay has no modes. It is a dry rustle over a dead thump, and getting the
    // *absence* of ring right is what makes it read as straw and not cardboard.
    const d = dustPuff(g, { t, dur: rng.range(0.24, 0.36), level: 0.34, from: rng.range(2400, 3600), to: 700 });
    const ns = noiseSource(ac, 'white', rng, rng.range(0.85, 1.25));
    const hp = biquad(ac, 'highpass', 3200 * rng.range(0.85, 1.2), 0.7);
    const na = gain(ac, 0);
    chain(ns, hp, na).connect(g.out);
    perc(na.gain, t, 0.2, 0.004, rng.range(0.09, 0.16));
    ns.start(t, ns.__offset);
    ns.stop(t + 0.3);
    // the bale itself: heavily damped, gone in 90ms
    const o1 = osc(ac, 'sine', 84 * rng.range(0.9, 1.12));
    const a1 = gain(ac, 0);
    chain(o1, a1).connect(g.out);
    sweep(o1.frequency, t, 96, 52, 0.07);
    perc(a1.gain, t, 0.4, 0.004, 0.085);
    o1.start(t); o1.stop(t + 0.2);
    g.send(d.out, 0.1);
    return 0.45;
  }, { gain: 2.4, cooldown: 0.03, priority: 1, bus: 'foley', wet: 0.08 });

  def('prop_stick', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const p = clamp(o.pitch ?? 1, 0.6, 1.6);
    woodClack(g, { t, f: 1250 * p * rng.range(0.82, 1.24), decay: rng.range(0.03, 0.055), level: 0.5 });
    transient(g, { t, hp: rng.range(4200, 7000), decay: 0.008, level: 0.22 });
    // sticks land in twos and threes, never singly
    if (rng.chance(0.45)) {
      woodClack(g, { t: t + rng.range(0.025, 0.075), f: 1600 * rng.range(0.8, 1.3), decay: 0.03, level: 0.24 });
    }
    return 0.2;
  }, { gain: 3.2, cooldown: 0.02, priority: 0, bus: 'foley', wet: 0.1 });

  def('prop_break', (g) => {
    const { ac, rng } = g;
    const t = g.t;
    // The crack that starts it
    knock(g, { t, freq: 210 * rng.range(0.85, 1.2), drop: 0.3, decay: 0.13, level: 0.5, drive: 3.6 });
    sub(g, { t, from: 88, to: 38, decay: 0.3, level: 0.62 });
    transient(g, { t, hp: rng.range(2000, 3400), decay: 0.028, level: 0.42 });

    // splintering: a scatter of clacks whose density falls off, pitch rising as
    // the pieces get smaller. Evenly spaced debris sounds like a drum machine.
    const n = 7 + (rng.chance(0.5) ? 2 : 0);
    let last = t;
    for (let i = 0; i < n; i++) {
      const u = i / n;
      last = t + Math.pow(u, 0.62) * rng.range(0.22, 0.34);
      woodClack(g, {
        t: last,
        f: lerp(680, 2600, u) * rng.range(0.75, 1.3),
        decay: lerp(0.06, 0.024, u),
        level: lerp(0.34, 0.12, u) * rng.range(0.7, 1.2),
      });
    }
    // fibre fizz under the debris
    const ns = noiseSource(ac, 'pink', rng);
    const bp = biquad(ac, 'bandpass', 2200, 1.1);
    const na = gain(ac, 0);
    chain(ns, bp, na).connect(g.out);
    sweep(bp.frequency, t, 3400, 900, 0.34);
    perc(na.gain, t, 0.3, 0.006, 0.32);
    ns.start(t, ns.__offset);
    ns.stop(t + 0.45);
    g.send(na, 0.28);
    return 0.75;
  }, { gain: 1.6, cooldown: 0.04, priority: 4, wet: 0.22 });

  /* --- monster physicality ------------------------------------------------ */

  def('mon_poof', (g) => {
    const { rng } = g;
    const t = g.t;
    const d = dustPuff(g, { t, dur: rng.range(0.4, 0.58), level: 0.36, from: rng.range(2200, 3400), to: 340 });
    sub(g, { t, from: 74, to: 34, decay: 0.16, level: 0.26 });
    // the little "hup" of displaced air at the front
    whistle(g, { t, from: 900 * rng.range(0.85, 1.2), to: 320, dur: 0.13, level: 0.07, vib: 6 });
    g.send(d.out, 0.34);
    return 0.7;
  }, { gain: 2.4, cooldown: 0.04, priority: 2, bus: 'foley', wet: 0.14 });

  def('mon_splat', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const s = squelch(g, { t, level: 0.5, dur: rng.range(0.18, 0.28), base: 300 * (o.pitch ?? 1) * rng.range(0.85, 1.2) });
    transient(g, { t, hp: rng.range(1800, 3000), decay: 0.012, level: 0.26 });
    sub(g, { t, from: 88, to: 42, decay: 0.16, level: 0.42 });
    // the trailing drip — one wet tick, slightly late
    if (rng.chance(0.7)) {
      squelch(g, { t: t + rng.range(0.09, 0.17), level: 0.14, dur: 0.1, base: 520 * rng.range(0.8, 1.25) });
    }
    g.send(s.out, 0.2);
    return 0.5;
  }, { gain: 1.6, cooldown: 0.03, priority: 3, wet: 0.12 });

  def('mon_pop', (g, o) => {
    const { ac, rng } = g;
    const t = g.t;
    const f = 640 * (o.pitch ?? 1) * rng.range(0.8, 1.3);
    // a cartoon pop is a *resonance* excited by a click, not a tone: 12ms of a
    // high-Q bandpass on an impulse, with the centre sliding up as it opens
    const src = noiseSource(ac, 'white', rng);
    const bp = biquad(ac, 'bandpass', f, 22);
    const amp = gain(ac, 0);
    chain(src, bp, amp).connect(g.out);
    sweep(bp.frequency, t, f * 0.55, f * 1.9, 0.03);
    perc(amp.gain, t, 0.72, 0.0009, 0.035);
    src.start(t, src.__offset);
    src.stop(t + 0.12);

    const ob = osc(ac, 'sine', f * 0.8);
    const ab = gain(ac, 0);
    chain(ob, ab).connect(g.out);
    sweep(ob.frequency, t, f * 0.5, f * 1.5, 0.026);
    perc(ab.gain, t, 0.3, 0.001, 0.03);
    ob.start(t); ob.stop(t + 0.1);
    transient(g, { t, hp: 5200, decay: 0.006, level: 0.2 });
    return 0.18;
  }, { gain: 6.5, cooldown: 0.02, priority: 3, wet: 0.16 });

  def('mon_deflate', (g, o) => {
    const { ac, rng } = g;
    const t = g.t;
    const dur = rng.range(0.62, 0.85);
    // air escaping under falling pressure: the band falls, the level sags, and
    // a slow flutter makes it sound like a *neck*, not a valve
    const src = noiseSource(ac, 'white', rng, rng.range(0.9, 1.15));
    const bp = biquad(ac, 'bandpass', 1800, 5.5);
    const amp = gain(ac, 0);
    chain(src, bp, amp).connect(g.out);
    sweep(bp.frequency, t, 2100 * rng.range(0.85, 1.2), 260, dur);
    sweep(bp.Q, t, 8, 2.4, dur);
    amp.gain.setValueAtTime(1e-4, t);
    amp.gain.exponentialRampToValueAtTime(0.34, t + 0.03);
    amp.gain.exponentialRampToValueAtTime(0.12, t + dur * 0.62);
    amp.gain.exponentialRampToValueAtTime(1e-4, t + dur);
    amp.gain.setValueAtTime(0, t + dur + 0.005);
    lfo(ac, amp.gain, rng.range(11, 19), 0.09, t, t + dur, 'triangle');
    src.start(t, src.__offset);
    src.stop(t + dur + 0.04);

    whistle(g, { t, from: 760 * (o.pitch ?? 1) * rng.range(0.85, 1.2), to: 155, dur: dur * 0.92, level: 0.16, vib: 34 });
    g.send(amp, 0.16);
    return dur + 0.12;
  }, { gain: 2.2, cooldown: 0.05, priority: 2, wet: 0.1 });

  def('mon_inflate', (g, o) => {
    const { ac, rng } = g;
    const t = g.t;
    const dur = rng.range(0.46, 0.62);
    const src = noiseSource(ac, 'pink', rng, rng.range(0.9, 1.15));
    const bp = biquad(ac, 'bandpass', 400, 3);
    const amp = gain(ac, 0);
    chain(src, bp, amp).connect(g.out);
    sweep(bp.frequency, t, 320, 2400 * rng.range(0.85, 1.2), dur);
    amp.gain.setValueAtTime(1e-4, t);
    amp.gain.exponentialRampToValueAtTime(0.3, t + dur * 0.8);
    amp.gain.exponentialRampToValueAtTime(1e-4, t + dur + 0.06);
    amp.gain.setValueAtTime(0, t + dur + 0.07);
    src.start(t, src.__offset);
    src.stop(t + dur + 0.09);
    // rubber creak climbing with it
    whistle(g, { t, from: 210 * (o.pitch ?? 1) * rng.range(0.85, 1.2), to: 720, dur, level: 0.15, vib: 26 });
    g.send(amp, 0.12);
    return dur + 0.2;
  }, { gain: 2.8, cooldown: 0.05, priority: 2, wet: 0.1 });

  def('mon_leap', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const w = airWhoosh(g, {
      t, dur: rng.range(0.24, 0.34), low: 340 * rng.range(0.9, 1.15), peak: rng.range(2400, 3600),
      q: rng.range(1.2, 2.0), level: 0.32, kind: 'white', pan: 0,
    });
    whistle(g, { t, from: 300 * (o.pitch ?? 1) * rng.range(0.9, 1.15), to: 880, dur: 0.3, level: 0.14, vib: 20 });
    sub(g, { t, from: 120, to: 62, decay: 0.11, level: 0.3 });   // the push-off
    g.send(w.tail, 0.14);
    return 0.5;
  }, { gain: 2.7, cooldown: 0.04, priority: 2, wet: 0.12 });

  def('mon_slam', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const p = clamp(o.pitch ?? 1, 0.7, 1.4);
    sub(g, { t, from: 88 * p * rng.range(0.9, 1.1), to: 30, decay: rng.range(0.34, 0.46), level: 0.85 });
    knock(g, { t, freq: 128 * p * rng.range(0.88, 1.14), drop: 0.3, decay: 0.16, level: 0.44, drive: 3.4 });
    transient(g, { t, hp: rng.range(1600, 2800), decay: 0.03, level: 0.42 });
    const d = dustPuff(g, { t: t + 0.02, dur: 0.5, level: 0.24, from: 1900, to: 300 });
    // rubble kicked loose by the impact
    for (let i = 0; i < 4; i++) {
      woodClack(g, { t: t + rng.range(0.03, 0.19), f: rng.range(700, 2000), decay: 0.03, level: rng.range(0.05, 0.13) });
    }
    g.send(d.out, 0.36);
    return 0.8;
  }, { gain: 1.5, cooldown: 0.05, priority: 4, wet: 0.26 });

  def('mon_skid', (g, o) => {
    const { ac, rng } = g;
    const t = g.t;
    const dur = rng.range(0.3, 0.46);
    // Friction is granular: a fast irregular tremolo on filtered noise. The
    // grain rate is what separates a skid from a hiss.
    const src = noiseSource(ac, 'white', rng, rng.range(0.85, 1.2));
    const bp = biquad(ac, 'bandpass', 1500, 1.5);
    const grain = gain(ac, 1);
    const amp = gain(ac, 0);
    chain(src, bp, grain, amp).connect(g.out);
    sweep(bp.frequency, t, rng.range(2000, 2900), rng.range(520, 800), dur);
    lfo(ac, grain.gain, rng.range(26, 44), 0.55, t, t + dur + 0.05, 'sawtooth');
    amp.gain.setValueAtTime(1e-4, t);
    amp.gain.exponentialRampToValueAtTime(0.34, t + 0.035);
    amp.gain.exponentialRampToValueAtTime(1e-4, t + dur);
    amp.gain.setValueAtTime(0, t + dur + 0.004);
    src.start(t, src.__offset);
    src.stop(t + dur + 0.03);
    // the weight behind the slide
    sub(g, { t, from: 70 * (o.pitch ?? 1), to: 44, decay: dur * 0.8, level: 0.24 });
    const d = dustPuff(g, { t: t + dur * 0.45, dur: 0.4, level: 0.16, from: 1700, to: 380 });
    g.send(d.out, 0.24);
    return dur + 0.35;
  }, { gain: 1.8, cooldown: 0.06, priority: 1, bus: 'foley', wet: 0.1 });

  def('mon_trip', (g, o) => {
    const { rng } = g;
    const t = g.t;
    // three knocks, decelerating and descending — the rhythm of a stumble
    let tt = t;
    let f = 300 * (o.pitch ?? 1) * rng.range(0.9, 1.15);
    for (let i = 0; i < 3; i++) {
      knock(g, { t: tt, freq: f, drop: 0.5, decay: 0.07, level: 0.34 - i * 0.06, drive: 2.4 });
      woodClack(g, { t: tt, f: f * 3.4, decay: 0.03, level: 0.16 });
      tt += rng.range(0.07, 0.11) * (1 + i * 0.5);
      f *= rng.range(0.7, 0.82);
    }
    // and the indignity
    whistle(g, { t: tt + 0.02, from: 620 * rng.range(0.9, 1.2), to: 190, dur: 0.26, level: 0.13, vib: 30 });
    sub(g, { t: tt, from: 78, to: 36, decay: 0.22, level: 0.42 });
    return (tt - t) + 0.45;
  }, { gain: 0.75, cooldown: 0.05, priority: 2, wet: 0.14 });

  def('mon_clatter', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const n = 5 + (rng.chance(0.5) ? 2 : 0);
    let end = t;
    for (let i = 0; i < n; i++) {
      const u = i / n;
      const tt = t + Math.pow(u, 0.7) * rng.range(0.26, 0.4);
      woodClack(g, {
        t: tt, f: lerp(520, 2400, rng.next()) * (o.pitch ?? 1) * rng.range(0.85, 1.2),
        decay: rng.range(0.025, 0.06), level: lerp(0.3, 0.11, u) * rng.range(0.7, 1.25),
      });
      end = Math.max(end, tt);
    }
    return (end - t) + 0.2;
  }, { gain: 2.6, cooldown: 0.04, priority: 1, bus: 'foley', wet: 0.16 });

  def('mon_clang', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const m = metalHit(g, {
      t, freq: 430 * (o.pitch ?? 1) * rng.range(0.82, 1.24),
      dur: rng.range(0.5, 0.85), level: 0.34,
    });
    knock(g, { t, freq: 180 * rng.range(0.9, 1.12), drop: 0.5, decay: 0.05, level: 0.24, drive: 3 });
    g.send(m.out, 0.34);
    return 0.9;
  }, { gain: 1.6, cooldown: 0.025, priority: 3, wet: 0.3 });

  def('mon_armour_fall', (g, o) => {
    const { rng } = g;
    const t = g.t;
    // a body-worth of plate hitting dirt: one big clang, then a decelerating
    // scatter of smaller ones, then the dull thud of the thing inside it
    const m = metalHit(g, { t, freq: 300 * (o.pitch ?? 1) * rng.range(0.9, 1.15), dur: 1.0, level: 0.34 });
    let end = t;
    for (let i = 0; i < 5; i++) {
      const u = (i + 1) / 6;
      const tt = t + Math.pow(u, 0.75) * rng.range(0.4, 0.62);
      metalHit(g, {
        t: tt, freq: lerp(520, 1500, u) * rng.range(0.8, 1.25),
        dur: lerp(0.4, 0.16, u), level: lerp(0.16, 0.06, u),
      });
      end = Math.max(end, tt);
    }
    sub(g, { t, from: 76, to: 32, decay: 0.34, level: 0.5 });
    const d = dustPuff(g, { t: t + 0.03, dur: 0.45, level: 0.16, from: 1600, to: 300 });
    g.send(m.out, 0.42);
    g.send(d.out, 0.2);
    return (end - t) + 1.0;
  }, { gain: 1.3, cooldown: 0.12, priority: 3, wet: 0.3 });

  def('mon_raspberry', (g, o) => {
    const { ac, rng } = g;
    const t = g.t;
    // Pbbbbt. A buzzy low square, gated by a sawtooth LFO in the flutter range
    // (25–40Hz), sagging in pitch. The gate rate *is* the joke.
    const dur = rng.range(0.42, 0.62);
    const base = 96 * (o.pitch ?? 1) * rng.range(0.85, 1.2);
    const src = osc(ac, 'square', base);
    const sh = shaper(ac, distortionCurve(22));
    const lp = biquad(ac, 'lowpass', 1200, 2.2);
    const flutter = gain(ac, 1);
    const amp = gain(ac, 0);
    chain(src, sh, lp, flutter, amp).connect(g.out);
    sweep(src.frequency, t, base * 1.15, base * 0.62, dur);
    sweep(lp.frequency, t, 1500, 620, dur);
    lfo(ac, flutter.gain, rng.range(26, 38), 0.85, t, t + dur + 0.05, 'sawtooth');
    perc(amp.gain, t, 0.4, 0.012, dur);
    src.start(t); src.stop(t + dur + 0.06);

    // spit
    const ns = noiseSource(ac, 'pink', rng);
    const bp = biquad(ac, 'bandpass', 1800, 1.2);
    const na = gain(ac, 0);
    chain(ns, bp, na).connect(g.out);
    sweep(bp.frequency, t, 2400, 900, dur);
    perc(na.gain, t, 0.14, 0.02, dur * 0.9);
    ns.start(t, ns.__offset);
    ns.stop(t + dur + 0.05);
    g.send(amp, 0.14);
    return dur + 0.15;
  }, { gain: 3.0, cooldown: 0.2, priority: 3, wet: 0.1 });

  def('monster_flee',  (g, o) => monsterVoice(g, o, 'flee'),  { gain: 2.4, cooldown: 0.12, priority: 2, wet: 0.1 });
  def('monster_taunt', (g, o) => monsterVoice(g, o, 'taunt'), { gain: 2.4, cooldown: 0.15, priority: 2, wet: 0.1 });

  /* --- player ------------------------------------------------------------- */

  def('hit_kill', (g, o) => {
    const { rng } = g;
    const t = g.t;
    const p = o.pitch ?? 1;
    // The finisher. Everything hit_heavy does, plus a bone-dry crack on top and
    // a longer sub — the ear needs the kill to be structurally different from a
    // heavy, not just louder.
    knock(g, { t, freq: 152 * p * rng.range(0.88, 1.16), drop: 0.3, decay: rng.range(0.2, 0.3), level: 0.55, drive: 3.8 });
    const body = woodBody(g, {
      t, f1: 760 * p * rng.range(0.88, 1.14), f2: 1520 * rng.range(0.9, 1.12),
      q: rng.range(8, 13), decay: rng.range(0.16, 0.24), level: 0.6,
    });
    transient(g, { t, hp: rng.range(2000, 3600), decay: 0.026, level: 0.8 });
    transient(g, { t, hp: rng.range(6500, 9500), decay: 0.006, level: 0.9 });
    sub(g, { t, from: 68 * rng.range(0.92, 1.08), to: 30, decay: rng.range(0.34, 0.46), level: 0.72 });
    woodClack(g, { t: t + rng.range(0.008, 0.02), f: rng.range(520, 900), decay: 0.09, level: 0.4 });
    woodClack(g, { t: t + rng.range(0.03, 0.05), f: rng.range(300, 520), decay: 0.13, level: 0.28 });
    g.send(body.out, 0.36);
    return 0.7;
  }, { gain: 2.0, cooldown: 0.03, priority: 6, wet: 0.34 });

  def('dodge_perfect', (g, o) => {
    const { ac, rng } = g;
    const t = g.t;
    // A perfect dodge should sound like the world inhaled. Reverse swell into a
    // bright bell, and nothing percussive at the front — the *absence* of a
    // transient is what makes time feel like it bent.
    const ns = noiseSource(ac, 'white', rng);
    const bp = biquad(ac, 'bandpass', 900, 1.1);
    const amp = gain(ac, 0);
    chain(ns, bp, amp).connect(g.out);
    sweep(bp.frequency, t, 700, 6500, 0.24);
    amp.gain.setValueAtTime(1e-4, t);
    amp.gain.exponentialRampToValueAtTime(0.26, t + 0.24);
    amp.gain.exponentialRampToValueAtTime(1e-4, t + 0.36);
    amp.gain.setValueAtTime(0, t + 0.37);
    ns.start(t, ns.__offset);
    ns.stop(t + 0.4);

    const f = mtof(76 + keyOf(o) + rng.pick(PENT));
    fmBell(g, { t: t + 0.2, freq: f, dur: 0.9, level: 0.26, ratio: 2.01, index: 3 });
    fmBell(g, { t: t + 0.215, freq: f * 1.498, dur: 0.6, level: 0.13, ratio: 3.02, index: 4 });
    sub(g, { t: t + 0.2, from: 110, to: 62, decay: 0.28, level: 0.3 });
    g.send(amp, 0.5);
    return 1.2;
  }, { gain: 0.9, spatial: false, cooldown: 0.15, priority: 5, wet: 0.3 });

  def('player_die', (g) => {
    const { ac, rng } = g;
    const t = g.t;
    // Body first, voice second, dust last. The trombone is a separate cue that
    // lands on top of this — this one just has to sound like a man falling over.
    sub(g, { t, from: 96, to: 34, decay: 0.4, level: 0.72 });
    knock(g, { t, freq: 132, drop: 0.35, decay: 0.14, level: 0.4, wave: 'sine', drive: 2.0 });
    transient(g, { t, hp: 1800, decay: 0.03, level: 0.3 });

    // the wind going out of him
    const ns = noiseSource(ac, 'pink', rng);
    const bp = biquad(ac, 'bandpass', 700, 1.4);
    const na = gain(ac, 0);
    chain(ns, bp, na).connect(g.out);
    sweep(bp.frequency, t + 0.04, 1100, 260, 0.5);
    perc(na.gain, t + 0.04, 0.3, 0.03, 0.46);
    ns.start(t, ns.__offset);
    ns.stop(t + 0.62);

    // a descending groan, half-swallowed
    const o1 = osc(ac, 'sawtooth', 140);
    const lp = biquad(ac, 'lowpass', 900, 2.4);
    const a1 = gain(ac, 0);
    chain(o1, lp, a1).connect(g.out);
    sweep(o1.frequency, t + 0.05, 150 * rng.range(0.95, 1.06), 82, 0.55);
    sweep(lp.frequency, t + 0.05, 1200, 420, 0.55);
    lfo(ac, o1.detune, 6.4, 30, t + 0.05, t + 0.7);
    perc(a1.gain, t + 0.05, 0.22, 0.05, 0.5);
    o1.start(t + 0.05); o1.stop(t + 0.75);

    // the hard hat, bouncing away
    let tt = t + rng.range(0.16, 0.24);
    for (let i = 0; i < 3; i++) {
      woodClack(g, { t: tt, f: 1400 * rng.range(0.85, 1.2), decay: 0.05, level: 0.2 - i * 0.05 });
      tt += rng.range(0.09, 0.15) * (1 + i * 0.4);
    }
    const d = dustPuff(g, { t: t + 0.03, dur: 0.6, level: 0.2, from: 1800, to: 280 });
    g.send(na, 0.34);
    g.send(d.out, 0.3);
    return 1.1;
  }, { gain: 1.55, spatial: false, cooldown: 0.5, priority: 6, wet: 0.16 });

  /* --- ambience one-shots -------------------------------------------------- */
  /*
   * A static noise bed reads as "the audio is on". What reads as *a place* is
   * intermittent, non-repeating events at the edge of hearing: a gust that
   * arrives and leaves, timber settling, something calling a long way off.
   * These are scheduled by AudioSystem at irregular intervals and mixed very
   * low and very wet, so they sit behind everything without ever fighting it.
   */

  def('amb_gust', (g) => {
    const { ac, rng } = g;
    const t = g.t;
    const dur = rng.range(2.2, 4.4);
    const src = noiseSource(ac, 'pink', rng, rng.range(0.7, 1.1));
    const bp = biquad(ac, 'bandpass', 500, 0.55);
    const amp = gain(ac, 0);
    chain(src, bp, amp).connect(g.out);
    // the band rises as the gust arrives and falls as it passes: the same arc a
    // whoosh uses, stretched over three seconds instead of a fifth of one
    arcSweep(bp.frequency, t, 340, rng.range(900, 1600), 300, dur);
    amp.gain.setValueAtTime(1e-4, t);
    amp.gain.exponentialRampToValueAtTime(rng.range(0.16, 0.3), t + dur * 0.42);
    amp.gain.exponentialRampToValueAtTime(1e-4, t + dur);
    amp.gain.setValueAtTime(0, t + dur + 0.01);
    src.start(t, src.__offset);
    src.stop(t + dur + 0.05);
    g.send(amp, 0.5);
    return dur + 0.2;
  }, { gain: 0.85, spatial: false, cooldown: 2.0, priority: 0, bus: 'foley', wet: 0.55 });

  def('amb_creak', (g) => {
    const { ac, rng } = g;
    const t = g.t;
    // Timber under load: a very slow pitch climb through a narrow resonance.
    // Slow enough and the ear hears wood, not a synth sweep.
    const dur = rng.range(0.7, 1.3);
    const o = osc(ac, 'sawtooth', 160);
    const bp = biquad(ac, 'bandpass', 800, 12);
    const amp = gain(ac, 0);
    chain(o, bp, amp).connect(g.out);
    sweep(o.frequency, t, 130 * rng.range(0.8, 1.3), 205 * rng.range(0.85, 1.25), dur);
    sweep(bp.frequency, t, 700, 1300, dur);
    lfo(ac, o.detune, rng.range(7, 15), 60, t, t + dur + 0.05, 'triangle');
    perc(amp.gain, t, 0.14, dur * 0.35, dur * 0.7);
    o.start(t); o.stop(t + dur + 0.1);
    g.send(amp, 0.7);
    return dur + 0.3;
  }, { gain: 3.5, spatial: false, cooldown: 2.0, priority: 0, bus: 'foley', wet: 0.55 });

  def('amb_caw', (g) => {
    const { rng } = g;
    const t = g.t;
    // Something bad-tempered, a long way off. Two syllables, second one flatter.
    const spec = { kind: 'runt', pitch: rng.range(0.7, 0.95) };
    monsterVoice({ ...g, t }, spec, 'taunt');
    if (rng.chance(0.6)) {
      monsterVoice({ ...g, t: t + rng.range(0.34, 0.5) }, spec, 'notice');
    }
    return 1.2;
  }, { gain: 0.5, spatial: false, cooldown: 2.0, priority: 0, bus: 'foley', wet: 0.6 });

  /* --- id resolution ------------------------------------------------------ */

  // Resolution is three passes, in this order:
  //
  //   1. exact id
  //   2. EXPLICIT — every id any subsystem in this repo actually emits, mapped
  //      by hand. Keyword matching is a *safety net*, not a routing table: it
  //      was silently sending 'swing_heavy' to hit_heavy (an impact fired at
  //      the moment of the windup), 'mon_attack' to whoosh (a stick swing
  //      instead of a growl) and 'monster_hit_player' to monster_hurt (the
  //      monster yelping when it hit *you*). Naming the real ids removes the
  //      guessing entirely.
  //   3. keyword fallback, for ids that don't exist yet.
  const EXPLICIT = {
    // combat
    swing_light: 'whoosh', swing_heavy: 'whoosh', swing_whiff: 'swing_whiff',
    hit_kill: 'hit_kill', monster_hit_player: 'player_hurt',
    player_die: 'player_die', player_death: 'player_die',
    dodge_perfect: 'dodge_perfect',
    // ai — voices
    mon_hurt: 'monster_hurt', mon_grunt: 'monster_hurt', mon_die: 'monster_die',
    mon_notice: 'monster_notice', mon_alert: 'monster_notice',
    mon_taunt: 'monster_taunt', mon_flee: 'monster_flee',
    mon_attack: 'monster_attack', mon_charge: 'monster_attack',
    mon_charge_yell: 'monster_attack', mon_spawn: 'monster_spawn',
    mon_raspberry: 'mon_raspberry',
    // ai — physicality
    mon_step: 'footstep', mon_land: 'land', mon_thud: 'land',
    mon_clank: 'mon_clang', mon_clang: 'mon_clang',
    mon_poof: 'mon_poof', mon_splat: 'mon_splat', mon_pop: 'mon_pop',
    mon_deflate: 'mon_deflate', mon_inflate: 'mon_inflate',
    mon_leap: 'mon_leap', mon_slam: 'mon_slam', mon_skid: 'mon_skid',
    mon_trip: 'mon_trip', mon_clatter: 'mon_clatter',
    mon_armour_fall: 'mon_armour_fall', mon_armor_fall: 'mon_armour_fall',
    // world
    prop_barrel: 'prop_barrel', prop_crate: 'prop_crate', prop_hay: 'prop_hay',
    prop_stick: 'prop_stick', prop_break: 'prop_break',
  };

  // Keywords are deliberately long: substring matching on short words silently
  // mis-fires ("grunt" contains "run", "unknown" contains "ow", "squish"
  // contains "ui", "audioswing" contains "win") and a confidently wrong sound
  // is worse than no sound. Order is specificity, not alphabet.
  const ALIAS = [
    [['fail', 'trombone', 'gameover', 'lose', 'defeat'], 'fail_trombone'],
    [['waveclear', 'clear', 'victory', 'complete', 'triumph'], 'wave_clear'],
    [['wavestart', 'wave', 'horn', 'fanfare', 'roundstart'], 'wave_start'],
    [['combo', 'chime', 'streak', 'multiplier'], 'combo'],
    // motion before impact: a "heavy swing" is a whoosh, not a hit
    [['whiff', 'miss'], 'swing_whiff'],
    [['whoosh', 'swing', 'swoosh', 'slash'], 'whoosh'],
    [['perfectdodge', 'dodgeperfect', 'justdodge', 'slowmo'], 'dodge_perfect'],
    [['dodge', 'roll', 'dash', 'evade'], 'dodge'],
    [['splinter', 'shatter', 'break', 'destroy', 'debris'], 'prop_break'],
    [['barrel', 'drum', 'keg'], 'prop_barrel'],
    [['crate', 'box', 'chest'], 'prop_crate'],
    [['hay', 'straw', 'bale'], 'prop_hay'],
    [['clatter', 'rattle', 'tumble'], 'mon_clatter'],
    [['clang', 'clank', 'metal', 'armour', 'armor'], 'mon_clang'],
    [['skid', 'slide', 'scrape', 'brake'], 'mon_skid'],
    [['slam', 'stomp', 'ground', 'quake'], 'mon_slam'],
    [['poof', 'puff', 'dust', 'vanish', 'disappear'], 'mon_poof'],
    [['splat', 'squelch', 'squish', 'goo', 'slime'], 'mon_splat'],
    [['deflate', 'hiss', 'leak'], 'mon_deflate'],
    [['inflate', 'swell', 'balloon', 'pump'], 'mon_inflate'],
    [['leap', 'jump', 'hop', 'pounce'], 'mon_leap'],
    [['trip', 'stumble', 'fumble'], 'mon_trip'],
    [['raspberry', 'fart'], 'mon_raspberry'],
    [['playerhurt', 'hurtplayer', 'damage', 'ouch'], 'player_hurt'],
    [['playerdeath', 'playerdied', 'playerdie'], 'player_die'],
    [['heavy', 'smash', 'crush', 'bighit', 'critical'], 'hit_heavy'],
    [['deflect', 'block', 'parry', 'guard'], 'deflect'],
    [['death', 'died', 'kill', 'expire'], 'monster_die'],
    [['flee', 'panic', 'retreat', 'scared'], 'monster_flee'],
    [['taunt', 'jeer', 'mock'], 'monster_taunt'],
    [['notice', 'alert', 'aggro', 'spot'], 'monster_notice'],
    [['growl', 'roar', 'telegraph', 'windup', 'charge'], 'monster_attack'],
    [['spawn', 'appear', 'emerge'], 'monster_spawn'],
    [['hurt', 'monster', 'creature', 'grunt'], 'monster_hurt'],
    [['footstep', 'step', 'foot', 'walk', 'sprint'], 'footstep'],
    [['land', 'thud', 'impactground'], 'land'],
    [['pop', 'burst'], 'mon_pop'],
    [['click', 'uiclick', 'menu', 'button', 'select', 'confirm'], 'ui_click'],
    [['hover', 'focus', 'blip'], 'ui_hover'],
    [['pickup', 'collect', 'coin'], 'pickup'],
    [['hit', 'impact', 'thock', 'strike', 'bonk'], 'hit_light'],
    [['stick', 'wood', 'plank'], 'prop_stick'],
  ];

  const resolved = new Map();

  function resolve(id) {
    if (defs.has(id)) return id;
    const cached = resolved.get(id);
    if (cached !== undefined) return cached;

    let best = EXPLICIT[id] ?? null;
    if (best && !defs.has(best)) best = null;   // typo guard, never silently wrong
    if (!best) {
      const norm = String(id).toLowerCase().replace(/[^a-z0-9]/g, '');
      for (const [keys, target] of ALIAS) {
        for (const k of keys) {
          if (norm.includes(k)) { best = target; break; }
        }
        if (best) break;
      }
    }
    resolved.set(id, best);
    return best;
  }

  return { defs, resolve, kinds: KINDS, surfaces: SURFACES };
}
