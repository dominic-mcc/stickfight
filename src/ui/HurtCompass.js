import { h, clamp, clamp01, easeOutBack, easeInCubic } from './dom.js';

const CAP = 4;
const TTL = 0.95;
const MERGE_DEG = 24;     // a second hit from roughly the same bearing refreshes
const RAD2DEG = 180 / Math.PI;

/**
 * The blade: an annular sector spanning 32° at radius 41→46.5 in a ±50 viewBox,
 * tapered by giving the inner edge a narrower sweep (±11° against the outer
 * ±16°) so the ends come to a point instead of reading as a cut-off tube.
 *
 * Every endpoint is written at its true distance from the origin. `A r r` is the
 * radius of the *arc's own circle*, which only coincides with "distance from
 * centre screen" when the endpoints already sit at that distance — get that
 * wrong and the arc bulges around some other centre entirely.
 *
 * Pushed out from the original 33.5→40: at the old radius an attack from
 * directly behind put the blade a third of the way up the frame, right on top
 * of vfx's ground shockwave at the player's feet — two red arcs, one read. Out
 * at the rim it is unambiguously a compass and the ground effect is
 * unambiguously the world.
 */
const BLADE = 'M-12.82-44.70A46.5 46.5 0 0 1 12.82-44.70L7.82-40.25A41 41 0 0 0-7.82-40.25Z';
const HOT = 'M-10.55-43.95A45.2 45.2 0 0 1 10.55-43.95';

/**
 * Off-screen damage-direction indicator.
 *
 * A red screen flash tells you that you were hit; it does not tell you *where
 * from*, and in a third-person game with a 43° half-FOV most of the arena is
 * behind you. This is the missing half of that read: a crimson blade pinned to
 * the attacker's real world position, orbiting screen centre so it keeps
 * pointing at them while you spin the camera to find them.
 *
 * Deliberately quiet when it has nothing to say. The blade only appears when
 * the attacker is outside (or right at the edge of) the frustum — an indicator
 * that also fires for the monster you are already staring at is noise, and
 * noise is what trains players to ignore an indicator.
 *
 * It is *not* a duplicate of vfx's ground arc. That one lives in the world at
 * the player's feet and reads as a shockwave; this one lives on the screen edge
 * and reads as a compass. The ground arc cannot represent something behind the
 * camera at all, which is exactly the case that matters.
 *
 * Four pooled blades, mounted once, recycled forever. No allocation per hit.
 */
export class HurtCompass {
  #layer;
  #items = [];
  #live = [];
  #enabled = true;
  // Last known player position, cached from update(): `hit()` fires from an
  // event and has no camera or player handy, but merging needs an origin.
  #ox = 0; #oz = 0;

  constructor(parent) {
    this.#layer = h('<div class="hurtc-layer"></div>');
    parent.appendChild(this.#layer);

    for (let i = 0; i < CAP; i++) {
      // Two nested elements on purpose: the outer one carries the bearing,
      // rewritten every frame as the camera turns; the inner one carries the
      // life animation. One element doing both would have the punch fighting
      // the tracking every time they were written on the same frame.
      const el = h(`
        <div class="hurtc">
          <div class="hurtc-in">
            <svg viewBox="-50 -50 100 100" aria-hidden="true">
              <path class="hc-ink" d="${BLADE}"></path>
              <path class="hc-blade" d="${BLADE}"></path>
              <path class="hc-hot" d="${HOT}"></path>
            </svg>
          </div>
        </div>`);
      this.#layer.appendChild(el);
      const it = {
        el, inner: el.firstElementChild,
        live: false, t: 0,
        wx: 0, wy: 0, wz: 0,
        deg: 0, pdeg: 1e5, ps: -1, pp: -1, pa: -1,
      };
      this.#items.push(it);
      this.#park(it);
    }
  }

  #park(it) {
    it.live = false;
    it.el.style.opacity = '0';
    it.pa = 0;
  }

  /**
   * @param {{x:number,y:number,z:number}} src attacker world position
   */
  hit(src) {
    if (!this.#enabled || !src || typeof src.x !== 'number') return;

    // Reuse a blade already pointing this way, if we can — two goblins on the
    // same flank should read as one escalating threat, not two competing arrows.
    for (let i = 0; i < this.#live.length; i++) {
      const it = this.#live[i];
      const d = Math.abs(this.#delta(it, src));
      if (d < MERGE_DEG) { it.wx = src.x; it.wy = src.y ?? 0; it.wz = src.z; it.t = 0; return; }
    }

    let it = null;
    for (let i = 0; i < this.#items.length; i++) if (!this.#items[i].live) { it = this.#items[i]; break; }
    if (!it) {
      // Oldest gives way: a fresh bearing is always more useful than a stale one.
      let oldest = this.#live[0];
      for (let i = 1; i < this.#live.length; i++) if (this.#live[i].t > oldest.t) oldest = this.#live[i];
      it = oldest;
      this.#live.splice(this.#live.indexOf(it), 1);
    }
    it.live = true;
    it.t = 0;
    it.wx = src.x; it.wy = src.y ?? 0; it.wz = src.z;
    it.pdeg = 1e5; it.ps = -1; it.pp = -1; it.pa = -1;
    this.#live.push(it);
  }

  /**
   * Angular gap in degrees between an existing blade's anchor and a new one, as
   * seen *from the player*. Measuring from the world origin instead would call
   * two attackers on opposite sides of you "the same bearing" whenever you happen
   * to be standing far from (0,0).
   */
  #delta(it, src) {
    const a = Math.atan2(it.wx - this.#ox, it.wz - this.#oz)
      - Math.atan2(src.x - this.#ox, src.z - this.#oz);
    return (((a * RAD2DEG) % 360) + 540) % 360 - 180;
  }

  /**
   * @param {number} dt unscaled seconds
   * @param {THREE.Camera} camera
   * @param {{x:number,z:number}} playerPos origin the bearing is measured from
   */
  update(dt, camera, playerPos) {
    if (playerPos) { this.#ox = playerPos.x; this.#oz = playerPos.z; }
    const live = this.#live;
    if (live.length === 0) return;
    if (!camera) return;

    // Camera basis straight out of the world matrix: column 0 is right, the
    // negated column 2 is forward. Flattening to XZ is what makes the blade sit
    // on a horizontal compass instead of swimming when the camera pitches.
    const e = camera.matrixWorld.elements;
    let rx = e[0], rz = e[2];
    let fx = -e[8], fz = -e[10];
    let rl = Math.hypot(rx, rz); if (rl < 1e-5) { rx = 1; rz = 0; rl = 1; }
    let fl = Math.hypot(fx, fz); if (fl < 1e-5) { fx = 0; fz = -1; fl = 1; }
    rx /= rl; rz /= rl; fx /= fl; fz /= fl;

    const ox = this.#ox, oz = this.#oz;

    // Only speak up once the attacker is at (or past) the edge of frame. Derived
    // from the live camera rather than hard-coded, so a FOV punch during a heavy
    // hit doesn't make the indicator lie about what is visible.
    const vHalf = ((camera.fov ?? 55) * 0.5) / RAD2DEG;
    const hHalf = Math.atan(Math.tan(vHalf) * (camera.aspect || 1.777)) * RAD2DEG;
    const gate = hHalf * 0.85;

    for (let i = live.length - 1; i >= 0; i--) {
      const it = live[i];
      it.t += dt;
      if (it.t >= TTL) {
        live.splice(i, 1);
        this.#park(it);
        continue;
      }

      let dx = it.wx - ox, dz = it.wz - oz;
      const dl = Math.hypot(dx, dz);
      if (dl > 1e-4) { dx /= dl; dz /= dl; }

      const along = dx * fx + dz * fz;
      const side = dx * rx + dz * rz;
      const deg = Math.atan2(side, along) * RAD2DEG;

      const u = it.t / TTL;
      // Punch in, hold, then fade while drifting outward — the drift is what
      // makes it read as a blow arriving from over there rather than a decal.
      const pop = easeOutBack(clamp01(it.t / 0.14), 2.8);
      const s = 0.80 + pop * 0.20;
      const push = 0.6 + easeInCubic(u) * 2.6;
      const vis = Math.abs(deg) > gate ? 1 : 0;
      const a = vis * (u < 0.46 ? 1 : 1 - easeInCubic((u - 0.46) / 0.54));

      const qd = Math.round(deg * 4) / 4;
      const qs = Math.round(s * 100) / 100;
      const qp = Math.round(push * 20) / 20;
      const qa = Math.round(clamp(a, 0, 1) * 100) / 100;

      if (qd !== it.pdeg) { it.pdeg = qd; it.el.style.transform = `rotate(${qd}deg)`; }
      if (qs !== it.ps || qp !== it.pp) {
        it.ps = qs; it.pp = qp;
        it.inner.style.transform = `translateY(${-qp}vmin) scale(${qs})`;
      }
      if (qa !== it.pa) { it.pa = qa; it.el.style.opacity = qa; }
    }
  }

  clear() {
    for (let i = 0; i < this.#live.length; i++) this.#park(this.#live[i]);
    this.#live.length = 0;
  }

  dispose() {
    this.#layer.remove();
    this.#items.length = 0;
    this.#live.length = 0;
  }
}
