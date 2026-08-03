/**
 * Sub-degree handheld drift.
 *
 * A tripod-perfect camera is the quiet tell of an engine demo: every still looks
 * mechanically identical and the frame feels dead between beats. Operators cannot
 * hold a rig still, and shipped action games fake that with a slow, tiny drift.
 *
 * The requirements are strict, because this is exactly the layer that turns into
 * "the camera wobbles" if it is overdone:
 *
 *  - **Amplitude below conscious perception.** 0.2 degrees of yaw at a 5m boom is
 *    ~1.7cm of subject travel — you cannot point at it, you only notice its
 *    absence.
 *  - **Period in seconds, not frames.** Two mutually irrational sine pairs per
 *    axis at ~0.1Hz, so the pattern never visibly repeats and never beats against
 *    the framerate.
 *  - **It gets out of the way.** Weight falls to near zero during combat and
 *    sprinting, where shake and lead already own the frame's motion.
 *
 * Deterministic, allocation free, and continuous in the first derivative, so it
 * can never inject a velocity pop.
 */

const TAU = Math.PI * 2;

// Irrational-ish ratios: no two axes ever re-phase.
const YAW_A = 0.0731, YAW_B = 0.1193;
const PITCH_A = 0.0917, PITCH_B = 0.1471;
const POS_A = 0.0613, POS_B = 0.1039;

export class Handheld {
  yaw = 0;
  pitch = 0;
  roll = 0;
  posX = 0;
  posY = 0;

  #t = 0;
  #w = 0;

  /**
   * @param dt      unscaled seconds
   * @param weight  0..1 target presence — callers fade this out under load
   */
  update(dt, weight) {
    this.#t += dt;
    // Ease the weight itself, or a hit that spikes engagement would step the
    // drift off mid-stroke and produce the one pop this layer must never make.
    this.#w += (weight - this.#w) * (1 - Math.exp(-2.5 * dt));

    const t = this.#t;
    const w = this.#w;

    this.yaw = (Math.sin(t * TAU * YAW_A) * 0.6 + Math.sin(t * TAU * YAW_B + 1.7) * 0.4) * 0.0034 * w;
    this.pitch = (Math.sin(t * TAU * PITCH_A + 2.3) * 0.6 + Math.sin(t * TAU * PITCH_B + 0.4) * 0.4) * 0.0026 * w;
    this.roll = Math.sin(t * TAU * 0.0521 + 3.1) * 0.0030 * w;
    this.posX = Math.sin(t * TAU * POS_A + 1.1) * 0.010 * w;
    this.posY = Math.sin(t * TAU * POS_B + 2.7) * 0.007 * w;
  }

  reset() {
    this.#t = 0;
    this.#w = 0;
    this.yaw = this.pitch = this.roll = this.posX = this.posY = 0;
  }
}
