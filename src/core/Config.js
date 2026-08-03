/**
 * Single source of truth for every tunable number. Subsystems read from here
 * rather than hard-coding constants, so the whole game can be re-tuned (and
 * live-tweaked from the debug panel) without hunting through files.
 *
 * Add your subsystem's knobs under its own key. Don't reach into someone else's.
 */
export const Config = {
  debug: {
    enabled: new URLSearchParams(location.search).has('debug'),
    showColliders: false,
    showPerf: false,
    freeCamera: false,
  },

  player: {
    walkSpeed: 3.0,
    runSpeed: 6.4,
    sprintSpeed: 8.6,
    accel: 42,            // m/s^2 — high, so movement starts crisply
    decel: 30,
    turnRate: 14,         // rad/s toward desired facing
    maxHealth: 100,
    dodgeSpeed: 13.5,
    dodgeDuration: 0.36,
    dodgeIFrames: [0.05, 0.28],  // [start, end] within the dodge
    dodgeCooldown: 0.12,
    gravity: -26,         // exaggerated: snappier arcs than 9.8 real gravity
    radius: 0.36,
  },

  combat: {
    comboWindow: 0.42,    // seconds after a swing to chain the next
    hitstop: { light: 0.055, heavy: 0.11, kill: 0.16 },
    knockback: { light: 4.5, heavy: 11.0 },
    damage: { light: 12, heavy: 28 },
    stickReach: 2.05,
    stickArc: Math.PI * 0.85,
  },

  camera: {
    distance: 5.6,
    height: 2.05,
    shoulderOffset: 0.55,
    fov: 58,
    minPitch: -0.62,
    maxPitch: 0.78,
    followStiffness: 9.5,
    lookStiffness: 14,
    collisionRadius: 0.3,
  },

  arena: {
    radius: 21,
    wallHeight: 4.5,
  },

  render: {
    // Adaptive quality lowers this tier automatically when frametime slips.
    quality: 'auto',      // 'low' | 'medium' | 'high' | 'auto'
    shadowMapSize: 2048,
    exposure: 1.05,
    bloomStrength: 0.62,
    bloomThreshold: 0.72,
    bloomRadius: 0.55,
    maxPixelRatio: 2,
  },

  audio: {
    masterGain: 0.8,
    sfxGain: 0.9,
    musicGain: 0.42,
    // Recorded voice lines get their own bus rather than riding the sfx one:
    // they are the only pre-recorded audio in the game, so their level is a
    // taste decision independent of the synthesised hits and foley.
    voiceGain: 0.95,
  },
};
