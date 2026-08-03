import * as THREE from 'three';
import { SpriteField } from './SpriteField.js';
import { atlasRect, WORDS } from './textures.js';
import { VFX } from './vfxConfig.js';

const _rect = new Float32Array(4);
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();

const POP_TIME = 0.13;      // seconds spent overshooting
const SETTLE_TIME = 0.16;   // seconds spent easing back down
const OVERSHOOT = 1.42;

// Vertical baseline for the NDC-per-metre probe. Big enough that the projected
// difference is well above float noise, small enough that perspective does not
// change appreciably across it.
const PROBE = 0.5;

/**
 * Floating "POW!" sprites.
 *
 * The animation is the whole point: a linear fade-and-rise reads as a debug
 * label, a scale-overshoot with a decaying wobble reads as a punchline. Three
 * phases —
 *   0 .. POP_TIME              hard ease-out from nothing to 1.42×
 *   .. POP_TIME+SETTLE_TIME    ease back to 1.0
 *   after                      damped sinusoidal wobble + upward drift
 *
 * Depth testing is off so a word is never swallowed by the monster it belongs
 * to; readability wins over depth correctness for this one category.
 */
export class ImpactWords {
  constructor(scene, tex, grid, capacity) {
    this.grid = grid;
    this.field = new SpriteField({
      capacity,
      map: tex,
      additive: false,
      depthTest: false,
      renderOrder: 30,
      name: 'words',
      extend: (s) => {
        s.base = 1;
        s.tilt = 0;
        s.wobble = 0;
        s.delay = 0;
      },
    });
    scene.add(this.field.mesh);

    // Union of every live word's projected box, in normalized screen space
    // (0,0 = top-left, 1,1 = bottom-right) — the same coordinate system a DOM
    // layout uses. Published so ui can duck a banner out of the way precisely
    // instead of guessing where a word might be. `active` is false when nothing
    // is on screen; the numbers are then stale and must not be read.
    this.screenRect = { active: false, x0: 0, y0: 0, x1: 0, y1: 0 };
  }

  get liveCount() { return this.field.liveCount; }

  /**
   * @param {number} index into WORDS, or -1 to pick randomly
   * @param {number} delay seconds to wait before the pop begins. A word is an
   *   LDR sprite drawn into the same HDR target the impact blooms out of, so
   *   one that lands on the contact frame is tone-mapped into the flash and
   *   comes out unreadable. Delay is how a big word survives a big burst.
   */
  spawn(rng, x, y, z, scale = 1, index = -1, delay = 0) {
    const s = this.field.acquire();
    const w = index >= 0 ? index % WORDS.length : rng.int(0, WORDS.length - 1);

    atlasRect(w % this.grid.cols, Math.floor(w / this.grid.cols),
      this.grid.cols, this.grid.rows, _rect);
    s.u0 = _rect[0]; s.v0 = _rect[1]; s.du = _rect[2]; s.dv = _rect[3];

    s.x = x + rng.gaussian(0, 0.13);
    s.y = y + 0.18;
    s.z = z + rng.gaussian(0, 0.13);

    // Cell aspect is 2:1, so the quad must be too or the lettering squashes.
    //
    // 0.86 put a normal hit's word at 1.7m wide, popping to 2.4m at the
    // overshoot — wider than the monster being hit and wider than the player.
    // In staged captures the sticker was the loudest thing in the frame on every
    // single connect, which is precisely the "reads as sparks and a word"
    // failure: if the word is bigger than the impact, the word *is* the impact.
    // 0.70 lands it at 1.4m — still instantly legible at combat distance, but
    // now punctuation on the hit rather than a substitute for it.
    s.base = 0.70 * scale;
    s.sx = 0; s.sy = 0;
    s.vx = rng.gaussian(0, 0.35);
    s.vy = 1.55 + rng.next() * 0.5;
    s.vz = rng.gaussian(0, 0.35);
    s.tilt = rng.gaussian(0, 0.10);
    s.rot = s.tilt;
    s.rotV = rng.gaussian(0, 0.6);
    s.wobble = rng.next() * 6.283;
    s.life = 1.05;
    s.delay = delay;
    s.r = s.g = s.b = 1;
    // Hidden until the delay elapses. acquire() sets alpha to 1, and the field
    // reads alpha directly, so a delayed word would otherwise draw at full
    // strength and zero size for a frame.
    s.a = delay > 0 ? 0 : 1;
    return s;
  }

  /**
   * @param {THREE.Camera} [camera]   enables the HUD keep-out and screenRect
   * @param {number|null} [bandNdc]   NDC top limit the HUD has reserved, or null
   */
  update(dt, camera = null, bandNdc = null) {
    const live = this.field.live;

    for (let n = live.length - 1; n >= 0; n--) {
      const s = live[n];
      s.age += dt;

      // `age` is time since the word became visible; s.age is time since spawn.
      // Everything below reads the former, so a delayed word is simply one that
      // has not started yet — no timer, no second code path.
      const age = s.age - s.delay;
      if (age < 0) { s.a = 0; continue; }
      if (age >= s.life) { this.field.release(s); continue; }

      // Rise fast, then coast — the vertical velocity bleeds off rather than
      // stopping, so the word floats instead of parking.
      const drag = Math.exp(-3.4 * dt);
      s.vy *= drag;
      s.vx *= drag;
      s.vz *= drag;
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.z += s.vz * dt;

      let scale;
      if (age < POP_TIME) {
        const k = age / POP_TIME;
        scale = OVERSHOOT * (1 - (1 - k) * (1 - k) * (1 - k));
      } else if (age < POP_TIME + SETTLE_TIME) {
        const k = (age - POP_TIME) / SETTLE_TIME;
        scale = OVERSHOOT + (1 - OVERSHOOT) * (k * k * (3 - 2 * k));
      } else {
        const t = age - POP_TIME - SETTLE_TIME;
        scale = 1 + 0.055 * Math.sin(t * 21 + s.wobble) * Math.exp(-t * 4.5);
      }

      const size = s.base * scale;
      s.sx = size * 2;      // atlas cells are 256×128
      s.sy = size;

      s.rotV *= Math.exp(-5.0 * dt);
      s.rot = s.tilt + s.rotV * 0.06 + Math.sin(age * 9 + s.wobble) * 0.02 * Math.exp(-age * 3);

      const t01 = age / s.life;
      const fadeIn = Math.min(1, age / 0.035);
      const fadeOut = t01 < 0.62 ? 1 : 1 - (t01 - 0.62) / 0.38;
      s.a = fadeIn * fadeOut;
    }

    if (camera) this.#keepClear(live, camera, bandNdc);
  }

  /**
   * Slide words down until they clear the band the HUD reserves at the top of
   * the frame, and publish where they ended up.
   *
   * There is no z-order to fight over here: ui draws in DOM, over the canvas,
   * so a word whose projection lands in the wave banner's rectangle is simply
   * bisected by it — which is precisely what a landed hit during an
   * announcement produced. Ordering cannot fix it, so the word moves.
   *
   * Correction is applied along **world** Y rather than camera-up, because the
   * word is anchored above an impact in the world and "lower the sticker" is
   * the readable behaviour: the follow-camera's pitch is shallow enough that
   * the two axes agree to within a few percent, and the metres-per-NDC scale is
   * measured by projecting a second point rather than assumed, so this stays
   * correct at any FOV or aspect.
   *
   * The word keeps its upward velocity while it is being held, so it pins to
   * the line and then continues once the band is released — it reads as the
   * sticker *ducking under* the banner rather than being teleported.
   */
  #keepClear(live, camera, bandNdc) {
    const cfg = VFX.wordSafe;
    let any = false;
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;

    for (let n = 0; n < live.length; n++) {
      const s = live[n];
      if (s.a <= 0) continue;

      _a.set(s.x, s.y, s.z).project(camera);
      // Behind the camera (or past the far plane): the projection is mirrored
      // and meaningless, so neither clamp nor report it.
      if (_a.z <= -1 || _a.z >= 1) continue;

      _b.set(s.x, s.y + PROBE, s.z).project(camera);
      const perM = (_b.y - _a.y) / PROBE;      // NDC units per world metre, up
      if (!(perM > 0.02)) continue;            // degenerate: camera near top-down

      const halfNdc = s.sy * 0.5 * perM;
      // The band reserve is centred chrome, so it only applies near the middle
      // of the frame: a hit at the edge keeps its full height regardless.
      const limit = (bandNdc !== null && Math.abs(_a.x) < cfg.bannerHalfWidth)
        ? Math.min(cfg.top, bandNdc)
        : cfg.top;

      const top = _a.y + halfNdc + cfg.margin;
      if (top > limit) {
        s.y -= (top - limit) / perM;
        _a.y -= top - limit;
      }

      const halfX = s.sx * 0.5 * perM / camera.aspect;
      if (_a.x - halfX < x0) x0 = _a.x - halfX;
      if (_a.x + halfX > x1) x1 = _a.x + halfX;
      if (_a.y - halfNdc < y0) y0 = _a.y - halfNdc;
      if (_a.y + halfNdc > y1) y1 = _a.y + halfNdc;
      any = true;
    }

    const r = this.screenRect;
    r.active = any;
    if (!any) return;
    // NDC (-1..1, +y up) -> normalized screen (0..1, +y down), so ui can compare
    // against a DOM rect without converting anything.
    r.x0 = (x0 + 1) * 0.5;
    r.x1 = (x1 + 1) * 0.5;
    r.y0 = (1 - y1) * 0.5;
    r.y1 = (1 - y0) * 0.5;
  }

  clear() { this.field.clear(); }
  sync() { this.field.sync(); }
  dispose() {
    this.field.mesh.parent?.remove(this.field.mesh);
    this.field.dispose();
  }
}
