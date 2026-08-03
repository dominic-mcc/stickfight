/**
 * VFX tuning. Config.js is core-owned, so the vfx knobs live here; anything the
 * debug panel wants to override can be dropped on `ctx.config.vfx` and it is
 * merged over these at init.
 *
 * Colours are authored in sRGB hex. Three's colour management linearizes them,
 * so never pre-linearize by hand (ARCHITECTURE §2).
 *
 * ## Authoring for HDR
 *
 * The composer bloom thresholds at 0.72 **in linear HDR**, before the grade pass
 * tone maps the frame. `toneMapped = false` keeps these materials out of the
 * renderer's tonemapper, but it does not exempt them from the final grade — so
 * an effect authored at 1.0 lands mid-grey after ACES and never blooms. Every
 * additive field below therefore carries an `intensity` well above 1: that
 * multiplier is what puts the core of a spark or a flash into the bloom's
 * pass band and out the other side as a hot white highlight.
 */
export const VFX = {
  // Pool capacities. Sized for the worst honest case: ~6 monsters, a 4-hit combo
  // landing on three of them at once, plus ambient dust. Overflow recycles the
  // oldest particle (Pool's policy), which reads as a slightly thinner burst
  // rather than a mid-combat allocation hitch.
  capacity: {
    sparks: 1800,
    dust: 800,
    flash: 128,
    slash: 96,
    rings: 80,
    gibs: 260,
    words: 20,
    decals: 72,
    indicators: 8,
  },

  // Additive HDR multipliers, one per field. See the note above: these are the
  // numbers that decide whether an effect blooms or just sits there.
  intensity: {
    // Tuned against *stacked* effects, not single ones. Three monsters caught by
    // one combo sweep put six or more additive quads over the same pixels, so a
    // value that looks perfect in isolation blows the frame out in real combat.
    //
    // The flash number moved down hard after the arena lighting was rebuilt.
    // At 5.6 a single heavy hit filled a third of the frame with featureless
    // white and erased the thing it was celebrating: bloom takes an already
    // saturated 2m disc and smears it over everything. Brightness is not what
    // makes a hit read — *shape* is, so the budget moved from the halo into the
    // star spikes (see makeFlare) and the flash field got quieter.
    // 5.2 → 4.1. An individual spark is tiny and could take almost any value,
    // but they are never individual: a killing heavy blow puts the impact's
    // 64-particle shower, the kill's 26 confetti and 11 embers inside the same
    // one-metre ball on the same frame, and a hundred additive quads at 5.2 sum
    // to a solid white sphere however small each of them is. What decides this
    // number is the worst honest case, not the best-looking single spark.
    spark: 4.1,
    // 4.0 → 2.4. Measured, not felt: capturing a *real* staged kill at 45ms
    // intervals (harness `--script kill`) and measuring the frame, the killing
    // blow put 2.06% of the frame at full white, 16.7% above 0.85 luminance, and
    // lifted mean frame luminance 78% — the player rendered as a pair of shoes
    // at the bottom of a three-metre white column. A normal light connect was
    // milder but the same shape: 4.8% of the frame above 0.85 on the contact
    // frame, 0.9% on the next one. That ratio is the actual bug. One frame of
    // total white followed by nothing does not read as a heavy hit; it reads as
    // a dropped frame, and it destroys every layer underneath it — the ribbon,
    // the cut, the shrapnel and the monster all disappear inside it.
    //
    // The flash field is the only additive layer whose texture is *solid* in the
    // middle, so it is the one that saturates area rather than lines. 2.4 still
    // puts a 0.9-alpha core at 2.16 linear — comfortably through the composer's
    // 0.72 bloom threshold, so the contact still flares — but the region above
    // 1.0 is now a few centimetres instead of a metre and a half, which is the
    // difference between a flash and a lens cap.
    flash: 2.4,
    slash: 4.4,
    // 3.1 → 2.3. A ring is the largest-area thing this system draws: the kill's
    // pressure wave is a 3.4m disc, so even at alpha 0.42 it was contributing
    // 1.30 of additive light across a quarter of the lower frame, and bloom
    // bridges the inside of a bright annulus into a plate. Rings are the layer
    // where area, not brightness, is the budget.
    ring: 2.3,
    dust: 1.0,
    // The ribbon multiplier, and `trailHeavy` is a MULTIPLIER ON TOP of it. At
    // 2.5 x 1.5 = 3.75 a heavy swing's ribbon was a solid, structureless white
    // cone covering a third of the frame with the player invisible inside it —
    // verified by capturing the exact frame the tip crosses 20 m/s. Additive
    // material, every channel far past 1.0, then bloom: there is no gradient
    // left to see. Heavy already reads bigger through a wider arc, a longer
    // emit window and more wisps; making it half again as bright buys nothing
    // and costs the entire silhouette, so heavy is now a shade *under* light.
    trail: 1.8,
    trailHeavy: 0.95,
  },

  trail: {
    samples: 52,        // ring-buffer slots; 2 captured per frame, so 52 covers
                        // `life` even at 30fps where each frame spans more arc
    life: 0.30,         // seconds a ribbon segment survives — short: a fast swing
                        // wants a whip, and a long ribbon reads as a scarf
    // How far back down the stick the ribbon reaches, as a fraction of its
    // length. The first tuning used 0.38, and measuring the strip's projected
    // screen area showed it covering 0.3% of the frame at peak — a hairline
    // nobody could see against a lit arena. The taper plus the shader's
    // `gripFade` (which mutes the inner 30%) are what keep a full-length band
    // from becoming a solid fan.
    // Narrowed from 0.74. Measured tip speed keeps the width gate pinned open
    // through the whole sweep, so 0.74 meant a band reaching three-quarters of
    // the way back to the hand for the entire swing — a fan, not a whip, and
    // the thing that turned a heavy into a wall of white.
    innerFrac: 0.60,
    minWidth: 0.46,     // how far the tail narrows relative to that band
    // Tip speed, m/s, at which the ribbon is at full width. Below `speedMin` it
    // collapses to a thread, so wind-up and recovery stay quiet.
    //
    // These were guessed, and the guess was wrong by a large factor. Sampling
    // `SwingTrail.tipSpeed` every frame through real driven swings (the mouse
    // path cannot be used — see the Input pointer-lock note in the pass report)
    // gives peaks of **20 to 90 m/s** across four swings, not the ~11 the
    // previous tuning assumed. The spread is wide because tipSpeed is
    // step/dt and a short frame inflates it, so treat the low end as the honest
    // floor; either way the real range sits far above 9. With speedFull at 9
    // the width gate pinned to 1.0 the instant the stick moved and stayed
    // there, so the ribbon was a constant-width band for the whole action —
    // exactly the "decal stuck to a bone" read the gate exists to prevent.
    // 18 at least puts the knee inside the slow ends of the sweep.
    //
    // The width fix that actually mattered was `innerFrac` and the shader's
    // alpha coefficients, not this gate; do not expect much from raising it
    // further while frame-to-frame speed is this noisy.
    speedMin: 3.0,
    speedFull: 18.0,
  },

  palette: {
    // Sparks run white-hot at birth and cool to ember over their life (the
    // `tail` tint below is a multiplier applied at t=1).
    sparkHot: '#fffdf2',
    sparkWarm: '#ffb347',
    sparkCool: '#7fe4ff',      // deflects and kill confetti; see sparkIce below
    // The arena is warm amber dirt under warm key light and warm torches. An
    // all-amber impact is therefore a *brightness* change, not an event: it has
    // no hue nobody else in the frame owns. So roughly a quarter of every spark
    // shower is struck ice-blue. They are the same particles on the same draw
    // call — only the birth colour differs — and because the field's `tail`
    // ramp pulls everything towards ember, the cool ones read as the leading,
    // hottest edge of the shower and warm as they die. Two temperatures in one
    // burst is the single cheapest thing that separates an impact from its
    // background.
    //
    // Authored FAR more saturated than it looks like it should be, and that is
    // the whole trick. These are additive at intensity 5.2: a pale cyan like
    // #c4f2ff linearizes to roughly (0.56, 0.90, 1.0), which multiplied up puts
    // every channel past 1.0, and after the grade's tone map every channel past
    // 1.0 is white. A pale accent on an additive material is not a soft accent,
    // it is no accent at all. Pushing the red channel down to ~0.05 linear is
    // what leaves the burst somewhere to *be blue* after the tonemapper.
    sparkIce: '#4cd4ff',
    sparkTail: '#ff4a08',      // what a spark decays *towards*
    // The flash reads as *daylight-white* rather than amber on purpose. The
    // arena is now a warm sunlit dirt floor; an amber flash over amber ground
    // is a brightness change, not an event. The cool cast gives the contact
    // point a hue that exists nowhere else in the frame.
    flash: '#f2f8ff',
    flashHeavy: '#fff1d0',     // heavies stay hot: light vs heavy must read apart
    slash: '#ffffff',
    // Cool rim on the cross-cuts. Same reasoning as sparkIce: at intensity 4.4
    // the old #7fdcff resolved to plain white and the "one non-warm accent in
    // the frame" simply did not exist on screen.
    slashEdge: '#38c6ff',
    ringWarm: '#ffcf87',
    ringCool: '#5ccfff',
    // The aftershock that leaves the contact point a beat after the blow. Cool
    // and low-alpha on purpose: it has to be readable as a *second* event
    // against warm ground without competing with the crest that preceded it.
    ringIce: '#3fb8ff',
    // Dust must sit *brighter* than the ground it kicks up off, or it vanishes.
    // Against the old blue night these were fine; against sunlit tan they were
    // invisible, which is why impacts read as "sparks and nothing else".
    dust: '#f3e2c2',
    dustDark: '#a8875f',
    damage: '#ff3a4c',
    trailA: '#ff7a1e',         // trailing edge, saturated ember
    trailB: '#ffe9a8',         // leading edge, hot
    trailLead: '#fffdf5',      // the cut itself
    decal: '#33241b',
    speedWarm: '#ffc98a',
    speedCool: '#cfe9ff',
    gib: ['#ffd84d', '#ff789b', '#7be8a2', '#8ec9ff', '#ffffff', '#ffa24d'],
  },

  /**
   * How far a particle is allowed to get from the point it was born.
   *
   * ## Why this exists at all
   *
   * Drag used to be authored directly (a spark got `drag: 1.5`, shrapnel got
   * `1.1`) and the *range* was whatever fell out. It falls out badly. The
   * closed-form solver integrates `v' = -kv`, so the asymptotic displacement of
   * a particle is exactly `v0 / k` — and a 35 m/s hero spark at k = 1.5 has a
   * terminal displacement of **twenty-three metres**.
   *
   * That is not a theoretical concern. Captured against a real staged connect
   * (`--script impact`, hit-01), the impact threw half a dozen near-parallel
   * ember streaks nine to twelve metres downrange, where they arrived at ground
   * level around t = 0.3s and drew thin red lines across the dirt beside the
   * barrels and crates on the far side of the arena. They read as stray
   * geometry, because at that distance there is nothing to connect them to: an
   * effect twelve metres from its own impact is not part of the impact.
   *
   * So range is now the authored quantity and drag is derived from it —
   * `k = speed / reach` — which makes a burst's radius a number somebody chose
   * rather than an emergent property of two unrelated constants. Speeds are
   * untouched, because launch speed is what drives the velocity-stretch streak
   * length: these still *leave* at 30 m/s, they just stop belonging to the next
   * postcode.
   */
  reach: {
    spark: 1.05,      // the dense core of a shower: a tight cluster at the contact
    hero: 2.30,       // the few long streaks that escape it — still inside the blow
    shrapnel: 2.40,   // the directional fan; must read as "along the swing", not "away"
    ember: 1.60,      // slow cinders, already heavily dragged
  },

  /**
   * Screen-space keep-out for the floating impact words.
   *
   * Impact words are WebGL sprites in the world; the HUD is DOM on top of the
   * canvas. There is no z-order between the two — DOM always wins — so a word
   * that projects into the wave banner's band is not "behind" it, it is cut in
   * half by it, which is exactly what a real connect during a wave announcement
   * produced (shots/verify/hit-01.png: the POW! sliced by the WAVE 01 slab).
   *
   * Ordering cannot fix that, so the word yields in *screen space*: it is
   * projected each frame and slid down the world Y axis until its top edge
   * clears the reserved band. Numbers are NDC (+1 = top of frame, -1 = bottom).
   *
   * `top` applies always: a permanent reserve for the persistent wave/enemy
   * readout and, more mundanely, so a word can never sail off the top of the
   * frame. The *banner* limit is not a constant here — it is read from
   * `ctx.get('ui').announceBand`, the real measured rectangle ui publishes when
   * it claims the upper-centre band, so the reserve is exactly the slab and not
   * a guess. `bannerFallback` is only used if that contract is missing.
   *
   * ui also stands the banner down on first contact (WaveBanner.yieldNow), so
   * in practice both systems move. That redundancy is deliberate: the duck is a
   * 0.22s CSS transition and the announcement holds its entrance rather than
   * cutting mid-slam, so there are frames where the band is released but the
   * slab is still on screen. `releaseHold` covers exactly those frames.
   */
  wordSafe: {
    top: 0.60,             // ≈ 20vh of headroom reserved at all times
    bannerFallback: 0.46,  // ≈ 27vh, used only if ui publishes no band
    bannerHalfWidth: 0.72, // how far out from centre the band reserve reaches
    bannerHold: 2.7,       // fallback-only: seconds a band is assumed held
    releaseHold: 0.30,     // keep yielding this long after ui releases the band
    margin: 0.03,          // NDC padding above the word's own top edge
  },

  // Share of the effect budget per quality tier. Read from Config.render.quality,
  // so adaptive quality thins particle counts for free.
  qualityScale: { low: 0.42, medium: 0.7, high: 1, auto: 1 },

  wordCooldown: 0.13,   // seconds between floating words, so a combo doesn't spam them
  decalFade: 8.0,       // seconds a scuff mark lives
};
