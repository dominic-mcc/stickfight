/**
 * Steering behaviours. Every function writes into `m.desired` (a Vector3 owned
 * by the monster) rather than returning a new vector — this runs 60Hz for every
 * monster and must not allocate.
 *
 * Convention reminder: yaw 0 faces -Z, so forward = (-sin yaw, -cos yaw) and
 * right = (cos yaw, -sin yaw).
 */

/** Desired yaw that points a monster at (x, z). */
export function yawTo(m, x, z) {
  return Math.atan2(-(x - m.pos.x), -(z - m.pos.z));
}

/** Planar distance from a monster to a point. */
export function distTo(m, x, z) {
  const dx = x - m.pos.x, dz = z - m.pos.z;
  return Math.sqrt(dx * dx + dz * dz);
}

export function stop(m) {
  m.desired.set(0, 0, 0);
}

/** Full-speed pursuit. Returns distance to the target. */
export function seek(m, x, z, speed) {
  const dx = x - m.pos.x, dz = z - m.pos.z;
  const d = Math.sqrt(dx * dx + dz * dz);
  if (d < 1e-4) { m.desired.set(0, 0, 0); return 0; }
  const s = speed / d;
  m.desired.set(dx * s, 0, dz * s);
  return d;
}

/**
 * Seek that eases off inside `slow` and holds station at `standoff`. Arriving
 * rather than seeking is what stops a pack from rubber-banding into the player
 * and bouncing back out every frame.
 */
export function arrive(m, x, z, speed, slow = 2.0, standoff = 0) {
  const dx = x - m.pos.x, dz = z - m.pos.z;
  const d = Math.sqrt(dx * dx + dz * dz);
  if (d < 1e-4) { m.desired.set(0, 0, 0); return 0; }
  const want = d - standoff;
  if (want <= 0.02) { m.desired.set(0, 0, 0); return d; }
  const sp = speed * Math.min(1, want / slow);
  const s = sp / d;
  m.desired.set(dx * s, 0, dz * s);
  return d;
}

/**
 * Orbit a point at `ring` metres: tangential motion plus a radial spring that
 * pulls the monster onto the ring. Blending both into one desired velocity
 * gives a smooth spiral instead of the "walk in, walk out" sawtooth you get
 * from switching between approach and strafe states.
 */
export function orbit(m, cx, cz, ring, speed, dir) {
  const dx = m.pos.x - cx, dz = m.pos.z - cz;
  const d = Math.sqrt(dx * dx + dz * dz) || 1e-4;
  const nx = dx / d, nz = dz / d;
  // tangent = normal rotated 90 degrees, sign picks the orbit direction
  const tx = -nz * dir, tz = nx * dir;
  // radial error is clamped so a monster far off the ring still mostly moves
  // sideways — otherwise a distant orbiter charges straight in and looks dumb
  const radial = Math.max(-1, Math.min(1, (d - ring) * 0.9));
  let vx = tx - nx * radial;
  let vz = tz - nz * radial;
  const l = Math.sqrt(vx * vx + vz * vz) || 1e-4;
  vx = (vx / l) * speed; vz = (vz / l) * speed;
  m.desired.set(vx, 0, vz);
  return d;
}

/** Run directly away from a point. */
export function flee(m, x, z, speed) {
  const dx = m.pos.x - x, dz = m.pos.z - z;
  const d = Math.sqrt(dx * dx + dz * dz) || 1e-4;
  const s = speed / d;
  m.desired.set(dx * s, 0, dz * s);
  return d;
}

/**
 * Positional separation pass over the whole pack.
 *
 * Overlap is resolved by moving positions apart directly and *not* by adding
 * opposing velocities: a velocity-based push between two monsters that both
 * want the same slot turns into a visible 60Hz buzz. A small tangential
 * component makes them slide around each other instead of shoving head-on,
 * which is what makes a crowd look like it's navigating rather than jamming.
 */
export function separate(list, playerPos, playerRadius, iterations = 3) {
  // Relaxation passes: resolving pair (a,b) can push a into c, so one sweep is
  // not enough for a tight cluster. Three passes is empirically enough for a
  // pack of nine and still trivial at O(3n²) with n < 16.
  for (let pass = 0; pass < iterations; pass++) {
    // player first, monster-vs-monster last, so the final word always belongs
    // to the constraint that keeps the crowd readable
    if (playerPos) pushOffPlayer(list, playerPos, playerRadius);
    sweep(list);
  }
}

/**
 * Personal space around the player, in metres, on top of both radii.
 *
 * Without it the two collision cylinders merely touch, and since combat moves
 * the player *after* this runs, one frame of sprint (~13cm) is enough to put him
 * inside a monster. A hand's width of slack absorbs that and costs nothing.
 */
const PLAYER_GAP = 0.16;

/**
 * Keep monsters out of the player.
 *
 * Two things were wrong here and both were visible in capture — the player
 * standing bodily inside a Gloop.
 *
 * 1. It skipped airborne monsters, which is precisely the set that arrives at
 *    speed: a leaping Gloop and a launched corpse both flew straight through
 *    him. Height is no excuse — nothing in this game jumps over the player.
 * 2. It only pushed along the normal, so a monster driving into the player
 *    (the runt's charge is 12.5 m/s and does not steer) jammed against him like
 *    a bumper car for the whole attack. The push now carries a tangential
 *    component in the direction the monster is already moving, so it *slides
 *    past* — which is what a charge that misses is supposed to look like.
 */
export function pushOffPlayer(list, playerPos, playerRadius) {
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a.alive) continue;
    const dx = a.pos.x - playerPos.x, dz = a.pos.z - playerPos.z;
    const min = a.radius + playerRadius + PLAYER_GAP;
    const d2 = dx * dx + dz * dz;
    if (d2 >= min * min) continue;
    let nx, nz, d;
    if (d2 <= 1e-6) {
      // dead centre: shove out along a stable per-monster bias
      nx = Math.cos(a.spawnBias); nz = Math.sin(a.spawnBias); d = 0;
    } else {
      d = Math.sqrt(d2); nx = dx / d; nz = dz / d;
    }
    const push = min - d;
    // tangent, signed by whichever way the monster is already travelling
    const tx = -nz, tz = nx;
    const side = Math.sign(a.vel.x * tx + a.vel.z * tz + a.kb.x * tx + a.kb.z * tz) || 1;
    a.pos.x += nx * push + tx * side * push * 0.55;
    a.pos.z += nz * push + tz * side * push * 0.55;
  }
}

function sweep(list) {
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!a.alive || a.airborne) continue;
    for (let j = i + 1; j < list.length; j++) {
      const b = list[j];
      if (!b.alive || b.airborne) continue;
      let dx = b.pos.x - a.pos.x, dz = b.pos.z - a.pos.z;
      let d2 = dx * dx + dz * dz;
      const min = a.radius + b.radius;
      if (d2 >= min * min) continue;
      let d = Math.sqrt(d2);
      if (d < 1e-4) {
        // Perfectly stacked (spawned on the same point): shove apart using a
        // stable per-monster bias so the resolution is deterministic.
        dx = Math.cos(a.spawnBias); dz = Math.sin(a.spawnBias); d = 1;
      } else { dx /= d; dz /= d; }
      const push = (min - d) * 0.5;
      // heavier things get shoved less; the baron parts a crowd
      const ta = b.mass / (a.mass + b.mass), tb = 1 - ta;
      const sx = -dz * 0.35, sz = dx * 0.35;   // slide, don't only shove
      a.pos.x -= (dx + sx) * push * ta * 2;
      a.pos.z -= (dz + sz) * push * ta * 2;
      b.pos.x += (dx - sx) * push * tb * 2;
      b.pos.z += (dz - sz) * push * tb * 2;
    }
  }
}

/**
 * Keep everyone inside the arena. Monsters are pushed in with a soft margin so
 * they never clip the wall geometry, and their outward velocity is killed so
 * they don't grind along it.
 */
export function containArena(m, radius) {
  const d2 = m.pos.x * m.pos.x + m.pos.z * m.pos.z;
  const lim = radius - m.radius;
  if (d2 <= lim * lim) return false;
  const d = Math.sqrt(d2) || 1e-4;
  const nx = m.pos.x / d, nz = m.pos.z / d;
  m.pos.x = nx * lim;
  m.pos.z = nz * lim;
  const vn = m.vel.x * nx + m.vel.z * nz;
  if (vn > 0) { m.vel.x -= nx * vn; m.vel.z -= nz * vn; }
  const kn = m.kb.x * nx + m.kb.z * nz;
  if (kn > 0) {
    // bounce off the wall rather than sticking: a monster punched into the
    // fence should rebound, that's funnier and reads as solid geometry
    m.kb.x -= nx * kn * 1.5;
    m.kb.z -= nz * kn * 1.5;
    return kn > 3;
  }
  return false;
}
