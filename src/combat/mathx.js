/**
 * Small scalar helpers shared by the combat subsystem.
 *
 * All of these are hot-path (called many times per frame) so they are plain
 * functions over numbers — nothing here allocates.
 */

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const lerp = (a, b, t) => a + (b - a) * t;

/** 0..1 with zero derivative at both ends — the default "no hard edges" curve. */
export const smoothstep = (t) => {
  t = clamp01(t);
  return t * t * (3 - 2 * t);
};

/**
 * Frame-rate independent exponential approach. `lambda` is roughly "how many
 * e-foldings per second", so the same lambda feels identical at 30 and 240fps.
 * Using a raw `lerp(cur, tgt, k)` here would make everything faster on faster
 * machines, which is the single most common source of "feels different on my PC".
 */
export const damp = (cur, tgt, lambda, dt) => tgt + (cur - tgt) * Math.exp(-lambda * dt);

const TAU = Math.PI * 2;

/** Wrap to (-PI, PI]. */
export function wrapPi(a) {
  a = (a + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}

/** Shortest signed rotation from `from` to `to`. */
export const angleTo = (from, to) => wrapPi(to - from);

/** Step `cur` toward `tgt` by at most `maxDelta` radians, the short way round. */
export function turnToward(cur, tgt, maxDelta) {
  const d = angleTo(cur, tgt);
  if (d > maxDelta) return wrapPi(cur + maxDelta);
  if (d < -maxDelta) return wrapPi(cur - maxDelta);
  return wrapPi(tgt);
}

/** yaw such that the character's forward (-Z at yaw 0) points along (x, z). */
export const yawFromDir = (x, z) => Math.atan2(-x, -z);

/**
 * Swing timing curves. A swing is *not* linear: the blade is already moving when
 * the active window opens (the windup accelerated it) and it decelerates into the
 * follow-through. Linear arcs read as robotic no matter how good the pose is.
 */
export const EASE = {
  linear: (u) => u,
  /** fast out of the gate, long settle — the default melee arc */
  outQuad: (u) => 1 - (1 - u) * (1 - u),
  /** even more front-loaded: heavy weapons crash down and stop dead */
  outCubic: (u) => 1 - Math.pow(1 - u, 3),
  /** very front-loaded: the measured shape of an animated overhead chop, where
   *  the club is still cocked at u=0.15 and has covered 85% of its travel by
   *  u=0.35 */
  outQuint: (u) => 1 - Math.pow(1 - u, 5),
  /** slow-fast-slow, for wind-milling finishers that need a readable middle */
  inOutQuad: (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2),
  /** overshoots slightly then settles — sells the follow-through on a big swing */
  outBack: (u) => {
    const c = 1.34;
    const p = u - 1;
    return 1 + (c + 1) * p * p * p + c * p * p;
  },
};
