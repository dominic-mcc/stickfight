import * as THREE from 'three';
import { PERF } from './perfConfig.js';

// Hoisted scratch. Everything below runs 60×/second over every monster in the
// arena; a single `new Vector3()` in here is thousands of objects a minute.
const _proj = new THREE.Matrix4();
const _view = new THREE.Matrix4();
const _sphere = new THREE.Sphere();
const _camPos = new THREE.Vector3();

/**
 * Rebuild `frustum` from the camera, then push every plane outwards by
 * `margin` metres.
 *
 * The margin is not paranoia. `perf` updates before the camera's lateUpdate,
 * so the matrices here describe last frame's camera — during a fast whip the
 * true frustum has already moved several metres. And a creature we hide stops
 * casting the shadow it was throwing into frame, so the slack also has to
 * cover the length of that shadow.
 */
export function updateFrustum(frustum, camera, margin = 0) {
  camera.updateMatrixWorld();
  // Derive the view matrix here rather than trusting `camera.matrixWorldInverse`:
  // that one is only filled in by the renderer, so on the first frames it is
  // still identity and every cull decision would be made against a frustum
  // sitting at the origin.
  _view.copy(camera.matrixWorld).invert();
  _proj.multiplyMatrices(camera.projectionMatrix, _view);
  frustum.setFromProjectionMatrix(_proj);
  if (margin > 0) {
    // Frustum plane normals point inward, so raising the constant moves the
    // plane away from the centre — i.e. grows the volume.
    const p = frustum.planes;
    for (let i = 0; i < 6; i++) p[i].constant += margin;
  }
  return frustum;
}

/** Sphere test with no allocation. Public: `ctx.get('perf').isSphereVisible(...)`. */
export function sphereVisible(frustum, x, y, z, r) {
  _sphere.center.set(x, y, z);
  _sphere.radius = r;
  return frustum.intersectsSphere(_sphere);
}

/**
 * Distance-based level of detail and update-rate throttling for monsters.
 *
 * Two things happen here, and they are different in kind:
 *
 *  1. **Applied directly** — things `perf` owns outright. Creatures that have
 *     been outside the (generously padded) frustum for a few frames get their
 *     subtree switched off, which removes them from the render traversal, the
 *     shadow pass and the skinning cost in one go. Creatures further from the
 *     player than the shadow box's own half-extent stop being shadow casters,
 *     because their shadow provably cannot land anywhere the camera can see.
 *
 *  2. **Published** — a per-monster tick budget stamped onto the entity, for
 *     `ai` and `anim` to honour. The cadence is *staggered by entity*, not
 *     shared: if every distant monster skipped the same frames, the saving
 *     would just become a spike every second frame, which is worse than not
 *     throttling at all. Each creature gets a fixed phase offset at first
 *     sight, so the load spreads evenly across frames.
 *
 * Fields written on each monster:
 *   `lod`          0 near / 1 mid / 2 far / 3 culled
 *   `lodDist`      metres to the camera
 *   `onScreen`     inside the padded frustum this frame
 *   `tickThisFrame` honour this in ai/anim: skip the expensive path when false
 *   `tickInterval` how many frames one tick covers — scale your dt by this
 */
export class MonsterLOD {
  frustum = new THREE.Frustum();

  near = 0;
  mid = 0;
  far = 0;
  culled = 0;
  shadowless = 0;

  #phase = 0;
  #enabled = true;

  setEnabled(on) { this.#enabled = on; }

  /**
   * @param {Array} monsters ai.monsters — may be undefined on early frames
   * @param {THREE.Camera} camera
   * @param {THREE.Vector3|null} playerPos used for the shadow-box test
   * @param {number} frame ctx.clock.frame
   */
  update(monsters, camera, playerPos, frame) {
    this.near = this.mid = this.far = this.culled = this.shadowless = 0;
    if (!monsters || monsters.length === 0) return;

    const L = PERF.lod;
    updateFrustum(this.frustum, camera, L.cullMargin);
    camera.getWorldPosition(_camPos);

    const nearSq = L.nearDist * L.nearDist;
    const midSq = L.midDist * L.midDist;
    const shadowSq = L.shadowDist * L.shadowDist;

    for (let i = 0; i < monsters.length; i++) {
      const m = monsters[i];
      const root = m?.root;
      if (!root || !m.pos) continue;

      if (m.__perfPhase === undefined) {
        // Sequential phases (not random) guarantee an even spread across the
        // interval; random offsets clump and reintroduce the spike.
        m.__perfPhase = this.#phase++;
        m.__perfOff = 0;
        m.__perfShadow = true;
      }

      // `height` is authored per kind and scaled per spawn, but every other read
      // of it here is guarded — and one unguarded read is all it takes: an
      // undefined height makes `distSq` NaN, every distance comparison false,
      // and the creature is silently classified `far` and ticked at a third
      // rate, standing right in front of the camera. Guard it once, up front.
      const height = m.height > 0 ? m.height : 1.6;
      const dx = m.pos.x - _camPos.x;
      const dy = (m.pos.y + height * 0.5) - _camPos.y;
      const dz = m.pos.z - _camPos.z;
      const distSq = dx * dx + dy * dy + dz * dz;
      m.lodDist = Math.sqrt(distSq);

      // A creature's bounding sphere: centred at half its height, sized to its
      // widest sweep (arms and hats stick out past `radius`).
      const r = Math.max(m.radius > 0 ? m.radius : 0.5, height * 0.6) * 1.15;
      const cy = m.pos.y + height * 0.5;
      const onScreen = this.#enabled
        ? sphereVisible(this.frustum, m.pos.x, cy, m.pos.z, r)
        : true;
      m.onScreen = onScreen;

      // Hysteresis: hiding needs sustained agreement, showing is instant. A
      // creature that pops back in at the screen edge for one frame must not
      // flicker, and one that walks into view must never appear late.
      if (onScreen) m.__perfOff = 0;
      else if (m.__perfOff < 1000) m.__perfOff++;

      const hidden = this.#enabled && m.__perfOff >= L.cullFrames;
      if (root.visible === hidden) root.visible = !hidden;

      let lod;
      if (hidden) lod = 3;
      else if (distSq < nearSq) lod = 0;
      else if (distSq < midSq) lod = 1;
      else lod = 2;
      m.lod = lod;

      const interval = lod === 0 ? 1
        : lod === 1 ? L.midInterval
          : lod === 2 ? L.farInterval
            : L.culledInterval;
      m.tickInterval = interval;
      m.tickThisFrame = interval === 1 || ((frame + m.__perfPhase) % interval) === 0;

      // Shadow casting: LightRig fits its ortho box to an 18m half-extent that
      // follows the player, so a caster further away than that contributes
      // nothing at all — dropping it is free and invisible by construction.
      if (playerPos) {
        const px = m.pos.x - playerPos.x;
        const pz = m.pos.z - playerPos.z;
        const wantShadow = (px * px + pz * pz) < shadowSq;
        if (wantShadow !== m.__perfShadow) {
          m.__perfShadow = wantShadow;
          setCastShadow(root, wantShadow);
        }
        if (!wantShadow) this.shadowless++;
      }

      if (lod === 0) this.near++;
      else if (lod === 1) this.mid++;
      else if (lod === 2) this.far++;
      else this.culled++;
    }
  }

  /** Undo everything we stamped — used on dispose so nothing stays hidden. */
  restore(monsters) {
    if (!monsters) return;
    for (let i = 0; i < monsters.length; i++) {
      const m = monsters[i];
      if (!m?.root) continue;
      m.root.visible = true;
      if (m.__perfShadow === false) setCastShadow(m.root, true);
      m.__perfShadow = true;
      m.__perfOff = 0;
      m.tickThisFrame = true;
      m.tickInterval = 1;
      m.lod = 0;
    }
  }
}

/**
 * Toggle shadow casting across a subtree. Traversal is only ever done on a
 * state change (a monster crossing the shadow-box boundary), never per frame.
 *
 * `__perfCast` remembers whether a mesh was a caster to begin with: small
 * debris is deliberately not a caster per the rendering contract, and turning
 * it into one on the way back would quietly break that.
 */
let _castOn = true;
// Hoisted rather than written inline: a closure literal inside the function
// would allocate one function object per boundary crossing, and with a dozen
// creatures walking in and out of the shadow box that is real garbage.
const _applyCast = (o) => {
  if (!o.isMesh) return;
  if (o.__perfCast === undefined) o.__perfCast = o.castShadow;
  o.castShadow = _castOn ? o.__perfCast : false;
};

export function setCastShadow(root, on) {
  _castOn = on;
  root.traverse(_applyCast);
}
