import * as THREE from 'three';
import { LIGHTS, SKY, FOG, GRADE, AMBIENT, BLOOM, AO } from './look.js';

/**
 * WAVE MOOD — the sky, the sun and the grade escalate as the fight does.
 *
 * A shipped arena game does not light every wave identically. The first wave is
 * a bright afternoon; by the fourth the sun is on the deck, the shadows are
 * four times as long, the sky has gone from cobalt to bruised violet and the
 * torches finally matter. That escalation costs nothing at runtime — it is a
 * few uniform writes — and it is most of the difference between "one arena" and
 * "an arena you have been fighting in for a while".
 *
 * WHAT MOVES, AND WHY THOSE THINGS
 *
 *  - SUN ELEVATION. The single most expressive number. Dropping the key from
 *    31° to 15° takes every cast shadow in the arena from 1.7x an object's
 *    height to 3.7x and rakes the light across the stone pillars, which is what
 *    turns a flat field of props into a place with depth. It is also free:
 *    LightRig already re-fits and texel-snaps its ortho box every frame. 15° is
 *    the floor — below that a 4.5m pillar's shadow runs past the 15m half-extent
 *    of the shadow box and starts getting clipped mid-arena.
 *  - KEY COLOUR AND INTENSITY. The key WARMS and gets BRIGHTER, which looks
 *    backwards until you do the arithmetic: irradiance on the arena floor scales
 *    with sin(elevation), so dropping the sun from 31° to 16° halves the light
 *    on the one surface the whole look is judged on. The first version of this
 *    file dimmed the key on the way down as well and the ember mood came out as
 *    a violet-grey murk with no floor left in it. Each mood compensates about
 *    two thirds of the cosine loss — enough to keep the ground readable, not so
 *    much that the sun-facing side of every pillar clips. The rim also goes *up*
 *    as the sun goes down, so the player silhouette gains separation exactly as
 *    the background loses light.
 *  - AMBIENT COMES DOWN, NOT UP. The hemisphere sky term and the env probe both
 *    weaken and desaturate toward dusk. They are the only cool sources lighting
 *    an up-facing normal, and leaving them at afternoon strength while the warm
 *    key falls is precisely the failure look.js rule 1 describes: the floor
 *    takes its colour from a blue dome and the game reads as night.
 *  - SKY PALETTE. The dome shader's uniforms, lerped live.
 *  - GRADE. Split-tone strength, saturation, vignette and bloom all lift toward
 *    dusk. Contrast rises with them, because a low-key frame with no black
 *    point is just a murky one.
 *  - AO. Contact darkening gets slightly stronger as the sun drops: the lower
 *    the key, the more of the frame is ambient, and ambient is exactly what
 *    occlusion removes.
 *
 * WHAT DOES NOT MOVE: the baked PMREM probe. Re-running PMREMGenerator on a
 * wave change would be a 3-5ms hitch and — worse — a hard pop in the middle of
 * a 2.6s crossfade, because the probe cannot be interpolated. The hemisphere
 * light carries the ambient hue shift instead; it is live, it is free, and with
 * the probe running at 0.32-0.38 intensity nobody can tell which of the two did
 * the work.
 */

const DEG = Math.PI / 180;

/**
 * One entry per wave; the last one repeats for every wave beyond it. Read this
 * top to bottom and you are reading the game's afternoon.
 */
export const MOODS = [
  {
    name: 'afternoon',
    sunAz: 66, sunEl: 31,
    key: LIGHTS.key.color, keyI: LIGHTS.key.intensity,
    rim: LIGHTS.rim.color, rimI: LIGHTS.rim.intensity,
    hemiSky: LIGHTS.hemi.sky, hemiGround: LIGHTS.hemi.ground, hemiI: LIGHTS.hemi.intensity,
    skyTop: SKY.top, skyMid: SKY.mid, skyHorizon: SKY.horizon, skyGround: SKY.ground,
    skySunI: SKY.sunIntensity, cloud: SKY.cloudAmount,
    fog: FOG.color, fogD: FOG.density,
    envI: AMBIENT.env,
    exposure: GRADE.exposure, saturation: GRADE.saturation, contrast: GRADE.contrast,
    split: GRADE.split, shadowTint: GRADE.shadowTint, highlightTint: GRADE.highlightTint,
    vignette: GRADE.vignette,
    bloom: BLOOM.strength,
    ao: AO.intensity,
  },
  {
    // Mid-afternoon tipping over. Barely a colour change — the tell is that the
    // shadows have visibly grown since the last wave.
    name: 'lengthening',
    sunAz: 74, sunEl: 26,
    key: '#fff1d4', keyI: 7.0,
    rim: '#d4e8ff', rimI: 1.30,
    hemiSky: '#a6c8ee', hemiGround: '#a2825f', hemiI: 0.52,
    skyTop: '#1a5fbd', skyMid: '#8fc0e6', skyHorizon: '#f6dcaf', skyGround: '#835e3b',
    skySunI: 4.9, cloud: 0.40,
    fog: '#ead2ac', fogD: 0.0082,
    envI: 0.37,
    exposure: 1.03, saturation: 1.11, contrast: 1.16,
    split: 0.42, shadowTint: '#7796da', highlightTint: '#fff2dc',
    vignette: 0.28,
    bloom: 0.52,
    ao: 0.88,
  },
  {
    // Golden hour proper. The key is genuinely amber now and every vertical in
    // the arena throws a 3x shadow across the floor.
    name: 'golden',
    sunAz: 84, sunEl: 21,
    key: '#ffe3ae', keyI: 8.3,
    rim: '#cfe6ff', rimI: 1.55,
    hemiSky: '#9dbce4', hemiGround: '#ae8055', hemiI: 0.48,
    skyTop: '#134fae', skyMid: '#84b1dc', skyHorizon: '#ffc282', skyGround: '#7a5334',
    skySunI: 5.2, cloud: 0.46,
    fog: '#efc48f', fogD: 0.0098,
    envI: 0.35,
    exposure: 1.05, saturation: 1.13, contrast: 1.18,
    split: 0.42, shadowTint: '#7396dc', highlightTint: '#ffe8c6',
    vignette: 0.30,
    bloom: 0.55,
    ao: 0.92,
  },
  {
    // Ember dusk, and where it stays. Held back deliberately from actual night:
    // the rim is at its strongest of the whole set, because the moment the
    // player silhouette stops reading against the ground the mood has cost more
    // than it bought.
    name: 'ember',
    sunAz: 96, sunEl: 15,
    key: '#ffcf92', keyI: 10.2,
    rim: '#c2dcff', rimI: 1.90,
    hemiSky: '#a5aed4', hemiGround: '#b07a4c', hemiI: 0.44,
    skyTop: '#123086', skyMid: '#7089c2', skyHorizon: '#ff9d52', skyGround: '#63402a',
    skySunI: 5.8, cloud: 0.52,
    fog: '#e69f63', fogD: 0.0122,
    envI: 0.32,
    exposure: 1.07, saturation: 1.17, contrast: 1.20,
    split: 0.40, shadowTint: '#6d8fda', highlightTint: '#ffdcae',
    vignette: 0.36,
    bloom: 0.60,
    ao: 0.96,
  },
];

const NUM_KEYS = [
  'sunAz', 'sunEl', 'keyI', 'rimI', 'hemiI', 'skySunI', 'cloud', 'fogD', 'envI',
  'exposure', 'saturation', 'contrast', 'split', 'vignette', 'bloom', 'ao',
];
const COL_KEYS = [
  'key', 'rim', 'hemiSky', 'hemiGround',
  'skyTop', 'skyMid', 'skyHorizon', 'skyGround',
  'fog', 'shadowTint', 'highlightTint',
];

/** Pre-parsed colours so nothing allocates on a wave change or per frame. */
const PARSED = MOODS.map((m) => {
  const out = { ...m };
  for (const k of COL_KEYS) out[k] = new THREE.Color(m[k]);
  return out;
});

export class Mood {
  /** Seconds to cross-fade between two moods. Long on purpose — a wave change
   *  should feel like the afternoon moving, not like a light switch. */
  static TRANSITION = 2.6;

  #from = {};
  #to = null;
  #cur = {};
  #t = 1;
  /** Brief exposure/bloom swell on the wave-start beat. */
  #swell = 0;
  #sunDir = new THREE.Vector3();
  #index = 0;

  constructor() {
    for (const k of NUM_KEYS) { this.#cur[k] = 0; this.#from[k] = 0; }
    for (const k of COL_KEYS) { this.#cur[k] = new THREE.Color(); this.#from[k] = new THREE.Color(); }
  }

  /** The live interpolated values. Read-only by convention. */
  get current() { return this.#cur; }
  get index() { return this.#index; }
  get name() { return PARSED[this.#index].name; }
  get sunDir() { return this.#sunDir; }

  /** Snap straight to a mood with no transition (boot). */
  set(waveOrIndex) {
    this.#index = Mood.#clampIndex(waveOrIndex);
    this.#to = PARSED[this.#index];
    for (const k of NUM_KEYS) { this.#cur[k] = this.#to[k]; this.#from[k] = this.#to[k]; }
    for (const k of COL_KEYS) { this.#cur[k].copy(this.#to[k]); this.#from[k].copy(this.#to[k]); }
    this.#t = 1;
  }

  /** EV.WAVE_START handler. Waves are 1-based; anything past the last mood holds. */
  goto(wave, { swell = true } = {}) {
    const next = Mood.#clampIndex(wave);
    if (next === this.#index && this.#t >= 1) {
      if (swell) this.#swell = 1;
      return;
    }
    for (const k of NUM_KEYS) this.#from[k] = this.#cur[k];
    for (const k of COL_KEYS) this.#from[k].copy(this.#cur[k]);
    this.#index = next;
    this.#to = PARSED[next];
    this.#t = 0;
    if (swell) this.#swell = 1;
  }

  static #clampIndex(wave) {
    const i = Math.max(0, Math.round(wave) - 1);
    return Math.min(i, PARSED.length - 1);
  }

  /**
   * Advance the crossfade and push every value into the live rig.
   * Allocation-free: every colour and vector here is pre-owned.
   */
  update(dt, rig) {
    const target = this.#to ?? PARSED[0];

    if (this.#t < 1) {
      this.#t = Math.min(1, this.#t + dt / Mood.TRANSITION);
      // smootherstep: the ends have zero first *and* second derivative, so a
      // 2.6s sky change has no detectable start or stop frame.
      const x = this.#t;
      const e = x * x * x * (x * (x * 6 - 15) + 10);
      // Indexed loops, not for..of: this runs every frame of a transition and
      // an iterator object per key per frame is exactly the kind of churn the
      // architecture contract bans from update paths.
      for (let i = 0; i < NUM_KEYS.length; i++) {
        const k = NUM_KEYS[i];
        this.#cur[k] = this.#from[k] + (target[k] - this.#from[k]) * e;
      }
      for (let i = 0; i < COL_KEYS.length; i++) {
        const k = COL_KEYS[i];
        this.#cur[k].copy(this.#from[k]).lerp(target[k], e);
      }
    }

    if (this.#swell > 0) this.#swell = Math.max(0, this.#swell - dt * 1.6);

    const c = this.#cur;
    const ce = Math.cos(c.sunEl * DEG);
    this.#sunDir.set(
      Math.sin(c.sunAz * DEG) * ce,
      Math.sin(c.sunEl * DEG),
      Math.cos(c.sunAz * DEG) * ce
    ).normalize();

    // Squared decay so the wave-start swell is a beat, not a fade.
    const swell = this.#swell * this.#swell;
    rig.apply(c, this.#sunDir, swell);
  }
}
