/**
 * Secondary motion.
 *
 * This is the layer that separates "the poses are correct" from "the character
 * is alive". Every bone chain that has mass — pelvis, spine, head, both arms —
 * chases its authored pose through a damped spring instead of snapping to it,
 * so direction changes lag, impacts overshoot, and everything settles late.
 *
 * Integration is semi-implicit Euler with substepping. Explicit Euler blows up
 * on the stiff chains (head is ~9Hz) at low framerates; substepping to a fixed
 * 240Hz keeps it stable without pinning the whole system to a slow spring.
 */

const MAX_STEP = 1 / 240;
const MAX_SUB = 6;

/** Damped spring over 3 loosely-coupled channels (used as euler radians). */
export class Spring3 {
  constructor(freq = 5, damp = 0.5, limit = Infinity) {
    this.x = 0; this.y = 0; this.z = 0;
    this.vx = 0; this.vy = 0; this.vz = 0;
    this.freq = freq;
    this.damp = damp;
    this.limit = limit;
  }

  /** Instantaneous velocity kick — how impacts enter the system. */
  kick(x, y, z) { this.vx += x; this.vy += y; this.vz += z; }

  /** Snap to rest; used when the character is re-bound or teleported. */
  reset() { this.x = this.y = this.z = this.vx = this.vy = this.vz = 0; }

  update(dt, tx = 0, ty = 0, tz = 0) {
    if (dt <= 0) return this;
    const steps = Math.min(MAX_SUB, Math.max(1, Math.ceil(dt / MAX_STEP)));
    const h = dt / steps;
    const w = 2 * Math.PI * this.freq;
    const k = w * w;
    const c = 2 * w * this.damp;
    const lim = this.limit;
    for (let i = 0; i < steps; i++) {
      this.vx += ((tx - this.x) * k - this.vx * c) * h;
      this.vy += ((ty - this.y) * k - this.vy * c) * h;
      this.vz += ((tz - this.z) * k - this.vz * c) * h;
      this.x += this.vx * h;
      this.y += this.vy * h;
      this.z += this.vz * h;
    }
    if (lim !== Infinity) {
      // Clamp position but bleed the velocity too, otherwise the spring grinds
      // against the limit and buzzes.
      if (this.x > lim) { this.x = lim; if (this.vx > 0) this.vx *= 0.2; }
      else if (this.x < -lim) { this.x = -lim; if (this.vx < 0) this.vx *= 0.2; }
      if (this.y > lim) { this.y = lim; if (this.vy > 0) this.vy *= 0.2; }
      else if (this.y < -lim) { this.y = -lim; if (this.vy < 0) this.vy *= 0.2; }
      if (this.z > lim) { this.z = lim; if (this.vz > 0) this.vz *= 0.2; }
      else if (this.z < -lim) { this.z = -lim; if (this.vz < 0) this.vz *= 0.2; }
    }
    return this;
  }
}

/** Single-channel version, for squash amount, plant weights, look blends. */
export class Spring1 {
  constructor(freq = 6, damp = 0.5) {
    this.x = 0; this.v = 0; this.freq = freq; this.damp = damp;
  }

  kick(v) { this.v += v; }
  reset() { this.x = 0; this.v = 0; }

  update(dt, target = 0) {
    if (dt <= 0) return this.x;
    const steps = Math.min(MAX_SUB, Math.max(1, Math.ceil(dt / MAX_STEP)));
    const h = dt / steps;
    const w = 2 * Math.PI * this.freq;
    const k = w * w, c = 2 * w * this.damp;
    for (let i = 0; i < steps; i++) {
      this.v += ((target - this.x) * k - this.v * c) * h;
      this.x += this.v * h;
    }
    return this.x;
  }
}

/** Exponential smoothing that is actually framerate independent. */
export function damp(current, target, lambda, dt) {
  return target + (current - target) * Math.exp(-lambda * dt);
}

export function smoothstep(edge0, edge1, x) {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0 || 1)));
  return t * t * (3 - 2 * t);
}

export function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

/** Shortest signed angular difference, radians. */
export function angleDelta(a, b) {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  else if (d < -Math.PI) d += Math.PI * 2;
  return d;
}
