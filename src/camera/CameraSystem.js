import * as THREE from 'three';
import { EV } from '../core/events.js';
import { CameraCollider } from './CameraCollider.js';
import { ShakeRig } from './ShakeRig.js';
import { Handheld } from './Handheld.js';
import { Spring1, SpringVec3, damp, clamp, smoothstep, wrapAngle } from './springs.js';

/**
 * Third-person action camera.
 *
 * Runs in `lateUpdate` only. Everything upstream — combat's transform, anim's
 * final pose, world's reactions — has settled by then, so the rig reads a
 * finished frame. A camera that follows in `update` is chasing a position that
 * something later in the frame is still going to change, and the resulting
 * one-frame disagreement is exactly what "juddery camera" means.
 *
 * The rig is a chain of independent smoothers rather than one big lerp:
 *
 *   subject  ──spring(followStiffness)──▶ orbit pivot ──orbit(yaw,pitch,dist)──▶ position
 *      └──────spring(lookStiffness)─────▶ look point
 *
 * Position and aim are smoothed separately and the aim is tighter. That split is
 * what makes a fast strafe feel weighty (the body of the shot lags a little)
 * without ever feeling like the player is being aimed by someone else (the
 * subject stays nailed to the same part of the screen).
 *
 * Time base: the follow uses scaled `dt` so the rig freezes with the world during
 * hitstop, while shake, FOV and recoil use unscaled time so the freeze frame is
 * alive with impact instead of being a dead pause.
 */

// --- rig geometry -----------------------------------------------------------
const LOOK_HEIGHT = 1.34;        // upper chest of the 1.8m rig; aiming at the feet-origin looks down at nothing
const MIN_DISTANCE = 1.15;       // never closer than this to the look point — the near plane must clear the player
const FLOOR_CLEARANCE = 0.42;    // keeps the near plane above the ground on steep down-angles
const TELEPORT_DIST = 8;         // subject jump beyond this is a respawn, not movement: snap, don't sweep across the arena

// --- composition ------------------------------------------------------------
// Config carries the *rig* (boom length, boom height, look sensitivity limits);
// the numbers below are the *shot*, and the shot is the camera's to author. They
// are expressed as factors on config rather than replacements so a live tweak to
// `config.camera` still moves the framing in the direction the tweaker expected.
//
// What the defaults were doing wrong, from the pass-2 stills: the subject sat
// dead centre at 26% of frame height with the horizon slicing the frame in half,
// which is the framing of a debug orbit cam, not of an action game.
// Screen geometry these produce at 16:9, standing still: horizon at 18% from the
// top, the worker's hat at 41% and his boots at 73%, so he covers about a third
// of frame height and sits 9% of frame width left of centre.
const DIST_SCALE = 0.78;         // 5.6m boom → 4.4m. A stick has ~2m of reach; sitting further back than that reads as a spectator.
const PITCH_BASE = 0.19;         // ~11° of boom elevation → ~16° of look-down. Buys ground, spends sky.
const SHOULDER_SCALE = 1.55;     // 0.55 → 0.85m of lateral boom
const LOOK_SHOULDER = 0.92;      // fraction of the boom offset the *aim* also carries; this product is what actually
                                 // decides how far off centre the subject sits — 0.78m here, ~9% of frame width.
const HEIGHT_SCALE = 0.86;       // 2.05 → 1.76m of boom height: eye level, not drone level. A tall boom flattens the
                                 // monsters into the floor plan and is the difference between a brawl and a board game.
const FOLLOW_SCALE = 1.35;       // config's 9.5 leaves ~1.5m of trail at sprint; the lead layer below is a better way to buy that look
const LOOK_SCALE = 1.15;

// --- anticipation -----------------------------------------------------------
const LEAD_TIME = 0.13;          // seconds of velocity the shot looks ahead by
const LEAD_MAX = 0.85;           // metres, hard cap
const LEAD_RATE = 3.4;           // how fast the lead builds and releases
const LEAD_PIVOT = 0.62;         // the boom dollies less than the aim pans: the shot leans ahead rather than sliding ahead

// --- death -------------------------------------------------------------------
const DEATH_DIST = 2.4;
const DEATH_PITCH = 0.17;
const DEATH_YAW_RATE = 0.085;    // rad/s of slow orbit while the game-over card is up

// --- collision --------------------------------------------------------------
const REBUILD_INTERVAL = 0.6;    // props are static, but the near-field instance harvest follows the player, so re-walk a little faster than once a second
const PULL_IN_RATE = 34;         // fast: a frame of lag here puts wall interior on screen
const EASE_OUT_RATE = 2.4;       // slow: popping back out is the nauseating direction
const EASE_OUT_DELAY = 0.16;     // ride out doorways and thin pillars without a visible bounce

// --- framing / assist -------------------------------------------------------
const ENGAGE_RADIUS = 13;
const ENGAGE_R2 = ENGAGE_RADIUS * ENGAGE_RADIUS;
const FRAME_BIAS = 0.34;         // how far toward the threat centroid the aim drifts
const FRAME_BIAS_MAX = 1.6;      // metres — hard cap so a distant threat can't drag the shot off the player
// Fitting the whole brawl on screen is a trap. Pass-2 stills measured the boom at
// ~7.8m during a three-monster fight, which puts the 1.8m player at 18% of frame
// height with half the frame spent on empty dirt — the shot of a spectator, not a
// fighter. A shipped brawler keeps the hero at ~30% and lets the flankers leave
// frame; the threat arrows and the aim bias are what tell you they are still there.
const FRAME_SPREAD_GAIN = 0.20;  // extra boom per metre of fight radius beyond FRAME_SPREAD_FREE
const FRAME_SPREAD_FREE = 2.6;   // a fight this tight already fits the frame
const FRAME_SPREAD_MAX = 0.85;   // metres of extra boom the framing may ever ask for
const ENGAGE_WIDEN = 0.28;       // metres of boom bought by being in a fight at all
const SPEED_WIDEN = 0.38;        // ditto, by running
const SPREAD_RANGE = ENGAGE_RADIUS * 0.62;   // 8.1m — past here a monster is not part of *this* fight
const SPREAD_FADE = ENGAGE_RADIUS * 0.47;    // 6.1m — where its vote starts fading out
const SPREAD_RATE = 3.2;         // 1/s easing on the fight radius
const CROWD_RATE = 2.6;          // 1/s easing on the head count
const ASSIST_RADIUS = 9.5;
const ASSIST_CONE = 1.35;        // rad; beyond this the player is deliberately facing away, so don't fight them
const ASSIST_CONE_SWING = 2.1;   // committing to an attack widens what the rig is willing to help frame
const MANUAL_LOOK_HOLD = 0.40;   // seconds of assist suppression after the player touches the stick/mouse
const RECOIL_OMEGA = 18;
const ROLL_OMEGA = 15;
const KICK_OMEGA = 13;           // impact dolly settle rate
const KICK_RANGE = 0.5;          // metres; also the extra length the collision sweep probes
const PREDICT_TIME = 0.17;       // seconds of look-ahead on the obstruction sweep
const PREDICT_YAW_MAX = 0.35;    // rad; ceiling on how far ahead of a flick the probe may aim
// --- subject occlusion by actors --------------------------------------------
// A crane alone cannot clear a wide body: a Gloop is ~2.3m across and a 6° lift
// at 4.5m of boom moves the lens 47cm, which does nothing. What actually clears a
// blocker is *parallax* — the near body slides across the frame far faster than
// the subject does — so the rig peeks sideways as well as up, and pushes or pulls
// the boom depending on which end of the shot the offender is standing at.
const BLOCK_PITCH = 0.22;        // rad of crane at full block (~12.6°), signed like the peek
const BLOCK_YAW = 0.24;          // rad of lateral peek at full block; ~1.2m of lens travel at a 5m boom
const BLOCK_DIST = 0.95;         // metres of boom traded — signed, see #probeBlockers
const BLOCK_IN_RATE = 7;         // fast enough to matter within a swing
const BLOCK_OUT_RATE = 2.2;      // slow enough that a monster jogging past does not pump the shot
// The cone around the look point that must stay unobstructed. 0.95m is the
// player's shoulders plus his swing arc — clearing only the body still hides the
// stick, and the stick is where the read is.
const SUBJECT_CLEAR = 0.95;
// Crowding the lens is measured as the fraction of the frame's half-height that
// the body's own angular radius covers, not as a distance in metres — a 0.5m
// Gnash at 1m and a 0.92m Baron at 1.9m ruin the shot identically and metres
// cannot say so. Below LO it is a creature in the scene; above HI it is a wall of
// flesh. In the pass-2 impact stills a Gloop sat 1.6m off the lens at ~1.15 of
// half-frame and ate a third of the picture while the fight happened behind it.
const LENS_FRAME_LO = 0.35;
const LENS_FRAME_HI = 0.95;
// Steering radius → visual bulk. `m.radius` is what the monster walks with; the
// mesh (belly, eye stalks, arms) is about 45% wider, and it is the mesh that
// blocks the shot.
const BLOCKER_BULK = 1.45;
const LEAN_PER_MS = 0.0034;      // rad of roll per m/s of lateral travel
const LEAN_PER_RADS = 0.020;     // rad of roll per rad/s of look rate
const LEAN_MAX = 0.021;          // ~1.2 degrees, and never more

// --- boom clearance disc ------------------------------------------------------
// Weights of the five probes that stand in for the lens aperture. They sum to 1;
// the centre is worth about a third because it is the one that must never end up
// inside anything. See #clearance for why a single sweep is not enough.
const FEELER_CENTRE = 0.36;
const FEELER_RIM = 0.16;

// Module-scope scratch. Nothing in the per-frame path allocates.
const _subject = new THREE.Vector3();
const _pivot = new THREE.Vector3();
const _lookPoint = new THREE.Vector3();
const _camPos = new THREE.Vector3();
const _flyTarget = new THREE.Vector3();
const _euler = new THREE.Euler(0, 0, 0, 'YXZ');
const _quat = new THREE.Quaternion();

export class CameraSystem {
  static name = 'camera';

  /** orbit yaw, radians, matches the engine convention (0 = looking toward -Z) */
  yaw = 0;
  /** orbit elevation: >0 places the camera above the pivot, looking down */
  pitch = PITCH_BASE;
  /** current soft-lock subject, or null — combat/UI may read this for a reticle */
  target = null;

  #ctx = null;
  #unsub = [];

  #collider = new CameraCollider();
  #shake = new ShakeRig();
  #handheld = new Handheld();

  #posAnchor = new SpringVec3(new THREE.Vector3());
  #lookAnchor = new SpringVec3(new THREE.Vector3());
  #recoil = new SpringVec3(new THREE.Vector3());
  #rollKick = new Spring1(0);
  #fovPunch = new Spring1(0);
  #distKick = new Spring1(0);
  #punchOmega = 16;

  #dist = 0;
  #outDelay = 0;
  #shoulderScale = 1;
  #engage = 0;
  #fovSprint = 0;
  #manualLook = 0;
  #assistBoost = 0;
  #swingSide = 1;
  #leadX = 0;
  #leadZ = 0;
  #velX = 0;
  #velZ = 0;
  #yawVel = 0;
  #lean = 0;
  #death = 0;
  #dying = false;
  #blocked = 0;
  #blockLat = 0;      // smoothed lateral peek, -1..1 (+1 = orbit toward camera-right)
  #blockPush = 0;     // smoothed boom trade, -1..1 (+1 = back off, -1 = duck past)
  #blockVert = 0;     // smoothed crane, -1..1 (+1 = lift the lens)
  #blockLatT = 0;
  #blockPushT = 0;
  #blockVertT = 0;

  #threatDist = Infinity;
  #threatCount = 0;
  #threatSpread = 0;   // eased fight radius, metres
  #threatCrowd = 0;    // eased 0..1 head count
  #threatCX = 0;
  #threatCZ = 0;
  #targetPos = new THREE.Vector3();
  #lastSubject = new THREE.Vector3();

  #rebuildTimer = 0;
  // Debug taps. Written once per frame, read only by the capture harness; the
  // rig never reads them back, so they cost three stores and nothing else.
  #dbgClear = 0;
  #dbgAhead = 0;
  #dbgWant = 0;
  #dbgRebuilds = 0;
  #snap = true;
  #wasFree = false;
  #freePos = new THREE.Vector3();
  #freeVel = new THREE.Vector3();
  #freeYaw = 0;
  #freePitch = 0;

  init(ctx) {
    this.#ctx = ctx;
    const cfg = ctx.config.camera;

    // Start behind whatever facing the player was authored with, so frame one is
    // already a correct shot rather than a swing into place.
    const player = ctx.get('combat')?.player;
    if (player && typeof player.yaw === 'number') this.yaw = player.yaw;
    this.pitch = clamp(PITCH_BASE, cfg.minPitch, cfg.maxPitch);
    this.#dist = cfg.distance * DIST_SCALE;

    const on = (evt, fn) => this.#unsub.push(ctx.events.on(evt, fn));
    on(EV.SHAKE, this.#onShake);
    on(EV.FOV_PUNCH, this.#onFovPunch);
    on(EV.HIT, this.#onHit);
    on(EV.KILL, this.#onKill);
    on(EV.PLAYER_DAMAGED, this.#onPlayerDamaged);
    on(EV.ATTACK, this.#onAttack);
    on(EV.DODGE, this.#onDodge);
    // Geometry changes between waves; re-harvest then rather than polling harder.
    on(EV.WAVE_START, () => { this.#rebuildTimer = 0; });
    on(EV.READY, () => { this.#rebuildTimer = 0; this.#snap = true; this.#dying = false; this.#death = 0; });
    on(EV.PLAYER_DIED, () => { this.#dying = true; });

    this.#collider.rebuild(ctx);

    ctx.camera.fov = cfg.fov;
    ctx.camera.updateProjectionMatrix();
  }

  // ---------------------------------------------------------------- events --

  #onShake = (p) => {
    if (!p) return;
    this.#shake.add(p.amplitude ?? 0.3, p.duration ?? 0.35, p.frequency ?? 0);
  };

  #onFovPunch = (p) => {
    if (!p) return;
    const base = this.#ctx?.config?.camera?.fov ?? 58;
    const raw = p.fov ?? 0;
    // The payload documents `fov` without saying absolute or relative. Anything
    // large enough to be a plausible whole field of view is read as a target;
    // anything small is read as an offset. Both callers get what they meant.
    const delta = Math.abs(raw) > 25 ? raw - base : raw;
    this.#punch(delta, p.duration ?? 0.25);
  };

  #onHit = (p) => {
    // `attacker` identity varies with however combat models its actors, but the
    // player is the only thing that deals damage to monsters in this game, so
    // "the target isn't the player" is a reliable read of "we landed one".
    const player = this.#ctx?.get('combat')?.player;
    const landedByPlayer = !player || p?.target !== player;
    if (!landedByPlayer) return;   // being hit is handled by PLAYER_DAMAGED

    const heavy = !!p?.heavy;
    this.#shake.add(heavy ? 0.44 : 0.21, heavy ? 0.40 : 0.24, heavy ? 19 : 28);

    // Recoil rides *against* the swing: the stick drives through the monster, the
    // rig gets shoved back. Small — 10cm at the peak — but it is the difference
    // between a hit that connects and a hit that overlaps.
    const d = p?.dir;
    if (d) {
      const len = Math.hypot(d.x || 0, d.y || 0, d.z || 0);
      if (len > 1e-4) {
        const k = (heavy ? 5.6 : 2.4) / len;
        this.#recoil.impulse(-d.x * k, -(d.y || 0) * k * 0.3, -d.z * k);
      }
    }
    this.#rollKick.impulse(this.#swingSide * (heavy ? 1.5 : 0.65));
    this.#punch(heavy ? -3.4 : -1.2, heavy ? 0.34 : 0.2);
    // Dolly in on contact. FOV punch alone changes perspective without changing
    // parallax, which reads as a lens trick; moving the boom as well makes the
    // background actually slide and the hit land in the world instead of on the
    // screen. Peak is ~12cm on a heavy — felt, not seen.
    this.#distKick.impulse(heavy ? -3.6 : -1.5);
  };

  #onKill = () => {
    this.#shake.add(0.5, 0.5, 16);
    this.#punch(-4.2, 0.42);
    this.#distKick.impulse(-4.2);
  };

  #onPlayerDamaged = (p) => {
    const amt = clamp((p?.amount ?? 10) / 30, 0.25, 1);
    this.#shake.add(0.34 + amt * 0.3, 0.45, 15);
    // Widen rather than punch in: the world opening up reads as losing composure.
    this.#punch(3.4 * amt, 0.34);
    this.#rollKick.impulse(-this.#swingSide * 1.1);
    this.#distKick.impulse(2.6 * amt);   // shoved back — the opposite sign to landing one, so the two never read alike
  };

  #onAttack = (p) => {
    // Alternate the roll direction with the combo step so a four-hit chain doesn't
    // kick the same way four times and start looking like a tic.
    this.#swingSide = ((p?.index ?? 0) % 2 === 0) ? 1 : -1;
    this.#assistBoost = 0.3;
    // Anticipation: the boom eases in on the windup so the swing has somewhere to
    // travel to. Tiny, and it is spent by the time the hit's own kick arrives.
    this.#distKick.impulse(p?.heavy ? -1.1 : -0.45);
  };

  #onDodge = () => {
    this.#punch(2.6, 0.3);       // brief widen sells the burst of speed
    this.#shake.add(0.09, 0.18, 30);
    this.#distKick.impulse(1.8);
  };

  /** Direct entry point for systems that would rather call than emit. */
  shake(amplitude, duration = 0.35, frequency = 0) {
    this.#shake.add(amplitude, duration, frequency);
  }

  #punch(delta, duration) {
    const d = Math.max(0.06, duration || 0.25);
    const omega = 4.5 / d;                     // ~fully settled by `duration`
    const cur = Math.abs(this.#fovPunch.value);
    const inc = Math.abs(delta);
    const w = inc / Math.max(1e-4, cur + inc); // louder punch sets the pace
    this.#punchOmega += (omega - this.#punchOmega) * w;
    // Applied instantly, not sprung toward: the snap in is the punch. Only the
    // return is smoothed.
    this.#fovPunch.value = clamp(this.#fovPunch.value + delta, -14, 14);
  }

  // ----------------------------------------------------------------- frame --

  lateUpdate(dt, ctx) {
    const cam = ctx.camera;
    if (!cam) return;
    const cfg = ctx.config.camera;

    // Two clocks. Presentation (shake/FOV/recoil) must keep running through
    // hitstop; the follow rig must not, or the camera drifts off a frozen player.
    const udt = Math.min(ctx.clock?.unscaledDt ?? dt, 0.05);
    const sdt = Math.min(dt, 0.05);

    if (ctx.config.debug?.freeCamera) { this.#freeFly(cam, ctx, udt); return; }
    if (this.#wasFree) { this.#wasFree = false; this.#snap = true; }

    this.#rebuildTimer -= udt;
    if (this.#rebuildTimer <= 0) {
      this.#rebuildTimer = REBUILD_INTERVAL;
      this.#collider.rebuild(ctx);
      this.#dbgRebuilds++;
    }

    // --- subject ------------------------------------------------------------
    const player = ctx.get('combat')?.player;
    if (player?.pos) _subject.copy(player.pos);
    else _subject.copy(this.#lastSubject);       // combat not up yet: hold, never throw
    if (_subject.distanceToSquared(this.#lastSubject) > TELEPORT_DIST * TELEPORT_DIST) this.#snap = true;
    this.#lastSubject.copy(_subject);

    const speed01 = clamp(player?.speed01 ?? 0, 0, 1);
    const attacking = player?.state === 'attack';

    // Death framing rides unscaled time: the sim may be crawling or stopped, and
    // the shot pulling back and craning over the body is the last thing the player
    // sees before the card comes up.
    const dead = this.#dying || player?.state === 'dead';
    this.#death = damp(this.#death, dead ? 1 : 0, dead ? 1.1 : 3.0, udt);
    if (this.#death > 0.002) this.yaw = wrapAngle(this.yaw + DEATH_YAW_RATE * this.#death * udt);

    // --- look input ---------------------------------------------------------
    const prevYaw = this.yaw;
    const input = ctx.input;
    const look = input?.look;
    if (look) {
      // `look` is already an accumulated radian delta, so it must NOT be scaled
      // by dt — doing so would make sensitivity depend on framerate, which is the
      // classic version of this bug.
      this.yaw += look.x;
      this.pitch -= look.y;
      if (Math.abs(look.x) > 1e-3 || Math.abs(look.y) > 1e-3) this.#manualLook = MANUAL_LOOK_HOLD;
    }
    this.#manualLook = Math.max(0, this.#manualLook - udt);
    this.#assistBoost = Math.max(0, this.#assistBoost - udt);
    this.pitch = clamp(this.pitch, cfg.minPitch, cfg.maxPitch);
    this.yaw = wrapAngle(this.yaw);

    // Look rate, smoothed. Only used to aim the predictive occlusion sweep — a
    // spinning view sweeps the boom through geometry the pivot never goes near.
    if (udt > 1e-4) {
      this.#yawVel = damp(this.#yawVel, wrapAngle(this.yaw - prevYaw) / udt, 14, udt);
    }

    // --- threat scan --------------------------------------------------------
    this.#scan(ctx, _subject, sdt);

    let engageTarget = 0;
    if (this.#threatDist < ENGAGE_RADIUS) {
      // Closer and more numerous both raise engagement; one distant straggler
      // shouldn't re-frame the whole shot.
      engageTarget = smoothstep(ENGAGE_RADIUS, 3.5, this.#threatDist)
        * clamp(0.6 + this.#threatCount * 0.2, 0, 1);
    }
    if (attacking) engageTarget = Math.max(engageTarget, 0.6);
    this.#engage = damp(this.#engage, engageTarget, 3.2, sdt);

    // --- subject occlusion --------------------------------------------------
    // Monsters are deliberately absent from the obstruction solver — a camera that
    // collides with actors spends a four-monster brawl slamming in and out. But a
    // 2m blob parked between the lens and the player hides the entire fight, which
    // is worse. The answer is not to collide with it: it is to crane over it.
    // Skipped on a snap frame: the probe reads *last* frame's camera, which on the
    // first frame or a respawn is not a shot that ever existed.
    const blockTarget = this.#snap ? 0 : this.#probeBlockers(ctx, cam, _subject);
    const blockRate = blockTarget > this.#blocked ? BLOCK_IN_RATE : BLOCK_OUT_RATE;
    this.#blocked = damp(this.#blocked, blockTarget, blockRate, sdt);
    // Direction and boom trade ride the same rate as the magnitude, so a blocker
    // that crosses the shot never reverses the peek faster than the peek fades.
    this.#blockLat = damp(this.#blockLat, this.#blockLatT, blockRate, sdt);
    this.#blockPush = damp(this.#blockPush, this.#blockPushT, blockRate, sdt);
    this.#blockVert = damp(this.#blockVert, this.#blockVertT, blockRate, sdt);

    // --- soft lock ----------------------------------------------------------
    this.#applyTargetAssist(sdt, attacking);

    // --- lead ---------------------------------------------------------------
    // The shot anticipates instead of reacting: at speed it sits ahead of the
    // player along their velocity, which both opens up what they are running into
    // and pushes them off the exact centre of frame. Damped, so it grows with
    // acceleration and lets go on the brakes rather than snapping either way.
    let leadTX = 0, leadTZ = 0;
    const vel = player?.vel;
    if (vel && this.#death < 0.5) {
      const vl = Math.hypot(vel.x, vel.z);
      if (vl > 0.35) {
        const mag = Math.min(vl * LEAD_TIME, LEAD_MAX);
        leadTX = (vel.x / vl) * mag;
        leadTZ = (vel.z / vl) * mag;
      }
    }
    this.#leadX = damp(this.#leadX, leadTX, LEAD_RATE, sdt);
    this.#leadZ = damp(this.#leadZ, leadTZ, LEAD_RATE, sdt);
    if (this.#snap) { this.#leadX = 0; this.#leadZ = 0; }   // a placed shot starts square, then leans as the run builds
    this.#velX = vel?.x ?? 0;
    this.#velZ = vel?.z ?? 0;

    // --- anchors ------------------------------------------------------------
    const sinY = Math.sin(this.yaw), cosY = Math.cos(this.yaw);
    const rightX = cosY, rightZ = -sinY;

    // Aim drifts toward the *centroid* of everything currently threatening, not
    // toward the locked target: with three monsters closing, framing the one the
    // rig happens to have soft-locked throws the other two off screen, which is
    // precisely when the player needs to see them. The centroid is distance
    // weighted, so the thing about to hit you dominates the composition.
    let biasX = 0, biasZ = 0;
    if (this.#threatCount > 0 && this.#engage > 0.01) {
      biasX = (this.#threatCX - _subject.x) * FRAME_BIAS * this.#engage;
      biasZ = (this.#threatCZ - _subject.z) * FRAME_BIAS * this.#engage;
      const bl = Math.hypot(biasX, biasZ);
      if (bl > FRAME_BIAS_MAX) { const s = FRAME_BIAS_MAX / bl; biasX *= s; biasZ *= s; }
    }

    // Aim height: drop toward the monsters' mass as a fight closes so their feet
    // and telegraphs stay in frame, and crane down onto the body on death.
    const lookH = LOOK_HEIGHT - 0.16 * this.#engage - 0.42 * this.#death;

    const posTX = _subject.x + this.#leadX * LEAD_PIVOT;
    const posTZ = _subject.z + this.#leadZ * LEAD_PIVOT;
    const lookTX = _subject.x + this.#leadX + biasX;
    const lookTY = _subject.y + lookH;
    const lookTZ = _subject.z + this.#leadZ + biasZ;

    if (this.#snap) {
      this.#posAnchor.snap(posTX, _subject.y, posTZ);
      this.#lookAnchor.snap(lookTX, lookTY, lookTZ);
      this.#recoil.snap(0, 0, 0);
      this.#lean = 0;
      this.#blocked = 0;
      this.#blockLat = 0;
      this.#blockPush = 0;
      this.#blockVert = 0;
      this.#yawVel = 0;
      this.#shoulderScale = 1;
    } else {
      this.#posAnchor.step(posTX, _subject.y, posTZ, cfg.followStiffness * FOLLOW_SCALE, sdt);
      this.#lookAnchor.step(lookTX, lookTY, lookTZ, cfg.lookStiffness * LOOK_SCALE, sdt);
    }

    const shoulder = cfg.shoulderOffset * SHOULDER_SCALE * this.#shoulderScale;
    const pa = this.#posAnchor.value;
    const la = this.#lookAnchor.value;
    _pivot.set(pa.x + rightX * shoulder, pa.y + cfg.height * HEIGHT_SCALE, pa.z + rightZ * shoulder);
    // The aim carries nearly all of the boom's lateral offset. That product —
    // boom × this factor — is what actually decides how far off centre the subject
    // reads; the two cancelling each other out is why the pass-2 stills had the
    // player nailed to the middle of the frame despite a shoulder offset existing.
    _lookPoint.set(la.x + rightX * shoulder * LOOK_SHOULDER, la.y, la.z + rightZ * shoulder * LOOK_SHOULDER);

    // --- boom pitch ---------------------------------------------------------
    // Player pitch is never overwritten — biases are added on top, so the mouse
    // always wins and the shot returns to wherever they left it.
    const pitchBias = this.#engage * (0.035 + 0.055 * this.#threatCrowd)
      + this.#blocked * BLOCK_PITCH * this.#blockVert
      + this.#death * DEATH_PITCH;
    const orbitPitch = clamp(this.pitch + pitchBias, cfg.minPitch, cfg.maxPitch);

    // --- desired distance ---------------------------------------------------
    let dist = cfg.distance * DIST_SCALE;
    dist *= 1 - 0.20 * clamp(orbitPitch / cfg.maxPitch, 0, 1);   // steep down-angle: tuck in or you see only floor
    dist *= 1 + 0.12 * clamp(orbitPitch / cfg.minPitch, 0, 1);   // looking up: give headroom
    dist += this.#engage * ENGAGE_WIDEN + speed01 * SPEED_WIDEN;  // widen for a fight, drift back at speed
    // Fit *some* of the fight. Capped hard — see FRAME_SPREAD_MAX.
    dist += clamp((this.#threatSpread - FRAME_SPREAD_FREE) * FRAME_SPREAD_GAIN, 0, FRAME_SPREAD_MAX) * this.#engage;
    // Signed: a body parked against the lens is escaped by backing off it, a body
    // halfway down the boom is escaped by ducking past it. Getting this sign wrong
    // is why the pass-2 rig pulled *in* on a monster sitting at the lens and made
    // the crowding worse on exactly the frames it was trying to fix.
    dist += BLOCK_DIST * this.#blockPush * this.#blocked;
    dist += DEATH_DIST * this.#death;
    if (dist < MIN_DISTANCE + 0.05) dist = MIN_DISTANCE + 0.05;   // #shoulderScale divides by this

    // Impact dolly, spent on top of the eased boom rather than inside it, so a
    // punch-in is never mistaken for an obstruction and never inherits the slow
    // ease-out that obstruction recovery deliberately has.
    // Impulses are authored in velocity units: a critically damped spring peaks at
    // v0/(omega·e), so the 13 rad/s here turns an impulse of 3.5 into ~10cm of
    // travel that is fully spent in about a third of a second.
    this.#distKick.step(0, KICK_OMEGA, udt);
    const kick = clamp(this.#distKick.value, -KICK_RANGE, KICK_RANGE);

    // --- collision ----------------------------------------------------------
    // The peek. `this.yaw` is the player's and is never written here: the boom is
    // *placed* off-axis while the aim stays on the look point, so the shot slides
    // around the blocker and the subject does not move on screen. Sign is the same
    // parallax law the crane obeys — the lens travels away from the side the
    // blocker is on, which drives the blocker further off frame rather than across
    // the subject.
    const peekYaw = this.yaw - this.#blockLat * BLOCK_YAW * this.#blocked;
    const sinO = Math.sin(peekYaw), cosO = Math.cos(peekYaw);
    const cosP = Math.cos(orbitPitch), sinP = Math.sin(orbitPitch);
    const orbX = sinO * cosP, orbY = sinP, orbZ = cosO * cosP;
    // Basis of the lens disc, exactly perpendicular to the boom: the ground-plane
    // right of the *orbit* yaw, and its cross with the boom direction.
    const discRX = cosO, discRZ = -sinO;
    const discUX = -sinP * sinO, discUY = cosP, discUZ = -sinP * cosO;
    const r = cfg.collisionRadius;
    // Probe past the desired boom by the kick's full range: the dolly may push the
    // lens *out* on a knockback, and the sweep has to have already cleared that
    // metre or the push would be the one thing that clips a wall.
    const probe = dist + KICK_RANGE;
    const dx = orbX * probe, dy = orbY * probe, dz = orbZ * probe;

    const arenaR = (ctx.config.arena?.radius ?? 21) - r - 0.15;
    const pivotGround = this.#groundAt(ctx, _pivot.x, _pivot.z) + FLOOR_CLEARANCE;

    let t = this.#clearance(_pivot.x, _pivot.y, _pivot.z, dx, dy, dz, r,
      discRX, discRZ, discUX, discUY, discUZ);
    t = Math.min(t, CameraCollider.sweepCylinder(_pivot.x, _pivot.z, dx, dz, arenaR));
    t = Math.min(t, CameraCollider.sweepFloor(_pivot.y, dy, pivotGround));
    const clear = Math.max(MIN_DISTANCE, probe * t - 0.04);   // metres of boom that are physically free right now

    // Second sweep, from where the rig will be in PREDICT_TIME seconds — the pivot
    // carried by the player's velocity, the boom swung by the current look rate.
    //
    // Occlusion is a step function: sliding past a standing stone, the boom is
    // clear one frame and blocked to 1.5m the next, and no amount of smoothing on
    // the *result* can fix a discontinuous input. Reacting to it is what makes a
    // camera clip (ease too slow) or snap (clamp too hard). Anticipating it by a
    // sixth of a second means the fast pull-in has already started before the
    // stone is actually in the way, and the hard clamp below almost never fires.
    let ahead = clear;
    if (!this.#snap) {
      const ax = _pivot.x + this.#velX * PREDICT_TIME;
      const az = _pivot.z + this.#velZ * PREDICT_TIME;
      // Capped: a fast flick would otherwise aim the probe 50° away and pull the
      // boom in for a stone the shot is never going to reach.
      const ay2 = peekYaw + clamp(this.#yawVel * PREDICT_TIME, -PREDICT_YAW_MAX, PREDICT_YAW_MAX);
      const sinA = Math.sin(ay2), cosA = Math.cos(ay2);
      const adx = sinA * cosP * probe, adz = cosA * cosP * probe;

      // Sampled with the same disc as the live probe. Measured on a sprint through
      // the standing stones, a single conservative sweep here stepped the desired
      // boom by 0.63m in one frame — the prediction is the thing that reaches new
      // geometry first, so it is also the thing that steps first, and blending only
      // the live sweep left the visible discontinuity exactly where it was.
      let ta = this.#clearance(ax, _pivot.y, az, adx, dy, adz, r,
        discRX, discRZ, discUX, discUY, discUZ);
      ta = Math.min(ta, CameraCollider.sweepCylinder(ax, az, adx, adz, arenaR));
      ta = Math.min(ta, CameraCollider.sweepFloor(_pivot.y, dy, pivotGround));
      ahead = Math.max(MIN_DISTANCE, probe * ta - 0.04);
    }

    const allowed = Math.min(clear, ahead, dist);   // what the shot wants, limited by now *and* by soon
    this.#dbgClear = clear; this.#dbgAhead = ahead; this.#dbgWant = dist;

    if (this.#snap) {
      this.#dist = allowed;
    } else if (allowed < this.#dist) {
      this.#dist = damp(this.#dist, allowed, PULL_IN_RATE, sdt);
      this.#outDelay = EASE_OUT_DELAY;
    } else {
      this.#outDelay -= sdt;
      if (this.#outDelay <= 0) this.#dist = damp(this.#dist, allowed, EASE_OUT_RATE, sdt);
    }
    this.#dist = clamp(this.#dist, MIN_DISTANCE, dist);

    // Retract the shoulder offset as the camera tucks in, or a wall-hugging shot
    // pushes the lens sideways into the very wall we just avoided.
    this.#shoulderScale = damp(this.#shoulderScale, clamp(this.#dist / dist, 0.3, 1), 8, sdt);

    const boom = clamp(this.#dist + kick, MIN_DISTANCE, clear);

    // --- final placement ----------------------------------------------------
    _camPos.set(
      _pivot.x + orbX * boom,
      _pivot.y + orbY * boom,
      _pivot.z + orbZ * boom,
    );

    this.#recoil.step(0, 0, 0, RECOIL_OMEGA, udt);
    _camPos.add(this.#recoil.value);

    // Hard guards, applied after every spring: nothing above may put the lens
    // through the floor or inside the player, however it was tuned.
    const camGround = this.#groundAt(ctx, _camPos.x, _camPos.z) + FLOOR_CLEARANCE;
    if (_camPos.y < camGround) _camPos.y = camGround;

    const px = _camPos.x - _lookPoint.x;
    const py = _camPos.y - _lookPoint.y;
    const pz = _camPos.z - _lookPoint.z;
    const pd2 = px * px + py * py + pz * pz;
    if (pd2 < MIN_DISTANCE * MIN_DISTANCE) {
      const pd = Math.sqrt(pd2) || 1e-4;
      const push = (MIN_DISTANCE - pd) / pd;
      _camPos.x += px * push;
      _camPos.y += py * push;
      _camPos.z += pz * push;
    }

    cam.position.copy(_camPos);
    cam.lookAt(_lookPoint);

    // --- shake + handheld ---------------------------------------------------
    this.#shake.update(udt);
    this.#rollKick.step(0, ROLL_OMEGA, udt);
    // The operator layer stands down when the frame already has motion of its own:
    // full weight on a quiet idle, near zero mid-fight and at a sprint.
    this.#handheld.update(udt, (1 - 0.75 * this.#engage) * (1 - 0.6 * speed01) * (1 - this.#death));
    const sh = this.#shake;
    const hh = this.#handheld;
    if (sh.trauma > 0 || hh.posX !== 0) {
      // Translate along the camera's own axes so the offset is always screen-space
      // regardless of where the rig is pointing.
      cam.translateX(sh.posX + hh.posX);
      cam.translateY(sh.posY + hh.posY);
      cam.translateZ(sh.posZ);
    }
    // Bank into lateral travel and into fast look moves. A perfectly level horizon
    // in every frame of a moving shot is the flattest tell there is; a degree of
    // lean is under the threshold of notice and makes strafing feel like weight
    // being thrown around rather than a tripod sliding sideways.
    const rightVel = this.#velX * rightX + this.#velZ * rightZ;
    const leanTarget = clamp(
      -rightVel * LEAN_PER_MS - this.#yawVel * LEAN_PER_RADS,
      -LEAN_MAX, LEAN_MAX,
    );
    this.#lean = damp(this.#lean, leanTarget, 4.5, udt);

    // Recoil roll lands around a degree at its peak — enough to feel the swing's
    // weight, small enough that nobody consciously sees the horizon move.
    const roll = sh.roll + this.#rollKick.value * 0.5 + hh.roll + this.#lean;
    const yawOff = sh.yaw + hh.yaw;
    const pitchOff = sh.pitch + hh.pitch;
    if (sh.trauma > 0 || Math.abs(roll) > 1e-5 || Math.abs(yawOff) > 1e-5) {
      _euler.set(pitchOff, yawOff, roll);
      _quat.setFromEuler(_euler);
      cam.quaternion.multiply(_quat);   // right-multiply = rotate in camera-local space
    }

    // --- field of view ------------------------------------------------------
    // Sprint widening comes in lazily and leaves quickly: the build-up should feel
    // earned, the release should feel like braking.
    const sprintBias = smoothstep(0.62, 1.0, speed01) * 6.0;
    const sprintRate = sprintBias > this.#fovSprint ? 2.4 : 4.6;
    this.#fovSprint = damp(this.#fovSprint, sprintBias, sprintRate, udt);
    this.#fovPunch.step(0, this.#punchOmega, udt);

    // Death narrows the lens while the boom pulls back — the long-lens compression
    // flattens the arena behind the body and reads as the shot letting go.
    const fov = clamp(
      cfg.fov + this.#fovSprint + this.#engage * 1.8 + this.#fovPunch.value - 5.0 * this.#death,
      35, 100,
    );
    if (Math.abs(fov - cam.fov) > 0.01) {
      cam.fov = fov;
      cam.updateProjectionMatrix();
    }

    this.#snap = false;
  }

  // ------------------------------------------------------------- targeting --

  #scan(ctx, subject, dt) {
    this.#threatDist = Infinity;
    this.#threatCount = 0;

    const monsters = ctx.get('ai')?.monsters;
    if (!Array.isArray(monsters) || monsters.length === 0) {
      this.target = null;
      this.#threatCX = subject.x; this.#threatCZ = subject.z;
      this.#threatSpread = this.#snap ? 0 : damp(this.#threatSpread, 0, SPREAD_RATE, dt);
      this.#threatCrowd = this.#snap ? 0 : damp(this.#threatCrowd, 0, CROWD_RATE, dt);
      return;
    }

    const fx = -Math.sin(this.yaw), fz = -Math.cos(this.yaw);
    let best = null, bestScore = Infinity, currentScore = Infinity;
    let cx = 0, cz = 0, wsum = 0, spreadRaw = 0;

    for (let i = 0; i < monsters.length; i++) {
      const m = monsters[i];
      if (!m || m.alive === false) continue;
      const p = m.pos ?? m.root?.position;
      if (!p) continue;

      const dx = p.x - subject.x, dz = p.z - subject.z;
      const d2 = dx * dx + dz * dz;
      if (d2 > ENGAGE_R2) continue;

      const d = Math.sqrt(d2);
      if (d < this.#threatDist) this.#threatDist = d;
      this.#threatCount++;

      // Distance-weighted centroid of the brawl, plus its radius. Weighting by
      // 1/(1+d) means the monster in your face decides the composition and the one
      // jogging over from the far wall only nudges it.
      const w = 1 / (1 + d);
      cx += p.x * w; cz += p.z * w; wsum += w;
      // Fight radius. The membership test is a *fade*, not a cutoff: with a hard
      // edge, a monster jogging across it changed the widest-member distance from
      // 8m to whatever was next, which moved the desired boom by up to 0.85m
      // between two frames. Measured on a sprint, that single discontinuity was
      // the worst frame-to-frame camera jump in the whole rig — 0.67m — bigger
      // than anything the obstruction solver ever produced, and it survived every
      // amount of smoothing applied downstream because the *input* stepped.
      const sp = d * (1 - smoothstep(SPREAD_FADE, SPREAD_RANGE, d));
      if (sp > spreadRaw) spreadRaw = sp;

      // Score is distance penalised by how far off-screen the monster is, so the
      // rig prefers what the player is already looking at over what is merely
      // nearest — picking the thing behind you is the classic lock-on failure.
      const inv = d > 1e-4 ? 1 / d : 0;
      const facing = (dx * fx + dz * fz) * inv;      // 1 = dead ahead, -1 = behind
      const score = d * (1.5 - 0.5 * facing);

      if (score < bestScore) { bestScore = score; best = m; }
      if (m === this.target) currentScore = score;
    }

    if (wsum > 0) {
      // Smoothed in world space rather than used raw: monsters teleport a little
      // when they spawn or die, and the aim must not step when the crowd changes.
      const tx = cx / wsum, tz = cz / wsum;
      const k = this.#snap ? 1 : 1 - Math.exp(-4.5 * dt);
      this.#threatCX += (tx - this.#threatCX) * k;
      this.#threatCZ += (tz - this.#threatCZ) * k;
    } else {
      this.#threatCX = subject.x; this.#threatCZ = subject.z;
    }

    // Both composition inputs are eased on top of the fade. A monster dying, or a
    // wave spawning, changes the crowd in one frame however soft the membership
    // test is, and neither the boom nor the crane may step when it does.
    if (this.#snap) {
      this.#threatSpread = spreadRaw;
      this.#threatCrowd = clamp((this.#threatCount - 1) * 0.33, 0, 1);
    } else {
      this.#threatSpread = damp(this.#threatSpread, spreadRaw, SPREAD_RATE, dt);
      this.#threatCrowd = damp(this.#threatCrowd, clamp((this.#threatCount - 1) * 0.33, 0, 1), CROWD_RATE, dt);
    }

    // Hysteresis: a challenger has to be clearly better before the rig switches,
    // otherwise two monsters at similar range make the camera flick mid-combo.
    this.target = currentScore < bestScore * 1.35 ? this.target : best;
    if (this.target) {
      const tp = this.target.pos ?? this.target.root?.position;
      if (tp) this.#targetPos.copy(tp);
      else this.target = null;
    }
  }

  #applyTargetAssist(dt, attacking) {
    const t = this.target;
    if (!t || dt <= 0) return;

    const dx = this.#targetPos.x - this.#lastSubject.x;
    const dz = this.#targetPos.z - this.#lastSubject.z;
    const d2 = dx * dx + dz * dz;
    if (d2 > ASSIST_RADIUS * ASSIST_RADIUS || d2 < 1e-4) return;

    // Camera yaw convention: view direction is (-sin, 0, -cos), so the yaw that
    // faces (dx,dz) is atan2(-dx, -dz).
    const desired = Math.atan2(-dx, -dz);
    const err = wrapAngle(desired - this.yaw);

    // Mid-swing the cone opens up: committing to an attack is a statement of
    // intent, and refusing to help bring a target at your 3 o'clock into frame is
    // exactly when assist is missed. Passive assist stays narrow so simply walking
    // past a monster never tugs the view.
    const swinging = attacking || this.#assistBoost > 0;
    if (Math.abs(err) > (swinging ? ASSIST_CONE_SWING : ASSIST_CONE)) return;

    // Assist is fully suppressed while the player is actively looking, and fades
    // back in over MANUAL_LOOK_HOLD. Never taking control is the whole point:
    // this nudges the shot, it does not drive it.
    const manual = 1 - clamp(this.#manualLook / MANUAL_LOOK_HOLD, 0, 1);
    if (manual <= 0.001) return;

    const lambda = (swinging ? 3.0 : 1.0) * this.#engage * manual;
    if (lambda <= 0.001) return;

    // Rate-limited on top of the exponential approach, so a target that teleports
    // across the arena can never whip the camera around. 1.5 rad/s is tuned
    // against swing length: a ~0.35s attack buys at most ~30 degrees of help,
    // which reads as the camera assisting rather than driving.
    const maxStep = (swinging ? 1.5 : 0.7) * dt;
    let step = err * (1 - Math.exp(-lambda * dt));
    if (step > maxStep) step = maxStep;
    else if (step < -maxStep) step = -maxStep;
    this.yaw = wrapAngle(this.yaw + step);
  }

  /**
   * Boom clearance along (dx,dy,dz), as a *continuous* function of the world.
   *
   * One swept sphere is the correct answer and the wrong signal. Occlusion by a
   * discrete set of boxes is a step function: sliding past a standing stone, the
   * conservative sweep reports 4.5m of clearance on one frame and 1.8m on the
   * next, because the inflated box is either intersected or it is not. The rig
   * then either eases (and shows wall interior for three frames) or clamps (and
   * steps). Neither is fixable downstream — you cannot smooth a discontinuous
   * input without also smoothing the case where the clamp had to be instant.
   *
   * So the aperture is sampled instead of assumed. Five thin probes stand in for
   * the lens disc: one down the axis, four on the rim along the boom's own
   * perpendicular basis. As a pillar edge crosses the disc the probes are blocked
   * one at a time, and the weighted mean ramps down over the ~0.6m the pillar
   * takes to cross rather than dropping in a single frame.
   *
   * The result is clamped into [conservative, axial]. Above the axial probe would
   * put the lens centre inside geometry; below the conservative sweep is simply
   * the old behaviour. In between is the safety margin the inflation was already
   * spending, so the ramp is paid for out of slack that existed anyway.
   */
  #clearance(ox, oy, oz, dx, dy, dz, r, rx, rz, ux, uy, uz) {
    const c = this.#collider;
    // The optimistic probe is sized so the blend can never be optimistic enough to
    // matter: at 12cm it still exceeds the near plane's own half-width (0.098m at
    // 58° on 16:9), so even at the most permissive point of the ramp the frustum
    // mouth is outside the geometry — the blend spends the *inflation* margin, not
    // the near plane's. The ramp itself comes from the feeler offsets, not from
    // this radius, so shrinking the band costs nothing.
    const thin = r * 0.4;
    const e = r * 0.95;

    const axial = c.sweep(ox, oy, oz, dx, dy, dz, thin);
    let blend = axial * FEELER_CENTRE;
    blend += c.sweep(ox + rx * e, oy, oz + rz * e, dx, dy, dz, thin) * FEELER_RIM;
    blend += c.sweep(ox - rx * e, oy, oz - rz * e, dx, dy, dz, thin) * FEELER_RIM;
    blend += c.sweep(ox + ux * e, oy + uy * e, oz + uz * e, dx, dy, dz, thin) * FEELER_RIM;
    blend += c.sweep(ox - ux * e, oy - uy * e, oz - uz * e, dx, dy, dz, thin) * FEELER_RIM;

    const hard = c.sweep(ox, oy, oz, dx, dy, dz, r);
    let t = blend < axial ? blend : axial;
    return t < hard ? hard : t;
  }

  /**
   * How badly actors are ruining the shot, plus what to do about it.
   *
   * Returns 0..1 severity and writes the response direction into #blockLatT
   * (lateral peek) and #blockPushT (boom trade). Uses last frame's camera
   * position — this runs before the rig places itself — which is a frame stale
   * and fine: the numbers drive damped biases, not hard constraints.
   *
   * The pass-2 version measured perpendicular distance from a monster's centre to
   * the camera→subject segment, in metres, and ignored anything past 78% of the
   * way to the player. Both choices were wrong in the same direction:
   *
   *  - **Metres are the wrong unit.** What hides the player is *solid angle*. A
   *    0.7m Gloop 1.5m from the lens subtends 50° and swallows the frame; the same
   *    Gloop 6m away subtends 13° and is scenery. A world-space radius test scores
   *    them identically.
   *  - **Occlusion is not the only failure.** A body that is merely *near the
   *    lens* wrecks the composition without ever crossing the sightline — the
   *    pass-2 impact stills have a Gloop 1.6m off the lens eating a third of the
   *    frame while the fight it is standing next to is invisible behind it.
   *
   * Both are scored here in angular terms, and both resolve with the same
   * parallax law: a body nearer than the subject slides across frame faster than
   * the subject does, so moving the lens *away from the side the body is on*
   * drives it off frame while the subject barely shifts. One rule, applied on two
   * axes — it gives the peek its sign and it gives the crane its sign, which is
   * why the crane is not hard-wired upward here: a Lankin's head sits at 3.15m and
   * a Three-Lads totem at 2.55m, well *above* the look point, and lifting the lens
   * for those two drives them further across the player rather than off him.
   */
  #probeBlockers(ctx, cam, subject) {
    this.#blockLatT = 0;
    this.#blockPushT = 0;
    this.#blockVertT = 0;
    const monsters = ctx.get('ai')?.monsters;
    if (!Array.isArray(monsters) || monsters.length === 0) return 0;

    const ax = cam.position.x, ay = cam.position.y, az = cam.position.z;
    let lx = subject.x - ax;
    let ly = subject.y + LOOK_HEIGHT - ay;
    let lz = subject.z - az;
    const dL = Math.sqrt(lx * lx + ly * ly + lz * lz);
    if (dL < 0.6) return 0;
    lx /= dL; ly /= dL; lz /= dL;

    // Ground-plane right of the current view, for the lateral sign.
    const rightX = Math.cos(this.yaw), rightZ = -Math.sin(this.yaw);
    // Screen up: world up with the view direction projected out, so "above the
    // player in frame" is measured in the picture rather than in the world.
    const upS = Math.sqrt(Math.max(1e-6, 1 - ly * ly));
    const upX = -lx * ly / upS, upY = upS, upZ = -lz * ly / upS;
    // Half-angle of the cone around the subject that has to stay clear.
    const apex = Math.atan(SUBJECT_CLEAR / dL);
    // Half the frame, in radians, so "how much of the picture does this body eat"
    // is answered against the lens that is actually in use this frame.
    const halfFov = Math.max(0.15, (cam.fov ?? 58) * (Math.PI / 360));

    let worst = 0, wsum = 0, latAcc = 0, pushAcc = 0, vertAcc = 0;

    for (let i = 0; i < monsters.length; i++) {
      const m = monsters[i];
      if (!m || m.alive === false) continue;
      const p = m.pos ?? m.root?.position;
      if (!p) continue;

      const bulk = (m.radius ?? 0.6) * BLOCKER_BULK;
      let mx = p.x - ax;
      let my = p.y + bulk * 0.9 - ay;
      let mz = p.z - az;
      const dM = Math.sqrt(mx * mx + my * my + mz * mz);
      if (dM < 0.05 || dM > dL + 0.4) continue;   // behind the subject: that is the thing we are framing
      mx /= dM; my /= dM; mz /= dM;

      const facing = mx * lx + my * ly + mz * lz;
      if (facing <= 0) continue;                  // behind the lens
      const sep = Math.acos(facing > 1 ? 1 : facing);
      const half = Math.atan(bulk / dM);          // the body's own angular radius

      // 1 when the body's disc completely swallows the protected cone, 0 when
      // they are a full cone-width apart. Continuous through both.
      let overlap = (half + apex - sep) / (2 * apex);
      overlap = overlap < 0 ? 0 : overlap > 1 ? 1 : overlap;
      // Only a body genuinely nearer than the subject can be moved off it by
      // parallax. One standing *at* the subject is an interpenetration bug that
      // no camera angle can photograph its way out of.
      const nearer = smoothstep(dL * 1.0, dL * 0.45, dM);

      // Crowding the lens, whether or not it is on the sightline: how much of the
      // frame's half-height this body's radius covers.
      const intrude = smoothstep(LENS_FRAME_LO, LENS_FRAME_HI, half / halfFov) * facing * nearer;

      const sev = Math.max(overlap * nearer, intrude);
      if (sev < 0.02) continue;

      // Screen-space side of the body relative to the subject, on both axes.
      // Scaled rather than signed: a blocker sitting dead on the sightline has no
      // good side to move toward, and a tiny offset must not produce a full-weight
      // lurch in whichever direction the noise happened to land.
      const lat = clamp(((mx - lx) * rightX + (mz - lz) * rightZ) / 0.22, -1, 1);
      const vert = clamp(((mx - lx) * upX + (my - ly) * upY + (mz - lz) * upZ) / 0.22, -1, 1);
      // Near the lens: back off it. Down at the subject: duck past it.
      const push = 1 - 2 * smoothstep(0.32, 0.62, dM / dL);

      wsum += sev;
      latAcc += sev * lat;
      pushAcc += sev * push;
      vertAcc += sev * vert;
      if (sev > worst) worst = sev;
    }

    if (wsum > 1e-4) {
      // Averaged, not summed: two monsters flanking the lens cancel laterally —
      // correctly, since peeking toward either one is peeking into the other.
      this.#blockLatT = clamp(latAcc / wsum, -1, 1);
      this.#blockPushT = clamp(pushAcc / wsum, -1, 1);
      // Negated: the lens moves *away* from the side the body is on, which is
      // what drives the body further off frame. A grounded blocker reads below
      // the player, so this comes out positive and cranes up, as before.
      this.#blockVertT = -clamp(vertAcc / wsum, -1, 1);
    }
    return worst > 1 ? 1 : worst;
  }

  #groundAt(ctx, x, z) {
    const h = ctx.get('world')?.heightAt?.(x, z);
    return typeof h === 'number' && Number.isFinite(h) ? h : 0;
  }

  // ------------------------------------------------------------- debug cam --

  #freeFly(cam, ctx, dt) {
    if (!this.#wasFree) {
      this.#wasFree = true;
      this.#freePos.copy(cam.position);
      // Enabled before the rig ever ran: start on a sane establishing shot rather
      // than inside the world origin.
      if (this.#freePos.lengthSq() < 1e-6) this.#freePos.set(0, 3.5, 9);
      this.#freeYaw = this.yaw;
      this.#freePitch = this.pitch;
      this.#freeVel.set(0, 0, 0);
    }

    const input = ctx.input;
    if (input?.look) {
      this.#freeYaw += input.look.x;
      this.#freePitch -= input.look.y;
    }
    this.#freePitch = clamp(this.#freePitch, -1.45, 1.45);

    const cp = Math.cos(this.#freePitch), sp = Math.sin(this.#freePitch);
    const sy = Math.sin(this.#freeYaw), cy = Math.cos(this.#freeYaw);
    const fX = -sy * cp, fY = -sp, fZ = -cy * cp;   // view direction, matching the rig's pitch sign
    const rX = cy, rZ = -sy;

    const speed = input?.held('sprint') ? 34 : 9;
    let tx = 0, ty = 0, tz = 0;
    const m = input?.move;
    if (m) {
      tx = (rX * m.x + fX * m.y) * speed;
      ty = fY * m.y * speed;
      tz = (rZ * m.x + fZ * m.y) * speed;
    }
    if (input?.held('dodge')) ty += speed * 0.7;      // space = up
    if (input?.held('interact')) ty -= speed * 0.7;   // E = down

    const k = 1 - Math.exp(-10 * dt);
    this.#freeVel.x += (tx - this.#freeVel.x) * k;
    this.#freeVel.y += (ty - this.#freeVel.y) * k;
    this.#freeVel.z += (tz - this.#freeVel.z) * k;
    this.#freePos.addScaledVector(this.#freeVel, dt);

    cam.position.copy(this.#freePos);
    _flyTarget.set(this.#freePos.x + fX, this.#freePos.y + fY, this.#freePos.z + fZ);
    cam.lookAt(_flyTarget);

    const base = ctx.config.camera.fov;
    if (Math.abs(cam.fov - base) > 0.01) { cam.fov = base; cam.updateProjectionMatrix(); }
  }

  // ---------------------------------------------------------------- queries --

  /** Camera-space forward, flattened to the ground plane — the basis movement should use. */
  getForward(out) { return out.set(-Math.sin(this.yaw), 0, -Math.cos(this.yaw)); }

  /** Camera-space right, flattened to the ground plane. */
  getRight(out) { return out.set(Math.cos(this.yaw), 0, -Math.sin(this.yaw)); }

  /** 0..1 how engaged the shot currently is — audio/music can ride this. */
  get engagement() { return this.#engage; }

  /** How many world boxes the obstruction solver is currently tracking (debug/perf). */
  get colliderCount() { return this.#collider.count; }

  /** Current boom length in metres (debug/perf). */
  get distance() { return this.#dist; }

  /** 0..1 how hard actors are currently obstructing or crowding the shot (debug). */
  get blocked() { return this.#blocked; }

  /** Signed peek / crane / boom trade currently applied, -1..1 (debug). */
  get peek() { return this.#blockLat; }
  get crane() { return this.#blockVert; }
  get boomTrade() { return this.#blockPush; }

  /** Seconds of assist suppression still owed to the player's last look input (debug). */
  get manualLookHold() { return this.#manualLook; }

  /** Last frame's obstruction solve, in metres, and the collider rebuild count (debug). */
  get clearance() { return this.#dbgClear; }
  get clearanceAhead() { return this.#dbgAhead; }
  get desiredDistance() { return this.#dbgWant; }
  get rebuilds() { return this.#dbgRebuilds; }

  dispose() {
    for (let i = 0; i < this.#unsub.length; i++) this.#unsub[i]?.();
    this.#unsub.length = 0;
    this.#collider.dispose();
    this.#shake.reset();
    this.#handheld.reset();
    this.#ctx = null;
    this.target = null;
  }
}
