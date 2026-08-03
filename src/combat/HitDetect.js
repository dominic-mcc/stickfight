import * as THREE from 'three';
import { EASE, angleTo, lerp, yawFromDir } from './mathx.js';

/**
 * Swing geometry and target queries.
 *
 * The blade is a *segment*, not a point, and the swing is sampled as a series of
 * segments across the active window rather than once per frame. A light swing
 * covers ~150 degrees in 95ms; at 30fps that is 75 degrees of blade travel in a
 * single frame, which point-sampling would happily teleport straight through a
 * monster. Sub-stepping by a bounded *angle* (not a bounded time) makes tunnelling
 * impossible regardless of framerate or swing speed.
 */

// --- module scratch: nothing in this file allocates after load ---------------
const _d1 = new THREE.Vector3();
const _d2 = new THREE.Vector3();
const _r = new THREE.Vector3();
const _axA = new THREE.Vector3();
const _axB = new THREE.Vector3();
const _cBlade = new THREE.Vector3();
const _cAxis = new THREE.Vector3();
const _dir = new THREE.Vector3();

/** Max blade rotation between sweep samples. 0.14rad * 2m reach = 28cm of travel,
 *  comfortably under the smallest monster radius, so nothing can slip between. */
const MAX_STEP_ANGLE = 0.14;
const MAX_SUBSTEPS = 12;

/** Blade "thickness" plus a deliberate leniency margin. Players read a near miss
 *  as a hit; giving back 14cm costs nothing and removes the "that clearly
 *  connected" complaint entirely. */
export const BLADE_RADIUS = 0.11;
export const HIT_LENIENCY = 0.19;

/**
 * Closest distance (squared) between segments [p1,q1] and [p2,q2].
 * Ericson, Real-Time Collision Detection §5.1.9 — degenerate-safe.
 * Writes the closest point on each segment into c1 / c2.
 */
export function segSegDistSq(p1, q1, p2, q2, c1, c2) {
  _d1.subVectors(q1, p1);
  _d2.subVectors(q2, p2);
  _r.subVectors(p1, p2);
  const a = _d1.dot(_d1);
  const e = _d2.dot(_d2);
  const f = _d2.dot(_r);
  const EPS = 1e-9;
  let s, t;

  if (a <= EPS && e <= EPS) {
    c1.copy(p1); c2.copy(p2);
    return c1.distanceToSquared(c2);
  }
  if (a <= EPS) {
    s = 0;
    t = f / e;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
  } else {
    const c = _d1.dot(_r);
    if (e <= EPS) {
      t = 0;
      s = -c / a;
      s = s < 0 ? 0 : s > 1 ? 1 : s;
    } else {
      const b = _d1.dot(_d2);
      const denom = a * e - b * b;
      if (denom !== 0) {
        s = (b * f - c * e) / denom;
        s = s < 0 ? 0 : s > 1 ? 1 : s;
      } else {
        s = 0;
      }
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = -c / a;
        s = s < 0 ? 0 : s > 1 ? 1 : s;
      } else if (t > 1) {
        t = 1;
        s = (b - c) / a;
        s = s < 0 ? 0 : s > 1 ? 1 : s;
      }
    }
  }
  c1.copy(_d1).multiplyScalar(s).add(p1);
  c2.copy(_d2).multiplyScalar(t).add(p2);
  return c1.distanceToSquared(c2);
}

/**
 * Blade segment for a swing at normalised progress `u`.
 *
 * `baseYaw` already includes any body spin for this frame; the arc angles are
 * measured from it. Written straight into outA (hilt) / outB (tip).
 */
export function bladeAt(atk, u, pos, baseYaw, reach, outA, outB) {
  const e = (EASE[atk.ease] ?? EASE.outQuad)(u);
  const yawOff = lerp(atk.yawFrom, atk.yawTo, e);
  const pitch = lerp(atk.pitchFrom, atk.pitchTo, e);

  // player basis: forward is -Z at yaw 0, right is +X at yaw 0
  const sy = Math.sin(baseYaw), cy = Math.cos(baseYaw);
  const rx = cy, rz = -sy;         // right
  const fx = -sy, fz = -cy;        // forward

  const cp = Math.cos(pitch);
  const lx = Math.sin(yawOff) * cp;   // along right
  const ly = Math.sin(pitch);         // along up
  const lz = Math.cos(yawOff) * cp;   // along forward

  const dx = rx * lx + fx * lz;
  const dy = ly;
  const dz = rz * lx + fz * lz;

  const px = pos.x + rx * atk.pivot[0] + fx * atk.pivot[2];
  const py = pos.y + atk.pivot[1];
  const pz = pos.z + rz * atk.pivot[0] + fz * atk.pivot[2];

  const r0 = reach * atk.hilt01;
  const r1 = reach * atk.tip01;
  outA.set(px + dx * r0, py + dy * r0, pz + dz * r0);
  outB.set(px + dx * r1, py + dy * r1, pz + dz * r1);
}

/** How many samples this frame's slice of the arc needs to stay tunnel-proof. */
export function substepsFor(atk, u0, u1) {
  const ease = EASE[atk.ease] ?? EASE.outQuad;
  const span = Math.abs(atk.yawTo - atk.yawFrom) + Math.abs(atk.pitchTo - atk.pitchFrom);
  const swept = Math.abs(ease(u1) - ease(u0)) * span;
  const n = Math.ceil(swept / MAX_STEP_ANGLE);
  return n < 1 ? 1 : n > MAX_SUBSTEPS ? MAX_SUBSTEPS : n;
}

/**
 * Vertical capsule axis of a monster, tolerant of whatever fields ai exposes.
 *
 * The axis is padded upward more than downward. Once the hit volume became an
 * honest trace of the club — which starts above the head and finishes at ankle
 * height — a chop that visibly clipped the top of a short monster started
 * missing, because the real club is only overlapping that height for two or
 * three frames. Vertical leniency is the cheapest possible fix and the least
 * visible: nobody can judge a 30cm height error on a swing, and everybody can
 * judge a 30cm horizontal one.
 */
const AXIS_PAD_UP = 0.30;
const AXIS_PAD_DOWN = 0.14;

export function monsterAxis(m, outA, outB) {
  const r = monsterRadius(m);
  const h = Number.isFinite(m.height) ? m.height : Math.max(1.1, r * 2.6);
  const y = m.pos.y;
  outA.set(m.pos.x, y + Math.min(r, h * 0.5) - AXIS_PAD_DOWN, m.pos.z);
  outB.set(m.pos.x, y + Math.max(h - r, h * 0.5) + AXIS_PAD_UP, m.pos.z);
  return r;
}

export const monsterRadius = (m) => (Number.isFinite(m.radius) && m.radius > 0 ? m.radius : 0.5);

/**
 * The radius the *player's body* must stay outside of.
 *
 * `radius` is ai's steering radius and it does not track squash-and-stretch.
 * Measured on the shipping build: a blob at telegraph 0.75 renders 1.37m wide
 * against a 0.73m steering radius (1.89x), and a skidding runt renders 0.84m
 * against 0.51m (1.64x). Standing at the steering radius therefore leaves the
 * player visibly *inside* the creature for the whole windup — which is exactly
 * the frame the camera is looking at.
 *
 * So: prefer a presentation-true radius if `ai` publishes one, and otherwise
 * fall back to the steering radius. We do not guess a multiplier here — the
 * inflation curve belongs to whoever authored it, and a hard-coded fudge would
 * silently fight their tuning the moment they change it.
 */
export function bodyRadius(m) {
  const r = monsterRadius(m);
  const b = m.bodyRadius ?? m.visualRadius ?? 0;
  return Number.isFinite(b) && b > r ? b : r;
}

export const isValidTarget = (m) =>
  !!m && m.alive !== false && (m.health === undefined || m.health > 0) && !!m.pos;

/**
 * Test one blade segment against every live monster. Calls
 * `onHit(monster, pointOnSurface, normal)` for each new connection; `skip` is the
 * per-swing hit set, so a single swing can never double-dip a target.
 *
 * `favoured` is the monster the swing locked onto, and it alone gets `bonus`
 * metres of extra contact radius. Handing that leniency to *everything* is how
 * a game ends up with phantom cleaves that hit a monster the stick visibly
 * passed a foot in front of; handing it to the one target the player aimed at
 * is how the swing they meant lands.
 */
export function testBlade(monsters, A, B, skip, maxCheckSq, origin, onHit, favoured, bonus = 0) {
  for (let i = 0; i < monsters.length; i++) {
    const m = monsters[i];
    if (!isValidTarget(m) || skip.has(m)) continue;

    // cheap reject before the segment maths — most monsters are nowhere near
    const ddx = m.pos.x - origin.x, ddz = m.pos.z - origin.z;
    if (ddx * ddx + ddz * ddz > maxCheckSq) continue;

    const r = monsterAxis(m, _axA, _axB);
    const reachR = r + BLADE_RADIUS + HIT_LENIENCY + (m === favoured ? bonus : 0);
    const d2 = segSegDistSq(A, B, _axA, _axB, _cBlade, _cAxis);
    if (d2 > reachR * reachR) continue;

    // contact point on the monster's surface, facing the blade
    _dir.subVectors(_cBlade, _cAxis);
    const len = _dir.length();
    if (len > 1e-5) _dir.multiplyScalar(1 / len);
    else _dir.set(0, 1, 0);
    _cAxis.addScaledVector(_dir, r);
    onHit(m, _cAxis, _dir);
  }
}

/**
 * Nearest valid target inside a cone about `aimYaw`.
 *
 * Scoring blends distance with angular error so a monster dead ahead at 3m beats
 * one at 2m off to the side — which is what the player means when they swing.
 */
export function findAimTarget(monsters, pos, aimYaw, maxDist, coneHalfAngle) {
  if (!monsters) return null;
  let best = null;
  let bestScore = Infinity;
  for (let i = 0; i < monsters.length; i++) {
    const m = monsters[i];
    if (!isValidTarget(m)) continue;
    const dx = m.pos.x - pos.x, dz = m.pos.z - pos.z;
    const dist = Math.sqrt(dx * dx + dz * dz);
    if (dist > maxDist + monsterRadius(m)) continue;
    const ang = Math.abs(angleTo(aimYaw, yawFromDir(dx, dz)));
    if (ang > coneHalfAngle) continue;
    const score = dist * (1 + ang * 0.85);
    if (score < bestScore) { bestScore = score; best = m; }
  }
  return best;
}

/**
 * Segment-vs-prop test for the swing.
 *
 * Props are the arena furniture — crates, barrels, hay. They were previously
 * invisible to the weapon entirely: `world` shoves props in response to
 * `EV.HIT`, but combat only emits that when a MONSTER is struck, so swinging at
 * a crate did nothing at all. This closes that gap.
 *
 * Props are modelled as an upright capsule from the ground to roughly their
 * height, which is close enough for a barrel, a crate and a bale alike.
 */
export function testProps(props, A, B, skip, maxCheckSq, origin, onHit) {
  for (let i = 0; i < props.length; i++) {
    const p = props[i];
    if (!p || p.broken || skip.has(p)) continue;

    const ddx = p.pos.x - origin.x, ddz = p.pos.z - origin.z;
    if (ddx * ddx + ddz * ddz > maxCheckSq) continue;

    const r = p.radius ?? 0.4;
    _axA.set(p.pos.x, p.pos.y - r * 0.5, p.pos.z);
    _axB.set(p.pos.x, p.pos.y + r * 1.1, p.pos.z);

    const reachR = r + BLADE_RADIUS + HIT_LENIENCY;
    const d2 = segSegDistSq(A, B, _axA, _axB, _cBlade, _cAxis);
    if (d2 > reachR * reachR) continue;

    _dir.subVectors(_cBlade, _cAxis);
    _dir.y = 0;                       // shove horizontally; lift is added by world
    const len = _dir.length();
    if (len > 1e-5) _dir.multiplyScalar(1 / len);
    else _dir.set(1, 0, 0);
    _cAxis.addScaledVector(_dir, r);
    onHit(p, _cAxis, _dir);
  }
}
