import * as THREE from 'three';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';

/**
 * Builds the player's visual hierarchy and the stick.
 *
 * Hierarchy, and why it has three levels:
 *   root   — authoritative gameplay transform, feet at the origin, yaw only.
 *            Everything outside combat reads this.
 *   tilt   — cosmetic lean (banking into turns, dive on a dodge). Kept separate
 *            so leaning never contaminates the gameplay yaw, and so `anim` —
 *            which owns bone rotations — can't end up fighting it.
 *   visual — constant yaw offset that maps the source model's facing onto the
 *            project convention (yaw 0 = facing -Z).
 */

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qInv = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _fingers = new THREE.Vector3();
const _palm = new THREE.Vector3();
const _shaft = new THREE.Vector3();
const _side = new THREE.Vector3();
const _zAxis = new THREE.Vector3();
const _mBasis = new THREE.Matrix4();
const _qGrip = new THREE.Quaternion();
const _qAdj = new THREE.Quaternion();

/**
 * Grading options handed to `render.makeCharacterMaterial()`.
 *
 * The rig is a photoscan of a construction worker — dark work jacket, dark
 * trousers, cream hard hat, orange ear defenders — dropped into a high-chroma
 * stylized world. Left ungraded it reads as a black silhouette with a blown
 * white hat, which is exactly what the first review pass found.
 *
 * Every number below is a correction for a specific failure of that scan under
 * this lighting rig, not a taste preference:
 *
 *  - `contrast` BELOW 1. The grade pivots on 18% grey in linear space, so a
 *    contrast above 1 pushes the already-dark jacket further toward zero and
 *    the character loses its folds entirely. 0.9 lifts the darks back out of
 *    the floor while leaving the hard hat where it is.
 *  - `saturation` above 1 so the orange ear defenders and the hi-vis trim read
 *    as colour instead of grey, which is the whole joke of the character.
 *  - a warm `tint`, because everything else in the scene is lit cool; the
 *    subject wants to sit in front of the palette, not inside it.
 *  - `aoMapIntensity` well below the default: the scan's baked cavity AO was
 *    authored for a studio HDRI and compounds with this rig's shadow band into
 *    mud around the collar, cuffs and under the helmet brim.
 *  - a tighter, slightly stronger `rim`. Strength separates a dark subject from
 *    a dark ground; the raised `rimPower` narrows it so bloom gets an edge to
 *    chew on instead of a halo around the helmet.
 */
const CHARACTER_GRADE = {
  saturation: 1.30,
  contrast: 0.88,
  tint: '#ffe8d2',
  aoMapIntensity: 0.45,
  // Bind the sky probe explicitly. Dark cloth has almost no diffuse response
  // left after the key light rolls off, and a little extra sky bounce is what
  // keeps the jacket reading as navy twill instead of a hole in the frame.
  envMapIntensity: 1.25,
  normalScale: 1.05,
  rim: 1.5,
  rimPower: 3.1,
  rimWrap: 0.86,
  rimColor: '#cfe6ff',
  // Enough banding to bind the scan to the cartoon lighting, not enough to
  // posterise a face.
  band: 0.18,
  bandSteps: 4.0,
  bandSoft: 0.24,
};

/** Rule 6: never a raw MeshStandardMaterial while `render` exists. */
function makeMaterial(ctx, spec) {
  const r = ctx.get?.('render');
  if (r && typeof r.makeMaterial === 'function') {
    try {
      const m = r.makeMaterial(spec);
      if (m) return m;
    } catch (err) {
      console.warn('[combat] render.makeMaterial failed, falling back', err);
    }
  }
  return new THREE.MeshStandardMaterial({
    color: new THREE.Color(spec.color ?? '#ffffff'),
    roughness: spec.roughness ?? 0.7,
    metalness: spec.metalness ?? 0.0,
  });
}

const tex = (ctx, key) => (ctx.assets?.has?.(key) ? ctx.assets.get(key) : null);

export function buildPlayerRig(ctx) {
  const disposables = [];

  const root = new THREE.Group();
  root.name = 'Player';
  const tilt = new THREE.Group();
  tilt.name = 'PlayerTilt';
  const visual = new THREE.Group();
  visual.name = 'PlayerVisual';
  root.add(tilt);
  tilt.add(visual);

  let rig = null;
  const bones = Object.create(null);

  const gltf = ctx.assets?.has?.('playerModel') ? ctx.assets.get('playerModel') : null;
  if (gltf?.scene) {
    // SkeletonUtils.clone keeps the bone graph and skeleton bindings intact; a
    // plain Object3D.clone() would hand every SkinnedMesh the original skeleton.
    const model = cloneSkinned(gltf.scene);
    visual.add(model);

    model.traverse((o) => {
      // The `_end` tips (Head_end, RightHand_end, toe tips) are not skin joints,
      // so glTF imports them as plain Object3D rather than Bone — but anim and
      // the stick alignment need them by name, so collect them too.
      if (o.isBone || (o.parent?.isBone && !o.isMesh)) bones[o.name] = o;
      if (!o.isMesh) return;
      o.castShadow = true;
      o.receiveShadow = true;
      // A skinned mesh deforms far outside its authored bounds; culling on those
      // bounds makes the player vanish mid-swing at the screen edge.
      o.frustumCulled = false;
      if (o.isSkinnedMesh && !rig) rig = o;
    });

    applySkinMaterial(ctx, model, disposables);
  } else {
    // The rig is genuinely missing (bad deploy, blocked fetch). A grey capsule is
    // not acceptable, so build a readable stylized stand-in and keep playing.
    rig = buildProxyBody(ctx, visual, bones, disposables);
  }

  // Map the source model's facing onto "yaw 0 faces -Z". Derived from the feet
  // rather than hard-coded: toes point forward in every humanoid bind pose, so
  // this stays correct if the rig is ever re-exported from a different tool.
  visual.rotation.y = deriveFacingOffset(bones);

  const { stick, stickTip, stickBase, adopted } =
    resolveStick(ctx, bones, visual, disposables);

  return { root, tilt, visual, rig, bones, stick, stickTip, stickBase, adopted, disposables };
}

/**
 * Who owns the visible stick.
 *
 * `combat` builds and parents the weapon; `anim` takes over its *pose* and
 * measures the shaft axis from the markers we publish. Both halves used to
 * build one, which put two clubs in the same fist — five meshes and five draw
 * calls for a prop that needs one.
 *
 * If `anim` ever hands one over first (an older build of it, or a future one
 * that owns props), adopt that instead of adding a second.
 */
function resolveStick(ctx, bones, visual, disposables) {
  const s = ctx.get?.('anim')?.stick;
  if (s && s.userData?.tip && s.userData?.butt) {
    return { stick: s, stickTip: s.userData.tip, stickBase: s.userData.butt, adopted: true };
  }
  return { ...buildStick(ctx, bones, visual, disposables), adopted: false };
}

/**
 * Safety net for the adopted-stick path: if `anim` built a stick but never
 * managed to parent it to the hand (a rig it could not bind), the player would
 * be swinging nothing. Called at most once, a few frames in, by CombatSystem.
 * @returns {null | {stick, stickTip, stickBase}}
 */
export function buildFallbackStick(ctx, built) {
  const s = buildStick(ctx, built.bones, built.visual, built.disposables);
  built.stick = s.stick;
  built.stickTip = s.stickTip;
  built.stickBase = s.stickBase;
  built.adopted = false;
  return s;
}

function applySkinMaterial(ctx, model, disposables) {
  // `render` owns the character shading model: it binds the three player maps,
  // sets the ORM channel mapping, and — the part this file used to skip — runs
  // the albedo grade that pulls the photoscan into the stylized palette.
  // Building the material by hand here meant the rig was the only thing in the
  // scene not going through that grade, which is why it read as a black cutout.
  const r = ctx.get?.('render');
  let mat = null;
  if (r && typeof r.makeCharacterMaterial === 'function') {
    try {
      mat = r.makeCharacterMaterial(CHARACTER_GRADE);
    } catch (err) {
      console.warn('[combat] render.makeCharacterMaterial failed, falling back', err);
    }
  }

  if (!mat) {
    // No character factory (render missing, or an older build of it). Bind the
    // maps by hand so the player is still textured rather than untextured grey.
    const base = tex(ctx, 'playerBase');
    const nrm = tex(ctx, 'playerNormal');
    const orm = tex(ctx, 'playerORM');
    // roughness/metalness stay at 1 so the ORM map is the sole authority — three
    // multiplies map by scalar, and anything less than 1 silently darkens the map.
    mat = makeMaterial(ctx, {
      color: '#ffffff',
      roughness: 1.0,
      metalness: 1.0,
      map: base,
      normalMap: nrm,
      aoMap: orm,
      roughnessMap: orm,
      metalnessMap: orm,
      ...CHARACTER_GRADE,
    });
    if ('map' in mat && base) mat.map = base;
    if ('normalMap' in mat && nrm) mat.normalMap = nrm;
    if (orm) {
      orm.channel = 0;
      if ('aoMap' in mat) mat.aoMap = orm;
      if ('roughnessMap' in mat) mat.roughnessMap = orm;
      if ('metalnessMap' in mat) mat.metalnessMap = orm;
    }
    if ('roughness' in mat) mat.roughness = 1.0;
    if ('metalness' in mat) mat.metalness = 1.0;
    if ('aoMapIntensity' in mat) mat.aoMapIntensity = CHARACTER_GRADE.aoMapIntensity;
    mat.needsUpdate = true;
  }
  mat.name = 'playerSkin';
  disposables.push(mat);

  // The GLB's original material is deliberately left alone rather than disposed:
  // SkeletonUtils.clone shares materials with the source scene, and freeing it
  // here would break anyone else who loads the same asset later.
  model.traverse((o) => { if (o.isMesh) o.material = mat; });
}

/**
 * Foot -> toe, flattened to the ground plane, is the character's forward axis.
 * Returns the yaw that rotates that axis onto -Z.
 */
function deriveFacingOffset(bones) {
  const pairs = [['LeftFoot', 'LeftToeBase'], ['RightFoot', 'RightToeBase']];
  let fx = 0, fz = 0;
  for (const [a, b] of pairs) {
    const A = bones[a], B = bones[b];
    if (!A || !B) continue;
    A.updateWorldMatrix(true, false);
    B.updateWorldMatrix(true, false);
    fx += B.matrixWorld.elements[12] - A.matrixWorld.elements[12];
    fz += B.matrixWorld.elements[14] - A.matrixWorld.elements[14];
  }
  // Degenerate (no toe bones, or feet perfectly vertical): assume the Mixamo
  // default of a +Z-facing model, which is a half turn away from our convention.
  if (fx * fx + fz * fz < 1e-8) return Math.PI;
  return Math.PI - Math.atan2(fx, fz);
}

// --- stick geometry ----------------------------------------------------------
// A whittled branch, generated rather than authored so the silhouette can be
// tuned directly (architecture §8). `anim` poses it but does not own it.
//
// It is built as ONE merged, vertex-coloured mesh. The previous version was
// four meshes sharing two materials, which cost four draw calls plus a shadow
// pass for a prop that is never more than a few hundred triangles — a
// measurable slice of a 150-call budget spent on a stick.

const STICK_LEN = 1.16;      // metres, butt to tip
const STICK_GRIP = 0.20;     // fraction of the length where the hand closes
const STICK_RINGS = 15;
const STICK_RADIALS = 7;     // odd: the highlight spirals instead of running
                             // dead straight down the shaft, so it reads
                             // hand-cut rather than turned on a lathe

const lerpN = (a, b, t) => a + (b - a) * t;

/** Thin grip, thinner waist, heavy knobbed head — a shillelagh, not a dowel. */
function stickRadiusAt(t) {
  const grip = 0.0235 - 0.004 * Math.sin(t * 9.0);
  let r;
  if (t < 0.30) r = lerpN(grip, 0.0175, t / 0.30);
  else if (t < 0.80) r = lerpN(0.0175, 0.0330, (t - 0.30) / 0.50);
  else if (t < 0.93) r = lerpN(0.0330, 0.0575, (t - 0.80) / 0.13);
  else r = lerpN(0.0575, 0.0320, (t - 0.93) / 0.07);
  // growth rings and knuckles along the length
  return r + 0.0035 * Math.sin(t * 26.0) + 0.0022 * Math.sin(t * 61.0 + 1.7);
}

/** A lazy S, so the shaft never reads as machined. Origin sits in the hand. */
function stickSpineAt(t, out) {
  return out.set(
    0.052 * Math.sin(t * 2.05 + 0.35) - 0.018,
    (t - STICK_GRIP) * STICK_LEN,
    0.030 * Math.sin(t * 1.55 + 1.20) - 0.026,
  );
}

const _sp = new THREE.Vector3();
const _sp2 = new THREE.Vector3();
const _tan = new THREE.Vector3();
const _nrm = new THREE.Vector3();
const _bin = new THREE.Vector3();
const _zax = new THREE.Vector3(0, 0, 1);

function buildStickGeometry(rng) {
  const pos = [], nor = [], uv = [], col = [], idx = [];
  // The club has to separate from TWO things it is nearly always in front of:
  // a dark work jacket and a mid-brown dirt floor. The old palette solved the
  // jacket by lifting everything toward cream (#b8874f bark, #e0c99c wear) and
  // came out the colour of a femur. Simply warming those values solved the bone
  // problem and lost the floor — a mid-brown club on mid-brown dirt vanishes.
  //
  // So separation is bought with RANGE, not with lightness. Near-black crevices
  // against honey-lit high spots give the shaft an internal contrast the ground
  // does not have, which reads at any distance and in any light, while every
  // hue stays inside the wood family. The wide dark-to-light spread is also
  // what makes the whittling legible instead of looking turned on a lathe.
  const barkDark = new THREE.Color('#2c1a0d');
  const barkLight = new THREE.Color('#b8792f');
  const wear = new THREE.Color('#dda75f');
  const cord = new THREE.Color('#241609');
  const c = new THREE.Color();

  // constant per-radial jitter reads as grain running the length of the shaft
  const grain = new Float32Array(STICK_RADIALS);
  for (let a = 0; a < STICK_RADIALS; a++) grain[a] = rng.range(-0.0022, 0.0032);

  for (let i = 0; i <= STICK_RINGS; i++) {
    const t = i / STICK_RINGS;
    stickSpineAt(t, _sp);
    stickSpineAt(Math.min(1, t + 0.02), _sp2);
    _tan.subVectors(_sp2, _sp).normalize();
    if (_tan.lengthSq() < 1e-8) _tan.set(0, 1, 0);
    _nrm.crossVectors(_tan, _zax).normalize();
    if (_nrm.lengthSq() < 1e-8) _nrm.set(1, 0, 0);
    _bin.crossVectors(_nrm, _tan).normalize();

    // The grip wrap is modelled as a swelling of the shaft rather than a
    // separate cylinder, which is the only reason this stays one mesh.
    const wrapU = Math.max(0, 1 - Math.abs(t - STICK_GRIP) * 7.0);
    const r = stickRadiusAt(t) + wrapU * 0.011;
    const twist = t * 1.4;
    for (let a = 0; a < STICK_RADIALS; a++) {
      const ang = (a / STICK_RADIALS) * Math.PI * 2 + twist;
      const lump = 1 + 0.13 * Math.sin(ang * 3 + t * 11) + 0.08 * Math.sin(ang * 5 - t * 7);
      // the wrap is a corded spiral, so it ridges where the shaft does not
      const ridge = wrapU > 0 ? 0.0022 * Math.sin(t * 190 + ang) * wrapU : 0;
      const rr = r * lump + grain[a] * (0.4 + t * 0.6) + ridge;
      pos.push(
        _sp.x + (Math.cos(ang) * _nrm.x + Math.sin(ang) * _bin.x) * rr,
        _sp.y + (Math.cos(ang) * _nrm.y + Math.sin(ang) * _bin.y) * rr,
        _sp.z + (Math.cos(ang) * _nrm.z + Math.sin(ang) * _bin.z) * rr,
      );
      nor.push(0, 0, 0);
      uv.push(a / STICK_RADIALS, t * 3.2);

      // Crevices go dark, high spots catch light, the head is battered pale.
      // `lump` runs 0.79..1.21, so shade spans the full 0..1 and the vertex
      // colour reaches BOTH ends of the palette — the previous 0.85 scale plus
      // a 0.18 random lift never let a crevice actually be dark, which is what
      // flattened the shaft into one solid brown.
      const shade = Math.min(1, Math.max(0, (lump - 0.86) * 2.9));
      c.copy(barkDark).lerp(barkLight, shade + rng.range(-0.06, 0.10));
      if (t > 0.86) c.lerp(wear, (t - 0.86) * 2.4);
      if (wrapU > 0) c.lerp(cord, wrapU * 0.92);
      col.push(c.r, c.g, c.b);
    }
  }

  for (let i = 0; i < STICK_RINGS; i++) {
    for (let a = 0; a < STICK_RADIALS; a++) {
      const a1 = (a + 1) % STICK_RADIALS;
      const r0 = i * STICK_RADIALS, r1 = (i + 1) * STICK_RADIALS;
      idx.push(r0 + a, r1 + a, r1 + a1, r0 + a, r1 + a1, r0 + a1);
    }
  }

  // caps — an open tube catches the light wrong at the cut ends
  for (const [t, dir] of [[0, -1], [1, 1]]) {
    stickSpineAt(t, _sp);
    const centre = pos.length / 3;
    pos.push(_sp.x, _sp.y + dir * 0.004, _sp.z);
    nor.push(0, 0, 0);
    uv.push(0.5, t);
    c.copy(barkDark).lerp(wear, t > 0.5 ? 0.55 : 0.3);
    col.push(c.r, c.g, c.b);
    const ring = t === 0 ? 0 : STICK_RINGS * STICK_RADIALS;
    for (let a = 0; a < STICK_RADIALS; a++) {
      const a1 = (a + 1) % STICK_RADIALS;
      if (dir < 0) idx.push(centre, ring + a1, ring + a);
      else idx.push(centre, ring + a, ring + a1);
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

function buildStick(ctx, bones, visual, disposables) {
  const stick = new THREE.Group();
  stick.name = 'Stick';

  // Vertex colours carry the bark, the wear and the cord wrap, so the whole
  // prop is one material and therefore one draw call.
  const wood = makeMaterial(ctx, {
    color: '#ffffff', vertexColors: true,
    roughness: 0.9, metalness: 0.0, name: 'stickWood',
    // A hard toon terminator, harder than anything else the player carries.
    // It is the second half of the separation story: whatever the club happens
    // to be in front of, it always has a lit side and a shadow side, and that
    // graphic break reads against flat dirt where a hue difference does not.
    band: 0.45, bandSteps: 3.0, bandSoft: 0.18,
    // A full-strength near-white rim is fine on a big silhouette and fatal on a
    // 4cm shaft: the Fresnel edge is most of the prop's screen area, so at
    // rim 1.0 the club was mostly rim, and the rim colour is what read as bone.
    // Pulled back and warmed, so the edge that survives is firelight on wood
    // rather than a chalk outline.
    rim: 0.8, rimPower: 3.2, rimWrap: 0.72, rimColor: '#ffd39a',
    // Push the chroma and the range the vertex colours are carrying; a
    // diffuse-only branch desaturates badly under the sky probe and the band.
    saturation: 1.3, contrast: 1.14, tint: '#ffeedd',
    envMapIntensity: 0.7,
  });
  const geo = buildStickGeometry(ctx.rng ?? { range: (a, b) => (a + b) * 0.5 });
  const mesh = new THREE.Mesh(geo, wood);
  mesh.name = 'stickShaft';
  mesh.castShadow = true;
  // A stick swung across the screen leaves its authored bounds every frame;
  // culling on them makes the weapon blink out at the edge of the view.
  mesh.frustumCulled = false;
  stick.add(mesh);
  disposables.push(wood, geo);

  // Marker transforms for anything that wants the blade in world space (vfx
  // trails, sparks) and for anim, which measures the shaft axis from them
  // rather than assuming the prop's proportions.
  const stickBase = new THREE.Object3D();
  stickBase.name = 'stickButt';
  stickSpineAt(0, stickBase.position);
  const stickTip = new THREE.Object3D();
  stickTip.name = 'stickTip';
  stickSpineAt(1, stickTip.position);
  stick.add(stickBase, stickTip);
  stick.userData.tip = stickTip;
  stick.userData.butt = stickBase;
  stick.userData.mesh = mesh;
  stick.userData.length = STICK_LEN;

  const hand = bones.RightHand;
  if (hand) {
    hand.updateWorldMatrix(true, false);
    // Bones inherit the rig's ~0.0092 import scale; without cancelling it a
    // metre-authored stick would arrive one centimetre long.
    hand.matrixWorld.decompose(_v, _q, _s);
    const inv = _s.x > 1e-6 ? 1 / _s.x : 1;
    stick.scale.setScalar(inv);
    _qInv.copy(_q).invert();

    // --- the grip, measured off the rig rather than eyeballed ---------------
    // A fist closes *around* a shaft, so the shaft is perpendicular to the
    // fingers, not parallel to them. Aligning it with the finger axis (which is
    // what this used to do) points the club straight out of the fingertips like
    // a wand and kills every swing arc before animation even gets to it.
    //
    // The three axes are read from the bind pose: fingers from the end-effector,
    // palm normal from character-down (a T-pose holds the palms down), shaft
    // from character-forward. Nothing here is a per-rig magic constant.
    const tipBone = bones.RightHand_end;
    if (tipBone && tipBone.position.lengthSq() > 1e-9) _fingers.copy(tipBone.position).normalize();
    else _fingers.set(-1, 0, 0).applyQuaternion(_qInv).normalize();
    _palm.set(0, -1, 0).applyQuaternion(_qInv).normalize();
    _shaft.set(0, 0, -1).applyQuaternion(_qInv);
    // orthogonalise against the fingers so an imperfect rig can't shear the grip
    _shaft.addScaledVector(_fingers, -_shaft.dot(_fingers)).normalize();
    _side.crossVectors(_fingers, _shaft).normalize();
    _zAxis.crossVectors(_side, _shaft).normalize();   // completes a right-handed basis

    _mBasis.makeBasis(_side, _shaft, _zAxis);         // the stick's +Y lands on the shaft
    _qGrip.setFromRotationMatrix(_mBasis);
    // A perfectly square grip looks machined; a small roll looks held.
    _qAdj.setFromAxisAngle(_shaft, 0.20);
    _qGrip.premultiply(_qAdj);
    // Tip the shaft toward the fingertips. A pure palm-perpendicular grip is
    // what a hammer does, and it makes every swing read as "resting a bat on my
    // shoulder"; ~50 degrees turns the club into an extension of the forearm,
    // which is what sells an arc.
    _qAdj.setFromAxisAngle(_side, -0.88);
    _qGrip.premultiply(_qAdj);
    stick.quaternion.copy(_qGrip);

    // Positions are in bone-local units, hence the inverse import scale: out
    // along the fingers to the middle of the fist, then down onto the palm so
    // the shaft rests against the hand instead of skewering it.
    stick.position.copy(_fingers).multiplyScalar(0.043 * inv)
      .addScaledVector(_palm, -0.026 * inv);

    hand.add(stick);
  } else {
    // No skeleton: hang it off the visual root at roughly hand height so the
    // silhouette still reads as "person holding a stick".
    stick.position.set(-0.42, 1.22, 0.1);
    stick.rotation.set(-0.5, 0, -0.35);
    visual.add(stick);
  }

  return { stick, stickTip, stickBase };
}

/**
 * Fallback body. Chunky, high-contrast, cartoon proportions — if this ever ships
 * to a player it should look like a deliberate style, not a missing asset.
 */
function buildProxyBody(ctx, visual, bones, disposables) {
  const skin = makeMaterial(ctx, { color: '#e8b48a', roughness: 0.62, metalness: 0.0, rim: 1.2, band: 0.3 });
  const cloth = makeMaterial(ctx, { color: '#2f6fb0', roughness: 0.8, metalness: 0.0, rim: 1.0, band: 0.35 });
  disposables.push(skin, cloth);

  const mk = (geo, mat, x, y, z, parent) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.castShadow = true;
    m.receiveShadow = true;
    (parent ?? visual).add(m);
    disposables.push(geo);
    return m;
  };

  const hips = new THREE.Object3D();
  hips.position.set(0, 0.92, 0);
  visual.add(hips);
  bones.Hips = hips;

  const torso = mk(new THREE.CapsuleGeometry(0.23, 0.42, 4, 12), cloth, 0, 0.24, 0, hips);
  bones.Spine2 = torso;
  const head = mk(new THREE.SphereGeometry(0.19, 16, 12), skin, 0, 0.72, 0.02, hips);
  bones.Head = head;
  mk(new THREE.CapsuleGeometry(0.09, 0.34, 4, 8), skin, 0.28, 0.3, 0, hips);
  const armR = mk(new THREE.CapsuleGeometry(0.09, 0.34, 4, 8), skin, -0.28, 0.3, 0, hips);
  bones.RightHand = armR;
  mk(new THREE.CapsuleGeometry(0.1, 0.4, 4, 8), cloth, 0.12, -0.42, 0, hips);
  mk(new THREE.CapsuleGeometry(0.1, 0.4, 4, 8), cloth, -0.12, -0.42, 0, hips);

  return torso;
}
