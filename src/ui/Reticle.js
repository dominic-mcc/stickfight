import * as THREE from 'three';
import { h, clamp, clamp01, damp, setClass, setVar, oneShot, fire } from './dom.js';

const _p = new THREE.Vector3();

/* Reticle geometry, viewBox 0 0 100 100, centre (50,50).
   Authored once and stamped twice — first as a fat ink keyline, then as the
   cream artwork on top — because over sunlit dirt a blurred drop shadow turns
   into grey mud and the whole mark dissolves. */
/* Chevrons sit on the cardinals, arcs on the diagonals. Two consequences worth
   the arithmetic: the mark stays four-fold symmetric so the 45° lock rotation
   swaps their positions instead of unbalancing the composition, and — crucially
   — the apex angle is 57°, not 90°. A 90° corner reads as a bracket, and the
   HUD already has a bracket: the target marker. Two elements with the same
   silhouette in the same frame is a legibility bug, not a style opinion. */
const CHEVRONS = `
  <path class="r-chev" d="M45.4 30.2L50 21.8L54.6 30.2"/>
  <path class="r-chev" d="M45.4 69.8L50 78.2L54.6 69.8"/>
  <path class="r-chev" d="M30.2 45.4L21.8 50L30.2 54.6"/>
  <path class="r-chev" d="M69.8 45.4L78.2 50L69.8 54.6"/>`;
const SHOULDERS = `
  <path class="r-sh" d="M65.9 24.56A30 30 0 0 1 75.44 34.1"/>
  <path class="r-sh" d="M75.44 65.9A30 30 0 0 1 65.9 75.44"/>
  <path class="r-sh" d="M34.1 75.44A30 30 0 0 1 24.56 65.9"/>
  <path class="r-sh" d="M24.56 34.1A30 30 0 0 1 34.1 24.56"/>`;
const CORE = `<path class="r-core" d="M50 45.4L54.6 50L50 54.6L45.4 50Z"/>`;
const SPOKES = `
  <path class="r-spoke" d="M59.2 40.8L67 33"/>
  <path class="r-spoke" d="M40.8 40.8L33 33"/>
  <path class="r-spoke" d="M59.2 59.2L67 67"/>
  <path class="r-spoke" d="M40.8 59.2L33 67"/>`;

/**
 * Centre reticle, hit confirm, and soft-lock target marker.
 *
 * The reticle is an aim *state* readout, not a gun sight. Four things move
 * independently and each one answers a different question:
 *
 *  - **Chevrons** breathe open when you swing and clamp shut on a soft lock —
 *    "am I committed, and do I have someone". Outward-pointing arrowheads rather
 *    than plain ticks so the mark has a direction and a silhouette; four bare
 *    lines and a dot is a debug crosshair, not a designed one.
 *  - **Shoulder arcs** on the diagonals fade up only on lock, so the acquired
 *    state is a *shape* change, not just a colour change. Colour alone fails
 *    against an orange monster on orange dirt.
 *  - **Core diamond** rotates with the body; at 45° on lock the whole mark reads
 *    as a diamond, at rest as a square cross.
 *  - **Spokes** are the hit confirm: four diagonal ticks that punch outward on
 *    the frame a blow lands, red and heavier on a kill. Without one, the centre
 *    of the screen — the one place the player is guaranteed to be looking — says
 *    nothing at the moment of contact.
 *
 * The target marker projects the locked monster's chest to screen space with
 * brackets that snap inward on acquire and a hairline health strip, so the
 * question "who am I about to hit and how close are they to dying" is answered
 * without moving your eyes off the action.
 */
export class Reticle {
  #ret; #retG; #tgt; #tgtG; #tgtHp; #tag;
  #acquireA; #hitA; #killA; #rangA; #tagA;
  #hitG;
  #spread = 1; #rot = 0; #alpha = 0.5; #lockMix = 0;
  #tAlpha = 0; #conv = 0;
  #last = null;
  #pr = { s: -1, r: -1, a: -1 };
  #pt = { x: -1e5, y: -1e5, s: -1, a: -1, hp: -1 };
  #w = 1; #h = 1;

  constructor(parent) {
    this.#ret = h(`
      <div class="ret">
        <svg viewBox="0 0 100 100" aria-hidden="true">
          <circle class="r-ring" cx="50" cy="50" r="27"></circle>
          <g class="r-body">
            <g class="r-ink">${CHEVRONS}${SHOULDERS}${CORE}</g>
            <g class="r-art">${CHEVRONS}${SHOULDERS}${CORE}</g>
          </g>
          <g class="r-hit">
            <g class="r-ink">${SPOKES}</g>
            <g class="r-art">${SPOKES}</g>
          </g>
        </svg>
      </div>`);
    parent.appendChild(this.#ret);
    this.#retG = this.#ret.querySelector('.r-body');
    this.#hitG = this.#ret.querySelector('.r-hit');

    // Callout chip under the mark. Only earned states get one — a tag that
    // fires on every ordinary event is chrome, not a reward.
    //
    // Deliberately not `.stk`: the outline clone is positioned at the padding
    // box origin, so on a padded chip it would sit up and left of the glyphs it
    // is supposed to be outlining. The ink chip is the contrast here.
    this.#tag = h('<div class="ret-tag">PERFECT</div>');
    parent.appendChild(this.#tag);

    this.#tgt = h(`
      <div class="tgt">
        <svg viewBox="0 0 100 100" aria-hidden="true">
          <g>
            <path class="t-br" d="M22 34 L22 22 L34 22"></path>
            <path class="t-br" d="M66 22 L78 22 L78 34"></path>
            <path class="t-br" d="M78 66 L78 78 L66 78"></path>
            <path class="t-br" d="M34 78 L22 78 L22 66"></path>
            <rect class="t-hp-bg" x="21" y="86" width="58" height="6" rx="1"></rect>
            <rect class="t-hp" x="22" y="87" width="56" height="4" rx="1"></rect>
          </g>
        </svg>
      </div>`);
    parent.appendChild(this.#tgt);
    this.#tgtG = this.#tgt.querySelector('g');
    this.#tgtHp = this.#tgt.querySelector('.t-hp');

    // A single ring ping on acquire: the "click" of the lock landing.
    this.#acquireA = oneShot(this.#ret.querySelector('.r-ring'), [
      { opacity: 0.9, transform: 'scale(0.6)' },
      { opacity: 0, transform: 'scale(1.5)' },
    ], { duration: 420, easing: 'cubic-bezier(0.16,0.84,0.24,1)' });

    // Two pre-built one-shots rather than one parameterised call: a 30-hit chain
    // replays them thirty times and allocates nothing.
    this.#hitA = oneShot(this.#hitG, [
      { opacity: 1, transform: 'scale(0.62)' },
      { opacity: 1, transform: 'scale(1.02)', offset: 0.3 },
      { opacity: 0, transform: 'scale(1.24)' },
    ], { duration: 260, easing: 'cubic-bezier(0.16,0.84,0.24,1)' });

    this.#killA = oneShot(this.#hitG, [
      { opacity: 1, transform: 'scale(0.55) rotate(0deg)' },
      { opacity: 1, transform: 'scale(1.22) rotate(9deg)', offset: 0.26 },
      { opacity: 0, transform: 'scale(1.7) rotate(16deg)' },
    ], { duration: 420, easing: 'cubic-bezier(0.16,0.84,0.24,1)' });

    // A blow that rings off armour is not a blow that landed, and the HUD must
    // not claim it did. Same spokes, steel instead of cream, and the motion is
    // a *rebound* — out hard, then snapped back in — so the shape of the
    // animation says "that came back at you" before the colour registers.
    this.#rangA = oneShot(this.#hitG, [
      { opacity: 1, transform: 'scale(0.7) rotate(0deg)' },
      { opacity: 1, transform: 'scale(1.18) rotate(-6deg)', offset: 0.2 },
      { opacity: 1, transform: 'scale(0.82) rotate(3deg)', offset: 0.55 },
      { opacity: 0, transform: 'scale(0.92) rotate(0deg)' },
    ], { duration: 340, easing: 'cubic-bezier(0.16,0.84,0.24,1)' });

    this.#tagA = oneShot(this.#tag, [
      { opacity: 0, transform: 'translate(-50%,0) skewX(-10deg) scale(0.4)' },
      { opacity: 1, transform: 'translate(-50%,0) skewX(-10deg) scale(1.12)', offset: 0.18 },
      { opacity: 1, transform: 'translate(-50%,0) skewX(-10deg) scale(1)', offset: 0.34 },
      { opacity: 1, transform: 'translate(-50%,-0.6vmin) skewX(-10deg) scale(1)', offset: 0.7 },
      { opacity: 0, transform: 'translate(-50%,-2.2vmin) skewX(-10deg) scale(0.94)' },
    ], { duration: 760, easing: 'cubic-bezier(0.16,0.84,0.24,1)' });

    this.resize();
  }

  resize() { this.#w = innerWidth; this.#h = innerHeight; }

  /**
   * Every confirm drives the same spoke group, and the animations are ranked by
   * creation order — the newest one created wins any overlap. So each entry
   * point has to cancel *all* the others, or a kill still in flight silently
   * eats the next hit's confirm.
   */
  #stop(except) {
    if (except !== this.#hitA) this.#hitA.cancel();
    if (except !== this.#killA) this.#killA.cancel();
    if (except !== this.#rangA) this.#rangA.cancel();
  }

  /** A blow landed on someone. Fires on the same frame combat resolves it. */
  confirm(heavy) {
    setClass(this.#hitG, 'kill', false);
    setClass(this.#hitG, 'rang', false);
    setClass(this.#hitG, 'heavy', !!heavy);
    this.#stop(this.#hitA);
    fire(this.#hitA);
  }

  /** The blow finished someone. Louder, red, and it outranks a plain confirm. */
  confirmKill() {
    setClass(this.#hitG, 'heavy', false);
    setClass(this.#hitG, 'rang', false);
    setClass(this.#hitG, 'kill', true);
    this.#stop(this.#killA);
    fire(this.#killA);
  }

  /**
   * The blow rang off armour. The baron soaks every light hit, and until now
   * the HUD gave that exactly the same cream flash as a clean connect — the
   * centre of the screen was lying about the one enemy whose whole design is
   * "stop mashing light". Steel spokes that rebound instead of punching out.
   */
  confirmDeflect() {
    setClass(this.#hitG, 'heavy', false);
    setClass(this.#hitG, 'kill', false);
    setClass(this.#hitG, 'rang', true);
    this.#stop(this.#rangA);
    fire(this.#rangA);
  }

  /**
   * The player dodged it outright. `perfect` is combat's own i-frame window, so
   * the callout is only spent on timing the player actually earned.
   */
  parry(perfect) {
    fire(this.#acquireA);
    if (!perfect) return;
    fire(this.#tagA);
  }

  /**
   * @param {number} dt seconds
   * @param {object} camSys camera subsystem (may be undefined)
   * @param {object} camera THREE camera
   * @param {object} player combat player (may be undefined)
   */
  update(dt, camSys, camera, player) {
    const target = camSys?.target ?? null;
    const locked = !!target && !!target.alive;

    if (target !== this.#last) {
      if (locked) { fire(this.#acquireA); this.#conv = 0; }
      this.#last = target;
    }

    // ---- centre reticle ----------------------------------------------------
    const attacking = player?.state === 'attack';
    const speed = player?.speed01 ?? 0;
    const spreadT = attacking ? 1.62 : locked ? 0.82 : 1 + speed * 0.16;
    const rotT = locked ? 45 : 0;
    // Idle sits higher than it used to: against bright ground 0.58 was a ghost.
    const alphaT = attacking ? 1 : locked ? 0.97 : 0.72;

    // Opening is faster than closing: the swing must register instantly, the
    // recovery should feel like the reticle settling back down.
    this.#spread = damp(this.#spread, spreadT, spreadT > this.#spread ? 26 : 11, dt);
    this.#rot = damp(this.#rot, rotT, 13, dt);
    this.#alpha = damp(this.#alpha, alphaT, 12, dt);
    // Shoulders ride their own slower curve so the acquire reads as two beats —
    // chevrons clamp, then the arcs bloom in behind them.
    this.#lockMix = damp(this.#lockMix, locked ? 1 : 0, locked ? 9 : 14, dt);

    const qs = Math.round(this.#spread * 100) / 100;
    const qr = Math.round(this.#rot * 10) / 10;
    const qa = Math.round(this.#alpha * 100) / 100;
    if (qs !== this.#pr.s || qr !== this.#pr.r) {
      this.#pr.s = qs; this.#pr.r = qr;
      this.#retG.style.transform = `rotate(${qr}deg) scale(${qs})`;
    }
    if (qa !== this.#pr.a) { this.#pr.a = qa; this.#ret.style.opacity = qa; }
    setVar(this.#ret, '--lock', this.#lockMix, 0.02);
    setClass(this.#ret, 'lock', locked);

    // ---- projected target marker ------------------------------------------
    this.#tAlpha = damp(this.#tAlpha, locked ? 1 : 0, locked ? 16 : 9, dt);
    if (this.#tAlpha < 0.01 && !locked) {
      if (this.#pt.a !== 0) { this.#pt.a = 0; this.#tgt.style.opacity = '0'; }
      return;
    }

    const src = target?.pos ?? target?.root?.position;
    if (!src || !camera) return;

    // Aim for the chest, not the origin: monster roots sit on the floor.
    const lift = (target.radius ?? 0.5) * 1.6 + 0.5;
    _p.set(src.x, src.y + lift, src.z);
    const dist = camera.position.distanceTo(_p);
    _p.project(camera);

    let a = this.#tAlpha;
    if (_p.z > 1) a = 0;

    this.#conv = damp(this.#conv, 1, 15, dt);
    const scale = clamp(9.5 / Math.max(1.5, dist), 0.42, 1.5) * (1 + (1 - this.#conv) * 0.7);

    const x = Math.round((_p.x * 0.5 + 0.5) * this.#w);
    const y = Math.round((-_p.y * 0.5 + 0.5) * this.#h);
    const qsc = Math.round(scale * 100) / 100;
    const qal = Math.round(clamp01(a) * 100) / 100;

    if (x !== this.#pt.x || y !== this.#pt.y) {
      this.#pt.x = x; this.#pt.y = y;
      this.#tgt.style.transform = `translate3d(${x}px,${y}px,0)`;
    }
    if (qsc !== this.#pt.s) {
      this.#pt.s = qsc;
      this.#tgtG.style.transform = `scale(${qsc})`;
    }
    if (qal !== this.#pt.a) { this.#pt.a = qal; this.#tgt.style.opacity = qal; }

    const hp = target.maxHealth > 0 ? clamp01(target.health / target.maxHealth) : 1;
    const qhp = Math.round(hp * 100) / 100;
    if (qhp !== this.#pt.hp) {
      this.#pt.hp = qhp;
      this.#tgtHp.style.transform = `scaleX(${qhp})`;
    }
  }

  dispose() { this.#ret.remove(); this.#tgt.remove(); this.#tag.remove(); }
}
