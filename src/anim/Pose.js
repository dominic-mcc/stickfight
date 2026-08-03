import * as THREE from 'three';

/**
 * Pose representation and the blending maths that operates on it.
 *
 * A Pose is a *delta from the rig's rest pose, expressed in character space*:
 *
 *   +X = character right, +Y = up, +Z = character back (so -Z is forward,
 *   matching the three.js convention).
 *
 * Authoring in character space instead of bone-local space is the single thing
 * that makes hand-written keyframes tractable: "swing the arm down" is one
 * number on one axis for every rig, and mirroring a pose is a sign flip.
 * RigBinding converts these deltas into bone-local rotations once per frame.
 *
 * Euler order is ZYX = *intrinsic* Z, then Y in the rotated frame, then X.
 * That ordering is what makes the numbers behave the way an animator expects:
 * roll the arm down with Z first, and Y afterwards swings the now-hanging arm
 * forward/back rather than uselessly twisting it around its own length.
 *
 * Sign cheat-sheet (all derived from the T-pose):
 *   spine/head   +X = lean or look BACK/UP     -X = forward/down
 *   any bone     +Y = turn LEFT                +Z = roll LEFT
 *   left arm     +Z = swing down   +Y = back        (right arm: negate both)
 *   legs         +X = swing forward (hip flexion), knee bends on -X
 *   feet         +X = toes up
 *   hips         +Z = right hip up / left hip down
 *
 * Scale is bone-LOCAL and every bone in a Mixamo rig runs along its own +Y, so
 * `[x, y, z]` reads as `[thickness, length, thickness]` — exactly the axes you
 * want for squash and stretch.
 */

/** Bones we actually pose. `root`, `*_end` and the hand tips are not animated. */
export const POSE_BONES = [
  'Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head',
  'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand',
  'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand',
  'LeftUpLeg', 'LeftLeg', 'LeftFoot', 'LeftToeBase',
  'RightUpLeg', 'RightLeg', 'RightFoot', 'RightToeBase',
];

export const BONE_COUNT = POSE_BONES.length;

/** name -> slot index */
export const BONE_INDEX = /** @type {Record<string, number>} */ ({});
for (let i = 0; i < POSE_BONES.length; i++) BONE_INDEX[POSE_BONES[i]] = i;

const DEG = Math.PI / 180;

/** A pose: per-bone quaternion delta + per-bone local scale + a hips offset. */
export class Pose {
  constructor() {
    this.q = new Float32Array(BONE_COUNT * 4);
    this.s = new Float32Array(BONE_COUNT * 3);
    /** hips translation offset in character space, METRES (never the root) */
    this.off = new Float32Array(3);
    /**
     * Where the stick's shaft should point, as a character-space unit vector
     * plus a weight: [x, y, z, w]. w = 0 means "this pose has no opinion".
     *
     * FK alone cannot be trusted with a held prop: the shaft is a metre-long
     * lever hanging off the end of a three-bone chain, so a two-degree error at
     * the shoulder is fifteen centimetres at the tip, and the readable part of
     * any swing — the arc the weapon cuts — ends up as an accident of the arm
     * keys. Authoring the arc directly and letting the wrist absorb the
     * difference is the only way it survives blending.
     */
    this.aim = new Float32Array(4);
    this.setIdentity();
  }

  setIdentity() {
    const q = this.q, s = this.s;
    for (let i = 0; i < BONE_COUNT; i++) {
      const j = i * 4;
      q[j] = 0; q[j + 1] = 0; q[j + 2] = 0; q[j + 3] = 1;
      const k = i * 3;
      s[k] = 1; s[k + 1] = 1; s[k + 2] = 1;
    }
    this.off[0] = 0; this.off[1] = 0; this.off[2] = 0;
    this.aim[0] = 0; this.aim[1] = 0; this.aim[2] = -1; this.aim[3] = 0;
    return this;
  }
}

const _e = new THREE.Euler(0, 0, 0, 'ZYX');
const _q = new THREE.Quaternion();

/**
 * Compile an author-friendly spec into a Pose.
 * `{ Spine:[rx,ry,rz], LeftArm:[rx,ry,rz, sx,sy,sz], off:[x,y,z] }`
 * Rotations in DEGREES, offset in metres.
 */
export function makePose(spec, out = new Pose()) {
  out.setIdentity();
  for (const name in spec) {
    const v = spec[name];
    if (name === 'off') {
      out.off[0] = v[0]; out.off[1] = v[1]; out.off[2] = v[2];
      continue;
    }
    if (name === 'stick') { setAim(out.aim, v[0], v[1], v[2] ?? 1); continue; }
    const i = BONE_INDEX[name];
    if (i === undefined) continue;
    _e.set(v[0] * DEG, v[1] * DEG, v[2] * DEG, 'ZYX');
    _q.setFromEuler(_e);
    const j = i * 4;
    out.q[j] = _q.x; out.q[j + 1] = _q.y; out.q[j + 2] = _q.z; out.q[j + 3] = _q.w;
    if (v.length >= 6) {
      const k = i * 3;
      out.s[k] = v[3]; out.s[k + 1] = v[4]; out.s[k + 2] = v[5];
    }
  }
  return out;
}

/**
 * Author a stick aim from two angles, which is how a human thinks about where a
 * club is pointing: `azimuth` degrees swung away from straight ahead (positive =
 * toward the character's LEFT, ±180 = straight behind) and `elevation` degrees
 * above the horizon.
 */
export function setAim(out, azDeg, elevDeg, weight) {
  const az = azDeg * DEG, el = elevDeg * DEG;
  const c = Math.cos(el);
  out[0] = -Math.sin(az) * c;
  out[1] = Math.sin(el);
  out[2] = -Math.cos(az) * c;
  out[3] = weight;
  return out;
}

/** dst = lerp(a, b), renormalising the direction so a blend never collapses. */
function aimLerp(dst, a, b, t) {
  // Interpolate on the sphere-ish: plain lerp then renormalise is stable here
  // because consecutive keys are never more than ~150 degrees apart, and it
  // costs three multiplies instead of a slerp per frame.
  const w = a[3] + (b[3] - a[3]) * t;
  let x = a[0] + (b[0] - a[0]) * t;
  let y = a[1] + (b[1] - a[1]) * t;
  let z = a[2] + (b[2] - a[2]) * t;
  const len = Math.hypot(x, y, z);
  if (len < 1e-4) { x = b[0]; y = b[1]; z = b[2]; }
  else { x /= len; y /= len; z /= len; }
  dst[0] = x; dst[1] = y; dst[2] = z; dst[3] = w;
}

/**
 * Mirror a spec left<->right. Reflecting across the character's sagittal plane
 * negates rotation about Y and Z and leaves X alone (M·R·M with M = diag(-1,1,1)).
 * Halves the authoring cost of every locomotion cycle and guarantees the two
 * halves are actually symmetric, which eyeballing them never does.
 */
export function mirrorSpec(spec) {
  const out = {};
  for (const name in spec) {
    const v = spec[name];
    if (name === 'off') { out.off = [-v[0], v[1], v[2]]; continue; }
    if (name === 'stick') { out.stick = [-v[0], v[1], v[2]]; continue; }
    const swapped = name.startsWith('Left') ? 'Right' + name.slice(4)
      : name.startsWith('Right') ? 'Left' + name.slice(5)
        : name;
    const m = [v[0], -v[1], -v[2]];
    if (v.length >= 6) { m.push(v[3], v[4], v[5]); }
    out[swapped] = m;
  }
  return out;
}

/** dst = a, blended toward b by t (per-bone nlerp; shortest arc). */
export function poseLerp(dst, a, b, t) {
  if (t <= 0) { poseCopy(dst, a); return dst; }
  if (t >= 1) { poseCopy(dst, b); return dst; }
  const qa = a.q, qb = b.q, qd = dst.q;
  for (let i = 0; i < BONE_COUNT; i++) {
    const j = i * 4;
    let bx = qb[j], by = qb[j + 1], bz = qb[j + 2], bw = qb[j + 3];
    const ax = qa[j], ay = qa[j + 1], az = qa[j + 2], aw = qa[j + 3];
    if (ax * bx + ay * by + az * bz + aw * bw < 0) { bx = -bx; by = -by; bz = -bz; bw = -bw; }
    let x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
    let z = az + (bz - az) * t, w = aw + (bw - aw) * t;
    const inv = 1 / (Math.hypot(x, y, z, w) || 1);
    qd[j] = x * inv; qd[j + 1] = y * inv; qd[j + 2] = z * inv; qd[j + 3] = w * inv;
  }
  const sa = a.s, sb = b.s, sd = dst.s;
  for (let i = 0; i < BONE_COUNT * 3; i++) sd[i] = sa[i] + (sb[i] - sa[i]) * t;
  for (let i = 0; i < 3; i++) dst.off[i] = a.off[i] + (b.off[i] - a.off[i]) * t;
  aimLerp(dst.aim, a.aim, b.aim, t);
  return dst;
}

export function poseCopy(dst, src) {
  dst.q.set(src.q); dst.s.set(src.s); dst.off.set(src.off); dst.aim.set(src.aim);
  return dst;
}

/**
 * Blend `src` over `dst` with weight `w`, optionally scaled per-bone by a mask.
 * This is a replace-style (crossfade) blend: the workhorse for layering an
 * attack over locomotion.
 */
export function poseBlend(dst, src, w, mask = null) {
  if (w <= 0) return dst;
  const qs = src.q, qd = dst.q;
  for (let i = 0; i < BONE_COUNT; i++) {
    const t = mask ? w * mask[i] : w;
    if (t <= 0.0001) continue;
    const j = i * 4;
    if (t >= 0.9999) {
      qd[j] = qs[j]; qd[j + 1] = qs[j + 1]; qd[j + 2] = qs[j + 2]; qd[j + 3] = qs[j + 3];
    } else {
      let bx = qs[j], by = qs[j + 1], bz = qs[j + 2], bw = qs[j + 3];
      const ax = qd[j], ay = qd[j + 1], az = qd[j + 2], aw = qd[j + 3];
      if (ax * bx + ay * by + az * bz + aw * bw < 0) { bx = -bx; by = -by; bz = -bz; bw = -bw; }
      let x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
      let z = az + (bz - az) * t, ww = aw + (bw - aw) * t;
      const inv = 1 / (Math.hypot(x, y, z, ww) || 1);
      qd[j] = x * inv; qd[j + 1] = y * inv; qd[j + 2] = z * inv; qd[j + 3] = ww * inv;
    }
    const k = i * 3;
    dst.s[k] += (src.s[k] - dst.s[k]) * t;
    dst.s[k + 1] += (src.s[k + 1] - dst.s[k + 1]) * t;
    dst.s[k + 2] += (src.s[k + 2] - dst.s[k + 2]) * t;
  }
  const ow = mask ? w * (mask[BONE_INDEX.Hips] ?? 1) : w;
  for (let i = 0; i < 3; i++) dst.off[i] += (src.off[i] - dst.off[i]) * ow;
  // The stick follows the arms, so it blends on the ARM mask weight, not the
  // hips': an upper-body swing layered over a run must take the weapon with it.
  aimLerp(dst.aim, dst.aim, src.aim, mask ? w * (mask[BONE_INDEX.RightHand] ?? 1) : w);
  return dst;
}

/**
 * Add `delta` on top of `dst` (rotation composition, not interpolation), so a
 * flinch can play *over* a run instead of replacing it. Weighting slerps the
 * delta toward identity first, which keeps partial-weight additives stable.
 */
export function poseAdd(dst, delta, w, mask = null) {
  if (w <= 0) return dst;
  const qs = delta.q, qd = dst.q;
  for (let i = 0; i < BONE_COUNT; i++) {
    const t = mask ? w * mask[i] : w;
    if (t <= 0.0001) continue;
    const j = i * 4;
    // scale the delta toward identity
    let dx = qs[j], dy = qs[j + 1], dz = qs[j + 2], dw = qs[j + 3];
    if (dw < 0) { dx = -dx; dy = -dy; dz = -dz; dw = -dw; }
    let x = dx * t, y = dy * t, z = dz * t, ww = 1 + (dw - 1) * t;
    let inv = 1 / (Math.hypot(x, y, z, ww) || 1);
    x *= inv; y *= inv; z *= inv; ww *= inv;
    // dst = delta * dst
    const ax = qd[j], ay = qd[j + 1], az = qd[j + 2], aw = qd[j + 3];
    qd[j] = ww * ax + x * aw + y * az - z * ay;
    qd[j + 1] = ww * ay - x * az + y * aw + z * ax;
    qd[j + 2] = ww * az + x * ay - y * ax + z * aw;
    qd[j + 3] = ww * aw - x * ax - y * ay - z * az;
    const k = i * 3;
    // scale is multiplicative so stacked squashes compound instead of averaging
    dst.s[k] *= 1 + (delta.s[k] - 1) * t;
    dst.s[k + 1] *= 1 + (delta.s[k + 1] - 1) * t;
    dst.s[k + 2] *= 1 + (delta.s[k + 2] - 1) * t;
  }
  for (let i = 0; i < 3; i++) dst.off[i] += delta.off[i] * w;
  return dst;
}

/** Post-multiply one bone by an axis-angle delta. The procedural-layer primitive. */
export function poseRotateBone(pose, boneIndex, ax, ay, az, angle) {
  if (boneIndex === undefined || angle === 0) return;
  const half = angle * 0.5, s = Math.sin(half);
  const x = ax * s, y = ay * s, z = az * s, w = Math.cos(half);
  const j = boneIndex * 4, q = pose.q;
  const bx = q[j], by = q[j + 1], bz = q[j + 2], bw = q[j + 3];
  q[j] = w * bx + x * bw + y * bz - z * by;
  q[j + 1] = w * by - x * bz + y * bw + z * bx;
  q[j + 2] = w * bz + x * by - y * bx + z * bw;
  q[j + 3] = w * bw - x * bx - y * by - z * bz;
}

/** Post-multiply a bone by an XYZ euler delta in RADIANS (character space). */
const _e2 = new THREE.Euler(0, 0, 0, 'ZYX');
const _q2 = new THREE.Quaternion();
export function poseAddEuler(pose, boneIndex, rx, ry, rz) {
  if (boneIndex === undefined) return;
  if (rx === 0 && ry === 0 && rz === 0) return;
  _e2.set(rx, ry, rz, 'ZYX');
  _q2.setFromEuler(_e2);
  const j = boneIndex * 4, q = pose.q;
  const x = _q2.x, y = _q2.y, z = _q2.z, w = _q2.w;
  const bx = q[j], by = q[j + 1], bz = q[j + 2], bw = q[j + 3];
  q[j] = w * bx + x * bw + y * bz - z * by;
  q[j + 1] = w * by - x * bz + y * bw + z * bx;
  q[j + 2] = w * bz + x * by - y * bx + z * bw;
  q[j + 3] = w * bw - x * bx - y * by - z * bz;
}

export function poseScaleBone(pose, boneIndex, sx, sy, sz) {
  if (boneIndex === undefined) return;
  const k = boneIndex * 3;
  pose.s[k] *= sx; pose.s[k + 1] *= sy; pose.s[k + 2] *= sz;
}

// --- masks ------------------------------------------------------------------

function buildMask(spec, base = 0) {
  const m = new Float32Array(BONE_COUNT).fill(base);
  for (const name in spec) {
    const i = BONE_INDEX[name];
    if (i !== undefined) m[i] = spec[name];
  }
  return m;
}

/**
 * Masks feather across the spine rather than cutting at the waist — a hard
 * boundary between an upper-body swing and a lower-body run reads as a broken
 * character, a graded one reads as a torso doing two things at once.
 */
export const MASK = {
  full: buildMask({}, 1),

  upper: buildMask({
    Hips: 0.12, Spine: 0.42, Spine1: 0.78, Spine2: 1, Neck: 1, Head: 1,
    LeftShoulder: 1, LeftArm: 1, LeftForeArm: 1, LeftHand: 1,
    RightShoulder: 1, RightArm: 1, RightForeArm: 1, RightHand: 1,
  }),

  lower: buildMask({
    Hips: 1, Spine: 0.55, Spine1: 0.22,
    LeftUpLeg: 1, LeftLeg: 1, LeftFoot: 1, LeftToeBase: 1,
    RightUpLeg: 1, RightLeg: 1, RightFoot: 1, RightToeBase: 1,
  }),

  arms: buildMask({
    Spine2: 0.35, LeftShoulder: 1, LeftArm: 1, LeftForeArm: 1, LeftHand: 1,
    RightShoulder: 1, RightArm: 1, RightForeArm: 1, RightHand: 1,
  }),

  head: buildMask({ Spine2: 0.25, Neck: 1, Head: 1 }),
};
