import * as THREE from 'three';

/**
 * Analytic two-bone IK that *corrects* an FK pose rather than replacing it.
 *
 * The usual textbook solver needs a pole vector, and picking one that doesn't
 * fight the authored pose is a nightmare. Instead this reads the bend plane out
 * of the pose that FK just produced: the knee/elbow stays wherever the animator
 * put it, and only the two joint angles change. Three steps:
 *
 *   1. re-bend the joint so the chain spans exactly |target - root|
 *   2. swing the whole chain so the end lands on the target
 *   3. blend by weight, so IK can fade in and out without a pop
 *
 * Everything is world-space; the delta rotations are pushed back through the
 * parent's world rotation into bone-local at the end.
 */

const _root = new THREE.Vector3();
const _mid = new THREE.Vector3();
const _end = new THREE.Vector3();
const _toTarget = new THREE.Vector3();
const _toEnd = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _axis = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qp = new THREE.Quaternion();
const _qw = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _identity = new THREE.Quaternion();

function worldPos(obj, out) { return out.setFromMatrixPosition(obj.matrixWorld); }

/**
 * Apply a world-space rotation delta to a bone, keeping its parent chain intact.
 * Uses its own scratch quaternion because callers legitimately pass `_q` in.
 */
const _qDelta = new THREE.Quaternion();
const _qTmp = new THREE.Quaternion();
function rotateWorld(bone, deltaWorld, weight) {
  _qTmp.copy(deltaWorld);
  if (weight < 1) _qDelta.copy(_identity).slerp(_qTmp, weight);
  else _qDelta.copy(_qTmp);
  if (!bone.parent) return;
  bone.parent.matrixWorld.decompose(_pos, _qp, _scale);
  bone.matrixWorld.decompose(_pos, _qw, _scale);
  _qp.invert().multiply(_qDelta).multiply(_qw);
  bone.quaternion.copy(_qp);
}

/**
 * @param {THREE.Object3D} rootBone  hip / shoulder
 * @param {THREE.Object3D} midBone   knee / elbow
 * @param {THREE.Object3D} endBone   ankle / wrist
 * @param {THREE.Vector3}  target    world-space goal for endBone's origin
 * @param {number}         weight    0..1
 * @param {THREE.Vector3}  [poleFallback] world direction used only if the chain
 *                                        is perfectly straight and has no plane
 */
export function twoBoneIK(rootBone, midBone, endBone, target, weight, poleFallback) {
  if (weight <= 0.0005) return false;
  const w = weight > 1 ? 1 : weight;

  worldPos(rootBone, _root);
  worldPos(midBone, _mid);
  worldPos(endBone, _end);

  const l1 = _root.distanceTo(_mid);
  const l2 = _mid.distanceTo(_end);
  if (l1 < 1e-5 || l2 < 1e-5) return false;

  _toTarget.subVectors(target, _root);
  let dist = _toTarget.length();
  if (dist < 1e-5) return false;
  // Never fully straighten: a locked knee looks broken and the next frame's
  // bend axis becomes undefined.
  const maxReach = (l1 + l2) * 0.995;
  const minReach = Math.abs(l1 - l2) + (l1 + l2) * 0.02;
  const clamped = dist < minReach ? minReach : dist > maxReach ? maxReach : dist;

  // bend plane from the current pose
  _a.subVectors(_mid, _root);
  _b.subVectors(_end, _root);
  _axis.crossVectors(_a, _b);
  if (_axis.lengthSq() < 1e-10) {
    // straight chain: fall back to a supplied hint, else any perpendicular
    if (poleFallback) _axis.crossVectors(_a, poleFallback);
    if (_axis.lengthSq() < 1e-10) _axis.set(_a.z, 0, -_a.x);
    if (_axis.lengthSq() < 1e-10) _axis.set(1, 0, 0);
  }
  _axis.normalize();

  // --- 1. re-bend --------------------------------------------------------
  const curDist = _root.distanceTo(_end);
  const cosCur = clampCos((l1 * l1 + curDist * curDist - l2 * l2) / (2 * l1 * curDist));
  const cosNew = clampCos((l1 * l1 + clamped * clamped - l2 * l2) / (2 * l1 * clamped));
  const rootDelta = Math.acos(cosNew) - Math.acos(cosCur);

  const cosCurM = clampCos((l1 * l1 + l2 * l2 - curDist * curDist) / (2 * l1 * l2));
  const cosNewM = clampCos((l1 * l1 + l2 * l2 - clamped * clamped) / (2 * l1 * l2));
  const midDelta = Math.acos(cosNewM) - Math.acos(cosCurM);

  if (Math.abs(rootDelta) > 1e-5) {
    _q.setFromAxisAngle(_axis, rootDelta);
    rotateWorld(rootBone, _q, w);
    rootBone.updateMatrixWorld(true);
  }
  if (Math.abs(midDelta) > 1e-5) {
    _q.setFromAxisAngle(_axis, midDelta);
    rotateWorld(midBone, _q, w);
    midBone.updateMatrixWorld(true);
  }

  // --- 2. swing onto the target -----------------------------------------
  worldPos(endBone, _end);
  _toEnd.subVectors(_end, _root);
  if (_toEnd.lengthSq() > 1e-10) {
    _toEnd.normalize();
    _toTarget.subVectors(target, _root).normalize();
    _q.setFromUnitVectors(_toEnd, _toTarget);
    rotateWorld(rootBone, _q, w);
    rootBone.updateMatrixWorld(true);
  }
  return true;
}

function clampCos(v) { return v < -1 ? -1 : v > 1 ? 1 : v; }

/** Read a bone's current world rotation. */
export function captureWorldQuat(bone, out) {
  bone.matrixWorld.decompose(_pos, out, _scale);
  return out;
}

/**
 * Put a bone back to a world rotation it held earlier.
 *
 * Foot IK is incomplete without this: bending the knee to reach a target also
 * swings the foot, so a planted foot silently pitches its toes into the air.
 * Restoring the FK world rotation after the solve is what keeps the sole where
 * the animator put it.
 */
export function restoreWorldQuat(bone, saved, weight) {
  if (weight <= 0.0005) return;
  bone.matrixWorld.decompose(_pos, _qw, _scale);
  _q.copy(saved).multiply(_qw.invert());
  rotateWorld(bone, _q, weight > 1 ? 1 : weight);
  bone.updateMatrixWorld(true);
}

/**
 * Point a bone's "aim axis" at a world target, weighted. Used to settle a foot
 * onto a slope and to keep the hands square on the stick after the arm IK.
 * `localAim` is the bone-local direction that should end up along `dir`.
 */
const _aimWorld = new THREE.Vector3();
const _dirN = new THREE.Vector3();
export function aimBone(bone, localAim, dir, weight) {
  if (weight <= 0.0005) return;
  bone.matrixWorld.decompose(_pos, _qw, _scale);
  _aimWorld.copy(localAim).applyQuaternion(_qw).normalize();
  _dirN.copy(dir).normalize();
  if (_aimWorld.dot(_dirN) > 0.99995) return;
  _q.setFromUnitVectors(_aimWorld, _dirN);
  rotateWorld(bone, _q, weight > 1 ? 1 : weight);
  bone.updateMatrixWorld(true);
}
