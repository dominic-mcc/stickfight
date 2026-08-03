/**
 * Framerate-independent smoothing primitives for the camera rig.
 *
 * Every function here is exact for any dt — none of them use the `lerp(a, b, 0.1)`
 * pattern, which silently changes behaviour between 60Hz and 144Hz and is the
 * single most common reason an otherwise good camera feels different on someone
 * else's machine.
 *
 * Two flavours are used, and they are not interchangeable:
 *
 *  - `damp()` is a first-order exponential decay. It has no velocity state, so it
 *    can never overshoot, but it also can never carry momentum. Right for scalars
 *    that should just settle (blend weights, FOV bias, distance easing).
 *  - `Spring1`/`SpringVec3` are *critically damped* second-order springs solved
 *    analytically. They carry velocity, so they accelerate smoothly out of rest
 *    and can absorb an impulse — right for anything that follows a moving target
 *    or reacts to a hit. Critically damped means zeta = 1 exactly: fastest
 *    possible approach with zero overshoot. No bounce, ever.
 */

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

export function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Shortest signed difference between two angles, in (-PI, PI]. */
export function wrapAngle(a) {
  // Deliberately a loop rather than a modulo: yaw drifts by at most one turn per
  // frame in practice, so this is 0–1 iterations and avoids the sign pitfalls of `%`.
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

/**
 * Exponential approach. `lambda` is the rate constant in 1/seconds: after
 * 1/lambda seconds roughly 63% of the gap is closed.
 */
export function damp(current, target, lambda, dt) {
  return target + (current - target) * Math.exp(-lambda * dt);
}

/** Exponential approach along the shortest arc. */
export function dampAngle(current, target, lambda, dt) {
  return current + wrapAngle(target - current) * (1 - Math.exp(-lambda * dt));
}

/**
 * Analytic critically damped spring for a scalar.
 *
 * Solution of x'' + 2wx' + w²x = 0 evaluated exactly at t = dt, which is why this
 * stays stable at any framerate including a 100ms hitch — an Euler-integrated
 * spring with a stiff w would explode there.
 */
export class Spring1 {
  constructor(value = 0) {
    this.value = value;
    this.vel = 0;
  }

  reset(value = 0) {
    this.value = value;
    this.vel = 0;
    return this;
  }

  /** @param omega undamped angular frequency (rad/s); higher = tighter */
  step(target, omega, dt) {
    if (dt <= 0) return this.value;
    const e = Math.exp(-omega * dt);
    const c1 = this.value - target;
    const c2 = this.vel + omega * c1;
    this.value = target + (c1 + c2 * dt) * e;
    this.vel = (c2 - omega * (c1 + c2 * dt)) * e;
    return this.value;
  }

  /** Kick the spring without moving it — used for impact recoil. */
  impulse(v) { this.vel += v; }
}

/** Same solver, three axes, operating in place on a THREE.Vector3. */
export class SpringVec3 {
  constructor(vec) {
    this.value = vec;               // caller-owned Vector3; never reallocated
    this.velX = 0; this.velY = 0; this.velZ = 0;
  }

  snap(x, y, z) {
    this.value.set(x, y, z);
    this.velX = this.velY = this.velZ = 0;
  }

  step(tx, ty, tz, omega, dt) {
    if (dt <= 0) return this.value;
    const e = Math.exp(-omega * dt);
    const v = this.value;

    let c1 = v.x - tx;
    let c2 = this.velX + omega * c1;
    v.x = tx + (c1 + c2 * dt) * e;
    this.velX = (c2 - omega * (c1 + c2 * dt)) * e;

    c1 = v.y - ty;
    c2 = this.velY + omega * c1;
    v.y = ty + (c1 + c2 * dt) * e;
    this.velY = (c2 - omega * (c1 + c2 * dt)) * e;

    c1 = v.z - tz;
    c2 = this.velZ + omega * c1;
    v.z = tz + (c1 + c2 * dt) * e;
    this.velZ = (c2 - omega * (c1 + c2 * dt)) * e;

    return v;
  }

  impulse(x, y, z) {
    this.velX += x; this.velY += y; this.velZ += z;
  }
}
