import * as THREE from 'three';
import { SpriteField } from './SpriteField.js';
import { VFX } from './vfxConfig.js';

const _col = new THREE.Color();

/**
 * Scuff marks left where blows land.
 *
 * Two anti-z-fighting measures, both needed: a per-slot vertical offset that
 * also staggers decals against each other, and polygon offset on the material
 * for grazing camera angles where a fixed epsilon isn't enough. depthWrite is
 * off so they never occlude the dust drifting over them.
 *
 * They also scale up over the first 120ms — a decal that appears at full size
 * pops, and §10 says nothing pops.
 */
export class Decals {
  constructor(scene, tex, capacity) {
    this.capacity = capacity;
    this.field = new SpriteField({
      capacity,
      map: tex,
      ground: true,
      additive: false,
      polygonOffset: true,
      renderOrder: 1,
      name: 'decals',
      extend: (s) => {
        s.base = 1;
        s.peak = 0.5;
      },
    });
    scene.add(this.field.mesh);
    this.baseColor = new THREE.Color(VFX.palette.decal);
  }

  get liveCount() { return this.field.liveCount; }

  /**
   * @param {number} strength 0..1 — how dark the mark starts
   * @param {string|null} tint sRGB hex; null uses the neutral scorch colour
   */
  spawn(rng, x, z, size, strength = 1, tint = null) {
    const s = this.field.acquire();

    s.x = x;
    // Stagger by pool index so two decals in the same footprint can't co-plane,
    // but keep the whole spread under a centimetre or they visibly float.
    s.y = 0.012 + (s.i % 8) * 0.0011;
    s.z = z;

    s.base = size * (0.85 + rng.next() * 0.4);
    s.sx = s.sy = s.base * 0.4;
    s.peak = s.base;
    s.rot = rng.next() * Math.PI * 2;

    if (tint) _col.set(tint); else _col.copy(this.baseColor);
    s.r = _col.r; s.g = _col.g; s.b = _col.b;

    s.k0 = Math.min(0.85, 0.34 + strength * 0.45);   // peak opacity
    s.a = 0;
    s.life = VFX.decalFade * (0.8 + rng.next() * 0.4);
    return s;
  }

  update(dt) {
    const live = this.field.live;

    for (let n = live.length - 1; n >= 0; n--) {
      const s = live[n];
      s.age += dt;
      if (s.age >= s.life) { this.field.release(s); continue; }

      // Grow-in over 120ms with a slight overshoot, then hold.
      const g = Math.min(1, s.age / 0.12);
      const grow = 1 - (1 - g) * (1 - g);
      s.sx = s.sy = s.peak * (0.42 + 0.58 * grow) * (1 + 0.06 * (1 - grow));

      const t = s.age / s.life;
      // Hold most of the life, then fade on a curve — a linear fade is visible
      // as a sliding brightness, this one just quietly stops being there.
      const hold = 0.45;
      const fade = t < hold ? 1 : Math.pow(1 - (t - hold) / (1 - hold), 1.6);
      s.a = s.k0 * fade * Math.min(1, s.age / 0.05);
    }
  }

  clear() { this.field.clear(); }
  sync() { this.field.sync(); }
  dispose() {
    this.field.mesh.parent?.remove(this.field.mesh);
    this.field.dispose();
  }
}
