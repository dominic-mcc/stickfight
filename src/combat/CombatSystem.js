import * as THREE from 'three';
import { EV } from '../core/events.js';
import { ATTACKS, LIGHT_CHAIN } from './Attacks.js';
import { buildPlayerRig, buildFallbackStick } from './PlayerRig.js';
import {
  bladeAt, substepsFor, testBlade, testProps, findAimTarget, isValidTarget, bodyRadius,
} from './HitDetect.js';
import {
  clamp, clamp01, lerp, damp, wrapPi, angleTo, turnToward, yawFromDir, EASE,
} from './mathx.js';

/**
 * CombatSystem — the player.
 *
 * Movement and combat live in one class on purpose (architecture §9): attacking
 * roots you, dodging *is* movement, a hit reaction interrupts both. Splitting
 * them would mean two systems writing the same transform on the same frame.
 *
 * Everything that governs how this feels is in four places:
 *   - Attacks.js          window timings and the fallback swing arcs, both
 *                         measured off the animated club rather than guessed
 *   - the input queue      below, two deep, which is why a press is never dropped
 *   - #sweep               which traces the weapon the player can actually see,
 *                          so a swing that looks like it connects does
 *   - the hitstop/shake/sound/particle/knockback bundle in #onHit, emitted in
 *     that order for a reason — see the comment there
 */

// --- module scratch. Nothing in update() allocates. ---------------------------
const _dirIn = new THREE.Vector3();
const _bladeA = new THREE.Vector3();
const _propImp = new THREE.Vector3();   // scratch: prop knockback impulse
const _bladeB = new THREE.Vector3();
const _kb = new THREE.Vector3();
const _segA0 = new THREE.Vector3();   // last frame's weapon butt
const _segA1 = new THREE.Vector3();   // last frame's weapon tip
const _segB0 = new THREE.Vector3();   // this frame's weapon butt
const _segB1 = new THREE.Vector3();   // this frame's weapon tip
const _shaft = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _dmg = { applied: false, killed: false };

// Sub-step cap for the sim. Small enough that a 100ms hitch can't step over a
// 95ms active window, large enough that a 144Hz frame is one single step (so
// motion stays perfectly smooth rather than being quantised to 60Hz).
const MAX_SUBSTEP = 1 / 60;

// Our own input queue outlives Input's 0.18s buffer. Once a press is consumed it
// is *ours*, and it will be spent at the next legal opportunity. Dropping it is
// the single most common way a combo system feels broken.
const INPUT_TTL = 0.36;

const AIM_CONE = 1.15;        // 66deg — how far off-axis a swing will look for a target
// Metres of reach beyond the stick that assist considers. Sized to what the
// swing's own forward drive can actually close: assisting toward something the
// blade will never touch just aims you at a whiff.
const AIM_PAD = 0.95;
const ASSIST_MAX = 0.72;      // max radians the assist may steer away from player intent
// Extra contact radius granted to the one monster the swing locked onto. The
// blade volume is otherwise honest to the visible stick; this is the difference
// between "that clearly connected" and a hit, and it is deliberately given to
// exactly one target so it can never turn into a phantom cleave.
const FAVOUR_BONUS = 0.22;
const DI_RATE = 4.2;          // rad/s of directional influence during windup
const AIM_TRACK_RATE = 22;    // rad/s the body turns onto the aim during windup

// --- body separation ---------------------------------------------------------
// Honest status, because this is easy to mistake for the fix to the visible
// player-inside-monster problem and it is not:
//
//  - At the COLLISION RADIUS, ai's own pass already wins. Measured: dropped the
//    player at a monster's exact centre 6 times and he is clear again in ONE
//    frame with this pass disabled; rolling through a creature at 13.5m/s over
//    14 attempts produced 0 overlapping frames either way. ai resolves by
//    moving the monster and it is fast enough that this never fires today.
//  - The overlap you can actually SEE is a different thing: the rendered body
//    outgrows the collision radius. A blob at telegraph 0.75 draws 1.37m wide
//    against a 0.73m radius (1.89x); a skidding runt 0.84m against 0.51m.
//    Standing at the radius therefore still puts the player inside the picture.
//    Only `ai` can fix that, by scaling `radius` with the inflation or by
//    publishing the presentation radius — see bodyRadius() in HitDetect.
//
// This pass is kept for two reasons. It is the consumer side of that contract,
// so the day ai publishes a body radius the player honours it without ai having
// to also widen its steering ring and re-tune every standoff. And it turns "the
// player is never inside a creature" from an assumption about somebody else's
// update order into a property of the transform's owner — ai resolves by moving
// the MONSTER, which stops working the moment anything is anchored.
const BODY_SKIN = 0.05;        // metres of daylight kept between the two bodies
// One frame may correct at most this much. A monster teleported (or knocked)
// onto the player then slides out over a few frames instead of firing him
// across the arena, which is both funnier and stable.
const MAX_SEPARATION = 0.25;
// A creature launched over your head is not in your way. Anything whose base is
// above the player's shoulders is stepped under, not walked into.
const OVERHEAD = 1.45;

const HIT_IFRAMES = 0.55;     // mercy invulnerability after taking a hit
const COYOTE = 0.11;          // grounded stays true briefly over lips and steps
const ATTACK_DRIFT = 0.95;    // m/s of steering allowed mid-swing so it isn't concrete
const DODGE_CANCEL_U = 0.60;  // fraction of a dodge after which it may cancel into an attack

// Weapon tracing. The hit volume is swept from the stick's *real* transform
// rather than from the authored arc whenever something is posing it, because
// the authored arc and the animated one are not the same shape and never can
// be: `anim` owns the clip timing and may retime it at any moment. Measured
// against the old abstraction the two tips were 1.33m apart on average, which
// is the difference between a club and a lance.
const TRACE_STEP = 0.22;      // max metres of tip travel between sweep samples
const TRACE_MIN_TRAVEL = 0.05; // active-window travel below this = nothing is posing it
// The traced segment ends at the club head's centre, so a blow that visibly
// connects with the far side of the knob would otherwise miss. Extending the
// segment past the tip restores the generosity the authored arc used to get
// from being 60% too long, without inheriting its wrong shape.
const TRACE_TIP_EXTEND = 0.24;

export class CombatSystem {
  static name = 'combat';

  /** @type {object|null} authoritative player state — see architecture §9 */
  player = null;

  #ctx = null;
  #cfgP = null;
  #cfgC = null;
  #built = null;
  #offHit = null;
  #offDeflect = null;

  // Input queue, two deep — ours, downstream of the press queue core/Input now
  // keeps. Delivery from the button to here is lossless and measured: 20 of 20
  // presses arrive at 35-45ms mashing, at 150-300ms chaining and at 420-700ms.
  // What this queue decides is how many of them become SWINGS. Two slots is the
  // number: one is not enough for a genuine double-tap 40ms apart, and an
  // unbounded queue turns a panicked ten-press mash into ten swings the player
  // has to sit through. Measured at chaining cadence, 20 presses produce 14-15
  // swings, which is the throughput of the moves themselves — the chain simply
  // cannot play faster than that, and the queue is not what is limiting it.
  #queued = null;         // 'light' | 'heavy'
  #queued2 = null;
  #queuedT = 0;
  #dodgeReq = 0;

  // attack state
  #attack = null;
  #phase = 'none';        // 'windup' | 'active' | 'recovery'
  #phaseT = 0;
  #swingU = 0;
  #swingBaseYaw = 0;
  #hitSet = new Set();
  #swingHits = 0;
  #lightStep = 0;
  #chainTimer = 0;
  #recoveryMul = 1;       // shortened once a swing has connected — see #onHit
  #deflectTarget = null;  // set synchronously by a listener during EV.HIT

  // aim assist
  #aimTarget = null;
  #aimDesired = 0;
  #aimYaw = 0;

  // dodge
  #dodgeT = 0;
  #dodgeCd = 0;
  #dodgeDir = new THREE.Vector3(0, 0, -1);
  #dodgeYaw = 0;

  // damage / reaction
  #invulnT = 0;
  #hitStunT = 0;
  #gameOverSent = false;

  // combo streak (what the HUD counts: landed hits, not swings thrown)
  #streak = 0;
  #streakTimer = 0;
  #streakWindow = 1.35;

  // locomotion bookkeeping
  #onGround = true;
  #airTime = 0;
  #intentMag = 0;
  #lastYaw = 0;
  #roll = 0;
  #pitchLean = 0;
  #groundMode = -1;       // -1 unprobed, 0 none, 1 (x,z), 2 (Vector3)
  #collideOk = true;
  #stickFrames = 0;
  #stickOk = false;
  #traceWeapon = false;   // is the visible stick authoritative for hit volume?
  #weaponSeen = false;
  #weaponMoved = 0;       // tip travel since the previous frame, metres
  #weaponTravel = 0;      // tip travel accumulated over this active window

  #onHitBound = (m, point, normal) => this.#onHit(m, point, normal);
  #onPropHitBound = (prop, point, normal) => this.#onPropHit(prop, point, normal);

  // ---------------------------------------------------------------- lifecycle
  async init(ctx) {
    this.#ctx = ctx;
    this.#cfgP = ctx.config.player;
    this.#cfgC = ctx.config.combat;
    this.#streakWindow = this.#cfgC.comboWindow * 3.2;

    const built = buildPlayerRig(ctx);
    this.#built = built;

    // Spawn a few metres out from the arena centre, facing it (yaw 0 = -Z).
    built.root.position.set(0, 0, 5.5);
    ctx.scene.add(built.root);

    this.player = {
      root: built.root,
      rig: built.rig,
      bones: built.bones,
      stick: built.stick,
      // Aliasing root.position as `pos` means the transform can never drift out
      // of sync with gameplay state — there is only one copy of it.
      pos: built.root.position,
      vel: new THREE.Vector3(),
      yaw: 0,
      health: this.#cfgP.maxHealth,
      maxHealth: this.#cfgP.maxHealth,
      state: 'idle',
      stateTime: 0,
      comboIndex: 0,
      grounded: true,
      invulnerable: false,
      speed01: 0,

      // --- additive, read-only for other subsystems -------------------------
      /** live swing description for anim/vfx */
      attack: { id: null, heavy: false, phase: 'none', t: 0, u: 0, phaseU: 0 },
      /** true only while the blade can connect */
      swinging: false,
      /** world-space blade segment during a swing (vfx trails) */
      bladeA: new THREE.Vector3(),
      bladeB: new THREE.Vector3(),
      /** hand-attached markers, valid whether or not anim is posing */
      stickTip: built.stickTip,
      stickBase: built.stickBase,
      /** normalised dodge progress, 0 when not dodging */
      dodgeU: 0,
      /** world direction the last hit came from */
      hitDir: new THREE.Vector3(0, 0, 1),
      /** world-space movement intent, length 0..1 */
      moveIntent: new THREE.Vector3(),
      /** planar speed in m/s (speed01 is this normalised to sprint) */
      planarSpeed: 0,
    };

    this.player.pos.y = this.#groundAt(this.player.pos.x, this.player.pos.z);
    this.#lastYaw = this.player.yaw;
    this.#aimDesired = this.player.yaw;

    // Armour: `ai` answers a blow it soaks with a DEFLECT, synchronously, from
    // inside our own EV.HIT emit. Recording it lets the presentation agree with
    // the simulation — a hit that rang off plate must not read as a clean one.
    this.#offDeflect = ctx.events.on(EV.DEFLECT, (e) => {
      if (e && e.target && e.target !== this.player) this.#deflectTarget = e.target;
    });

    // Monsters report damage to the player by emitting HIT with target = player.
    // A direct call to damagePlayer() works too; both funnel into the same path.
    this.#offHit = ctx.events.on(EV.HIT, (e) => {
      if (!e || !this.player) return;
      if (e.target !== this.player && e.target !== this.player.root) return;
      this.damagePlayer({
        amount: e.damage ?? 10,
        from: e.attacker,
        point: e.point,
        knockback: e.heavy ? 9.5 : 5.5,
      });
    });
  }

  update(dt, ctx) {
    if (!this.player) return;
    if (!this.#stickOk) this.#verifyStick();
    // The weapon's world transform right now is the one from the END of the
    // previous frame: anim posed it, the camera framed it, the renderer drew
    // it. That is precisely the pose the player was looking at when they judged
    // whether a swing "should have connected", so it is the pose the hit volume
    // is swept from.
    this.#sampleWeapon();
    this.#pollInput();

    // Fixed-ish sub-stepping: identical behaviour at any framerate, without
    // quantising the visible position to 60Hz the way a pure fixedUpdate would.
    let remaining = Math.min(dt, 0.2);
    let guard = 0;
    while (remaining > 1e-6 && guard++ < 8) {
      const step = Math.min(remaining, MAX_SUBSTEP);
      this.#step(step);
      remaining -= step;
    }
    this.#present(dt);
  }

  dispose() {
    this.#offHit?.();
    this.#offHit = null;
    this.#offDeflect?.();
    this.#offDeflect = null;
    const b = this.#built;
    if (!b) return;
    b.root.parent?.remove(b.root);
    for (const d of b.disposables) d?.dispose?.();
    this.#built = null;
    this.player = null;
  }

  // ------------------------------------------------------------------ getters
  get health() { return this.player?.health ?? 0; }
  get maxHealth() { return this.player?.maxHealth ?? this.#cfgP?.maxHealth ?? 100; }
  get health01() { return this.maxHealth > 0 ? clamp01(this.health / this.maxHealth) : 0; }
  /** landed-hit streak — what a HUD combo counter shows */
  get comboCount() { return this.#streak; }
  /** seconds left before the streak lapses */
  get comboTimer() { return this.#streakTimer; }
  get comboTimerMax() { return this.#streakWindow; }
  get comboTimer01() { return clamp01(this.#streakTimer / this.#streakWindow); }
  /** which swing of the chain is currently out, 0..3 */
  get comboStep() { return this.player?.comboIndex ?? 0; }
  /** true while another light press would continue the chain */
  get chainOpen() { return this.#chainTimer > 0; }
  get state() { return this.player?.state ?? 'idle'; }
  get isDead() { return this.player?.state === 'dead'; }
  get invulnerable() { return !!this.player?.invulnerable; }
  get aimTarget() { return this.#aimTarget; }

  /**
   * The stick we hold is normally `anim`'s — it builds the hero prop and parents
   * it to the hand on its own first update, which runs after ours. Give it a few
   * frames, then check the weapon is actually in the fist; if the bind failed
   * there is no stick in the scene at all, and swinging an invisible club is a
   * far worse failure than one extra draw call.
   */
  #verifyStick() {
    if (++this.#stickFrames < 4) return;
    this.#stickOk = true;
    // Trace the real weapon only when something is animating it. With no `anim`
    // the stick is rigid in the hand and the authored arc is the only swing
    // there is.
    const p = this.player;
    this.#traceWeapon = !!this.#ctx.get('anim') && !!p.stickTip && !!p.stickBase;
    const b = this.#built;
    if (!b?.adopted || b.stick?.parent) return;
    const s = buildFallbackStick(this.#ctx, b);
    this.player.stick = s.stick;
    this.player.stickTip = s.stickTip;
    this.player.stickBase = s.stickBase;
    console.warn('[combat] anim never parented its stick; built the fallback');
  }

  /** Roll the weapon segment forward one frame. Allocation-free. */
  #sampleWeapon() {
    const p = this.player;
    const tip = p.stickTip, base = p.stickBase;
    if (!tip || !base) { this.#weaponMoved = 0; return; }
    _segA0.copy(_segB0);
    _segA1.copy(_segB1);
    tip.updateWorldMatrix(true, false);
    base.updateWorldMatrix(true, false);
    _segB0.setFromMatrixPosition(base.matrixWorld);
    _segB1.setFromMatrixPosition(tip.matrixWorld);
    _shaft.subVectors(_segB1, _segB0);
    const len = _shaft.length();
    if (len > 1e-4) _segB1.addScaledVector(_shaft, TRACE_TIP_EXTEND / len);
    if (!this.#weaponSeen) {
      // First sample: there is no previous pose, so the sweep is a point.
      _segA0.copy(_segB0);
      _segA1.copy(_segB1);
      this.#weaponSeen = true;
    }
    this.#weaponMoved = _segA1.distanceTo(_segB1);
  }

  // ------------------------------------------------------------------- input
  #pollInput() {
    const input = this.#ctx?.input;
    if (!input) return;
    // Heavy wins when both arrive on the same frame, but both are consumed so a
    // stale press can't fire an unexpected attack half a second later.
    const heavy = input.consume?.('heavy');
    const light = input.consume?.('attack');
    if (heavy) this.#pushInput('heavy');
    else if (light) this.#pushInput('light');
    if (input.consume?.('dodge')) this.#dodgeReq = INPUT_TTL;
  }

  /** Queue a press. The newest intent always wins the tail slot. */
  #pushInput(kind) {
    if (!this.#queued) { this.#queued = kind; this.#queuedT = INPUT_TTL; }
    else this.#queued2 = kind;
  }

  /** Spend the head of the queue and promote whatever was behind it. */
  #takeInput() {
    const k = this.#queued;
    this.#queued = this.#queued2;
    this.#queued2 = null;
    this.#queuedT = this.#queued ? INPUT_TTL : 0;
    return k;
  }

  #clearInput() {
    this.#queued = null;
    this.#queued2 = null;
    this.#queuedT = 0;
  }

  #computeIntent() {
    const m = this.#ctx.input?.move;
    _dirIn.set(0, 0, 0);
    this.#intentMag = 0;
    if (!m) return;
    const mag = Math.min(1, Math.hypot(m.x, m.y));
    if (mag <= 1e-3) return;

    // Camera-relative: "forward" is always away from the camera, flattened.
    let fx = 0, fz = -1;
    const cam = this.#ctx.camera;
    if (cam) {
      const e = cam.matrixWorld.elements;
      fx = -e[8]; fz = -e[10];
      const l = Math.hypot(fx, fz);
      if (l > 1e-4) { fx /= l; fz /= l; } else { fx = 0; fz = -1; }
    }
    const rx = -fz, rz = fx;
    _dirIn.set(rx * m.x + fx * m.y, 0, rz * m.x + fz * m.y);
    const l2 = _dirIn.length();
    if (l2 > 1e-5) _dirIn.multiplyScalar(1 / l2); else return;
    this.#intentMag = mag;
  }

  // -------------------------------------------------------------------- step
  #step(dt) {
    const p = this.player;
    p.stateTime += dt;

    // The queue does NOT expire while an action is in progress. A press made
    // during a 0.7s heavy is unambiguously a request to chain, and expiring it
    // mid-move is exactly the dropped input this whole mechanism exists to stop.
    // The TTL only runs while the player is free to act, where it prevents a
    // stale press from firing a ghost attack seconds later.
    //
    // 'hit' counts as committed for the same reason: a 0.46s stagger is longer
    // than the TTL, so the press a player makes the instant they get clipped —
    // the one they care about most — was the one press that could expire.
    const committed = p.state === 'attack' || p.state === 'dodge' || p.state === 'hit';
    if (!committed && this.#queuedT > 0 && (this.#queuedT -= dt) <= 0) this.#clearInput();
    if (this.#dodgeReq > 0) this.#dodgeReq -= dt;
    if (this.#dodgeCd > 0) this.#dodgeCd -= dt;
    if (this.#invulnT > 0) this.#invulnT -= dt;
    if (this.#chainTimer > 0 && (this.#chainTimer -= dt) <= 0) {
      this.#lightStep = 0;
      this.#emitCombo(false);
    }
    if (this.#streakTimer > 0 && (this.#streakTimer -= dt) <= 0 && this.#streak > 0) {
      this.#streak = 0;
      this.#emitCombo(false);
    }

    this.#computeIntent();
    p.moveIntent.copy(_dirIn).multiplyScalar(this.#intentMag);

    switch (p.state) {
      case 'dead': this.#stepDead(dt); break;
      case 'hit': this.#stepHit(dt); break;
      case 'dodge': this.#stepDodge(dt); break;
      case 'attack': this.#stepAttack(dt); break;
      default: this.#stepFree(dt); break;
    }

    this.#integrate(dt);

    p.invulnerable = this.#invulnT > 0 || p.state === 'dead' || this.#dodgeIFrame();
    p.planarSpeed = Math.hypot(p.vel.x, p.vel.z);
    p.speed01 = clamp01(p.planarSpeed / this.#cfgP.sprintSpeed);
  }

  #stepFree(dt) {
    const p = this.player;
    if (this.#tryDodge()) return;
    if (this.#queued && this.#startAttack(this.#takeInput())) return;

    this.#locomote(dt, 1);
    const moving = this.#intentMag > 0.02 || p.planarSpeed > 0.35;
    this.#setState(moving ? 'move' : 'idle');
  }

  // ------------------------------------------------------------------ attacks
  #startAttack(kind) {
    const p = this.player;
    const heavy = kind === 'heavy';
    let def, idx;
    if (heavy) {
      def = ATTACKS.heavy;
      idx = 3;
      this.#lightStep = 0;
    } else {
      // Chain position only survives while the window is open; otherwise every
      // swing would be a finisher after a long pause, which reads as a bug.
      if (this.#chainTimer <= 0) this.#lightStep = 0;
      idx = this.#lightStep % LIGHT_CHAIN.length;
      def = LIGHT_CHAIN[idx];
      this.#lightStep = idx + 1;
    }

    this.#attack = def;
    this.#phase = 'windup';
    this.#phaseT = 0;
    this.#swingU = 0;
    this.#swingHits = 0;
    this.#recoveryMul = 1;
    this.#hitSet.clear();
    this.#chainTimer = 0;
    p.comboIndex = idx;
    p.attack.id = def.id;
    p.attack.heavy = heavy;
    p.attack.phase = 'windup';
    p.attack.t = 0;
    p.attack.u = 0;
    p.attack.phaseU = 0;
    p.swinging = false;
    this.#setState('attack');

    this.#acquireAim();

    const ev = this.#ctx.events;
    ev.emit(EV.ATTACK, { index: idx, heavy });
    ev.emit(EV.SOUND, {
      id: def.swingSound,
      position: p.pos.clone(),
      pitch: def.swingPitch * (0.97 + this.#ctx.rng.next() * 0.06),
      gain: heavy ? 0.9 : 0.62,
    });
    return true;
  }

  #stepAttack(dt) {
    const p = this.player;
    // Dodge outranks everything. An attack you cannot escape is a trap, not a
    // commitment — the whole point of the roll is that it always works.
    if (this.#tryDodge()) return;

    this.#advanceAttack(dt);

    const atk = this.#attack;
    if (!atk) { this.#stepFree(dt); return; }

    // chain out of recovery once past the cancel point
    if (this.#phase === 'recovery' && this.#queued &&
        this.#phaseT >= atk.recovery * this.#recoveryMul * atk.cancel) {
      this.#startAttack(this.#takeInput());
      return;
    }

    this.#driveAttackMotion(dt, atk);

    const total = atk.windup + atk.active + atk.recovery * this.#recoveryMul;
    const elapsed = this.#phase === 'windup' ? this.#phaseT
      : this.#phase === 'active' ? atk.windup + this.#phaseT
        : atk.windup + atk.active + this.#phaseT;
    const pa = p.attack;
    pa.phase = this.#phase;
    pa.t = elapsed;
    pa.u = clamp01(elapsed / total);
    pa.phaseU = this.#phase === 'windup' ? clamp01(this.#phaseT / atk.windup)
      : this.#phase === 'active' ? clamp01(this.#phaseT / atk.active)
        : clamp01(this.#phaseT / (atk.recovery * this.#recoveryMul));
    p.swinging = this.#phase === 'active';
  }

  #advanceAttack(dt) {
    let t = dt;
    let guard = 0;
    while (this.#attack && t > 1e-7 && guard++ < 8) {
      const atk = this.#attack;
      const dur = this.#phase === 'windup' ? atk.windup
        : this.#phase === 'active' ? atk.active : atk.recovery * this.#recoveryMul;
      const step = Math.min(t, Math.max(0, dur - this.#phaseT));
      this.#phaseT += step;
      t -= step;

      if (this.#phase === 'windup') this.#steerAim(step);
      else if (this.#phase === 'active') this.#sweep(atk);

      if (this.#phaseT >= dur - 1e-7) this.#nextPhase();
      else break;
    }
  }

  #nextPhase() {
    const atk = this.#attack;
    if (!atk) return;
    if (this.#phase === 'windup') {
      this.#phase = 'active';
      this.#phaseT = 0;
      this.#swingU = 0;
      this.#weaponTravel = 0;
      this.#swingBaseYaw = this.player.yaw;
    } else if (this.#phase === 'active') {
      // Self-heal: `anim` is registered but demonstrably not moving this
      // weapon, so the trace is a stationary point and every swing would be a
      // guaranteed whiff. Fall back to the authored arc from here on.
      if (this.#traceWeapon && this.#weaponTravel < TRACE_MIN_TRAVEL) {
        this.#traceWeapon = false;
        console.warn('[combat] weapon never moved during a swing; using the authored arc');
      }
      this.#phase = 'recovery';
      this.#phaseT = 0;
      this.player.swinging = false;
      // The chain window opens the instant the blade stops being dangerous, not
      // when the recovery ends — that overlap is what makes chaining feel fluid.
      this.#chainTimer = this.#cfgC.comboWindow;
      this.#emitCombo(true);
      if (this.#swingHits === 0) {
        this.#ctx.events.emit(EV.SOUND, {
          id: 'swing_whiff',
          position: this.player.pos.clone(),
          pitch: atk.swingPitch,
          gain: 0.28,
        });
      }
    } else {
      this.#endAttack();
    }
  }

  #endAttack() {
    const p = this.player;
    this.#attack = null;
    this.#phase = 'none';
    this.#phaseT = 0;
    this.#aimTarget = null;
    p.swinging = false;
    p.attack.phase = 'none';
    p.attack.id = null;
    p.attack.u = 0;
    p.attack.phaseU = 0;
    if (p.state === 'attack') this.#setState('idle');
    // A press that arrived too late to cancel still fires the moment the move
    // ends. Held-over intent is honoured; it is never silently discarded.
    if (this.#queued) this.#startAttack(this.#takeInput());
  }

  /** Forward drive during a swing: a small creep on the windup, a real step on
   *  the active frames, then nothing. Scaled by distance to the assist target so
   *  a swing thrown at something 3m away actually closes the gap. */
  #driveAttackMotion(dt, atk) {
    const p = this.player;
    const total = atk.windup + atk.active;
    let drive = 0;
    if (this.#phase !== 'recovery') {
      const elapsed = this.#phase === 'windup' ? this.#phaseT : atk.windup + this.#phaseT;
      const u = clamp01(elapsed / total);
      const wf = atk.windup / total;
      if (u < wf) drive = 0.30 * (wf > 1e-5 ? u / wf : 1);
      else {
        const a = (u - wf) / Math.max(1e-5, 1 - wf);
        drive = 1 - 0.85 * a * a;
      }
    }

    let mul = this.#onGround ? 1 : 0.5;
    const t = this.#aimTarget;
    if (t && isValidTarget(t)) {
      const dx = t.pos.x - p.pos.x, dz = t.pos.z - p.pos.z;
      // Measured to the same surface #separateFromBodies works from, so the two
      // never disagree about where the creature ends.
      const dist = Math.hypot(dx, dz) - bodyRadius(t);
      const ideal = this.#cfgC.stickReach * 0.55;
      // The 0.25 floor stays. Two other shapes were tried and measured against
      // 31 staged swings: subtracting the player's own radius as well dropped
      // the close-range drive to 46% and cost 2 hits, and letting the floor go
      // negative (so the swing backs you out of a body) cost 3. The lunge is
      // allowed to push into a creature; undoing the overlap belongs to the
      // positional pass, which can do it without moving the blade off target.
      mul *= clamp(dist / Math.max(0.3, ideal), 0.25, 1.85);
    }

    const speed = atk.lunge * drive * mul;
    // Drive along the yaw the swing committed to, not the spun-through yaw —
    // otherwise the spinning finisher would curve the step sideways.
    const dy = this.#phase === 'windup' ? p.yaw : this.#swingBaseYaw;
    const sy = Math.sin(dy), cy = Math.cos(dy);
    const tx = -sy * speed + _dirIn.x * ATTACK_DRIFT * this.#intentMag;
    const tz = -cy * speed + _dirIn.z * ATTACK_DRIFT * this.#intentMag;

    // Attacks change velocity harder than walking does — the step should read as
    // driven by the swing, not as the character walking into it.
    const rate = this.#cfgP.accel * 1.7 * dt;
    this.#approachPlanar(tx, tz, rate);

    // Recovery lets you start turning again at reduced authority. The swing is
    // still committed, but a 0.38s heavy that also freezes your facing reads as
    // a lockup rather than a cost.
    if (this.#phase === 'recovery' && this.#intentMag > 0.1) {
      const want = yawFromDir(_dirIn.x, _dirIn.z);
      p.yaw = turnToward(p.yaw, want, this.#cfgP.turnRate * 0.45 * dt);
    }
  }

  /**
   * Resolve one frame's slice of the active window.
   *
   * Two sources of hit geometry, in order of preference:
   *
   *  1. the WEAPON TRACE — the segment the visible stick actually swept between
   *     the last two rendered poses. This is the one that makes "a hit that
   *     looks like it should land does land" true by construction, and it stays
   *     true if `anim` retimes or re-authors a clip.
   *  2. the AUTHORED ARC in Attacks.js, used when nothing is posing the stick.
   *     Deterministic and independent of the animation layer, which is what
   *     keeps combat testable and playable on its own.
   *
   * Either way the slice is sub-stepped, so a fast swing at a low framerate
   * cannot teleport its hitbox through a monster.
   */
  #sweep(atk) {
    const p = this.player;
    const u0 = this.#swingU;
    const u1 = clamp01(this.#phaseT / Math.max(1e-5, atk.active));
    this.#swingU = u1;

    const ease = EASE[atk.ease] ?? EASE.outQuad;
    const monsters = this.#ctx.get('ai')?.monsters;
    const reach = this.#cfgC.stickReach;
    // Cheap-reject radius from the player. Must exceed the furthest the blade
    // can reach plus the fattest monster; the traced segment can run past the
    // authored tip, so this floors on the weapon's real extent.
    const maxCheck = Math.max(reach * atk.tip01, 1.9) + 1.9;
    const maxCheckSq = maxCheck * maxCheck;

    const traced = this.#traceWeapon;
    this.#weaponTravel += this.#weaponMoved;
    // Sub-step by DISTANCE when tracing (28cm of travel is under the smallest
    // monster radius) and by swept ANGLE when using the authored arc.
    const n = traced
      ? clamp(Math.ceil(this.#weaponMoved / TRACE_STEP), 1, 12)
      : substepsFor(atk, u0, u1);

    for (let i = 1; i <= n; i++) {
      const f = i / n;
      const u = lerp(u0, u1, f);
      // Body spin is part of the swing, so it has to advance with the sub-step or
      // the blade lags its own hitbox on the spinning finisher.
      p.yaw = atk.spin ? wrapPi(this.#swingBaseYaw + atk.spin * ease(u)) : this.#swingBaseYaw;
      if (traced) {
        _bladeA.lerpVectors(_segA0, _segB0, f);
        _bladeB.lerpVectors(_segA1, _segB1, f);
      } else {
        bladeAt(atk, u, p.pos, p.yaw, reach, _bladeA, _bladeB);
      }
      if (monsters && monsters.length) {
        testBlade(
          monsters, _bladeA, _bladeB, this.#hitSet, maxCheckSq, p.pos, this.#onHitBound,
          this.#aimTarget, FAVOUR_BONUS,
        );
      }
      // Scenery is a valid target too. Without this the stick passes straight
      // through crates and barrels, which reads as the game ignoring you.
      const props = this.#ctx.get('world')?.props;
      if (props && props.length) {
        testProps(props, _bladeA, _bladeB, this.#hitSet, maxCheckSq, p.pos, this.#onPropHitBound);
      }
    }
    p.bladeA.copy(_bladeA);
    p.bladeB.copy(_bladeB);
  }

  // ----------------------------------------------------------------- aim assist
  #acquireAim() {
    const p = this.player;
    // Aim from where the player is *pointing*, not where the body happens to
    // face — a swing while running should go where the stick is pushed.
    this.#aimDesired = this.#intentMag > 0.25 ? yawFromDir(_dirIn.x, _dirIn.z) : p.yaw;
    const monsters = this.#ctx.get('ai')?.monsters;
    this.#aimTarget = findAimTarget(
      monsters, p.pos, this.#aimDesired, this.#cfgC.stickReach + AIM_PAD, AIM_CONE,
    );
    this.#aimYaw = this.#assistedYaw();
    // Snap a chunk of the turn on the press frame; the rest is steered across the
    // windup. Instant full snap looks like a teleport, no snap feels unresponsive.
    p.yaw = turnToward(p.yaw, this.#aimYaw, 0.45);
  }

  #assistedYaw() {
    const t = this.#aimTarget;
    if (!t || !isValidTarget(t)) { this.#aimTarget = null; return this.#aimDesired; }
    const p = this.player;
    const raw = yawFromDir(t.pos.x - p.pos.x, t.pos.z - p.pos.z);
    // Clamped: assist nudges, it never overrides. Past ~40deg the player clearly
    // meant to swing somewhere else and we must not fight them.
    return wrapPi(this.#aimDesired + clamp(angleTo(this.#aimDesired, raw), -ASSIST_MAX, ASSIST_MAX));
  }

  #steerAim(dt) {
    const p = this.player;
    if (this.#intentMag > 0.3) {
      this.#aimDesired = turnToward(this.#aimDesired, yawFromDir(_dirIn.x, _dirIn.z), DI_RATE * dt);
    }
    // Re-acquire if the target died, despawned, or was knocked out of the cone
    // during the windup. Without this the swing that was going to finish a
    // monster off keeps tracking a corpse while its neighbour walks free.
    if (!this.#aimTarget || !isValidTarget(this.#aimTarget)) {
      this.#aimTarget = findAimTarget(
        this.#ctx.get('ai')?.monsters, p.pos, this.#aimDesired,
        this.#cfgC.stickReach + AIM_PAD, AIM_CONE,
      );
    }
    this.#aimYaw = this.#assistedYaw();
    p.yaw = turnToward(p.yaw, this.#aimYaw, AIM_TRACK_RATE * dt);
  }

  /**
   * The stick connected with arena furniture.
   *
   * Deliberately quieter than a monster hit — no combo credit, no aim assist,
   * shorter hitstop — but it must never be SILENT. Hitting a crate and getting
   * nothing back reads as the game failing to register the swing, which is
   * exactly the complaint that led here.
   */
  #onPropHit(prop, point, normal) {
    const atk = this.#attack;
    if (!atk) return;
    this.#hitSet.add(prop);

    const world = this.#ctx.get('world');
    if (!world?.damageProp) return;

    const heavy = !!atk.heavy;
    const force = (heavy ? this.#cfgC.knockback.heavy : this.#cfgC.knockback.light) * 1.35;
    _propImp.copy(normal).multiplyScalar(force);

    const before = prop.hp;
    world.damageProp(prop, _propImp, point);
    const broke = prop.broken;

    const ev = this.#ctx.events;
    // world/Props already emits the break burst and its own sound, so on the
    // killing blow we only add the player-side punch and stay out of its way.
    if (!broke) {
      ev.emit(EV.IMPACT, {
        point, normal, kind: 'wood', scale: heavy ? 1.05 : 0.75, color: '#d69a56',
      });
      ev.emit(EV.SOUND, {
        id: prop.sound ?? 'prop_crate',
        position: point,
        pitch: 0.94 + this.#ctx.rng.range(-0.1, 0.1),
        gain: heavy ? 0.9 : 0.68,
      });
    }
    ev.emit(EV.HITSTOP, { duration: broke ? 0.055 : (heavy ? 0.035 : 0.018) });
    ev.emit(EV.SHAKE, {
      amplitude: broke ? 0.16 : (heavy ? 0.09 : 0.05),
      duration: broke ? 0.24 : 0.14,
      frequency: 30,
    });
    void before;
  }

  // ---------------------------------------------------------------- hit landed
  #onHit(m, point, normal) {
    const p = this.player;
    const atk = this.#attack;
    if (!atk) return;
    this.#hitSet.add(m);
    this.#swingHits++;

    const cfgC = this.#cfgC;
    const heavy = !!atk.heavy;
    const damage = (heavy ? cfgC.damage.heavy : cfgC.damage.light) * atk.damageMul;
    const kbMag = (heavy ? cfgC.knockback.heavy : cfgC.knockback.light) * atk.knockMul;

    // Knockback: mostly "away from me", partly "where I was swinging". Pure
    // radial looks like an explosion; pure facing sends side hits sideways.
    const sy = Math.sin(p.yaw), cy = Math.cos(p.yaw);
    _kb.set(m.pos.x - p.pos.x, 0, m.pos.z - p.pos.z);
    if (_kb.lengthSq() < 1e-6) _kb.set(-sy, 0, -cy);
    _kb.normalize();
    _kb.set(_kb.x * 0.62 - sy * 0.38, 0, _kb.z * 0.62 - cy * 0.38).normalize();
    _kb.y = atk.launch ?? 0.16;

    // A PREDICTION, and named like one. The hit has to be announced before it
    // is resolved (see the note above the emit), so at this point nobody knows
    // whether the blow kills — `ai` may soak it on armour we cannot see. It
    // used to ride the event as `killed`, which reads as a result and is not
    // one; anything that needs the truth must listen for EV.KILL, which is only
    // emitted after damage has actually resolved.
    const lethal = typeof m.health === 'number' && m.health - damage <= 1e-6;
    const kbApplied = kbMag * (lethal ? 1.45 : 1);

    // Stagger is written *before* the announcement: `ai` reads `m.stagger` inside
    // its own hit handler and keeps the longer of the two, so writing it
    // afterwards silently threw the per-attack stagger away.
    const stag = atk.stagger * (lethal ? 1.5 : 1);
    if (typeof m.stagger === 'number' || m.stagger === undefined) {
      m.stagger = Math.max(m.stagger ?? 0, stag);
    }

    // Streak bookkeeping before the events, so listeners see the new count.
    this.#streak++;
    this.#streakTimer = this.#streakWindow;

    const ev = this.#ctx.events;
    // These three are fresh per hit (listeners may retain them); hits happen a
    // few times a second, so this is not the per-frame allocation §7 forbids.
    const pt = point.clone();
    const nrm = normal.clone();
    const dir = _kb.clone().normalize();

    this.#deflectTarget = null;

    // --- 1. announce, then resolve -------------------------------------------
    // `ai` applies knockback, stagger and squash from this event and ignores it
    // for a monster that is already dead. Resolving damage first therefore made
    // the *killing* blow the one blow with no knockback and no squash, and left
    // the death throw pointing along the previous hit's direction. Announce
    // first; the corpse gets thrown by the blow that made it one.
    ev.emit(EV.HIT, {
      attacker: p, target: m, point: pt, normal: nrm, dir,
      damage, heavy, knockback: kbApplied, combo: this.#streak,
      /** predicted killing blow — see the note where it is computed */
      lethal,
      // Deprecated alias, kept only until `ui` reads `lethal`. Same value, worse
      // name: this is not a result and must not be treated as one.
      killed: lethal,
    });

    // Vertical launch travels through `vel.y` by contract — `ai` folds it into
    // its own airborne channel. Planar knockback rides the event above whenever
    // the target keeps ai's knockback accumulator, so it is never applied twice;
    // a monster without one (a standalone test rig) still gets pushed here.
    const mv = m.vel;
    if (mv && typeof mv.x === 'number') {
      mv.y += (_kb.y ?? 0) * kbApplied;
      if (!m.kb) {
        mv.x += _kb.x * kbApplied;
        mv.z += _kb.z * kbApplied;
      }
    }

    // Whoever soaked the blow said so while the event was still on the stack.
    const rang = this.#deflectTarget === m;

    this.#dealDamage(m, damage, heavy);
    const killed = _dmg.killed;
    const applied = _dmg.applied;

    // A connected swing recovers faster than a whiffed one. It is a small
    // number and it is the single biggest reason a chain feels like it has
    // momentum: whiffing costs you the full commitment, connecting buys the
    // next swing forward by ~30ms. Armour that rings off buys you nothing.
    if (this.#swingHits === 1 && !rang) this.#recoveryMul = 0.82;

    // --- 2. the five: hitstop, shake, sound, particle, knockback -------------
    // Multi-hit swings freeze slightly longer — a finisher that clips three
    // monsters should land heavier than one that clips one.
    const stopKey = killed ? 'kill' : atk.hitstop;
    const stopBase = cfgC.hitstop[stopKey] ?? cfgC.hitstop.light;
    const stack = Math.min(1.5, 1 + 0.14 * (this.#swingHits - 1));
    ev.emit(EV.HITSTOP, { duration: stopBase * stack * (rang ? 0.65 : 1) });

    const shakeAmp = (killed ? 0.34 : heavy ? 0.28 : 0.13) * atk.shakeMul * (rang ? 0.55 : 1);
    ev.emit(EV.SHAKE, {
      amplitude: shakeAmp,
      duration: killed ? 0.34 : heavy ? 0.28 : 0.17,
      // A deflection is a high, hard tick; a kill is a low thud.
      frequency: rang ? 34 : heavy || killed ? 17 : 27,
    });

    ev.emit(EV.IMPACT, {
      point: pt, normal: nrm,
      kind: rang ? 'deflect' : killed ? 'kill' : heavy ? 'heavy' : 'hit',
      scale: rang ? 0.8 : killed ? 1.7 : heavy ? 1.35 : 1.0,
      color: rang ? '#cfe4ff' : killed ? '#ffd27a' : '#ffe9b0',
    });

    ev.emit(EV.SOUND, {
      id: killed ? 'hit_kill' : heavy ? 'hit_heavy' : 'hit_light',
      position: pt,
      // Rising pitch up the combo: a free, universally-understood escalation cue.
      // A deflected blow jumps a fifth instead and stays quiet, so it sits under
      // the clang `ai` plays rather than competing with it.
      pitch: (rang ? 1.5 : heavy ? 0.86 : 1.0) * (1 + Math.min(6, this.#streak - 1) * 0.032),
      gain: rang ? 0.3 : killed ? 1.0 : heavy ? 0.95 : 0.75,
    });

    if (atk.fovPunch && !rang) ev.emit(EV.FOV_PUNCH, { fov: atk.fovPunch, duration: 0.3 });
    if (killed && applied) ev.emit(EV.KILL, { target: m, point: pt, dir, overkill: heavy });
    this.#emitCombo(true);
  }

  /**
   * Deduct health. If `ai` exposes its own damage entry point we defer to it —
   * it may have armour, phases or death choreography we know nothing about —
   * and only fall back to touching `health` directly when it doesn't.
   * Result lands in the shared `_dmg` record to keep the hot path allocation-free.
   */
  #dealDamage(m, amount, heavy) {
    const ai = this.#ctx.get('ai');
    const wasAlive = isValidTarget(m);
    const fn = ai && (ai.damageMonster || ai.applyDamage || ai.hurtMonster || ai.damage);
    if (typeof fn === 'function') {
      try {
        fn.call(ai, m, amount, { source: this.player, heavy });
        _dmg.applied = false;
        _dmg.killed = wasAlive && !isValidTarget(m);
        return;
      } catch (err) {
        console.warn('[combat] ai damage hook threw, applying damage directly', err);
      }
    }
    if (typeof m.health === 'number') m.health = Math.max(0, m.health - amount);
    const killed = wasAlive && (typeof m.health !== 'number' || m.health <= 0);
    if (killed) m.alive = false;
    _dmg.applied = true;
    _dmg.killed = killed;
  }

  // --------------------------------------------------------------------- dodge
  #tryDodge() {
    if (this.#dodgeReq <= 0 || this.#dodgeCd > 0) return false;
    this.#startDodge();
    return true;
  }

  #startDodge() {
    const p = this.player;
    this.#dodgeReq = 0;
    this.#dodgeT = 0;
    this.#dodgeCd = this.#cfgP.dodgeDuration + this.#cfgP.dodgeCooldown;
    this.#attack = null;
    this.#phase = 'none';
    this.#aimTarget = null;
    p.swinging = false;
    p.attack.phase = 'none';
    p.attack.id = null;

    if (this.#intentMag > 0.15) {
      this.#dodgeDir.copy(_dirIn);
    } else {
      // No stick input: hop straight back. Backstep-on-neutral is the standard
      // and it is what a panicking player expects.
      const sy = Math.sin(p.yaw), cy = Math.cos(p.yaw);
      this.#dodgeDir.set(sy, 0, cy);
    }
    this.#dodgeYaw = yawFromDir(this.#dodgeDir.x, this.#dodgeDir.z);
    // Face the roll immediately-ish; a roll that starts sideways looks wrong.
    p.yaw = turnToward(p.yaw, this.#dodgeYaw, 1.1);
    this.#setState('dodge');

    const ev = this.#ctx.events;
    ev.emit(EV.DODGE, { dir: this.#dodgeDir.clone() });
    ev.emit(EV.SOUND, { id: 'dodge', position: p.pos.clone(), pitch: 1.0, gain: 0.55 });
    ev.emit(EV.BURST, { position: p.pos.clone(), count: 10, kind: 'dust' });
  }

  #stepDodge(dt) {
    const p = this.player;
    const dur = this.#cfgP.dodgeDuration;
    this.#dodgeT += dt;
    const u = clamp01(this.#dodgeT / dur);
    p.dodgeU = u;

    // Front-loaded burst then a long decay — an escape has to *start* fast, and
    // a linear ramp-down leaves you feeling glued to the floor at the end.
    const c = u < 0.10
      ? 0.72 + 2.8 * u
      : Math.pow(1 - (u - 0.10) / 0.90, 1.6) * 0.95 + 0.06;
    const s = this.#cfgP.dodgeSpeed * c;
    p.vel.x = this.#dodgeDir.x * s;
    p.vel.z = this.#dodgeDir.z * s;
    p.yaw = turnToward(p.yaw, this.#dodgeYaw, 16 * dt);

    // Cancelling the tail of a roll into a swing is the core offensive tech of
    // this kind of game; without it dodging feels purely defensive.
    if (this.#queued && u >= DODGE_CANCEL_U) {
      p.dodgeU = 0;
      this.#dodgeCd = this.#cfgP.dodgeCooldown;
      this.#startAttack(this.#takeInput());
      return;
    }
    if (u >= 1) {
      p.dodgeU = 0;
      this.#dodgeCd = this.#cfgP.dodgeCooldown;
      this.#setState('idle');
    }
  }

  #dodgeIFrame() {
    if (this.player?.state !== 'dodge') return false;
    const f = this.#cfgP.dodgeIFrames;
    return this.#dodgeT >= f[0] && this.#dodgeT <= f[1];
  }

  // ------------------------------------------------------------ taking damage
  /**
   * Public entry point for anything that hurts the player.
   * @param {{amount?:number, from?:object, point?:THREE.Vector3, knockback?:number,
   *          stun?:number, unblockable?:boolean}} opts
   * @returns {boolean} true if damage was actually taken
   */
  damagePlayer(opts = {}) {
    const p = this.player;
    if (!p || p.state === 'dead') return false;
    const amount = Math.max(0, opts.amount ?? 10);

    if (p.invulnerable && !opts.unblockable) {
      // A dodged hit is a *result*, not a non-event: tell the world so vfx and
      // audio can reward the timing.
      this.#ctx.events.emit(EV.DEFLECT, {
        target: p,
        point: (opts.point ?? p.pos).clone(),
        perfect: this.#dodgeIFrame(),
      });
      this.#ctx.events.emit(EV.SOUND, { id: 'dodge_perfect', position: p.pos.clone(), gain: 0.5 });
      return false;
    }

    p.health = Math.max(0, p.health - amount);

    // Reaction direction: away from whatever hit us.
    const src = opts.from?.pos ?? opts.point;
    if (src) {
      _tmp.set(p.pos.x - src.x, 0, p.pos.z - src.z);
      if (_tmp.lengthSq() < 1e-6) _tmp.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));
      _tmp.normalize();
    } else {
      _tmp.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));
    }
    p.hitDir.copy(_tmp).negate();

    const kb = opts.knockback ?? 6;
    p.vel.x = _tmp.x * kb;
    p.vel.z = _tmp.z * kb;
    if (this.#onGround) p.vel.y = Math.max(p.vel.y, kb * 0.16);

    this.#attack = null;
    this.#phase = 'none';
    this.#aimTarget = null;
    this.#clearInput();
    p.swinging = false;
    p.attack.phase = 'none';
    p.attack.id = null;
    p.dodgeU = 0;
    this.#streak = 0;
    this.#streakTimer = 0;
    this.#chainTimer = 0;
    this.#lightStep = 0;
    this.#emitCombo(false);

    this.#hitStunT = opts.stun ?? clamp(0.20 + amount * 0.006, 0.20, 0.46);
    this.#invulnT = HIT_IFRAMES;
    this.#setState('hit');

    const ev = this.#ctx.events;
    const pt = (opts.point ?? p.pos).clone();
    ev.emit(EV.PLAYER_DAMAGED, { amount, from: opts.from ?? null, point: pt, health: p.health });
    ev.emit(EV.HITSTOP, { duration: 0.065 });
    ev.emit(EV.SHAKE, { amplitude: 0.42, duration: 0.34, frequency: 21 });
    ev.emit(EV.IMPACT, { point: pt, normal: p.hitDir.clone().negate(), kind: 'playerHurt', scale: 1.2, color: '#ff6a5a' });
    ev.emit(EV.SOUND, { id: 'player_hurt', position: pt, pitch: 1.0, gain: 0.85 });

    if (p.health <= 0) this.#die(opts.from ?? null);
    return true;
  }

  /** alias — different subsystems reach for different verbs */
  applyDamage(opts) { return this.damagePlayer(opts); }

  heal(amount) {
    const p = this.player;
    if (!p || p.state === 'dead') return;
    p.health = clamp(p.health + Math.max(0, amount), 0, p.maxHealth);
  }

  #die(from) {
    const p = this.player;
    this.#setState('dead');
    p.health = 0;
    p.invulnerable = true;
    p.swinging = false;
    const ev = this.#ctx.events;
    ev.emit(EV.HITSTOP, { duration: this.#cfgC.hitstop.kill * 1.4 });
    ev.emit(EV.SHAKE, { amplitude: 0.6, duration: 0.55, frequency: 13 });
    ev.emit(EV.SOUND, { id: 'player_die', position: p.pos.clone(), gain: 1.0 });
    ev.emit(EV.PLAYER_DIED, { from });
    if (!this.#gameOverSent) {
      this.#gameOverSent = true;
      ev.emit(EV.GAME_OVER, { reason: 'died' });
    }
  }

  #stepHit(dt) {
    const p = this.player;
    this.#hitStunT -= dt;
    // Rolling out of a stagger is allowed almost immediately — just late enough
    // that the hit still reads on screen.
    if (p.stateTime > 0.06 && this.#tryDodge()) return;
    // Bleed the knockback off slowly — half normal deceleration — so being hit
    // visibly moves you instead of stopping dead the frame after.
    this.#approachPlanar(0, 0, this.#cfgP.decel * 0.5 * dt);
    if (this.#hitStunT <= 0) this.#setState('idle');
  }

  #stepDead(dt) {
    const p = this.player;
    p.vel.x = damp(p.vel.x, 0, 6, dt);
    p.vel.z = damp(p.vel.z, 0, 6, dt);
  }

  // ----------------------------------------------------------------- movement
  #locomote(dt, control) {
    const p = this.player;
    const cp = this.#cfgP;
    const sprint = !!this.#ctx.input?.held?.('sprint');
    const base = sprint ? cp.sprintSpeed : cp.runSpeed;
    const targetSpeed = this.#intentMag * base * control;
    const tx = _dirIn.x * targetSpeed;
    const tz = _dirIn.z * targetSpeed;

    const air = this.#onGround ? 1 : 0.42;
    const rate = (this.#intentMag > 0.01 ? cp.accel : cp.decel) * air * dt;
    this.#approachPlanar(tx, tz, rate);

    if (this.#intentMag > 0.05) {
      const want = yawFromDir(_dirIn.x, _dirIn.z);
      const err = Math.abs(angleTo(p.yaw, want));
      // Turn rate scales with the size of the correction: a 180 whips round in
      // ~90ms while a small course correction stays smooth instead of twitching.
      const r = cp.turnRate * (0.5 + 1.15 * (err / Math.PI));
      p.yaw = turnToward(p.yaw, want, r * dt);
    }
  }

  /** Move planar velocity toward (tx,tz) by at most `rate` m/s. */
  #approachPlanar(tx, tz, rate) {
    const v = this.player.vel;
    const dx = tx - v.x, dz = tz - v.z;
    const d = Math.hypot(dx, dz);
    if (d <= rate || d < 1e-6) { v.x = tx; v.z = tz; return; }
    const k = rate / d;
    v.x += dx * k;
    v.z += dz * k;
  }

  #integrate(dt) {
    const p = this.player;
    p.vel.y += this.#cfgP.gravity * dt;
    p.pos.addScaledVector(p.vel, dt);

    const g = this.#groundAt(p.pos.x, p.pos.z);
    if (p.pos.y <= g + 1e-4) {
      const impact = p.vel.y;
      p.pos.y = g;
      if (p.vel.y < 0) p.vel.y = 0;
      if (!this.#onGround) this.#onLand(impact);
      this.#onGround = true;
      this.#airTime = 0;
    } else {
      this.#onGround = false;
      this.#airTime += dt;
    }

    this.#resolveCollision();
    // Coyote grounding: stepping off a lip for two frames must not flip the
    // character into a fall pose or cut its acceleration.
    p.grounded = this.#onGround || this.#airTime < COYOTE;
  }

  #onLand(vy) {
    if (vy > -3.5) return;
    const p = this.player;
    const power = clamp01((-vy - 3.5) / 12);
    const ev = this.#ctx.events;
    ev.emit(EV.SOUND, { id: 'land', position: p.pos.clone(), pitch: 1 - power * 0.2, gain: 0.4 + power * 0.5 });
    ev.emit(EV.BURST, { position: p.pos.clone(), count: Math.round(6 + power * 18), kind: 'dust' });
    if (power > 0.25) ev.emit(EV.SHAKE, { amplitude: 0.12 * power, duration: 0.18, frequency: 24 });
  }

  // ------------------------------------------------------------------- world
  /** world.groundHeight may take (x,z) or a Vector3; probe once, then commit. */
  #groundAt(x, z) {
    const w = this.#ctx.get('world');
    const fn = w?.groundHeight;
    if (typeof fn !== 'function') return 0;
    if (this.#groundMode === 0) return 0;
    if (this.#groundMode !== 2) {
      const h = fn.call(w, x, z);
      if (Number.isFinite(h)) { this.#groundMode = 1; return h; }
      this.#groundMode = 2;
    }
    _tmp.set(x, 0, z);
    const h2 = fn.call(w, _tmp);
    if (Number.isFinite(h2)) return h2;
    this.#groundMode = 0;
    return 0;
  }

  /**
   * Push the player out of any creature he is standing in. See the note above
   * BODY_SKIN for what this does and does not currently fix.
   *
   * Positional projection, not an opposing force: two systems both adding
   * velocity to resolve the same overlap is how a crowd ends up vibrating at
   * 60Hz. `ai` projects the monster out, we project the player out, and because
   * both stop exactly at contact the pair converges instead of oscillating —
   * whichever gets there first, the other measures zero and does nothing.
   *
   * Runs before `world.collide` so that being pinned between a creature and a
   * wall resolves in favour of the wall — walking into scenery is a bug, being
   * shoved by a monster is a mechanic.
   */
  #separateFromBodies() {
    const monsters = this.#ctx.get('ai')?.monsters;
    if (!monsters || !monsters.length) return;
    const p = this.player;
    const pr = this.#cfgP.radius;
    for (let i = 0; i < monsters.length; i++) {
      const m = monsters[i];
      if (!m || m.alive === false || !m.pos) continue;
      // Deliberately NOT skipping airborne or staggered monsters: those are the
      // states with the biggest silhouettes, and ai's own pass skips both.
      if (m.pos.y - p.pos.y > OVERHEAD) continue;
      const min = bodyRadius(m) + pr + BODY_SKIN;
      let dx = p.pos.x - m.pos.x, dz = p.pos.z - m.pos.z;
      const d2 = dx * dx + dz * dz;
      if (d2 >= min * min) continue;
      let d = Math.sqrt(d2);
      if (d < 1e-4) {
        // Dead centre — no separating axis exists. Leave backwards, which is
        // where the player came from and the only direction that reads as
        // "shoved out" rather than "teleported through".
        dx = Math.sin(p.yaw); dz = Math.cos(p.yaw); d = 1;
      } else {
        dx /= d; dz /= d;
      }
      const push = Math.min(min - d, MAX_SEPARATION);
      p.pos.x += dx * push;
      p.pos.z += dz * push;
      // Kill only the component still driving into the body. Sliding around a
      // creature has to stay free, or brushing past one feels like glue.
      const inward = -(p.vel.x * dx + p.vel.z * dz);
      if (inward > 0) { p.vel.x += dx * inward; p.vel.z += dz * inward; }
    }
  }

  #resolveCollision() {
    const p = this.player;
    const r = this.#cfgP.radius;
    const w = this.#ctx.get('world');

    this.#separateFromBodies();

    if (this.#collideOk && typeof w?.collide === 'function') {
      try {
        const res = w.collide(p.pos, r, p.vel);
        if (res && typeof res.x === 'number' && typeof res.z === 'number') p.pos.copy(res);
      } catch (err) {
        this.#collideOk = false;
        console.warn('[combat] world.collide failed; falling back to arena bounds', err);
      }
    }

    // Arena wall is enforced here regardless — world may or may not own it, and
    // the player leaving the arena is not a recoverable state.
    const maxR = (this.#ctx.config.arena?.radius ?? 21) - r;
    const d2 = p.pos.x * p.pos.x + p.pos.z * p.pos.z;
    if (d2 > maxR * maxR && d2 > 1e-8) {
      const d = Math.sqrt(d2);
      const nx = p.pos.x / d, nz = p.pos.z / d;
      p.pos.x = nx * maxR;
      p.pos.z = nz * maxR;
      const outward = p.vel.x * nx + p.vel.z * nz;
      if (outward > 0) { p.vel.x -= nx * outward; p.vel.z -= nz * outward; }
    }
  }

  // ------------------------------------------------------------- presentation
  #present(dt) {
    const p = this.player;
    p.root.rotation.y = p.yaw;

    const b = this.#built;
    if (!b) return;

    // Cosmetic lean, on its own node so it can never fight anim's bone work.
    const yawRate = dt > 1e-5 ? angleTo(this.#lastYaw, p.yaw) / dt : 0;
    this.#lastYaw = p.yaw;

    let rollT = clamp(yawRate * 0.030, -0.20, 0.20) * p.speed01;
    let pitchT = clamp(p.speed01 * 0.11, 0, 0.11);
    if (p.state === 'dodge') {
      // Dive forward out of the roll's first half, level out through the second.
      pitchT += 0.30 * Math.sin(Math.PI * clamp01(p.dodgeU));
      rollT *= 0.3;
    } else if (p.state === 'hit') {
      pitchT = -0.22;
    } else if (p.state === 'dead') {
      pitchT = 0;
      rollT = 0;
    } else if (this.#attack) {
      // Lean into the swing direction so the whole body sells the arc.
      const atk = this.#attack;
      // Hold the end of the arc through recovery; snapping back to 0 would undo
      // the follow-through the swing just earned.
      const su = p.attack.phase === 'windup' ? 0 : p.attack.phase === 'active' ? this.#swingU : 1;
      const e = (EASE[atk.ease] ?? EASE.outQuad)(su);
      rollT += lerp(atk.yawFrom, atk.yawTo, e) * -0.055;
      pitchT += (p.attack.phase === 'windup' ? -0.06 : 0.09);
    }

    // Springy but critically-ish damped: fast enough to read, no wobble.
    this.#roll = damp(this.#roll, rollT, 12, dt);
    this.#pitchLean = damp(this.#pitchLean, pitchT, 11, dt);
    b.tilt.rotation.z = this.#roll;
    b.tilt.rotation.x = -this.#pitchLean;
  }

  // ------------------------------------------------------------------- helpers
  #setState(s) {
    const p = this.player;
    if (p.state === s) return;
    p.state = s;
    p.stateTime = 0;
  }

  #emitCombo(windowOpen) {
    this.#ctx.events.emit(EV.COMBO, {
      step: this.#streak,
      window: !!windowOpen && this.#chainTimer > 0,
      index: this.player?.comboIndex ?? 0,
      timer: this.#streakTimer,
    });
  }
}
