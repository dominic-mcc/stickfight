import * as THREE from 'three';
import { EV } from '../core/events.js';
import { VFX } from './vfxConfig.js';
import { buildVFXTextures } from './textures.js';
import { ParticleField } from './ParticleField.js';
import { Gibs } from './Gibs.js';
import { ImpactWords } from './ImpactWords.js';
import { Decals } from './Decals.js';
import { DamageIndicators } from './DamageIndicators.js';
import { SpeedLines } from './SpeedLines.js';
import { SwingTrail } from './SwingTrail.js';

/* Module-scope scratch. Nothing in update/fixedUpdate may allocate (§7), and
 * every helper below borrows from here rather than taking a Vector3 argument. */
const _p = new THREE.Vector3();
const _n = new THREE.Vector3();
const _d = new THREE.Vector3();
const _t = new THREE.Vector3();
const _u = new THREE.Vector3();
const _w = new THREE.Vector3();
const _foot = new THREE.Vector3();
const _col = new THREE.Color();
// Separate from _col on purpose: emitSparks() uses _col as its per-particle
// scratch, so a caller-supplied tint must not live in the same object.
const _tint = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

// Word pools, chosen by how hard the hit was. K.O. is reserved for kills.
const WORDS_LIGHT = [0, 1, 2, 5, 6, 9];      // POW BONK WHACK KRAK BOP DONK
const WORDS_HEAVY = [8, 3, 4, 10];           // KAPOW THWACK SMACK WHUMP
const WORD_KO = 11;

/**
 * All particles, trails, impacts, decals and screen cues.
 *
 * Architecture, in one line: **one draw call per category, all of it pooled and
 * sized at init.** Nothing here creates an Object3D per particle, and nothing
 * allocates after `init()` resolves.
 *
 * Categories split two ways. Anything whose entire life is a closed-form curve
 * (sparks, dust, flashes, slashes, rings) lives in a ParticleField and is
 * simulated on the GPU from a birth timestamp — the CPU writes each instance
 * once. Anything that needs real per-frame state (gibs bouncing off the floor,
 * word pop curves, decal fades, arcs tracking the player) lives in a SpriteField
 * and is stepped on the CPU into pre-allocated buffers.
 *
 * The clock everything reads is `ctx.clock.elapsed`, which is scaled by hitstop.
 * That is deliberate: when combat freezes the frame, the sparks freeze with it,
 * and the whole impact lands as one punch instead of the world stopping while
 * the VFX carry on.
 */
export class VFXSystem {
  static name = 'vfx';

  #unsubs = [];
  #now = 0;
  #stepPhase = 0;
  #stepFoot = 0;
  #lastWordAt = -10;
  #trailTimer = 0;
  #wispAccum = 0;
  #arcFired = false;
  #lastHaloAt = -10;
  #landStates = new Map();   // monster -> { vy, air } — created on first sight only
  #ready = false;
  // Screen band currently reserved by the HUD, as an NDC top limit for impact
  // words (null = nothing reserved). Driven by ui's published `announceBand`;
  // `#bannerUntil` is only the fallback for a ui build that doesn't publish one.
  #bandNdc = null;
  #bandFreedAt = -1;
  #bannerUntil = -1;

  async init(ctx) {
    this.ctx = ctx;
    this.rng = ctx.rng;
    this.scene = ctx.scene;

    // Merge any debug-panel overrides. Config.js is core-owned, so vfx knobs
    // live in vfxConfig and this is the escape hatch.
    const over = ctx.config?.vfx;
    if (over) {
      if (over.trail) Object.assign(VFX.trail, over.trail);
      if (over.capacity) Object.assign(VFX.capacity, over.capacity);
      if (typeof over.wordCooldown === 'number') VFX.wordCooldown = over.wordCooldown;
      if (typeof over.decalFade === 'number') VFX.decalFade = over.decalFade;
    }

    this.tex = buildVFXTextures();
    const cap = VFX.capacity;
    const I = VFX.intensity;

    /* --- analytic GPU fields ------------------------------------------- */

    this.sparks = new ParticleField({
      capacity: cap.sparks,
      map: this.tex.spark,
      mode: 'stretch',
      fadeIn: 0.015,
      fadeOut: 0.46,
      intensity: I.spark,
      stretch: 0.026,       // metres of half-streak per m/s of view-space speed
      stretchMax: 0.42,     // …and never longer than an 84cm dash, whatever the speed
      // Sparks are struck white-hot and cool to ember. Doing the ramp on the GPU
      // means one burst shows the whole temperature range at once, which is what
      // separates a spark shower from orange confetti.
      tail: new THREE.Color(VFX.palette.sparkTail),
      tailPow: 1.15,
      renderOrder: 6,
      name: 'sparks',
    });

    this.dust = new ParticleField({
      capacity: cap.dust,
      map: this.tex.dust,
      mode: 'billboard',
      sizeCurve: 'swell',
      additive: false,
      fadeIn: 0.14,
      fadeOut: 0.30,
      intensity: I.dust,
      renderOrder: 2,
      name: 'dust',
    });

    this.flash = new ParticleField({
      capacity: cap.flash,
      map: this.tex.flare,
      mode: 'billboard',
      sizeCurve: 'pop',
      fadeIn: 0.03,
      // 0.16 meant the burst began dying at a *sixth* of its life: by the time
      // the star had finished opening it was already at a third alpha, so a
      // light hit produced a shape nobody ever saw at full strength. It still
      // ends abruptly — the whole thing is under a tenth of a second — but it
      // now holds long enough to register as a burst rather than a glint.
      fadeOut: 0.44,
      intensity: I.flash,
      renderOrder: 8,
      name: 'flash',
    });

    this.slashes = new ParticleField({
      capacity: cap.slash,
      map: this.tex.slash,
      mode: 'axis',
      sizeCurve: 'easeOut',
      fadeIn: 0.05,
      fadeOut: 0.24,
      intensity: I.slash,
      renderOrder: 7,
      name: 'slash',
    });

    this.rings = new ParticleField({
      capacity: cap.rings,
      map: this.tex.ring,
      mode: 'plane',
      sizeCurve: 'easeOut',
      fadeIn: 0.04,
      fadeOut: 0.14,
      intensity: I.ring,
      renderOrder: 5,
      name: 'rings',
    });

    this.fields = [this.dust, this.rings, this.slashes, this.sparks, this.flash];
    for (const f of this.fields) this.scene.add(f.mesh);

    /* --- CPU-simulated sprite systems ---------------------------------- */

    this.gibs = new Gibs(this.scene, this.tex.gib, this.tex.gibGrid, cap.gibs);
    this.words = new ImpactWords(this.scene, this.tex.word, this.tex.wordGrid, cap.words);
    this.decals = new Decals(this.scene, this.tex.scuff, cap.decals);
    this.indicators = new DamageIndicators(this.scene, this.tex.arc, cap.indicators);
    this.speedLines = new SpeedLines(this.scene);
    this.trail = new SwingTrail(this.scene);

    // A bouncing gib kicks up its own little puff — the detail that makes the
    // debris feel like it's landing on a floor rather than in front of one.
    this.gibs.onBounce = (x, y, z, impact) => {
      if (this.rng.chance(0.55)) {
        this.emitDust(x, y + 0.02, z, 1, 0.1, 0.5 + impact * 0.05, 0.16, 0.28);
      }
    };

    /* --- palette (linearized once by Color's constructor) --------------- */

    this.c = {
      sparkHot: new THREE.Color(VFX.palette.sparkHot),
      sparkWarm: new THREE.Color(VFX.palette.sparkWarm),
      sparkCool: new THREE.Color(VFX.palette.sparkCool),
      sparkIce: new THREE.Color(VFX.palette.sparkIce),
      ringIce: new THREE.Color(VFX.palette.ringIce),
      wind: new THREE.Color(VFX.palette.trailB),
      flash: new THREE.Color(VFX.palette.flash),
      flashHeavy: new THREE.Color(VFX.palette.flashHeavy),
      slash: new THREE.Color(VFX.palette.slash),
      slashEdge: new THREE.Color(VFX.palette.slashEdge),
      ringWarm: new THREE.Color(VFX.palette.ringWarm),
      ringCool: new THREE.Color(VFX.palette.ringCool),
      dust: new THREE.Color(VFX.palette.dust),
      dustDark: new THREE.Color(VFX.palette.dustDark),
      damage: new THREE.Color(VFX.palette.damage),
    };

    this.#subscribe(ctx.events);
    this.#ready = true;
  }

  /* ===================================================================== */
  /* Events                                                                */
  /* ===================================================================== */

  #subscribe(events) {
    const on = (type, fn) => this.#unsubs.push(events.on(type, fn));

    on(EV.HIT, (e) => this.#onHit(e));
    on(EV.KILL, (e) => this.#onKill(e));
    on(EV.DEFLECT, (e) => this.#onDeflect(e));
    on(EV.IMPACT, (e) => this.#onImpact(e));
    on(EV.BURST, (e) => this.#onBurst(e));
    on(EV.ATTACK, (e) => this.#onAttack(e));
    on(EV.DODGE, (e) => this.#onDodge(e));
    on(EV.PLAYER_DAMAGED, (e) => this.#onPlayerDamaged(e));
    on(EV.PLAYER_DIED, () => this.#onPlayerDied());
    on(EV.WAVE_START, () => this.#bannerUp());
    on(EV.WAVE_CLEAR, () => {
      this.speedLines?.pulse(0.35, 0.2, true);
      this.#bannerUp();
    });
  }

  /** A wave announcement just fired; arm the fallback reserve window. */
  #bannerUp() {
    // performance.now(), not the scaled clock: the banner is a DOM animation on
    // real time, and a hitstop must not shorten the window we reserve for it.
    this.#bannerUntil = VFX.wordSafe.bannerHold
      + (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
  }

  /**
   * The NDC top limit impact words must stay under this frame, or null.
   *
   * `ui` publishes `announceBand = { active, top, bottom }` in normalised
   * viewport Y whenever it claims the upper-centre band for an announcement,
   * which is a measured rectangle rather than a number either of us guessed —
   * so the reserve is exactly the slab, and it tracks any future change to the
   * banner's layout without this file being touched.
   *
   * The band is held for a beat past its release because ui stands the banner
   * down with a 0.22s transition and holds the cut through the entrance, so
   * "released" and "gone" are not the same frame.
   */
  #hudBand(ctx) {
    const now = (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
    const band = ctx.get('ui')?.announceBand;

    if (band === undefined) {
      // No contract on this ui build: fall back to the timed reserve.
      return now < this.#bannerUntil ? VFX.wordSafe.bannerFallback : null;
    }

    if (band && band.active) {
      // Normalised viewport Y is top-down; NDC is bottom-up.
      this.#bandNdc = 1 - 2 * band.bottom;
      this.#bandFreedAt = -1;
      return this.#bandNdc;
    }

    if (this.#bandNdc === null) return null;
    if (this.#bandFreedAt < 0) this.#bandFreedAt = now;
    if (now - this.#bandFreedAt > VFX.wordSafe.releaseHold) {
      this.#bandNdc = null;
      return null;
    }
    return this.#bandNdc;
  }

  #onHit(e) {
    if (!this.#ready || !e) return;
    this.#vec(e.point, _p, 0, 1.1, 0);
    this.#vec(e.normal, _n, 0, 1, 0);
    if (_n.lengthSq() < 1e-6) _n.set(0, 1, 0); else _n.normalize();
    this.#vec(e.dir, _d, _n.x, _n.y, _n.z);
    if (_d.lengthSq() < 1e-6) _d.copy(_n); else _d.normalize();

    /* Push the whole burst downrange, off the attacker and onto the thing that
     * was struck.
     *
     * `combat` reports the contact point on the *near* face of the target — which
     * at this game's 1.4m engagement range is roughly a stick's length in front
     * of the player's chest, i.e. directly on top of his silhouette. Every
     * capture of a real connect shows the consequence: the burst is centred on
     * the player, and the bloom halo around it renders him as a white cut-out
     * from hat to shoes while the monster sits outside the light entirely. That
     * is backwards — the light belongs on what was hit.
     *
     * 30cm is enough to clear him and small enough that the effect still reads
     * as being at the contact rather than inside the monster. */
    const pl = this.ctx.get('combat')?.player?.pos;
    if (pl) {
      _u.set(_p.x - pl.x, 0, _p.z - pl.z);
      const away = _u.length();
      if (away > 0.05) {
        _u.multiplyScalar(0.30 / away);
        _p.x += _u.x;
        _p.z += _u.z;
      }
    }

    const heavy = !!e.heavy;
    const dmg = typeof e.damage === 'number' ? e.damage : (heavy ? 28 : 12);
    // Kept tight on purpose: the stick is 2m long, so an impact effect wider
    // than ~2.5m stops reading as a hit and starts reading as an explosion.
    const scale = Math.min(1.35, 0.72 + dmg / 62);

    this.impact(_p.x, _p.y, _p.z, _n.x, _n.y, _n.z, _d.x, _d.y, _d.z, scale, heavy);
    this.#flinch(e.target, _d.x, _d.z, heavy);

    // A lethal blow's word is K.O., and `combat:hit` says so up front (`killed`).
    // Printing a hit word here as well put two large stickers on the same point
    // a tenth of a second apart: measured against a staged kill, KAPOW! and
    // K.O.! landed on top of each other and neither was readable. The `stacked`
    // offset in #onKill was an attempt to fix that by moving them apart, and it
    // cannot work — the words are 1.2m tall and the whole burst is 2m across.
    // Not printing the first one is the fix.
    if (!e.killed && this.#now - this.#lastWordAt > VFX.wordCooldown) {
      this.#lastWordAt = this.#now;
      const list = heavy ? WORDS_HEAVY : WORDS_LIGHT;
      // Lifted clear of the burst: the word sits *above* the impact so both are
      // readable, instead of the sticker being pasted across the flash.
      // Delayed a couple of frames for the same reason the K.O. is: the word is
      // an LDR sprite sharing an HDR target with the burst star, and a sticker
      // that lands *inside* the flash is tone-mapped into it — captured at four
      // camera yaws, the top half of every heavy word came out white. Waiting
      // for the star to decay is also better timing. The delay is on the
      // punctuation only; the hit itself, its shake, its sound and its shower
      // are all still on the contact frame, so input-to-response is untouched.
      this.words.spawn(
        this.rng,
        _p.x + _d.x * 0.25, _p.y + 0.60, _p.z + _d.z * 0.25,
        heavy ? 1.26 : 1.0,
        list[this.rng.int(0, list.length - 1)],
        heavy ? 0.09 : 0.07
      );
    }

    // A light connect gets a screen cue too, just a short one. Previously only
    // heavies touched the frame edge, which is a large part of why a normal hit
    // read as something that happened to the monster rather than to the player
    // holding the stick. Kept brief enough that mashing does not strobe: pulse()
    // takes the max of the outstanding request, so a chain reads as one cue.
    this.speedLines.pulse(heavy ? 0.75 : 0.34, heavy ? 0.13 : 0.075, false);
  }

  #onKill(e) {
    if (!this.#ready || !e) return;
    this.#vec(e.point, _p, 0, 1.0, 0);
    if (e.target?.pos) { _p.x = e.target.pos.x; _p.z = e.target.pos.z; }
    this.#vec(e.dir, _d, 0, 0.4, -1);
    if (_d.lengthSq() < 1e-6) _d.set(0, 0.4, -1);
    _d.normalize();

    const q = this.#quality();
    const big = e.overkill ? 1.35 : 1;

    /* ## A kill is not another hit
     *
     * This used to open with a second full `impact()` at scale 1.3, heavy. The
     * killing blow emits `combat:hit` on the same frame, so `impact()` had
     * *already* run in full — contact core, the cut, the cross-cuts, the
     * shower, the crest, the corona, the aftershock — and this put a second
     * complete copy of all of it on the same frame at the same point, on top of
     * the two big kill rings below.
     *
     * Six ground rings and something over a hundred additive quads, at ring
     * intensity 3.1 and flash intensity 4.0, inside one bloom pass. Captured
     * against a real staged kill (harness `--script kill`) that is not a big
     * hit: it is a white frame. 7% of the pixels fully saturated, the player
     * erased inside a five-metre white disc — bloom fills the interior of a
     * bright annulus, so "several large rings" and "a solid disc" are the same
     * picture — and the K.O. sticker itself washed out to an unreadable pink
     * ghost by the bloom its own burst had produced. The one frame that should
     * be the most legible in the game was the only illegible one.
     *
     * So the kill is now authored as the *consequence* of a blow that already
     * landed. Nothing below repeats the contact: no second core, no second cut,
     * no second shower. What a kill adds over a hit is a pressure wave, debris,
     * confetti and a sticker — things a hit does not have — not more of the
     * same light.
     */

    // Layer one: the ground shockwave under the corpse, which is what actually
    // communicates "that thing is gone" at a glance. Two rings a beat apart,
    // both short: a single big slow ring is the hula-hoop failure mode, two
    // quick staggered ones read as a pressure wave leaving the body.
    //
    // Alphas roughly halved from 0.85/0.35. At those values, and at this
    // radius, the pair did not read as two waves at all — bloom bridged the gap
    // and the whole footprint went to a flat white plate. A shockwave has to be
    // something you can see *through*.
    this.emitRing(_p.x, 0.04, _p.z, 0, 1, 0, 0.4, 3.4 * big, 0.20, this.c.ringWarm, 0.34);
    this.emitRing(_p.x, 0.045, _p.z, 0, 1, 0, 1.2 * big, 4.9 * big, 0.26, this.c.ringCool, 0.15, 0.05);
    this.emitDustRing(_p.x, _p.z, Math.round(18 * q * big), 3.1);

    /* One detonation star, and only if the killing hit did not already fire
     * one. The rate limiter is shared with `impact()` precisely so that a hit
     * and the kill it caused cannot both put a saturating star on the same
     * frame; whichever got there first owns the beat. A kill that arrives
     * without a preceding hit — drowning, a hazard, a finisher that skips the
     * hit event — still gets its own. */
    if (this.#now - this.#lastHaloAt > 0.06) {
      this.#lastHaloAt = this.#now;
      const i0 = this.flash.spawn(0.155, 0.030);
      this.flash.setPos(i0, _p.x, _p.y + 0.35, _p.z);
      // 1.42 × 0.80 alpha was the other half of the white-frame kill (the first
      // half was the field intensity). This path only runs when the killing blow
      // fired no star of its own, so it has to *be* the detonation — but a
      // detonation the eye can see through, not a plate.
      this.flash.setSize(i0, 0.36, 0.98 * big, this.rng.next() * 6.28, this.rng.gaussian(0, 1.4));
      const hot = this.c.flashHeavy;
      this.flash.setColor(i0, hot.r, hot.g, hot.b, 0.58);
    }

    // The cut that finished it, once — the *shape* a kill was missing once the
    // duplicated impact came out. One crescent, wide and brief, lying along the
    // blow rather than a second radial burst.
    const idx = this.slashes.spawn(0.17);
    this.slashes.setPos(idx, _p.x, _p.y + 0.25, _p.z);
    this.slashes.setVel(idx, _d.x * 0.9, 0.6, _d.z * 0.9);
    this.slashes.setSize(idx, 0.26 * big, 0.56 * big, 0, 0);
    this.slashes.setOrient(idx, _d.x, _d.y, _d.z, 4.8);
    this.slashes.setColor(idx, this.c.slash.r, this.c.slash.g, this.c.slash.b, 0.9);

    // Layer three: comedy debris.
    this.gibs.burst(this.rng, _p.x, _p.y + 0.25, _p.z, _d.x, 0.6, _d.z,
      Math.round((20 + this.rng.int(0, 8)) * q * big), big);

    // Confetti sparks — cooler and slower than impact sparks so they read as a
    // separate, celebratory layer instead of thickening the first one.
    // 26 → 15. The killing blow's own shower is already in the air on this
    // frame; confetti is a second, cooler, slower population layered over it,
    // and past about fifteen it stops reading as a separate layer and just
    // thickens the first one into a solid ball of light.
    this.emitSparks(_p.x, _p.y + 0.3, _p.z, 0, 1, 0, 0, 1, 0,
      Math.round(15 * q * big), 2.2, 7.0, this.c.sparkCool, this.c.sparkHot, 1.25, 1.9);
    // …and a slow ember fall, so the beat *after* the kill is not empty air.
    this.#emitEmbers(_p.x, _p.y + 0.5, _p.z, Math.round(11 * q * big), 1.3);

    this.decals.spawn(this.rng, _p.x, _p.z, 1.15 * big, 0.9);

    // The killing blow usually emits HIT immediately before KILL, so a word may
    // already be climbing off this exact point. Stack the K.O. above it instead
    // of printing two stickers on top of each other.
    const stacked = this.#now - this.#lastWordAt < 0.09 ? 0.72 : 0;
    // 1.3 put a three-metre sticker across a third of the frame. A K.O. should
    // be the biggest word in the game and still leave the kill visible under it.
    //
    // Delayed by 130ms, which is both a rendering fix and a comedy fix. The
    // word is an LDR sprite drawn into the same HDR target the burst blooms
    // out of; land it on the contact frame and the tonemapper resolves the
    // difference between a red sticker and the white behind it to almost
    // nothing — measured against a real kill, the K.O. arrived as a
    // transparent pink outline nobody could read. Waiting for the flash to
    // decay costs nothing and is better timing anyway: bang, *then* punchline.
    this.words.spawn(this.rng, _p.x, _p.y + 1.05 + stacked, _p.z, 1.0 * big, WORD_KO, 0.13);
    this.#lastWordAt = this.#now;

    this.speedLines.pulse(0.9, 0.2, false);
  }

  #onDeflect(e) {
    if (!this.#ready || !e) return;
    this.#vec(e.point, _p, 0, 1.1, 0);
    this.#vec(e.normal, _n, 0, 1, 0);
    if (_n.lengthSq() < 1e-6) _n.set(0, 1, 0); else _n.normalize();

    const q = this.#quality();
    this.emitFlash(_p.x, _p.y, _p.z, 0.30, 0.05, this.c.sparkCool, 1);
    this.emitSparks(_p.x, _p.y, _p.z, _n.x, _n.y, _n.z, _n.x, _n.y, _n.z,
      Math.round(24 * q), 6, 15, this.c.sparkCool, this.c.sparkHot, 0.9, 0.8);
    this.emitRing(_p.x, _p.y, _p.z, _n.x, _n.y, _n.z, 0.16, 0.95, 0.15, this.c.ringCool, 0.85);
  }

  /** Generic `vfx:impact` — used by world/ai for anything that isn't a combat hit. */
  #onImpact(e) {
    if (!this.#ready || !e) return;
    this.#vec(e.point, _p, 0, 0, 0);
    this.#vec(e.normal, _n, 0, 1, 0);
    if (_n.lengthSq() < 1e-6) _n.set(0, 1, 0); else _n.normalize();
    const scale = e.scale ?? 1;
    const tint = e.color ? _tint.set(e.color) : null;
    const q = this.#quality();

    switch (e.kind) {
      case 'land':
      case 'landing':
        this.emitDustRing(_p.x, _p.z, Math.round(12 * q * scale), 2.2 * scale);
        this.emitRing(_p.x, 0.03, _p.z, 0, 1, 0, 0.3, 1.7 * scale, 0.22, this.c.dust, 0.3);
        break;
      case 'step':
      case 'footstep':
        this.emitDust(_p.x, _p.y + 0.03, _p.z, Math.round(3 * q), 0.16, 0.7 * scale, 0.2 * scale, 0.3);
        break;
      case 'dust':
        this.emitDust(_p.x, _p.y, _p.z, Math.round(6 * q * scale), 0.3, 1.1 * scale, 0.3 * scale, 0.34);
        break;
      case 'scuff':
        this.decals.spawn(this.rng, _p.x, _p.z, 0.8 * scale, 0.7, e.color ?? null);
        break;
      case 'spark':
      case 'sparks':
        this.emitSparks(_p.x, _p.y, _p.z, _n.x, _n.y, _n.z, _n.x, _n.y, _n.z,
          Math.round(16 * q * scale), 4, 11,
          tint ?? this.c.sparkWarm, this.c.sparkHot, scale, 1);
        break;
      default:
        this.impact(_p.x, _p.y, _p.z, _n.x, _n.y, _n.z, _n.x, _n.y, _n.z, scale, false);
    }
  }

  /** Generic `vfx:burst`. */
  #onBurst(e) {
    if (!this.#ready || !e) return;
    this.#vec(e.position ?? e.point, _p, 0, 1, 0);
    const q = this.#quality();
    const count = Math.round((e.count ?? 18) * q);

    switch (e.kind) {
      case 'dust':
        this.emitDust(_p.x, _p.y, _p.z, count, 0.35, 1.4, 0.34, 0.36);
        break;
      case 'confetti':
        this.gibs.burst(this.rng, _p.x, _p.y, _p.z, 0, 1, 0, count, 0.85);
        break;
      case 'flash':
        // 1.1 here became a 3.4m star once emitFlash's 1.55 size ramp was
        // applied; the burst star is a shape, and a shape that big is a wall.
        this.emitFlash(_p.x, _p.y, _p.z, 0.6, 0.085, this.c.flash, 1);
        break;
      case 'ring':
        this.emitRing(_p.x, _p.y, _p.z, 0, 1, 0, 0.3, 2.0, 0.22, this.c.ringWarm, 0.8);
        break;
      default:
        this.emitSparks(_p.x, _p.y, _p.z, 0, 1, 0, 0, 1, 0,
          count, 3.5, 10, this.c.sparkWarm, this.c.sparkHot, 1, 1);
    }
  }

  #onAttack(e) {
    if (!this.#ready) return;
    const heavy = !!e?.heavy;
    this.trail.begin(heavy);
    this.#arcFired = false;
    // Fallback lifetime: if combat never leaves the attack state the ribbon must
    // still stop, or a stuck state leaves a permanent smear in the air.
    this.#trailTimer = heavy ? 0.62 : 0.42;

    const player = this.ctx.get('combat')?.player;
    if (player?.pos) {
      // Anticipation puff at the feet: the wind-up needs a tell of its own.
      this.emitDust(player.pos.x, 0.04, player.pos.z, heavy ? 4 : 2, 0.28, 0.7, 0.24, 0.22);
    }
    if (heavy) this.speedLines.pulse(0.28, 0.1, false);
  }

  #onDodge(e) {
    if (!this.#ready) return;
    const player = this.ctx.get('combat')?.player;
    this.#vec(e?.dir, _d, 0, 0, -1);
    if (_d.lengthSq() < 1e-6) _d.set(0, 0, -1);
    _d.normalize();

    const x = player?.pos?.x ?? 0;
    const z = player?.pos?.z ?? 0;
    const q = this.#quality();

    // Dust kicks *backwards* out of the roll — the direction is what makes it
    // read as push-off rather than a puff that happens to be nearby.
    for (let i = 0; i < Math.round(11 * q); i++) {
      const px = x - _d.x * 0.22 + this.rng.gaussian(0, 0.16);
      const pz = z - _d.z * 0.22 + this.rng.gaussian(0, 0.16);
      const i2 = this.dust.spawn(0.62 + this.rng.next() * 0.5);
      this.dust.setPos(i2, px, 0.05 + this.rng.next() * 0.1, pz);
      this.dust.setVel(i2,
        -_d.x * (1.6 + this.rng.next() * 1.9) + this.rng.gaussian(0, 0.5),
        0.5 + this.rng.next() * 0.7,
        -_d.z * (1.6 + this.rng.next() * 1.9) + this.rng.gaussian(0, 0.5));
      this.dust.setAcc(i2, 0, 0.28, 0, 3.3);
      this.dust.setSize(i2, 0.22, 0.95 + this.rng.next() * 0.4,
        this.rng.next() * 6.28, this.rng.gaussian(0, 0.7));
      _col.copy(this.c.dust).lerp(this.c.dustDark, this.rng.next() * 0.6);
      this.dust.setColor(i2, _col.r, _col.g, _col.b, 0.36);
    }

    this.emitRing(x, 0.03, z, 0, 1, 0, 0.35, 1.5, 0.20, this.c.dust, 0.3);
    this.decals.spawn(this.rng, x - _d.x * 0.2, z - _d.z * 0.2, 0.75, 0.4);
    this.speedLines.pulse(0.62, 0.16, true);
  }

  #onPlayerDamaged(e) {
    if (!this.#ready) return;
    const player = this.ctx.get('combat')?.player;
    const px = player?.pos?.x ?? 0;
    const pz = player?.pos?.z ?? 0;
    const py = (player?.pos?.y ?? 0) + 1.05;

    // Work out where it came from; `from` may be a monster, a Vector3, or absent.
    let sx = px, sz = pz - 1;
    const from = e?.from;
    if (from?.pos) { sx = from.pos.x; sz = from.pos.z; }
    else if (from?.isVector3) { sx = from.x; sz = from.z; }
    else if (from?.root?.position) { sx = from.root.position.x; sz = from.root.position.z; }

    let dx = sx - px, dz = sz - pz;
    if (Math.abs(dx) < 1e-4 && Math.abs(dz) < 1e-4) { dx = 0; dz = -1; }

    const strength = Math.min(1, (e?.amount ?? 10) / 25);
    this.indicators.spawn(dx, dz, strength);

    const inv = 1 / (Math.hypot(dx, dz) || 1);
    this.emitSparks(px + dx * inv * 0.35, py, pz + dz * inv * 0.35,
      -dx * inv, 0.35, -dz * inv, -dx * inv, 0.35, -dz * inv,
      Math.round(16 * this.#quality()), 3.5, 9,
      this.c.damage, this.c.sparkHot, 0.85, 0.8);
    this.emitFlash(px + dx * inv * 0.3, py, pz + dz * inv * 0.3, 0.42, 0.06, this.c.damage, 1);
    this.speedLines.pulse(0.5 + strength * 0.4, 0.18, false);
  }

  #onPlayerDied() {
    if (!this.#ready) return;
    const player = this.ctx.get('combat')?.player;
    const x = player?.pos?.x ?? 0;
    const z = player?.pos?.z ?? 0;
    this.emitDustRing(x, z, Math.round(20 * this.#quality()), 3.0);
    this.emitRing(x, 0.04, z, 0, 1, 0, 0.4, 3.2, 0.32, this.c.damage, 0.7);
    this.gibs.burst(this.rng, x, 1.0, z, 0, 1, 0, Math.round(10 * this.#quality()), 0.7);
    this.speedLines.pulse(1.0, 0.5, false);
  }

  /* ===================================================================== */
  /* Public emitters — other subsystems may call these directly            */
  /* ===================================================================== */

  /**
   * The full layered impact.
   *
   * ## What was wrong, and the shape of the fix
   *
   * Every layer used to be born on the contact frame. Measured against real
   * staged hits (`--script impact`), the whole event was over in about 60ms: one
   * bright frame, then a floating word above an empty patch of dirt. Two things
   * follow from that and both are fatal. A hit with no *tail* cannot feel heavy,
   * because weight in animation is entirely about what happens after the
   * contact; and a hit whose layers all arrive simultaneously has no internal
   * structure, so however many effects are stacked on it the eye reads exactly
   * one thing — "it went white".
   *
   * So the impact is now authored as a **sequence of beats** rather than a
   * simultaneous dump, using ParticleField's delayed birth (free: the shader
   * already hides negative ages, so a delayed particle costs nothing extra).
   *
   *   0 ms   contact core, spark shower, shrapnel fan, grit, the cut
   *  18 ms   cool corona hugging the contact
   *  22 ms   the burst star opens
   *  38 ms   cross-cuts open across the first stroke
   *  62 ms   cool aftershock wave leaves the ground
   *  78 ms   dust blooms up through it
   *  .1–.7s  embers and cinders fall out of the air
   *
   * The punch is still ~60ms. What changed is that there is now something
   * legible at every moment out to about 400ms, and each beat is a different
   * *shape* from the one before it.
   *
   * ## Colour
   *
   * The second half of the fix is chromatic. This arena is amber dirt under a
   * warm key with warm torches; an amber burst on it is a brightness change.
   * Roughly a quarter of the shower is therefore struck ice-blue, the corona and
   * the aftershock are cool, and the cross-cuts take the cyan edge — all of it
   * thin and fast, so the impact stays a hit rather than becoming a spell.
   */
  impact(px, py, pz, nx, ny, nz, dx, dy, dz, scale = 1, heavy = false) {
    if (!this.#ready) return;
    const q = this.#quality();
    const s = scale * (heavy ? 1.22 : 1);

    /* Build the two axes every layer below is oriented against, once.
     * `_t` — the swing direction projected into the surface plane. Everything
     *        that should look like it was *dragged along the blow* uses this.
     * `_n` — the surface normal, for anything that should look like it was
     *        pushed *out of* the surface. */
    _n.set(nx, ny, nz);
    _t.set(dx, dy, dz);
    _t.addScaledVector(_n, -_t.dot(_n));
    if (_t.lengthSq() < 1e-5) _t.crossVectors(_n, UP);
    if (_t.lengthSq() < 1e-5) _t.set(1, 0, 0);
    _t.normalize();

    /* --- BEAT 0 (contact frame) ---------------------------------------- */

    /* 1a. Contact core: tiny, white, two or three frames. This is the frame the
     * hit lands on, and it must be per-hit (never rate-limited) or a multi-target
     * sweep loses its beats. */
    // Size saturates: a kill passes scale 1.3 into an already-heavy impact, and
    // letting that multiply straight through produced a two-metre white disc.
    // Cap down from 1.4. Only heavies and kills ever reach it — a light connect
    // computes s = 0.91 and is untouched — and a kill is exactly the case that
    // reaches it while *also* stacking the kill's own confetti, embers, debris
    // and two ground waves onto the same frame. Verified against a staged kill
    // with every vfx mesh hidden: the frame is 1.3% above 0.85 luminance with
    // the effects off and was 16.7% with them on, so none of that whiteout was
    // anyone else's to fix.
    const fs = Math.min(1.15, s);
    const hot = heavy ? this.c.flashHeavy : this.c.flash;

    // "Tiny" is the specification, and 0.50 × fs was 0.70m — which at the 1.5m
    // engagement range this game actually fights at is a white sphere the width
    // of the monster, held at alpha 1 and intensity 4.0 for the whole contact
    // frame. Bloom then turns it into a two-metre column standing exactly where
    // the player is. Measured on a staged heavy connect: 1.3% of the frame
    // saturated and mean luminance up 45%, with the player invisible inside it.
    // It only has to say *contact*, and a small hard white point says that
    // better than a large soft one — the large one says "explosion".
    const i1 = this.flash.spawn(heavy ? 0.052 : 0.042);
    this.flash.setPos(i1, px, py, pz);
    this.flash.setSize(i1, 0.08 * fs, 0.25 * fs, this.rng.next() * 6.28, 0);
    // 0.78 × the field's 2.4 is 1.87 in linear — still nearly three times the
    // composer's bloom threshold, so it is unambiguously a hot white point, but
    // no longer the brightest thing in the game by a factor of two.
    this.flash.setColor(i1, 1, 1, 1, 0.78);

    /* 1b. The cut itself — a crescent whose long axis lies in the surface plane
     * along the swing, so it hugs whatever was struck instead of hovering in
     * front of it. */
    const idx0 = this.slashes.spawn(heavy ? 0.155 : 0.128);
    this.slashes.setPos(idx0,
      px + _n.x * 0.05 + _t.x * this.rng.gaussian(0, 0.05),
      py + _n.y * 0.05 + _t.y * this.rng.gaussian(0, 0.05),
      pz + _n.z * 0.05 + _t.z * this.rng.gaussian(0, 0.05));
    this.slashes.setVel(idx0, _n.x * 0.8, _n.y * 0.8, _n.z * 0.8);
    // These are *widths*; the shader multiplies by the aspect to get length, so
    // this streak is 0.48m across and a shade over two metres long at full
    // scale — the size of the arc a 1.2m stick actually sweeps. The previous
    // build's numbers produced a six-metre crescent, which is a curtain across
    // the arena rather than a cut.
    this.slashes.setSize(idx0, 0.23 * s, 0.48 * s, 0, 0);
    this.slashes.setOrient(idx0, _t.x, _t.y, _t.z, 4.6);
    this.slashes.setColor(idx0, this.c.slash.r, this.c.slash.g, this.c.slash.b, 1);

    /* 1c. Ground crest. Fast and tight: this is the *front* of the wave, and a
     * shockwave you can still see two hundred milliseconds later is not one.
     * `size` is the quad's full edge length, so the radius is half of it —
     * roughly the footprint of the monster being struck, which is the right
     * scale for a stick. Anything past ~2.5m radius stops reading as a whack. */
    const groundNear = 1 - Math.min(1, Math.max(0, py - 0.4) / 2.4);
    if (groundNear > 0.05) {
      // Alpha down from 0.95. This is a 4m warm hoop on an amber floor: at
      // near-full opacity, and with bloom bridging its own annulus, it stopped
      // being the leading edge of a wave and became a plate of light under the
      // fight. The wave has to be something the ground shows through.
      this.emitRing(px, 0.035, pz, 0, 1, 0,
        0.34 * scale, (2.7 + (heavy ? 1.0 : 0)) * scale,
        heavy ? 0.20 : 0.17, this.c.ringWarm, 0.70 * groundNear);
    }

    /* 1d. Spark shower, in two temperatures.
     *
     * The warm population is the body of the burst. The ice population is
     * smaller, faster, shorter-lived and struck cold — it stays blue for the few
     * frames it is alive, then the field's ember ramp takes it warm. Both
     * populations are the same field and therefore the same draw call. */
    const warm = Math.round((heavy ? 46 : 34) * scale * q);
    this.emitSparks(px, py, pz, nx, ny, nz, dx, dy, dz, warm,
      heavy ? 7 : 5.5, heavy ? 21 : 16.5, this.c.sparkWarm, this.c.sparkHot, s, 1);
    const ice = Math.round((heavy ? 18 : 13) * scale * q);
    this.emitSparks(px, py, pz, nx, ny, nz, dx, dy, dz, ice,
      heavy ? 11 : 9, heavy ? 27 : 21, this.c.sparkIce, this.c.sparkHot, s * 0.8, 0.62);

    /* 1e. Shrapnel: a tight fan of very long, very fast streaks thrown straight
     * down the line of the swing.
     *
     * The radial shower says "energy was released here". It does not say which
     * way the stick was travelling, and direction is most of what makes a blow
     * read as a blow. Half a dozen near-parallel streaks running out along the
     * follow-through is the cheapest possible statement of "it went that way",
     * and it is the layer that turns a light connect from a sparkle into a hit. */
    this.#emitShrapnel(px, py, pz, _t.x, _t.y, _t.z, heavy ? 7 : 5, s);

    /* 1f. Debris grit: dark, slow, unlit motes thrown out with the sparks.
     * Sparks alone are all light and no matter, and the hit feels like a
     * lightbulb rather than a stick meeting a monster. */
    this.#emitGrit(px, py, pz, _t.x, _t.y, _t.z, Math.round((heavy ? 14 : 9) * q), s);

    /* --- BEAT 1 (+18ms): the cool corona hugging the contact -------------- */

    /* Lies in the surface plane rather than on the ground, so it hugs whatever
     * was struck. Cool, and much stronger than it used to be at 0.5 alpha: this
     * is the one ring the eye reads *against* the amber floor rather than on it.
     *
     * Radius pulled in from 1.7/2.4. Captured across four camera yaws, a heavy
     * connect put a 2.8m near-opaque blue annulus centred on the contact —
     * which, from any angle where the player stands behind the monster he is
     * hitting, is a disc large enough to contain a 1.8m man. It erased him.
     * The fix is size, not opacity: this ring's job is to *hug what was
     * struck*, and a monster is a metre across, so a ring that is is doing its
     * job. Keeping the alpha is what keeps the cool accent. */
    this.emitRing(px + nx * 0.04, py + ny * 0.04, pz + nz * 0.04,
      nx, ny, nz, 0.20 * scale, (1.18 + (heavy ? 0.46 : 0)) * scale,
      heavy ? 0.16 : 0.13, this.c.ringCool, 0.78, 0.018);

    /* --- BEAT 2 (+22ms): the burst star opens ----------------------------- */

    /* The classic mistake here is a bright soft sprite. At an emissive intensity
     * high enough to bloom, a soft sprite is a featureless white circle — every
     * pixel saturates, the eye gets no shape and no scale, and on a heavy hit it
     * swallows the monster it was meant to punctuate. So the energy goes into
     * silhouette instead (see makeFlare): a small blazing core inside a crown of
     * tapered rays.
     *
     * It also arrives *after* the contact core rather than with it. Two frames
     * of separation is the difference between "contact, then detonation" and one
     * undifferentiated white lump, and it costs nothing.
     *
     * Rate-limited, and that limit is load-bearing: a combo sweeping three
     * monsters fires three impacts on the same frame, and three additive stars
     * at bloom-punching intensity stack into a whiteout. */
    if (this.#now - this.#lastHaloAt > 0.06) {
      this.#lastHaloAt = this.#now;
      const i0 = this.flash.spawn(heavy ? 0.130 : 0.104, 0.022);
      this.flash.setPos(i0, px + _n.x * 0.04, py + _n.y * 0.04, pz + _n.z * 0.04);
      // Grows from small to full: a star already at size on frame one reads as a
      // decal, one that opens reads as a detonation. Down from 1.6/1.35 — at
      // that size a heavy landing two metres from the lens erased the player,
      // the monster and the ground under both of them. The budget it gave up
      // went into the shrapnel and the aftershock, neither of which saturates.
      // Down again, from 1.30/1.06 and 0.82/0.76. Verified across four camera
      // yaws: at those numbers a heavy connect seen with the player *behind*
      // the monster covered the player completely — the star is centred on the
      // contact, and the contact is a metre and a half from the lens. A burst
      // that hides both actors is not punctuation, it is a lens cap.
      // Down again, from 1.10/0.94 and 0.70/0.66, alongside the field intensity
      // drop in vfxConfig. Both were needed and neither on its own is enough:
      // intensity sets how far past 1.0 the *core* goes (and therefore how much
      // bloom smears out of it), size sets how much of the frame is inside the
      // texture's opaque middle at all. Measured on a light connect, the pair
      // takes the frame's above-0.85 area from 4.8% to about 2%, which leaves
      // the burst reading as a bright star with visible rays instead of a white
      // hole with the monster missing out of the middle of it.
      this.flash.setSize(i0, 0.26 * fs, (heavy ? 0.58 : 0.50) * fs,
        this.rng.next() * 6.28, this.rng.gaussian(0, 1.4));
      this.flash.setColor(i0, hot.r, hot.g, hot.b, heavy ? 0.52 : 0.47);
    }

    /* --- BEAT 3 (+38ms): cross-cuts open across the first stroke ---------- */

    /* Two strokes crossing is what makes a hit read as *violent* rather than
     * merely bright, and opening them a couple of frames late is what makes them
     * read as a second cut rather than as a thicker first one. They take the
     * cyan edge colour: everything else in this arena — ground, props,
     * torchlight, the warm half of the shower — is amber. */
    const crossCount = heavy ? 3 : 2;
    for (let i = 0; i < crossCount; i++) {
      const idx = this.slashes.spawn((heavy ? 0.125 : 0.105) + i * 0.028,
        0.038 + i * 0.020);
      const jitter = i === 0 ? (this.rng.chance(0.5) ? 1.05 : -1.05)
        : this.rng.gaussian(0, 0.62);
      _u.copy(_t).applyAxisAngle(_n, jitter);
      this.slashes.setPos(idx,
        px + _n.x * 0.05 + _u.x * this.rng.gaussian(0, 0.09),
        py + _n.y * 0.05 + _u.y * this.rng.gaussian(0, 0.09),
        pz + _n.z * 0.05 + _u.z * this.rng.gaussian(0, 0.09));
      this.slashes.setVel(idx, _n.x * 1.1, _n.y * 1.1, _n.z * 1.1);
      const wide = 0.68 - i * 0.09;
      this.slashes.setSize(idx, 0.22 * s * wide, 0.46 * s * wide, 0, 0);
      this.slashes.setOrient(idx, _u.x, _u.y, _u.z, 3.4);
      _col.copy(this.c.slashEdge);
      this.slashes.setColor(idx, _col.r, _col.g, _col.b, 0.85 - i * 0.16);
    }

    /* --- BEAT 4 (+62ms): the aftershock -------------------------------- */

    /* A second, wider, slower ground wave in the cool accent. This is the beat
     * that gives a hit its *size*: the crest says where, this says how much.
     *
     * The numbers here are deliberately timid, and one iteration of not being
     * timid is why. At alpha 0.27 and a 2.9m radius the heavy version rendered
     * as a bold, clean, fully-saturated blue hoop two frames wide, sitting on
     * the ground for a third of a second — which does not read as a pressure
     * wave at all. It reads as a magic circle, i.e. exactly the "hula hoop"
     * failure the ring texture was rewritten to avoid, reintroduced from the
     * other end. It has to be a translucent flicker you notice without being
     * able to say when it arrived. */
    /* Light and heavy trade opposite ways here, which is the whole trick: the
     * heavy wave is wide and nearly transparent, the light wave is tight and a
     * shade more present. A flat alpha cannot serve both — at 0.27 the heavy
     * version was a bold saturated hoop 2.9m across (a magic circle), and at
     * 0.15 the light version vanished entirely and took the only cool beat in
     * the first 100ms with it. */
    if (groundNear > 0.05) {
      this.emitRing(px, 0.045, pz, 0, 1, 0,
        (1.2 + (heavy ? 0.4 : 0)) * scale, (3.2 + (heavy ? 1.2 : 0)) * scale,
        heavy ? 0.20 : 0.17, this.c.ringIce,
        (heavy ? 0.13 : 0.24) * groundNear, 0.062);
    }

    /* --- BEAT 5 (+45ms): contact smoke ----------------------------------- */

    /* Puffs born *at the contact point*, not on the floor.
     *
     * This is the layer the effect was actually missing. Measured honestly — one
     * screenshot per hit at a fixed offset, so PNG encode latency cannot lie
     * about the timing — the burst was completely finished by 90ms, and
     * everything from there to half a second was a floating word above
     * undisturbed dirt. Every luminous layer is necessarily brief; something
     * non-luminous has to *stay*, or the aftermath reads as a cut to black.
     * Smoke rolling off the point of contact is what a blow looks like a fifth
     * of a second later, and it costs nothing — it rides the dust field. */
    this.#emitContactSmoke(px, py, pz, _t.x, _t.y, _t.z,
      Math.round((heavy ? 15 : 11) * q), s);

    /* --- BEAT 6 (+78ms): ground dust blooms up through it ---------------- */

    /* Ground dust when the blow lands low enough for the floor to notice.
     * Delayed, because dust born inside the flash is simply not visible: it has
     * to rise *out of* the light for the eye to register that the floor was
     * disturbed. Non-luminous on purpose — without it a hit is all light and no
     * matter. */
    if (py < 2.4) {
      const near = 1 - Math.min(1, py / 2.4);
      this.emitDust(px, 0.06, pz, Math.round(15 * q * near * scale + 3),
        0.36 * s, 2.1, 0.44 * s, 0.5, 0.078);
    }

    /* --- TAIL (0.1s .. 0.7s): embers ------------------------------------- */

    /* Slow, heavily-dragged sparks that outlive the shower and drift down. The
     * main shower is over in 250ms, and without these the aftermath of a hit is
     * completely empty — which is what makes a burst feel like a stock effect
     * rather than something that left the world changed. */
    this.#emitEmbers(px, py, pz, Math.round((heavy ? 16 : 11) * q), s);

    /* --- PERSISTENT: scuff, faded with height so a head-height hit barely
     * marks the floor. ----------------------------------------------------- */
    if (py < 2.2 && this.rng.chance(0.8)) {
      this.decals.spawn(this.rng, px + dx * 0.15, pz + dz * 0.15,
        0.62 * s, (heavy ? 0.85 : 0.5) * (1 - Math.min(0.8, py / 2.6)));
    }
  }

  /**
   * The struck body's own reaction, as opposed to the contact point's.
   *
   * Everything in `impact()` happens at a *point*: the flash, the cut, the
   * shower and the smoke all radiate from the few centimetres where the stick
   * met the monster. That is a good impact and a bad *hit* — nothing in it says
   * the thing on the other end of the stick is a body, or that the body reacted.
   * The missing read is scale: a blow that only marks one point could have hit a
   * wall.
   *
   * So this layer is anchored to the target rather than the contact, and sized
   * off its own radius:
   *
   *  - grit shed from random points across the whole silhouette, thrown along
   *    the knockback. Deliberately non-luminous — this is the one part of a hit
   *    that must not add to the bloom, because it exists to give the light
   *    somewhere dark to be bright against;
   *  - one quick camera-facing ring at body scale, low alpha and gone in a tenth
   *    of a second, so the eye gets the body's *size* on the contact frame.
   *
   * Note what this is not: it is not the flinch itself. Bending the pose on the
   * frame the blow lands belongs to `ai`/`anim` through `monster.stagger` — no
   * amount of particles substitutes for the silhouette moving. This is the
   * punctuation around that, and it is what vfx can honestly own.
   */
  #flinch(target, kx, kz, heavy) {
    const p = target?.pos;
    if (!p) return;
    const r = Math.min(1.6, Math.max(0.30, target.radius ?? 0.45));
    const q = this.#quality();
    const cy = p.y + r * 1.15;              // roughly chest height for any kind

    const f = this.dust;
    const count = Math.round((heavy ? 10 : 6) * q);
    for (let i = 0; i < count; i++) {
      const idx = f.spawn(0.34 + this.rng.next() * 0.30, this.rng.next() * 0.035);
      // Born anywhere on the body, not at the contact: that is the whole point.
      const a = this.rng.next() * Math.PI * 2;
      const rad = r * (0.45 + this.rng.next() * 0.55);
      const bx = p.x + Math.cos(a) * rad;
      const bz = p.z + Math.sin(a) * rad;
      const by = p.y + r * (0.35 + this.rng.next() * 1.5);

      const sp = 1.6 + this.rng.next() * 2.4;
      f.setPos(idx, bx, by, bz);
      f.setVel(idx,
        kx * sp + this.rng.gaussian(0, 0.7),
        0.6 + this.rng.next() * 1.4,
        kz * sp + this.rng.gaussian(0, 0.7));
      f.setAcc(idx, 0, -7.5, 0, 3.0);
      const g = (0.025 + this.rng.next() * 0.038) * (heavy ? 1.25 : 1);
      f.setSize(idx, g, g * 0.8, this.rng.next() * 6.28, this.rng.gaussian(0, 8));
      _col.copy(this.c.dustDark).multiplyScalar(0.6);
      f.setColor(idx, _col.r, _col.g, _col.b, 0.85);
    }

    // Body-scale outline pop, facing the camera so it reads at any angle. Kept
    // faint and very short — held any longer, or drawn any brighter, a ring
    // around a monster stops being a reaction and starts being a target
    // reticle, which is ui's job and not a look this game wants.
    const cam = this.ctx?.camera;
    if (!cam) return;
    cam.getWorldDirection(_w);
    this.emitRing(p.x, cy, p.z, _w.x, _w.y, _w.z,
      r * 1.7, r * (heavy ? 3.4 : 2.9), heavy ? 0.115 : 0.095,
      this.c.ringCool, heavy ? 0.34 : 0.26, 0.012);

    this.#impactLines(cam, p.x, cy, p.z, r, heavy);
  }

  /**
   * Impact lines: short tapered spikes radiating off the struck body, in the
   * plane of the screen.
   *
   * ## Why this and not more particles
   *
   * Everything else a hit spawns is a *thing in the world* — a spark has a
   * velocity, a puff has drag, the ring lies on a surface. None of them says the
   * struck body recoiled, because none of them is attached to its silhouette.
   * Watching a whole staged connect frame by frame (`--script loop`, 34ms apart)
   * the read is unmistakable: contact frame, then the burst leaves and the
   * monster is simply standing there again. The frame *after* contact has no
   * violence in it at all.
   *
   * This is the cheapest honest fix and it is a comedy-genre staple rather than
   * a compromise: a ring of hard tapered lines thrown off the outline, the way
   * every cartoon and every fighting game punctuates a landed blow. Three things
   * make it work rather than look like a sticker:
   *
   *  - they are built in the **camera's** right/up basis, so they radiate in
   *    screen space and read identically from every angle — which is exactly the
   *    property the ribbon does not have;
   *  - they are **lines**, so however bright they are they cover almost no area.
   *    That is the whole reason this layer can be added while the flash is being
   *    taken *down*: it buys violence without buying saturation;
   *  - they are **staggered and asymmetric** — biased along the knockback,
   *    jittered in angle, length and birth — so the pattern reads as a reaction
   *    rather than as a rendered asterisk.
   *
   * Rides the slash field, so the whole layer costs zero extra draw calls.
   */
  #impactLines(cam, x, y, z, r, heavy) {
    const m = cam.matrixWorld.elements;
    // Camera right / up, straight out of the view matrix — no allocation, and
    // no getWorldDirection cross products to get them wrong.
    const rx = m[0], ry = m[1], rz = m[2];
    const ux = m[4], uy = m[5], uz = m[6];

    const n = heavy ? 9 : 7;
    const base = this.rng.next() * Math.PI * 2;
    for (let i = 0; i < n; i++) {
      // Even spacing plus jitter: perfectly even is an asterisk, purely random
      // clumps and leaves bald patches on a ring this small.
      const a = base + (i / n) * Math.PI * 2 + this.rng.gaussian(0, 0.16);
      const ca = Math.cos(a), sa = Math.sin(a);
      const dx = rx * ca + ux * sa;
      const dy = ry * ca + uy * sa;
      const dz = rz * ca + uz * sa;

      // Length varies a lot — a uniform starburst is a decal, a ragged one is a
      // hit. Pulled in hard from 1.15–2.65 body radii after seeing it on a real
      // staged kill: at that length nine lines plus the shrapnel fan plus the
      // hero sparks drew a twenty-spoke asterisk reaching all four edges of the
      // frame. These are meant to be quills coming off a silhouette, not rays
      // of light leaving a sun; a hair over half a body is the whole idea.
      const len = r * (0.5 + this.rng.next() * 0.62) * (heavy ? 1.2 : 1);
      const inner = r * (1.02 + this.rng.next() * 0.18);
      const mid = inner + len * 0.5;

      // Born a couple of frames apart across the set, and dead inside 110ms:
      // this is punctuation on the contact, not a lingering shape.
      const idx = this.slashes.spawn(
        (heavy ? 0.085 : 0.070) + this.rng.next() * 0.035,
        this.rng.next() * 0.030);
      this.slashes.setPos(idx, x + dx * mid, y + dy * mid, z + dz * mid);
      // Drift outward slightly so they open rather than sit.
      this.slashes.setVel(idx, dx * 1.4, dy * 1.4, dz * 1.4);
      const w = (heavy ? 0.048 : 0.038) * (0.7 + this.rng.next() * 0.7);
      this.slashes.setSize(idx, w, w * 0.55, 0, 0);
      // aspect = length / width, so this is a genuinely thin spike whatever the
      // monster's size — a runt gets short quills, a baron gets long ones.
      this.slashes.setOrient(idx, dx, dy, dz, Math.min(14, len / w));
      // White, not the cool edge: these have to punch through the burst behind
      // them, and at this width there is not enough area for a hue to register.
      // Alpha down from 0.95/0.80 — the slash field runs at intensity 4.4, so
      // 0.95 was 4.2 in linear, i.e. four times saturated, which is how nine
      // 4cm lines managed to look like searchlights.
      this.slashes.setColor(idx, 1, 0.97, 0.9, heavy ? 0.5 : 0.4);
    }
  }

  /**
   * Dark tumbling grit, thrown along the swing. Rides the dust field (unlit,
   * alpha-blended) rather than the spark field on purpose: these must *not*
   * glow, because their whole job is to be the non-luminous half of the debris
   * so the luminous half reads as hot by contrast.
   */
  #emitGrit(x, y, z, tx, ty, tz, count, sizeMul) {
    if (count <= 0) return;
    const f = this.dust;
    for (let i = 0; i < count; i++) {
      const idx = f.spawn(0.42 + this.rng.next() * 0.4);
      _u.set(tx + this.rng.gaussian(0, 0.7),
        ty + 0.55 + this.rng.gaussian(0, 0.5),
        tz + this.rng.gaussian(0, 0.7)).normalize();
      const sp = 3.5 + this.rng.next() * 7;

      f.setPos(idx, x + _u.x * 0.08, y + _u.y * 0.08, z + _u.z * 0.08);
      f.setVel(idx, _u.x * sp, _u.y * sp, _u.z * sp);
      f.setAcc(idx, 0, -16, 0, 0.9);
      const g = (0.020 + this.rng.next() * 0.030) * sizeMul;
      f.setSize(idx, g, g * 0.75, this.rng.next() * 6.28, this.rng.gaussian(0, 9));
      _col.copy(this.c.dustDark).multiplyScalar(0.55);
      f.setColor(idx, _col.r, _col.g, _col.b, 0.9);
    }
  }

  /**
   * Shrapnel: a tight fan of long, fast streaks along the swing direction.
   *
   * Statistically the opposite of a shower particle — narrow spread instead of
   * wide, top-of-range speed instead of square-weighted, maximum streak
   * multiplier, and a life short enough that they are gone before the aftershock
   * arrives. What they contribute is *direction*: a radial burst tells you
   * something happened, a fan of near-parallel lines tells you which way the
   * stick was going when it happened, and that is what a light connect was
   * missing. Struck near-white so they stay legible over the burst star.
   */
  #emitShrapnel(x, y, z, tx, ty, tz, count, sizeMul) {
    if (count <= 0) return;
    const f = this.sparks;
    const reach = VFX.reach.shrapnel;
    for (let i = 0; i < count; i++) {
      // Life shortened from 0.16–0.29s. Paired with the range cap below, a
      // shrapnel streak now spends its whole life inside the blow instead of
      // continuing downrange long after the burst it belongs to has finished.
      const idx = f.spawn(0.115 + this.rng.next() * 0.095);
      // Narrow cone about the swing, lifted a little so they arc rather than
      // running dead flat out of the contact.
      _u.set(tx + this.rng.gaussian(0, 0.20),
        ty + 0.18 + this.rng.gaussian(0, 0.16),
        tz + this.rng.gaussian(0, 0.20)).normalize();
      const sp = 20 + this.rng.next() * 16;

      f.setPos(idx, x + _u.x * 0.10, y + _u.y * 0.10, z + _u.z * 0.10);
      f.setVel(idx, _u.x * sp, _u.y * sp, _u.z * sp);
      // Drag derived from range, not authored: k = speed / reach makes the
      // terminal displacement exactly `reach`. At the old flat k = 1.1 these
      // 36 m/s streaks had a terminal displacement of 33m and really did travel
      // ~9m before dropping through the floor — the "thin red lines on the dirt
      // by the barrels" in hit-01.
      f.setAcc(idx, 0, -18, 0, sp / reach);
      const size = (0.030 + this.rng.next() * 0.020) * sizeMul;
      // 4th slot is the per-particle streak multiplier (see PARTICLE_VERT).
      f.setSize(idx, size, size * 0.2, 0, 4.2);
      _col.copy(this.c.sparkHot).lerp(this.c.sparkIce, this.rng.next() * 0.5);
      f.setColor(idx, _col.r, _col.g, _col.b, 1);
    }
  }

  /**
   * Smoke rolling off the point of contact.
   *
   * Distinct from `emitDust`, which is a *ground* effect: this is born at the
   * impact itself, drifts along the follow-through, swells hard and lives most
   * of a second. It is the only thing on screen between 150ms and 500ms after a
   * light hit, which makes it the layer that decides whether the blow left a
   * mark on the world or merely flashed. Deliberately dark and only moderately
   * opaque — it has to sit *between* the bright burst and the amber ground in
   * value, or it either disappears or looks like a cloud effect.
   */
  #emitContactSmoke(x, y, z, tx, ty, tz, count, sizeMul) {
    if (count <= 0) return;
    const f = this.dust;
    for (let i = 0; i < count; i++) {
      const idx = f.spawn(0.78 + this.rng.next() * 0.6, 0.042 + this.rng.next() * 0.05);
      // Half the spread follows the blow, half is an even puff: pure direction
      // reads as a jet, pure puff reads as a smoke bomb.
      _u.set(tx * 0.55 + this.rng.gaussian(0, 0.6),
        ty * 0.4 + 0.45 + this.rng.gaussian(0, 0.35),
        tz * 0.55 + this.rng.gaussian(0, 0.6)).normalize();
      const sp = 1.1 + this.rng.next() * 2.1;

      f.setPos(idx, x + _u.x * 0.14, y + _u.y * 0.14, z + _u.z * 0.14);
      f.setVel(idx, _u.x * sp, _u.y * sp, _u.z * sp);
      // Buoyant with heavy drag: shoves out, stalls, then lifts. Straight
      // gravity on smoke is the tell of a particle system nobody tuned.
      f.setAcc(idx, 0, 0.55, 0, 3.1);
      f.setSize(idx, 0.10 * sizeMul, (0.58 + this.rng.next() * 0.34) * sizeMul,
        this.rng.next() * 6.28, this.rng.gaussian(0, 0.8));
      _col.copy(this.c.dust).lerp(this.c.dustDark, 0.45 + this.rng.next() * 0.5);
      f.setColor(idx, _col.r, _col.g, _col.b, 0.46 + this.rng.next() * 0.20);
    }
  }

  /**
   * Slow embers that outlive the shower.
   *
   * These ride the spark field so they cost nothing extra, but their statistics
   * are deliberately the opposite of an impact spark: launched at walking pace,
   * dragged hard, given a long life and no streak at all. The spark field's
   * `tail` ramp then does the rest — by the time they are drifting they have
   * cooled all the way to deep ember orange, so the tail of an impact is a few
   * dim motes falling out of the air rather than an abrupt nothing.
   *
   * They are also staggered across the first ~180ms rather than all released at
   * contact, so the aftermath *thins out* instead of switching off.
   */
  #emitEmbers(x, y, z, count, sizeMul) {
    if (count <= 0) return;
    const f = this.sparks;
    for (let i = 0; i < count; i++) {
      const idx = f.spawn(0.75 + this.rng.next() * 0.65, this.rng.next() * 0.18);
      _u.set(this.rng.gaussian(0, 1), 0.55 + this.rng.next() * 0.8, this.rng.gaussian(0, 1))
        .normalize();
      const sp = 1.1 + this.rng.next() * 2.3;

      f.setPos(idx, x + _u.x * 0.12, y + _u.y * 0.12, z + _u.z * 0.12);
      f.setVel(idx, _u.x * sp, _u.y * sp, _u.z * sp);
      // Light gravity plus heavy drag: they stall almost immediately and then
      // sink, which is what makes them read as floating cinders and not debris.
      f.setAcc(idx, 0, -2.6, 0, Math.max(1.9, sp / VFX.reach.ember));
      // Up from 0.016–0.032m. At two metres from the lens that was three or four
      // pixels: measured against a real hit the "tail" was a couple of dots you
      // had to be told were there. A cinder has to be a legible mote.
      const size = (0.024 + this.rng.next() * 0.024) * sizeMul;
      f.setSize(idx, size, size * 0.8, 0, 0);
      // One in three is a cold cinder. They still cool to ember like the rest —
      // the point is that the tail of the burst is not one flat colour either.
      _col.copy(i % 3 === 1 ? this.c.sparkIce : this.c.sparkWarm);
      f.setColor(idx, _col.r, _col.g, _col.b, 0.85);
    }
  }

  /** Radial spark shower. `n` is the surface normal, `d` the incoming direction. */
  emitSparks(x, y, z, nx, ny, nz, dx, dy, dz, count, speedMin, speedMax,
    colorA, colorB, sizeMul = 1, lifeMul = 1, delay = 0) {
    if (!this.#ready) return;
    const f = this.sparks;

    // Bounce direction: mostly reflected off the surface, partly straight on.
    // Pure reflection looks like a mirror; pure incoming looks like a leak.
    _w.set(nx * 0.72 + dx * 0.52, ny * 0.72 + dy * 0.52 + 0.18, nz * 0.72 + dz * 0.52);
    if (_w.lengthSq() < 1e-6) _w.set(0, 1, 0);
    _w.normalize();

    for (let i = 0; i < count; i++) {
      // One spark in six is a "hero": far faster, longer-lived and heavily
      // streaked. The others are the dense core. A shower where every particle
      // has the same statistics reads as a spray can, not as an impact — the
      // silhouette needs a few long lines escaping a bright cluster.
      const hero = i % 6 === 0;

      // Hero life pulled in from 0.34–0.64s. A hero is a *streak*, and once the
      // range cap below has stopped it moving there is no streak left to draw —
      // it is a stationary dot with a long lease. The lingering half of the
      // effect is the ember tail's job, not this one's.
      const idx = f.spawn((hero ? 0.24 + this.rng.next() * 0.22
        : 0.13 + this.rng.next() * 0.26) * lifeMul, delay);

      const spread = hero ? 0.34 : 0.62;
      _u.set(_w.x + this.rng.gaussian(0, spread),
        _w.y + this.rng.gaussian(0, spread),
        _w.z + this.rng.gaussian(0, spread)).normalize();

      // Square-weighted speed: a few fast streaks reading over a dense slow core
      // is what a real spark shower looks like; a uniform spread looks sprayed.
      const r = this.rng.next();
      const sp = hero
        ? speedMax * (1.15 + this.rng.next() * 0.55)
        : speedMin + (speedMax - speedMin) * r * r;

      f.setPos(idx,
        x + _u.x * 0.05 + this.rng.gaussian(0, 0.035),
        y + _u.y * 0.05 + this.rng.gaussian(0, 0.035),
        z + _u.z * 0.05 + this.rng.gaussian(0, 0.035));
      f.setVel(idx, _u.x * sp, _u.y * sp, _u.z * sp);
      // Range-derived drag (see VFX.reach). The old flat 1.5 / 2.6 gave a hero
      // spark a terminal displacement of v0/k ≈ 23m; the shower's radius was an
      // accident of two numbers nobody had multiplied together. Now the burst is
      // a metre of dense core with a couple of metres of escaping streaks, at
      // every speed the emitters pass in.
      // Gravity down from -26. This field is velocity-stretched, and by the
      // second half of a spark's life the drag has eaten the launch velocity
      // entirely — so the streak length is being driven by *falling*, not by the
      // blow. At -26 that produced the thing visible in every kill capture: a
      // couple of hundred milliseconds after the burst, thirty near-vertical
      // orange lines a metre long raining across a third of the frame, with no
      // remaining visual connection to the impact that threw them. Drag is what
      // stops these particles; gravity only has to keep them from hanging.
      f.setAcc(idx, 0, -13, 0, sp / (hero ? VFX.reach.hero : VFX.reach.spark));

      const size = (hero ? 0.030 + this.rng.next() * 0.026
        : 0.026 + this.rng.next() * 0.048) * sizeMul;
      // 4th slot is the per-particle streak multiplier (see PARTICLE_VERT):
      // heroes draw as long thin lines, the core stays close to round.
      f.setSize(idx, size, size * 0.22, 0, hero ? 2.6 : 0);

      // Heroes stay near white so the streaks stay legible once the ember tail
      // has pulled the core population orange.
      _col.copy(colorA).lerp(colorB, hero ? 0.85 : this.rng.next() * this.rng.next());
      f.setColor(idx, _col.r, _col.g, _col.b, 1);
    }
  }

  /** Soft, ground-hugging, slow-drifting puffs. */
  emitDust(x, y, z, count, spread, speed, size, alpha = 0.34, delay = 0) {
    if (!this.#ready || count <= 0) return;
    const f = this.dust;

    for (let i = 0; i < count; i++) {
      const idx = f.spawn(0.75 + this.rng.next() * 0.75, delay);
      const a = this.rng.next() * Math.PI * 2;
      const d = Math.sqrt(this.rng.next()) * spread;

      f.setPos(idx, x + Math.cos(a) * d, y + this.rng.next() * 0.08, z + Math.sin(a) * d);
      f.setVel(idx,
        Math.cos(a) * speed * (0.5 + this.rng.next() * 0.7),
        0.28 + this.rng.next() * 0.5,
        Math.sin(a) * speed * (0.5 + this.rng.next() * 0.7));
      // Tiny upward acceleration with heavy drag: the puff shoves outward, stalls,
      // then floats. Straight gravity makes dust look like sand.
      f.setAcc(idx, 0, 0.32, 0, 3.4);
      f.setSize(idx, size * 0.5, size * (2.6 + this.rng.next() * 1.4),
        this.rng.next() * 6.28, this.rng.gaussian(0, 0.55));

      _col.copy(this.c.dust).lerp(this.c.dustDark, this.rng.next());
      f.setColor(idx, _col.r, _col.g, _col.b, alpha * (0.7 + this.rng.next() * 0.5));
    }
  }

  /** Dust thrown outward in a flat ring — landings, deaths, hard stops. */
  emitDustRing(x, z, count, speed) {
    if (!this.#ready || count <= 0) return;
    const f = this.dust;
    for (let i = 0; i < count; i++) {
      const idx = f.spawn(0.9 + this.rng.next() * 0.8);
      const a = (i / count) * Math.PI * 2 + this.rng.gaussian(0, 0.22);
      const sp = speed * (0.7 + this.rng.next() * 0.6);

      f.setPos(idx, x + Math.cos(a) * 0.18, 0.05 + this.rng.next() * 0.07, z + Math.sin(a) * 0.18);
      f.setVel(idx, Math.cos(a) * sp, 0.35 + this.rng.next() * 0.5, Math.sin(a) * sp);
      f.setAcc(idx, 0, 0.25, 0, 3.8);
      f.setSize(idx, 0.2, 1.05 + this.rng.next() * 0.7,
        this.rng.next() * 6.28, this.rng.gaussian(0, 0.5));

      _col.copy(this.c.dust).lerp(this.c.dustDark, this.rng.next());
      f.setColor(idx, _col.r, _col.g, _col.b, 0.34);
    }
  }

  /** Expanding shockwave ring lying in the plane whose normal is (nx,ny,nz). */
  emitRing(x, y, z, nx, ny, nz, size0, size1, life, color, alpha = 0.9, delay = 0) {
    if (!this.#ready) return;
    const i = this.rings.spawn(life, delay);
    this.rings.setPos(i, x, y, z);
    this.rings.setSize(i, size0, size1, this.rng.next() * 6.28, 0);
    this.rings.setOrient(i, nx, ny, nz, 1);
    this.rings.setColor(i, color.r, color.g, color.b, alpha);
  }

  /** Brief bright pop at a contact point. */
  emitFlash(x, y, z, size, life, color, alpha = 1, delay = 0) {
    if (!this.#ready) return;
    const i = this.flash.spawn(life, delay);
    this.flash.setPos(i, x, y, z);
    this.flash.setSize(i, size * 0.35, size * 1.55, this.rng.next() * 6.28, 0);
    this.flash.setColor(i, color.r, color.g, color.b, alpha);
  }

  /** Floating word popup. `index` < 0 picks at random. */
  word(x, y, z, scale = 1, index = -1) {
    if (!this.#ready) return;
    this.words.spawn(this.rng, x, y, z, scale, index);
  }

  /** Ground scuff mark. */
  decal(x, z, size = 1, strength = 1, tint = null) {
    if (!this.#ready) return;
    this.decals.spawn(this.rng, x, z, size, strength, tint);
  }

  /** Screen-edge streak cue. `cool` tints it blue-white (dodges) vs warm (hits). */
  speedLinePulse(amount, duration = 0.15, cool = false) {
    if (!this.#ready) return;
    this.speedLines.pulse(amount, duration, cool);
  }

  /* ===================================================================== */
  /* Lifecycle                                                             */
  /* ===================================================================== */

  update(dt, ctx) {
    if (!this.#ready) return;
    this.#now = ctx.clock.elapsed;

    for (let i = 0; i < this.fields.length; i++) this.fields[i].update(this.#now);

    const cam = ctx.camera.position;
    this.gibs.update(dt, cam.x, cam.y, cam.z);

    this.words.update(dt, ctx.camera, this.#hudBand(ctx));
    this.decals.update(dt);

    const player = ctx.get('combat')?.player;
    this.indicators.anchor = player?.pos ?? null;
    this.indicators.update(dt);

    this.#footsteps(dt, player);
    this.#monsterLandings(ctx);

    this.gibs.sync();
    this.words.sync();
    this.decals.sync();
    this.indicators.sync();
  }

  lateUpdate(dt, ctx) {
    if (!this.#ready) return;

    // Trail sampling has to happen after anim has posed the skeleton, or the
    // ribbon traces last frame's hand and lags the swing by a full frame.
    const player = ctx.get('combat')?.player;

    if (this.#trailTimer > 0) {
      this.#trailTimer -= dt;
      // The authoritative signal is combat's state machine; the timer is only a
      // safety net for a state that never ends.
      if (player && player.state !== 'attack' && this.#trailTimer < 0.28) {
        this.#trailTimer = 0;
      }
      if (this.#trailTimer <= 0) this.trail.end();
    }

    this.trail.update(dt, this.#now, player?.stick ?? null);
    this.#swingWisps(dt);
    this.speedLines.update(dt, this.#now, ctx.camera);
  }

  /**
   * Air wisps shed off the stick tip while it is genuinely moving fast.
   *
   * The ribbon alone says "there is a bright thing here"; it does not say the
   * air was disturbed. These do — faint, short crescents left *behind* the tip,
   * oriented along its motion and gone in under a tenth of a second. They ride
   * the existing slash field, so this whole effect costs zero extra draw calls.
   *
   * Rate is accumulated against tip speed rather than fired per frame, so the
   * density of the whoosh tracks how hard the swing actually is.
   */
  #swingWisps(dt) {
    const trail = this.trail;
    // Measured, not guessed: a swing's tip peaks somewhere between 20 and 90
    // m/s (see the vfxConfig note), so a 4.5 gate meant wisps shed continuously
    // from the moment the stick twitched — including through the wind-up, right
    // next to the hand, which is precisely where they pile onto the ribbon's
    // grip end and fuse with it into one bright lump.
    if (!trail.emitting || !trail.hasTip || trail.tipSpeed < 11) {
      this.#wispAccum = 0;
      return;
    }

    // Direction of travel, from the two newest ring-buffer samples.
    const n = trail.n;
    const iA = ((trail.head - 1) % n + n) % n;
    const iB = ((trail.head - 3) % n + n) % n;
    if (trail.count < 4) return;
    _u.set(
      trail.tipBuf[iA * 3] - trail.tipBuf[iB * 3],
      trail.tipBuf[iA * 3 + 1] - trail.tipBuf[iB * 3 + 1],
      trail.tipBuf[iA * 3 + 2] - trail.tipBuf[iB * 3 + 2]);
    if (_u.lengthSq() < 1e-6) return;
    _u.normalize();

    const q = this.#quality();
    const heavy = trail.heavy;

    /* One big crescent per swing, fired the first frame the tip crosses into
     * genuine swing speed.
     *
     * The ribbon is a record of where the stick *was*; this is the cut itself.
     * A mesh trail alone is thin and view-dependent — it all but vanishes when
     * the arc happens to be edge-on to the camera — so layering a single
     * oriented sprite arc over it is what makes a swing legible from every
     * angle. It costs no extra draw call, because it rides the slash field.
     *
     * This has to be evaluated *before* the wisp budget below: the wisp
     * accumulator returns early on the very frame the swing peaks, which would
     * skip the arc entirely on any swing short enough to matter.
     *
     * The gate is high (and needs the ribbon to have some history behind it)
     * for a specific reason. At 7.5 m/s the arc fired on the *first* frame the
     * stick moved — which is the wind-up, i.e. right at the hand, on top of the
     * ribbon's brightest grip-end sample. That is the reported "crescent and
     * ribbon fuse into one bright mass near the hand": two large additive
     * shapes born in the same 20cm of space. Requiring six ring-buffer samples
     * as well as the speed is what actually moves it — three frames of arc have
     * to exist behind the tip before the crescent is allowed to appear. */
    if (!this.#arcFired && trail.tipSpeed > 17 && trail.count >= 6) {
      this.#arcFired = true;

      /* ## Compensate for exactly how edge-on the ribbon is
       *
       * The stated problem with the ribbon is that it is "strongly
       * angle-dependent": it is a flat strip lying in the plane the stick swept,
       * so when the camera happens to sit *in* that plane the whole arc projects
       * to a line and the swing all but disappears — which is precisely what one
       * of the captured peak frames showed, a bright point near the hand and
       * nothing else.
       *
       * A fixed-strength sprite laid over the top cannot fix that, because the
       * amount of help needed is a function of the viewing angle. So measure it:
       * the ribbon's plane normal is (stick span) × (direction of travel), and
       * its dot with the camera's forward axis is 1 when the arc is presented
       * flat to the lens and 0 when it is edge-on. The crescent then takes over
       * exactly as the strip gives up — quiet when the ribbon is doing its job,
       * strong when it cannot.
       *
       * `_t` and `_d` are free here: they are impact()'s scratch and this runs
       * from lateUpdate, never nested inside it. */
      const so = iA * 3;
      _t.set(trail.tipBuf[so] - trail.gripBuf[so],
        trail.tipBuf[so + 1] - trail.gripBuf[so + 1],
        trail.tipBuf[so + 2] - trail.gripBuf[so + 2]);
      _d.crossVectors(_t, _u);
      let edgeOn = 0;
      if (_d.lengthSq() > 1e-8 && this.ctx?.camera) {
        _d.normalize();
        this.ctx.camera.getWorldDirection(_t);
        // |dot| == 1: ribbon flat to the lens. 0: seen exactly edge-on.
        edgeOn = 1 - Math.min(1, Math.abs(_d.dot(_t)));
      }
      // Squared so the boost stays out of the way through most of the range and
      // only arrives in the last third, where the strip genuinely vanishes.
      const help = edgeOn * edgeOn;

      const idx = this.slashes.spawn((heavy ? 0.20 : 0.16) + help * 0.06);
      // Centre it *behind* the tip, over the air the stick just came through.
      this.slashes.setPos(idx,
        trail.tipWorld.x - _u.x * 0.42,
        trail.tipWorld.y - _u.y * 0.42,
        trail.tipWorld.z - _u.z * 0.42);
      this.slashes.setVel(idx, _u.x * 1.2, _u.y * 1.2, _u.z * 1.2);
      const w = (heavy ? 0.42 : 0.33) * (1 + help * 0.45);
      this.slashes.setSize(idx, w * 0.72, w, 0, 0);
      this.slashes.setOrient(idx, _u.x, _u.y, _u.z, heavy ? 6.2 : 5.4);
      _col.copy(this.c.slash);
      // Kept deliberately quiet at the face-on end. This arc exists to make the
      // swing legible when the ribbon happens to be edge-on to the camera; when
      // the ribbon *is* visible, a bright crescent sitting on top of it just
      // fuses into one white blob at the hand and hides the arc it was supposed
      // to support. The `help` term is what lets it be both.
      this.slashes.setColor(idx, _col.r, _col.g, _col.b,
        (heavy ? 0.50 : 0.38) + help * 0.42);
    }

    this.#wispAccum += dt * (trail.tipSpeed - 10) * 3.2 * q;
    let budget = Math.min(3, Math.floor(this.#wispAccum));
    if (budget <= 0) return;
    this.#wispAccum -= budget;

    while (budget-- > 0) {
      const idx = this.slashes.spawn(0.075 + this.rng.next() * 0.055);
      // Shed slightly behind and to the side of the tip: a wisp born exactly on
      // the tip just thickens the ribbon instead of reading as displaced air.
      this.slashes.setPos(idx,
        trail.tipWorld.x - _u.x * 0.16 + this.rng.gaussian(0, 0.10),
        trail.tipWorld.y - _u.y * 0.16 + this.rng.gaussian(0, 0.10),
        trail.tipWorld.z - _u.z * 0.16 + this.rng.gaussian(0, 0.10));
      this.slashes.setVel(idx, _u.x * 1.6, _u.y * 1.6 + 0.4, _u.z * 1.6);
      const w = (heavy ? 0.23 : 0.17) * (0.75 + this.rng.next() * 0.5);
      this.slashes.setSize(idx, w, w * 1.7, 0, 0);
      this.slashes.setOrient(idx, _u.x, _u.y, _u.z, 3.6);
      _col.copy(this.c.wind);
      this.slashes.setColor(idx, _col.r, _col.g, _col.b,
        (heavy ? 0.20 : 0.14) * (0.6 + this.rng.next() * 0.6));
    }
  }

  /* ===================================================================== */

  /**
   * Footfall puffs. There is no canonical footstep event, so the cadence is
   * derived from the player's own normalized speed: phase accumulates faster the
   * quicker they move, and each wrap plants the alternate foot. Reading the foot
   * bone (when anim has posed one) puts the puff under the actual contact.
   */
  #footsteps(dt, player) {
    if (!player || player.grounded === false || player.state === 'dodge') {
      this.#stepPhase = 0.62;   // land mid-stride so the next step isn't instant
      return;
    }
    const s = player.speed01 ?? 0;
    if (s < 0.12) { this.#stepPhase = 0.62; return; }

    this.#stepPhase += dt * (1.15 + s * 2.1);
    if (this.#stepPhase < 1) return;
    this.#stepPhase -= 1;
    this.#stepFoot ^= 1;

    const bone = this.#stepFoot ? player.bones?.RightFoot : player.bones?.LeftFoot;
    if (bone) bone.getWorldPosition(_foot);
    else _foot.set(player.pos?.x ?? 0, 0, player.pos?.z ?? 0);

    const q = this.#quality();
    this.emitDust(_foot.x, 0.03, _foot.z, Math.max(1, Math.round(3 * q)),
      0.13, 0.55 + s * 0.8, 0.17 + s * 0.1, 0.24 + s * 0.12);

    if (s > 0.75 && this.rng.chance(0.35)) {
      this.decals.spawn(this.rng, _foot.x, _foot.z, 0.34, 0.25);
    }
  }

  /**
   * Monster landing dust. Detected rather than eventful: track each monster's
   * vertical velocity and fire when a fast descent meets the floor.
   */
  #monsterLandings(ctx) {
    const monsters = ctx.get('ai')?.monsters;
    if (!monsters || monsters.length === 0) return;

    const states = this.#landStates;
    const q = this.#quality();

    for (let i = 0; i < monsters.length; i++) {
      const m = monsters[i];
      if (!m?.pos) continue;

      let st = states.get(m);
      if (!st) { st = { vy: 0, air: false }; states.set(m, st); }

      const vy = m.vel?.y ?? 0;
      const onGround = m.pos.y <= 0.08;

      if (!onGround && vy < -1.5) st.air = true;

      if (st.air && onGround) {
        st.air = false;
        const power = Math.min(2.2, Math.abs(st.vy) * 0.12 + 0.6);
        this.emitDustRing(m.pos.x, m.pos.z, Math.round(11 * q * power), 1.9 * power);
        this.emitRing(m.pos.x, 0.03, m.pos.z, 0, 1, 0,
          0.3, 2.0 * power, 0.36, this.c.dust, 0.3);
        this.decals.spawn(this.rng, m.pos.x, m.pos.z, 0.9 * power, 0.35);
      }

      st.vy = vy;
    }

    // Monsters that no longer exist must not pin their state record forever.
    if (states.size > monsters.length + 8) {
      for (const key of states.keys()) {
        if (!monsters.includes(key)) states.delete(key);
      }
    }
  }

  #quality() {
    const tier = this.ctx?.config?.render?.quality ?? 'high';
    return VFX.qualityScale[tier] ?? 1;
  }

  /** Read a Vector3-ish payload field into `out`, tolerating undefined. */
  #vec(v, out, dx, dy, dz) {
    if (v && typeof v.x === 'number') out.set(v.x, v.y, v.z);
    else out.set(dx, dy, dz);
    return out;
  }

  /**
   * Where the floating impact words currently are, in normalized screen space
   * (0,0 top-left … 1,1 bottom-right) — `{ active, x0, y0, x1, y1 }`.
   *
   * Published for `ui`. Words are WebGL and the HUD is DOM, so the two cannot
   * be z-ordered against each other; this is the handshake that lets a banner
   * yield to a word (or a word to a banner) with a real rectangle instead of a
   * guess. Read-only, updated once per frame, never reallocated. `active` false
   * means no word is on screen and the bounds are stale.
   */
  get wordScreenRect() { return this.words?.screenRect ?? null; }

  /** Live particle counts, for the perf HUD. */
  get stats() {
    return {
      sparks: this.sparks?.liveCount ?? 0,
      dust: this.dust?.liveCount ?? 0,
      gibs: this.gibs?.liveCount ?? 0,
      decals: this.decals?.liveCount ?? 0,
      words: this.words?.liveCount ?? 0,
    };
  }

  /** Drop everything currently on screen — wave transitions, respawns. */
  clear() {
    if (!this.#ready) return;
    for (const f of this.fields) f.clear();
    this.gibs.clear();
    this.words.clear();
    this.decals.clear();
    this.indicators.clear();
    this.trail.end();
  }

  dispose() {
    for (const un of this.#unsubs) un();
    this.#unsubs.length = 0;
    this.#landStates.clear();
    if (!this.#ready) return;

    for (const f of this.fields) {
      f.mesh.parent?.remove(f.mesh);
      f.dispose();
    }
    this.gibs.dispose();
    this.words.dispose();
    this.decals.dispose();
    this.indicators.dispose();
    this.speedLines.dispose();
    this.trail.dispose();

    for (const key of Object.keys(this.tex)) {
      this.tex[key]?.dispose?.();
    }
    this.#ready = false;
  }
}
