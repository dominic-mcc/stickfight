import * as THREE from 'three';
import { SpriteField } from './SpriteField.js';
import { VFX } from './vfxConfig.js';

const _col = new THREE.Color();

/**
 * World-space "you got hit from over there" arcs.
 *
 * Deliberately not a HUD overlay: this is a third-person game, so the read is
 * better on the floor around the player where it shares space with the shadow
 * and the dodge dust. The arc is anchored to the player and re-reads its
 * position every frame, so it slides along while you scramble away.
 *
 * It sweeps outward and fades; two staggered copies per hit give it a pulse.
 */
export class DamageIndicators {
  constructor(scene, tex, capacity) {
    this.field = new SpriteField({
      capacity,
      map: tex,
      ground: true,
      additive: true,
      // 1.7 → 1.05. The arc texture's widest pass is 40% of the cell height, so
      // at the 2.3m radius this thing reaches it is drawing a band nearly a
      // metre thick — a four-metre red wedge lying across the lower quarter of
      // the frame. Captured during a real monster counter-attack it read as a
      // sheet of red plastic on the dirt, not as a direction cue. This is a
      // *hint*; it has to be readable at a glance and invisible the moment you
      // stop looking for it.
      intensity: 1.05,
      renderOrder: 2,
      name: 'damageArc',
      extend: (s) => {
        s.yaw = 0;
        s.delay = 0;
        s.r0 = 1.2;
        s.r1 = 2.1;
      },
    });
    scene.add(this.field.mesh);
    this.color = new THREE.Color(VFX.palette.damage);
    this.anchor = null;    // { x, z } re-read each frame, usually the player pos
  }

  get liveCount() { return this.field.liveCount; }

  /**
   * @param {number} dx,dz direction from the player toward the damage source
   */
  spawn(dx, dz, strength = 1) {
    const len = Math.hypot(dx, dz) || 1;
    // Local +Y maps to world +Z in the ground shader, so this yaw aims the arc.
    const yaw = Math.atan2(-dx / len, dz / len);

    for (let k = 0; k < 2; k++) {
      const s = this.field.acquire();
      s.yaw = yaw;
      s.rot = yaw;
      s.delay = k * 0.075;
      s.r0 = 1.15 + k * 0.18;
      s.r1 = s.r0 + 0.85 + strength * 0.35;
      s.life = 0.78 + k * 0.06;
      s.age = 0;
      s.sx = s.sy = 0;
      _col.copy(this.color);
      s.r = _col.r; s.g = _col.g; s.b = _col.b;
      s.k0 = (k === 0 ? 0.78 : 0.42) * (0.65 + strength * 0.35);
      s.a = 0;
      s.y = 0.05 + k * 0.004;
    }
  }

  update(dt) {
    const live = this.field.live;
    const ax = this.anchor ? this.anchor.x : 0;
    const az = this.anchor ? this.anchor.z : 0;

    for (let n = live.length - 1; n >= 0; n--) {
      const s = live[n];
      s.age += dt;
      if (s.age >= s.life + s.delay) { this.field.release(s); continue; }

      const t = (s.age - s.delay) / s.life;
      if (t < 0) { s.a = 0; continue; }

      const eased = 1 - Math.pow(1 - t, 2.6);
      const radius = s.r0 + (s.r1 - s.r0) * eased;

      // The arc bows upward from below the bottom of its texture cell: its apex
      // sits at local +0.24 of the quad height. Offsetting the quad forward by
      // (radius - 0.24 * height) is what puts that apex exactly on `radius`.
      //
      // Height squashed to 0.58 of the radius. The cell's radial content is a
      // stack of three strokes up to 40% of the cell tall, so a full-height
      // quad at this radius paints a metre-thick band; compressing it keeps the
      // arc's *length* (which is what carries the direction) and takes the
      // thickness back down to something that reads as a stroke.
      const hgt = radius * 0.58;
      s.sy = hgt;
      s.sx = radius * 2;
      const fwd = radius - 0.24 * hgt;
      s.x = ax - Math.sin(s.yaw) * fwd;
      s.z = az + Math.cos(s.yaw) * fwd;

      s.a = s.k0 * Math.min(1, t / 0.12) * Math.pow(1 - t, 1.5);
    }
  }

  clear() { this.field.clear(); }
  sync() { this.field.sync(); }
  dispose() {
    this.field.mesh.parent?.remove(this.field.mesh);
    this.field.dispose();
  }
}
