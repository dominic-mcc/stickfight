import * as THREE from 'three';
import { LIGHTS, SHADOW, SUN_DIR } from './look.js';

/**
 * Three-point lighting, game-style.
 *
 *   KEY   warm, high, casts the only shadow. Aligned to the sky's sun so the
 *         disc you can see is the thing throwing the shadows.
 *   FILL  cool, low, opposite side. Keeps shadow interiors readable without
 *         flattening the form — no shadow map, it would only cost fill rate.
 *   RIM   cool back light. This is what separates a dark monster from a dark
 *         background, and it is the same direction the shader's Fresnel rim is
 *         gated by, so lit rim and shader rim agree.
 *   HEMI  sky/ground bounce on top of the PMREM environment, mostly to lift the
 *         undersides that a single sky probe leaves muddy.
 *
 * THE RATIO IS THE POINT. key is ~5.8 against fill 0.34 + rim 1.15 + hemi 0.40.
 * The previous rig ran key 3.9 against fill 0.7 + rim 2.1 (blue) + hemi 0.30
 * (blue) + a 0.8 blue sky probe — the cool sources out-lit the warm one, the
 * ground plane collected 2.1-intensity cyan through its up-facing normal, and
 * the whole arena went to dusk. Cool light shapes shadows here; it does not
 * light the scene.
 *
 * The rim is also deliberately LOW to the horizon (y = 0.20). A back light up
 * at y = 0.34 lands most of its energy on the floor, which is a very expensive
 * way to re-blue the exact surface we want warm.
 */

// Hoisted scratch — update() runs every frame and must not allocate.
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _center = new THREE.Vector3();
const _snapped = new THREE.Vector3();
const _worldUp = new THREE.Vector3(0, 1, 0);

export class LightRig {
  /** Direction *towards* the rim light, in world space. Shared with the shader. */
  rimDir = new THREE.Vector3(...LIGHTS.rim.dir).normalize();

  #shadowDistance = SHADOW.distance;
  #half = SHADOW.maxHalfExtent;
  #texel = 0;

  constructor(scene, config) {
    this.scene = scene;
    this.config = config;

    this.key = new THREE.DirectionalLight(new THREE.Color(LIGHTS.key.color), LIGHTS.key.intensity);
    this.key.name = 'keyLight';
    this.key.castShadow = true;
    this.key.target.position.set(0, 0, 0);
    scene.add(this.key, this.key.target);

    this.fill = new THREE.DirectionalLight(new THREE.Color(LIGHTS.fill.color), LIGHTS.fill.intensity);
    this.fill.name = 'fillLight';
    this.fill.position.set(...LIGHTS.fill.position);
    scene.add(this.fill);

    this.rim = new THREE.DirectionalLight(new THREE.Color(LIGHTS.rim.color), LIGHTS.rim.intensity);
    this.rim.name = 'rimLight';
    scene.add(this.rim);

    this.hemi = new THREE.HemisphereLight(
      new THREE.Color(LIGHTS.hemi.sky),
      // Warm ground bounce. Undersides of props and the player's jacket read as
      // "sitting on warm dirt" instead of floating in a blue box.
      new THREE.Color(LIGHTS.hemi.ground),
      // Low on purpose: the PMREM sky already supplies most of the ambient, and
      // stacking a strong hemisphere on top flattens every shadow to grey.
      LIGHTS.hemi.intensity
    );
    this.hemi.name = 'bounceLight';
    scene.add(this.hemi);

    this.#configureShadow(config.render.shadowMapSize);
    this.setSunDirection(new THREE.Vector3(SUN_DIR.x, SUN_DIR.y, SUN_DIR.z).normalize());
    this.update(_center.set(0, 0, 0));
  }

  /** Point the key light along the sky's sun vector. */
  setSunDirection(dir) {
    this.sunDir = this.sunDir || new THREE.Vector3();
    this.sunDir.copy(dir).normalize();
  }

  #configureShadow(mapSize) {
    const s = this.key.shadow;
    // Fit the ortho box to the arena, capped so texel density stays high. The
    // box then follows the action; a frustum sized to the whole 42m arena at
    // 2048 would be 2cm/texel and every contact shadow would be mush.
    this.#half = Math.min(this.config.arena.radius, SHADOW.maxHalfExtent);

    s.mapSize.set(mapSize, mapSize);
    s.camera.left = -this.#half;
    s.camera.right = this.#half;
    s.camera.top = this.#half;
    s.camera.bottom = -this.#half;
    s.camera.near = 1.0;
    s.camera.far = this.#shadowDistance + this.#half * 2.2;
    s.camera.updateProjectionMatrix();

    // normalBias offsets along the surface normal in world units, which kills
    // acne on curved surfaces without the peter-panning a depth bias causes.
    // 0.022 is tuned to the 1.8m rig: big enough for the torso, small enough
    // that the stick still touches its own shadow.
    s.bias = SHADOW.bias;
    s.normalBias = SHADOW.normalBias;
    // Penumbra width in shadow texels. The 5-tap Vogel disk gets grainy past
    // ~3; 2.6 is the widest that still resolves the stick's shadow cleanly.
    s.radius = SHADOW.radius;
    // A hair of light in the darkest shadow keeps form readable. Ambient is
    // much lower than it used to be, so this now has real work to do — at 1.0
    // the shadow under the player becomes a solid black hole.
    s.intensity = SHADOW.intensity;

    this.#texel = (this.#half * 2) / mapSize;
  }

  /** Rebuild the shadow map at a new resolution (quality tier changes). */
  setShadowMapSize(mapSize) {
    if (this.key.shadow.mapSize.x === mapSize) return;
    this.key.shadow.map?.dispose();
    this.key.shadow.map = null;
    this.#configureShadow(mapSize);
  }

  setShadowsEnabled(on) {
    this.key.castShadow = on;
  }

  /**
   * Keep the shadow box centred on the action.
   *
   * The centre is snapped to shadow-map texels *in light space*. This looks
   * like pointless maths and is the single most important line here: without
   * it, sub-texel movement of the frustum makes every shadow edge crawl and
   * shimmer as the player walks, and no amount of bias tuning hides it.
   */
  update(focus) {
    const r = this.config.arena.radius;
    _center.copy(focus);
    _center.y = 0;
    if (_center.lengthSq() > r * r) _center.setLength(r);

    // Light-space basis. The sun is never near-vertical in this scene, so world
    // up is always a safe reference vector.
    _right.crossVectors(this.sunDir, _worldUp).normalize();
    _up.crossVectors(_right, this.sunDir).normalize();

    const px = Math.round(_center.dot(_right) / this.#texel) * this.#texel;
    const py = Math.round(_center.dot(_up) / this.#texel) * this.#texel;
    const pz = _center.dot(this.sunDir);

    _snapped.set(0, 0, 0)
      .addScaledVector(_right, px)
      .addScaledVector(_up, py)
      .addScaledVector(this.sunDir, pz);

    this.key.target.position.copy(_snapped);
    this.key.target.updateMatrixWorld();
    this.key.position.copy(_snapped).addScaledVector(this.sunDir, this.#shadowDistance);

    this.rim.target.position.copy(_snapped);
    this.rim.target.updateMatrixWorld();
    this.rim.position.copy(_snapped).addScaledVector(this.rimDir, 30);
  }

  dispose() {
    this.key.shadow.map?.dispose();
    this.scene.remove(this.key, this.key.target, this.fill, this.rim, this.hemi);
    this.key.dispose();
    this.fill.dispose();
    this.rim.dispose();
    this.hemi.dispose();
  }
}
