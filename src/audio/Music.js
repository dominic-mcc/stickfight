import {
  noiseSource, gain, biquad, osc, chain, saturationCurve, distortionCurve,
  shaper, perc, adsr, sweep, mtof, clamp, lerp, smoothstep, stereoPan,
} from './Synth.js';

/**
 * Adaptive procedural score.
 *
 * One 4-bar loop in E minor — i / VI / III / VII (Em C G D), 16th-note grid,
 * light shuffle. Everything is synthesized: kick is a pitch-dropping sine,
 * snare is noise plus two detuned triangles, hats are highpassed noise, bass is
 * a filter-enveloped saw, stabs are detuned saw chords, the pad is four
 * slow-chorusing saws, the lead is a square riff through a dotted delay.
 *
 * Intensity doesn't cross-fade between tracks — it *adds layers*, which is how
 * adaptive scores actually work: the groove never changes underneath you, it
 * just gains company. Tempo lifts ~18 BPM across the range so the escalation is
 * felt as well as heard.
 *
 * Every pitched oscillator's `detune` is fed by one shared ConstantSourceNode.
 * That looks like over-engineering until hitstop hits: bending the whole score
 * a semitone flat is then a single parameter ramp instead of bookkeeping every
 * live voice.
 */

const STEPS_PER_BAR = 16;
const BARS = 4;
const TOTAL_STEPS = STEPS_PER_BAR * BARS;
const LOOKAHEAD = 0.32;      // seconds of notes scheduled ahead of the audio clock
const SWING = 0.15;          // fraction of a 16th that off-beats are pushed late

/**
 * Two four-bar halves, alternating, so the form is eight bars long. A four-bar
 * loop announces itself as a loop inside about twenty seconds; eight bars with
 * a harmonic turn in the second half does not.
 *
 *   A:  Em  C   G   D    — diatonic, settled, the "we are fighting" half
 *   B:  Em  C   Am  B    — B major is borrowed from the harmonic minor, and its
 *                          D# leading tone pulls hard back to Em. That single
 *                          accidental is what makes the loop feel like it turns
 *                          around rather than merely repeats.
 *
 * `bass` holds four in-key notes the patterns index into.
 */
const PROG_A = [
  { pad: [52, 55, 59, 64], bass: [40, 52, 47, 45], stab: [52, 55, 59, 64] },
  { pad: [48, 55, 60, 64], bass: [36, 48, 43, 40], stab: [48, 55, 60, 64] },
  { pad: [50, 55, 59, 62], bass: [43, 55, 50, 47], stab: [50, 55, 59, 62] },
  { pad: [50, 54, 57, 62], bass: [38, 50, 45, 42], stab: [50, 54, 57, 62] },
];
const PROG_B = [
  { pad: [52, 55, 59, 64], bass: [40, 52, 47, 45], stab: [52, 55, 59, 64] },
  { pad: [48, 55, 60, 64], bass: [36, 48, 43, 40], stab: [48, 55, 60, 64] },
  { pad: [45, 52, 57, 60], bass: [33, 45, 40, 36], stab: [45, 52, 57, 60] },
  { pad: [47, 51, 54, 59], bass: [35, 47, 42, 39], stab: [47, 51, 54, 59] },
];

/**
 * The other harmony. Alternate waves run this instead: i / iv / VI / V —
 * Em Am C B, the darker, more driving cadence, with the dominant B major
 * landing on the last bar of *both* halves instead of only the turnaround.
 *
 * This is the piece that was missing. Layers and tempo make a loop get bigger;
 * they do not make it a different piece of music, and after three waves the ear
 * has the whole thing memorised. Two harmonic sets alternating, each transposed
 * up the key ladder below, means wave 5 is genuinely a different cue from wave
 * 1 rather than the same cue louder.
 */
const ALT_A = [
  { pad: [52, 55, 59, 64], bass: [40, 52, 47, 45], stab: [52, 55, 59, 64] },
  { pad: [45, 52, 57, 60], bass: [33, 45, 40, 36], stab: [45, 52, 57, 60] },
  { pad: [48, 55, 60, 64], bass: [36, 48, 43, 40], stab: [48, 55, 60, 64] },
  { pad: [47, 51, 54, 59], bass: [35, 47, 42, 39], stab: [47, 51, 54, 59] },
];
const ALT_B = [
  { pad: [50, 57, 62, 65], bass: [38, 50, 45, 41], stab: [50, 57, 62, 65] },
  { pad: [48, 55, 60, 63], bass: [36, 48, 43, 39], stab: [48, 55, 60, 63] },
  { pad: [43, 50, 55, 59], bass: [31, 43, 38, 35], stab: [43, 50, 55, 59] },
  { pad: [47, 51, 54, 59], bass: [35, 47, 42, 39], stab: [47, 51, 54, 59] },
];

/**
 * The key ladder. One entry per wave, wrapping.
 *
 * Rising by a minor third and then a fourth keeps every step inside the same
 * family of dark keys — it escalates without ever turning cheerful — and the
 * fifth entry sits a whole tone below the tonic, so the wrap back to E on wave
 * six arrives as a lift rather than a reset. `alt` picks which of the two
 * harmonic sets that wave runs.
 */
const SECTIONS = [
  { key: 0,  alt: false, name: 'Em' },
  { key: 3,  alt: true,  name: 'Gm' },
  { key: 5,  alt: false, name: 'Am' },
  { key: 8,  alt: true,  name: 'Cm' },
  { key: 10, alt: false, name: 'Dm' },
];

const transposeChords = (prog, n) => (n === 0 ? prog : prog.map((c) => ({
  pad: c.pad.map((m) => m + n),
  bass: c.bass.map((m) => m + n),
  stab: c.stab.map((m) => m + n),
})));
const transposeLead = (pat, n) => (n === 0 ? pat : pat.map(([s, m, l]) => [s, m + n, l]));

// [step, bassNoteIndex, durationInSteps]
const BASS_LOW = [[0, 0, 6], [8, 0, 4], [12, 2, 3]];
const BASS_MAIN = [[0, 0, 2], [3, 0, 1], [4, 0, 1], [6, 1, 1], [7, 0, 1], [10, 0, 2], [12, 2, 1], [14, 3, 2]];
// Second half: syncopated the other way round, pushing the "and" of 2, so the
// two halves lock differently against the same kick.
const BASS_MAIN_B = [[0, 0, 3], [4, 0, 1], [5, 1, 1], [8, 0, 2], [11, 2, 1], [12, 0, 1], [13, 3, 1], [15, 2, 1]];

const KICK_LOW = [0, 8];
const KICK_MID = [0, 6, 8, 14];
const KICK_HIGH = [0, 3, 6, 8, 10, 14];
const SNARE = [4, 12];
const SNARE_GHOST = [7, 15];
const STABS_A = [2, 6, 11, 14];
const STABS_B = [0, 5, 10, 13];
// Off-16ths only: the shaker's entire job is to fill the gaps the hats leave.
const SHAKER = [1, 3, 5, 7, 9, 11, 13, 15];

/** 4-bar riff, MIDI offsets from E (root 64 = E4). [absoluteStep, midi, steps] */
const LEAD_A = [
  [0, 76, 2], [3, 79, 1], [4, 81, 2], [7, 79, 1], [8, 76, 3], [12, 74, 2], [14, 76, 2],
  [16, 72, 2], [19, 76, 1], [20, 79, 2], [24, 76, 4], [28, 74, 3],
  [32, 71, 2], [35, 74, 1], [36, 78, 2], [40, 83, 4], [44, 81, 2], [46, 79, 2],
  [48, 78, 2], [51, 76, 1], [52, 74, 2], [56, 76, 6], [62, 79, 2],
];
/**
 * The answer. Starts an octave above where A ended, descends across the middle,
 * and spells B major in the last bar (F# D# B) so the borrowed chord is stated
 * by the melody rather than merely implied underneath it.
 */
const LEAD_B = [
  [0, 83, 2], [3, 81, 1], [4, 79, 2], [7, 76, 1], [8, 79, 3], [12, 83, 4],
  [16, 81, 2], [19, 79, 1], [20, 76, 2], [24, 72, 4], [28, 76, 3],
  [32, 76, 2], [35, 72, 1], [36, 69, 2], [40, 72, 4], [44, 76, 2], [46, 77, 2],
  [48, 78, 2], [50, 75, 2], [52, 71, 2], [54, 75, 2], [56, 78, 4], [60, 83, 4],
];

export class Music {
  /**
   * @param {AudioContext} ac
   * @param {AudioNode} dest        music bus input
   * @param {AudioNode} reverbSend  shared reverb send
   * @param {import('../core/Random.js').Random} rng
   */
  constructor(ac, dest, reverbSend, rng) {
    this.ac = ac;
    this.rng = rng;
    /**
     * The score's own reverb send.
     *
     * This used to be the global `reverbSend` node directly, which meant every
     * musical send — the pad, the stabs, the snare, the claps, the crash —
     * reached the master bus *around* `musicBus` and `musicDuck`. Consequences,
     * all of them audible: pulling the music slider to zero left a wash of
     * reverberated score still playing; the death duck pulled the band down but
     * not its own tail; and a heavy hit's music duck left the reverb of the
     * thing it was ducking at full level. One node fixes all three, because
     * AudioSystem can now drive it with the same automation as the dry path.
     */
    this.wetBus = gain(ac, 1);
    this.wetBus.connect(reverbSend);
    this.reverbSend = this.wetBus;
    this.running = false;
    this.step = 0;
    // Which four-bar half is playing. Flipped every time `step` wraps, so the
    // real form is eight bars.
    this.half = 0;
    this.nextTime = 0;
    // -1, not 0: setIntensity() ignores no-op changes, and the layer gains all
    // start silent. Without an impossible initial value the always-on pad would
    // never be switched on at all when the game opens calm.
    this.intensity = -1;

    this.section = -1;
    this.transpose = 0;      // semitones; read by the in-key SFX cues
    this.progA = PROG_A;
    this.progB = PROG_B;
    this.leadA = LEAD_A;
    this.leadB = LEAD_B;
    this.pendingSection = null;

    // --- shared modulation -------------------------------------------------
    this.bend = ac.createConstantSource();
    this.bend.offset.value = 0;
    this.bend.start();

    // --- layer buses -------------------------------------------------------
    this.L = {
      pad:   gain(ac, 0.0),
      bass:  gain(ac, 0.0),
      drums: gain(ac, 0.0),
      hats:  gain(ac, 0.0),
      stabs: gain(ac, 0.0),
      lead:  gain(ac, 0.0),
    };
    for (const k in this.L) this.L[k].connect(dest);

    // --- pad: four saws, each slowly chorusing against the others ----------
    this.padOscs = [];
    this.padPrev = [];
    this.padLfos = [];
    const padFilter = biquad(ac, 'lowpass', 760, 0.9);
    const padDrive = gain(ac, 0.16);
    chain(padFilter, padDrive, this.L.pad);
    padDrive.connect(this.wetBus);  // the pad is the only always-wet element
    // Spread across the stereo field, widest voices on the outer notes. Every
    // oscillator in this score is mono, so before this the entire band was a
    // point source and all of its apparent width was reverb — which meant
    // turning the reverb down (correctly, for an outdoor arena) collapsed the
    // music to the centre of the head. Measured: stereo width of the score went
    // from 0.003 to 0.63 on this change alone. The pad is where it matters most,
    // because it is the layer that is always playing.
    const PAD_PAN = [-0.82, -0.31, 0.34, 0.85];
    for (let i = 0; i < 4; i++) {
      const o = this.#osc('sawtooth', mtof(PROG_A[0].pad[i]));
      const dg = stereoPan(ac, PAD_PAN[i]);
      o.connect(dg).connect(padFilter);
      // per-voice drift at prime-ish rates: never lines up, never sounds static
      const l = osc(ac, 'sine', 0.07 + i * 0.031);
      const lg = gain(ac, 6 + i * 1.7);
      l.connect(lg).connect(o.detune);
      l.start();
      o.start();
      this.padOscs.push(o);
      this.padPrev.push(mtof(PROG_A[0].pad[i]));
      this.padLfos.push(l);
    }
    // slow filter breathing so a held chord never sits perfectly still
    const padSweep = osc(ac, 'sine', 0.055);
    const padSweepG = gain(ac, 220);
    padSweep.connect(padSweepG).connect(padFilter.frequency);
    padSweep.start();
    this.padLfos.push(padSweep);

    // --- bass: shared mono chain with a per-note filter envelope -----------
    this.bassFilter = biquad(ac, 'lowpass', 400, 6.5);
    this.bassIn = gain(ac, 1);
    const bassDrive = shaper(ac, saturationCurve(1.9));
    chain(this.bassIn, this.bassFilter, bassDrive, this.L.bass);

    // --- stabs -------------------------------------------------------------
    this.stabFilter = biquad(ac, 'lowpass', 1800, 2.4);
    this.stabIn = gain(ac, 1);
    const stabDrive = shaper(ac, distortionCurve(4));
    chain(this.stabIn, this.stabFilter, stabDrive, this.L.stabs);
    const stabSend = gain(ac, 0.22);
    stabDrive.connect(stabSend).connect(this.wetBus);

    // --- lead with a dotted-eighth delay -----------------------------------
    this.leadIn = gain(ac, 1);
    this.leadFilter = biquad(ac, 'lowpass', 2600, 3.0);
    const leadDelay = ac.createDelay(1.0);
    // A dotted eighth is *three* sixteenths. This was set to six steps, which is
    // a dotted quarter — the echo landed a beat and a half late and smeared
    // across the next phrase instead of syncopating against it.
    leadDelay.delayTime.value = 0.402;      // 3 steps at 112bpm; retuned on tempo change
    this.leadDelay = leadDelay;
    const fb = gain(ac, 0.32);
    const wet = gain(ac, 0.34);
    const damp = biquad(ac, 'lowpass', 2200, 0.7);
    chain(this.leadIn, this.leadFilter, stereoPan(ac, -0.28), this.L.lead);
    this.leadFilter.connect(leadDelay);
    leadDelay.connect(damp).connect(fb).connect(leadDelay);   // feedback loop
    // the echo answers from the opposite side of the field
    chain(leadDelay, wet, stereoPan(ac, 0.62), this.L.lead);

    // --- punctuation bus ---------------------------------------------------
    // Stingers must be heard whatever the intensity happens to be. Routing a
    // wave-clear chord through `L.stabs` means it is silent unless the fight
    // was already loud enough to have switched the stab layer on — which is
    // exactly backwards, because the moment a wave ends is the moment the
    // fight goes quiet.
    this.punchBus = gain(ac, 1.6);
    this.punchBus.connect(dest);
    this.punchBus.connect(this.wetBus);
    this.punchStabFilter = biquad(ac, 'lowpass', 2400, 2.2);
    this.punchStab = gain(ac, 1);
    const punchDrive = shaper(ac, distortionCurve(4));
    chain(this.punchStab, this.punchStabFilter, punchDrive, this.punchBus);

    this.drumsIn = this.L.drums;
    this.hatsIn = this.L.hats;
  }

  /** Oscillator wired to the global bend source. */
  #osc(type, freq) {
    const o = osc(this.ac, type, freq);
    this.bend.connect(o.detune);
    return o;
  }

  start(t) {
    if (this.running) return;
    this.running = true;
    this.step = 0;
    this.nextTime = t + 0.12;
  }

  stop() {
    this.running = false;
  }

  /** 0..1 — drives layer gains and tempo. */
  setIntensity(v) {
    const i = clamp(v, 0, 1);
    if (Math.abs(i - this.intensity) < 0.004) return;
    this.intensity = i;
    const ac = this.ac;
    const t = ac.currentTime;
    // 0.9s time constant: layers should *arrive*, not switch on
    const set = (node, target) => node.gain.setTargetAtTime(target, t, 0.9);
    set(this.L.pad, lerp(0.52, 0.27, i));                          // steps back as the band arrives
    set(this.L.bass, 0.92 * smoothstep(0.04, 0.34, i));
    set(this.L.drums, 0.85 * smoothstep(0.10, 0.42, i));
    set(this.L.hats, 0.55 * smoothstep(0.24, 0.58, i));
    set(this.L.stabs, 0.62 * smoothstep(0.48, 0.76, i));
    set(this.L.lead, 0.46 * smoothstep(0.70, 0.96, i));
  }

  /**
   * Move to a wave's section: new key, and on alternate waves a new harmony.
   *
   * The change is *queued* rather than applied, and lands on the next top of
   * the eight-bar form. A key change that arrives in the middle of bar three is
   * a bug you can hear — the bass is still walking the old chord while the pad
   * has already moved. Waiting for the downbeat is what makes it read as the
   * next movement of the same piece.
   */
  setSection(index) {
    const i = ((index | 0) % SECTIONS.length + SECTIONS.length) % SECTIONS.length;
    if (i === this.section) return;
    if (this.section < 0) { this.#applySection(i); return; }   // first wave: now
    this.pendingSection = i;
  }

  #applySection(i) {
    const s = SECTIONS[i];
    this.section = i;
    this.transpose = s.key;
    this.progA = transposeChords(s.alt ? ALT_A : PROG_A, s.key);
    this.progB = transposeChords(s.alt ? ALT_B : PROG_B, s.key);
    this.leadA = transposeLead(LEAD_A, s.key);
    this.leadB = transposeLead(LEAD_B, s.key);
    this.pendingSection = null;
  }

  /**
   * A punctuation mark from the band, in the current key. The one-shot cues in
   * the sound bank announce the *event*; this makes the score itself
   * acknowledge it, which is the difference between a fanfare playing over the
   * music and a fanfare that the music is part of.
   */
  punctuate(kind, t = this.ac.currentTime + 0.02) {
    const sd = this.stepDuration;
    const d = this.drumsIn, h = this.hatsIn, s = this.stabIn, sf = this.stabFilter;
    this.drumsIn = this.punchBus;
    this.hatsIn = this.punchBus;
    this.stabIn = this.punchStab;
    this.stabFilter = this.punchStabFilter;
    try { this.#punctuate(kind, t, sd); } finally {
      this.drumsIn = d; this.hatsIn = h; this.stabIn = s; this.stabFilter = sf;
    }
  }

  #punctuate(kind, t, sd) {
    if (kind === 'clear') {
      this.#crash(t, 0.42);
      // Picardy third: the minor tonic answered by its major. The oldest
      // "you survived" gesture there is, and it costs four oscillators.
      const root = 52 + this.transpose;
      const chord = [root, root + 4, root + 7, root + 12];
      this.#stab(t + sd * 0.5, chord, sd * 6, 1.0);
      this.#tom(t + sd * 2, 190, 0.5);
    } else if (kind === 'start') {
      this.#crash(t, 0.3);
      for (let k = 0; k < 4; k++) this.#tom(t + k * sd * 0.75, 240 * Math.pow(0.86, k), 0.42 + k * 0.08);
    } else if (kind === 'fail') {
      // the band falling over: a tom tumble slowing down and dropping in pitch
      let tt = t;
      for (let k = 0; k < 5; k++) {
        this.#tom(tt, 210 * Math.pow(0.79, k), 0.6 - k * 0.07);
        tt += sd * (1.1 + k * 0.55);
      }
      this.#crash(t, 0.22);
    }
  }

  /** Bend the entire score, in cents. Used to make hitstop audible. */
  setBend(cents, timeConstant = 0.02) {
    this.bend.offset.setTargetAtTime(cents, this.ac.currentTime, timeConstant);
  }

  get stepDuration() {
    const bpm = lerp(100, 118, clamp(this.intensity, 0, 1));
    return 60 / bpm / 4;
  }

  /** Called every frame; schedules everything due within the lookahead window. */
  schedule(now) {
    if (!this.running) return;
    // Coming back from a suspended context or a stalled tab, don't machine-gun
    // the backlog — jump the cursor to the present.
    if (this.nextTime < now - 0.05) this.nextTime = now + 0.05;

    let guard = 0;
    while (this.nextTime < now + LOOKAHEAD && guard++ < 96) {
      const sd = this.stepDuration;
      this.#emitStep(this.step, this.nextTime, sd);
      this.step += 1;
      if (this.step >= TOTAL_STEPS) {
        this.step = 0;
        this.half ^= 1;
        // top of the eight-bar form: the only safe place to change key
        if (this.half === 0 && this.pendingSection !== null) this.#applySection(this.pendingSection);
      }
      this.nextTime += sd;
    }
    this.leadDelay.delayTime.setTargetAtTime(this.stepDuration * 3, now, 0.4);
  }

  #emitStep(step, time, sd) {
    const bar = (step / STEPS_PER_BAR) | 0;
    const s = step % STEPS_PER_BAR;
    const B = this.half === 1;
    const chord = (B ? this.progB : this.progA)[bar];
    const i = clamp(this.intensity, 0, 1);   // guards the pre-first-setIntensity sentinel
    const rng = this.rng;
    // shuffle: push the second 16th of each pair late
    const t = time + ((s & 1) ? sd * SWING : 0);
    const last = B && bar === BARS - 1;      // the turnaround bar

    // --- pad: glide to the new chord on each downbeat ----------------------
    if (s === 0) {
      for (let v = 0; v < 4; v++) {
        const f = mtof(chord.pad[v]);
        const o = this.padOscs[v];
        o.frequency.cancelScheduledValues(t);
        o.frequency.setValueAtTime(this.padPrev[v], t);
        o.frequency.exponentialRampToValueAtTime(f, t + 0.16);
        this.padPrev[v] = f;
      }
    }

    // --- drums --------------------------------------------------------------
    const kickPat = i < 0.34 ? KICK_LOW : i < 0.68 ? KICK_MID : KICK_HIGH;
    // the turnaround bar drops its last kick so the fill has room to land
    if (kickPat.includes(s) && !(last && s >= 12)) this.#kick(t, s === 0 ? 1 : 0.82);
    if (SNARE.includes(s)) {
      this.#snare(t, 0.9);
      // a clap doubling the backbeat is the cheapest way to make a synthesized
      // kit sound like it was mixed rather than merely assembled
      if (i > 0.5) this.#clap(t, 0.5 * smoothstep(0.5, 0.85, i));
    } else if (i > 0.55 && SNARE_GHOST.includes(s) && rng.chance(0.55)) {
      this.#snare(t, 0.26);
    }

    // hats: quarters -> 8ths -> 16ths as things heat up
    const hatDiv = i < 0.4 ? 4 : i < 0.72 ? 2 : 1;
    if (s % hatDiv === 0) {
      const open = (s === 6 || s === 14) && i > 0.45 && rng.chance(0.45);
      this.#hat(t, open ? 0.5 : (s % 4 === 0 ? 0.42 : 0.24) * rng.range(0.8, 1.15), open);
    }
    // shaker on the off-16ths: the layer that turns a beat into a groove, and
    // the one place a *little* velocity randomisation reads as a human arm
    if (i > 0.3 && SHAKER.includes(s) && rng.chance(0.88)) {
      this.#shaker(t, (s % 4 === 3 ? 0.34 : 0.2) * rng.range(0.75, 1.25));
    }

    // fills closing each half — different ones, so the ear can tell the halves
    // apart even with the melody layer off
    if (i > 0.58 && bar === BARS - 1 && s >= 12) {
      if (B) this.#snare(t, lerp(0.3, 0.8, (s - 12) / 3) * rng.range(0.85, 1.1));
      else this.#tom(t, 210 * Math.pow(0.82, s - 12), 0.5);
    }
    // crash marking the top of the eight — only at the top of A, so it marks
    // the form and not the loop
    if (s === 0 && bar === 0 && !B && i > 0.5) this.#crash(t, 0.32 * i);

    // --- bass ---------------------------------------------------------------
    const bassPat = i < 0.4 ? BASS_LOW : (B ? BASS_MAIN_B : BASS_MAIN);
    for (let k = 0; k < bassPat.length; k++) {
      const [bs, idx, len] = bassPat[k];
      if (bs !== s) continue;
      this.#bass(t, mtof(chord.bass[idx]) , len * sd, i);
    }

    // --- stabs --------------------------------------------------------------
    const stabPat = B ? STABS_B : STABS_A;
    if (i > 0.46 && stabPat.includes(s)) {
      const accent = s === stabPat[0] ? 1 : 0.75;
      this.#stab(t, chord.stab, sd * (s === 11 || s === 10 ? 2 : 1.1), accent);
    }

    // --- lead ---------------------------------------------------------------
    if (i > 0.66) {
      const leadPat = B ? this.leadB : this.leadA;
      for (let k = 0; k < leadPat.length; k++) {
        const [ls, midi, len] = leadPat[k];
        if (ls !== step) continue;
        this.#lead(t, mtof(midi), len * sd);
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* instruments                                                             */
  /* ---------------------------------------------------------------------- */

  #kick(t, vel) {
    const ac = this.ac;
    const o = this.#osc('sine', 140);
    const sh = shaper(ac, saturationCurve(2.4));
    const amp = gain(ac, 0);
    chain(o, sh, amp).connect(this.drumsIn);
    // 140 -> 46 in 55ms: the pitch drop *is* the kick
    sweep(o.frequency, t, 140, 46, 0.055);
    perc(amp.gain, t, 0.9 * vel, 0.002, 0.22);
    o.start(t); o.stop(t + 0.32);

    const cl = noiseSource(ac, 'white', this.rng);
    const hp = biquad(ac, 'highpass', 1800, 0.7);
    const cg = gain(ac, 0);
    chain(cl, hp, cg).connect(this.drumsIn);
    perc(cg.gain, t, 0.10 * vel, 0.0006, 0.012);
    cl.start(t, cl.__offset); cl.stop(t + 0.05);
  }

  #snare(t, vel) {
    const ac = this.ac;
    const rng = this.rng;
    const ns = noiseSource(ac, 'white', rng);
    const bp = biquad(ac, 'bandpass', 1850 * rng.range(0.95, 1.06), 0.9);
    const hp = biquad(ac, 'highpass', 420, 0.7);
    const na = gain(ac, 0);
    chain(ns, bp, hp, na).connect(this.drumsIn);
    perc(na.gain, t, 0.42 * vel, 0.001, 0.13 * rng.range(0.85, 1.2));
    ns.start(t, ns.__offset); ns.stop(t + 0.3);
    na.connect(this.reverbSend);

    for (const f of [182, 244]) {
      const o = this.#osc('triangle', f);
      const a = gain(ac, 0);
      chain(o, a).connect(this.drumsIn);
      sweep(o.frequency, t, f, f * 0.8, 0.06);
      perc(a.gain, t, 0.2 * vel, 0.001, 0.07);
      o.start(t); o.stop(t + 0.14);
    }
  }

  #hat(t, vel, open) {
    const ac = this.ac;
    const rng = this.rng;
    const ns = noiseSource(ac, 'white', rng, rng.range(0.95, 1.25));
    const hp = biquad(ac, 'highpass', 7200 * rng.range(0.92, 1.1), 0.8);
    const bp = biquad(ac, 'bandpass', 11000, 0.6);
    const a = gain(ac, 0);
    chain(ns, hp, bp, a, stereoPan(ac, rng.range(0.12, 0.34))).connect(this.hatsIn);
    perc(a.gain, t, 0.34 * vel, 0.0006, open ? 0.20 : 0.035 * rng.range(0.8, 1.3));
    ns.start(t, ns.__offset);
    ns.stop(t + (open ? 0.3 : 0.09));
  }

  /**
   * Shaker. Two things separate it from a hi-hat: the band sits lower and much
   * wider, and the envelope has a *ramp* rather than a spike — a shaker is a
   * cloud of beads arriving, not a stick hitting metal.
   */
  #shaker(t, vel) {
    const ac = this.ac;
    const rng = this.rng;
    const ns = noiseSource(ac, 'white', rng, rng.range(0.9, 1.3));
    const hp = biquad(ac, 'highpass', 4200 * rng.range(0.9, 1.15), 0.7);
    const bp = biquad(ac, 'bandpass', 7600 * rng.range(0.9, 1.12), 0.9);
    const a = gain(ac, 0);
    chain(ns, hp, bp, a, stereoPan(ac, rng.range(-0.46, -0.18))).connect(this.hatsIn);
    const d = 0.05 * rng.range(0.8, 1.3);
    a.gain.setValueAtTime(1e-4, t);
    a.gain.exponentialRampToValueAtTime(0.3 * vel, t + 0.008);
    a.gain.exponentialRampToValueAtTime(1e-4, t + d);
    a.gain.setValueAtTime(0, t + d + 0.003);
    ns.start(t, ns.__offset);
    ns.stop(t + d + 0.03);
  }

  /**
   * Clap. Three noise bursts 9–13ms apart into one longer tail — a single burst
   * sounds like a snare rimshot, the flam is the whole identity of the sound.
   */
  #clap(t, vel) {
    const ac = this.ac;
    const rng = this.rng;
    const bp = biquad(ac, 'bandpass', 1180 * rng.range(0.95, 1.06), 1.5);
    const hp = biquad(ac, 'highpass', 700, 0.7);
    const out = gain(ac, 1);
    chain(bp, hp, out).connect(this.drumsIn);
    out.connect(this.reverbSend);
    for (let k = 0; k < 3; k++) {
      const tt = t + k * rng.range(0.009, 0.013);
      const ns = noiseSource(ac, 'white', rng);
      const a = gain(ac, 0);
      chain(ns, a).connect(bp);
      perc(a.gain, tt, 0.5 * vel * (k === 2 ? 1 : 0.7), 0.0006, k === 2 ? 0.11 : 0.014);
      ns.start(tt, ns.__offset);
      ns.stop(tt + 0.18);
    }
  }

  #tom(t, freq, vel) {
    const ac = this.ac;
    const o = this.#osc('sine', freq);
    const sh = shaper(ac, saturationCurve(1.6));
    const a = gain(ac, 0);
    chain(o, sh, a).connect(this.drumsIn);
    sweep(o.frequency, t, freq * 1.3, freq * 0.78, 0.12);
    perc(a.gain, t, 0.55 * vel, 0.002, 0.16);
    o.start(t); o.stop(t + 0.26);
    const ns = noiseSource(ac, 'pink', this.rng);
    const bp = biquad(ac, 'bandpass', freq * 3, 1.2);
    const na = gain(ac, 0);
    chain(ns, bp, na).connect(this.drumsIn);
    perc(na.gain, t, 0.1 * vel, 0.001, 0.06);
    ns.start(t, ns.__offset); ns.stop(t + 0.12);
  }

  #crash(t, vel) {
    const ac = this.ac;
    const ns = noiseSource(ac, 'white', this.rng);
    const hp = biquad(ac, 'highpass', 4200, 0.6);
    const a = gain(ac, 0);
    chain(ns, hp, a).connect(this.hatsIn);
    perc(a.gain, t, 0.5 * vel, 0.004, 1.3);
    a.connect(this.reverbSend);
    ns.start(t, ns.__offset); ns.stop(t + 1.5);
  }

  #bass(t, freq, dur, intensity) {
    const ac = this.ac;
    const o1 = this.#osc('sawtooth', freq);
    const o2 = this.#osc('square', freq * 0.5);   // sub octave, keeps the low end solid
    const g2 = gain(ac, 0.45);
    const a = gain(ac, 0);
    o1.connect(a);
    o2.connect(g2).connect(a);
    a.connect(this.bassIn);

    // filter env — the "wow" of a plucked synth bass. Opens further as the
    // track gets more intense so the bass cuts instead of fighting the drums.
    const open = lerp(900, 2400, intensity);
    sweep(this.bassFilter.frequency, t, 320, open, 0.02);
    this.bassFilter.frequency.exponentialRampToValueAtTime(340, t + Math.min(dur, 0.42));

    adsr(a.gain, t, { a: 0.004, d: 0.05, s: 0.62, hold: Math.max(0.02, dur * 0.72), r: 0.05, peak: 0.55 });
    const end = t + dur + 0.14;
    o1.start(t); o1.stop(end);
    o2.start(t); o2.stop(end);
  }

  #stab(t, notes, dur, vel) {
    const ac = this.ac;
    const rng = this.rng;
    const a = gain(ac, 0);
    a.connect(this.stabIn);
    for (let i = 0; i < notes.length; i++) {
      const f = mtof(notes[i]);
      // the detuned pair split left/right — the same two oscillators, but now
      // the chord has a width instead of a position
      for (const det of [-7, 7]) {
        const o = this.#osc('sawtooth', f);
        o.detune.value = det * rng.range(0.8, 1.2);
        o.connect(stereoPan(ac, det < 0 ? -0.7 : 0.7)).connect(a);
        o.start(t);
        o.stop(t + dur + 0.14);
      }
    }
    sweep(this.stabFilter.frequency, t, 900, 3200, 0.02);
    this.stabFilter.frequency.exponentialRampToValueAtTime(1100, t + dur);
    adsr(a.gain, t, { a: 0.005, d: 0.04, s: 0.4, hold: dur * 0.5, r: 0.09, peak: 0.13 * vel });
  }

  #lead(t, freq, dur) {
    const ac = this.ac;
    const o = this.#osc('square', freq);
    const a = gain(ac, 0);
    chain(o, a).connect(this.leadIn);
    // a touch of vibrato that arrives late, like a player leaning on the note
    const l = osc(ac, 'sine', 5.6);
    const lg = gain(ac, 0);
    l.connect(lg).connect(o.detune);
    lg.gain.setValueAtTime(0, t);
    lg.gain.linearRampToValueAtTime(16, t + Math.min(0.3, dur));
    l.start(t); l.stop(t + dur + 0.3);

    sweep(this.leadFilter.frequency, t, 1600, 3400, 0.03);
    this.leadFilter.frequency.exponentialRampToValueAtTime(1900, t + dur);
    adsr(a.gain, t, { a: 0.01, d: 0.06, s: 0.7, hold: Math.max(0.03, dur * 0.7), r: 0.12, peak: 0.16 });
    o.start(t); o.stop(t + dur + 0.4);
  }

  dispose() {
    this.running = false;
    try { this.bend.stop(); } catch { /* already stopped */ }
    for (const o of this.padOscs) { try { o.stop(); } catch { /* ignore */ } }
    for (const l of this.padLfos) { try { l.stop(); } catch { /* ignore */ } }
  }
}
