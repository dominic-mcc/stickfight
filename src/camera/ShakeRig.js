/**
 * Trauma-based screen shake (Squirrel Eiserloh's "Math for Game Programmers:
 * Juicing Your Cameras With Math", commonly credited as Mark's method in engine
 * code).
 *
 * The two decisions that make or break this:
 *
 *  - **Trauma is squared before it becomes displacement.** Trauma decays
 *    linearly, so shake = trauma² falls off as a quadratic: violent for the first
 *    third of its life, then gone. A linear mapping instead produces the classic
 *    amateur result — a long, apologetic wobble that reads as an earthquake
 *    rather than an impact.
 *  - **Displacement comes from smooth noise, never from `random()`.** Per-frame
 *    randomness is white noise; at 144Hz it turns into a buzz and at 30Hz into a
 *    strobe, i.e. it is framerate-dependent by construction. Sampling continuous
 *    value noise at a fixed frequency in *seconds* gives identical motion on
 *    every machine, and each axis walks its own curve so the camera tumbles
 *    instead of sliding along one diagonal.
 *
 * Shakes are additive: overlapping requests raise the same trauma pool and
 * blend their frequency/decay, so a combo landing three hits in half a second
 * escalates instead of restarting.
 */

const MAX_POS = 0.30;   // metres of translation at full trauma
const MAX_POS_Y = 0.22;
const MAX_POS_Z = 0.11;
const MAX_YAW = 0.038;  // radians
const MAX_PITCH = 0.030;
const MAX_ROLL = 0.075; // roll is the loudest channel — it sells impact without breaking framing

// Deliberately non-harmonic per-axis frequency ratios. Integer multiples would
// re-phase every cycle and the camera would trace a repeating figure.
const F_X = 1.0, F_Y = 1.183, F_Z = 0.847;
const F_YAW = 1.319, F_PITCH = 0.911, F_ROLL = 0.733;

/** Integer hash → [-1, 1]. */
function hash1(n) {
  n = (n << 13) ^ n;
  const m = (n * (n * n * 15731 + 789221) + 1376312589) & 0x7fffffff;
  return 1 - m / 1073741824;
}

/** 1D value noise with a smoothstep ease — C1 continuous, so no velocity pops. */
function noise1(x, seed) {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  const a = hash1(i + seed * 7919);
  const b = hash1(i + 1 + seed * 7919);
  return a + (b - a) * u;
}

/**
 * Two octaves. The second is the punch: a fast, quieter layer that gives the
 * first few frames a hard edge so the shake starts sharp instead of swelling.
 */
function fbm2(t, seed) {
  return noise1(t, seed) * 0.76 + noise1(t * 2.37 + 31.7, seed + 5) * 0.30;
}

export class ShakeRig {
  trauma = 0;

  // Outputs, read by the camera after it has placed itself.
  posX = 0; posY = 0; posZ = 0;
  yaw = 0; pitch = 0; roll = 0;

  #time = 0;
  #freq = 24;      // Hz-ish; noise samples per second
  #decay = 1.8;    // trauma units per second

  /**
   * @param amplitude 0..1 trauma to add
   * @param duration  seconds this contribution should take to die
   * @param frequency optional shake rate override
   */
  add(amplitude, duration = 0.35, frequency = 0) {
    const amp = Math.min(1, Math.max(0, amplitude || 0));
    if (amp <= 0) return;

    // Blend the new request's character into the pool, weighted by how much of
    // the total trauma it contributes. A big shake landing on a small one takes
    // over; a small one landing on a big one barely nudges it. This is what
    // "accumulate without fighting" means in practice.
    const total = this.trauma + amp;
    const w = amp / total;
    const d = duration > 0.001 ? 1 / duration : 4;
    this.#decay += (d - this.#decay) * w;
    if (frequency > 0) this.#freq += (frequency - this.#freq) * w;

    this.trauma = Math.min(1, total);
  }

  /**
   * @param dt should be *unscaled* time — a shake that freezes during hitstop
   * loses exactly the frames where it was doing its job.
   */
  update(dt) {
    if (this.trauma <= 0) {
      if (this.posX !== 0 || this.roll !== 0) this.#clear();
      return;
    }

    this.#time += dt;
    this.trauma = Math.max(0, this.trauma - this.#decay * dt);

    // Below this the offsets are sub-pixel and only serve to prevent the
    // pipeline's temporal effects from ever settling.
    if (this.trauma < 0.015) { this.trauma = 0; this.#clear(); return; }

    const s = this.trauma * this.trauma;
    const t = this.#time * this.#freq;

    this.posX = fbm2(t * F_X, 1) * s * MAX_POS;
    this.posY = fbm2(t * F_Y, 2) * s * MAX_POS_Y;
    this.posZ = fbm2(t * F_Z, 3) * s * MAX_POS_Z;
    this.yaw = fbm2(t * F_YAW, 4) * s * MAX_YAW;
    this.pitch = fbm2(t * F_PITCH, 5) * s * MAX_PITCH;
    this.roll = fbm2(t * F_ROLL, 6) * s * MAX_ROLL;
  }

  #clear() {
    this.posX = this.posY = this.posZ = 0;
    this.yaw = this.pitch = this.roll = 0;
  }

  reset() {
    this.trauma = 0;
    this.#time = 0;
    this.#clear();
  }
}
