import * as THREE from 'three';
import { EV } from '../core/events.js';
import { Pool } from '../core/Pool.js';

/**
 * Health pickups that drop out of smashed crates.
 *
 * Crates are the only breakable prop in the arena, so they are the natural
 * source: the player already hits them by accident mid-combo, and turning that
 * into a reward means flailing wildly is occasionally the right call — which
 * suits a comedy brawler better than a tidy pickup spawner would.
 *
 * Three deliberate behaviours:
 *  - **Nothing drops at full health.** A pickup you cannot use is noise, and
 *    worse, it teaches the player that the glow is not worth walking to.
 *  - **Magnetism, but only when wounded.** Inside MAGNET_RANGE the crate flies
 *    to you. At full health it sits still and waits, so a heal is never wasted
 *    by brushing past it during a fight you were winning.
 *  - **It expires, and it tells you.** A pickup that lives forever removes all
 *    pressure; one that vanishes silently feels like a bug. It blinks first.
 */

const MAX_LIVE = 8;
const DROP_CHANCE = 0.55;     // per breakable prop — the rest come up empty
const HEAL = 25;              // of a 100 max
const LIFETIME = 22;
const BLINK_AT = 5;           // seconds remaining when it starts warning
const MAGNET_RANGE = 2.9;
const MAGNET_SPEED = 9.5;
const COLLECT_RANGE = 0.85;
const BOB_HEIGHT = 0.15;
const SPIN = 1.35;            // rad/s

const _v = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);

export class PickupSystem {
  static name = 'pickups';

  #ctx = null;
  #group = null;
  #pool = null;
  #unsubs = [];
  #t = 0;

  async init(ctx) {
    this.#ctx = ctx;
    const render = ctx.get('render');

    this.#group = new THREE.Group();
    this.#group.name = 'Pickups';
    ctx.scene.add(this.#group);

    const make = (o) => render?.makeMaterial?.(o) ?? new THREE.MeshStandardMaterial({
      color: o.color, roughness: o.roughness ?? 0.7, metalness: o.metalness ?? 0,
    });

    // One material per part, shared across every instance — a pickup is three
    // draw calls total no matter how many are live.
    const boxMat = make({ color: '#f2f0e6', roughness: 0.62, metalness: 0.02, rim: 1.2, band: 0.3 });
    const crossMat = make({
      color: '#ff4d5e', roughness: 0.45, metalness: 0.0, rim: 1.4, band: 0.25,
      emissive: '#ff2d44',
    });
    // Author emissive above 1 so it clears the bloom threshold (1.30) — the
    // glow is the whole reason the player notices it across a busy arena.
    crossMat.emissiveIntensity = 2.6;
    crossMat.toneMapped = true;

    // A flat plane with a solid colour renders as a hard-edged SQUARE on the
    // ground — unmistakably a quad, and the first thing that reads as unfinished.
    // A radial alpha ramp is what makes it read as light pooling on the dirt.
    const glowTex = (() => {
      const S = 128;
      const c = document.createElement('canvas');
      c.width = c.height = S;
      const g2 = c.getContext('2d');
      const grd = g2.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
      // Falls off faster than linear; a linear ramp still shows the quad corners.
      grd.addColorStop(0.00, 'rgba(255,255,255,1)');
      grd.addColorStop(0.28, 'rgba(255,255,255,0.55)');
      grd.addColorStop(0.62, 'rgba(255,255,255,0.14)');
      grd.addColorStop(1.00, 'rgba(255,255,255,0)');
      g2.fillStyle = grd;
      g2.fillRect(0, 0, S, S);
      const t = new THREE.CanvasTexture(c);
      t.colorSpace = THREE.SRGBColorSpace;
      return t;
    })();

    const glowMat = new THREE.MeshBasicMaterial({
      color: '#ff6b7a', map: glowTex, transparent: true, opacity: 0.6,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false,
    });

    // Fades out with height so the shaft has no hard top edge.
    const beamTex = (() => {
      const W = 8, H = 128;
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const g2 = c.getContext('2d');
      const grd = g2.createLinearGradient(0, H, 0, 0);
      grd.addColorStop(0.00, 'rgba(255,255,255,0.95)');
      grd.addColorStop(0.35, 'rgba(255,255,255,0.42)');
      grd.addColorStop(1.00, 'rgba(255,255,255,0)');
      g2.fillStyle = grd;
      g2.fillRect(0, 0, W, H);
      const t = new THREE.CanvasTexture(c);
      t.colorSpace = THREE.SRGBColorSpace;
      return t;
    })();
    const beamMat = new THREE.MeshBasicMaterial({
      color: '#ff8a92', map: beamTex, transparent: true, opacity: 0.5,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      toneMapped: false,
    });

    // Sized up hard. At 0.34m the box was ~12px on screen from across the
    // arena — technically visible, practically invisible next to barrels of a
    // similar colour.
    const boxGeo = new THREE.BoxGeometry(0.46, 0.36, 0.38);
    const barH = new THREE.BoxGeometry(0.28, 0.086, 0.40);
    const barV = new THREE.BoxGeometry(0.086, 0.23, 0.40);
    const glowGeo = new THREE.PlaneGeometry(2.3, 2.3);
    // Vertical shaft of light. The single highest-value change for findability:
    // a beam clears the props that were hiding the box and is readable from
    // anywhere in the arena, which a ground glow never is.
    const beamGeo = new THREE.PlaneGeometry(0.62, 3.2);
    beamGeo.translate(0, 1.6, 0);

    this.#pool = new Pool((i) => {
      const root = new THREE.Group();
      root.visible = false;

      const box = new THREE.Mesh(boxGeo, boxMat);
      box.castShadow = true;
      const h = new THREE.Mesh(barH, crossMat);
      const v = new THREE.Mesh(barV, crossMat);
      // Cross sits proud of the face so it reads at a glance, not flush.
      h.position.z = v.position.z = 0.005;

      // Ground glow: flat on the floor, so the pickup is findable behind props.
      const glow = new THREE.Mesh(glowGeo, glowMat.clone());
      glow.rotation.x = -Math.PI / 2;
      glow.position.y = -0.33;   // just above the dirt, additive so no z-fight

      // Two crossed quads rather than a billboard: no per-frame orientation
      // work, and it never flips as the camera swings past.
      const beamA = new THREE.Mesh(beamGeo, beamMat.clone());
      const beamB = new THREE.Mesh(beamGeo, beamA.material);
      beamB.rotation.y = Math.PI / 2;
      beamA.position.y = beamB.position.y = -0.3;

      root.add(box, h, v, glow, beamA, beamB);
      this.#group.add(root);
      return {
        root, box, glow, beam: beamA.material,
        life: 0, phase: 0, born: 0, homing: false, pos: new THREE.Vector3(),
      };
    }, MAX_LIVE, {
      reset: (it) => {
        it.life = LIFETIME;
        it.homing = false;
        it.root.visible = true;
        it.root.scale.setScalar(0.001);
        it.glow.material.opacity = 0.6;
        it.beam.opacity = 0.5;
      },
      onRecycle: (it) => { it.root.visible = false; },
    });

    this.#unsubs.push(ctx.events.on(EV.PROP_BROKEN, (p) => this.#onPropBroken(p)));
    // A fresh run must not inherit the previous one's litter.
    this.#unsubs.push(ctx.events.on(EV.PLAYER_DIED, () => this.#pool.releaseAll()));
  }

  #onPropBroken(p) {
    if (!p || !p.position) return;
    // Every breakable prop can drop, not just crates: hunting for the ONE
    // shape that pays out is a worse game than smashing everything.
    //
    // Deliberately NOT gated on health any more. Suppressing the drop while
    // topped up meant a player who never took damage saw a medkit exactly
    // never, and reasonably concluded the feature was broken. It now always
    // spawns; it simply waits, inert, until the heal would do something.
    if (!this.#ctx.rng.chance(DROP_CHANCE)) return;

    const it = this.#pool.acquire();
    it.pos.set(p.position.x, 0, p.position.z);
    const world = this.#ctx.get('world');
    it.pos.y = (world?.groundHeight?.(it.pos.x, it.pos.z) ?? 0) + 0.62;
    it.phase = this.#ctx.rng.range(0, Math.PI * 2);
    it.born = this.#t;
    it.root.position.copy(it.pos);
  }

  update(dt, ctx) {
    this.#t += dt;
    if (!this.#pool) return;

    const combat = ctx.get('combat');
    const player = combat?.player;
    const alive = player && player.state !== 'dead';
    // Re-read health per item, not once per frame: several pickups can sit
    // inside collect range together, and a frame-level snapshot lets all of
    // them fire after the first one already topped the player up — spending a
    // pickup for zero healing, which is the one thing this design must not do.
    const wounded = () => !!combat && combat.health < combat.maxHealth - 0.001;

    this.#pool.sweep((it) => {
      it.life -= dt;
      if (it.life <= 0) return false;

      // Pop-in scale so a drop never simply appears.
      const age = this.#t - it.born;
      if (age < 0.32) {
        const k = age / 0.32;
        it.root.scale.setScalar(1 + 0.55 * Math.sin(k * Math.PI) - (1 - k) * 0.55);
      } else {
        it.root.scale.setScalar(1);
      }

      it.root.rotation.y += SPIN * dt;
      const bob = Math.sin(this.#t * 2.6 + it.phase) * BOB_HEIGHT;

      if (alive && player) {
        _v.subVectors(player.pos, it.pos);
        _v.y = 0;
        const dist = _v.length();

        // Only chase the player when the heal would actually land.
        if (wounded() && dist < MAGNET_RANGE) {
          it.homing = true;
          if (dist > 1e-3) {
            _v.multiplyScalar(1 / dist);
            // Accelerate as it closes — a constant-speed magnet feels floaty.
            const speed = MAGNET_SPEED * (1 - dist / MAGNET_RANGE) + 2.2;
            it.pos.addScaledVector(_v, Math.min(dist, speed * dt));
          }
        }

        if (wounded() && dist < COLLECT_RANGE) {
          this.#collect(it, ctx);
          return false;
        }
      }

      it.root.position.set(it.pos.x, it.pos.y + bob, it.pos.z);

      // Blink out the last few seconds so vanishing reads as a deadline, not a bug.
      if (it.life < BLINK_AT) {
        const f = 0.45 + 0.55 * Math.abs(Math.sin(it.life * 9));
        it.root.visible = it.life > 0.4 ? f > 0.6 || it.homing : false;
        it.glow.material.opacity = 0.6 * f;
        it.beam.opacity = 0.5 * f;
      }
      return true;
    });
  }

  #collect(it, ctx) {
    const combat = ctx.get('combat');
    const before = combat?.health ?? 0;
    combat?.heal?.(HEAL);
    const gained = Math.max(0, (combat?.health ?? 0) - before);

    _v.copy(it.pos);
    ctx.events.emit(EV.SOUND, { id: 'pickup', position: _v, gain: 0.95, pitch: 1.0 });
    ctx.events.emit(EV.BURST, { position: _v, count: 16, kind: 'spark' });
    ctx.events.emit(EV.IMPACT, {
      point: _v, normal: _up, kind: 'heal', scale: 0.9, color: '#ff6b7a',
    });
    ctx.events.emit(EV.PICKUP, { kind: 'health', position: _v, amount: gained });
    it.root.visible = false;
  }

  dispose() {
    for (const u of this.#unsubs) u();
    this.#unsubs.length = 0;
    this.#group?.parent?.remove(this.#group);
  }
}
