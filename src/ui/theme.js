/**
 * Design tokens for the HUD.
 *
 * Kept in JS (not only CSS) because several widgets need the same values at
 * runtime — the combo rank colour drives an SVG stroke, the danger threshold
 * drives a pulse — and two copies of a palette always drift apart.
 *
 * Direction: heavy poster typography over a bloom-heavy 3D scene. Every colour
 * here is either near-black ink (for strokes and scrims) or high chroma. There
 * are no mid-grey values on purpose: mid-grey is what default HTML looks like
 * and it dissolves against a bright arena.
 */

export const PALETTE = {
  ink: '#0a0712',
  ink2: '#151029',
  inkGlass: 'rgba(10, 7, 18, 0.72)',
  paper: '#fff4e2',
  paperDim: '#c8bcd6',

  amber: '#ffb42e',
  amberHot: '#ffe4a3',
  crimson: '#ff3b52',
  blood: '#8e0f26',
  mint: '#3ef0bd',
  sky: '#48c9ff',
  violet: '#b47bff',
  gold: '#ffd23f',
};

/**
 * Combo ranks. `min` is the landed-hit count at which the rank takes over.
 * Escalation is deliberately front-loaded: reaching C should feel achievable in
 * one chain so the player learns the ladder exists, while S is a real ask.
 */
export const RANKS = [
  { letter: 'D', min: 2, color: PALETTE.paperDim, glow: 'rgba(200,188,214,0.55)', word: 'SCRAPPY' },
  { letter: 'C', min: 5, color: PALETTE.mint, glow: 'rgba(62,240,189,0.6)', word: 'CRISP' },
  { letter: 'B', min: 10, color: PALETTE.sky, glow: 'rgba(72,201,255,0.6)', word: 'BRUTAL' },
  { letter: 'A', min: 18, color: PALETTE.violet, glow: 'rgba(180,123,255,0.65)', word: 'ABSURD' },
  { letter: 'S', min: 30, color: PALETTE.gold, glow: 'rgba(255,210,63,0.75)', word: 'STICKMASTER' },
];

export function rankFor(count) {
  let r = RANKS[0];
  for (let i = 0; i < RANKS.length; i++) if (count >= RANKS[i].min) r = RANKS[i];
  return r;
}

/** Health fraction under which the bar goes into its danger state. */
export const DANGER_AT = 0.3;
