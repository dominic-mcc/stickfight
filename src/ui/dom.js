/**
 * Small DOM + motion helpers shared by the HUD widgets.
 *
 * Two rules drive everything here:
 *  1. Nothing in a per-frame path may allocate. Style writes are guarded by a
 *     quantised dirty check, so a value that hasn't visibly changed costs one
 *     float compare instead of a string build plus a style recalc.
 *  2. Only `transform`, `opacity` and `filter` are animated. Touching `width`,
 *     `top` or `left` during combat would put layout on the critical path.
 */

export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, t) => a + (b - a) * t;

/** Frame-rate independent exponential approach. `lambda` is 1/e per second. */
export const damp = (cur, target, lambda, dt) => lerp(cur, target, 1 - Math.exp(-lambda * dt));

export const easeOutExpo = (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));
export const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
export const easeInCubic = (t) => t * t * t;
export const easeOutBack = (t, s = 1.9) => 1 + (s + 1) * Math.pow(t - 1, 3) + s * Math.pow(t - 1, 2);

/** Build an element from an HTML string. Mount-time only — never per frame. */
export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

/**
 * Text that needs an outline uses a `::before` clone carrying a fat stroke, so
 * the stroke sits *outside* the glyph. `-webkit-text-stroke` alone centres the
 * stroke on the outline and eats thin strokes of heavy display faces alive.
 */
export function setStroked(el, str) {
  if (el.__t === str) return;
  el.__t = str;
  el.textContent = str;
  el.dataset.text = str;
}

export function setText(el, str) {
  if (el.__t === str) return;
  el.__t = str;
  el.textContent = str;
}

/** Write a CSS custom property only when the quantised value actually moved. */
export function setVar(el, name, value, quant = 0.002) {
  const q = Math.round(value / quant) * quant;
  const store = el.__vars || (el.__vars = {});
  if (store[name] === q) return;
  store[name] = q;
  el.style.setProperty(name, String(q));
}

export function setClass(el, name, on) {
  const store = el.__cls || (el.__cls = {});
  if (store[name] === on) return;
  store[name] = on;
  el.classList.toggle(name, on);
}

export function setOpacity(el, v) {
  const q = Math.round(v * 100) / 100;
  if (el.__op === q) return;
  el.__op = q;
  el.style.opacity = q;
}

/**
 * Reusable one-shot animation. Created paused; `fire()` rewinds and plays.
 * Reusing one `Animation` object per widget means a 40-hit combo triggers
 * forty replays and zero allocations, unlike toggling a class (which needs a
 * forced reflow) or calling `el.animate()` per hit (which allocates keyframes).
 */
export function oneShot(el, keyframes, options) {
  const a = el.animate(keyframes, { fill: 'both', ...options });
  // Cancelled, not paused: a paused animation is still "in effect" and would
  // pin the element at keyframe 0 forever.
  a.cancel();
  return a;
}

/** Retrigger from the top. cancel() + play() is the only reliable rewind. */
export function fire(a) {
  if (!a) return;
  a.cancel();
  a.play();
}

/** mm:ss for run timers. Allocates — call it on state change, not per frame. */
export function fmtTime(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}
