import * as THREE from 'three';
import { EV } from '../core/events.js';
import {
  Pose, MASK, BONE_INDEX, poseBlend, poseAdd, poseLerp, poseCopy,
  poseAddEuler, poseScaleBone,
} from './Pose.js';
import { CLIPS, sampleClip, TURN_CYCLE, IDLE_HOIST_AT, IDLE_GLANCE_AT } from './PoseLibrary.js';
import { RigBinding } from './RigBinding.js';
import { Spring1, Spring3, smoothstep, clamp, angleDelta, damp } from './Spring.js';
import { twoBoneIK, aimBone, captureWorldQuat, restoreWorldQuat } from './IK.js';
import { buildStick, attachStick, computeGrip, describeStick } from './Stick.js';
import { MonsterPoser } from './MonsterPoser.js';

/**
 * Procedural animation for a rig that shipped with zero clips.
 *
 * Layer order, cheapest to most expensive, each one only doing what the one
 * below it cannot:
 *
 *   1. locomotion   idle/walk/run/sprint blended by real speed, phase driven by
 *                   distance travelled so the feet cannot skate
 *   2. action       attacks, dodge, stagger, death — crossfaded, upper-body
 *                   masked so a swing does not cancel a run
 *   3. additive     flinches, composed on top rather than blended in
 *   4. procedural   lean, look-at, breathing
 *   5. springs      overshoot and settle on every chain with mass
 *   6. IK           feet onto the ground, off hand onto the stick
 *
 * Nothing here owns a transform. Bones are written every frame from scratch, so
 * combat can move, rotate and teleport the player freely.
 */
/** comboIndex -> clip. Hoisted so neither handler allocates on a state change. */
const COMBO_CLIPS = ['attack1', 'attack2', 'attack3'];

/**
 * The fist cheat.
 *
 * The rig has 23 bones and not one of them is a finger, so both hands are welded
 * into the open, palm-down shape they were bound in. Photographed at 30cm the
 * right hand is a splayed traffic-cop "STOP" with a club floating through it —
 * the single most amateur thing on screen, and no amount of wrist rotation fixes
 * it, because the problem is that four fingers are pointing at infinity.
 *
 * With one bone per hand the only honest fix is the one hand-keyed rigs have
 * used for thirty years: collapse the hand along its finger axis and fatten it
 * across, so four splayed fingers compress into a knuckle block. Bone scale is
 * local and every bone on this rig runs along its own +Y, so Y IS finger length.
 *
 * Only the Y matters for closing the hand. Scaling ACROSS the palm was tried and
 * does nothing: a linear scale shrinks the gaps between the fingers by exactly
 * as much as it shrinks the fingers, so the hand goes from fat-splayed to
 * thin-splayed and never to closed. Length is the whole trick — at 0.38 the
 * fingers are stubs and the slits between them are three millimetres long.
 *
 * The right hand is a hard fist (it is gripping a club at all times); the left
 * is left looser, because it spends most of the game empty and a relaxed hand
 * is curled, not clenched.
 *
 * Tightened after a macro-lens pass (dev/shoot.mjs --set grip): at y=0.38 the
 * finger stubs still spread far enough that the shaft passed through the gaps
 * between them rather than inside the fist, leaving visible daylight between the
 * palm and the wood. Shorter fingers and a fatter knuckle block close it: the
 * hand now overlaps the shaft instead of hovering beside it.
 */
// scratch: inverse hand matrix for the grip solve
const _mInv = new THREE.Matrix4();

const FIST_R = { x: 1.36, y: 0.30, z: 1.38 };
const FIST_L = { x: 1.16, y: 0.58, z: 1.14 };

/**
 * A non-uniform bone scale propagates to the bone's children, and the club is a
 * child of the right hand — so squashing the fist also squashes and skews the
 * weapon. Both effects are exactly recoverable, because what the club needs from
 * the hand is only two numbers: which way the shaft points, and how long it is.
 *
 * `dir` is the shaft direction the aim solver must use (aimBone works in the
 * bone's *rotation*, which Matrix4.decompose returns free of scale, so it has to
 * be handed the post-scale axis). `stretch` is how much longer the scale made
 * the shaft, which the prop's own uniform scale divides straight back out.
 */
function applyFistToAxis(fist, axis, out) {
  out.set(axis.x * fist.x, axis.y * fist.y, axis.z * fist.z);
  const stretch = out.length() || 1;
  out.divideScalar(stretch);
  return stretch;
}

export class AnimSystem {
  static name = 'anim';

  constructor() {
    this.binding = null;
    this.player = null;
    this.stick = null;
    this.time = 0;
    this.idleTime = 0;
    this.phase = 0;

    // pose buffers — allocated once, mutated forever
    this.base = new Pose();
    this.final = new Pose();
    this.tmpA = new Pose();
    this.tmpB = new Pose();
    this.tmpC = new Pose();
    this.tmpD = new Pose();

    this.action = {
      clip: null, time: 0, weight: 0, target: 0, fadeIn: 0.08, fadeOut: 0.14,
      speed: 1, hold: false, firedImpact: false, prevU: 0,
    };
    this.additives = [
      { clip: null, time: 0, weight: 0 },
      { clip: null, time: 0, weight: 0 },
    ];

    // secondary motion. Frequencies climb and damping falls as you go up the
    // body: the pelvis is heavy and settles fast, the head is light and rings.
    this.sprHips = new Spring3(7.5, 0.62, 0.30);
    this.sprSpine = new Spring3(5.6, 0.44, 0.55);
    this.sprChest = new Spring3(6.4, 0.38, 0.60);
    // The head's limit is the one that has to be conservative. It sits at the
    // end of the longest chain, so its overshoot lands on top of every spine
    // key underneath it; at 0.75rad a stagger could add 43 degrees to a pose
    // that was already leaning back and fold the neck past vertical.
    this.sprHead = new Spring3(8.6, 0.30, 0.48);
    this.sprArmL = new Spring3(9.5, 0.36, 0.85);
    this.sprArmR = new Spring3(9.0, 0.34, 0.85);
    this.sprSquash = new Spring1(9.5, 0.34);
    this.sprLook = new Spring3(7.0, 0.62, 1.3);

    this.velLocal = new THREE.Vector3();
    this.velPrev = new THREE.Vector3();
    this.accel = new THREE.Vector3();
    this.prevYaw = 0;
    this.yawRate = 0;
    this.prevGrounded = true;
    this.airTime = 0;
    this.lastFallSpeed = 0;
    this.moveAmount = 0;
    /**
     * Radians the wrist is rolled about the shaft after aiming. Tuned against
     * dev/shoot.mjs --set grip; see #stickAim.
     */
    this.gripRoll = -1.5;
    this.turnW = 0;
    this.turnPhase = 0;
    this.turnDir = 1;
    this.idleBeat = 0;

    this.monsters = new MonsterPoser();
    this.unsubs = [];

    // scratch — never allocate in update
    this._v = new THREE.Vector3();
    this._v2 = new THREE.Vector3();
    this._v3 = new THREE.Vector3();
    this._fwd = new THREE.Vector3();
    this._right = new THREE.Vector3();
    this._up = new THREE.Vector3();
    this._target = new THREE.Vector3();
    this._grip = new THREE.Vector3();
    this._q = new THREE.Quaternion();
    this._qFoot = new THREE.Quaternion();
    this._aim = new THREE.Vector3();
    this._e = new THREE.Euler(0, 0, 0, 'ZYX');
  }

  // --- lifecycle ------------------------------------------------------------

  async init(ctx) {
    this.ctx = ctx;

    // The stick is NOT built here. `combat` owns the player's weapon and hands
    // one over with the rig; building our own unconditionally used to put two
    // clubs in the same fist. We only fabricate one if nobody supplies it.

    const on = (evt, fn) => this.unsubs.push(ctx.events.on(evt, fn));

    on(EV.ATTACK, ({ index = 0, heavy = false } = {}) => {
      this.playClip(heavy ? 'heavy' : COMBO_CLIPS[clamp(index, 0, 2) | 0]);
    });

    on(EV.DODGE, () => this.playClip('dodge'));

    on(EV.PLAYER_DAMAGED, ({ amount = 0 } = {}) => {
      const big = amount >= 18;
      if (big) this.playClip('stagger');
      else this.playAdditive('flinch');
      this.impact(big ? 1.35 : 0.7, -1);
    });

    on(EV.PLAYER_DIED, () => this.playClip('death', { hold: true }));

    // Our own swing connecting: the recoil travels back up the arm into the
    // spine, which is what makes a hit feel like it had mass behind it.
    on(EV.HIT, (p) => {
      if (!this.player || !p) return;
      if (p.attacker === this.player || p.attacker === undefined) {
        this.impact(p.heavy ? 1.5 : 0.85, 1);
        // Springs wobble; only a pose bends the silhouette on the exact frame
        // the club arrives, which is the whole point of the impact frame.
        this.playAdditive('connect', p.heavy ? 1 : 0.72);
      }
    });

    on(EV.KILL, () => this.impact(0.6, 1));
    on(EV.WAVE_CLEAR, () => this.playClip('victory'));
  }

  dispose() {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    // Only tear down a stick we built ourselves; combat's belongs to combat.
    if (this.stick && this.stickRef?.owned) {
      this.stick.parent?.remove(this.stick);
      this.stick.userData.mesh?.geometry?.dispose();
      const m = this.stick.userData.mesh?.material;
      if (m && m.dispose && !m.__shared) m.dispose();
    }
    this.stick = null;
    this.stickRef = null;
    this.binding?.restore();
    this.binding = null;
  }

  // --- binding --------------------------------------------------------------

  /** Combat initialises after us, so the rig is picked up the frame it appears. */
  #tryBind(ctx) {
    const player = ctx.get('combat')?.player;
    if (!player || !player.root) return false;
    if (this.player === player && this.binding?.valid) return true;

    const binding = new RigBinding(player.root, player.bones);
    if (!binding.valid) return false;

    this.binding = binding;
    this.player = player;
    this.prevYaw = player.yaw ?? 0;
    this.#bindStick(ctx, binding, player);

    for (const s of [this.sprHips, this.sprSpine, this.sprChest, this.sprHead,
      this.sprArmL, this.sprArmR, this.sprLook]) s.reset();
    this.sprSquash.reset();
    return true;
  }

  /**
   * Take ownership of the weapon *pose* without taking ownership of the weapon.
   * combat builds and parents the stick; all we need from it are the shaft axis
   * and three points, measured rather than assumed.
   */
  #bindStick(ctx, binding, player) {
    let obj = player.stick;
    let markers = obj ? { tip: player.stickTip, butt: player.stickBase } : null;
    let built = false;

    if (!obj) {
      // Nobody supplied one. Build ours, attach it, and publish it so vfx and
      // audio still have something to hang trails and swishes off.
      if (!this.stick) this.stick = buildStick(ctx);
      if (this.stick && attachStick(binding, this.stick)) {
        obj = player.stick = this.stick;
        markers = { tip: this.stick.userData.tip, butt: this.stick.userData.butt };
        built = true;
      }
    }

    this.stick = obj ?? null;
    this.stickRef = obj ? describeStick(binding, obj, markers) : null;
    if (this.stickRef) this.stickRef.owned = built;
    this.leftGrip = this.stickRef ? computeGrip(binding, 'Left') : null;
    this.#calibrateFist();
  }

  /**
   * Pre-compute everything the fist cheat costs the weapon, once per bind.
   * Nothing here runs per frame; the corrections are constants.
   */
  #calibrateFist() {
    const s = this.stickRef;
    if (s) {
      // Remember the prop's authored scale so a re-bind never compounds.
      s.baseScale = s.baseScale ?? s.obj.scale.clone();
      this.shaftFist = this.shaftFist ?? new THREE.Vector3();
      const stretch = applyFistToAxis(FIST_R, s.shaftHand, this.shaftFist);
      s.obj.scale.copy(s.baseScale).divideScalar(stretch);

      // ...and the same for its POSITION, which was the one thing the fist
      // compensation missed. The club is a child of the hand, so the hand's
      // (1.36, 0.30, 1.38) squash multiplies the grip offset computeGrip
      // measured in *unscaled* hand space. The two errors compound in the worst
      // possible way: the 4.3cm along-the-fingers offset becomes 1.3cm, sliding
      // the grip back onto the wrist, while the 2.6cm palm offset becomes
      // 3.6cm, pushing the shaft off the palm. The result is a club lying
      // across the OUTSIDE of the fist instead of through it — which is exactly
      // what it looked like. The left grip below has always pre-divided; the
      // right hand simply never did.
      s.basePos = s.basePos ?? s.obj.position.clone();
      s.obj.position.set(
        s.basePos.x / FIST_R.x, s.basePos.y / FIST_R.y, s.basePos.z / FIST_R.z
      );
      // The pre-divide restores the offset computeGrip intended, but that offset
      // was itself authored by eye against a rig it did not measure. Re-centring
      // (below, once the pose exists) solves it instead of trusting it.
      this.gripCentred = false;
      // Length is calibrated lazily, on the first quiet frame — see
      // #holdStickLength. It cannot be derived here: the prop's own units are
      // centimetres, the bone chain carries the rig's ~0.009 global scale, and
      // multiplying those two guesses together produced a 126-METRE club.
      s.nominalLength = null;
    }
    const g = this.leftGrip;
    if (g) {
      this.leftAxisFist = this.leftAxisFist ?? new THREE.Vector3();
      applyFistToAxis(FIST_L, g.axis, this.leftAxisFist);
      // The palm marker rides the same scale, so pre-divide it to keep the
      // two-handed IK aiming at the point on the shaft it was measured against.
      g.positionFist = g.positionFist ?? g.position.clone();
      g.positionFist.set(
        g.position.x / FIST_L.x, g.position.y / FIST_L.y, g.position.z / FIST_L.z
      );
    }
  }

  // --- public API -----------------------------------------------------------

  /**
   * Start an action clip. Safe to call repeatedly — a re-request of the clip
   * that is already starting is ignored, so an event and a state change racing
   * to trigger the same swing produce one swing.
   */
  playClip(name, opts) {
    const clip = CLIPS[name];
    if (!clip) return;
    const a = this.action;
    if (a.clip === clip && a.time < 0.06 * (a.speed || 1)) return;
    a.clip = clip;
    a.time = 0;
    a.prevU = 0;
    a.target = 1;
    a.speed = opts?.speed ?? 1;
    a.hold = opts?.hold ?? false;
    a.firedImpact = false;
    // A new attack must read instantly; a death can afford to ease in.
    a.fadeIn = opts?.fade ?? (clip.name === 'death' ? 0.12 : 0.055);
    if (a.weight <= 0) a.weight = clip.name === 'death' ? 0 : 0.15;
    // anticipation kick: the body loads *before* the clip has moved anything
    if (clip.name.startsWith('attack') || clip.name === 'heavy') {
      this.sprSpine.kick(1.6, -0.9, 0);
      this.sprChest.kick(2.1, -1.2, 0);
    }
    return clip;
  }

  playAdditive(name, weight = 1) {
    const clip = CLIPS[name];
    if (!clip) return;
    // reuse the slot already running this clip so a rapid double-hit restarts
    // rather than stacking into a seizure
    let slot = this.additives.find((s) => s.clip === clip) ||
      this.additives.find((s) => !s.clip) || this.additives[0];
    slot.clip = clip;
    slot.time = 0;
    slot.weight = weight;
  }

  /** Kick every spring at once. `dir` +1 = we hit something, -1 = we got hit. */
  impact(strength = 1, dir = 1) {
    const s = strength;
    this.sprHips.kick(-2.2 * s * dir, 0.8 * s * dir, 0);
    this.sprSpine.kick(-5.5 * s * dir, 1.6 * s * dir, 0.8 * s);
    this.sprChest.kick(-7.5 * s * dir, 2.2 * s * dir, 1.2 * s);
    this.sprHead.kick(-9.5 * s * dir, 3.0 * s * dir, 1.6 * s);
    this.sprArmL.kick(6 * s * dir, -3 * s, -4 * s);
    this.sprArmR.kick(7 * s * dir, 3 * s, 4 * s);
    this.sprSquash.kick(3.2 * s);
  }

  /** World-space position of the business end. vfx/combat want this for trails. */
  getStickTip(out) {
    const s = this.stickRef;
    if (!s) return out.set(0, 0, 0);
    return out.copy(s.tip).applyMatrix4(s.obj.matrixWorld);
  }

  /** Both ends of the shaft, for swept hit tests and ribbon trails. */
  getStickSegment(outA, outB) {
    const s = this.stickRef;
    if (!s) { outA.set(0, 0, 0); outB.set(0, 0, 0); return false; }
    outA.copy(s.butt).applyMatrix4(s.obj.matrixWorld);
    outB.copy(s.tip).applyMatrix4(s.obj.matrixWorld);
    return true;
  }

  /** Current shaft direction in world space — vfx uses it to orient a swipe. */
  getStickDirection(out) {
    const s = this.stickRef;
    if (!s || !s.obj.parent) return out.set(0, 0, -1);
    return out.copy(s.shaftHand).transformDirection(s.obj.parent.matrixWorld).normalize();
  }

  /** Expose the current action for ui/audio ("is he mid-swing?"). */
  get currentAction() { return this.action.clip?.name ?? null; }

  // --- frame ----------------------------------------------------------------

  update(dt, ctx) {
    this.time += dt;

    // Monsters are posed only if `ai` is NOT animating them itself.
    //
    // `ai` grew per-brain `animate()` hooks with their own spring rigs, and it
    // runs before us in the update order — so posing them here as well meant
    // overwriting every eye pop, jiggle and hop gait it had just written, one
    // frame later. A monster that carries its own `anim` state is speaking for
    // itself; we only cover the ones that arrive as a bare bag of parts.
    const ai = ctx.get('ai');
    if (ai?.monsters) {
      const list = ai.monsters;
      this.monsters.advance(dt);
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (m && !m.anim) this.monsters.pose(m, dt);
      }
    }

    if (!this.#tryBind(ctx)) return;
    const p = this.player;
    const cfg = ctx.config.player;

    this.#readMotion(dt, p, cfg);
    this.#deriveActionsFromState(p);

    this.#locomotion(dt, cfg);
    this.#composeAction(dt);
    this.#procedural(dt, p, ctx);

    this.binding.apply(this.final);
  }

  /** IK runs after everything has settled, on final world transforms. */
  lateUpdate(dt, ctx) {
    if (!this.binding?.valid || !this.player) return;
    const root = this.player.root;
    root.updateWorldMatrix(true, true);
    const world = ctx.get('world');
    this.groundY = world?.groundHeight
      ? world.groundHeight(root.position.x, root.position.z)
      : root.position.y;
    this.#footIK(ctx, world);
    this.#stickAim(dt);
    this.#centreGripOnFist();
    this.#handIK();
    // Last, deliberately. The aim solvers rewrite the wrist's local rotation
    // against a parent chain that carries a NON-uniform scale, and a rotation
    // does not commute with a non-uniform scale — so the club's length changes
    // when it is aimed. Measuring before the aim corrected the wrong number and
    // drove the scale the wrong way; measuring after is the final word.
    this.#holdStickLength();
  }

  /**
   * Keep the club exactly one club long.
   *
   * Squash and stretch is written as bone scale, and bone scale is inherited: a
   * chest key of 1.08 on Spine2 travels down the shoulder, arm, forearm and
   * wrist and comes out as an 8% longer weapon. Measured across the clip set the
   * shaft was breathing between 1.10m and 1.28m — the heavy's windup visibly
   * grew the thing, which is the one prop on screen whose length the player is
   * using to judge whether a swing will reach.
   *
   * The correction is a single ratio against the length measured at bind, so it
   * absorbs the fist scale, the torso stretch and anything else the chain picks
   * up later, and it costs one square root a frame.
   */
  #holdStickLength() {
    const s = this.stickRef;
    if (!s || !s.baseScale) return;
    s.obj.updateWorldMatrix(true, false);
    this._v.copy(s.butt).applyMatrix4(s.obj.matrixWorld);
    this._v2.copy(s.tip).applyMatrix4(s.obj.matrixWorld);
    const len = this._v.distanceTo(this._v2);
    if (len < 1e-4) return;

    // Calibrate on the first frame where nothing is stretching the chain: with
    // no action clip running there is no torso squash to bake into the target.
    if (!s.nominalLength) {
      if (this.action.weight > 0.02 || len < 0.25 || len > 4) return;
      s.nominalLength = len;
      return;
    }
    const k = clamp(s.nominalLength / len, 0.55, 1.8);
    if (Math.abs(k - 1) < 0.004) return;
    // 70% of the error a frame. Full correction would be fine on its own, but
    // it is coupled to next frame's aim through the same scale, and a loop that
    // corrects itself completely every frame is one bad frame from ringing.
    s.obj.scale.multiplyScalar(1 + (k - 1) * 0.7);
    s.obj.updateWorldMatrix(true, false);
  }

  // --- motion analysis ------------------------------------------------------

  #readMotion(dt, p, cfg) {
    const b = this.binding;
    b.updateWorldFrame();
    b.worldAxis('fwd', this._fwd);
    b.worldAxis('right', this._right);
    b.worldAxis('up', this._up);

    const vel = p.vel;
    if (vel) {
      this._v.set(vel.x, 0, vel.z);
      this.velLocal.set(this._v.dot(this._right), vel.y, this._v.dot(this._fwd));
    } else {
      const s = (p.speed01 ?? 0) * cfg.sprintSpeed;
      this.velLocal.set(0, 0, s);
    }

    if (dt > 1e-5) {
      // Acceleration is noisy at 60Hz; smooth it before it drives a spring or
      // every stair-step in velocity becomes a visible twitch.
      this._v2.subVectors(this.velLocal, this.velPrev).divideScalar(dt);
      this.accel.x = damp(this.accel.x, clamp(this._v2.x, -60, 60), 14, dt);
      this.accel.z = damp(this.accel.z, clamp(this._v2.z, -60, 60), 14, dt);
      const yaw = p.yaw ?? 0;
      this.yawRate = damp(this.yawRate, clamp(angleDelta(yaw, this.prevYaw) / dt, -12, 12), 11, dt);
      this.prevYaw = yaw;
    }
    this.velPrev.copy(this.velLocal);

    this.speed = Math.hypot(this.velLocal.x, this.velLocal.z);

    // landing: squash, a jolt up the spine, and a recovery clip if the drop was
    // long enough to be worth acknowledging
    const grounded = p.grounded !== false;
    if (!grounded) this.airTime += dt;
    if (grounded && !this.prevGrounded) {
      const impactV = clamp(Math.abs(this.lastFallSpeed) * 0.16, 0.4, 2.2);
      this.sprSquash.kick(4.5 * impactV);
      this.sprSpine.kick(-4 * impactV, 0, 0);
      this.sprHead.kick(-6 * impactV, 0, 0);
      // never stomp an attack, dodge, stagger or death with a landing
      const busy = this.action.clip && this.action.weight > 0.2;
      if (this.airTime > 0.16 && !busy) this.playClip('land');
      this.airTime = 0;
    }
    if (!grounded && vel) this.lastFallSpeed = Math.min(this.lastFallSpeed, vel.y);
    else if (grounded) this.lastFallSpeed = 0;
    this.prevGrounded = grounded;

    // A taunt is a luxury: the moment the player asks to move, drop it.
    const a = this.action;
    if (a.clip && a.target > 0 && this.speed > 1.2 &&
      (a.clip.name === 'victory' || a.clip.name === 'land')) {
      a.target = 0;
      a.hold = false;
    }
  }

  /**
   * Combat may drive us purely through its state machine and never emit an
   * event, or emit events and never expose state. Both paths request the same
   * clips and playClip() de-duplicates, so either wiring works.
   */
  #deriveActionsFromState(p) {
    const state = p.state;
    if (state === this.prevState && p.comboIndex === this.prevCombo) {
      if (state === 'dead' && this.action.clip?.name !== 'death') this.playClip('death', { hold: true });
      return;
    }
    this.prevState = state;
    this.prevCombo = p.comboIndex;

    switch (state) {
      case 'attack': {
        const i = clamp(p.comboIndex ?? 0, 0, 3) | 0;
        this.playClip(i >= 3 ? 'heavy' : COMBO_CLIPS[i]);
        break;
      }
      case 'dodge': this.playClip('dodge'); break;
      case 'hit': this.playAdditive('flinch'); break;
      case 'dead': this.playClip('death', { hold: true }); break;
      default:
        // returning to idle/move cancels a held pose (revive, dodge ended early)
        if (this.action.hold && state) { this.action.hold = false; this.action.target = 0; }
        break;
    }
  }

  // --- layer 1: locomotion --------------------------------------------------

  #locomotion(dt, cfg) {
    const walk = cfg.walkSpeed, run = cfg.runSpeed, sprint = cfg.sprintSpeed;
    const speed = this.speed;

    let a, b, t;
    if (speed <= walk) { a = CLIPS.walk; b = CLIPS.walk; t = 0; }
    else if (speed <= run) { a = CLIPS.walk; b = CLIPS.run; t = smoothstep(walk, run, speed); }
    else { a = CLIPS.run; b = CLIPS.sprint; t = smoothstep(run, sprint * 0.98, speed); }

    // One shared phase across gaits — blending two cycles that are out of phase
    // is what produces the classic four-legged-man artefact.
    const cycle = a.cycle + (b.cycle - a.cycle) * t;
    const rate = clamp(speed / Math.max(cycle, 0.5), 0.42, 3.4);
    this.phase += dt * rate;
    if (this.phase > 1e6) this.phase -= 1e6;

    sampleClip(a, this.phase, this.tmpA);
    if (b !== a) { sampleClip(b, this.phase, this.tmpB); poseLerp(this.tmpA, this.tmpA, this.tmpB, t); }

    // idle keeps its own slow clock so it never syncs to the footfalls
    this.idleTime += dt;
    sampleClip(CLIPS.idle, this.idleTime / CLIPS.idle.duration, this.tmpC);

    const target = smoothstep(0.06, walk * 0.62, speed);
    const wasMoving = this.moveAmount;
    this.moveAmount = damp(this.moveAmount, target, 13, dt);
    this.#cueIdleBeat(wasMoving);
    poseLerp(this.base, this.tmpC, this.tmpA, this.moveAmount);

    this.#turnInPlace(dt);

    if (this.player.grounded === false) {
      // airborne overrides the legs but leaves the torso to the action layer
      sampleClip(CLIPS.airborne, this.time / CLIPS.airborne.duration, this.tmpB);
      poseBlend(this.base, this.tmpB, 0.9, MASK.lower);
    }

    poseCopy(this.final, this.base);
  }

  /**
   * Feet that step when you spin on the spot.
   *
   * A yaw change with no gait under it rotates both soles while they are glued
   * to the dirt, which is the loudest possible "this is a puppet" signal and it
   * fires every single time the player moves the mouse. Nobody pivots on two
   * feet: you weight one and swing the other round in steps.
   *
   * The phase is driven by ANGLE TURNED, not by time. That is what makes it feel
   * mechanical in the good sense — a slow drag produces slow deliberate steps, a
   * flick produces a scramble, and the number of steps always matches the number
   * of degrees, so the foot never travels a distance the turn did not pay for.
   */
  #turnInPlace(dt) {
    const rate = Math.abs(this.yawRate);
    // Only a turn made while standing is a pivot; at speed the gait already owns
    // the feet and cornering is the walk cycle's job.
    const still = 1 - smoothstep(0.4, 2.0, this.speed);
    const target = smoothstep(0.55, 2.6, rate) * still;
    this.turnW = damp(this.turnW, target, 10, dt);

    if (this.turnW <= 0.005) {
      this.turnW = 0;
      this.turnPhase = 0;      // always start the next pivot on the plant beat
      return;
    }
    if (rate > 0.25) this.turnDir = this.yawRate > 0 ? 1 : -1;
    this.turnPhase += (rate * dt) / TURN_CYCLE;
    if (this.turnPhase > 1e6) this.turnPhase -= 1e6;

    const clip = this.turnDir > 0 ? CLIPS.turnLeft : CLIPS.turnRight;
    sampleClip(clip, this.turnPhase, this.tmpB);
    poseBlend(this.base, this.tmpB, this.turnW, clip.mask);
  }

  /**
   * Put the idle loop where the good bit is about to happen.
   *
   * The club hoist is the best four seconds of animation in the game and at a
   * flat 9-second loop a player who stops for two seconds between fights sees it
   * roughly never. Shortening the loop helps; landing ON it helps more. So the
   * moment the character stops moving — while the idle is still only a quarter
   * blended in, so the jump is invisible — the clock is set a beat short of a
   * piece of business, alternating between the hoist and the look-around so
   * stopping twice does not play the same joke twice.
   */
  #cueIdleBeat(wasMoving) {
    if (!(wasMoving >= 0.75 && this.moveAmount < 0.75)) return;
    const d = CLIPS.idle.duration;
    const lead = 0.55 + (this.ctx?.rng?.range?.(0, 0.5) ?? 0.25);
    const beat = (this.idleBeat++ & 1) ? IDLE_GLANCE_AT : IDLE_HOIST_AT;
    this.idleTime = Math.max(0, beat * d - lead);
  }

  // --- layer 2 + 3: action and additive ------------------------------------

  #composeAction(dt) {
    const a = this.action;
    if (a.clip) {
      a.time += dt * a.speed;
      const u = a.time / a.clip.duration;

      if (!a.firedImpact && a.clip.impact > 0 && a.prevU < a.clip.impact && u >= a.clip.impact) {
        a.firedImpact = true;
        // The swing's own follow-through, independent of whether it connected.
        const heavy = a.clip.name === 'heavy' || a.clip.name === 'attack3';
        this.sprArmR.kick(heavy ? -16 : -9, heavy ? 9 : 5, 0);
        this.sprChest.kick(heavy ? -6 : -3, heavy ? 4 : 2, 0);
        this.sprSquash.kick(heavy ? 2.4 : 0.9);
      }
      a.prevU = u;

      if (u >= 1 && !a.hold) a.target = 0;
      const fade = a.target > a.weight ? a.fadeIn : a.fadeOut;
      a.weight += clamp((a.target - a.weight), -1, 1) * Math.min(1, dt / Math.max(fade, 1e-3));
      a.weight = clamp(a.weight, 0, 1);

      if (a.weight > 0.0015) {
        sampleClip(a.clip, u, this.tmpD);
        if (a.clip.additive) poseAdd(this.final, this.tmpD, a.weight, a.clip.mask);
        else poseBlend(this.final, this.tmpD, a.weight, a.clip.mask);
      } else if (a.target === 0) {
        a.clip = null;
        a.weight = 0;
      }
    }

    for (const s of this.additives) {
      if (!s.clip) continue;
      s.time += dt;
      const u = s.time / s.clip.duration;
      if (u >= 1) { s.clip = null; continue; }
      // fade the tail so a flinch never ends on a hard step
      const w = s.weight * (1 - smoothstep(0.72, 1, u));
      sampleClip(s.clip, u, this.tmpD);
      poseAdd(this.final, this.tmpD, w, s.clip.mask);
    }
  }

  // --- layer 4 + 5: procedural and springs ---------------------------------

  #procedural(dt, p, ctx) {
    const f = this.final;
    const B = BONE_INDEX;
    const actionW = this.action.weight;
    const alive = p.state !== 'dead';

    // ---- spring targets --------------------------------------------------
    // Inertia: the torso lags behind acceleration and leans into turns. These
    // are targets, not values — the spring supplies the overshoot for free.
    const leanPitch = clamp(-this.accel.z * 0.0075, -0.30, 0.30);
    const leanRoll = clamp(this.accel.x * 0.0060 + this.yawRate * 0.085 * smoothstep(0.4, 3, this.speed), -0.34, 0.34);
    const leanYaw = clamp(this.yawRate * 0.055, -0.22, 0.22);
    const live = alive ? 1 - actionW * 0.45 : 0;

    this.sprHips.update(dt, leanPitch * 0.28 * live, -leanYaw * 0.5 * live, leanRoll * 0.35 * live);
    this.sprSpine.update(dt, leanPitch * 0.5 * live, leanYaw * 0.35 * live, leanRoll * 0.55 * live);
    this.sprChest.update(dt, leanPitch * 0.62 * live, leanYaw * 0.5 * live, leanRoll * 0.7 * live);
    this.sprHead.update(dt, -leanPitch * 0.30 * live, leanYaw * 0.4 * live, -leanRoll * 0.55 * live);
    this.sprArmL.update(dt, -leanPitch * 0.5 * live, 0, -leanRoll * 0.4 * live);
    this.sprArmR.update(dt, -leanPitch * 0.5 * live, 0, leanRoll * 0.4 * live);
    const squash = this.sprSquash.update(dt, 0);

    poseAddEuler(f, B.Hips, this.sprHips.x, this.sprHips.y, this.sprHips.z);
    poseAddEuler(f, B.Spine, this.sprSpine.x * 0.55, this.sprSpine.y * 0.5, this.sprSpine.z * 0.55);
    poseAddEuler(f, B.Spine1, this.sprSpine.x * 0.45 + this.sprChest.x * 0.25, this.sprSpine.y * 0.5, this.sprSpine.z * 0.45);
    poseAddEuler(f, B.Spine2, this.sprChest.x * 0.75, this.sprChest.y * 0.7, this.sprChest.z * 0.75);
    poseAddEuler(f, B.Neck, this.sprHead.x * 0.45, this.sprHead.y * 0.45, this.sprHead.z * 0.45);
    poseAddEuler(f, B.Head, this.sprHead.x * 0.55, this.sprHead.y * 0.55, this.sprHead.z * 0.55);
    poseAddEuler(f, B.LeftArm, this.sprArmL.x, this.sprArmL.y, this.sprArmL.z);
    poseAddEuler(f, B.LeftForeArm, this.sprArmL.x * 0.45, this.sprArmL.y * 0.5, 0);
    poseAddEuler(f, B.RightArm, this.sprArmR.x, this.sprArmR.y, this.sprArmR.z);
    poseAddEuler(f, B.RightForeArm, this.sprArmR.x * 0.45, this.sprArmR.y * 0.5, 0);
    // shoulders trail the arms by a fraction — cheap, and it kills the
    // "arms bolted to a barrel" look completely
    poseAddEuler(f, B.LeftShoulder, this.sprArmL.x * 0.18, this.sprArmL.y * 0.2, this.sprArmL.z * 0.15);
    poseAddEuler(f, B.RightShoulder, this.sprArmR.x * 0.18, this.sprArmR.y * 0.2, this.sprArmR.z * 0.15);

    // ---- fists ------------------------------------------------------------
    // Written last of the pose-space work and never blended: a hand that is
    // sometimes a fist and sometimes a paddle is worse than either. See FIST_R.
    poseScaleBone(f, B.RightHand, FIST_R.x, FIST_R.y, FIST_R.z);
    poseScaleBone(f, B.LeftHand, FIST_L.x, FIST_L.y, FIST_L.z);

    // ---- squash & stretch -------------------------------------------------
    // Non-uniform bone scale: what the body loses in height it gains in width.
    if (Math.abs(squash) > 0.001) {
      const s = clamp(squash * 0.055, -0.22, 0.28);
      poseScaleBone(f, B.Hips, 1 + s * 0.55, 1 - s * 0.75, 1 + s * 0.5);
      poseScaleBone(f, B.Spine1, 1 + s * 0.35, 1 - s * 0.45, 1 + s * 0.3);
      poseScaleBone(f, B.Head, 1 + s * 0.28, 1 - s * 0.34, 1 + s * 0.28);
      f.off[1] -= clamp(s, -0.1, 0.2) * 0.11;
    }

    // ---- breathing --------------------------------------------------------
    // Only while relatively still; during a sprint the gait already supplies
    // more chest motion than a breath ever could.
    const calm = (1 - this.moveAmount) * (1 - actionW) * (alive ? 1 : 0);
    if (calm > 0.01) {
      const br = Math.sin(this.time * 1.55) * calm;
      const br2 = Math.sin(this.time * 1.55 - 0.5) * calm;
      poseAddEuler(f, B.Spine1, br * 0.018, 0, 0);
      poseAddEuler(f, B.Neck, -br2 * 0.020, 0, 0);
      poseScaleBone(f, B.Spine1, 1 + br * 0.012, 1 + br * 0.006, 1 + br * 0.012);
      poseAddEuler(f, B.LeftShoulder, 0, 0, -br2 * 0.030);
      poseAddEuler(f, B.RightShoulder, 0, 0, br2 * 0.030);
      f.off[1] += br * 0.004;
    }

    // ---- look-at ----------------------------------------------------------
    let ty = 0, tp = 0;
    if (alive) {
      const tgt = this.#lookTarget(ctx);
      if (tgt) {
        this._v.subVectors(tgt, this._v2.setFromMatrixPosition(this.#eyeBone().matrixWorld));
        const dist = this._v.length();
        if (dist > 0.3) {
          this._v.divideScalar(dist);
          const fwdDot = this._v.dot(this._fwd);
          const rightDot = this._v.dot(this._right);
          const upDot = this._v.dot(this._up);
          if (fwdDot > -0.1) {
            ty = clamp(-Math.atan2(rightDot, Math.max(fwdDot, 0.05)), -0.85, 0.85);
            tp = clamp(Math.atan2(upDot, Math.max(fwdDot, 0.05)), -0.5, 0.6);
          }
        }
      }
    }
    // aim damped by how busy the body is; a mid-swing head-turn looks robotic
    const lookW = alive ? (1 - actionW * 0.6) : 0;
    this.sprLook.update(dt, ty * lookW, tp * lookW, 0);
    const ly = this.sprLook.x, lp = this.sprLook.y;
    poseAddEuler(f, B.Spine2, lp * 0.12, ly * 0.22, 0);
    poseAddEuler(f, B.Neck, lp * 0.42, ly * 0.36, ly * 0.10);
    poseAddEuler(f, B.Head, lp * 0.5, ly * 0.42, ly * 0.14);
  }

  /** Head if the rig has one, else the neck — Head is not a required bone. */
  #eyeBone() { return this.binding.bones.Head || this.binding.bones.Neck; }

  /** Nearest live monster, else a point out in front. Drives the head. */
  #lookTarget(ctx) {
    const list = ctx.get('ai')?.monsters;
    const eye = this._v3.setFromMatrixPosition(this.#eyeBone().matrixWorld);
    let best = null, bestD = 169;   // 13m, squared
    if (list) {
      for (let i = 0; i < list.length; i++) {
        const m = list[i];
        if (!m || m.alive === false || !m.pos) continue;
        const dx = m.pos.x - eye.x, dz = m.pos.z - eye.z;
        const d = dx * dx + dz * dz;
        if (d < bestD) { bestD = d; best = m; }
      }
    }
    if (best) {
      return this._target.set(best.pos.x, best.pos.y + (best.radius ?? 0.5) * 1.15, best.pos.z);
    }
    if (this.speed > 0.8) {
      // look where you're going
      return this._target.copy(eye).addScaledVector(this._fwd, 6).setY(eye.y + 0.1);
    }
    return null;
  }

  // --- layer 6: IK ----------------------------------------------------------

  #footIK(ctx, world) {
    const b = this.binding;
    const p = this.player;
    let clipPlant = this.action.clip
      ? 1 - this.action.weight * (1 - this.action.clip.plant)
      : 1;
    // A pivot step deliberately lifts a foot ~10cm — inside the window where the
    // planter still thinks it is near enough the floor to drag back down. Let go
    // of it, or the shuffle solves itself into the same skate it replaced.
    clipPlant *= 1 - this.turnW * 0.7;
    if (clipPlant <= 0.02 || p.grounded === false) return;

    const gh = world?.groundHeight ? (x, z) => world.groundHeight(x, z) : null;
    const baseGround = this.groundY;
    const lToe = b.bones.LeftToeBase_end || b.bones.LeftToeBase;
    const rToe = b.bones.RightToeBase_end || b.bones.RightToeBase;

    this.#plantFoot(b.bones.LeftUpLeg, b.bones.LeftLeg, b.bones.LeftFoot, lToe, gh, baseGround, clipPlant);
    this.#plantFoot(b.bones.RightUpLeg, b.bones.RightLeg, b.bones.RightFoot, rToe, gh, baseGround, clipPlant);
  }

  #plantFoot(hip, knee, foot, toe, gh, baseGround, clipPlant) {
    if (!hip || !knee || !foot) return;
    const b = this.binding;
    this._v.setFromMatrixPosition(foot.matrixWorld);   // ankle, world

    const ground = gh ? gh(this._v.x, this._v.z) : baseGround;
    const rise = ground - baseGround;                  // local slope under this foot

    // How far the foot floats above the height the REST pose says it touches
    // down at. Ankle and toe are tested separately, so whichever joint is
    // nearest contact governs the solve and a heel-strike stays a heel-strike.
    let float = this._v.y - ground - (b.restY.get(foot) ?? 0.09);
    if (toe) {
      this._v2.setFromMatrixPosition(toe.matrixWorld);
      const toeFloat = this._v2.y - ground - (b.restY.get(toe) ?? 0);
      if (toeFloat < float) float = toeFloat;
    }

    // Only a foot FK says is near the floor gets planted; a swinging leg must
    // stay swinging or the walk turns into a shuffle.
    const plant = (1 - smoothstep(0.015, 0.20, float)) * clipPlant;
    if (plant <= 0.02) return;

    const lift = clamp(-float, -0.22, 0.22);
    this._target.set(this._v.x, this._v.y + lift, this._v.z);

    captureWorldQuat(foot, this._qFoot);
    twoBoneIK(hip, knee, foot, this._target, plant, this._fwd);
    restoreWorldQuat(foot, this._qFoot, plant);

    if (!toe) return;

    // Settle the sole. A foot the pose already wants flat gets levelled onto
    // the ground (and tipped by the local slope); a foot mid heel-strike, where
    // the toe is deliberately high, is left completely alone.
    this._v.setFromMatrixPosition(foot.matrixWorld);
    this._v2.setFromMatrixPosition(toe.matrixWorld);
    const toeFloat = this._v2.y - ground - (b.restY.get(toe) ?? 0);
    const wantsFlat = 1 - smoothstep(0.02, 0.13, Math.abs(toeFloat));
    const slope = clamp(Math.abs(rise) * 7, 0, 1);
    // The pose is rebuilt from scratch every frame, so this correction is
    // re-derived rather than accumulated: the weight IS the steady-state
    // fraction of the error removed. 0.85 leaves a centimetre, which reads as
    // a sole with give in it rather than a foot welded to the floor.
    const w = plant * Math.max(wantsFlat * 0.85, slope * 0.9);
    if (w <= 0.02) return;

    this._aim.subVectors(this._v2, this._v);
    if (this._aim.lengthSq() < 1e-8) return;
    this._aim.normalize();
    // drop the toe to its rest height relative to the ankle, then tip by slope
    const restDrop = (b.restY.get(toe) ?? 0) - (b.restY.get(foot) ?? 0.09);
    const len = this._v.distanceTo(this._v2) || 1;
    this._aim.set(this._aim.x, restDrop / len + rise * 1.2, this._aim.z).normalize();
    this._v3.copy(toe.position).normalize();       // toe direction in foot-local space
    aimBone(foot, this._v3, this._aim, w);
  }

  /**
   * Point the shaft where the pose asked it to.
   *
   * The wrist takes most of the correction and the forearm a fraction of it, so
   * the fix reads as a natural forearm roll rather than a snapped wrist. The
   * arm keys still own the *hand's* path through space; this only owns which
   * way the lever on the end of it is facing — which is the part an audience
   * actually watches during a swing.
   */
  /**
   * Slide the club along its own perpendicular until the shaft passes through
   * the centre of the fist.
   *
   * Every previous attempt at the grip tuned constants by eye — GRIP.intoPalm,
   * GRIP.alongFingers — and every one of them left the shaft lying across the
   * OUTSIDE of the fist, because the number they were authored against was the
   * wrist, not the fist centre. Measured: 3.1cm off, on a fist about 4cm across.
   *
   * This solves it instead. The fist centre is half a squashed finger length
   * along the hand's local +Y; the correction is the vector from the nearest
   * point on the shaft to that centre, expressed in the stick's parent space.
   * Translating the club cannot rotate it, so the shaft direction is unchanged
   * and a single pass is exact — no iteration, no tuning.
   *
   * Runs once per calibration rather than per frame: the offset is a property
   * of the rig and the prop, not of the pose.
   */
  #centreGripOnFist() {
    if (this.gripCentred) return;
    const s = this.stickRef;
    const hand = this.binding?.bones?.RightHand;
    if (!s?.obj || !hand) return;

    const end = this.binding.bones.RightHand_end;
    const fingerLen = end?.position?.y;
    if (!fingerLen) return;

    hand.updateWorldMatrix(true, false);
    s.obj.updateWorldMatrix(false, false);

    // Fist centre, world. hand.matrixWorld already carries the fist squash, so
    // the unscaled half-length lands in the right place automatically.
    this._v.set(0, fingerLen * 0.5, 0).applyMatrix4(hand.matrixWorld);

    // Shaft: origin + normalised local +Y, both in world.
    this._v2.setFromMatrixPosition(s.obj.matrixWorld);
    this._v3.set(0, 1, 0).transformDirection(s.obj.matrixWorld).normalize();

    // Nearest point on the shaft line to the fist centre.
    const along = this._target.copy(this._v).sub(this._v2).dot(this._v3);
    this._target.copy(this._v2).addScaledVector(this._v3, along);

    // Correction, converted from world into the hand's local space by taking
    // the difference of the two points *after* the inverse transform — which
    // handles the hand's non-uniform scale correctly, where a direction
    // transform would not.
    _mInv.copy(hand.matrixWorld).invert();
    this._v.applyMatrix4(_mInv);         // fist centre, hand-local
    this._target.applyMatrix4(_mInv);    // nearest shaft point, hand-local
    s.obj.position.add(this._v.sub(this._target));

    s.basePos = s.obj.position.clone();  // so a re-calibration starts from here
    this.gripCentred = true;
  }

  #stickAim(dt) {
    const s = this.stickRef;
    if (!s) return;
    const aim = this.final.aim;
    const w = aim[3];
    if (w <= 0.02) return;

    const b = this.binding;
    const hand = b.bones.RightHand, fore = b.bones.RightForeArm;
    if (!hand || !fore) return;

    // Let the right-arm spring shake the club as well. Without this the solver
    // irons every impact recoil out of the weapon at exactly the moment the
    // audience is watching it — the arm would ring and the club would not.
    const sp = this.sprArmR;
    this._e.set(sp.x * 0.55, sp.y * 0.55, sp.z * 0.4, 'ZYX');
    this._v.set(aim[0], aim[1], aim[2]).applyEuler(this._e);

    // character space -> world:  x = right, y = up, z = back
    this._aim.set(0, 0, 0)
      .addScaledVector(this._right, this._v.x)
      .addScaledVector(this._up, this._v.y)
      .addScaledVector(this._fwd, -this._v.z);
    if (this._aim.lengthSq() < 1e-8) return;
    this._aim.normalize();

    // forearm first, at a fraction of the weight: the shaft direction expressed
    // in forearm space is the hand-space axis carried through the wrist.
    const shaft = this.shaftFist ?? s.shaftHand;
    this._v3.copy(shaft).applyQuaternion(hand.quaternion);
    aimBone(fore, this._v3, this._aim, w * 0.38);

    // ---- keep the tip out of the dirt ------------------------------------
    // A 1.2m club swung down from chest height physically cannot stop at the
    // floor, so the biggest poses (the heavy slam, the finisher) will always
    // want to bury it. Rather than water those poses down — the whole point of
    // them is the commitment — the elevation is raised only as far as it has to
    // be, per frame. The pose keeps its intent; the tip lands ON the ground
    // instead of through it, which is exactly where an impact should read.
    //
    // Two passes, because rotating the wrist also moves the butt a few
    // centimetres and one pass leaves that error on the table.
    this.#clampAimToGround(s);
    aimBone(hand, shaft, this._aim, w);
    this.#clampAimToGround(s);
    aimBone(hand, shaft, this._aim, w);

    // ---- roll the palm onto the shaft ------------------------------------
    // Aiming fixes which way the club points and says nothing about which way
    // the hand is facing around it, so the stub fingers ended up on the far side
    // of the wood with the palm turned out — the club balanced on the back of
    // the hand. Rolling about the shaft's own axis cannot disturb the aim by
    // definition, so this is free: it only decides which side of the club the
    // knuckles are on, and the answer is "the side the audience can see".
    if (this.gripRoll) {
      this._q.setFromAxisAngle(shaft, this.gripRoll * w);
      hand.quaternion.multiply(this._q);
      hand.updateMatrixWorld(true);
    }
  }

  /** Raise `_aim` until the tip clears the ground. */
  #clampAimToGround(s) {
    s.obj.updateWorldMatrix(true, false);
    this._v2.copy(s.butt).applyMatrix4(s.obj.matrixWorld);
    this._v.copy(s.tip).applyMatrix4(s.obj.matrixWorld);
    const shaftLen = this._v2.distanceTo(this._v);
    if (shaftLen < 1e-4) return true;
    const needY = (this.groundY + 0.025 - this._v2.y) / shaftLen;
    if (this._aim.y >= needY || needY >= 0.999) return true;
    const wantH = Math.sqrt(Math.max(0, 1 - needY * needY));
    const horiz = Math.hypot(this._aim.x, this._aim.z);
    const k = horiz > 1e-5 ? wantH / horiz : 0;
    this._aim.set(this._aim.x * k, needY, this._aim.z * k);
    return false;
  }

  /**
   * Both hands on the stick during two-handed swings. The left hand is IK'd to
   * the grip marker, then rolled so its shaft axis matches the real shaft —
   * position alone leaves the wrist looking snapped.
   */
  #handIK() {
    const a = this.action;
    const s = this.stickRef;
    const w = (a.clip?.twoHanded ?? 0) * a.weight;
    if (w <= 0.02 || !s || !s.obj.parent || !this.leftGrip) return;
    const b = this.binding;
    const hand = b.bones.LeftHand;
    const arm = b.bones.LeftArm, fore = b.bones.LeftForeArm;
    if (!hand || !arm || !fore) return;

    s.obj.updateWorldMatrix(true, false);
    this._grip.copy(s.grip2).applyMatrix4(s.obj.matrixWorld);

    // where the left palm currently is, in world (the marker is pre-divided by
    // the left fist scale, which the hand's matrix re-applies)
    this._v.copy(this.leftGrip.positionFist ?? this.leftGrip.position)
      .applyMatrix4(hand.matrixWorld);
    this._v2.setFromMatrixPosition(hand.matrixWorld);
    this._target.copy(this._v2).add(this._grip).sub(this._v);

    twoBoneIK(arm, fore, hand, this._target, w, this._fwd);

    // align the palm's shaft axis with the actual shaft. transformDirection
    // carries the hand's scale, so the *unscaled* shaft axis is the right input
    // here — unlike aimBone below, which works in the scale-free rotation.
    this._aim.copy(s.shaftHand).transformDirection(s.obj.parent.matrixWorld).normalize();
    aimBone(hand, this.leftAxisFist ?? this.leftGrip.axis, this._aim, w * 0.55);
  }

  /** Pose one creature on demand — `ai` may call this directly for spawns. */
  poseMonster(monster, dt) {
    this.monsters.pose(monster, dt);
  }
}
