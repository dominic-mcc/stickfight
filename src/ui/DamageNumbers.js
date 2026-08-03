import * as THREE from 'three';
import { Random } from '../core/Random.js';
import { h, clamp, clamp01, easeOutBack, easeInCubic, setStroked } from './dom.js';

const CAP = 26;
const GRAV = 900;           // px/s² at the reference viewport height
const REF_H = 900;
const FAN_SLOTS = 8;        // per-target fan memory
const FAN_TTL = 0.9;        // seconds a target keeps its fan column
const SEP_ITERS = 2;        // relaxation passes per frame
const SEP_RATE = 0.55;      // fraction of the overlap resolved per pass
// Fan columns, in the order a chain walks them. No zero: see #nextFan.
const FAN_LADDER = [1, -1, 2, -2, 3, -3];

// Scratch, module scope. Projecting a point must never allocate.
const _w = new THREE.Vector3();

/**
 * Floating damage numbers, projected from the impact point to screen space.
 *
 * Pooled DOM: `CAP` elements exist from mount and are recycled forever. Freed
 * items are parked far offscreen at opacity 0 rather than `display:none`, so
 * recycling one never costs a layout.
 *
 * Two separate mechanisms keep a busy fight legible, because they solve two
 * different problems:
 *
 *  - **Per-target fanning.** A chain landing on one monster lays its numbers out
 *    as a staircase, alternating left/right and stepping upward. This is keyed
 *    on the *target*, not on a global "time since last spawn": under multi-target
 *    fire a global counter fans numbers that were never going to collide (they
 *    are on different monsters) while leaving two hits on the same monster 400ms
 *    apart to print on top of each other. That was the clumping bug.
 *  - **Screen-space separation.** Fanning is a guess made before projection;
 *    whether two numbers actually overlap depends on the camera. So every frame
 *    the live set runs a short relaxation pass in pixels and shoves overlapping
 *    boxes apart along their shallowest axis. Older numbers yield more than
 *    newer ones, so the hit you just landed stays where you are looking and the
 *    read-already ones step politely out of its way.
 *
 * The world anchor is kept and re-projected every frame (with a slow rise), so
 * numbers stay glued to the monster they belong to while the camera swings.
 */
export class DamageNumbers {
  #layer;
  #items = [];
  #free = [];
  #live = [];
  // Private RNG stream. Drawing from ctx.rng would shift the sequence the
  // gameplay systems depend on and quietly break run determinism.
  #rng = new Random(0x51D5);
  #fans = [];
  #seed = 0;
  #clock = 0;
  #w = 1; #h = 1; #k = 1; #em = 26;

  constructor(parent) {
    this.#layer = h('<div class="dmg-layer"></div>');
    parent.appendChild(this.#layer);

    for (let i = 0; i < CAP; i++) {
      const el = h('<div class="dmg stk" data-text="0">0</div>');
      this.#layer.appendChild(el);
      const it = {
        el, live: false,
        wx: 0, wy: 0, wz: 0,
        ox: 0, oy: 0, vx: 0, vy: 0,
        t: 0, ttl: 1, rot: 0, spin: 0, size: 1,
        sx: 0, sy: 0, hw: 12, hh: 14, alpha: 0, scale: 1,
        px: -1e5, py: -1e5, ps: 1, pr: 0, pa: 0,
      };
      this.#items.push(it);
      this.#free.push(it);
      this.#park(it);
    }
    for (let i = 0; i < FAN_SLOTS; i++) this.#fans.push({ target: null, step: 0, at: -1e9 });
    this.resize();
  }

  resize() {
    this.#w = innerWidth;
    this.#h = innerHeight;
    this.#k = this.#h / REF_H;   // keep the arc the same size in "screen feel"
    // Mirrors the `clamp(19px, 2.9vmin, 40px)` in css.js. Only used to size the
    // separation boxes, so an approximation is honest here — but it has to track
    // the viewport or separation would over-shove on a phone and under-shove on
    // a 4K panel.
    this.#em = clamp(0.029 * Math.min(this.#w, this.#h), 19, 40);
  }

  #park(it) {
    it.el.style.transform = 'translate3d(-9999px,-9999px,0)';
    it.el.style.opacity = '0';
    it.px = -1e5; it.pa = 0; it.alpha = 0;
  }

  #acquire() {
    let it = this.#free.pop();
    if (!it) {
      // Oldest live number gets recycled — a burst thins out rather than hitching.
      it = this.#live.shift();
    }
    it.live = true;
    this.#live.push(it);
    return it;
  }

  /**
   * Which column this hit takes on its own target. Keyed on the target object so
   * simultaneous fire on three monsters gives each its own independent staircase.
   *
   * The ladder never includes 0. vfx's impact word ("WHACK!") is anchored to the
   * same point and owns the centre column; a number starting dead centre spawns
   * directly on top of the word and the two shout over each other. Numbers take
   * the flanks, the word takes the middle, and both stay readable.
   */
  #nextFan(target) {
    let slot = null, oldest = this.#fans[0];
    for (let i = 0; i < this.#fans.length; i++) {
      const s = this.#fans[i];
      if (target && s.target === target) { slot = s; break; }
      if (s.at < oldest.at) oldest = s;
    }
    if (!slot) {
      slot = oldest;
      slot.target = target ?? null;
      // Alternate which flank a fresh chain opens on, so a run of one-hit kills
      // on different monsters doesn't stack every number in the same column.
      slot.step = (this.#seed++) & 1;
      slot.at = this.#clock;
      return FAN_LADDER[slot.step];
    }
    if (this.#clock - slot.at > FAN_TTL) slot.step = (this.#seed++) & 1;
    else slot.step = (slot.step + 1) % FAN_LADDER.length;
    slot.at = this.#clock;
    return FAN_LADDER[slot.step];
  }

  /**
   * @param {THREE.Vector3} point world-space impact point
   * @param {number} amount damage
   * @param {'hit'|'crit'|'hurt'} kind
   * @param {object} [target] whoever took it — fanning is per-target
   */
  spawn(point, amount, kind, target) {
    if (!point || !(amount > 0)) return;
    const it = this.#acquire();
    const rng = this.#rng;
    const crit = kind === 'crit';

    it.wx = point.x; it.wy = point.y; it.wz = point.z;

    const fan = this.#nextFan(target);
    // Columns at ±92/±136/±180 rather than a plain multiple: the first step off
    // centre has to clear the impact word in one move, while the later steps
    // only need to clear the previous number. 92 is measured, not guessed —
    // vfx's word is 1.4m wide, which is ~190 CSS px across at the 1.5–3m range
    // a stick fight actually happens at, so anything under ~90 lands the number
    // inside the lettering. At 56 it did exactly that on every capture.
    const fanX = Math.sign(fan) * (92 + (Math.abs(fan) - 1) * 44) * this.#k;

    it.ox = fanX + rng.range(-10, 10) * this.#k;
    it.oy = -Math.abs(fan) * 13 * this.#k + rng.range(-6, 6) * this.#k;
    // Weaker velocity coupling than the offset: a wider starting column must not
    // also mean a number that keeps sailing away from the thing it belongs to.
    it.vx = (fanX * 0.5 + rng.gaussian(0, 42)) * this.#k;
    it.vy = -(crit ? rng.range(430, 500) : rng.range(330, 400)) * this.#k;
    it.rot = rng.range(-11, 11);
    it.spin = rng.range(-26, 26);
    it.t = 0;
    it.ttl = crit ? 1.35 : kind === 'hurt' ? 1.15 : 1.02;
    it.size = crit ? 1 : clamp(0.86 + amount / 60, 0.86, 1.22);

    const el = it.el;
    el.className = crit ? 'dmg stk crit' : kind === 'hurt' ? 'dmg stk hurt' : 'dmg stk';
    el.__cls = null;
    const str = String(Math.max(1, Math.round(amount)));
    setStroked(el, str);

    // Half-extents used by the separation pass. Tabular figures make the advance
    // width per digit a constant, so counting characters is exact, not a guess.
    const em = this.#em * (crit ? 1.52 : 1);
    it.hw = (str.length + (crit ? 0.7 : 0)) * em * 0.32;
    it.hh = em * 0.56;
    it.alpha = 0;
    it.scale = 1;
  }

  update(dt, camera) {
    this.#clock += dt;
    const live = this.#live;
    if (live.length === 0) return;
    const w = this.#w, hgt = this.#h, k = this.#k;

    // --- 1. integrate and project ------------------------------------------
    for (let i = live.length - 1; i >= 0; i--) {
      const it = live[i];
      it.t += dt;
      if (it.t >= it.ttl) {
        it.live = false;
        live.splice(i, 1);
        this.#free.push(it);
        this.#park(it);
        continue;
      }

      const u = it.t / it.ttl;

      // Screen-space ballistic arc, damped horizontally so it drifts and stops
      // rather than sailing off — a number that keeps travelling reads as a bug.
      it.vy += GRAV * k * dt;
      it.vx -= it.vx * Math.min(1, 3.1 * dt);
      it.ox += it.vx * dt;
      it.oy += it.vy * dt;

      // The anchor itself creeps upward in world space: keeps the number off
      // the monster's head as the body flinches downward.
      it.wy += 0.55 * dt;

      _w.set(it.wx, it.wy, it.wz);
      const dist = camera ? camera.position.distanceTo(_w) : 8;
      if (camera) _w.project(camera);

      let a;
      if (_w.z > 1 || _w.z < -1) {
        a = 0;                                   // behind the near/far plane
      } else {
        a = u < 0.62 ? 1 : 1 - easeInCubic((u - 0.62) / 0.38);
      }

      // Pop: overshoot in the first 130ms, settle, then a small shrink as it
      // fades so it recedes instead of blinking out.
      const pop = it.t < 0.13 ? easeOutBack(it.t / 0.13, 2.4) * 1.0 : 1;
      const late = u > 0.7 ? 1 - (u - 0.7) / 0.3 * 0.22 : 1;
      // Distance falloff keeps far hits from shouting as loud as near ones.
      const depth = clamp(7.5 / Math.max(1.2, dist), 0.55, 1.25);

      it.scale = it.size * pop * late * depth;
      it.alpha = clamp01(a);
      it.sx = (_w.x * 0.5 + 0.5) * w + it.ox;
      it.sy = (-_w.y * 0.5 + 0.5) * hgt + it.oy;
    }

    // --- 2. separation ------------------------------------------------------
    // O(n²) over ≤26 pooled items with no allocation. The whole point is that
    // "does this overlap" is a question about pixels, and pixels only exist
    // after projection — no spawn-time fan can answer it.
    const n = live.length;
    if (n > 1) {
      for (let pass = 0; pass < SEP_ITERS; pass++) {
        for (let i = 0; i < n; i++) {
          const a = live[i];
          if (a.alpha < 0.04) continue;
          for (let j = i + 1; j < n; j++) {
            const b = live[j];
            if (b.alpha < 0.04) continue;

            const dx = a.sx - b.sx;
            const dy = a.sy - b.sy;
            const mx = (a.hw + b.hw) * 1.06;
            const my = (a.hh + b.hh) * 1.06;
            const ox = mx - Math.abs(dx);
            if (ox <= 0) continue;
            const oy = my - Math.abs(dy);
            if (oy <= 0) continue;

            // Older yields to newer: the number you just earned holds its place.
            const ta = a.t, tb = b.t;
            const wa = (ta + 0.05) / (ta + tb + 0.1);
            const wb = 1 - wa;

            // Resolve along the shallowest axis, biased to horizontal — a
            // sideways step keeps the arc silhouette readable, a vertical one
            // fights the ballistic rise every number is already doing.
            if (ox * 0.72 < oy) {
              const push = (dx >= 0 ? ox : -ox) * SEP_RATE;
              a.ox += push * wa; a.sx += push * wa;
              b.ox -= push * wb; b.sx -= push * wb;
            } else {
              const push = (dy >= 0 ? oy : -oy) * SEP_RATE;
              a.oy += push * wa; a.sy += push * wa;
              b.oy -= push * wb; b.sy -= push * wb;
            }
          }
        }
      }
    }

    // --- 3. write -----------------------------------------------------------
    for (let i = 0; i < n; i++) {
      const it = live[i];
      const u = it.t / it.ttl;
      const rot = it.rot + it.spin * u * (1 - u) * 2;

      const qx = Math.round(it.sx), qy = Math.round(it.sy);
      const qs = Math.round(it.scale * 100) / 100;
      const qr = Math.round(rot * 10) / 10;
      const qa = Math.round(it.alpha * 100) / 100;

      // One string per moving number per frame is the irreducible cost of DOM
      // text in world space; the dirty check kills it the moment it settles.
      if (qx !== it.px || qy !== it.py || qs !== it.ps || qr !== it.pr) {
        it.px = qx; it.py = qy; it.ps = qs; it.pr = qr;
        it.el.style.transform =
          `translate3d(${qx}px,${qy}px,0) rotate(${qr}deg) scale(${qs}) translate(-50%,-50%)`;
      }
      if (qa !== it.pa) {
        it.pa = qa;
        it.el.style.opacity = qa;
      }
    }
  }

  clear() {
    for (let i = this.#live.length - 1; i >= 0; i--) {
      const it = this.#live[i];
      it.live = false;
      this.#free.push(it);
      this.#park(it);
    }
    this.#live.length = 0;
    for (let i = 0; i < this.#fans.length; i++) { this.#fans[i].target = null; this.#fans[i].at = -1e9; }
  }

  dispose() {
    this.#layer.remove();
    this.#items.length = 0;
    this.#free.length = 0;
    this.#live.length = 0;
  }
}
