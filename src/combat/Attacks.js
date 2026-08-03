/**
 * Attack data. Every swing is authored here rather than derived from the pose,
 * because the hitbox must be identical whether or not the animation subsystem is
 * running, and because a hand-authored arc can be tuned for *feel* (generous on
 * the way out, tight on the recovery) in a way a bone-derived one never can.
 *
 * Geometry conventions, all relative to the player root:
 *   yaw offset  — radians about +Y from the facing direction; +ve = to the right
 *   pitch       — radians above the horizon; +ve = blade held high
 *   pivot       — [right, up, forward] metres, the shoulder/chest point the arc
 *                 rotates around
 *   hilt01/tip01 — fraction of Config.combat.stickReach for the near/far end of
 *                 the blade segment
 *
 * The arc numbers below are MEASURED, not invented. `anim` owns the swing
 * clips, so the fallback arc is fitted to what the stick's tip actually does.
 *
 * How the current numbers were obtained: the stick tip and butt were sampled
 * every frame of every active window across repeated light chains and heavies
 * (n is recorded per move below, 49-91 frames each), converted into the
 * player-local (right, up, forward) frame this file uses, and bucketed by
 * `phaseU`. `yawFrom`/`yawTo` and `pitchFrom`/`pitchTo` are the
 * observed extremes; `ease` is whichever curve in mathx.EASE reproduces the
 * interior with the lowest RMS given those endpoints; `tip01` is the 92nd
 * percentile tip radius (the swing's real reach) and `hilt01` the median butt
 * radius, both over Config.combat.stickReach.
 *
 * Extrapolating the fitted curve back to u=0 was tried and thrown away: the
 * club is still cocked and nearly stationary through the first sixth of the
 * window, so a front-loaded ease explodes there — the least-squares fit wanted
 * `yawFrom: 4.49` for light3, which is 257 degrees behind the shoulder.
 *
 * The measurement caught two real errors. `light3` had never been measured at
 * all (the probe never reached a third swing, so its arc was scaled off
 * light1): it was starting 0.7rad late, over-swinging the finish by 0.4rad, and
 * claiming 1.64m of reach the club never gets within 0.25m of. And every
 * light's `ease` was stale — `anim` has been retimed since the last pass, and
 * light1's authored `outQuint` missed the real arc by 64 degrees RMS where
 * `outQuad` misses by 28.
 *
 * One caveat on `ease`: it is NOT only a curve-fitting parameter. CombatSystem
 * feeds it the body `spin` during the sweep and the torso lean during the
 * follow-through, so a constant-rate fit is a constant-rate windmill, which
 * reads robotic. Where a linear fit scored marginally better than the closest
 * curve — light2 by 3.9 degrees, light3 by 1.3 — the curve is used anyway, and
 * both residuals are recorded below so the choice can be audited rather than
 * taken on trust.
 *
 * At runtime the weapon trace in CombatSystem#sweep supersedes all of this
 * whenever something is posing the stick; these values are the contract for
 * when nothing is.
 *
 * Timing windows are in seconds and are the whole design:
 *   windup   — anticipation. Long enough to read, short enough not to feel laggy.
 *   active   — the only window that can hit. Short; the sweep makes it reliable.
 *   recovery — commitment cost. `cancel` is the fraction of it after which a
 *              buffered input may chain, which is what makes combos feel tight.
 */

/** @type {Record<string, object>} */
export const ATTACKS = {
  // --- light chain ----------------------------------------------------------
  light1: {
    id: 'light1',
    heavy: false,
    windup: 0.085,
    // MEASURED alignment, not a guess. The club's player-local tip yaw across a
    // whole light1, sampled every frame over 12 chains:
    //   0.08s +2.26 | 0.10s +0.30 | 0.14s -0.43 | 0.16s -1.06 | 0.18s -1.09
    //   0.20s -1.54 | 0.22s +2.18 (back to rest)
    // The chop is still sweeping forward through 0.20s and only reverses after
    // it. With `active` at 0.095 the window shut at 0.170s, so the last ~0.5rad
    // — 15% of the visible arc, and the part nearest the target — could not
    // hurt anything. Widened to close at 0.210s, which is where the club
    // actually stops going forwards.
    active: 0.125,
    // Taken straight back out of recovery, so total commitment is unchanged at
    // 0.365s and nothing downstream re-times. `cancel` is re-solved to keep the
    // chain opening at the same absolute moment it always did (0.24s in): the
    // window moved, the rhythm must not.
    recovery: 0.155,
    cancel: 0.19,
    damageMul: 0.9,
    knockMul: 0.85,
    stagger: 0.26,
    hitstop: 'light',
    // diagonal chop: cocked high over the right shoulder, down through the
    // front, finishing low and left.
    // measured n=64: yaw +2.03 -> -1.54, pitch +0.46 -> -0.17, tip 1.39m,
    // hilt 0.40m. outQuad 28deg RMS; outQuint (the old value) 64deg.
    yawFrom: 2.03, yawTo: -1.54,
    pitchFrom: 0.46, pitchTo: -0.17,
    pivot: [0.0, 1.26, 0.0],
    hilt01: 0.20, tip01: 0.68,
    spin: -0.10,
    lunge: 2.7,
    ease: 'outQuad',
    shakeMul: 1.0,
    swingSound: 'swing_light',
    swingPitch: 1.06,
  },

  light2: {
    id: 'light2',
    heavy: false,
    // shorter windup than light1: the blade is already out on the left, so the
    // backhand starts from momentum. This asymmetry is what makes a 3-chain read
    // as one continuous motion instead of three separate button presses.
    windup: 0.062,
    active: 0.090,
    recovery: 0.195,
    cancel: 0.26,
    damageMul: 1.0,
    knockMul: 0.95,
    stagger: 0.28,
    hitstop: 'light',
    // the mirror of light1: the blade is already low-left, so the backhand
    // comes up and across, finishing high on the right.
    // measured n=58: yaw -1.22 -> +1.74, pitch -0.65 -> +0.14, tip 1.26m,
    // hilt 0.44m. inOutQuad 20deg RMS; linear fits 16deg but see the note on
    // `ease` above; outQuint (the old value) 54deg.
    yawFrom: -1.22, yawTo: 1.74,
    pitchFrom: -0.65, pitchTo: 0.14,
    pivot: [0.0, 1.24, 0.0],
    hilt01: 0.21, tip01: 0.62,
    spin: 0.12,
    lunge: 3.0,
    ease: 'inOutQuad',
    shakeMul: 1.1,
    swingSound: 'swing_light',
    swingPitch: 1.14,
  },

  light3: {
    id: 'light3',
    heavy: false,
    // the finisher earns its longer windup with a 200-degree sweep and a body
    // spin; it also opens a wider recovery, which is the price of the payoff.
    windup: 0.135,
    active: 0.140,
    recovery: 0.310,
    cancel: 0.42,
    damageMul: 1.7,
    knockMul: 1.9,
    stagger: 0.46,
    hitstop: 'heavy',
    // measured n=91 — the first time this swing has ever been probed; the old
    // numbers were light1's, scaled. yaw +2.75 -> -1.54, pitch +0.74 -> -0.76,
    // tip 1.37m, hilt 0.43m. The old yawTo of -1.95 over-swung the finish by
    // 0.4rad past where the club actually stops, and tip01 0.80 claimed 1.64m
    // of reach against a real 1.37m.
    // Every ease sits within 1.3deg of every other here (linear 37, inOutQuad
    // and outQuad 38) because the finisher is a TWO-BEAT windmill — a fast
    // sweep, a plateau, then a second sweep as the spin completes — and no
    // single monotone curve reproduces that. inOutQuad is kept: it has the best
    // pitch fit of the three and its slow-fast-slow shape is the only one that
    // gives the body spin a readable middle.
    yawFrom: 2.75, yawTo: -1.54,
    pitchFrom: 0.74, pitchTo: -0.76,
    pivot: [0.0, 1.24, 0.0],
    hilt01: 0.21, tip01: 0.67,
    spin: -0.95,
    lunge: 3.4,
    ease: 'inOutQuad',
    shakeMul: 1.7,
    swingSound: 'swing_heavy',
    swingPitch: 0.98,
  },

  // --- heavy ----------------------------------------------------------------
  heavy: {
    id: 'heavy',
    heavy: true,
    // a quarter-second of anticipation is a lot; it is deliberate. The payoff is
    // ~2.5x damage and a launch, and the long tell is what makes landing it feel
    // earned rather than mashed.
    windup: 0.235,
    active: 0.120,
    recovery: 0.380,
    cancel: 0.46,
    damageMul: 1.0,
    knockMul: 1.0,
    stagger: 0.72,
    hitstop: 'heavy',
    // a true overhead smash: cocked straight up behind the head, crashing down
    // through the front and stopping dead.
    // measured n=49 over two runs: yaw +2.82 -> +0.40, pitch +1.08 -> -0.09,
    // tip 1.40m, hilt 0.61m. outCubic 19-24deg RMS, the best of the six.
    // The old pitchTo of -0.97 had the club finishing at ankle height; it does
    // not — the animated smash stops level, and the follow-through is the body
    // folding over it, not the club continuing to the floor.
    yawFrom: 2.82, yawTo: 0.40,
    pitchFrom: 1.08, pitchTo: -0.09,
    pivot: [0.0, 1.28, 0.0],
    hilt01: 0.30, tip01: 0.68,
    spin: 0.0,
    lunge: 3.6,
    ease: 'outCubic',
    shakeMul: 2.2,
    swingSound: 'swing_heavy',
    swingPitch: 0.82,
    launch: 0.42,      // extra upward knockback: heavies pop targets off the floor
    fovPunch: 6.5,
  },
};

/** Order the light button walks through while the chain window is open. */
export const LIGHT_CHAIN = [ATTACKS.light1, ATTACKS.light2, ATTACKS.light3];

/** Total committed time of a move, for tuning readouts and AI reaction windows. */
export const attackDuration = (a) => a.windup + a.active + a.recovery;
