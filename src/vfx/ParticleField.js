import * as THREE from 'three';
import { Pool } from '../core/Pool.js';
import { PARTICLE_VERT, PARTICLE_FRAG } from './shaders.js';

const UNIT_QUAD = new Float32Array([
  -0.5, -0.5, 0,
  0.5, -0.5, 0,
  0.5, 0.5, 0,
  -0.5, 0.5, 0,
]);
const QUAD_INDEX = [0, 1, 2, 0, 2, 3];

const MODE_DEFINE = {
  billboard: 'MODE_BILLBOARD',
  stretch: 'MODE_STRETCH',
  axis: 'MODE_AXIS',
  plane: 'MODE_PLANE',
};

const CURVE_DEFINE = {
  linear: null,
  easeOut: 'SIZE_EASE_OUT',
  pop: 'SIZE_POP',
  swell: 'SIZE_SWELL',
};

/**
 * One draw call per VFX category.
 *
 * A field owns a single InstancedBufferGeometry of `capacity` quads. Spawning
 * writes 5–7 vec4s into typed arrays and nothing else ever touches them: the
 * vertex shader derives position, size, spin and fade from `uTime`. The CPU cost
 * of a live field is therefore one uniform assignment plus a pool sweep,
 * regardless of how many particles are on screen.
 *
 * Slot ownership goes through core/Pool so an over-subscribed burst recycles the
 * oldest particle instead of dropping the request or growing the buffer.
 */
export class ParticleField {
  /**
   * @param {object} o
   * @param {number} o.capacity
   * @param {THREE.Texture} o.map
   * @param {'billboard'|'stretch'|'axis'|'plane'} [o.mode]
   * @param {'linear'|'easeOut'|'pop'|'swell'} [o.sizeCurve]
   * @param {boolean} [o.additive]  additive blending (default) vs. alpha
   * @param {boolean} [o.atlas]     enable per-instance uv rects
   */
  constructor({
    capacity,
    map,
    mode = 'billboard',
    sizeCurve = 'linear',
    additive = true,
    atlas = false,
    fadeIn = 0.06,
    fadeOut = 0.55,
    intensity = 1,
    stretch = 0.05,
    stretchMax = 0.5,     // metres, hard cap on half-streak length
    tail = null,          // THREE.Color the particle's colour decays *towards*
    tailPow = 1.4,
    renderOrder = 0,
    name = 'particles',
  }) {
    this.capacity = capacity;
    this.mode = mode;
    this.useAtlas = atlas;
    this.useOrient = mode === 'axis' || mode === 'plane';

    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(UNIT_QUAD, 3));
    geo.setIndex(QUAD_INDEX);
    geo.instanceCount = capacity;
    // Every particle lives in world space with an identity model matrix, so the
    // real bounds are the arena, not this geometry. Culling is off instead of
    // recomputing a bounding sphere every frame.
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);

    const mk = (items) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(capacity * items), items);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };

    this.aP0Birth = mk(4);
    this.aV0Life = mk(4);
    this.aAccDrag = mk(4);
    this.aColorAlpha = mk(4);
    this.aSizeRot = mk(4);

    geo.setAttribute('aP0Birth', this.aP0Birth);
    geo.setAttribute('aV0Life', this.aV0Life);
    geo.setAttribute('aAccDrag', this.aAccDrag);
    geo.setAttribute('aColorAlpha', this.aColorAlpha);
    geo.setAttribute('aSizeRot', this.aSizeRot);

    this.attrs = [this.aP0Birth, this.aV0Life, this.aAccDrag, this.aColorAlpha, this.aSizeRot];

    if (atlas) {
      this.aUvRect = mk(4);
      geo.setAttribute('aUvRect', this.aUvRect);
      this.attrs.push(this.aUvRect);
    }
    if (this.useOrient) {
      this.aOrient = mk(4);
      geo.setAttribute('aOrient', this.aOrient);
      this.attrs.push(this.aOrient);
    }

    // Lifetime of 0 on a fresh buffer would divide by zero in the shader before
    // anything is ever spawned; seed every slot as long-dead instead.
    const life = this.aV0Life.array;
    const birth = this.aP0Birth.array;
    for (let i = 0; i < capacity; i++) {
      life[i * 4 + 3] = 1;
      birth[i * 4 + 3] = -1e6;
    }

    const defines = { [MODE_DEFINE[mode]]: '' };
    const curve = CURVE_DEFINE[sizeCurve];
    if (curve) defines[curve] = '';
    if (atlas) defines.USE_ATLAS = '';
    if (tail) defines.COLOR_TAIL = '';

    const uniforms = {
      uTime: { value: 0 },
      uMap: { value: map },
      uFadeIn: { value: fadeIn },
      uFadeOut: { value: fadeOut },
      uStretch: { value: stretch },
      uStretchMax: { value: stretchMax },
      uIntensity: { value: intensity },
    };
    if (tail) {
      uniforms.uTail = { value: tail };
      uniforms.uTailPow = { value: tailPow };
    }

    this.material = new THREE.ShaderMaterial({
      defines,
      uniforms,
      vertexShader: PARTICLE_VERT,
      fragmentShader: PARTICLE_FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,          // §5: emissive VFX must never write depth
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      side: THREE.DoubleSide,     // plane-mode rings are viewed from both faces
      toneMapped: false,          // §5: keep it out of the tonemapper so bloom reads
    });

    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = `vfx:${name}`;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = renderOrder;
    this.mesh.matrixAutoUpdate = false;

    this.pool = new Pool((i) => ({ i, die: -1 }), capacity);
    this.dirty = false;
    this.now = 0;
  }

  get liveCount() { return this.pool.liveCount; }

  /**
   * Claim a slot and stamp its birth/lifetime. Returns the instance index; all
   * the `set*` helpers below take that index. Defaults are written here so a
   * caller only has to override what it cares about.
   *
   * `delay` postpones the birth stamp. The shader already hides any instance
   * whose `age` is negative, so a delayed particle costs exactly the same as an
   * immediate one — no timer, no CPU touch, no allocation — and that is what
   * lets an impact be authored as a *sequence of beats* rather than one
   * simultaneous dump of every layer. A hit where the contact core, the burst
   * star, the cross-cut and the aftershock all arrive on the same frame is one
   * white lump; staggered by 20–60ms it reads as something happening.
   */
  spawn(life, delay = 0) {
    const slot = this.pool.acquire();
    const i = slot.i;
    slot.die = this.now + delay + life;

    const o = i * 4;
    const p = this.aP0Birth.array;
    p[o] = 0; p[o + 1] = 0; p[o + 2] = 0; p[o + 3] = this.now + delay;

    const v = this.aV0Life.array;
    v[o] = 0; v[o + 1] = 0; v[o + 2] = 0; v[o + 3] = life;

    const a = this.aAccDrag.array;
    a[o] = 0; a[o + 1] = 0; a[o + 2] = 0; a[o + 3] = 0;

    const c = this.aColorAlpha.array;
    c[o] = 1; c[o + 1] = 1; c[o + 2] = 1; c[o + 3] = 1;

    const s = this.aSizeRot.array;
    s[o] = 0.25; s[o + 1] = 0.25; s[o + 2] = 0; s[o + 3] = 0;

    if (this.aUvRect) {
      const u = this.aUvRect.array;
      u[o] = 0; u[o + 1] = 0; u[o + 2] = 1; u[o + 3] = 1;
    }
    if (this.aOrient) {
      const n = this.aOrient.array;
      n[o] = 0; n[o + 1] = 1; n[o + 2] = 0; n[o + 3] = 1;
    }

    this.dirty = true;
    return i;
  }

  setPos(i, x, y, z) {
    const a = this.aP0Birth.array, o = i * 4;
    a[o] = x; a[o + 1] = y; a[o + 2] = z;
  }

  setVel(i, x, y, z) {
    const a = this.aV0Life.array, o = i * 4;
    a[o] = x; a[o + 1] = y; a[o + 2] = z;
  }

  setAcc(i, x, y, z, drag) {
    const a = this.aAccDrag.array, o = i * 4;
    a[o] = x; a[o + 1] = y; a[o + 2] = z; a[o + 3] = drag;
  }

  setColor(i, r, g, b, alpha) {
    const a = this.aColorAlpha.array, o = i * 4;
    a[o] = r; a[o + 1] = g; a[o + 2] = b; a[o + 3] = alpha;
  }

  setSize(i, s0, s1, rot, rotVel) {
    const a = this.aSizeRot.array, o = i * 4;
    a[o] = s0; a[o + 1] = s1; a[o + 2] = rot; a[o + 3] = rotVel;
  }

  setUv(i, u0, v0, du, dv) {
    if (!this.aUvRect) return;
    const a = this.aUvRect.array, o = i * 4;
    a[o] = u0; a[o + 1] = v0; a[o + 2] = du; a[o + 3] = dv;
  }

  setOrient(i, x, y, z, aspect) {
    if (!this.aOrient) return;
    const a = this.aOrient.array, o = i * 4;
    a[o] = x; a[o + 1] = y; a[o + 2] = z; a[o + 3] = aspect;
  }

  /** `now` must be the same scaled clock the shader sees, or hitstop desyncs. */
  update(now) {
    this.now = now;
    this.material.uniforms.uTime.value = now;

    if (this.pool.liveCount > 0) {
      this.pool.sweep(this.#alive);
    }

    // An empty field still costs a full draw call, because instanceCount is
    // fixed at capacity and frustum culling is off. Out of combat that was five
    // draw calls rendering nothing but discarded fragments — real money against
    // a 150-call budget.
    this.mesh.visible = this.pool.liveCount > 0;

    if (this.dirty) {
      // Full re-upload rather than tracked ranges: addUpdateRange() allocates a
      // descriptor object per call, and the per-frame allocation budget is zero.
      // Even the largest field here is ~170 KB, which is noise on the bus.
      for (let k = 0; k < this.attrs.length; k++) this.attrs[k].needsUpdate = true;
      this.dirty = false;
    }
  }

  #alive = (slot) => slot.die > this.now;

  clear() {
    this.pool.releaseAll();
    const birth = this.aP0Birth.array;
    for (let i = 0; i < this.capacity; i++) birth[i * 4 + 3] = -1e6;
    this.dirty = true;
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
