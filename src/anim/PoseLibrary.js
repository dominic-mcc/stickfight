import { makePose, mirrorSpec, poseLerp, MASK } from './Pose.js';

/**
 * Every pose in the game, authored by hand in character-space degrees.
 * See Pose.js for the axis conventions; the short version is
 *   +X back/up, +Y left, +Z roll-left, and left/right limbs mirror by negating Y and Z.
 *
 * `stick: [azimuth, elevation, weight]` is where the shaft points, in the same
 * character space: azimuth 0 is straight ahead and positive swings toward the
 * character's LEFT (±180 = straight behind), elevation is degrees above the
 * horizon. The wrist solver in AnimSystem puts it there. Authoring the weapon
 * arc explicitly is the difference between a swing you can read and an arm
 * animation that happens to have a club on the end of it.
 *
 * THE CHARACTER: a construction worker in a hard hat who has picked up a stick.
 * He carries it shouldered like a labourer carries a plank, he swings it like a
 * man who has never swung anything, and he over-commits to everything. The
 * comedy has to live in the timing — a long coil, a violent two-frame strike, a
 * held impact and a stumble out — not in extreme poses alone.
 *
 * Timing notes that matter more than the numbers:
 *  - Every strike is wind-back -> whip -> HOLD -> settle. The hold is authored
 *    as two identical keys a few frames apart. Without it the impact reads as a
 *    smear and the hit lands on nothing.
 *  - Anticipation is slow-out, the strike itself is `whip` (t^4) so almost all
 *    of the travel happens in the last two frames, and the recovery is `snap`
 *    (fast out, long tail) so the character keeps drifting after the swing.
 *  - Poses deliberately overshoot the "correct" silhouette. The spring layer in
 *    AnimSystem adds another overshoot on top. Tasteful is the failure mode.
 */

// --- easing -----------------------------------------------------------------

const pow = Math.pow;
export const EASE = {
  linear: (t) => t,
  in: (t) => t * t * t,
  out: (t) => 1 - pow(1 - t, 3),
  inOut: (t) => (t < 0.5 ? 4 * t * t * t : 1 - pow(-2 * t + 2, 3) / 2),
  /** slow out of the pose, very long tail — recoveries and settles */
  snap: (t) => 1 - pow(1 - t, 5),
  /** almost all travel in the final frames — the strike itself */
  whip: (t) => t * t * t * t,
  /** overshoots past 1 then comes back — anticipation and pop */
  back: (t) => { const c1 = 1.9, c3 = c1 + 1; return 1 + c3 * pow(t - 1, 3) + c1 * pow(t - 1, 2); },
  /** eases out with a small bounce — landings, taunt beats */
  bounce: (t) => 1 - pow(1 - t, 2) * Math.cos(t * 7.5) * 0.35 - pow(1 - t, 2) * 0.65,
};

// --- the pose the whole game hangs off ---------------------------------------

/**
 * Combat guard stance. The club is CARRIED, cocked back over the right
 * shoulder like a man waiting to hit something with a plank — instantly
 * readable at any distance, always primed for the first swing, and it keeps a
 * metre-long lever out of the walk cycle where it used to read as a lance.
 *
 * Bladed left-shoulder-forward, weight on the back foot, knees soft, chin
 * jutting: the posture of somebody who thinks he knows what he's doing.
 *
 * The shaft elevation is the number that decides whether that description is
 * true. At the 40 degrees this was originally authored at, the club leaves the
 * fist and climbs away from the body at arm's length — photographed head-on it
 * is a wand held up at 45 degrees with clear sky between it and the shoulder it
 * is supposed to be resting on, and it never touches him anywhere. 26 degrees,
 * with the azimuth swung further behind, lays the shaft along the line of the
 * trapezius, which is the pose the whole character is built on. It also buys the
 * idle's hoist beat (which stays up at 68) twice the contrast it had.
 */
const READY = {
  Hips: [2, -15, -3], off: [0.012, -0.018, 0],
  Spine: [-4, 7, 1],
  Spine1: [-4, 8, 1],
  Spine2: [-3, 10, 2],
  Neck: [-5, -3, 0],
  Head: [-2, -2, 0],
  LeftShoulder: [0, 8, -4],
  LeftArm: [4, 14, 73],           // hangs 17 deg off the ribs, not out at 40
  LeftForeArm: [0, -44, 0],
  LeftHand: [0, -8, 8],
  RightShoulder: [0, -5, 11],     // hitched: this shoulder is taking the weight
  RightArm: [8, -20, -74],
  RightForeArm: [0, 84, 0],        // the fist sits on the pec, not by the ear
  RightHand: [-8, 0, -16],
  stick: [-150, 26, 0.9],          // laid along the shoulder line, tip high and BEHIND
  LeftUpLeg: [10, -10, -5],
  LeftLeg: [-19, 0, 0],
  LeftFoot: [9, 0, 0],
  LeftToeBase: [-3, 0, 0],
  RightUpLeg: [-6, 9, 6],
  RightLeg: [-14, 0, 0],
  RightFoot: [-5, 0, 0],          // back heel just off the deck, ball planted
  RightToeBase: [9, 0, 0],
};

const merge = (...parts) => Object.assign({}, ...parts);

// ---------------------------------------------------------------------------
// IDLE — breathing, a weight shift, and an occasional glance.
// One long asymmetric loop so the eye never catches the repeat.
// ---------------------------------------------------------------------------

/** Neutral beat of the loop: weight on the back foot, club settled. */
const idleA = merge(READY, {});

/** Inhale: chest widens and rises, shoulders lift, chin comes up a hair. */
const idleBreatheIn = merge(READY, {
  Spine: [-2, 7, 1],
  Spine1: [-2, 8, 1, 1.028, 1.016, 1.028],   // chest widens, not just rises
  Spine2: [-1, 10, 2, 1.034, 1.014, 1.030],
  Neck: [-2, -3, 0],
  Head: [0, -2, 0],
  LeftShoulder: [0, 8, -9],
  RightShoulder: [0, -5, 18],
  LeftArm: [4, 14, 70],
  RightArm: [6, -22, -65],
  stick: [-152, 30, 0.9],
  off: [0.012, -0.020, 0],
});

/** Exhale: everything sinks, the shoulders drop, the club drops a degree. */
const idleBreatheOut = merge(READY, {
  Spine: [-6, 7, 1],
  Spine1: [-6, 8, 1, 0.994, 0.992, 0.994],
  Spine2: [-5, 10, 2, 0.992, 0.990, 0.992],
  Neck: [-7, -3, 0], Head: [-3, -2, 0],
  LeftShoulder: [0, 8, -1],
  RightShoulder: [0, -5, 9],
  stick: [-148, 22, 0.9],
  off: [0.012, -0.026, 0],
});

/**
 * The weight goes over onto the FRONT (left) leg: the pelvis swings across, the
 * spine counter-curves to keep the head over the feet, and the hip pops. This is
 * the single read that separates a character standing from a mesh standing.
 */
const idleShiftLeft = merge(READY, {
  Hips: [2, -12, 7], off: [-0.045, -0.016, 0.004],
  Spine: [-4, 5, -6], Spine1: [-4, 5, -5], Spine2: [-3, 7, -4],
  Neck: [-5, 0, 3], Head: [-2, 1, 4],
  LeftShoulder: [0, 8, 1], RightShoulder: [0, -5, 8],
  LeftArm: [4, 12, 78], LeftForeArm: [0, -36, 0],
  RightArm: [8, -20, -58], RightForeArm: [0, 100, 0],
  stick: [-144, 18, 0.9],
  LeftUpLeg: [6, -12, -8], LeftLeg: [-10, 0, 0], LeftFoot: [5, 0, 0],
  RightUpLeg: [-13, 7, 4], RightLeg: [-30, 0, 0], RightFoot: [15, 0, 0],
});

/** ...and back onto the right, overshooting slightly the other way. */
const idleShiftRight = merge(READY, {
  Hips: [2, -18, -8], off: [0.052, -0.018, -0.004],
  Spine: [-4, 9, 6], Spine1: [-4, 10, 5], Spine2: [-3, 12, 5],
  Neck: [-5, -5, -3], Head: [-2, -4, -4],
  LeftShoulder: [0, 8, -8], RightShoulder: [0, -5, 17],
  LeftArm: [4, 16, 68], LeftForeArm: [0, -50, 0],
  RightArm: [4, -24, -66], RightForeArm: [0, 110, 0],
  stick: [-156, 32, 0.9],
  LeftUpLeg: [15, -8, -3], LeftLeg: [-28, 0, 0], LeftFoot: [14, 0, 0],
  RightUpLeg: [-6, 10, 8], RightLeg: [-14, 0, 0], RightFoot: [7, 0, 0],
});

/**
 * The hoist. He re-grips: the club snaps up off the shoulder, he rises onto the
 * balls of his feet for a frame, then it drops back down and he absorbs it in
 * the knees. Fast up, slow settle — the whole joke is in that asymmetry.
 */
const idleHoistUp = merge(READY, {
  Hips: [0, -16, -3], off: [0.010, 0.014, 0],
  Spine: [2, 8, 1], Spine1: [3, 9, 1, 1.02, 1.02, 1.02], Spine2: [4, 11, 2],
  Neck: [-2, -4, 0], Head: [2, -3, 0],
  LeftShoulder: [0, 9, -14], RightShoulder: [0, -6, 26],
  LeftArm: [2, 10, 64], LeftForeArm: [0, -56, 0],
  RightArm: [-2, -26, -74], RightForeArm: [0, 92, 0], RightHand: [-16, 0, -6],
  stick: [-168, 68, 0.95],           // whipped up, almost vertical behind him
  LeftUpLeg: [7, -10, -5], LeftLeg: [-12, 0, 0], LeftFoot: [-4, 0, 0], LeftToeBase: [8, 0, 0],
  RightUpLeg: [-6, 9, 6], RightLeg: [-14, 0, 0], RightFoot: [-6, 0, 0], RightToeBase: [10, 0, 0],
});

/** The catch: club lands back on the shoulder, knees take the weight. */
const idleHoistSet = merge(READY, {
  Hips: [5, -15, -4, 1.03, 0.97, 1.03], off: [0.014, -0.095, 0.006],
  Spine: [-8, 7, 1], Spine1: [-7, 8, 1], Spine2: [-6, 10, 2],
  Neck: [-9, -3, 0], Head: [-5, -2, 0],
  LeftShoulder: [0, 8, 2], RightShoulder: [0, -5, 6],
  RightArm: [10, -18, -56], RightForeArm: [0, 112, 0],
  stick: [-140, 16, 0.9],
  LeftUpLeg: [17, -10, -5], LeftLeg: [-30, 0, 0], LeftFoot: [15, 0, 0],
  RightUpLeg: [-14, 9, 6], RightLeg: [-34, 0, 0], RightFoot: [17, 0, 0],
});

/** A look-around: eyes and head lead, the chest follows a beat later. */
const idleGlance = merge(READY, {
  Hips: [2, -19, -3], off: [0.020, -0.018, 0],
  Spine: [-4, 12, 2], Spine1: [-4, 15, 1], Spine2: [-3, 20, 1],
  Neck: [-2, 30, -4], Head: [3, 26, -6],
  LeftArm: [4, 18, 70], RightArm: [8, -18, -64], RightForeArm: [0, 102, 0],
  stick: [-160, 32, 0.9],
  LeftUpLeg: [11, -12, -6], RightUpLeg: [-10, 11, 6],
});

/** Shoulder roll — the one you do when you have been holding something heavy. */
const idleRoll = merge(READY, {
  Hips: [2, -14, -2], off: [0.010, -0.022, 0],
  Spine: [-2, 6, -1], Spine1: [-1, 7, -2], Spine2: [0, 9, -3],
  Neck: [-8, -1, 3], Head: [-4, -1, 4],
  LeftShoulder: [0, 10, -16], RightShoulder: [0, -8, 24],
  LeftArm: [2, 8, 66], LeftForeArm: [0, -58, 0],
  RightArm: [0, -28, -70], RightForeArm: [0, 98, 0],
  stick: [-158, 36, 0.9],
});

const idleSettle = merge(READY, {
  Hips: [2, -13, 1], off: [-0.010, -0.016, 0],
  Spine: [-5, 5, -2], Spine1: [-5, 6, -2], Spine2: [-4, 8, -1],
  Neck: [-6, 1, 1], Head: [-3, 1, 1],
  LeftUpLeg: [9, -9, -4], LeftLeg: [-22, 0, 0],
  RightUpLeg: [-8, 8, 5], RightLeg: [-17, 0, 0],
  stick: [-148, 20, 0.9],
});

// ---------------------------------------------------------------------------
// LOCOMOTION — half-cycles authored once, mirrored for the other half so the
// gait is provably symmetric. Arms are authored per-key because the right hand
// is carrying a stick and must not swing like an empty hand.
// ---------------------------------------------------------------------------

/** t=0 : left heel strike, right toe off */
const walkContact = {
  Hips: [1, -13, 3], off: [-0.012, -0.016, 0],
  Spine: [-3, 6, -1], Spine1: [-2, 8, -1], Spine2: [-1, 9, -2],
  Neck: [3, -3, 0], Head: [1, -2, 0],
  LeftUpLeg: [27, -5, -2], LeftLeg: [-9, 0, 0], LeftFoot: [15, 0, 0], LeftToeBase: [-8, 0, 0],
  RightUpLeg: [-23, 5, 3], RightLeg: [-15, 0, 0], RightFoot: [-26, 0, 0], RightToeBase: [26, 0, 0],
};

/** t=0.25 : left leg supports, right knee drives through, body at its highest */
const walkPass = {
  Hips: [1, -2, -5], off: [-0.03, 0.024, 0],
  Spine: [-3, 1, 1], Spine1: [-2, 1, 1], Spine2: [-1, 2, 2],
  Neck: [3, 0, 0], Head: [1, 0, 0],
  LeftUpLeg: [4, -4, -2], LeftLeg: [-7, 0, 0], LeftFoot: [5, 0, 0], LeftToeBase: [-2, 0, 0],
  RightUpLeg: [7, 4, 3], RightLeg: [-54, 0, 0], RightFoot: [-12, 0, 0], RightToeBase: [4, 0, 0],
};

/**
 * The right arm is not a free arm — there is a club balanced on that shoulder.
 * It braces, bounces a couple of degrees with each footfall, and otherwise stays
 * put; only the left arm swings. Giving the loaded arm a full counter-swing was
 * what made the run read as "man carrying nothing, stick attached to wrist".
 */
/**
 * Elevation here is the difference between "shouldered" and "flagpole".
 *
 * The first version of these carried the shaft at 34-58 degrees above the
 * horizon; photographed head-on at speed that is a metre-long spar sticking out
 * of his fist at 45 degrees with clear sky between it and his body — a man
 * jogging with a banner, not a labourer with a plank. Dropping it to ~20-30 and
 * swinging the azimuth further behind lays the shaft along the line of the
 * shoulder, where it belongs, and it still clears the head by a comfortable
 * margin during the bounce.
 */
const carryA = {   // shoulder loaded, footfall on the right
  RightShoulder: [0, -6, 16], RightArm: [4, -24, -64], RightForeArm: [0, 108, 0], RightHand: [-8, 0, -16],
  stick: [-152, 26, 0.9],
};
const carryB = {   // rebound between footfalls
  RightShoulder: [0, -5, 10], RightArm: [8, -20, -58], RightForeArm: [0, 102, 0], RightHand: [-8, 0, -16],
  stick: [-146, 18, 0.9],
};

const walkArmsA = merge(carryA, {   // left arm back
  LeftShoulder: [0, 11, -3], LeftArm: [5, 30, 76], LeftForeArm: [0, -34, 0], LeftHand: [0, -8, 8],
});
const walkArmsPass = merge(carryB, {
  LeftShoulder: [0, 8, -5], LeftArm: [5, 4, 74], LeftForeArm: [0, -50, 0], LeftHand: [0, -8, 8],
});
const walkArmsB = merge(carryA, {   // left arm forward
  LeftShoulder: [0, 5, -8], LeftArm: [5, -26, 72], LeftForeArm: [0, -62, 0], LeftHand: [0, -8, 8],
});
const walkArmsPassB = merge(carryB, {
  LeftShoulder: [0, 8, -5], LeftArm: [5, -4, 74], LeftForeArm: [0, -54, 0], LeftHand: [0, -8, 8],
});

/** t=0 : left foot strike, torso pitched forward, opposite leg already folding */
const runContact = {
  Hips: [-4, -18, 4], off: [-0.02, -0.045, 0],
  Spine: [-8, 8, -2], Spine1: [-7, 10, -2], Spine2: [-6, 12, -3],
  Neck: [11, -4, 0], Head: [4, -3, 0],
  LeftUpLeg: [44, -6, -3], LeftLeg: [-18, 0, 0], LeftFoot: [8, 0, 0], LeftToeBase: [-6, 0, 0],
  RightUpLeg: [-42, 6, 4], RightLeg: [-70, 0, 0], RightFoot: [-20, 0, 0], RightToeBase: [18, 0, 0],
};

/** t=0.25 : drive/flight — support leg extended behind, swing knee high */
const runFlight = {
  Hips: [-4, -3, -6], off: [-0.024, 0.055, 0],
  Spine: [-9, 2, 1], Spine1: [-8, 2, 1], Spine2: [-7, 3, 2],
  Neck: [12, 0, 0], Head: [4, 0, 0],
  LeftUpLeg: [-14, -5, -3], LeftLeg: [-38, 0, 0], LeftFoot: [-22, 0, 0], LeftToeBase: [14, 0, 0],
  RightUpLeg: [46, 5, 4], RightLeg: [-88, 0, 0], RightFoot: [4, 0, 0], RightToeBase: [-4, 0, 0],
};

const carryRunA = {
  RightShoulder: [0, -8, 20], RightArm: [0, -26, -70], RightForeArm: [0, 112, 0], RightHand: [-10, 0, -14],
  stick: [-158, 30, 0.92],
};
const carryRunB = {
  RightShoulder: [0, -5, 10], RightArm: [10, -18, -56], RightForeArm: [0, 100, 0], RightHand: [-10, 0, -14],
  stick: [-148, 16, 0.92],
};

const runArmsA = merge(carryRunA, {
  LeftShoulder: [0, 15, -4], LeftArm: [4, 52, 74], LeftForeArm: [0, -88, 0], LeftHand: [0, -10, 6],
});
const runArmsFlight = merge(carryRunB, {
  LeftShoulder: [0, 10, -6], LeftArm: [4, 10, 72], LeftForeArm: [0, -76, 0], LeftHand: [0, -10, 6],
});
const runArmsB = merge(carryRunA, {
  LeftShoulder: [0, 6, -9], LeftArm: [4, -38, 72], LeftForeArm: [0, -68, 0], LeftHand: [0, -10, 6],
});
const runArmsFlightB = merge(carryRunB, {
  LeftShoulder: [0, 10, -6], LeftArm: [4, -12, 72], LeftForeArm: [0, -72, 0], LeftHand: [0, -10, 6],
});

/** Sprint: everything past the point of taste. Heel to backside, chest over toes. */
const sprintContact = {
  Hips: [-9, -22, 5], off: [-0.022, -0.058, 0],
  Spine: [-13, 10, -3], Spine1: [-12, 12, -3], Spine2: [-10, 15, -4],
  Neck: [18, -5, 0], Head: [7, -4, 0],
  LeftUpLeg: [56, -7, -3], LeftLeg: [-16, 0, 0], LeftFoot: [4, 0, 0], LeftToeBase: [-4, 0, 0],
  RightUpLeg: [-54, 7, 4], RightLeg: [-96, 0, 0], RightFoot: [-16, 0, 0], RightToeBase: [14, 0, 0],
};
const sprintFlight = {
  Hips: [-9, -4, -7], off: [-0.026, 0.075, 0],
  Spine: [-14, 3, 1], Spine1: [-13, 3, 1], Spine2: [-11, 4, 2],
  Neck: [19, 0, 0], Head: [7, 0, 0],
  LeftUpLeg: [-22, -6, -3], LeftLeg: [-52, 0, 0], LeftFoot: [-26, 0, 0], LeftToeBase: [18, 0, 0],
  RightUpLeg: [58, 6, 4], RightLeg: [-126, 0, 0], RightFoot: [8, 0, 0], RightToeBase: [-6, 0, 0],
};
/**
 * At a full sprint the club is no longer balanced — it is clamped to the chest
 * with the tip pitched forward, the way anyone actually runs with a long object.
 */
const carrySprintA = {
  RightShoulder: [0, -10, 24], RightArm: [-4, -18, -76], RightForeArm: [0, 124, 0], RightHand: [-14, 0, -8],
  stick: [-164, 34, 0.95],
};
const carrySprintB = {
  RightShoulder: [0, -6, 12], RightArm: [12, -10, -60], RightForeArm: [0, 110, 0], RightHand: [-14, 0, -8],
  stick: [-152, 18, 0.95],
};

const sprintArmsA = merge(carrySprintA, {
  LeftShoulder: [0, 19, -6], LeftArm: [2, 70, 70], LeftForeArm: [0, -108, 0], LeftHand: [0, -12, 4],
});
const sprintArmsFlight = merge(carrySprintB, {
  LeftShoulder: [0, 12, -8], LeftArm: [2, 14, 70], LeftForeArm: [0, -92, 0], LeftHand: [0, -12, 4],
});
const sprintArmsB = merge(carrySprintA, {
  LeftShoulder: [0, 7, -11], LeftArm: [2, -52, 70], LeftForeArm: [0, -80, 0], LeftHand: [0, -12, 4],
});
const sprintArmsFlightB = merge(carrySprintB, {
  LeftShoulder: [0, 12, -8], LeftArm: [2, -16, 70], LeftForeArm: [0, -88, 0], LeftHand: [0, -12, 4],
});

// ---------------------------------------------------------------------------
// TURN IN PLACE
//
// Swinging the mouse spins the character on the spot, and with only idle and
// gait clips to blend that means both soles rotate while glued to the dirt —
// the single clearest tell that nobody is home. Real people cannot pivot on two
// feet: they weight one, unweight the other, and swing it round in steps.
//
// So: a two-step shuffle, phase-driven by ANGLE TURNED rather than by time, so
// a slow drag of the mouse produces slow deliberate steps and a flick produces
// a scramble. Lower-body only — the torso is already leaning into the turn from
// the yaw-rate springs, and the arms must stay free for the club.
//
// Authored for a turn to the character's LEFT (pivot on the left foot, swing the
// right foot round). The right-hand version is the mirror, taken for free.
// ---------------------------------------------------------------------------

/** Weight settling onto the pivot (left) foot; the free foot is unweighting. */
const turnPlant = {
  Hips: [1, -6, 4], off: [-0.020, -0.012, 0],
  Spine: [-2, 3, -2], Spine1: [-2, 3, -2], Spine2: [-1, 4, -2],
  LeftUpLeg: [4, -9, -6], LeftLeg: [-16, 0, 0], LeftFoot: [8, 0, 0], LeftToeBase: [-2, 0, 0],
  RightUpLeg: [-8, 16, 5], RightLeg: [-24, 0, 0], RightFoot: [-14, 0, 0], RightToeBase: [16, 0, 0],
};

/** Mid-step: the free foot is off the deck and crossing round the pivot. */
const turnSwing = {
  Hips: [0, 4, -5], off: [-0.010, 0.016, 0],
  Spine: [-2, -2, 2], Spine1: [-2, -2, 2], Spine2: [-1, -3, 3],
  LeftUpLeg: [2, -6, -4], LeftLeg: [-10, 0, 0], LeftFoot: [4, 0, 0], LeftToeBase: [0, 0, 0],
  RightUpLeg: [16, 30, 7], RightLeg: [-52, 0, 0], RightFoot: [-6, 0, 0], RightToeBase: [4, 0, 0],
};

/** ...and the pivot foot unsticks and catches up under the body. */
const turnCatch = {
  Hips: [1, 1, 1], off: [0.004, 0.014, 0],
  Spine: [-2, -1, 1], Spine1: [-2, -1, 1], Spine2: [-1, -2, 2],
  LeftUpLeg: [12, 6, -6], LeftLeg: [-44, 0, 0], LeftFoot: [-8, 0, 0], LeftToeBase: [10, 0, 0],
  RightUpLeg: [-2, 12, 6], RightLeg: [-18, 0, 0], RightFoot: [6, 0, 0], RightToeBase: [-2, 0, 0],
};

/** The free foot lands wide and ahead of the new facing; weight transfers. */
const turnSet = {
  Hips: [2, 8, -6], off: [0.018, -0.020, 0],
  Spine: [-3, -4, 3], Spine1: [-3, -5, 3], Spine2: [-2, -6, 4],
  LeftUpLeg: [-6, -14, -5], LeftLeg: [-20, 0, 0], LeftFoot: [-10, 0, 0], LeftToeBase: [14, 0, 0],
  RightUpLeg: [10, 22, 8], RightLeg: [-22, 0, 0], RightFoot: [10, 0, 0], RightToeBase: [-2, 0, 0],
};

// ---------------------------------------------------------------------------
// COMBO — quick, quick, BIG.
// ---------------------------------------------------------------------------

/**
 * 1: a diagonal chop out of the carry — the club comes off the shoulder, back
 * and up, then down across the body to his low-left. The hips fire first, the
 * chest follows, the arm is last: a whip, not a push.
 */
const a1Wind = merge(READY, {
  Hips: [2, -36, -4], off: [0.030, -0.028, 0.030],
  Spine: [0, -16, -3], Spine1: [-1, -18, -3], Spine2: [-2, -22, -4],
  Neck: [-2, 26, 3], Head: [1, 22, 4],           // head stays on target while the body coils away
  LeftShoulder: [0, 16, -12], LeftArm: [6, 34, 58], LeftForeArm: [0, -88, 0], LeftHand: [0, -12, 12],
  RightShoulder: [0, -18, 30], RightArm: [-10, -34, -78, 1, 1.03, 1], RightForeArm: [0, 96, 0], RightHand: [-18, 0, -6],
  stick: [-124, 46, 1],                          // cocked back over the shoulder
  LeftUpLeg: [15, -11, -5], LeftLeg: [-26, 0, 0], LeftFoot: [13, 0, 0],
  RightUpLeg: [-14, 9, 6], RightLeg: [-26, 0, 0], RightFoot: [11, 0, 0],
});
const a1Strike = merge(READY, {
  Hips: [0, 26, 5], off: [-0.026, -0.030, -0.040],
  Spine: [-8, 18, 7], Spine1: [-9, 21, 8], Spine2: [-10, 26, 9, 1.04, 0.96, 1.03],
  Neck: [-4, -12, -4], Head: [-2, -10, -5],
  LeftShoulder: [0, -8, 4], LeftArm: [6, -22, 62], LeftForeArm: [0, -50, 0], LeftHand: [0, -10, 10],
  RightShoulder: [0, 14, -14], RightArm: [10, 40, -34, 1, 1.05, 1], RightForeArm: [0, 22, 0], RightHand: [4, 8, -4],
  // Combat's light1 hitbox sweeps yaw +66 -> -76 deg at pitch +9 -> -13, so on
  // the mid-active frame the club is level and pointing straight down the barrel.
  // Anything lower and the swing visibly misses what it just damaged.
  stick: [4, -2, 1],
  LeftUpLeg: [4, -14, -5], LeftLeg: [-16, 0, 0], LeftFoot: [6, 0, 0],
  RightUpLeg: [-2, 13, 7], RightLeg: [-18, 0, 0], RightFoot: [-8, 0, 0], RightToeBase: [12, 0, 0],
});
const a1Follow = merge(a1Strike, {
  Hips: [-2, 42, 8], off: [-0.036, -0.032, -0.030],
  Spine: [-17, 24, 9], Spine1: [-18, 27, 10], Spine2: [-19, 33, 11],
  RightArm: [12, 54, -40], RightForeArm: [0, 34, 0],
  LeftArm: [6, -32, 58],
  stick: [84, -22, 1],                           // keeps travelling past contact
});

/** 2: backhand return, low-left up to high-right. Faster, meaner, off-balance. */
const a2Wind = merge(READY, {
  Hips: [2, 30, 6], off: [-0.028, -0.022, 0.024],
  Spine: [-8, 22, 6], Spine1: [-9, 25, 7], Spine2: [-10, 30, 8],
  Neck: [-2, -18, -4], Head: [1, -16, -4],
  LeftShoulder: [0, -8, -6], LeftArm: [4, -30, 54], LeftForeArm: [0, -54, 0], LeftHand: [0, -8, 12],
  RightShoulder: [0, 18, -20], RightArm: [12, 52, -18, 1, 1.03, 1], RightForeArm: [0, 40, 0], RightHand: [12, 10, 4],
  stick: [104, -38, 1],                          // dropped down past his left knee
  LeftUpLeg: [8, -13, -5], LeftLeg: [-20, 0, 0],
  RightUpLeg: [-4, 12, 7], RightLeg: [-24, 0, 0],
});
const a2Strike = merge(READY, {
  Hips: [4, -24, -5], off: [0.028, -0.028, -0.030],
  Spine: [-10, -14, -6], Spine1: [-11, -16, -7], Spine2: [-12, -19, -8, 1.04, 0.96, 1.03],
  Neck: [-2, 14, 4], Head: [0, 13, 4],
  LeftShoulder: [0, 16, -8], LeftArm: [6, 42, 64], LeftForeArm: [0, -70, 0], LeftHand: [0, -10, 10],
  // The hand has to finish IN FRONT: drawn 40 degrees back it put the butt half
  // a metre behind the hips, which ran the shaft straight through his stomach.
  RightShoulder: [0, -12, 12], RightArm: [2, 10, -44, 1, 1.05, 1], RightForeArm: [0, 42, 0], RightHand: [-6, -6, -8],
  stick: [-6, -1, 1],                            // level and out on the contact frame
  LeftUpLeg: [18, -9, -4], LeftLeg: [-28, 0, 0], LeftFoot: [15, 0, 0],
  RightUpLeg: [-12, 7, 5], RightLeg: [-14, 0, 0], RightFoot: [-4, 0, 0], RightToeBase: [8, 0, 0],
});
const a2Follow = merge(a2Strike, {
  Hips: [4, -38, -8],
  Spine2: [-13, -30, -11],
  RightArm: [-2, -18, -54], RightForeArm: [0, 54, 0],
  stick: [-88, 16, 1],
});

/**
 * 3: the BIG one. combat's light3 sweeps the hitbox yaw +93 -> -102 degrees at
 * a dropping pitch, with `spin: -0.95` turning the whole body — so this is a
 * two-handed ROUND-HOUSE, not the overhead it used to be. Coil past the right
 * shoulder, whip a 200-degree arc through chest height, over-rotate, stumble.
 */
const a3Wind = merge(READY, {
  Hips: [-4, -40, -5], off: [0.036, -0.014, 0.070],
  Spine: [2, -20, -4], Spine1: [3, -23, -5], Spine2: [4, -28, -6, 0.98, 1.05, 0.98],
  Neck: [-8, 30, 5], Head: [-10, 26, 5],         // chin tucked, eyes on the target
  LeftShoulder: [0, 16, -26], LeftArm: [-12, 34, -22], LeftForeArm: [0, -100, 0], LeftHand: [0, -14, 16],
  RightShoulder: [0, -16, 34], RightArm: [-20, -36, -30, 1, 1.04, 1], RightForeArm: [0, 108, 0], RightHand: [-20, 4, -6],
  stick: [-150, 64, 1],                          // wound right round behind him
  LeftUpLeg: [22, -12, -5], LeftLeg: [-32, 0, 0], LeftFoot: [16, 0, 0],
  RightUpLeg: [-22, 10, 6], RightLeg: [-36, 0, 0], RightFoot: [-16, 0, 0], RightToeBase: [16, 0, 0],
});
const a3Strike = merge(READY, {
  Hips: [2, 34, 6], off: [-0.026, -0.048, -0.070],
  Spine: [-14, 24, 8], Spine1: [-13, 27, 9], Spine2: [-12, 33, 10, 1.05, 0.95, 1.04],
  Neck: [-4, -16, -4], Head: [-1, -14, -4],
  LeftShoulder: [0, -6, 18], LeftArm: [12, -20, 74], LeftForeArm: [0, -40, 0], LeftHand: [0, -6, 4],
  RightShoulder: [0, 8, -20], RightArm: [16, 34, -50, 1, 1.06, 1], RightForeArm: [0, 30, 0], RightHand: [8, 4, 2],
  stick: [8, 4, 1],                              // level and out, right on the hitbox
  LeftUpLeg: [34, -12, -5], LeftLeg: [-44, 0, 0], LeftFoot: [18, 0, 0],
  RightUpLeg: [-20, 10, 7], RightLeg: [-28, 0, 0], RightFoot: [-10, 0, 0], RightToeBase: [22, 0, 0],
});
const a3Follow = merge(a3Strike, {
  Hips: [4, 52, 8], off: [-0.030, -0.062, -0.095],
  Spine: [-22, 32, 10], Spine1: [-21, 36, 11], Spine2: [-20, 44, 12],
  Neck: [-2, -22, -5], Head: [2, -20, -6],
  RightArm: [18, 48, -58], RightForeArm: [0, 42, 0],
  LeftArm: [12, -30, 78],
  stick: [104, -30, 1],                          // carried a long way past the target
  LeftLeg: [-52, 0, 0], RightLeg: [-34, 0, 0],
});
/** the stumble out of it — he over-committed and has to catch himself */
const a3Recover = merge(READY, {
  Hips: [4, 10, -3], off: [-0.010, -0.062, -0.040],
  Spine: [-18, 8, 3], Spine1: [-16, 8, 3], Spine2: [-14, 10, 4],
  Neck: [-4, -4, 0], Head: [-1, -4, 0],
  LeftShoulder: [0, 12, -14], LeftArm: [6, 6, 58], LeftForeArm: [0, -70, 0],
  RightShoulder: [0, -6, 2], RightArm: [16, 6, -48], RightForeArm: [0, 62, 0],
  stick: [-44, -22, 0.9],                        // dragging, tip still low
  LeftUpLeg: [24, -11, -5], LeftLeg: [-40, 0, 0], LeftFoot: [16, 0, 0],
  RightUpLeg: [-18, 9, 6], RightLeg: [-34, 0, 0], RightFoot: [8, 0, 0],
});

/** HEAVY: overhead smash. Long hang at the top, then everything at once. */
const hvCoil = merge(READY, {
  Hips: [-4, -12, -2], off: [0.010, -0.072, 0.040],
  Spine: [4, -4, 0], Spine1: [5, -5, 0], Spine2: [6, -6, 0],
  Neck: [-8, 6, 0], Head: [-10, 6, 0],
  LeftShoulder: [0, 8, -22], LeftArm: [-12, 26, -14], LeftForeArm: [0, -108, 0], LeftHand: [0, -12, 14],
  RightShoulder: [0, -8, 26], RightArm: [-18, -30, -20], RightForeArm: [0, 110, 0], RightHand: [-16, 0, -6],
  stick: [-172, 62, 1],
  LeftUpLeg: [24, -10, -4], LeftLeg: [-44, 0, 0], LeftFoot: [20, 0, 0],
  RightUpLeg: [-18, 8, 5], RightLeg: [-44, 0, 0], RightFoot: [18, 0, 0],
});
/**
 * Top of the swing: on the toes, stretched, hanging in the air for a beat.
 * Arm roll is what raises an arm on this rig — Z is measured from the T-pose,
 * so +74 on the right arm is 74 degrees ABOVE horizontal, and the left mirrors
 * to -70. Getting this sign wrong parks the arms at shoulder height and the
 * whole windup silently reads as a shrug.
 */
const hvTop = merge(READY, {
  Hips: [-9, -6, 0], off: [0, 0.055, 0.030],
  Spine: [16, -2, 0], Spine1: [18, -3, 0, 0.97, 1.08, 0.97], Spine2: [18, -4, 0, 0.97, 1.08, 0.97],
  Neck: [-14, 4, 0], Head: [-18, 4, 0],
  LeftShoulder: [0, 6, -32], LeftArm: [-8, 18, -78], LeftForeArm: [0, -74, 0], LeftHand: [0, -8, -10],
  RightShoulder: [0, -6, 32], RightArm: [-12, -22, 80], RightForeArm: [0, 66, 0], RightHand: [-6, 0, 12],
  stick: [-179, 88, 1],                      // dead vertical, hanging there
  LeftUpLeg: [6, -8, -3], LeftLeg: [-8, 0, 0], LeftFoot: [-16, 0, 0], LeftToeBase: [16, 0, 0],
  RightUpLeg: [-4, 6, 4], RightLeg: [-8, 0, 0], RightFoot: [-18, 0, 0], RightToeBase: [18, 0, 0],
});
/**
 * The frame it CONNECTS. combat's heavy hitbox is live from pitch +54 down to
 * -31 degrees, so mid-window the club is coming through around chest height —
 * that is where the target is, and the previous version skipped straight from
 * "overhead" to "buried in the dirt", so the club was never visibly on the
 * thing it damaged. Body already committed, feet still planted, arms leading.
 */
const hvStrike = merge(READY, {
  Hips: [4, -6, 0], off: [0, -0.050, -0.010],
  Spine: [-14, -2, 0], Spine1: [-13, -2, 0, 1.03, 0.97, 1.03], Spine2: [-12, -3, 0, 1.03, 0.97, 1.03],
  Neck: [-8, 2, 0], Head: [-4, 2, 0],
  LeftShoulder: [0, 4, -6], LeftArm: [4, -12, 40], LeftForeArm: [0, -52, 0], LeftHand: [0, -8, 6],
  RightShoulder: [0, -4, 8], RightArm: [2, 12, -42], RightForeArm: [0, 54, 0], RightHand: [-4, 0, -4],
  stick: [0, 18, 1],                         // through the target, still coming down
  LeftUpLeg: [30, -12, -6], LeftLeg: [-48, 0, 0], LeftFoot: [20, 0, 0],
  RightUpLeg: [24, 11, 7], RightLeg: [-46, 0, 0], RightFoot: [18, 0, 0],
});
/**
 * Contact. A wood-chopper's finish, not a collapse: hips driven DOWN and BACK,
 * torso folded a clean 40 degrees over a symmetric squat, both arms straight
 * out in front, club buried in the dirt. The previous version pitched the
 * pelvis back while lunging one leg forward, which read as falling over.
 */
const hvSlam = merge(READY, {
  Hips: [-6, -6, 0, 1.10, 0.90, 1.08], off: [0, -0.170, 0.075],
  Spine: [-30, -2, 0], Spine1: [-28, -2, 0, 1.06, 0.93, 1.06], Spine2: [-26, -3, 0, 1.06, 0.93, 1.06],
  Neck: [-14, 2, 0], Head: [-8, 2, 0],
  LeftShoulder: [0, 2, 20], LeftArm: [12, -18, 86], LeftForeArm: [0, -26, 0], LeftHand: [0, -4, 2],
  RightShoulder: [0, -2, -22], RightArm: [14, 18, -88], RightForeArm: [0, 24, 0], RightHand: [8, 0, 2],
  stick: [0, -74, 1],                        // straight down into the floor
  LeftUpLeg: [46, -14, -7], LeftLeg: [-66, 0, 0], LeftFoot: [24, 0, 0],
  RightUpLeg: [40, 13, 8], RightLeg: [-64, 0, 0], RightFoot: [22, 0, 0],
});
const hvSettle = merge(READY, {
  Hips: [-2, -8, 0], off: [0, -0.055, 0.035],
  Spine: [-18, 2, 0], Spine1: [-16, 3, 0], Spine2: [-14, 4, 1],
  Neck: [-6, 2, 0], Head: [-2, 2, 0],
  LeftShoulder: [0, 8, 4], LeftArm: [10, -4, 78], LeftForeArm: [0, -46, 0],
  RightShoulder: [0, -4, -4], RightArm: [14, 10, -72], RightForeArm: [0, 44, 0],
  stick: [-6, -58, 0.95],
  LeftUpLeg: [30, -12, -6], LeftLeg: [-48, 0, 0], LeftFoot: [18, 0, 0],
  RightUpLeg: [22, 10, 6], RightLeg: [-46, 0, 0], RightFoot: [16, 0, 0],
});

// ---------------------------------------------------------------------------
// DODGE — a panicked scramble, not a martial-arts roll.
//
// Anim cannot move the root (combat owns it), so a real somersault would have to
// come from pitching the whole body about the hip JOINT — which swings the head
// down through the floor on an arm's-length arc, and did. This is a low
// launch-and-scramble instead: compress, throw yourself, tuck the knees, land
// low on one hand. The forward pitch is capped so the hat never touches dirt,
// and it is much funnier: a man who dives without knowing how to land.
// ---------------------------------------------------------------------------

const dgCrouch = merge(READY, {
  Hips: [-4, -12, 0], off: [0, -0.170, 0.045],
  Spine: [-16, 6, 0], Spine1: [-15, 6, 0], Spine2: [-14, 7, 1],
  Neck: [-2, 2, 0], Head: [2, 2, 0],
  LeftShoulder: [0, 10, -12], LeftArm: [2, 24, 56], LeftForeArm: [0, -96, 0],
  RightShoulder: [0, -6, 20], RightArm: [-2, -26, -68], RightForeArm: [0, 116, 0],
  stick: [-160, 52, 0.85],
  LeftUpLeg: [46, -12, -6], LeftLeg: [-80, 0, 0], LeftFoot: [30, 0, 0],
  RightUpLeg: [38, 10, 7], RightLeg: [-78, 0, 0], RightFoot: [28, 0, 0],
});
/** launch: legs snap straight behind, chest out, free arm thrown forward */
const dgLaunch = merge(READY, {
  Hips: [-30, -10, 2], off: [0, -0.070, -0.030],
  Spine: [-14, 6, 1], Spine1: [-12, 6, 1], Spine2: [-10, 8, 2, 1.03, 0.98, 1.03],
  Neck: [14, 2, -2], Head: [18, 2, -3],          // chin UP: he is watching where he is going
  LeftShoulder: [0, 14, -22], LeftArm: [-24, 40, 12], LeftForeArm: [0, -62, 0], LeftHand: [0, -14, 14],
  RightShoulder: [0, -8, 10], RightArm: [4, -14, -44], RightForeArm: [0, 84, 0], RightHand: [-12, 0, -12],
  stick: [-118, 6, 0.8],                         // flung out wide for balance
  LeftUpLeg: [-24, -12, -6], LeftLeg: [-64, 0, 0], LeftFoot: [-22, 0, 0], LeftToeBase: [20, 0, 0],
  RightUpLeg: [-32, 10, 7], RightLeg: [-48, 0, 0], RightFoot: [-24, 0, 0], RightToeBase: [22, 0, 0],
});
/** the tuck at the top of the arc — knees up, back rounded, club windmilling */
const dgTuck = merge(READY, {
  Hips: [-34, -8, 4], off: [0, -0.060, -0.010],
  Spine: [-24, 4, 2], Spine1: [-22, 4, 2], Spine2: [-20, 5, 3],
  Neck: [8, 2, -2], Head: [10, 2, -3],
  LeftShoulder: [0, 12, -18], LeftArm: [-14, 46, 26], LeftForeArm: [0, -114, 0], LeftHand: [0, -14, 14],
  RightShoulder: [0, -8, 4], RightArm: [-6, -20, -34], RightForeArm: [0, 104, 0], RightHand: [-14, 0, -10],
  stick: [-60, -26, 0.8],                        // swung round in front of him
  LeftUpLeg: [78, -14, -8], LeftLeg: [-116, 0, 0], LeftFoot: [26, 0, 0],
  RightUpLeg: [66, 12, 9], RightLeg: [-108, 0, 0], RightFoot: [24, 0, 0],
});
/** legs reach for the floor before he gets there — the panic frame */
const dgReach = merge(dgTuck, {
  Hips: [-18, -8, 2], off: [0, -0.070, 0.010],
  Spine: [-20, 5, 1], Spine1: [-18, 5, 1],
  LeftUpLeg: [56, -14, -8], LeftLeg: [-72, 0, 0], LeftFoot: [4, 0, 0],
  RightUpLeg: [40, 12, 9], RightLeg: [-64, 0, 0], RightFoot: [2, 0, 0],
  LeftArm: [-8, 52, 40], LeftForeArm: [0, -96, 0],
  stick: [-96, 4, 0.8],
});
/** land: deep, wide, one hand on the deck, club planted. Absorb everything. */
const dgRise = merge(READY, {
  Hips: [-8, -16, -2], off: [0.020, -0.245, 0.060],
  Spine: [-22, 8, -1], Spine1: [-20, 8, -1], Spine2: [-18, 10, 0],
  Neck: [-2, 4, 0], Head: [4, 4, 0],
  LeftShoulder: [0, 14, -6], LeftArm: [8, 30, 74], LeftForeArm: [0, -46, 0], LeftHand: [-24, -8, 8],
  RightShoulder: [0, -6, 14], RightArm: [4, -22, -60], RightForeArm: [0, 104, 0],
  stick: [-150, 30, 0.85],
  LeftUpLeg: [62, -14, -8], LeftLeg: [-92, 0, 0], LeftFoot: [30, 0, 0],
  RightUpLeg: [8, 12, 8], RightLeg: [-82, 0, 0], RightFoot: [26, 0, 0],
});

// ---------------------------------------------------------------------------
// REACTIONS — flinch is ADDITIVE (plays over a run without cancelling it).
// ---------------------------------------------------------------------------

const flinchHit = {
  Hips: [4, 3, -2],
  Spine: [9, 4, -3], Spine1: [11, 5, -4], Spine2: [13, 6, -5, 1.04, 0.95, 1.04],
  Neck: [17, -6, 4], Head: [15, -8, 5],
  LeftShoulder: [0, -6, 6], LeftArm: [-8, -14, -14], LeftForeArm: [0, -18, 0],
  RightShoulder: [0, 6, -6], RightArm: [-8, 14, 14], RightForeArm: [0, 18, 0],
  LeftUpLeg: [-5, 0, 0], RightUpLeg: [-4, 0, 0],
};
const flinchBack = {
  Hips: [-2, -1, 1],
  Spine: [-5, -2, 1], Spine1: [-6, -2, 2], Spine2: [-7, -3, 2],
  Neck: [-9, 3, -2], Head: [-8, 4, -2],
  LeftArm: [3, 6, 5], RightArm: [3, -6, -5],
};

/**
 * CONNECT — the club hitting something, played additively over whatever swing is
 * already running. Springs alone gave a wobble; the gate is "does a hit visibly
 * bend the pose on the frame it lands", and only a pose can do that. Two frames
 * of everything stopping dead and compressing, then it lets go.
 */
const connectJolt = {
  Hips: [3, -4, 2],
  Spine: [7, -5, 3], Spine1: [9, -6, 4], Spine2: [11, -8, 5, 1.05, 0.94, 1.05],
  Neck: [-9, 5, -3], Head: [-7, 6, -4],
  LeftShoulder: [0, -5, 8], LeftArm: [-6, -10, -18], LeftForeArm: [0, -14, 0],
  RightShoulder: [0, 6, -12], RightArm: [-10, 12, 24], RightForeArm: [0, 22, 0],
  RightHand: [14, 0, 0],
  LeftUpLeg: [-6, 0, 0], RightUpLeg: [-5, 0, 0],
};
const connectBack = {
  Spine: [-3, 2, -1], Spine1: [-4, 3, -2], Spine2: [-5, 3, -2],
  Neck: [4, -2, 1], Head: [4, -3, 2],
  RightArm: [4, -5, -9], LeftArm: [3, 4, 7],
};

/**
 * Taking one. The recoil is a CHAIN — pelvis, ribs, chin — but the amounts have
 * to fall off up the body, not pile up: +22/+24/+26 on the spine with another
 * +30/+26 on the neck and head summed to 128 degrees of backward bend, and with
 * the head spring's 43-degree overshoot on top the face ended up *below and
 * behind* the shoulders. It read as a decapitation. Halved, with the chin left
 * up: the hit should snap his head back, not off.
 */
const stgHit = merge(READY, {
  Hips: [8, 7, -4], off: [0, -0.030, 0.09],
  Spine: [10, 9, -5], Spine1: [11, 11, -6], Spine2: [12, 13, -7, 1.06, 0.93, 1.06],
  Neck: [6, -13, 7], Head: [2, -15, 8],
  LeftShoulder: [0, -14, 14], LeftArm: [-18, -6, 40], LeftForeArm: [0, -54, 0], LeftHand: [0, -10, 0],
  RightShoulder: [0, 12, -14], RightArm: [-16, 22, -44], RightForeArm: [0, 50, 0], RightHand: [-12, 0, -8],
  LeftUpLeg: [-16, -8, -4], LeftLeg: [-14, 0, 0], LeftFoot: [-14, 0, 0], LeftToeBase: [18, 0, 0],
  // A stagger is a step back, not a hop: the old key lifted the trailing foot
  // 38cm off the deck, measured.
  RightUpLeg: [-16, 8, 6], RightLeg: [-26, 0, 0], RightFoot: [12, 0, 0],
  stick: [-64, 22, 0.55],          // the club flies out wide, half-lost
});
const stgCatch = merge(READY, {
  Hips: [-8, -4, 3], off: [0, -0.098, -0.04],
  Spine: [-14, -4, 3], Spine1: [-13, -5, 4], Spine2: [-12, -6, 4],
  Neck: [-6, 8, -4], Head: [-4, 8, -4],
  LeftArm: [4, 28, 44], LeftForeArm: [0, -74, 0],
  RightArm: [6, -4, -44], RightForeArm: [0, 78, 0],
  LeftUpLeg: [34, -10, -5], LeftLeg: [-62, 0, 0], LeftFoot: [22, 0, 0],
  RightUpLeg: [-28, 8, 6], RightLeg: [-56, 0, 0], RightFoot: [20, 0, 0],
  stick: [-118, 12, 0.6],          // dragged back toward the shoulder
});

// ---------------------------------------------------------------------------
// DEATH — a pratfall, not a collapse. Beat: freeze, wobble, over you go.
// ---------------------------------------------------------------------------

const dthFreeze = merge(READY, {
  Hips: [4, -10, 0], off: [0, -0.006, 0],
  Spine: [6, 4, 0], Spine1: [7, 4, 0], Spine2: [8, 5, 1, 1.02, 0.99, 1.02],
  Neck: [-8, 2, 0], Head: [-12, 2, 2],
  LeftShoulder: [0, 8, -16], LeftArm: [-14, 26, 40], LeftForeArm: [0, -60, 0],
  RightShoulder: [0, -8, -16], RightArm: [-12, -8, -42], RightForeArm: [0, 56, 0],
  LeftUpLeg: [6, -8, -4], LeftLeg: [-14, 0, 0],
  RightUpLeg: [-4, 6, 4], RightLeg: [-12, 0, 0],
  stick: [-120, 30, 0.6],
});
const dthWobble = merge(dthFreeze, {
  Hips: [-6, -16, 6], off: [0.04, -0.018, 0],
  Spine: [-4, 8, 8], Spine1: [-5, 9, 10], Spine2: [-6, 10, 12],
  Neck: [10, -6, -10], Head: [14, -8, -12],
  LeftArm: [-30, 34, 18], LeftForeArm: [0, -40, 0],
  RightArm: [-28, -18, -22], RightForeArm: [0, 36, 0],
  LeftUpLeg: [14, -10, -6], LeftLeg: [-30, 0, 0],
  RightUpLeg: [-12, 8, 6], RightLeg: [-8, 0, 0],
  stick: [-80, 46, 0.5],           // waved about for balance. It does not help.
});
/**
 * Gravity wins. Feet leave the deck, hips drop, arms windmill — the last frame
 * where he is still a vertical object.
 *
 * Everything below is authored against the fact that pitching the PELVIS rotates
 * the frame every other key is measured in. At +86 on the hips the thighs no
 * longer hang down, they lie along the floor pointing away from the head, so a
 * leg key of -70 (which reads as "extended behind" on a standing character) puts
 * the whole leg 70 degrees *below the ground plane*. That is exactly what it did:
 * the measured toe height at the end of this clip was -0.73m — three quarters of
 * a metre of shin buried in the dirt for the last second of the animation, every
 * time the player died. Numbers here are checked against the joint-height probe
 * in dev/shoot.mjs, not eyeballed.
 */
const dthTip = merge(READY, {
  Hips: [30, -12, 9], off: [0.05, -0.105, -0.055],
  Spine: [2, 6, 9], Spine1: [3, 6, 11], Spine2: [4, 8, 13],
  Neck: [-6, -4, -10], Head: [-4, -6, -12],       // chin stays off the chest
  LeftShoulder: [0, 10, -30], LeftArm: [-52, 34, 4], LeftForeArm: [0, -34, 0],
  RightShoulder: [0, -10, -30], RightArm: [-50, -24, -6], RightForeArm: [0, 30, 0],
  LeftUpLeg: [26, -10, -6], LeftLeg: [-30, 0, 0], LeftFoot: [-20, 0, 0], LeftToeBase: [28, 0, 0],
  RightUpLeg: [34, 8, 6], RightLeg: [-22, 0, 0], RightFoot: [-18, 0, 0], RightToeBase: [26, 0, 0],
  stick: [-40, -18, 0.45],
});

/**
 * Halfway down, and the only frame where he is genuinely falling.
 *
 * Without this key the clip cut straight from "upright" to a pose that was
 * already flat — measured head height 0.693m against hips at 0.639m, i.e. dead
 * horizontal — and then LEVITATED there for 0.2s before the slam. A tip has to
 * be an arc: the pelvis drops and swings forward under the shoulders, the heels
 * come off the deck, the legs start to come up, and the arms windmill the wrong
 * way. That is the frame the audience laughs at.
 */
const dthFall = merge(READY, {
  Hips: [66, -13, 10], off: [0.055, -0.400, -0.020],
  Spine: [4, 7, 10], Spine1: [4, 7, 12], Spine2: [5, 9, 14],
  Neck: [-10, -5, -11], Head: [-8, -7, -13],
  LeftShoulder: [0, 12, -34], LeftArm: [-64, 40, 2], LeftForeArm: [0, -48, 0],
  RightShoulder: [0, -12, -34], RightArm: [-62, -30, -4], RightForeArm: [0, 44, 0],
  LeftUpLeg: [34, -12, -7], LeftLeg: [-38, 0, 0], LeftFoot: [-16, 0, 0], LeftToeBase: [26, 0, 0],
  RightUpLeg: [42, 10, 7], RightLeg: [-26, 0, 0], RightFoot: [-14, 0, 0], RightToeBase: [24, 0, 0],
  stick: [-24, -30, 0.42],
});
/**
 * Flat out. Pelvis on the deck, spine along the ground, both legs lying where
 * they fell, arms thrown wide — a starfish, which is the readable silhouette for
 * "dead" from any camera angle including straight down.
 */
const dthLand = merge(READY, {
  Hips: [88, -14, 12, 1.09, 0.92, 1.06], off: [0.06, -0.735, 0.04],
  // X on the spine chain is what decides whether the torso lies FLAT or drives
  // itself into the dirt: with the pelvis pitched 88 degrees onto its back, a
  // positive X here carries the chest and skull on PAST horizontal. At +4/+3/+2
  // the measured head height was 0.035m against hips at 0.195 — a 19-degree
  // downward tilt, i.e. the hard hat spent the entire death animation buried.
  Spine: [-3, 8, 12], Spine1: [-3, 8, 14], Spine2: [-3, 10, 16],
  Neck: [-6, -6, -14], Head: [-9, -8, -16],        // chin tucks, crown lifts clear
  // Y is what controls HEIGHT once the pelvis is on its back: character 'back'
  // has rotated onto world 'down', so a +44 here buried the hand 28cm in the
  // dirt. Near zero = arms lying flat on the deck, which is what a starfish is.
  LeftShoulder: [0, -4, -18], LeftArm: [-16, -17, 8], LeftForeArm: [0, -30, 0],
  RightShoulder: [0, 4, -18], RightArm: [-14, 15, -6], RightForeArm: [0, 26, 0],
  LeftUpLeg: [8, -14, -8], LeftLeg: [-14, 0, 0], LeftFoot: [-6, 0, 0], LeftToeBase: [14, 0, 0],
  RightUpLeg: [12, 10, 8], RightLeg: [-10, 0, 0], RightFoot: [-6, 0, 0], RightToeBase: [12, 0, 0],
  stick: [-20, -4, 0.4],           // flat on the deck beside him
});
/** the last twitch: one knee draws up, arms flop out. Comedy needs a button. */
const dthTwitch = merge(dthLand, {
  Hips: [90, -14, 11], off: [0.06, -0.745, 0.04],
  LeftUpLeg: [34, -16, -12], LeftLeg: [-70, 0, 0], LeftFoot: [2, 0, 0],
  RightUpLeg: [6, 12, 10], RightLeg: [-8, 0, 0],
  LeftArm: [-8, -12, 12], RightArm: [-6, 10, -10],
  Neck: [-8, -8, -16], Head: [-12, -10, -18],
});
const dthSettle = merge(dthTwitch, {
  LeftUpLeg: [18, -16, -12], LeftLeg: [-48, 0, 0],
  RightUpLeg: [10, 12, 10], RightLeg: [-12, 0, 0],
  LeftArm: [-10, -15, 10], RightArm: [-8, 13, -8],
});

// ---------------------------------------------------------------------------
// VICTORY — stick spin, plant, chest puff, chin up.
// ---------------------------------------------------------------------------

const vicWind = merge(READY, {
  Hips: [0, -18, -2], off: [0, -0.03, 0.02],
  Spine: [2, -6, -2], Spine1: [3, -7, -2], Spine2: [4, -8, -3],
  Neck: [-2, 10, 2], Head: [-4, 8, 2],
  LeftArm: [4, 34, 52], LeftForeArm: [0, -92, 0],
  RightShoulder: [0, -10, -6], RightArm: [-18, -30, -34], RightForeArm: [0, 92, 0], RightHand: [-40, 0, -20],
  stick: [-150, 16, 0.9],
});
const vicSpin = merge(READY, {
  Hips: [0, 6, 2], off: [0, -0.01, -0.01],
  Spine: [0, 4, 2], Spine1: [0, 4, 2], Spine2: [0, 6, 3],
  Neck: [0, -4, -2], Head: [-2, -4, -2],
  LeftArm: [4, 10, 58], LeftForeArm: [0, -74, 0],
  RightShoulder: [0, 4, -14], RightArm: [-34, 34, -46], RightForeArm: [0, 46, 0], RightHand: [140, 0, 0],
  stick: [40, 76, 0.95],           // whirled up overhead
});
/**
 * The catch. The club comes down off the overhead whirl and lands back on the
 * shoulder with a thump he takes in the knees; the free hand goes to the hip.
 *
 * This started life as a flag plant — butt driven into the dirt, both hands on
 * the grip. Two capture passes killed it. The first authored the shaft at
 * elevation -86, which is geometrically a walking cane hanging off a hand at
 * chest height: measured tip height 0.145m, and in a rear three-quarter frame
 * the weapon was simply not on screen. Swinging the plant out to his right so it
 * cut a diagonal against the ground fixed the geometry and *still* did not read,
 * because the game camera sits behind the player and his own legs occlude
 * everything below the hip on the far side.
 *
 * The lesson is a framing one, not an animation one: on a follow camera the only
 * reliably legible volume is ABOVE THE SHOULDER LINE, against the sky. So the
 * taunt ends where the character began — club shouldered, the pose the player
 * has been looking at all game — but with the chest thrown out and the chin up.
 */
const vicShoulder = merge(READY, {
  Hips: [5, -14, -3, 1.03, 0.97, 1.03], off: [0.014, -0.080, 0.006],
  Spine: [-8, 6, 1], Spine1: [-7, 7, 1], Spine2: [-6, 9, 2],
  Neck: [-6, -3, 0], Head: [-3, -2, 0],
  LeftShoulder: [0, 11, 2], LeftArm: [8, 30, 58], LeftForeArm: [0, -102, 0], LeftHand: [0, -26, 10],
  RightShoulder: [0, -6, 20], RightArm: [6, -20, -60], RightForeArm: [0, 110, 0], RightHand: [-14, 0, -12],
  stick: [-150, 44, 1],            // back on the trapezius, tip high in the sky
  LeftUpLeg: [17, -10, -5], LeftLeg: [-32, 0, 0], LeftFoot: [16, 0, 0],
  RightUpLeg: [-14, 9, 6], RightLeg: [-36, 0, 0], RightFoot: [18, 0, 0],
});
/** Chest out, chin up, knees straighten, and the club rides up with the ribcage. */
const vicPuff = merge(vicShoulder, {
  Hips: [-4, -14, -3], off: [0.012, -0.004, 0],
  Spine: [9, 5, 1], Spine1: [10, 6, 1, 1.05, 1.03, 1.05], Spine2: [11, 8, 2, 1.05, 1.03, 1.05],
  Neck: [10, -3, 0], Head: [15, -2, 0],
  LeftShoulder: [0, 13, -6], RightShoulder: [0, -8, 28],
  LeftArm: [8, 32, 54], LeftForeArm: [0, -106, 0],
  RightArm: [2, -24, -66], RightForeArm: [0, 104, 0],
  stick: [-162, 58, 1],
  LeftUpLeg: [8, -10, -5], LeftLeg: [-14, 0, 0], LeftFoot: [7, 0, 0],
  RightUpLeg: [-8, 9, 6], RightLeg: [-12, 0, 0], RightFoot: [6, 0, 0],
});
/** The button: one slow, entirely unearned nod of self-approval. */
const vicNod = merge(vicPuff, {
  Neck: [-9, -3, 0], Head: [-14, -2, 0],
  Spine1: [7, 6, 1], Spine2: [7, 8, 2],
  off: [0.012, -0.026, 0],
  stick: [-156, 50, 1],
});

// ---------------------------------------------------------------------------
// AIR
// ---------------------------------------------------------------------------

const airUp = merge(READY, {
  Hips: [-6, -12, 0], off: [0, -0.01, 0],
  Spine: [4, 6, 0], Spine1: [5, 6, 0], Spine2: [6, 7, 1, 0.99, 1.03, 0.99],
  Neck: [-6, 2, 0], Head: [-8, 2, 0],
  LeftShoulder: [0, 8, -18], LeftArm: [-20, 24, 30], LeftForeArm: [0, -70, 0],
  RightShoulder: [0, -8, 16], RightArm: [-14, -4, -40], RightForeArm: [0, 74, 0],
  LeftUpLeg: [30, -10, -5], LeftLeg: [-56, 0, 0], LeftFoot: [-14, 0, 0],
  RightUpLeg: [-18, 8, 6], RightLeg: [-30, 0, 0], RightFoot: [-18, 0, 0],
  stick: [-128, 34, 0.75],
});
/**
 * Absorbing a landing: butt out behind, chest down over the knees, arms thrown
 * forward for balance.
 *
 * The previous key pitched the pelvis back 12 degrees, folded the spine forward
 * 16, and then cranked the neck and head +18/+14 — chin to the sky over a
 * near-vertical torso. Photographed in profile it read unmistakably as a man
 * sitting down on something. A landing is a fold, not a sit: the mass has to get
 * ahead of the feet or there is nothing for the knees to catch.
 */
const landSquash = merge(READY, {
  Hips: [18, -12, 0, 1.09, 0.89, 1.07], off: [0, -0.300, 0.055],
  Spine: [-15, 6, 0], Spine1: [-14, 6, 0, 1.04, 0.95, 1.04], Spine2: [-13, 7, 1],
  Neck: [7, 2, 0], Head: [3, 2, 0],
  LeftShoulder: [0, 12, -10], LeftArm: [-6, 34, 42], LeftForeArm: [0, -86, 0],
  RightShoulder: [0, -7, 12], RightArm: [-4, 16, -46], RightForeArm: [0, 84, 0],
  LeftUpLeg: [54, -11, -7], LeftLeg: [-94, 0, 0], LeftFoot: [34, 0, 0],
  RightUpLeg: [48, 10, 8], RightLeg: [-90, 0, 0], RightFoot: [32, 0, 0],
  stick: [-108, 4, 0.85],
});

// ---------------------------------------------------------------------------
// clip assembly
// ---------------------------------------------------------------------------

const K = (t, spec, ease = 'inOut') => ({ t, ease, pose: makePose(spec) });

/**
 * Normalised times of the two pieces of business in the idle loop. Exported so
 * AnimSystem can drop the playhead just short of one when the player stops,
 * instead of hard-coding a number that would silently rot the next time the
 * keys below are re-timed.
 */
export const IDLE_HOIST_AT = 0.455;
export const IDLE_GLANCE_AT = 0.730;

/**
 * @param {object} def
 * @returns clip with compiled poses
 */
function clip(def) {
  const keys = def.keys;
  // A looping clip must land exactly on its first pose or the seam pops.
  if (def.loop && keys[keys.length - 1].t < 1) {
    keys.push({ t: 1, ease: keys[1]?.ease ?? 'inOut', pose: keys[0].pose });
  }
  return {
    name: def.name,
    duration: def.duration ?? 1,
    loop: !!def.loop,
    additive: !!def.additive,
    mask: def.mask ?? MASK.full,
    /** how strongly foot planting applies during this clip */
    plant: def.plant ?? 1,
    /** how strongly the left hand is IK'd onto the stick */
    twoHanded: def.twoHanded ?? 0,
    /**
     * Metres travelled per full cycle — the anti-foot-skate number.
     * MEASURED, not guessed: sample the planted toe's forward coordinate
     * across the stance window and take the slope. That slope IS the distance
     * the ground must move per cycle for the foot not to slide. (Measuring the
     * gap between the two feet at contact instead gives a number ~35% too
     * small, because it ignores the flight phase.)
     */
    cycle: def.cycle ?? 0,
    /** normalised time of the impact frame, for stick-trail timing */
    impact: def.impact ?? 0,
    keys,
  };
}

export const CLIPS = {
  /**
   * Six and a half seconds, deliberately not a multiple of the breath (4.05s) so
   * the eye never catches the repeat. Two weight shifts, a shoulder roll, and
   * two pieces of business — the club hoist and a look around — with the *holds*
   * doing the comic work: he settles, waits a beat too long, then does something.
   *
   * It used to run nine seconds with one piece of business in the middle, which
   * meant a player who stands still for two seconds between fights — i.e. every
   * player — never saw the best animation in the game. Two beats in a shorter
   * loop, and AnimSystem drops the playhead just before one of them whenever the
   * character comes to a stop, so it is the first thing you see, not the last.
   */
  idle: clip({
    name: 'idle', duration: 6.4, loop: true,
    keys: [
      K(0, idleA),
      K(0.050, idleBreatheIn, 'inOut'),
      K(0.110, idleBreatheOut, 'inOut'),
      K(0.170, idleShiftLeft, 'inOut'),          // weight goes across
      K(0.240, idleRoll, 'out'),                 // shoulder roll under the club
      K(0.290, idleRoll, 'linear'),              // hold it — the ache
      K(0.350, idleShiftRight, 'inOut'),
      K(0.410, idleBreatheOut, 'inOut'),
      K(IDLE_HOIST_AT, idleHoistUp, 'whip'),     // SNAP: the club comes up
      K(0.490, idleHoistUp, 'linear'),
      K(0.540, idleHoistSet, 'in'),              // and drops back onto him
      K(0.600, idleSettle, 'bounce'),            // knees absorb it
      K(0.660, idleBreatheIn, 'inOut'),
      K(IDLE_GLANCE_AT, idleGlance, 'out'),      // "...anything? no?"
      K(0.790, idleGlance, 'linear'),            // hold the look
      K(0.860, idleShiftLeft, 'inOut'),
      K(0.940, idleSettle, 'inOut'),
    ],
  }),

  walk: clip({
    name: 'walk', loop: true, cycle: 2.06,
    keys: [
      K(0, merge(walkContact, walkArmsA), 'inOut'),
      K(0.25, merge(walkPass, walkArmsPass), 'inOut'),
      K(0.5, merge(mirrorSpec(walkContact), walkArmsB), 'inOut'),
      K(0.75, merge(mirrorSpec(walkPass), walkArmsPassB), 'inOut'),
    ],
  }),

  run: clip({
    name: 'run', loop: true, cycle: 3.16,
    keys: [
      K(0, merge(runContact, runArmsA), 'out'),
      K(0.25, merge(runFlight, runArmsFlight), 'inOut'),
      K(0.5, merge(mirrorSpec(runContact), runArmsB), 'out'),
      K(0.75, merge(mirrorSpec(runFlight), runArmsFlightB), 'inOut'),
    ],
  }),

  sprint: clip({
    name: 'sprint', loop: true, cycle: 4.05,
    keys: [
      K(0, merge(sprintContact, sprintArmsA), 'out'),
      K(0.25, merge(sprintFlight, sprintArmsFlight), 'inOut'),
      K(0.5, merge(mirrorSpec(sprintContact), sprintArmsB), 'out'),
      K(0.75, merge(mirrorSpec(sprintFlight), sprintArmsFlightB), 'inOut'),
    ],
  }),

  /**
   * Pivot shuffle, sampled by angle turned rather than by time — see the pose
   * block above. `TURN_CYCLE` is how much yaw one full two-step cycle covers,
   * and AnimSystem divides by it, so the two numbers must move together.
   */
  turnLeft: clip({
    name: 'turnLeft', loop: true, mask: MASK.lower, cycle: 0,
    keys: [
      K(0, turnPlant, 'out'),
      K(0.30, turnSwing, 'inOut'),
      K(0.55, turnSet, 'in'),        // the foot arrives fast — it is falling
      K(0.80, turnCatch, 'inOut'),
    ],
  }),

  turnRight: clip({
    name: 'turnRight', loop: true, mask: MASK.lower, cycle: 0,
    keys: [
      K(0, mirrorSpec(turnPlant), 'out'),
      K(0.30, mirrorSpec(turnSwing), 'inOut'),
      K(0.55, mirrorSpec(turnSet), 'in'),
      K(0.80, mirrorSpec(turnCatch), 'inOut'),
    ],
  }),

  // --- combo. quick / quick / BIG -------------------------------------------
  //
  // Durations and strike frames are NOT free choices: they are locked to
  // src/combat/Attacks.js, whose windup/active/recovery windows decide when the
  // hitbox is live. Each clip lasts exactly windup+active+recovery, and the
  // whipped strike key sits in the MIDDLE of the active window, so the frame
  // where the club visibly arrives is the frame that can hit. Before this the
  // pose peaked ~10ms after the window had already closed, which is precisely
  // the "that should have connected" feeling.
  //
  //   light1  0.085 + 0.095 + 0.185 = 0.365s   active u 0.233..0.493
  //   light2  0.062 + 0.090 + 0.195 = 0.347s   active u 0.179..0.438
  //   light3  0.135 + 0.140 + 0.310 = 0.585s   active u 0.231..0.470
  //   heavy   0.235 + 0.120 + 0.380 = 0.735s   active u 0.320..0.483
  attack1: clip({
    name: 'attack1', duration: 0.365, mask: MASK.upper, plant: 0.62, impact: 0.37,
    keys: [
      K(0, READY, 'linear'),
      K(0.17, a1Wind, 'out'),        // 62ms of coil — reads, doesn't lag
      K(0.24, a1Wind, 'linear'),     // hang on the wind-up for two frames
      K(0.37, a1Strike, 'whip'),     // arrives dead centre of the active window
      K(0.44, a1Strike, 'linear'),   // HOLD the contact frame
      K(0.55, a1Follow, 'out'),      // then keep travelling past it
      K(1, READY, 'snap'),
    ],
  }),

  attack2: clip({
    name: 'attack2', duration: 0.347, mask: MASK.upper, plant: 0.62, impact: 0.31,
    keys: [
      K(0, READY, 'linear'),
      K(0.14, a2Wind, 'out'),        // shorter: the club is already out there
      K(0.19, a2Wind, 'linear'),
      K(0.31, a2Strike, 'whip'),
      K(0.38, a2Strike, 'linear'),
      K(0.49, a2Follow, 'out'),
      K(1, READY, 'snap'),
    ],
  }),

  attack3: clip({
    name: 'attack3', duration: 0.585, mask: MASK.full, plant: 0.35, twoHanded: 0.85, impact: 0.35,
    keys: [
      K(0, READY, 'linear'),
      K(0.19, a3Wind, 'out'),        // 110ms coil — you can see it coming
      K(0.24, a3Wind, 'linear'),
      K(0.35, a3Strike, 'whip'),
      K(0.42, a3Strike, 'linear'),   // hold the impact frame
      K(0.50, a3Follow, 'out'),
      K(0.72, a3Recover, 'out'),     // the stumble
      K(1, READY, 'snap'),
    ],
  }),

  heavy: clip({
    name: 'heavy', duration: 0.735, mask: MASK.full, plant: 0.45, twoHanded: 1, impact: 0.40,
    keys: [
      K(0, READY, 'linear'),
      K(0.13, hvCoil, 'out'),
      K(0.25, hvTop, 'out'),
      K(0.34, hvTop, 'linear'),      // hang at the top — the whole telegraph
      K(0.40, hvStrike, 'whip'),     // through the target, mid active window
      K(0.45, hvStrike, 'linear'),   // freeze on contact
      K(0.53, hvSlam, 'in'),         // and on into the dirt
      K(0.60, hvSlam, 'linear'),
      K(0.74, hvSettle, 'out'),
      K(1, READY, 'snap'),
    ],
  }),

  /**
   * Duration is LOCKED to `Config.player.dodgeDuration` (0.36s), the same way
   * the combo clips are locked to Attacks.js. It used to run 0.46s: 28% longer
   * than the state it belongs to, so the "land hard and hold the crouch" beat
   * played out over an idle the player could already move out of — you got your
   * controls back while the character was still finishing his dive.
   */
  dodge: clip({
    name: 'dodge', duration: 0.36, mask: MASK.full, plant: 0, impact: 0,
    keys: [
      K(0, READY, 'linear'),
      K(0.11, dgCrouch, 'in'),       // compress before you leave the ground
      K(0.28, dgLaunch, 'whip'),     // and GO — two frames of travel
      K(0.46, dgTuck, 'out'),
      K(0.60, dgReach, 'in'),        // legs stab for the floor
      K(0.72, dgRise, 'whip'),       // land hard
      K(0.80, dgRise, 'linear'),     // hold the landing crouch
      K(1, READY, 'bounce'),
    ],
  }),

  // --- reactions ------------------------------------------------------------
  flinch: clip({
    name: 'flinch', duration: 0.34, additive: true, mask: MASK.upper, plant: 1,
    keys: [
      K(0, {}, 'linear'),
      K(0.14, flinchHit, 'whip'),    // the hit itself is instant
      K(0.22, flinchHit, 'linear'),
      K(0.5, flinchBack, 'out'),     // overshoot the other way
      K(1, {}, 'snap'),
    ],
  }),

  connect: clip({
    name: 'connect', duration: 0.22, additive: true, mask: MASK.upper, plant: 1,
    keys: [
      K(0, {}, 'linear'),
      K(0.10, connectJolt, 'whip'),  // arrives on the contact frame, not after
      K(0.26, connectJolt, 'linear'),
      K(0.58, connectBack, 'out'),
      K(1, {}, 'snap'),
    ],
  }),

  stagger: clip({
    name: 'stagger', duration: 0.62, mask: MASK.full, plant: 0.7,
    keys: [
      K(0, READY, 'linear'),
      K(0.12, stgHit, 'whip'),
      K(0.2, stgHit, 'linear'),
      K(0.46, stgCatch, 'out'),
      K(1, READY, 'snap'),
    ],
  }),

  death: clip({
    name: 'death', duration: 1.65, mask: MASK.full, plant: 0,
    keys: [
      K(0, READY, 'linear'),
      K(0.06, dthFreeze, 'whip'),    // stops dead — the classic beat
      K(0.16, dthFreeze, 'linear'),
      K(0.28, dthWobble, 'inOut'),
      K(0.40, dthFreeze, 'inOut'),   // teeters back
      K(0.55, dthTip, 'in'),         // gravity wins, accelerating
      K(0.63, dthFall, 'in'),        // halfway down and picking up speed
      K(0.69, dthLand, 'whip'),      // SLAM — five frames from tip to flat
      K(0.75, dthLand, 'linear'),    // and nothing moves at all for a beat
      K(0.84, dthTwitch, 'out'),
      K(1, dthSettle, 'out'),
    ],
  }),

  victory: clip({
    name: 'victory', duration: 2.1, mask: MASK.full, plant: 0.9,
    keys: [
      K(0, READY, 'linear'),
      K(0.12, vicWind, 'out'),
      K(0.26, vicSpin, 'linear'),
      K(0.40, vicShoulder, 'whip'),  // the club thumps back onto the shoulder
      K(0.46, vicShoulder, 'linear'),
      K(0.62, vicPuff, 'back'),      // chest inflates past where it settles
      K(0.76, vicNod, 'out'),
      K(0.88, vicPuff, 'out'),
      K(1, vicShoulder, 'inOut'),
    ],
  }),

  airborne: clip({
    name: 'airborne', duration: 0.5, loop: true, mask: MASK.full, plant: 0,
    keys: [K(0, airUp, 'linear'), K(0.5, merge(airUp, {
      LeftUpLeg: [26, -10, -5], RightUpLeg: [-14, 8, 6],
      LeftArm: [-24, 22, 34], RightArm: [-18, -2, -38],
    }), 'inOut')],
  }),

  land: clip({
    name: 'land', duration: 0.42, mask: MASK.full, plant: 0.9,
    keys: [
      K(0, airUp, 'linear'),
      K(0.16, landSquash, 'whip'),
      K(0.24, landSquash, 'linear'),
      K(1, READY, 'bounce'),
    ],
  }),
};

/** The neutral pose, exported so other layers can fall back to something sane. */
export const READY_POSE = makePose(READY);

/**
 * Radians of yaw covered by one full cycle of `turnLeft`/`turnRight` — two
 * steps, so ~37 degrees a step. Exported because the clip is phase-driven by
 * angle and the divisor has to live next to the keys it describes.
 */
export const TURN_CYCLE = 1.30;

/**
 * Sample a clip at normalised time u (0..1) into `out`.
 * Non-looping clips clamp at both ends, which is what makes "hold the last
 * frame" work for death without extra bookkeeping.
 */
export function sampleClip(cl, u, out) {
  const keys = cl.keys;
  if (cl.loop) u = u - Math.floor(u);
  else u = u < 0 ? 0 : u > 1 ? 1 : u;

  let i = 0;
  while (i < keys.length - 1 && keys[i + 1].t <= u) i++;
  const k0 = keys[i];
  const k1 = keys[i + 1];
  if (!k1) { poseLerp(out, k0.pose, k0.pose, 0); return out; }
  const span = k1.t - k0.t;
  const raw = span > 1e-6 ? (u - k0.t) / span : 1;
  const e = EASE[k1.ease] ?? EASE.inOut;
  poseLerp(out, k0.pose, k1.pose, e(raw));
  return out;
}
