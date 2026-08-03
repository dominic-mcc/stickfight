import * as THREE from 'three';
import { Pool } from '../core/Pool.js';
import { SPRITE_VERT, PARTICLE_FRAG } from './shaders.js';

const UNIT_QUAD = new Float32Array([
  -0.5, -0.5, 0,
  0.5, -0.5, 0,
  0.5, 0.5, 0,
  -0.5, 0.5, 0,
]);
const QUAD_INDEX = [0, 1, 2, 0, 2, 3];

/**
 * One draw call for a category of CPU-simulated sprites.
 *
 * ParticleField covers anything whose whole life is a closed-form curve. This
 * covers the rest: gibs that bounce off the floor, words with a scale-overshoot
 * curve, decals that must fade on a schedule, damage arcs that track the player.
 * Those need per-frame state, so each slot is a plain object with a fixed shape
 * (monomorphic — the shape is fixed at pool construction and never extended) and
 * `sync()` blits the live ones into the instance buffers.
 *
 * Slots are handed out by core/Pool, so overflow recycles the oldest sprite.
 */
export class SpriteField {
  /**
   * @param {object} o
   * @param {number} o.capacity
   * @param {THREE.Texture} o.map
   * @param {boolean} [o.ground] lie in the XZ plane instead of facing the camera
   * @param {(slot:object)=>void} [o.extend] add owner-specific fields at build time
   */
  constructor({
    capacity,
    map,
    ground = false,
    additive = true,
    depthTest = true,
    polygonOffset = false,
    intensity = 1,
    renderOrder = 0,
    extend = null,
    name = 'sprites',
  }) {
    this.capacity = capacity;

    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(UNIT_QUAD, 3));
    geo.setIndex(QUAD_INDEX);
    geo.instanceCount = capacity;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e4);

    const mk = (items) => {
      const a = new THREE.InstancedBufferAttribute(new Float32Array(capacity * items), items);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };

    this.aOffset = mk(3);
    this.aSizeRot = mk(4);
    this.aUvRect = mk(4);
    this.aColorAlpha = mk(4);

    geo.setAttribute('aOffset', this.aOffset);
    geo.setAttribute('aSizeRot', this.aSizeRot);
    geo.setAttribute('aUvRect', this.aUvRect);
    geo.setAttribute('aColorAlpha', this.aColorAlpha);
    this.attrs = [this.aOffset, this.aSizeRot, this.aUvRect, this.aColorAlpha];

    const defines = {};
    if (ground) defines.GROUND_PLANE = '';

    this.material = new THREE.ShaderMaterial({
      defines,
      uniforms: {
        uMap: { value: map },
        uIntensity: { value: intensity },
      },
      vertexShader: SPRITE_VERT,
      fragmentShader: PARTICLE_FRAG,
      transparent: true,
      depthTest,
      depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
      side: THREE.DoubleSide,
      toneMapped: false,
      // Decals sit millimetres above the arena floor; the offset is what keeps
      // them from z-fighting with it at grazing camera angles.
      polygonOffset,
      polygonOffsetFactor: polygonOffset ? -4 : 0,
      polygonOffsetUnits: polygonOffset ? -8 : 0,
    });

    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = `vfx:${name}`;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = renderOrder;
    this.mesh.matrixAutoUpdate = false;

    this.pool = new Pool(
      (i) => {
        const s = {
          i,
          x: 0, y: 0, z: 0,
          vx: 0, vy: 0, vz: 0,
          rot: 0, rotV: 0,
          sx: 1, sy: 1,
          r: 1, g: 1, b: 1, a: 0,
          u0: 0, v0: 0, du: 1, dv: 1,
          age: 0, life: 1,
          // generic scratch used differently per owner (bounce count, squash…)
          k0: 0, k1: 0, k2: 0,
        };
        extend?.(s);
        return s;
      },
      capacity,
      { onRecycle: (s) => this.#hide(s) }
    );

    this.live = this.pool.active;
    this.needsFlush = false;
  }

  get liveCount() { return this.pool.liveCount; }

  acquire() {
    const s = this.pool.acquire();
    s.age = 0;
    s.a = 1;
    return s;
  }

  release(s) {
    this.#hide(s);
    this.pool.release(s);
  }

  #hide(s) {
    // Zero alpha is the shader's discard signal, so a released slot stops
    // drawing even before the next sync().
    this.aColorAlpha.array[s.i * 4 + 3] = 0;
    this.needsFlush = true;
  }

  /** Blit live slot state into the instance buffers. Call once per frame. */
  sync() {
    // Same reasoning as ParticleField: instanceCount is fixed at capacity and
    // culling is off, so an empty field is a free draw call spent on nothing.
    this.mesh.visible = this.live.length > 0;

    // An idle field must not re-upload four buffers every frame just to say
    // "still nothing here".
    if (this.live.length === 0 && !this.needsFlush) return;

    const off = this.aOffset.array;
    const sr = this.aSizeRot.array;
    const uv = this.aUvRect.array;
    const ca = this.aColorAlpha.array;
    const live = this.live;

    for (let n = 0; n < live.length; n++) {
      const s = live[n];
      const o3 = s.i * 3;
      const o4 = s.i * 4;
      off[o3] = s.x; off[o3 + 1] = s.y; off[o3 + 2] = s.z;
      sr[o4] = s.sx; sr[o4 + 1] = s.sy; sr[o4 + 2] = s.rot; sr[o4 + 3] = 0;
      uv[o4] = s.u0; uv[o4 + 1] = s.v0; uv[o4 + 2] = s.du; uv[o4 + 3] = s.dv;
      ca[o4] = s.r; ca[o4 + 1] = s.g; ca[o4 + 2] = s.b; ca[o4 + 3] = s.a;
    }

    for (let k = 0; k < this.attrs.length; k++) this.attrs[k].needsUpdate = true;
    this.needsFlush = false;
  }

  clear() {
    for (let n = this.live.length - 1; n >= 0; n--) this.#hide(this.live[n]);
    this.pool.releaseAll();
    this.sync();
  }

  dispose() {
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
