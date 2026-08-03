/**
 * Monster stat table. One entry per kind — silhouette, tempo and tuning live
 * here so the brains stay generic and a designer can re-balance in one file.
 *
 * The numbers that matter most for feel:
 *  - `telegraph` is deliberately long everywhere. A player must be able to see
 *    the windup, decide, and dodge, all inside it. Nothing here is below 0.55s.
 *  - `cooldown` staggers repeat attacks so a monster that whiffs gives you a
 *    real punish window rather than instantly re-swinging.
 *
 * ## `scale` and `radius`, and why they were wrong
 *
 * `scale` is the kind's build-to-world size factor, and it exists because the
 * roster was authored without ever standing next to the 1.8m player: a Gloop was
 * 2.4m tall and 1.8m across, so two of them filled the lens and the fight
 * happened somewhere behind them. Everything is now sized against the player —
 * Gnash comes up to his knee, Gloop to his shoulder, Lankin and the Lads look
 * down on him, Sir Clangworth is a head taller and twice as wide.
 *
 * `radius` is authored in BUILD units (world radius is `radius * scale * jitter`)
 * and is set to the kind's widest visible half-width, not to a guess. That is
 * the fix for the player standing *inside* monsters: separation pushes on
 * `radius`, so a radius smaller than the body is an instruction to interpenetrate.
 */

export const KIND = {
  BLOB: 'blob',
  STILT: 'stilt',
  RUNT: 'runt',
  BARON: 'baron',
  TOTEM: 'totem',
};

export const KINDS = {
  [KIND.BLOB]: {
    id: KIND.BLOB,
    label: 'Gloop',
    maxHealth: 55,
    // Authored to the pear's ACTUAL widest half-width (0.82 at the belly plus the
    // 0.11 drip hanging off the flank), not to the sphere it started as. A radius
    // narrower than the body is a standing instruction to let the player walk
    // into the creature, which is exactly what capture showed.
    radius: 0.88,
    scale: 0.74,          // a shoulder-high bag of jelly; the stalks take it just over the player
    mass: 1.4,
    eyeHeight: 1.42,
    speed: 2.5,
    wanderSpeed: 1.1,
    orbitSpeed: 2.0,
    accel: 11,
    turnRate: 5.0,
    noticeRadius: 12,
    noticeTime: 0.62,
    attackRange: 2.5,
    ring: 3.4,
    telegraphTime: 0.95,     // inflating takes a while, and that's the joke
    attackTime: 0.62,
    recoverTime: 0.85,
    cooldown: 1.5,
    damage: 11,
    knockback: 6.5,
    staggerTime: 0.5,
    aggression: 0.7,
    fleeBelow: 0.22,
    cost: 1.0,
    minWave: 1,
    // `dorsal` is a fourth, much darker value used only on the back. Gloop used
    // to shade its dorsal toward `accent`, and on every one of these palettes
    // accent is a near-neighbour of body — so from behind the creature was a
    // single flat value: a smooth balloon. The dorsal colour is deliberately two
    // stops down in value and shifted in hue, so the rear read has contrast to
    // live on before a single vertex moves.
    palettes: [
      { body: '#79d155', belly: '#e6f7ac', accent: '#3fa06a', dorsal: '#17512e' },
      { body: '#54c7b0', belly: '#d6f6ee', accent: '#2e8f8a', dorsal: '#123f45' },
      { body: '#c8d84a', belly: '#f3f7bc', accent: '#8fa62e', dorsal: '#414f14' },
    ],
  },

  [KIND.STILT]: {
    id: KIND.STILT,
    label: 'Lankin',
    maxHealth: 45,
    radius: 0.62,
    scale: 0.74,          // the tall one — 2.6m of leg, but no longer a lamp-post
    mass: 0.9,
    eyeHeight: 2.34,
    speed: 3.4,
    wanderSpeed: 1.6,
    orbitSpeed: 2.9,
    accel: 8,               // low: long legs take a beat to get going
    turnRate: 3.2,
    noticeRadius: 15,
    noticeTime: 0.75,
    attackRange: 2.8,
    ring: 4.2,
    telegraphTime: 0.8,
    attackTime: 0.5,
    recoverTime: 0.7,
    cooldown: 1.7,
    damage: 9,
    knockback: 4.0,
    staggerTime: 0.45,
    aggression: 0.8,
    fleeBelow: 0,
    tripChance: 0.75,        // per second of fast movement, scaled by turn rate
    cost: 1.6,
    minWave: 2,
    palettes: [
      { body: '#7b5ad6', belly: '#efe4c4', accent: '#ffb43c' },
      { body: '#d0578f', belly: '#f6e2d0', accent: '#ffd166' },
      { body: '#4f7fd4', belly: '#e8eedc', accent: '#ff9052' },
    ],
  },

  [KIND.RUNT]: {
    id: KIND.RUNT,
    label: 'Gnash',
    maxHealth: 28,
    radius: 0.66,         // the wedge skull is 0.55 wide and the ears sit outside it
    scale: 0.86,          // knee-high. It is called the runt.
    mass: 0.6,
    eyeHeight: 0.66,
    speed: 4.6,
    wanderSpeed: 2.6,
    orbitSpeed: 4.4,
    accel: 24,
    turnRate: 9.0,
    noticeRadius: 16,
    noticeTime: 0.34,       // barely thinks about it
    attackRange: 5.0,       // starts its charge from way out
    ring: 3.0,
    telegraphTime: 0.58,
    attackTime: 0.55,
    recoverTime: 0.95,      // the skid + the shame
    cooldown: 1.15,
    damage: 8,
    knockback: 5.0,
    staggerTime: 0.4,
    aggression: 1.0,
    fleeBelow: 0.25,
    chargeSpeed: 12.5,
    cost: 1.0,
    minWave: 1,
    palettes: [
      { body: '#e14b38', belly: '#ffd9a8', accent: '#2b1a16' },
      { body: '#f07f22', belly: '#ffe8bd', accent: '#33211a' },
      { body: '#d13c6d', belly: '#ffd2dd', accent: '#2a1520' },
    ],
  },

  [KIND.BARON]: {
    id: KIND.BARON,
    label: 'Sir Clangworth',
    maxHealth: 130,
    radius: 1.14,         // pauldron centre 0.62 + a 0.55 dome: he is as wide as he looks
    scale: 0.84,          // a head taller than the player and twice as wide. He should feel big.
    mass: 3.2,
    eyeHeight: 1.50,
    speed: 2.2,
    wanderSpeed: 1.0,
    orbitSpeed: 1.7,
    accel: 7,
    turnRate: 2.4,          // turns like a wardrobe
    noticeRadius: 14,
    noticeTime: 1.0,        // dignity requires a slow double-take
    attackRange: 3.0,
    ring: 4.0,
    telegraphTime: 1.35,    // the biggest tell in the game
    attackTime: 0.42,
    recoverTime: 1.1,
    cooldown: 2.3,
    damage: 22,
    knockback: 12,
    staggerTime: 0.6,
    aggression: 0.85,
    fleeBelow: 0,
    slamRadius: 2.7,
    cost: 3.4,
    minWave: 3,
    palettes: [
      { body: '#9fabbd', belly: '#39435a', accent: '#f2c14e', plume: '#e0483c' },
      { body: '#b4a48f', belly: '#4a3f36', accent: '#ffd98a', plume: '#3f7fd4' },
      { body: '#8f9fb0', belly: '#2f3a4d', accent: '#e7e0c8', plume: '#4fc08a' },
    ],
  },

  [KIND.TOTEM]: {
    id: KIND.TOTEM,
    label: 'Three Lads In A Cloak',
    maxHealth: 75,
    radius: 0.86,
    scale: 0.80,          // three small monsters is still taller than one large player
    mass: 1.6,
    eyeHeight: 2.02,
    speed: 2.9,
    wanderSpeed: 1.3,
    orbitSpeed: 2.4,
    accel: 9,
    turnRate: 4.0,
    noticeRadius: 13,
    noticeTime: 0.85,       // three of them have to agree first
    attackRange: 2.9,
    ring: 3.8,
    telegraphTime: 1.0,
    attackTime: 0.55,
    recoverTime: 1.25,      // re-stacking takes a moment
    cooldown: 1.9,
    damage: 14,
    knockback: 8,
    staggerTime: 0.55,
    aggression: 0.75,
    fleeBelow: 0,
    cost: 2.2,
    minWave: 2,
    palettes: [
      { body: '#e0a557', belly: '#ffe3b0', accent: '#3f5fbf' },
      { body: '#c98f6a', belly: '#f5dcc0', accent: '#7a4fbf' },
      { body: '#d8b45c', belly: '#fff0c8', accent: '#2f8f7f' },
    ],
  },
};

/** Kinds in the order they unlock, for wave composition. */
export const KIND_LIST = [KIND.RUNT, KIND.BLOB, KIND.TOTEM, KIND.STILT, KIND.BARON];
