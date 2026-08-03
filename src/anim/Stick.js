import * as THREE from 'three';
import { Random } from '../core/Random.js';

/**
 * The stick. A shillelagh: thin where it's held, swelling into a knobbly head
 * so the silhouette reads as "this will hurt" from any angle and at any size.
 *
 * Built as a swept tube along a hand-shaped spine rather than a cylinder with
 * noise, because the readable parts of a club are the bend and the taper — the
 * bark detail only has to survive being seen for four frames during a swing.
 *
 * Seeded from a constant so the weapon is identical every run; a hero prop that
 * reshuffles between sessions is a bug, not variety.
 */

const RINGS = 15;
const RADIALS = 7;          // odd count reads as organic, even reads as machined
const LENGTH = 1.16;        // metres, butt to tip
const GRIP_AT = 0.20;       // where along the shaft the hand closes, 0..1

/** Shaft radius profile: thin grip, thinner waist, heavy knobbed head. */
function radiusAt(t) {
  const grip = 0.0235 - 0.004 * Math.sin(t * 9.0);
  const waist = 0.0175;
  const head = 0.049;
  let r;
  if (t < 0.30) r = THREE.MathUtils.lerp(grip, waist, t / 0.30);
  else if (t < 0.80) r = THREE.MathUtils.lerp(waist, head * 0.62, (t - 0.30) / 0.50);
  else if (t < 0.93) r = THREE.MathUtils.lerp(head * 0.62, head, (t - 0.80) / 0.13);
  else r = THREE.MathUtils.lerp(head, head * 0.55, (t - 0.93) / 0.07);
  // growth rings / knuckles along the length
  r += 0.0035 * Math.sin(t * 26.0) + 0.0022 * Math.sin(t * 61.0 + 1.7);
  return r;
}

/** Spine of the stick: a lazy S so it never reads as a dowel. */
function spineAt(t, out) {
  out.set(
    0.052 * Math.sin(t * 2.05 + 0.35) - 0.018,
    (t - GRIP_AT) * LENGTH,             // origin sits in the hand, not at the butt
    0.030 * Math.sin(t * 1.55 + 1.20) - 0.026
  );
  return out;
}

const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _tan = new THREE.Vector3();
const _nrm = new THREE.Vector3();
const _bin = new THREE.Vector3();
const _up = new THREE.Vector3(0, 0, 1);

function buildGeometry(rng) {
  const verts = [];
  const norms = [];
  const uvs = [];
  const cols = [];
  const idx = [];

  const barkDark = new THREE.Color('#4a3220');
  const barkLight = new THREE.Color('#9a7247');
  const wear = new THREE.Color('#b9a37e');
  const c = new THREE.Color();

  // per-radial jitter, constant along the length so it reads as a grain
  const grain = new Float32Array(RADIALS);
  for (let a = 0; a < RADIALS; a++) grain[a] = rng.range(-0.0022, 0.0032);

  for (let i = 0; i <= RINGS; i++) {
    const t = i / RINGS;
    spineAt(t, _p);
    spineAt(Math.min(1, t + 0.02), _p2);
    _tan.subVectors(_p2, _p).normalize();
    if (_tan.lengthSq() < 1e-8) _tan.set(0, 1, 0);
    _nrm.crossVectors(_tan, _up).normalize();
    if (_nrm.lengthSq() < 1e-8) _nrm.set(1, 0, 0);
    _bin.crossVectors(_nrm, _tan).normalize();

    const r = radiusAt(t);
    // gnarl: the cross-section is an irregular polygon that slowly rotates
    const twist = t * 1.4;
    for (let a = 0; a < RADIALS; a++) {
      const ang = (a / RADIALS) * Math.PI * 2 + twist;
      const lump = 1 + 0.13 * Math.sin(ang * 3 + t * 11) + 0.08 * Math.sin(ang * 5 - t * 7);
      const rr = r * lump + grain[a] * (0.4 + t * 0.6);
      verts.push(
        _p.x + (Math.cos(ang) * _nrm.x + Math.sin(ang) * _bin.x) * rr,
        _p.y + (Math.cos(ang) * _nrm.y + Math.sin(ang) * _bin.y) * rr,
        _p.z + (Math.cos(ang) * _nrm.z + Math.sin(ang) * _bin.z) * rr
      );
      norms.push(0, 0, 0);
      uvs.push(a / RADIALS, t * 3.2);

      // crevices go dark, high spots catch light, the grip is polished by use
      const shade = THREE.MathUtils.clamp((lump - 0.9) * 2.2, 0, 1);
      c.copy(barkDark).lerp(barkLight, shade * 0.85 + rng.range(0, 0.18));
      const polish = Math.max(0, 1 - Math.abs(t - GRIP_AT) * 5.5);
      if (polish > 0) c.lerp(wear, polish * 0.55);
      if (t > 0.86) c.lerp(wear, (t - 0.86) * 2.6);   // battered striking end
      cols.push(c.r, c.g, c.b);
    }
  }

  for (let i = 0; i < RINGS; i++) {
    for (let a = 0; a < RADIALS; a++) {
      const a1 = (a + 1) % RADIALS;
      const r0 = i * RADIALS, r1 = (i + 1) * RADIALS;
      idx.push(r0 + a, r1 + a, r1 + a1);
      idx.push(r0 + a, r1 + a1, r0 + a1);
    }
  }

  // caps — a hollow tube catches the light wrong at the butt end
  for (const [t, dir] of [[0, -1], [1, 1]]) {
    spineAt(t, _p);
    const centre = verts.length / 3;
    verts.push(_p.x, _p.y + dir * 0.004, _p.z);
    norms.push(0, 0, 0);
    uvs.push(0.5, t);
    c.copy(barkDark).lerp(wear, t > 0.5 ? 0.55 : 0.3);
    cols.push(c.r, c.g, c.b);
    const ring = t === 0 ? 0 : RINGS * RADIALS;
    for (let a = 0; a < RADIALS; a++) {
      const a1 = (a + 1) % RADIALS;
      if (dir < 0) idx.push(centre, ring + a1, ring + a);
      else idx.push(centre, ring + a, ring + a1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(norms, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

/** Two short stubs where branches were snapped off. Cheap, huge silhouette win. */
function buildStubs(rng) {
  const parts = [];
  for (let i = 0; i < 2; i++) {
    const t = i === 0 ? 0.47 : 0.72;
    const g = new THREE.ConeGeometry(0.016 - i * 0.003, 0.055 + i * 0.02, 5, 1, false);
    g.translate(0, 0.026, 0);
    const m = new THREE.Object3D();
    spineAt(t, _p);
    m.position.copy(_p);
    m.rotation.set(rng.range(0.9, 1.35), rng.range(0, Math.PI * 2), rng.range(-0.4, 0.4));
    parts.push({ geometry: g, matrix: new THREE.Matrix4() });
    m.updateMatrix();
    parts[parts.length - 1].matrix.copy(m.matrix);
  }
  return parts;
}

/**
 * A leather binding around the grip: a fat barrel of overlapping turns, sized
 * to roughly fill a closed fist (~9cm long, ~1.6x the shaft radius). Slight
 * per-turn jitter so it reads as wound cord rather than a machined collar.
 */
function buildGripWrap(rng) {
  const parts = [];
  const turns = 7;
  const span = 0.092;                       // metres of shaft covered
  for (let i = 0; i < turns; i++) {
    const f = i / (turns - 1);
    const t = GRIP_AT + (f - 0.5) * (span / LENGTH);
    const base = radiusAt(t);
    // Fattest in the middle of the fist, tapering at both ends, so the wrap has
    // a silhouette instead of being a uniform tube.
    const bulge = 1.42 + 0.30 * Math.sin(f * Math.PI);
    const r = base * bulge + 0.004;
    const g = new THREE.CylinderGeometry(r, r * rng.range(0.94, 1.02), span / turns * 1.35, 9, 1);
    const m = new THREE.Object3D();
    spineAt(t, m.position);
    m.rotation.set(rng.range(-0.06, 0.06), rng.range(0, Math.PI * 2), rng.range(-0.06, 0.06));
    m.updateMatrix();
    parts.push({ geometry: g, matrix: m.matrix.clone() });
  }
  return parts;
}

/**
 * Build the stick as a self-contained Object3D whose origin is the grip point.
 * `userData` carries the handles other systems need: tip, butt, and the second
 * grip the left hand IKs onto for two-handed swings.
 */
export function buildStick(ctx) {
  const rng = new Random(0xB0575ACC);
  const geo = buildGeometry(rng);

  // merge the stubs into the same buffer so the stick stays one draw call
  const stubs = buildStubs(rng);
  const merged = mergeInto(geo, stubs, new THREE.Color('#5a3d26'));

  // Leather grip wrap, merged into the same buffer (still one draw call).
  //
  // The rig has 23 bones and no fingers, so the hand is frozen in its open bind
  // pose and physically cannot close around anything. A bare shaft passing an
  // open palm reads as a stick floating next to a hand. A fat wrap at exactly
  // the grip point fills the space the fingers would occupy and gives the eye
  // the "held here" cue it is looking for — the standard cheat for a rig
  // without finger joints, and far cheaper than faking a fist.
  const wrapParts = buildGripWrap(rng);
  const withWrap = mergeInto(merged, wrapParts, new THREE.Color('#3b2a1d'));

  const render = ctx.get?.('render');
  const mat = render?.makeMaterial
    ? render.makeMaterial({ color: '#8a6640', roughness: 0.88, metalness: 0.0, rim: 0.85, band: 0.3 })
    : new THREE.MeshStandardMaterial({ color: new THREE.Color('#8a6640'), roughness: 0.88, metalness: 0 });

  // Vertex colours carry the bark shading. Guarded: the shared stylized material
  // may be a ShaderMaterial that doesn't declare a colour attribute.
  if (mat.isMeshStandardMaterial || mat.isMeshPhysicalMaterial || mat.isMeshToonMaterial ||
    mat.isMeshLambertMaterial || mat.isMeshPhongMaterial || mat.isMeshBasicMaterial) {
    mat.vertexColors = true;
    mat.needsUpdate = true;
  }

  const mesh = new THREE.Mesh(withWrap, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = false;   // it is never big enough on screen to matter
  mesh.frustumCulled = false;   // parented to a bone; its bounds lie about where it is
  mesh.name = 'stick';

  const group = new THREE.Object3D();
  group.name = 'stickRoot';
  group.add(mesh);

  const tip = new THREE.Object3D();
  spineAt(1, tip.position);
  tip.name = 'stickTip';
  group.add(tip);

  const butt = new THREE.Object3D();
  spineAt(0, butt.position);
  butt.name = 'stickButt';
  group.add(butt);

  // where the off hand grabs during two-handed swings
  const grip2 = new THREE.Object3D();
  spineAt(GRIP_AT + 0.185, grip2.position);
  grip2.name = 'stickGrip2';
  group.add(grip2);

  group.userData.tip = tip;
  group.userData.butt = butt;
  group.userData.grip2 = grip2;
  group.userData.mesh = mesh;
  group.userData.length = LENGTH;
  return group;
}

/** Fold the stub cones into the trunk geometry so it stays a single draw call. */
function mergeInto(base, parts, tint) {
  if (!parts.length) return base;
  const posA = [Array.from(base.attributes.position.array)];
  const nrmA = [Array.from(base.attributes.normal.array)];
  const uvA = [Array.from(base.attributes.uv.array)];
  const colA = [Array.from(base.attributes.color.array)];
  const idxA = [Array.from(base.index.array)];
  let offset = base.attributes.position.count;

  const nm = new THREE.Matrix3();
  for (const part of parts) {
    const g = part.geometry;
    const p = g.attributes.position;
    const n = g.attributes.normal;
    nm.setFromMatrix4(part.matrix).invert().transpose();
    const pv = [], nv = [], uv = [], cv = [];
    for (let i = 0; i < p.count; i++) {
      _p.fromBufferAttribute(p, i).applyMatrix4(part.matrix);
      pv.push(_p.x, _p.y, _p.z);
      _p2.fromBufferAttribute(n, i).applyMatrix3(nm).normalize();
      nv.push(_p2.x, _p2.y, _p2.z);
      uv.push(0.5, 0.5);
      cv.push(tint.r, tint.g, tint.b);
    }
    posA.push(pv); nrmA.push(nv); uvA.push(uv); colA.push(cv);
    const gi = g.index ? Array.from(g.index.array) : [...Array(p.count).keys()];
    idxA.push(gi.map((v) => v + offset));
    offset += p.count;
    g.dispose();
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(posA.flat(), 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(nrmA.flat(), 3));
  out.setAttribute('uv', new THREE.Float32BufferAttribute(uvA.flat(), 2));
  out.setAttribute('color', new THREE.Float32BufferAttribute(colA.flat(), 3));
  out.setIndex(idxA.flat());
  out.computeBoundingSphere();
  base.dispose();
  return out;
}

/**
 * Parent the stick to the right hand with a grip that is derived from the rig
 * rather than eyeballed:
 *
 *  - the shaft runs along the character's forward axis at bind, which is the
 *    axis a fist closes around when the arms are out in a T-pose with the palms
 *    facing down (i.e. perpendicular to both the forearm and the palm normal)
 *  - it is pushed out along the fingers to the middle of the fist, and down onto
 *    the palm by half the shaft's own radius, so it rests against the hand
 *    instead of skewering it
 *  - a small roll stops it looking machined-perpendicular to the arm
 *
 * Bone space is centimetres, so everything authored in metres is scaled on the
 * way in. Get that wrong and the stick is 100x too small — invisible, not broken.
 */
export const GRIP = {
  alongFingers: 0.043,   // m from the wrist toward the knuckles: middle of the fist
  intoPalm: 0.026,       // m onto the palm surface, so the shaft rests instead of skewers
  roll: 0.20,            // rad about the shaft — a perfectly square grip looks machined
  /**
   * rad, tips the shaft from palm-perpendicular toward the fingertips. NEGATIVE
   * tilts toward the fingers. A pure perpendicular grip (0) is what a hammer
   * does and it makes every swing read as "resting a bat on my shoulder"; ~-50°
   * turns the stick into an extension of the arm, which is what sells an arc.
   */
  pitch: -0.88,
};

const _fingers = new THREE.Vector3();
const _palm = new THREE.Vector3();
const _shaft = new THREE.Vector3();
const _side = new THREE.Vector3();
const _zAxis = new THREE.Vector3();
const _mBasis = new THREE.Matrix4();
const _qGrip = new THREE.Quaternion();
const _qAdj = new THREE.Quaternion();

export function computeGrip(binding, side = 'Right') {
  const hand = binding.bones[`${side}Hand`];
  if (!hand || !binding.bind.has(hand)) return null;
  const handEnd = binding.bones[`${side}Hand_end`];
  const bindRot = binding.bind.get(hand).rot;
  const upm = binding.unitsPerMetre;
  const mirror = side === 'Left' ? -1 : 1;

  // fingers: wrist -> fingertips, in hand-local space
  if (handEnd && handEnd.position.lengthSq() > 1e-8) _fingers.copy(handEnd.position).normalize();
  else _fingers.copy(binding.axisRight).multiplyScalar(mirror).applyQuaternion(_qGrip.copy(bindRot).invert()).normalize();

  // palm normal at bind = character down (a Mixamo T-pose holds the palms down)
  _palm.copy(binding.axisUp).applyQuaternion(_qGrip.copy(bindRot).invert()).normalize();

  // shaft direction = character forward, expressed in hand space
  _shaft.copy(binding.axisFwd).applyQuaternion(_qGrip.copy(bindRot).invert()).normalize();
  // orthogonalise against the fingers so a non-ideal rig can't shear the grip
  _shaft.addScaledVector(_fingers, -_shaft.dot(_fingers)).normalize();
  _side.crossVectors(_fingers, _shaft).normalize();
  _zAxis.crossVectors(_side, _shaft).normalize();   // completes a right-handed basis

  // the stick's own +Y must land on _shaft
  _mBasis.makeBasis(_side, _shaft, _zAxis);
  _qGrip.setFromRotationMatrix(_mBasis);
  _qAdj.setFromAxisAngle(_shaft, GRIP.roll * mirror);
  _qGrip.premultiply(_qAdj);
  _qAdj.setFromAxisAngle(_side, GRIP.pitch);
  _qGrip.premultiply(_qAdj);
  _shaft.applyQuaternion(_qAdj);   // the axis the off hand aims along, post-tilt

  return {
    position: new THREE.Vector3()
      .addScaledVector(_fingers, GRIP.alongFingers * upm)
      .addScaledVector(_palm, -GRIP.intoPalm * upm),
    quaternion: _qGrip.clone(),
    /** the hand-local axis that runs along a held shaft */
    axis: _shaft.clone().normalize(),
    scale: upm,
  };
}

export function attachStick(binding, stick) {
  const hand = binding.bones.RightHand;
  const grip = computeGrip(binding, 'Right');
  if (!hand || !grip) return false;

  stick.quaternion.copy(grip.quaternion);
  stick.position.copy(grip.position);
  // bones live in centimetres; the stick was modelled in metres
  stick.scale.setScalar(grip.scale);

  hand.add(stick);
  return true;
}

const _t0 = new THREE.Vector3();
const _t1 = new THREE.Vector3();
const _box = new THREE.Box3();

/**
 * Describe whatever stick the player is actually holding.
 *
 * `combat` owns the player's weapon and already parents one to the right hand,
 * so building a second here would put two clubs in one fist — a duplicated
 * silhouette *and* a wasted draw call. This measures the prop we were given
 * instead: the shaft axis (in hand space, which is what the aim solver rotates),
 * and the three points every consumer asks for.
 *
 * Falls back to `buildStick` only if nobody supplied one at all.
 *
 * @returns {{obj:THREE.Object3D, tip:THREE.Vector3, butt:THREE.Vector3,
 *            grip2:THREE.Vector3, shaftHand:THREE.Vector3, owned:boolean}|null}
 */
export function describeStick(binding, obj, markers) {
  const hand = binding.bones.RightHand;
  if (!obj || !hand) return null;

  // Prefer explicit markers when the owner published them; otherwise measure the
  // geometry, which is what makes this work for any prop anyone hands us.
  let butt = markers?.butt ? _t0.copy(markers.butt.position).clone() : null;
  let tip = markers?.tip ? _t1.copy(markers.tip.position).clone() : null;
  if (!butt || !tip) {
    _box.makeEmpty();
    obj.traverse((o) => {
      if (!o.isMesh || !o.geometry) return;
      o.geometry.computeBoundingBox?.();
      const bb = o.geometry.boundingBox;
      if (!bb) return;
      _t0.copy(bb.min).applyMatrix4(o.matrix); _box.expandByPoint(_t0);
      _t0.copy(bb.max).applyMatrix4(o.matrix); _box.expandByPoint(_t0);
    });
    if (_box.isEmpty()) return null;
    // The shaft is the longest axis of the prop's own bounds.
    _box.getSize(_t0);
    const axis = _t0.x > _t0.y && _t0.x > _t0.z ? 'x' : _t0.y > _t0.z ? 'y' : 'z';
    butt = _box.min.clone(); tip = _box.max.clone();
    for (const k of ['x', 'y', 'z']) {
      if (k === axis) continue;
      const mid = (_box.min[k] + _box.max[k]) * 0.5;
      butt[k] = mid; tip[k] = mid;
    }
  }

  const shaftHand = tip.clone().sub(butt).applyQuaternion(obj.quaternion).normalize();
  return {
    obj,
    tip, butt,
    grip2: butt.clone().lerp(tip, 0.42),
    shaftHand,
    owned: false,
  };
}
