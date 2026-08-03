/**
 * THE LOOK — one file, every art-direction number.
 *
 * Everything visual about this game is decided here: the time of day, the
 * palette, how hard the key light hits, how much ambient is allowed to fill,
 * and how the frame is graded on the way to the screen. Nothing else in
 * src/render/ hard-codes a colour.
 *
 * The brief is a **bright, high-chroma stylized afternoon** — the arena floor
 * should read as warm dirt you want to stand on, not blue-grey mud at dusk.
 * Three rules keep it there, and breaking any one of them takes the whole
 * scene back to murky night:
 *
 *   1. THE KEY WINS. Sun-lit surfaces get ~85% of their light from one warm
 *      directional. Ambient shapes the shadows; it does not light the scene.
 *      (An earlier pass had env at 0.8 and key at 3.9 — ambient dominated,
 *      every light albedo picked up the blue sky probe, and the world went
 *      teal. `AMBIENT.env` is the single most dangerous number in this file.)
 *
 *   2. TINTS NEVER MULTIPLY. A split-tone that multiplies by a saturated
 *      colour is a channel-killer: `#9fb4ff` is linear (0.36, 0.46, 1.0), so
 *      it deletes 64% of the red in the frame. Every tint here is normalised
 *      to unit luma and blended by strength, so it shifts hue without ever
 *      changing exposure.
 *
 *   3. RIM IS SEPARATION, NOT GLOW. The rim term only exists to lift a dark
 *      silhouette off a dark background. It is gated to fire on dark pixels
 *      and fade out on bright ones, so it can never halo a cream hard hat.
 */

/**
 * Where the sun is. The sky disc, the key light and the shadows all use this.
 *
 * STRONGLY OFF-AXIS, and that is the whole point. The default third-person
 * camera sits behind the player looking down -Z, and the previous sun at
 * (0.54, 0.60, 0.59) was almost directly over the camera's shoulder — a
 * head-on key. Head-on light is flash photography: every stone pillar, every
 * barrel and the player himself rendered with no lit side and no shadow side,
 * so the whole arena looked like flat cut-out shapes no matter how bright and
 * warm the palette was. Swinging the sun round to +X and dropping it to ~31°
 * elevation gives every object in the scene a light edge, a terminator and a
 * long cast shadow, which is where "shipped game" actually comes from.
 */
export const SUN_DIR = { x: 0.78, y: 0.52, z: 0.35 };

/**
 * Sky palette. This is also the environment map — `SkyDome.buildEnvironment`
 * bakes exactly these colours into the PMREM probe — so the horizon tone is
 * literally the bounce light on every up-facing surface. It is warm on
 * purpose: a cyan horizon is what made the grass read as blue-white spikes.
 */
export const SKY = {
  top: '#1d6ac6',        // rich afternoon zenith — saturated, but not navy
  mid: '#93c6e8',        // the stop that stops warm-to-blue turning into mud
  horizon: '#f0e0c4',    // warm sand haze; also roughly the fog colour
  ground: '#8a6440',     // below-horizon earth bounce
  sun: '#fff2d2',
  cloudLit: '#fffaf2',
  cloudShadow: '#a9c2e0',
  sunIntensity: 4.6,     // above 1.0 so the disc, and only the disc, blooms
  sunSize: 0.004,
  cloudAmount: 0.36,
};

/** Distance haze. Tinted to the sky horizon so depth dissolves into sky, not grey. */
export const FOG = {
  color: '#e6d9bf',
  density: 0.0072,       // was 0.0105 — the old value greyed out the whole arena
};

/**
 * The three-point rig. `key` is deliberately ~5x `fill + rim` combined: that
 * ratio is what makes a stylized frame look lit rather than ambient-washed.
 */
export const LIGHTS = {
  // Near-white with a whisper of warmth. A strongly tinted key ('#fff1cf')
  // multiplies into an already-warm ground albedo and the arena floods red;
  // the golden-hour feeling should come from the grade and the sky, not from
  // pouring orange out of the lamp.
  // Bumped from 5.8: a 31° sun puts less energy on the ground plane than a 40°
  // one, and the floor is the surface the whole look is judged on.
  key:  { color: '#fff6e2', intensity: 6.3 },
  // Opposite the key in X so it opens up the shadow side instead of doubling
  // the key up. Cool, and weak enough to shape rather than fill.
  fill: { color: '#8fb2e2', intensity: 0.34, position: [-10, 5.0, -4] },
  // Roughly opposite the sun, and low on purpose: a high back light spills onto
  // the ground plane and re-blues the floor, which is what we escaped from.
  rim:  { color: '#d9ecff', intensity: 1.15, dir: [-0.66, 0.28, -0.70] },
  // THIS IS WHAT COOLS THE SHADOWS, and it has to be done here rather than in
  // the grade: a split-tone can only amplify blue that is already in the pixel,
  // and a shadowed patch of warm dirt has essentially none, so no amount of
  // grading turns it from grey-brown into shade. Outdoors it is the sky that
  // lights a shadow, so putting the sky back into the hemisphere term is the
  // physically-shaped fix. Free on the lit side, where the 6.3 key drowns it
  // out at ~8%.
  //
  // The ground half stays warm but DESATURATED. At '#ab7f4e' it poured orange
  // into every underside, and stacked on a warm key and a warm horizon the
  // whole frame collapsed into a single sepia hue. A scene needs chroma
  // *contrast*, not just chroma — the shadows have to stay cool or the warmth
  // has nothing to be warm against.
  hemi: { sky: '#a9cdf0', ground: '#9a8064', intensity: 0.55 },
};

/** How much light the world is allowed to get for free. Keep these small. */
export const AMBIENT = {
  /** scene.environmentIntensity — the baked sky probe. See rule 1. */
  env: 0.38,
};

/** Shadow shaping. */
export const SHADOW = {
  /**
   * Near-full strength. This is the number that gives the arena floor its
   * tonal range: at 0.86, with a key this bright, the cast shadows washed out
   * into faint grey smudges and the ground read flat. The last 0.04 is a hair
   * of light left in the deepest shadow so a shadow reads as shade rather than
   * as a hole punched in the frame.
   */
  intensity: 0.96,
  // Wider penumbra. With the sun down at 31 degrees the cast shadows are long
  // and raking, and a tight penumbra on a 4m-long shadow reads as a hard
  // stencil. 2.9 is the widest the 5-tap Vogel disk holds without going grainy.
  radius: 2.9,
  bias: -0.00018,
  normalBias: 0.022,
  distance: 46,
  // 15m half-extent, not 18. Two wins at once: texel density goes from
  // 1.76cm to 1.46cm so contact shadows actually resolve, and the boundary
  // stones out at the 21m arena edge drop out of the shadow pass entirely,
  // which is worth a real slice of the draw-call budget.
  maxHalfExtent: 15,
};

/**
 * CONTACT DARKENING. See AOPass.js for how it is computed; these are the art
 * numbers.
 *
 * The gap this closes: a 2048 shadow map on a 15m box is ~1.5cm per texel and
 * only ever answers "is the sun blocked". Nothing in the rig could darken the
 * 3cm seam where a pebble meets dirt, the joint between two flagstones, the
 * base of a grass tuft or the gap under a monster's belly — so every small
 * object read as a sticker printed on the ground instead of an object resting
 * on it. That is the difference between a frame that looks composited and a
 * frame that looks photographed.
 */
export const AO = {
  /** Resolution scale for the occlusion buffer. 0.5 = quarter the pixels. */
  scale: 0.5,
  /**
   * THREE SAMPLING RADII, in metres: near / mid / wide. One radius cannot do
   * this job — see the arithmetic at the top of AOPass.js.
   *
   *   0.20  the seam itself: pebbles, planks, grass roots, the edge of a boot,
   *         the joint between two flagstones.
   *   0.62  prop bases: barrels, crates, the player's stance.
   *   1.55  the soft pool a whole monster body sits in.
   */
  radii: [0.20, 0.62, 1.55],
  /**
   * How much darkening each ring may contribute at full occlusion. They
   * multiply, so the floor of the product is (1-.9)(1-.62)(1-.4) = 0.023 — an
   * inside corner can go genuinely black, while a pixel occluded at only one
   * scale gets that scale's share and nothing more.
   *
   * The wide ring is held down on purpose: three taps is a coarse estimate and
   * at full weight its quantisation shows up as blotching on open ground.
   */
  weights: [1.00, 0.80, 0.55],
  /** Screen-space cap on the NEAR radius, in full-res pixels; the mid and wide
   *  rings get 2.4x and 5x this. Without it the taps land far apart when the
   *  camera is 1.5m from a monster and the term sparkles instead of occluding. */
  maxRadiusPx: 130,
  /** View-space depth a sample must exceed before it counts as an occluder, at
   *  the near radius; scaled up proportionally for the wider rings. Below ~0.008
   *  depth precision on a near-flat surface starts self-occluding and the ground
   *  plane picks up a grey wash. */
  bias: 0.012,
  /** Curve on the OCCLUDED fraction of each ring, before the rings combine.
   *  Kept at 1 (linear): the selectivity that keeps open ground clean comes from
   *  the range check and the small radii, and any extra gamma here only costs
   *  the contact line its bite. */
  power: 1.0,
  /**
   * OPENNESS GAMMA, applied to the combined term — the number that decides
   * whether this pass is visible at all.
   *
   * Geometric occlusion from small objects is genuinely small: an 8cm pebble
   * subtends roughly 15% of the hemisphere at its own contact line, so the raw
   * estimate lands near 0.88 and a straight multiply is invisible on screen. The
   * first tuning pass of this file was mathematically honest and produced an
   * occlusion buffer that was 98% white. Every shipped AO exaggerates here. It
   * is safe precisely because the estimate is ~0 on open ground, where pow()
   * leaves 1.0 untouched, so the whole curve is spent on pixels that really do
   * have geometry hanging over them.
   */
  contrast: 3.0,
  /** Final multiply strength. */
  intensity: 0.88,
  /** Occlusion goes WARM, not neutral: what an occluded pixel loses is the sky,
   *  and the sky is the cool source here. Cast shadows stay cool, creases go
   *  warm, and the two kinds of dark stay legible as different things.
   *  Luma-normalised in the shader, so this is hue only. */
  tint: '#ffab6b',
  tintAmount: 0.42,
  /** Distance over which AO fades out. Past ~20m half-res sampling under-
   *  resolves and the term turns into crawling noise on the arena wall. */
  fadeStart: 13,
  fadeEnd: 22,
  /** Linear-HDR luma over which AO stops applying, so an additive impact flash
   *  or the sun disc can never be dimmed by a crease it happens to sit in. */
  hotLo: 1.1,
  hotHi: 2.4,
  /** Blur depth tolerance as a FRACTION of the pixel's own depth. Relative, not
   *  absolute — see the note in AOPass.js's blur; an absolute tolerance stripes
   *  the whole floor. 7% is wide enough to blur freely along a receding ground
   *  plane and still collapse on a real silhouette. */
  blurDepthSigma: 0.07,
};

/**
 * Post stack. Threshold is above 1.0 so ordinary sunlit surfaces — including
 * the cream hard hat, which peaks around 1.2 — do NOT bloom; only the sun
 * disc, the torches and additive VFX cross the line.
 */
export const BLOOM = {
  // 0.50, not 0.55: VFX authors impact flashes at intensity 9, and a 5-mip
  // spread at full strength turned a hit into a quarter-screen white wash.
  strength: 0.50,
  radius: 0.50,
  // A sunlit cream hard hat peaks around 1.6 in the HDR buffer. 1.30 lets its
  // very brightest cap breathe a little (a white helmet in the sun should) but
  // keeps the threshold above the whole rest of the surface, so it glows
  // instead of wearing the solid halo it had at 0.72.
  threshold: 1.30,
};

/** The final grade. All tints are luma-normalised in the shader (rule 2). */
export const GRADE = {
  // Down from 1.14. Once the blue multiply was gone the frame was genuinely
  // overexposed: the arena floor sat at ~215 sRGB across its whole area with
  // no black anywhere, which reads as a sepia filter rather than as sunlight.
  exposure: 1.02,
  saturation: 1.09,
  // Up from 1.05. Contrast is what puts sunlight *back* into a bright frame —
  // without a real black point the eye has no reference and everything looks
  // washed, however saturated it is.
  contrast: 1.14,
  /** Strength of the hue-only split tone. 0 = neutral, 1 = full tint swap. */
  // Up from 0.34. This is what makes the shadows read as cool sky-lit shade
  // against a warm sun rather than as brown holes — the chroma contrast that
  // sells golden hour. Safe to push because the tint is luma-normalised.
  split: 0.40,
  shadowTint: '#7c9ada',    // cool shadows — the counterweight to the warm key
  highlightTint: '#fff6e6', // warm highlights
  /** Filmic toe: lifts only the deepest darks so a black jacket shows weave. */
  lift: 0.008,
  liftRange: 0.08,
  /** Highlight shoulder: compresses above the knee so bright domes keep shape. */
  knee: 1.00,
  shoulder: 2.40,
  vignette: 0.26,
  vignetteSoft: 0.92,
  aberration: 0.0038,
  grain: 0.016,
};

/** Shared surface-shading defaults for MaterialLibrary. */
export const SURFACE = {
  /** Global multiplier over every material's authored `rim` value (rule 3). */
  rimGain: 0.62,
  rimColor: '#d3e4f6',
  rimPower: 4.0,
  /** Rim fades out between these outgoing-luma values, killing bright halos. */
  rimFadeLo: 0.22,
  rimFadeHi: 0.95,
  /** Colour the toon shadow band drifts towards. Cool, but light enough not to
   *  darken — a saturated indigo here reads as a lighting bug. */
  bandShadowTint: '#b3bade',
};

/** Player-specific grading of the photoscan so it sits in the stylized world. */
export const CHARACTER = {
  // Strong. This is the ONLY thing separating a brown-jacketed figure from
  // brown dirt, and separation is a hard gate in the review rubric. It is only
  // safe to run this hot because RIM_INJECT gates on outgoing brightness — the
  // dark jacket takes the full edge, the cream hat takes almost none.
  rim: 1.5,
  rimPower: 3.2,
  rimWrap: 0.9,
  rimColor: '#dcecff',
  band: 0.14,
  bandSteps: 4.0,
  bandSoft: 0.24,
  saturation: 1.12,
  contrast: 1.0,
  tint: '#fff4e6',
  /** Albedo toe lift. The work jacket is near-black in the scan; without this
   *  it renders as a hole in the frame instead of dark navy cloth. */
  lift: 0.012,
  liftRange: 0.10,
  /** The scan's baked AO is heavy; at 0.85 it closed the jacket to solid black. */
  aoIntensity: 0.55,
  normalScale: 1.1,
};
