import * as THREE from 'three';
import { SpriteField } from './SpriteField.js';
import { atlasRect } from './textures.js';
import { VFX } from './vfxConfig.js';

const _rect = new Float32Array(4);
const _col = new THREE.Color();

const GRAVITY = -26;          // matches Config.player.gravity: one world, one feel
const AIR_DRAG = 2.0;         // per-second exponential damping on horizontal speed
const RESTITUTION = 0.44;
const FLOOR_FRICTION = 0.62;

/**
 * Comedy debris: stars, googly eyes, splats, teeth, swirls. Launched on a kill,
 * tumbling under gravity, bouncing off the arena floor and settling.
 *
 * They are camera-facing sprites rather than little meshes on purpose — a flat
 * outlined shape reads as *drawn* from any angle, which is the joke. The bounce
 * squash is a two-parameter spring rather than a scale keyframe so a gib that
 * lands hard deforms more than one that trickles down.
 */
export class Gibs {
  constructor(scene, tex, grid, capacity) {
    this.grid = grid;
    this.field = new SpriteField({
      capacity,
      map: tex,
      additive: false,
      intensity: 1,
      renderOrder: 4,
      name: 'gibs',
      extend: (s) => {
        s.bounces = 0;
        s.squash = 0;       // signed: >0 = flattened, <0 = stretched
        s.squashV = 0;
        s.base = 0.2;
        s.rest = false;
      },
    });
    scene.add(this.field.mesh);
    this.onBounce = null;   // (x, y, z, impactSpeed) => void
  }

  get liveCount() { return this.field.liveCount; }

  /**
   * Launch `count` pieces from a point, biased along `dx,dz` (the killing blow's
   * direction) so the debris flies *away* from the player rather than uniformly.
   */
  burst(rng, x, y, z, dx, dy, dz, count, power = 1) {
    const pal = VFX.palette.gib;
    for (let n = 0; n < count; n++) {
      const s = this.field.acquire();

      const a = rng.next() * Math.PI * 2;
      const spread = 0.45 + rng.next() * 0.7;
      // Half the launch impulse is the hit direction, half a fat cone — a pure
      // cone looks like a firework, a pure direction looks like a shotgun.
      // Speeds are kept modest: debris that lands within a couple of metres
      // stays part of the kill, debris that flies ten metres is just litter.
      const sp = (2.4 + rng.next() * 3.2) * power;
      s.vx = (dx * 0.8 + Math.cos(a) * spread) * sp;
      s.vz = (dz * 0.8 + Math.sin(a) * spread) * sp;
      s.vy = (dy * 0.4 + 1.1 + rng.next() * 1.2) * sp * 0.62;

      s.x = x + rng.gaussian(0, 0.12);
      s.y = y + rng.gaussian(0, 0.14);
      s.z = z + rng.gaussian(0, 0.12);

      s.rot = rng.next() * Math.PI * 2;
      s.rotV = rng.gaussian(0, 7.5);

      // Up from 0.13–0.27m. Watching a real staged kill frame by frame for the
      // first time (`--script kill`), the debris is the layer that carries the
      // whole beat *after* the K.O. sticker — and at the old size the googly
      // eyes and teeth were 8–14px on a 1600px frame, which is confetti rather
      // than a monster coming apart. The joke only lands if you can tell what
      // the pieces are.
      s.base = (0.19 + rng.next() * 0.18) * (0.8 + power * 0.3);
      s.sx = s.sy = s.base;
      s.bounces = 0;
      s.squash = -0.25;      // born stretched, snaps to shape — instant read
      s.squashV = 0;
      s.rest = false;
      s.life = 2.4 + rng.next() * 1.9;

      const shape = rng.int(0, this.grid.count - 1);
      atlasRect(shape % this.grid.cols, Math.floor(shape / this.grid.cols),
        this.grid.cols, this.grid.rows, _rect);
      s.u0 = _rect[0]; s.v0 = _rect[1]; s.du = _rect[2]; s.dv = _rect[3];

      // Googly eyes and teeth keep their drawn colour; everything else takes a
      // palette tint so a burst is chromatically varied.
      const keepWhite = shape === 1 || shape === 3;
      _col.set(keepWhite ? '#ffffff' : rng.pick(pal));
      s.r = _col.r; s.g = _col.g; s.b = _col.b;
      s.a = 1;
    }
  }

  /**
   * @param {number} cx,cy,cz camera position, for the near-plane fade below
   */
  update(dt, cx = 0, cy = 0, cz = 0) {
    const live = this.field.live;
    const airDamp = Math.exp(-AIR_DRAG * dt);

    for (let n = live.length - 1; n >= 0; n--) {
      const s = live[n];
      s.age += dt;
      if (s.age >= s.life) { this.field.release(s); continue; }

      const radius = s.base * 0.5;

      if (!s.rest) {
        s.vy += GRAVITY * dt;
        s.vx *= airDamp;
        s.vz *= airDamp;
        s.x += s.vx * dt;
        s.y += s.vy * dt;
        s.z += s.vz * dt;
        s.rot += s.rotV * dt;

        if (s.y <= radius && s.vy < 0) {
          const impact = -s.vy;
          s.y = radius;
          s.vy = impact * RESTITUTION;
          s.vx *= FLOOR_FRICTION;
          s.vz *= FLOOR_FRICTION;
          s.rotV *= -0.55;
          s.bounces++;

          // Kick the squash spring proportionally to how hard it landed.
          s.squash = Math.min(0.55, impact * 0.06);
          s.squashV = 0;

          if (impact > 1.4) this.onBounce?.(s.x, s.y, s.z, impact);

          // Below this the bounces are sub-pixel; stop simulating and let it lie.
          if (s.vy < 0.9 || s.bounces > 4) {
            s.rest = true;
            s.vy = 0;
            s.y = radius;
          }
        }
      } else {
        // Resting pieces keep a lazy sway so the floor never looks like a decal
        // sheet of frozen stickers.
        s.rot += Math.sin(s.age * 3.1 + s.i) * 0.25 * dt;
      }

      // Critically-ish damped squash spring.
      s.squashV += (-s.squash * 260 - s.squashV * 22) * dt;
      s.squash += s.squashV * dt;

      s.sx = s.base * (1 + s.squash * 0.85);
      s.sy = s.base * (1 - s.squash * 0.85);

      const remain = 1 - s.age / s.life;
      let a = remain > 0.28 ? 1 : remain / 0.28;

      // Near-camera fade. A gib is a camera-facing sprite, so one that happens
      // to land between the camera and the player becomes a flat coloured blob
      // filling a quarter of the screen — a comedy star at 30cm is not funny,
      // it is a rendering bug. Dissolve anything inside 1.6m rather than letting
      // it clip through the near plane.
      const dx = s.x - cx, dy = s.y - cy, dz = s.z - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < 2.56) a *= Math.max(0, (Math.sqrt(d2) - 0.55) / 1.05);

      s.a = a;
    }
  }

  clear() { this.field.clear(); }
  sync() { this.field.sync(); }
  dispose() {
    this.field.mesh.parent?.remove(this.field.mesh);
    this.field.dispose();
  }
}
