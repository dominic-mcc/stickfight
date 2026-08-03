/**
 * Small maths helpers shared by the monster brains and their procedural
 * animation. Everything here is allocation-free and safe to call per frame.
 */

export const TAU = Math.PI * 2;

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (t) => { t = clamp01(t); return t * t * (3 - 2 * t); };

/**
 * Frame-rate independent exponential approach. `rate` is roughly "how many
 * e-foldings per second" — 10 is a soft follow, 30 is nearly instant.
 * Using this instead of `lerp(a, b, 0.1)` is why motion doesn't change speed
 * when the framerate does.
 */
export const damp = (cur, target, rate, dt) => target + (cur - target) * Math.exp(-rate * dt);

/** Shortest signed angular difference b - a, wrapped to [-PI, PI]. */
export function angleDelta(a, b) {
  let d = (b - a) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d < -Math.PI) d += TAU;
  return d;
}

/** Rotate `cur` toward `target` by at most `maxStep` radians. */
export function turnToward(cur, target, maxStep) {
  const d = angleDelta(cur, target);
  if (Math.abs(d) <= maxStep) return target;
  return cur + Math.sign(d) * maxStep;
}

/** Overshooting ease — the pop that makes an entrance read as an entrance. */
export function easeOutBack(t, overshoot = 1.9) {
  const p = t - 1;
  return 1 + (overshoot + 1) * p * p * p + overshoot * p * p;
}

export function easeOutCubic(t) { const p = 1 - t; return 1 - p * p * p; }
export function easeInCubic(t) { return t * t * t; }
export function easeInQuart(t) { return t * t * t * t; }

/** Deterministic value noise from a scalar — cheap wobble source, no tables. */
export function noise1(x) {
  const s = Math.sin(x * 12.9898) * 43758.5453;
  return (s - Math.floor(s)) * 2 - 1;
}

/** Three octaves of sine — smooth, non-repeating-looking idle motion. */
export function wobble(t, a = 1, b = 1.7, c = 2.9) {
  return (Math.sin(t * a) * 0.6 + Math.sin(t * b + 1.3) * 0.3 + Math.sin(t * c + 2.7) * 0.1);
}

/**
 * Critically-ish damped 1D spring. Every squash, lean and eye-jiggle in the
 * monsters runs through one of these — springs are what stop procedural
 * animation from looking like linear interpolation.
 */
export class Spring1 {
  constructor(value = 0, stiffness = 120, damping = 14) {
    this.value = value;
    this.vel = 0;
    this.k = stiffness;
    this.d = damping;
  }
  /** Kick the spring without moving it — used for impacts. */
  impulse(v) { this.vel += v; return this; }
  set(v) { this.value = v; this.vel = 0; return this; }

  /**
   * Semi-implicit Euler with a derived sub-step count.
   *
   * This integrator is only conditionally stable: it needs `k·h² ≪ 1`. A fixed
   * "one or two sub-steps" rule is fine at 60Hz and catastrophic on a hitch —
   * one 250ms frame (a shader compile, a tab regaining focus) makes `k·h²`
   * exceed 1, the spring diverges instead of settling, and the value it feeds
   * into a scale or a rotation goes to infinity. That is exactly how a monster
   * turns into a kilometre-long coloured bar across the screen.
   *
   * So: pick `h` from the stiffness, cap the work at 8 sub-steps (a frame that
   * long has already been dropped — slewing the spring is the right answer,
   * launching it is not), and refuse to return a non-finite value.
   */
  step(target, dt) {
    if (!(dt > 0)) return this.value;
    const maxH = Math.min(0.02, 0.45 / Math.sqrt(Math.max(1, this.k)));
    const steps = Math.min(8, Math.max(1, Math.ceil(dt / maxH)));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      this.vel += (-this.k * (this.value - target) - this.d * this.vel) * h;
      this.value += this.vel * h;
    }
    if (!Number.isFinite(this.value) || !Number.isFinite(this.vel)) {
      this.value = Number.isFinite(target) ? target : 0;
      this.vel = 0;
    }
    return this.value;
  }
}
