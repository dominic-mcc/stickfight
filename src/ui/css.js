import { PALETTE } from './theme.js';

/**
 * The whole HUD stylesheet, injected from JS (we don't own index.html).
 *
 * Notes that are load-bearing rather than cosmetic:
 *
 * - **Springs are real springs.** The `linear()` easings below are sampled from
 *   an actual damped harmonic oscillator (ζ ≈ 0.36–0.62), which is why things
 *   overshoot and ring down instead of doing the cubic-bezier "ease-out shrug".
 *   Browsers without `linear()` fall back to the declaration's `ease`, which is
 *   duller but never broken.
 * - **Everything animates transform / opacity / filter.** The two exceptions are
 *   `clip-path` on the health fills (paint-only, no layout, and it keeps the
 *   gradient from squashing as the bar drains) and `stroke-dashoffset` on the
 *   combo ring, which is the only honest way to draw an arc.
 * - **Outlines, not shadows alone.** Over a bloom-heavy bright arena a drop
 *   shadow disappears; every piece of type carries a fat ink stroke drawn by a
 *   `::before` clone so the stroke sits outside the glyph.
 */
export function CSS() {
  return `
#ui-root {
  --ink: ${PALETTE.ink};
  --ink2: ${PALETTE.ink2};
  --glass: ${PALETTE.inkGlass};
  --paper: ${PALETTE.paper};
  --paper-dim: ${PALETTE.paperDim};
  --amber: ${PALETTE.amber};
  --amber-hot: ${PALETTE.amberHot};
  --crimson: ${PALETTE.crimson};
  --blood: ${PALETTE.blood};
  --mint: ${PALETTE.mint};
  --sky: ${PALETTE.sky};
  --violet: ${PALETTE.violet};
  --gold: ${PALETTE.gold};

  --f-display: "Arial Black", "Archivo Black", "Helvetica Neue", Impact, system-ui, sans-serif;
  --f-ui: ui-sans-serif, system-ui, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;

  --skew: -10deg;
  --pad: clamp(18px, 3.4vmin, 42px);

  --e-soft: linear(0.000 0%, 0.158 5%, 0.474 10%, 0.779 15%, 0.992 20%, 1.100 25%, 1.125 30%, 1.102 35%, 1.061 40%, 1.024 45%, 0.998 50%, 0.986 55%, 0.983 60%, 0.987 65%, 0.992 70%, 0.996 75%, 0.999 80%, 1.001 85%, 1.001 90%, 1.001 95%, 1.000 100%);
  --e-punch: linear(0.000 0%, 0.217 5%, 0.657 9%, 1.052 14%, 1.264 18%, 1.283 23%, 1.181 27%, 1.048 32%, 0.949 36%, 0.911 41%, 0.923 45%, 0.960 50%, 0.997 55%, 1.020 59%, 1.024 64%, 1.017 68%, 1.005 73%, 0.995 77%, 0.991 82%, 0.991 86%, 0.994 91%, 0.998 95%, 1.000 100%);
  --e-slam: linear(0.000 0%, 0.202 6%, 0.561 11%, 0.856 17%, 1.022 22%, 1.080 28%, 1.075 33%, 1.047 39%, 1.019 44%, 1.001 50%, 0.994 56%, 0.993 61%, 0.995 67%, 0.997 72%, 0.999 78%, 1.000 83%, 1.000 89%, 1.000 94%, 1.000 100%);
  --e-out: cubic-bezier(0.16, 0.84, 0.24, 1);
  --e-in: cubic-bezier(0.62, 0.02, 0.86, 0.2);

  font-family: var(--f-ui);
  color: var(--paper);
  text-rendering: optimizeLegibility;
  -webkit-font-smoothing: antialiased;
  user-select: none;
  -webkit-user-select: none;
  contain: layout style;
}

#ui-root .lay { position: absolute; inset: 0; overflow: hidden; }

/* Stacking order, low to high. Overlays must always beat gameplay chrome. */
#ui-root .l-fx { z-index: 5; }
#ui-root .l-hud { z-index: 10; transition: opacity 0.45s var(--e-out), filter 0.45s var(--e-out); }
/* Dimmed, not hidden: during pause and death the fight stays readable behind
   the overlay, which is what makes the pause feel like a pause and not a cut. */
#ui-root .l-hud.dim { opacity: 0.12; filter: saturate(0.4); }
/* The only layer that does not clip. The banner slams in at 2.7× and the
   wave-clear ray burst is 120vmin across: both were being cut off by the
   layer's own box, which is why the celebration read as a slab with a glow
   instead of a burst. Safe because the document itself cannot scroll. */
#ui-root .l-banner { z-index: 40; overflow: visible; }
#ui-root .l-over { z-index: 70; }
#ui-root .l-pause { z-index: 80; }

/* Type that survives a bright, bloomy background: fat ink stroke drawn behind
   the glyph by a clone, plus a tight hard shadow for weight. */
#ui-root .stk {
  position: relative;
  isolation: isolate;
  text-shadow: 0 0.06em 0 rgba(10,7,18,0.55), 0 0.02em 0.5em rgba(10,7,18,0.45);
}
#ui-root .stk::before {
  content: attr(data-text);
  position: absolute;
  left: 0; top: 0;
  white-space: pre;
  color: transparent;
  -webkit-text-stroke: var(--sw, 0.16em) var(--sc, var(--ink));
  z-index: -1;
  pointer-events: none;
}

#ui-root .cap {
  font: 800 clamp(9px, 1.15vmin, 13px)/1 var(--f-ui);
  letter-spacing: 0.22em;
  text-transform: uppercase;
  color: var(--paper-dim);
  /* Micro-caps are the first thing to dissolve over sunlit dirt. A tight opaque
     halo plus a wider soft one holds them against anything. */
  text-shadow:
    0 0 2px rgba(10,7,18,0.98),
    0 1px 2px rgba(10,7,18,0.98),
    0 0 8px rgba(10,7,18,0.7);
}

/* Local darkness under a HUD cluster. Cheap, static, never repaints — the HUD
   sits on its own shadow instead of hoping the scene behind it stays dark. */
#ui-root .scrim::before {
  content: "";
  position: absolute;
  left: -6vmin; right: -8vmin; top: -5vmin; bottom: -5vmin;
  background: radial-gradient(ellipse 62% 58% at var(--sx, 50%) var(--sy, 50%),
    rgba(6,4,12, var(--sa, 0.58)) 0%,
    rgba(6,4,12, calc(var(--sa, 0.58) * 0.58)) 46%,
    rgba(6,4,12, 0) 76%);
  pointer-events: none;
  z-index: -1;
}

/* ============================================================ screen effects */
#ui-root .fx-vig {
  position: absolute; inset: -2%;
  background: radial-gradient(ellipse 74% 62% at 50% 52%,
    rgba(255,26,58,0) 42%, rgba(255,26,58,0.30) 78%, rgba(150,6,30,0.62) 100%);
  opacity: 0;
  will-change: opacity;
}
#ui-root .fx-flash {
  position: absolute; inset: 0;
  background: radial-gradient(ellipse 90% 80% at 50% 50%,
    rgba(255,80,90,0.0) 30%, rgba(255,60,80,0.55) 100%);
  opacity: 0;
  will-change: opacity;
}

/* ==================================================================== health */
#ui-root .hp {
  position: absolute;
  left: var(--pad); bottom: var(--pad);
  width: clamp(240px, 30vw, 460px);
  transform-origin: 0% 100%;
  will-change: transform;
}
#ui-root .hp-kick { position: relative; transform-origin: 0% 100%; will-change: transform; }
#ui-root .hp-head {
  display: flex; align-items: baseline; justify-content: space-between;
  margin: 0 0 0.5vmin 0.9vmin;
}
#ui-root .hp-name { letter-spacing: 0.3em; color: var(--amber-hot); opacity: 0.9; }
#ui-root .hp-num {
  font: 900 clamp(15px, 2.1vmin, 26px)/1 var(--f-display);
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.02em;
  transform: skewX(var(--skew));
  --sw: 0.12em;
}
#ui-root .hp-num-wrap { display: flex; align-items: baseline; gap: 0.15em; }
#ui-root .hp-max {
  font: 900 clamp(9px, 1.2vmin, 15px)/1 var(--f-display);
  font-variant-numeric: tabular-nums;
  opacity: 0.5;
  letter-spacing: 0.02em;
  transform: skewX(var(--skew));
  text-shadow: 0 1px 2px rgba(10,7,18,0.9);
}

#ui-root .hp-frame {
  position: relative;
  height: clamp(17px, 2.5vmin, 30px);
  transform: skewX(var(--skew));
  background: linear-gradient(180deg, #241a33, #0d0917);
  border: 2px solid rgba(10,7,18,0.95);
  border-radius: 3px;
  box-shadow:
    0 0 0 2px rgba(255,244,226,0.10),
    0 6px 18px rgba(0,0,0,0.55),
    inset 0 2px 5px rgba(0,0,0,0.75);
  overflow: hidden;
}
/* Chip bar: the delayed ghost. Sits under the real fill and drains a beat late,
   so a big hit reads as "that much was taken" instead of just "less bar". */
#ui-root .hp-chip {
  position: absolute; inset: 0;
  background: linear-gradient(180deg, #fff3d0, #ffb9a0 55%, #ff8f6a);
  clip-path: inset(0 calc((1 - var(--c, 1)) * 100%) 0 0);
  opacity: 0.92;
}
#ui-root .hp-fill {
  position: absolute; inset: 0;
  background:
    linear-gradient(180deg, rgba(255,255,255,0.35), rgba(255,255,255,0) 42%),
    linear-gradient(96deg, #ff2f4b 0%, #ff5a3c 46%, #ffab2e 100%);
  clip-path: inset(0 calc((1 - var(--v, 1)) * 100%) 0 0);
}
/* Segment ticks every 10% — a bar you can read at a glance mid-fight. */
#ui-root .hp-ticks {
  position: absolute; inset: 0;
  background: repeating-linear-gradient(90deg,
    rgba(10,7,18,0) 0 calc(10% - 2px), rgba(10,7,18,0.55) calc(10% - 2px) 10%);
  mix-blend-mode: multiply;
  opacity: 0.85;
}
#ui-root .hp-gloss {
  position: absolute; inset: 0;
  background: linear-gradient(180deg, rgba(255,255,255,0.18) 0 38%, rgba(0,0,0,0.18) 62% 100%);
  pointer-events: none;
}
/* Bright leading edge that rides the fill — sells motion at a glance. */
#ui-root .hp-edge {
  position: absolute; top: -10%; bottom: -10%; left: 0; width: 4px;
  margin-left: -2px;
  background: linear-gradient(180deg, #fff, #ffd7a0);
  box-shadow: 0 0 10px 2px rgba(255,190,120,0.9);
  /* --w is the frame's pixel width, re-measured on resize only: a percentage
     translate would resolve against the marker's own 4px box, not the bar. */
  transform: translateX(calc(var(--v, 1) * var(--w, 0px)));
  will-change: transform;
  opacity: var(--edge-a, 1);
}
#ui-root .hp-flash {
  position: absolute; inset: 0;
  background: #fff;
  opacity: 0;
  mix-blend-mode: screen;
  will-change: opacity;
}
#ui-root .hp-danger {
  position: absolute; inset: -6px;
  border-radius: 6px;
  box-shadow: 0 0 0 2px rgba(255,59,82,0.9), 0 0 26px 6px rgba(255,44,70,0.55);
  opacity: 0;
  pointer-events: none;
  transform: skewX(var(--skew));
}
#ui-root .hp.danger .hp-danger { animation: hp-alarm 0.86s var(--e-out) infinite; }
#ui-root .hp.danger { animation: hp-breathe 0.86s var(--e-out) infinite; }
#ui-root .hp.danger .hp-name { color: var(--crimson); }
@keyframes hp-alarm { 0%, 100% { opacity: 0.18; } 45% { opacity: 0.95; } }
@keyframes hp-breathe { 0%, 100% { transform: scale(1); } 45% { transform: scale(1.022); } }

/* ===================================================================== combo */
#ui-root .cmb {
  position: absolute;
  right: calc(var(--pad) + 0.5vmin);
  top: 19vh;
  display: flex; align-items: center; gap: 1.4vmin;
  transform-origin: 100% 50%;
  opacity: 0;
  will-change: transform, opacity;
}
#ui-root .cmb-txt { text-align: right; }
#ui-root .cmb-row { display: flex; align-items: baseline; justify-content: flex-end; gap: 0.5vmin; }
/* Rest scale lives on the wrapper so the per-hit punch (a script animation on
   .cmb-n) and the streak-driven growth never fight over one transform. */
#ui-root .cmb-n-wrap {
  display: inline-block;
  transform: scale(var(--s, 1));
  transform-origin: 100% 60%;
}
#ui-root .cmb-n {
  display: inline-block;
  font: 900 clamp(54px, 9.6vmin, 130px)/0.86 var(--f-display);
  letter-spacing: -0.05em;
  font-variant-numeric: tabular-nums;
  transform: skewX(var(--skew));
  color: var(--paper);
  --sw: 0.11em;
  filter: drop-shadow(0 0 1.2vmin var(--rank-glow, rgba(255,180,46,0.5)));
  will-change: transform;
}
#ui-root .cmb-x {
  display: inline-block;
  font: 900 clamp(18px, 3.1vmin, 40px)/1 var(--f-display);
  color: var(--rank-col, var(--amber));
  transform: skewX(var(--skew));
  --sw: 0.14em;
}
/* The rank adjective lives on its own ink chip. Gold-on-white is the one pair
   this HUD cannot win by text-shadow alone, and an S-rank moment is exactly
   when the screen is at its brightest. */
#ui-root .cmb-word {
  display: inline-block;
  margin-top: 1.1vmin;
  padding: 0.42em 0.75em 0.36em;
  font: 800 clamp(10px, 1.5vmin, 18px)/1 var(--f-ui);
  letter-spacing: 0.34em;
  text-indent: 0.34em;   /* balance the trailing letter-space inside the chip */
  text-transform: uppercase;
  color: var(--rank-col, var(--amber));
  transform: skewX(var(--skew));
  background: linear-gradient(180deg, rgba(22,16,42,0.94), rgba(9,6,16,0.96));
  box-shadow:
    inset 0 -2px 0 var(--rank-col, var(--amber)),
    inset 0 1px 0 rgba(255,244,226,0.10),
    0 0.4vmin 1.2vmin rgba(0,0,0,0.5);
  text-shadow: 0 1px 2px rgba(10,7,18,0.95);
}

#ui-root .cmb-badge {
  position: relative;
  width: clamp(62px, 9.8vmin, 124px);
  aspect-ratio: 1;
  display: grid; place-items: center;
  will-change: transform;
}
#ui-root .cmb-badge svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
#ui-root .cmb-track { fill: none; stroke: rgba(10,7,18,0.85); stroke-width: 8.5; }
#ui-root .cmb-arc {
  fill: none;
  stroke: var(--rank-col, var(--amber));
  stroke-width: 8.5;
  stroke-linecap: round;
  transform: rotate(-90deg);
  transform-origin: 50% 50%;
  filter: drop-shadow(0 0 4px var(--rank-glow, rgba(255,180,46,0.6)));
}
#ui-root .cmb-disc {
  position: absolute; inset: 9%;
  border-radius: 50%;
  background: radial-gradient(circle at 34% 28%, rgba(255,255,255,0.16), rgba(10,7,18,0.85) 70%);
  box-shadow: inset 0 0 0 2px rgba(10,7,18,0.9);
}
#ui-root .cmb-letter {
  position: relative;
  display: inline-block;
  font: 900 clamp(29px, 5vmin, 64px)/1 var(--f-display);
  color: var(--rank-col, var(--amber));
  transform: skewX(var(--skew));
  --sw: 0.13em;
  text-shadow: 0 0 1.4vmin var(--rank-glow, rgba(255,180,46,0.8));
}
/* S rank earns a moving sheen — the only element in the HUD that loops. */
#ui-root .cmb.s-rank .cmb-letter { animation: s-sheen 1.5s linear infinite; }
@keyframes s-sheen {
  0%, 100% { filter: brightness(1); }
  50% { filter: brightness(1.55) saturate(1.3); }
}
#ui-root .cmb.expiring .cmb-arc { animation: arc-blink 0.28s steps(2, jump-none) infinite; }
@keyframes arc-blink { 0% { opacity: 1; } 100% { opacity: 0.35; } }

/* ========================================================== damage numbers */
#ui-root .dmg-layer { position: absolute; inset: 0; contain: strict; }
#ui-root .dmg {
  position: absolute; left: 0; top: 0;
  /* Origin at the corner so the transform chain
     translate3d(pos) rotate scale translate(-50%,-50%) spins about the glyph
     centre without a percentage-origin fighting it. */
  transform-origin: 0 0;
  font: 900 clamp(19px, 2.9vmin, 40px)/1 var(--f-display);
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.03em;
  color: var(--paper);
  /* Fat keyline + a grounding shadow: numbers land on top of monsters that are
     themselves high-chroma and bright, so a thin stroke vanishes on contact. */
  --sw: 0.19em;
  filter: drop-shadow(0 0.06em 0.09em rgba(10,7,18,0.55));
  will-change: transform, opacity;
  opacity: 0;
  white-space: nowrap;
}
#ui-root .dmg.crit {
  color: var(--gold);
  font-size: clamp(28px, 4.4vmin, 62px);
  --sc: #350c00;
  --sw: 0.17em;
  text-shadow: 0 0 1.6vmin rgba(255,190,60,0.9);
  filter: drop-shadow(0 0.05em 0.08em rgba(10,7,18,0.6)) drop-shadow(0 0 0.5em rgba(255,150,30,0.5));
}
#ui-root .dmg.hurt { color: #ff7a8a; --sc: #2a0209; }
#ui-root .dmg.crit::after {
  content: "!";
  color: var(--amber-hot);
  margin-left: 0.06em;
}

/* ================================================================== reticle
   Every mark is stamped twice from the same path data: an ink pass at ~2.4× the
   stroke width, then the artwork on top. That is the only thing that survives a
   bloom-blown highlight directly under the crosshair — a drop shadow at that
   contrast just goes grey.

   Four independent reads: chevrons (commitment), shoulder arcs (lock), core
   diamond (orientation), spokes (hit confirm). */
#ui-root .ret {
  position: absolute; left: 50%; top: 50%;
  width: 11vmin; height: 11vmin; margin: -5.5vmin 0 0 -5.5vmin;
  will-change: transform, opacity;
  filter: drop-shadow(0 1px 2px rgba(10,7,18,0.95)) drop-shadow(0 0 6px rgba(10,7,18,0.55));
}
#ui-root .ret svg { width: 100%; height: 100%; overflow: visible; }
#ui-root .ret path { fill: none; stroke-linecap: round; stroke-linejoin: round; }

#ui-root .ret .r-ink path { stroke: rgba(10,7,18,0.94); }
#ui-root .ret .r-ink .r-chev { stroke-width: 7.6; }
#ui-root .ret .r-ink .r-sh { stroke-width: 6.4; }
#ui-root .ret .r-ink .r-core { stroke-width: 6.2; fill: rgba(10,7,18,0.94); }
#ui-root .ret .r-ink .r-spoke { stroke-width: 8.4; }

#ui-root .ret .r-art .r-chev { stroke: var(--paper); stroke-width: 3.4; }
#ui-root .ret .r-art .r-sh { stroke: var(--amber); stroke-width: 2.6; }
#ui-root .ret .r-art .r-core { fill: var(--paper); }
#ui-root .ret .r-art .r-spoke { stroke: var(--paper); stroke-width: 4.4; }

/* Both passes of the shoulders are gated by the same lock mix, so the ink never
   shows up as two floating dark arcs with nothing drawn on them. */
#ui-root .ret .r-sh { opacity: calc(var(--lock, 0) * 0.96); }
#ui-root .ret.lock .r-art .r-chev { stroke: var(--amber-hot); }
#ui-root .ret.lock .r-art .r-core { fill: var(--amber-hot); }

#ui-root .ret .r-ring { fill: none; stroke: var(--amber); stroke-width: 2; opacity: 0; }
/* At rest the confirm is not drawn at all; the one-shots own it while playing. */
#ui-root .ret .r-hit { opacity: 0; }
#ui-root .ret .r-hit.heavy .r-art .r-spoke { stroke: var(--gold); stroke-width: 5.2; }
#ui-root .ret .r-hit.kill .r-art .r-spoke { stroke: var(--crimson); stroke-width: 5.6; }
#ui-root .ret .r-hit.kill .r-ink .r-spoke { stroke-width: 9.6; }
/* Rang off armour: cold steel, thinner than a clean connect. The one confirm in
   the set that is not a reward, and it must not look like one. */
#ui-root .ret .r-hit.rang .r-art .r-spoke { stroke: #cfe4ff; stroke-width: 3.2; }
#ui-root .ret .r-hit.rang .r-ink .r-spoke { stroke-width: 7.2; }

/* Earned callout under the mark — perfect dodges only.
   On its own ink chip, like the combo rank word: mint type over sunlit dirt is
   the one pairing a text-shadow cannot save, and this fires in the middle of
   the screen at the brightest possible moment. */
#ui-root .ret-tag {
  position: absolute; left: 50%; top: calc(50% + 5.6vmin);
  transform: translate(-50%,0) skewX(var(--skew));
  padding: 0.4em 0.8em 0.34em;
  font: 900 clamp(12px, 1.85vmin, 23px)/1 var(--f-display);
  letter-spacing: 0.2em;
  text-indent: 0.2em;
  color: var(--mint);
  --sw: 0.1em;
  opacity: 0;
  white-space: nowrap;
  will-change: transform, opacity;
  background: linear-gradient(180deg, rgba(20,15,38,0.95), rgba(8,5,15,0.96));
  box-shadow:
    inset 0 -2px 0 var(--mint),
    inset 0 1px 0 rgba(255,244,226,0.12),
    0 0.4vmin 1.4vmin rgba(0,0,0,0.55),
    0 0 2vmin rgba(62,240,189,0.35);
}
#ui-root .ret g, #ui-root .tgt g { transform-box: fill-box; transform-origin: center; }

/* ======================================================= hurt direction blade
   Pinned to the attacker's world position and re-aimed every frame, so it keeps
   pointing at them while the camera swings to look. Two nested elements: the
   outer carries the bearing, the inner carries the punch-and-drift, because one
   element doing both means the tracking write stomps the animation write. */
#ui-root .hurtc-layer { position: absolute; inset: 0; contain: strict; }
#ui-root .hurtc {
  position: absolute; left: 50%; top: 50%;
  width: 0; height: 0;
  opacity: 0;
  will-change: transform, opacity;
  filter: drop-shadow(0 0 1.1vmin rgba(255,40,66,0.55));
}
#ui-root .hurtc-in { position: absolute; left: 0; top: 0; width: 0; height: 0; will-change: transform; }
/* 92vmin across puts the blade at ~40vmin from centre — out at the frame edge,
   where a compass belongs, and clear of the 50vmin half-frame even after the
   outward drift. Any closer and it lands on the player's own feet, competing
   with vfx's ground arc instead of covering the case that arc physically
   cannot: a threat behind the camera. */
#ui-root .hurtc svg {
  position: absolute; left: -46vmin; top: -46vmin; width: 92vmin; height: 92vmin;
  overflow: visible;
}
/* One solid tapered arc, not an arrow: at a fixed radius orbiting screen centre
   the arc *is* the bearing, and a separate arrowhead only reads as a play
   button. The cream hairline rides the outer edge — the leading edge of the
   blow — so the segment has a direction without needing a glyph. */
#ui-root .hc-ink {
  fill: rgba(10,7,18,0.92);
  stroke: rgba(10,7,18,0.92); stroke-width: 2; stroke-linejoin: round;
}
/* Not fully opaque: the blade lands over the fight, and a solid slab of red at
   the frame edge stops being a readout and starts being an obstruction. */
#ui-root .hc-blade { fill: var(--crimson); fill-opacity: 0.84; }
#ui-root .hc-hot {
  fill: none; stroke: var(--paper); stroke-width: 1.4;
  stroke-linecap: round; opacity: 0.85;
}

#ui-root .tgt {
  position: absolute; left: 0; top: 0;
  width: 0; height: 0;
  will-change: transform, opacity;
  opacity: 0;
}
#ui-root .tgt svg { position: absolute; left: -6vmin; top: -6vmin; width: 12vmin; height: 12vmin; overflow: visible; }
#ui-root .tgt .t-br {
  fill: none; stroke: var(--amber-hot); stroke-width: 3.4; stroke-linecap: square;
  filter: drop-shadow(0 0 3px rgba(10,7,18,0.9));
}
#ui-root .tgt .t-hp-bg { fill: rgba(10,7,18,0.8); }
#ui-root .tgt .t-hp {
  fill: var(--crimson);
  transform-box: fill-box;
  transform-origin: 0% 50%;
}

/* ============================================================== wave banner
   Sits high on purpose. vfx's impact words are anchored in the world at the
   monster's chest and drift upward, which puts them in the 14–26vh band on a
   normal engagement; the slab used to start at 20vh, i.e. exactly there. It is
   now above that band at rest, and gets out of it entirely the moment a blow
   lands (see the duck state below, and WaveBanner.yieldNow). */
#ui-root .wav {
  position: absolute; left: 50%; top: 11vh;
  transform: translateX(-50%);
  text-align: center;
  opacity: 0;
  will-change: transform, opacity;
}
/* The content wrapper exists so the yield has a transform of its own. The
   slam-in timeline is a script animation on the outer element and outranks any
   class-based transform on that same element — two things animating one
   element means the duck would simply never be visible. */
#ui-root .wav-duck {
  position: relative;
  transform-origin: 50% 0%;
  transition:
    transform 0.22s var(--e-in),
    opacity 0.22s var(--e-in),
    filter 0.22s var(--e-in);
}
/* Standing down for combat feedback: shrink up and out of the way, hold a
   whisper of the slab so the eye is not startled by something disappearing. */
#ui-root .wav.duck .wav-duck {
  opacity: 0.14;
  transform: translateY(-2.6vmin) scale(0.72);
  filter: blur(2px) saturate(0.6);
}
#ui-root .wav-slab {
  position: relative;
  padding: 0.5vmin 3.6vmin;
  transform: skewX(var(--skew));
  background: linear-gradient(180deg, rgba(21,16,41,0.92), rgba(10,7,18,0.92));
  border-top: 3px solid var(--amber);
  border-bottom: 3px solid var(--amber);
  box-shadow: 0 1.4vmin 4vmin rgba(0,0,0,0.6);
  overflow: hidden;
}
#ui-root .wav-slab::after {
  content: "";
  position: absolute; inset: 0;
  background: linear-gradient(100deg, transparent 30%, rgba(255,255,255,0.35) 50%, transparent 70%);
  transform: translateX(-120%);
}
#ui-root .wav.go .wav-slab::after { animation: slab-sheen 0.75s 0.12s var(--e-out) 1; }
@keyframes slab-sheen { to { transform: translateX(120%); } }
#ui-root .wav-t {
  font: 900 clamp(34px, 6.6vmin, 92px)/1.04 var(--f-display);
  letter-spacing: -0.03em;
  transform: skewX(calc(var(--skew) * -1));
  color: var(--paper);
  --sw: 0.09em;
  display: inline-block;
}
#ui-root .wav-sub {
  margin-top: 0.9vmin;
  font: 800 clamp(10px, 1.5vmin, 18px)/1 var(--f-ui);
  letter-spacing: 0.42em;
  text-indent: 0.42em;
  text-transform: uppercase;
  color: var(--amber-hot);
  /* The strapline lands below the slab, i.e. on bare scene. Same opaque halo
     the micro-caps use, or it dissolves into whatever is behind the banner. */
  text-shadow:
    0 0 3px rgba(10,7,18,1),
    0 1px 2px rgba(10,7,18,1),
    0 0 10px rgba(10,7,18,0.8);
}
#ui-root .wav.clear .wav-slab {
  border-color: var(--mint);
  box-shadow: 0 1.4vmin 4vmin rgba(0,0,0,0.6), 0 0 3.2vmin rgba(62,240,189,0.42);
}
#ui-root .wav.clear .wav-sub { color: #a3ffe4; }
#ui-root .wav.clear .wav-t { filter: drop-shadow(0 0 1.6vmin rgba(62,240,189,0.55)); }
#ui-root .wav-rays {
  position: absolute; left: 50%; top: 50%;
  width: 120vmin; height: 120vmin; margin: -60vmin 0 0 -60vmin;
  background: conic-gradient(from 0deg,
    rgba(255,255,255,0.12) 0 3deg, transparent 3deg 18deg);
  opacity: 0;
  pointer-events: none;
  z-index: -1;
}
#ui-root .wav.clear.go .wav-rays { animation: rays 1.5s var(--e-out) 1; }
@keyframes rays {
  0% { opacity: 0; transform: scale(0.4) rotate(0deg); }
  25% { opacity: 0.85; }
  100% { opacity: 0; transform: scale(1.15) rotate(26deg); }
}

/* ============================================================== wave status */
#ui-root .wst {
  position: absolute; right: calc(var(--pad) + 0.4vmin); top: calc(var(--pad) + 0.2vmin);
  text-align: right;
  opacity: 0;
  will-change: opacity, transform;
}
#ui-root .wst-n {
  font: 900 clamp(20px, 3.1vmin, 40px)/1 var(--f-display);
  letter-spacing: -0.02em;
  font-variant-numeric: tabular-nums;
  transform: skewX(var(--skew));
  --sw: 0.11em;
}
/* Amber rule over the wave number — the banner's own motif, shrunk to badge
   size, so the persistent readout is visibly the same object as the slam-in. */
#ui-root .wst-rule {
  height: 3px;
  margin: 0 0.2vmin 0.7vmin auto;
  width: clamp(30px, 5.2vmin, 62px);
  transform: skewX(var(--skew));
  background: linear-gradient(90deg, rgba(255,180,46,0), var(--amber));
  box-shadow: 0 1px 2px rgba(10,7,18,0.9);
}
#ui-root .wst-pips { display: flex; gap: 0.5vmin; justify-content: flex-end; margin-top: 0.7vmin; }
#ui-root .wst-pip {
  width: clamp(7px, 1.05vmin, 13px); height: clamp(7px, 1.05vmin, 13px);
  transform: skewX(var(--skew));
  background: var(--crimson);
  box-shadow: 0 0 0 2px rgba(10,7,18,0.95), 0 2px 3px rgba(10,7,18,0.8), 0 0 9px rgba(255,59,82,0.6);
  transition: transform 0.32s var(--e-punch), opacity 0.32s var(--e-out), background 0.2s;
}
/* Spent pips stay legible as empty slots — "two left of five" is the read, and
   a pip you can't see doesn't communicate the five. */
#ui-root .wst-pip.dead {
  background: #4c3a5e;
  opacity: 0.75;
  transform: skewX(var(--skew)) scale(0.6);
  box-shadow: 0 0 0 2px rgba(10,7,18,0.9);
}

/* ==================================================================== hints
   Same design system as the wave banner: skewed ink slab, amber leading rule,
   display-weight type. Each row carries its own slab, which is what makes the
   set legible over bright dirt without a full-width scrim eating the corner.

   Geometry: the block is bottom-anchored above the vitals bar and every row is
   absolutely positioned in a fixed-pitch slot. Clearing a row re-slots the
   survivors, so they *slide* on a spring instead of the column reflowing under
   them. Nothing here animates a layout property. */
#ui-root .hints {
  /* Slab height is the source of truth; pitch and block height are computed
     from it. They used to be three independent magic numbers, which meant any
     type-size change silently either overlapped the rows or left a gap. */
  --slab-h: clamp(24px, 3.1vmin, 37px);
  --slab-gap: clamp(6px, 0.8vmin, 9px);
  --pitch: calc(var(--slab-h) + var(--slab-gap));
  position: absolute;
  left: var(--pad);
  bottom: calc(var(--pad) + 8vmin);
  width: max-content;
  height: calc(var(--rows, 6) * var(--pitch));
  pointer-events: none;
}
#ui-root .hints-hd {
  position: absolute; left: 0.2vmin; bottom: 0;
  display: flex; align-items: center; gap: 0.9vmin;
  /* rides the top of the pile: one slot above the tallest surviving row */
  transform: translateY(calc(var(--n, 6) * var(--pitch) * -1 - 1.2vmin));
  transition: transform 0.62s var(--e-soft), opacity 0.34s var(--e-out);
  /* Fades in only — fill-mode backwards, not both, or the held keyframe would
     pin the transform and the header could never ride the stack. */
  animation: hd-in 0.55s 0.3s var(--e-out) backwards;
}
@keyframes hd-in { 0% { opacity: 0; } 100% { opacity: 1; } }
#ui-root .hints-hd .cap { color: var(--amber); opacity: 0.95; }
/* Hairline that runs off the end of the word — the banner's amber rule, small. */
#ui-root .hints-hd::after {
  content: "";
  width: clamp(26px, 4.4vmin, 54px); height: 2px;
  background: linear-gradient(90deg, var(--amber), rgba(255,180,46,0));
  box-shadow: 0 1px 2px rgba(10,7,18,0.9);
}
#ui-root .hints-hd.done { opacity: 0; transform: translateY(calc(var(--pitch) * -1)) scale(0.9); }

#ui-root .hint {
  position: absolute; left: 0; bottom: 0;
  width: max-content;
  transform: translateY(calc(var(--slot, 0) * var(--pitch) * -1));
  transition: transform 0.62s var(--e-soft);
  will-change: transform;
}
/* The slab owns entrance/exit; the row owns the slot. Two transforms that never
   fight over one element. */
#ui-root .hint-slab {
  display: flex; align-items: center; gap: 1vmin;
  height: var(--slab-h);
  padding: 0 1.5vmin 0 1vmin;
  transform: skewX(var(--skew));
  transform-origin: 0% 50%;
  background: linear-gradient(180deg, rgba(28,21,52,0.90), rgba(10,7,18,0.94));
  box-shadow:
    inset 3px 0 0 var(--amber),
    inset 0 1px 0 rgba(255,244,226,0.12),
    inset 0 -1px 0 rgba(0,0,0,0.6),
    0 0.5vmin 1.6vmin rgba(0,0,0,0.45);
  will-change: transform, opacity;
  /* staggered arrival — the panel assembles instead of appearing */
  animation: hint-in 0.62s var(--e-soft) both;
  animation-delay: calc(var(--i, 0) * 0.07s + 0.45s);
}
#ui-root .hint-slab > * { transform: skewX(calc(var(--skew) * -1)); }
@keyframes hint-in {
  0% { opacity: 0; transform: skewX(var(--skew)) translateX(-2.6vmin) scaleX(0.7); }
  100% { opacity: 1; transform: skewX(var(--skew)) translateX(0) scaleX(1); }
}
/* Exit doubles as the reward: the slab flashes like a pressed key, kicks right,
   then throws itself out to the left. */
#ui-root .hint.done .hint-slab { animation: hint-out 0.62s var(--e-in) forwards; }
@keyframes hint-out {
  0% { opacity: 1; transform: skewX(var(--skew)) translateX(0) scale(1); filter: brightness(1) blur(0); }
  14% { opacity: 1; transform: skewX(var(--skew)) translateX(0) scale(0.95); filter: brightness(2.6) blur(0); }
  36% { opacity: 1; transform: skewX(var(--skew)) translateX(1.2vmin) scale(1.06); filter: brightness(1.5) blur(0); }
  100% { opacity: 0; transform: skewX(var(--skew)) translateX(-3.4vmin) scale(0.88); filter: brightness(1) blur(4px); }
}
#ui-root .keys { display: flex; align-items: center; gap: 0.45vmin; }


/* =================================================================== main menu */
#ui-root .mm {
  position: absolute; inset: 0; display: none; place-items: center;
  pointer-events: none; z-index: 90;
}
#ui-root .mm.on { display: grid; pointer-events: auto; }
#ui-root .mm-scrim {
  position: absolute; inset: 0;
  background: radial-gradient(ellipse at 50% 42%, rgba(30,16,42,0.72), rgba(6,4,12,0.95) 76%);
  /* No backdrop-filter here. A blur(3px) on this scrim cost ~20fps for the whole
     session -- measured 39fps vs 60 -- because Chromium keeps the compositing
     layer alive even after the menu goes display:none. The gradient alone
     separates the panel from the arena perfectly well. */
}
#ui-root .mm-panel {
  position: relative; display: flex; flex-direction: column; align-items: center;
  gap: 1.1vmin; padding: 3vmin 4vmin 2.4vmin;
  width: min(96vmin, 94vw); max-height: 94vh;
}
#ui-root .mm-head { text-align: center; }
#ui-root .mm-t {
  font: 900 clamp(34px, 8.6vmin, 104px)/0.92 var(--f-display);
  letter-spacing: 0.01em; color: var(--paper);
  transform: skewX(var(--skew));
  animation: mmIn 760ms var(--e-slam, cubic-bezier(0.16,1.4,0.3,1)) both;
}
#ui-root .mm-t em { color: var(--amber); font-style: normal; }
@keyframes mmIn {
  0% { opacity: 0; transform: skewX(var(--skew)) translateY(2vmin) scale(0.84); }
  100% { opacity: 1; transform: skewX(var(--skew)) translateY(0) scale(1); }
}
#ui-root .mm-sub { margin-top: 0.6vmin; color: var(--amber-hot); letter-spacing: 0.26em; }

/* PLAY is the loudest element on the screen, by a wide margin. */
#ui-root .mm-play { margin: 0.8vmin 0 0.4vmin; transform: scale(1.18); }
#ui-root .mm-play span { letter-spacing: 0.16em; }

#ui-root .mm-tabs { display: flex; gap: 0.5vmin; flex-wrap: wrap; justify-content: center; margin-top: 1.2vmin; }
#ui-root .mm-tab {
  appearance: none; cursor: pointer;
  font: 800 clamp(9px, 1.15vmin, 13px)/1 var(--f-ui);
  letter-spacing: 0.18em; text-transform: uppercase;
  color: rgba(255,244,224,0.5);
  background: rgba(255,244,224,0.05);
  border: 0; border-bottom: 2px solid transparent;
  padding: 0.75vmin 1.5vmin; border-radius: 3px 3px 0 0;
  transition: color 0.16s var(--e-out), background 0.16s var(--e-out), border-color 0.16s var(--e-out);
}
#ui-root .mm-tab:hover { color: var(--paper); background: rgba(255,244,224,0.09); }
#ui-root .mm-tab.on { color: var(--paper); border-bottom-color: var(--gold); background: rgba(255,244,224,0.11); }
#ui-root .mm-tab:focus-visible { outline: 2px solid var(--gold); outline-offset: 2px; }

#ui-root .mm-body {
  width: 100%; margin-top: 0.4vmin; padding: 1.6vmin 2vmin;
  background: rgba(10,7,18,0.55);
  border: 1px solid rgba(255,244,224,0.10);
  border-radius: 4px;
  overflow-y: auto; max-height: 46vh;
}
#ui-root .mm-view { display: flex; flex-direction: column; gap: 1.1vmin; }
/* The hidden attribute sets display:none in the UA sheet, which an author
   display:flex silently beats -- so every panel rendered at once. Restore it.
   NOTE: no backticks in here; this stylesheet lives in a JS template literal. */
#ui-root .mm-view[hidden] { display: none; }

#ui-root .mm-brief { display: grid; grid-template-columns: minmax(13vmin, 15vmin) 1fr; gap: 1.4vmin; align-items: baseline; }
#ui-root .mm-brief-k { color: var(--gold); }
#ui-root .mm-brief-t {
  margin: 0; color: rgba(255,244,224,0.82);
  font: 500 clamp(11px, 1.45vmin, 17px)/1.5 var(--f-ui);
}

#ui-root .mm-ctrls { display: flex; flex-direction: column; gap: 0.5vmin; }
#ui-root .mm-ctrl {
  display: grid; grid-template-columns: minmax(16vmin, 24vmin) 1fr auto;
  gap: 1.2vmin; align-items: center;
  padding: 0.42vmin 0.6vmin; border-left: 2px solid var(--gold);
  background: rgba(255,244,224,0.04);
}
#ui-root .mm-keys, #ui-root .mm-pad { display: flex; align-items: center; gap: 0.35vmin; }
#ui-root .mm-ctrl-l { color: rgba(255,244,224,0.72); }
#ui-root .mm-pad { opacity: 0.62; }
#ui-root .mm-note { margin: 0.8vmin 0 0; color: rgba(255,244,224,0.36); line-height: 1.6; }

#ui-root .mm-sec { color: var(--gold); margin: 0.4vmin 0 0.2vmin; }
#ui-root .mm-quality { display: flex; gap: 0.5vmin; }
#ui-root .mm-q {
  appearance: none; cursor: pointer; flex: 1;
  font: 800 clamp(9px, 1.15vmin, 13px)/1 var(--f-ui);
  letter-spacing: 0.16em; text-transform: uppercase;
  color: rgba(255,244,224,0.55);
  background: rgba(255,244,224,0.06);
  border: 2px solid rgba(10,7,18,0.8); border-radius: 3px;
  padding: 0.8vmin 0;
  transition: color 0.16s var(--e-out), background 0.16s var(--e-out);
}
#ui-root .mm-q:hover { color: var(--paper); background: rgba(255,244,224,0.11); }
#ui-root .mm-q.on { color: var(--ink); background: linear-gradient(180deg, var(--amber), var(--amber-hot)); }
#ui-root .mm-q:focus-visible { outline: 2px solid var(--gold); outline-offset: 2px; }

#ui-root .mm-about { display: flex; flex-direction: column; gap: 1.6vmin; align-items: center; text-align: center; }
#ui-root .mm-credit { margin-top: 0.4vmin; }
#ui-root .mm-foot { margin-top: 0.6vmin; color: rgba(255,244,224,0.34); }
#ui-root .mm-foot b { color: var(--paper); }

/* ------------------------------------------------------------------ credits */
/* Quiet by default and warm on the accent word, so it reads as a signature
   rather than as UI competing with the game. */
#ui-root .credit {
  display: flex; flex-direction: column; align-items: center; gap: 0.35vmin;
  text-align: center;
}
#ui-root .credit .cap { color: rgba(255,244,224,0.42); letter-spacing: 0.2em; }
#ui-root .credit b { color: var(--paper); font-weight: 900; letter-spacing: 0.12em; }
#ui-root .credit-link { text-decoration: none; transition: color 0.18s var(--e-out); }
#ui-root .credit-link b { color: var(--gold); }
#ui-root a.credit-link { pointer-events: auto; cursor: pointer; }
#ui-root a.credit-link:hover b { color: var(--amber-hot); text-decoration: underline; }
#ui-root a.credit-link:focus-visible { outline: 2px solid var(--gold); outline-offset: 3px; border-radius: 2px; }

/* Loading screen: pinned to the bottom, clear of the progress block. */
#ui-root .load .credit {
  position: absolute; left: 50%; bottom: 3.2vmin; transform: translateX(-50%);
  width: max-content;
}
/* Pause menu: sits under the buttons as a footer. */
#ui-root .pz-credit { margin-top: 1.6vmin; }
#ui-root .vic-credit { margin-top: 2.2vmin; }


/* ---------------------------------------------------------------- boss bar */
/* Top-centre, because that is where the eye goes when something enormous
   arrives, and it must never collide with the wave slab below it. */
#ui-root .boss {
  position: absolute; top: 2.2vmin; left: 50%; transform: translate(-50%, 0);
  width: min(58vmin, 62vw); opacity: 0; display: none;
}
#ui-root .boss.on { display: block; }
/* The .stk stroke clone is absolutely positioned at left:0, which lines up only
   under left-aligned text — under a centred label it sits off to one side and
   the name reads doubled. Span the full width and centre the clone too. */
#ui-root .boss-name::before { left: 0; right: 0; text-align: center; }
#ui-root .boss-name {
  text-align: center; margin-bottom: 0.7vmin;
  font: 900 clamp(12px, 1.9vmin, 24px)/1 var(--f-display);
  letter-spacing: 0.14em; color: var(--paper);
}
#ui-root .boss-track {
  position: relative; height: clamp(10px, 1.5vmin, 18px);
  background: rgba(10,7,18,0.82);
  border: 2px solid rgba(10,7,18,0.95); border-radius: 3px;
  box-shadow: 0 2px 0 rgba(10,7,18,0.6), inset 0 2px 6px rgba(0,0,0,0.55);
  overflow: hidden;
}
#ui-root .boss-fill, #ui-root .boss-chip {
  position: absolute; inset: 0; transform-origin: left center;
  will-change: transform;
}
/* Chip sits UNDER the fill and lags it, so a big hit shows a bright wound. */
#ui-root .boss-chip { background: linear-gradient(180deg, #ffd9a2, #b8452c); opacity: 0.55; }
#ui-root .boss-fill { background: linear-gradient(180deg, #ff8d5a 0%, #e0392b 55%, #8e1f2a 100%); }
#ui-root .boss-gloss {
  position: absolute; inset: 0 0 55% 0;
  background: linear-gradient(180deg, rgba(255,255,255,0.30), rgba(255,255,255,0));
  pointer-events: none;
}
#ui-root .boss.low .boss-track { animation: bossPulse 0.62s ease-in-out infinite; }
@keyframes bossPulse {
  0%, 100% { box-shadow: 0 2px 0 rgba(10,7,18,0.6), inset 0 2px 6px rgba(0,0,0,0.55); }
  50% { box-shadow: 0 0 2.4vmin rgba(255,90,70,0.75), inset 0 2px 6px rgba(0,0,0,0.55); }
}

/* The finale's announcement runs hotter than an ordinary wave slab. */
#ui-root .wav.boss .wav-slab {
  background: linear-gradient(180deg, #3a1220 0%, #200a16 100%);
  border-color: var(--gold);
}

/* ----------------------------------------------------------- victory screen */
#ui-root .vic {
  position: absolute; inset: 0; display: none; place-items: center;
  pointer-events: none; z-index: 40;
}
#ui-root .vic.on { display: grid; }
#ui-root .vic-scrim {
  position: absolute; inset: 0;
  background: radial-gradient(ellipse at 50% 45%, rgba(60,26,10,0.62), rgba(8,6,14,0.93) 72%);
}
#ui-root .vic-panel {
  position: relative; text-align: center; padding: 4vmin 6vmin;
  display: flex; flex-direction: column; align-items: center; gap: 1.1vmin;
}
#ui-root .vic-kicker { color: var(--gold); letter-spacing: 0.34em; }
#ui-root .vic-t {
  font: 900 clamp(38px, 11vmin, 132px)/0.92 var(--f-display);
  letter-spacing: 0.02em; color: var(--paper);
  transform: skewX(-6deg);
  animation: vicIn 780ms cubic-bezier(0.16,1.5,0.3,1) both;
}
@keyframes vicIn {
  0% { opacity: 0; transform: skewX(-6deg) scale(0.7) translateY(2vmin); }
  100% { opacity: 1; transform: skewX(-6deg) scale(1) translateY(0); }
}
#ui-root .vic-sub { color: rgba(255,244,224,0.66); letter-spacing: 0.16em; }
#ui-root .vic-stats { margin: 1.6vmin 0 0.6vmin; display: flex; flex-direction: column; gap: 0.5vmin; min-width: min(46vmin, 76vw); }
#ui-root .vic-row {
  display: flex; justify-content: space-between; align-items: baseline; gap: 3vmin;
  padding: 0.55vmin 1.2vmin;
  background: rgba(255,244,224,0.045);
  border-left: 3px solid var(--gold);
  animation: vicRow 520ms cubic-bezier(0.16,1,0.3,1) both;
  animation-delay: calc(260ms + var(--i) * 110ms);
}
@keyframes vicRow {
  0% { opacity: 0; transform: translateX(-1.4vmin); }
  100% { opacity: 1; transform: translateX(0); }
}
#ui-root .vic-v { font: 900 clamp(15px, 2.3vmin, 30px)/1 var(--f-display); color: var(--paper); }
#ui-root .vic-btns { margin-top: 1.8vmin; display: flex; gap: 1.2vmin; pointer-events: auto; }
#ui-root .vic-foot { margin-top: 1vmin; color: rgba(255,244,224,0.4); letter-spacing: 0.1em; }

/* Separator between alternative bindings ("LMB / J"). Deliberately unstyled as
   punctuation — giving it a cap would imply a key that does not exist. */
#ui-root .key-or {
  font: 800 clamp(8px, 1.0vmin, 12px)/1 var(--f-ui);
  color: rgba(255,244,224,0.42);
  padding: 0 0.1em;
}
/* Cream physical caps: the thing you press is the loudest element in the row,
   the thing it does is the quiet one. Inverted ink legends beat any dark cap
   for contrast and stop the row reading as six identical boxes. */
#ui-root .key {
  display: flex; align-items: center; justify-content: center;
  min-width: clamp(17px, 2.4vmin, 29px);
  height: clamp(15px, 2.0vmin, 24px);
  padding: 0 0.42em;
  font: 900 clamp(9px, 1.2vmin, 14px)/1 var(--f-ui);
  letter-spacing: 0.05em;
  color: var(--ink);
  background: linear-gradient(180deg, #fffaf0 0%, #ffeed2 48%, #dcc6a3 100%);
  border: 2px solid rgba(10,7,18,0.95);
  border-radius: 3px;
  box-shadow:
    0 2px 0 rgba(10,7,18,0.92),
    inset 0 1px 0 rgba(255,255,255,0.95),
    inset 0 -2px 2px rgba(140,105,60,0.28);
}
/* Pad caps. Face buttons keep their platform colour because that is the read a
   controller player actually uses — six identical pills would be exactly the
   "default HTML" look this HUD exists to avoid. Sticks stay cream so the two
   categories are separable at a glance. */
#ui-root .key.pad {
  min-width: clamp(19px, 2.6vmin, 31px);
  border-radius: 999px;
  letter-spacing: 0.02em;
}
#ui-root .key.pad.face {
  background: radial-gradient(circle at 34% 26%,
    color-mix(in srgb, var(--face, var(--sky)) 100%, #fff 42%) 0%,
    var(--face, var(--sky)) 58%,
    color-mix(in srgb, var(--face, var(--sky)) 100%, #000 34%) 100%);
  box-shadow:
    0 2px 0 rgba(10,7,18,0.92),
    inset 0 1px 0 rgba(255,255,255,0.55);
}
#ui-root .key.pad.stick { border-radius: 5px; }
/* One shared flourish when the panel changes hands, so the swap reads as a
   deliberate re-print rather than six rows glitching independently. */
#ui-root .hints.swap .hint-slab { animation: hint-swap 0.4s var(--e-out) both; }
@keyframes hint-swap {
  0% { opacity: 0.25; transform: skewX(var(--skew)) scaleX(0.94); filter: brightness(2.2); }
  100% { opacity: 1; transform: skewX(var(--skew)) scaleX(1); filter: brightness(1); }
}
#ui-root .hint-l {
  font: 800 clamp(9px, 1.2vmin, 14px)/1 var(--f-ui);
  letter-spacing: 0.24em;
  text-transform: uppercase;
  white-space: nowrap;
  color: rgba(255,244,226,0.82);
  text-shadow: 0 1px 2px rgba(10,7,18,0.95);
}

/* ================================================================ overlays */
#ui-root .ov {
  position: absolute; inset: 0;
  display: grid; place-items: center;
  opacity: 0;
  pointer-events: none;
}
#ui-root .ov { transition: opacity 0.5s var(--e-out); }
#ui-root .ov.on { pointer-events: auto; opacity: 1; }

/* Entrances are staggered so the screen resolves in a readable order:
   verdict, then evidence, then the way out. */
#ui-root .ov.on .go-t { animation: go-slam 0.85s 0.12s var(--e-slam) both; }
@keyframes go-slam {
  0% { opacity: 0; transform: skewX(var(--skew)) scale(2.2) translateY(-0.12em); filter: blur(14px); }
  100% { opacity: 1; transform: skewX(var(--skew)) scale(1) translateY(0); filter: blur(0); }
}
#ui-root .ov.on .go-sub { animation: hint-in 0.7s 0.5s var(--e-soft) both; }
#ui-root .ov.on .stat {
  animation: stat-in 0.7s var(--e-soft) both;
  animation-delay: calc(var(--i, 0) * 0.1s + 0.62s);
}
@keyframes stat-in {
  0% { opacity: 0; transform: translateY(1.6vmin) scale(0.86); }
  100% { opacity: 1; transform: translateY(0) scale(1); }
}
/* fill mode backwards, not both: once it lands the button must fall back to
   its own styles or the hover transform can never take effect. */
#ui-root .ov.on .go-act { animation: stat-in 0.6s 1.15s var(--e-soft) backwards; }
#ui-root .ov.on .go-hint { animation: hint-in 0.6s 1.4s var(--e-soft) backwards; }
#ui-root .ov-scrim {
  position: absolute; inset: 0;
  background: radial-gradient(ellipse 80% 70% at 50% 45%, rgba(10,7,18,0.72), rgba(6,4,11,0.94));
  backdrop-filter: blur(9px) saturate(0.7);
  -webkit-backdrop-filter: blur(9px) saturate(0.7);
}
#ui-root .panel { position: relative; text-align: center; padding: 0 6vw; }

#ui-root .btn {
  position: relative;
  display: inline-block;
  padding: 0.7em 1.8em;
  font: 900 clamp(14px, 2.1vmin, 26px)/1 var(--f-display);
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--ink);
  background: linear-gradient(180deg, var(--amber-hot), var(--amber) 55%, #e2892a);
  border: 3px solid var(--ink);
  border-radius: 4px;
  box-shadow: 0 0.7vmin 0 rgba(10,7,18,0.9), 0 1.6vmin 3vmin rgba(0,0,0,0.55);
  transform: skewX(var(--skew));
  cursor: pointer;
  pointer-events: auto;
  transition: transform 0.16s var(--e-out), box-shadow 0.16s var(--e-out), filter 0.16s;
}
#ui-root .btn > span { display: inline-block; transform: skewX(calc(var(--skew) * -1)); }
#ui-root .btn:hover { transform: skewX(var(--skew)) translateY(-2px) scale(1.03); filter: brightness(1.1); }
#ui-root .btn:active { transform: skewX(var(--skew)) translateY(3px) scale(0.99); box-shadow: 0 0.2vmin 0 rgba(10,7,18,0.9); }
#ui-root .btn.ghost {
  color: var(--paper);
  background: linear-gradient(180deg, rgba(44,33,64,0.9), rgba(21,15,38,0.9));
  border-color: rgba(255,244,226,0.25);
}

/* ================================================================ game over */
#ui-root .go-t {
  font: 900 clamp(48px, 12vmin, 190px)/0.86 var(--f-display);
  letter-spacing: -0.055em;
  color: var(--crimson);
  transform: skewX(var(--skew));
  --sw: 0.075em;
  display: inline-block;
  filter: drop-shadow(0 0 3vmin rgba(255,40,70,0.45));
}
#ui-root .go-sub {
  margin-top: 0.4vmin;
  font: 800 clamp(10px, 1.6vmin, 19px)/1 var(--f-ui);
  letter-spacing: 0.5em;
  text-transform: uppercase;
  color: var(--paper-dim);
}
#ui-root .stats {
  position: relative;
  display: flex; gap: clamp(18px, 4vmin, 62px); justify-content: center;
  margin: clamp(20px, 4.4vmin, 56px) 0;
  padding: clamp(14px, 2.6vmin, 34px) clamp(18px, 4vmin, 54px);
}
/* Hairline rules above and below the stat row: they make four loose numbers
   read as one scoreboard. */
#ui-root .stats::before, #ui-root .stats::after {
  content: "";
  position: absolute; left: 0; right: 0; height: 2px;
  background: linear-gradient(90deg, transparent, rgba(255,244,226,0.30) 22%, rgba(255,244,226,0.30) 78%, transparent);
}
#ui-root .stats::before { top: 0; }
#ui-root .stats::after { bottom: 0; }
#ui-root .stat { text-align: center; opacity: 0; will-change: transform, opacity; }
#ui-root .stat-v {
  font: 900 clamp(26px, 5vmin, 66px)/1 var(--f-display);
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.04em;
  transform: skewX(var(--skew));
  color: var(--amber-hot);
  --sw: 0.1em;
  display: inline-block;
}
#ui-root .stat-k { margin-top: 0.9vmin; }
#ui-root .go-hint { margin-top: 1.6vmin; opacity: 0.75; }

/* ==================================================================== pause */
#ui-root .pz-panel {
  position: relative;
  min-width: min(84vw, 540px);
  padding: clamp(20px, 3.6vmin, 46px) clamp(22px, 4vmin, 54px);
  background: linear-gradient(180deg, rgba(28,21,50,0.96), rgba(12,8,22,0.97));
  border: 3px solid rgba(10,7,18,0.95);
  border-radius: 6px;
  box-shadow: 0 0 0 2px rgba(255,244,226,0.12), 0 3vmin 7vmin rgba(0,0,0,0.7);
  text-align: left;
}
/* Angled amber rule down the left edge: one shape that makes the panel feel
   built rather than dropped in. */
#ui-root .pz-panel::before {
  content: "";
  position: absolute;
  left: -5px; top: 9%; bottom: 9%;
  width: 9px;
  border-radius: 2px;
  background: linear-gradient(180deg, var(--amber-hot), var(--amber) 48%, rgba(255,180,46,0));
  box-shadow: 0 0 1.8vmin rgba(255,180,46,0.5);
  transform: skewY(-3deg);
}
#ui-root .pz-hint { margin-top: 1.6vmin; opacity: 0.6; }
#ui-root .pz-hint b { color: var(--amber); font-weight: 900; }
#ui-root .pz-t {
  font: 900 clamp(30px, 6vmin, 76px)/1 var(--f-display);
  letter-spacing: -0.04em;
  transform: skewX(var(--skew));
  color: var(--paper);
  --sw: 0.09em;
  display: inline-block;
  margin-bottom: 0.4vmin;
}
#ui-root .ov.pz.on .pz-panel { animation: pz-in 0.5s var(--e-slam) both; }
@keyframes pz-in {
  0% { opacity: 0; transform: scale(0.88) translateY(2.4vmin); }
  100% { opacity: 1; transform: scale(1) translateY(0); }
}
#ui-root .pz-sec { margin: clamp(16px, 2.6vmin, 30px) 0 clamp(8px, 1.2vmin, 14px); color: var(--amber); }
#ui-root .row { display: flex; align-items: center; gap: 1.2vmin; margin: 1.1vmin 0; }
#ui-root .row .cap { flex: 0 0 clamp(58px, 8.6vmin, 96px); color: var(--paper); }
#ui-root .row output {
  flex: 0 0 3.2em; text-align: right;
  font: 800 clamp(11px, 1.5vmin, 17px)/1 var(--f-ui);
  font-variant-numeric: tabular-nums;
  color: var(--amber-hot);
}
#ui-root input[type=range] {
  flex: 1 1 auto;
  -webkit-appearance: none; appearance: none;
  height: clamp(10px, 1.5vmin, 16px);
  background: linear-gradient(90deg, var(--amber) 0 calc(var(--p, 0.8) * 100%),
                                     rgba(255,244,226,0.14) calc(var(--p, 0.8) * 100%) 100%);
  border: 2px solid rgba(10,7,18,0.95);
  border-radius: 2px;
  outline: none;
  pointer-events: auto;
  cursor: pointer;
}
#ui-root input[type=range]::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: clamp(12px, 1.7vmin, 19px); height: clamp(18px, 2.6vmin, 30px);
  background: linear-gradient(180deg, #fff4e2, #d8c6ab);
  border: 2px solid rgba(10,7,18,0.95);
  border-radius: 2px;
  box-shadow: 0 2px 0 rgba(10,7,18,0.8);
  transform: skewX(var(--skew));
}
#ui-root input[type=range]::-moz-range-thumb {
  width: clamp(12px, 1.7vmin, 19px); height: clamp(18px, 2.6vmin, 30px);
  background: linear-gradient(180deg, #fff4e2, #d8c6ab);
  border: 2px solid rgba(10,7,18,0.95);
  border-radius: 2px;
}
#ui-root .pz-btns { display: flex; gap: 1.4vmin; margin-top: clamp(18px, 3vmin, 36px); }

/* ================================================================== loading */
#ui-root .load {
  position: absolute; inset: 0;
  display: grid; place-items: center;
  background:
    radial-gradient(ellipse 70% 55% at 50% 40%, #1d1533 0%, #0a0712 70%),
    #0a0712;
  z-index: 90;
  pointer-events: auto;
  will-change: opacity, transform;
}
#ui-root .load::after {
  /* faint scanline texture so the empty screen isn't a flat black rectangle */
  content: "";
  position: absolute; inset: 0;
  background: repeating-linear-gradient(0deg, rgba(255,255,255,0.022) 0 1px, transparent 1px 3px);
  pointer-events: none;
}
#ui-root .load-box { position: relative; width: min(78vw, 620px); text-align: center; }
#ui-root .load-t {
  font: 900 clamp(34px, 7.4vmin, 104px)/0.9 var(--f-display);
  letter-spacing: -0.05em;
  transform: skewX(var(--skew));
  color: var(--paper);
  --sw: 0.075em;
  display: inline-block;
  animation: load-in 0.9s var(--e-slam) both;
}
#ui-root .load-t em { font-style: normal; color: var(--amber); }
@keyframes load-in {
  0% { opacity: 0; transform: skewX(var(--skew)) translateY(0.6em) scale(0.82); }
  100% { opacity: 1; transform: skewX(var(--skew)) translateY(0) scale(1); }
}
#ui-root .load-sub {
  margin: 1.2vmin 0 clamp(22px, 4vmin, 46px);
  letter-spacing: 0.44em;
  color: var(--amber);
  animation: load-in 0.9s 0.1s var(--e-slam) both;
}
#ui-root .load-track {
  position: relative;
  height: clamp(10px, 1.5vmin, 18px);
  background: rgba(255,244,226,0.08);
  border: 2px solid rgba(10,7,18,0.9);
  box-shadow: inset 0 2px 6px rgba(0,0,0,0.7), 0 0 0 2px rgba(255,244,226,0.08);
  transform: skewX(var(--skew));
  overflow: hidden;
}
/* Clipped, not scaled: scaling would squash the stripes and skew the gradient,
   which makes a 20% bar a different colour from an 80% one. */
#ui-root .load-bar {
  position: absolute; inset: 0;
  background: linear-gradient(90deg, #ff5a3c, var(--amber) 70%, var(--amber-hot));
  clip-path: inset(0 calc((1 - var(--p, 0)) * 100%) 0 0);
}
#ui-root .load-bar::after {
  content: "";
  position: absolute; inset: 0;
  background: repeating-linear-gradient(115deg, rgba(10,7,18,0.22) 0 8px, transparent 8px 18px);
  animation: load-stripes 0.7s linear infinite;
}
@keyframes load-stripes { to { background-position: 22px 0; } }
#ui-root .load-row {
  display: flex; justify-content: space-between; align-items: baseline;
  margin-top: 1.2vmin;
}
#ui-root .load-lbl { letter-spacing: 0.22em; color: var(--paper-dim); }
#ui-root .load-pct {
  font: 900 clamp(13px, 1.9vmin, 22px)/1 var(--f-display);
  font-variant-numeric: tabular-nums;
  transform: skewX(var(--skew));
  color: var(--paper);
}
#ui-root .load-tip {
  margin-top: clamp(24px, 4.6vmin, 60px);
  font: 700 clamp(11px, 1.4vmin, 16px)/1.5 var(--f-ui);
  color: rgba(200,188,214,0.65);
  letter-spacing: 0.06em;
}
#ui-root .load-tip b { color: var(--amber); font-weight: 900; letter-spacing: 0.1em; }
#ui-root .load.out { animation: load-out 0.62s var(--e-in) forwards; }
@keyframes load-out {
  0% { opacity: 1; transform: scale(1); filter: blur(0); }
  100% { opacity: 0; transform: scale(1.07); filter: blur(10px); }
}

@media (prefers-reduced-motion: reduce) {
  #ui-root *, #ui-root *::before, #ui-root *::after {
    animation-duration: 0.001s !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.06s !important;
  }
}
`;
}
