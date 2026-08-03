import * as THREE from 'three';
import { POSE_BONES, BONE_INDEX, BONE_COUNT } from './Pose.js';

/**
 * Calibration layer between hand-authored character-space poses and whatever
 * rest pose the rig actually shipped with.
 *
 * The GLB has no clips and no guarantees: bones arrive with arbitrary local
 * axes, an arbitrary units-per-metre (this one is ~108, i.e. centimetres), and
 * an arbitrary facing (this one is anatomically +Z, not the game's -Z). Rather
 * than hard-code any of that, we measure it from the bind pose:
 *
 *   up      = Hips -> Neck
 *   right   = LeftArm -> RightArm, orthogonalised against up
 *   forward = up x right     (matches -Z-is-forward for a standard rig)
 *
 * With those we build one quaternion `C` that maps canonical character space
 * into rig space, and per bone a fixed `A = conj(parentBindRotation) * C`.
 * Applying an authored delta Q is then:
 *
 *      local = A * Q * conj(A) * restLocal
 *
 * Three quaternion multiplies per bone per frame, no trig, no allocation, and
 * because the conjugation uses the *parent's* bind rotation the delta is
 * carried by the parent's current rotation — i.e. child rotations behave
 * hierarchically, the way an animator expects an elbow to follow a shoulder.
 */

/** Every bone the rig is expected to have, including the non-skinned tips. */
const ALL_BONES = [
  'root', 'Hips', 'Spine', 'Spine1', 'Spine2', 'Neck', 'Head', 'Head_end',
  'LeftShoulder', 'LeftArm', 'LeftForeArm', 'LeftHand', 'LeftHand_end',
  'RightShoulder', 'RightArm', 'RightForeArm', 'RightHand', 'RightHand_end',
  'LeftUpLeg', 'LeftLeg', 'LeftFoot', 'LeftToeBase', 'LeftToeBase_end',
  'RightUpLeg', 'RightLeg', 'RightFoot', 'RightToeBase', 'RightToeBase_end',
];

const _m = new THREE.Matrix4();
const _basis = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _qa = new THREE.Quaternion();
const _qb = new THREE.Quaternion();

export class RigBinding {
  constructor(root, boneLookup) {
    /** @type {Record<string, THREE.Bone>} */
    this.bones = {};
    this.valid = false;
    this.root = root;

    // Prefer combat's own lookup when it publishes one; fall back to a traverse
    // so we still work if the rig is handed to us bare.
    if (boneLookup) {
      for (const n of ALL_BONES) if (boneLookup[n]) this.bones[n] = boneLookup[n];
    }
    // Always fill gaps by traversing, even when the lookup looked complete: the
    // `*_end` tips are not skin joints, so a lookup built from `isBone` or from
    // skeleton.bones silently omits them — and those tips are what give us the
    // finger direction for the grip and the ankle height for foot planting.
    if (root) {
      const want = new Set(ALL_BONES);
      root.traverse((o) => { if (want.has(o.name) && !this.bones[o.name]) this.bones[o.name] = o; });
    }

    const need = ['Hips', 'Spine2', 'Neck', 'LeftArm', 'RightArm', 'LeftUpLeg', 'RightUpLeg', 'LeftFoot', 'RightFoot'];
    if (need.some((n) => !this.bones[n])) return;

    /** posed bones, in slot order; may contain undefined */
    this.list = POSE_BONES.map((n) => this.bones[n] || null);

    this.#captureRest();
    this.#buildCharacterFrame();
    this.#buildTransforms();
    this.#measureProportions();
    /** rig-space -> world rotation, refreshed once a frame by updateWorldFrame */
    this.qRig = new THREE.Quaternion();
    this.updateWorldFrame();
    this.valid = true;
  }

  // --- calibration ----------------------------------------------------------

  #captureRest() {
    this.restQ = new Array(BONE_COUNT);
    this.restS = new Array(BONE_COUNT);
    this.restP = new Array(BONE_COUNT);
    for (let i = 0; i < BONE_COUNT; i++) {
      const b = this.list[i];
      if (!b) continue;
      this.restQ[i] = b.quaternion.clone();
      this.restS[i] = b.scale.clone();
      this.restP[i] = b.position.clone();
    }

    // Bind (rest) transform of every bone, expressed in the space of the
    // topmost bone's parent. Composed from local matrices so it is independent
    // of where the rig currently sits in the scene.
    this.topBone = this.bones.root || this.bones.Hips;
    while (this.topBone.parent && ALL_BONES.includes(this.topBone.parent.name)) {
      this.topBone = this.topBone.parent;
    }

    /** @type {Map<THREE.Object3D, {pos:THREE.Vector3, rot:THREE.Quaternion, mat:THREE.Matrix4}>} */
    this.bind = new Map();
    const walk = (obj, parentMat) => {
      obj.updateMatrix();
      const mat = new THREE.Matrix4().multiplyMatrices(parentMat, obj.matrix);
      const pos = new THREE.Vector3();
      const rot = new THREE.Quaternion();
      mat.decompose(pos, rot, _s);
      this.bind.set(obj, { pos, rot, mat });
      for (const c of obj.children) if (ALL_BONES.includes(c.name)) walk(c, mat);
    };
    walk(this.topBone, _m.identity());
  }

  #buildCharacterFrame() {
    const bindOf = (n) => this.bind.get(this.bones[n]);
    const hips = bindOf('Hips').pos, neck = bindOf('Neck').pos;
    const la = bindOf('LeftArm').pos, ra = bindOf('RightArm').pos;

    const up = new THREE.Vector3().subVectors(neck, hips).normalize();
    const right = new THREE.Vector3().subVectors(ra, la).normalize();
    right.addScaledVector(up, -right.dot(up)).normalize();   // orthogonalise
    const fwd = new THREE.Vector3().crossVectors(up, right).normalize();

    this.axisUp = up;
    this.axisRight = right;
    this.axisFwd = fwd;

    // Columns [right, up, back]: canonical space has -Z forward, so the third
    // basis vector is the character's back.
    _basis.makeBasis(right, up, fwd.clone().negate());
    this.charFrame = new THREE.Quaternion().setFromRotationMatrix(_basis);
    this.charFrameInv = this.charFrame.clone().invert();
  }

  #buildTransforms() {
    this.A = new Array(BONE_COUNT);
    this.Ainv = new Array(BONE_COUNT);
    for (let i = 0; i < BONE_COUNT; i++) {
      const b = this.list[i];
      if (!b) continue;
      const parentBind = this.bind.get(b.parent);
      const pr = parentBind ? parentBind.rot : _q.identity();
      const A = new THREE.Quaternion().copy(pr).invert().multiply(this.charFrame);
      this.A[i] = A;
      this.Ainv[i] = A.clone().invert();
    }
    this.hipsIndex = BONE_INDEX.Hips;
  }

  #measureProportions() {
    // Bone-space units per metre. The rig is authored in centimetres and scaled
    // down by an ancestor node, so anything we write in metres (hips offsets,
    // the stick, IK targets pushed back into bone space) has to be converted.
    this.root.updateMatrixWorld(true);
    const hipsW = _v.setFromMatrixPosition(this.bones.Hips.matrixWorld);
    const neckW = _v2.setFromMatrixPosition(this.bones.Neck.matrixWorld);
    const worldSpan = hipsW.distanceTo(neckW);
    const bindSpan = this.bind.get(this.bones.Hips).pos.distanceTo(this.bind.get(this.bones.Neck).pos);
    this.unitsPerMetre = worldSpan > 1e-5 ? bindSpan / worldSpan : 1;

    // Rest height of every foot joint above the rig's origin, in metres, read
    // straight off the untouched rest pose. Foot planting compares live heights
    // against these, so it needs no guesses about where the sole is: whatever
    // height a joint sits at in the rest pose IS its planted height. This rig
    // for instance has its toe bone 10cm BELOW its ankle and its toe tip below
    // the sole — any hand-derived "ankle height" constant would be wrong.
    const rootY = _v.setFromMatrixPosition(this.root.matrixWorld).y;
    this.restY = new Map();
    for (const n of ['LeftFoot', 'RightFoot', 'LeftToeBase', 'RightToeBase',
      'LeftToeBase_end', 'RightToeBase_end']) {
      const b = this.bones[n];
      if (b) this.restY.set(b, _v2.setFromMatrixPosition(b.matrixWorld).y - rootY);
    }
    this.ankleHeight = this.restY.get(this.bones.LeftFoot) ?? 0.09;

    // Character axes expressed in the root object's local space, so we can turn
    // them into world axes every frame with one quaternion multiply — and stay
    // correct no matter which way combat decides to face the rig.
    const toRoot = new THREE.Matrix4().copy(this.root.matrixWorld).invert()
      .multiply(this.topBone.parent ? this.topBone.parent.matrixWorld : _m.identity());
    // decompose, NOT setFromRotationMatrix: the rig carries a ~0.009 uniform
    // scale and the trace-based extraction silently returns nonsense for a
    // scaled basis. This cost an afternoon; do not "simplify" it back.
    const rotToRoot = new THREE.Quaternion();
    toRoot.decompose(_v, rotToRoot, _v2);
    this.fwdInRoot = this.axisFwd.clone().applyQuaternion(rotToRoot).normalize();
    this.upInRoot = this.axisUp.clone().applyQuaternion(rotToRoot).normalize();
    this.rightInRoot = this.axisRight.clone().applyQuaternion(rotToRoot).normalize();

    // Leg segment lengths in metres, for IK reach clamping.
    const upLeg = this.bind.get(this.bones.LeftUpLeg).pos;
    const leg = this.bind.get(this.bones.LeftLeg).pos;
    const foot = this.bind.get(this.bones.LeftFoot).pos;
    this.thighLength = upLeg.distanceTo(leg) / this.unitsPerMetre;
    this.shinLength = leg.distanceTo(foot) / this.unitsPerMetre;
  }

  // --- runtime --------------------------------------------------------------

  /**
   * Refresh the rig-space -> world rotation. Call once per frame, before any
   * `worldAxis` query.
   *
   * Read off the SKELETON's parent, not off `root`. combat hangs the rig under
   * a cosmetic `tilt` node — up to 0.20rad of bank in a hard turn and 0.41rad of
   * forward pitch through a dodge — and reading the frame off `root` misses all
   * of it. Every consumer of these axes (the stick aim solver, the lean springs,
   * the foot planter's pole vector) was therefore working in a frame that could
   * be 23 degrees away from the one the bones were actually in, for the whole of
   * every dive and every swing.
   */
  updateWorldFrame() {
    const p = this.topBone?.parent;
    if (p) {
      p.updateWorldMatrix(true, false);
      p.matrixWorld.decompose(_v, this.qRig, _s);
    } else {
      this.root.getWorldQuaternion(this.qRig);
    }
    return this.qRig;
  }

  /** Character-space direction -> world direction (unit in, unit out). */
  worldAxis(which, out) {
    const src = which === 'fwd' ? this.axisFwd : which === 'right' ? this.axisRight : this.axisUp;
    return out.copy(src).applyQuaternion(this.qRig).normalize();
  }

  /** Write a composed pose onto the skeleton. The only place bones are touched. */
  apply(pose) {
    const q = pose.q, s = pose.s;
    for (let i = 0; i < BONE_COUNT; i++) {
      const b = this.list[i];
      if (!b) continue;
      const j = i * 4;
      _qa.set(q[j], q[j + 1], q[j + 2], q[j + 3]);
      b.quaternion.copy(this.A[i]).multiply(_qa).multiply(this.Ainv[i]).multiply(this.restQ[i]);
      const k = i * 3;
      const rs = this.restS[i];
      b.scale.set(rs.x * s[k], rs.y * s[k + 1], rs.z * s[k + 2]);
    }

    // Hips translation. This is bone-local skeletal animation (every walk cycle
    // ever authored moves the pelvis); the character's world transform still
    // belongs entirely to combat.
    const hips = this.list[this.hipsIndex];
    if (hips) {
      _v.set(pose.off[0], pose.off[1], pose.off[2])
        .applyQuaternion(this.A[this.hipsIndex])
        .multiplyScalar(this.unitsPerMetre);
      hips.position.copy(this.restP[this.hipsIndex]).add(_v);
    }
  }

  /** Rotate a bone by a world-space delta quaternion, preserving its parent chain. */
  applyWorldDelta(bone, deltaWorld) {
    bone.parent.matrixWorld.decompose(_p, _qb, _s);
    bone.matrixWorld.decompose(_p, _qa, _s);
    _qb.invert().multiply(deltaWorld).multiply(_qa);
    bone.quaternion.copy(_qb);
  }

  restore() {
    for (let i = 0; i < BONE_COUNT; i++) {
      const b = this.list[i];
      if (!b) continue;
      b.quaternion.copy(this.restQ[i]);
      b.scale.copy(this.restS[i]);
      b.position.copy(this.restP[i]);
    }
  }
}
