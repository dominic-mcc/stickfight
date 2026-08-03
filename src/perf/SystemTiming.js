/**
 * Per-subsystem CPU cost, measured rather than guessed.
 *
 * A frame graph tells you *that* the frame was 24ms. It does not tell you which
 * of ten authors owns those 24ms, and without that a perf overlay is decoration.
 * This wraps every registered system's `fixedUpdate` / `update` / `lateUpdate` /
 * `render` and accumulates wall time into a bucket per system.
 *
 * The cost of the instrumentation is two `performance.now()` calls per hook —
 * about 30ns each, roughly 2µs across the whole frame, which is 0.01% of the
 * budget. Cheap enough to leave on permanently, and leaving it on permanently is
 * the point: a profiler you have to enable is a profiler you enable after the
 * hitch has gone.
 *
 * Explicit two-argument wrappers, not rest args: `(...args)` allocates an array
 * on every call, and this runs ~30 times a frame. That would make the profiler
 * the thing generating the garbage it is meant to be finding.
 */

const PHASES = ['fixedUpdate', 'update', 'lateUpdate', 'render'];

class Slot {
  constructor(name) {
    this.name = name;
    this.acc = 0;      // total ms since install
    this.mark = 0;     // acc at the last sample
    this.ms = 0;       // smoothed ms per frame
    this.peak = 0;     // worst single frame in the window being filled
    this.worstMs = 0;  // worst single frame in the last completed window
    this.frameAcc = 0; // ms so far in the current frame
  }
}

export class SystemTiming {
  /** name -> Slot, insertion-ordered by the engine's own registration order. */
  slots = new Map();

  /** Sorted worst-first, rebuilt at sample time. Read by the overlay. */
  ranked = [];

  /** Smoothed total of everything we can attribute, ms/frame. */
  cpuMs = 0;
  /** Frame time we could *not* attribute: browser, compositor, GPU wait. */
  otherMs = 0;

  installed = false;

  #patched = [];
  #frames = 0;
  #markFrames = 0;

  /** @param {Map<string,object>} systems */
  install(systems) {
    if (this.installed || !systems) return false;
    const now = performance.now.bind(performance);

    for (const [name, sys] of systems) {
      const slot = new Slot(name);
      this.slots.set(name, slot);
      for (let i = 0; i < PHASES.length; i++) {
        const phase = PHASES[i];
        const fn = sys[phase];
        if (typeof fn !== 'function') continue;
        const wrapped = function (a, b) {
          const t0 = now();
          const out = fn.call(this, a, b);
          const d = now() - t0;
          slot.acc += d;
          slot.frameAcc += d;
          return out;
        };
        wrapped.__perfOriginal = fn;
        sys[phase] = wrapped;
        this.#patched.push([sys, phase, fn]);
      }
    }
    this.installed = this.#patched.length > 0;
    return this.installed;
  }

  /**
   * Close out a frame. Called once per frame from `render`'s tail — or, since
   * `perf` cannot see the tail, from the top of the next frame, which measures
   * exactly the same interval one frame late.
   */
  endFrame() {
    this.#frames++;
    for (const s of this.slots.values()) {
      if (s.frameAcc > s.peak) s.peak = s.frameAcc;
      s.frameAcc = 0;
    }
  }

  /** Fold the window into per-frame numbers. Call at the stats sample rate. */
  sample(frameMs) {
    const n = Math.max(1, this.#frames - this.#markFrames);
    this.#markFrames = this.#frames;

    let total = 0;
    this.ranked.length = 0;
    for (const s of this.slots.values()) {
      const ms = (s.acc - s.mark) / n;
      s.mark = s.acc;
      // Light smoothing: the raw per-window number flickers on the last digit
      // and a HUD figure that never settles is unreadable.
      s.ms = s.ms * 0.45 + ms * 0.55;
      total += s.ms;
      this.ranked.push(s);
      // Published before it is cleared: a system averaging 0.1ms that spends 6ms
      // once a second is invisible in the mean and is exactly what a player
      // feels. The mean says who is expensive; the peak says who hitches.
      s.worstMs = s.peak;
      s.peak = 0;
    }
    this.ranked.sort(byMs);
    this.cpuMs = total;
    this.otherMs = Math.max(0, frameMs - total);
  }

  /** The single system to blame, or null when the frame is not CPU-bound. */
  worst() {
    const top = this.ranked[0];
    return top && top.ms > 0.05 ? top : null;
  }

  /**
   * The system with the worst *single frame* in the last window — the one to
   * name when the complaint is a hitch rather than a steady cost. Returns null
   * unless that frame was long enough to matter on its own.
   */
  spiker(minMs = 4) {
    let worst = null;
    for (const s of this.slots.values()) {
      if (s.worstMs >= minMs && (!worst || s.worstMs > worst.worstMs)) worst = s;
    }
    return worst;
  }

  remove() {
    for (let i = 0; i < this.#patched.length; i++) {
      const [sys, phase, fn] = this.#patched[i];
      if (sys[phase]?.__perfOriginal === fn) sys[phase] = fn;
    }
    this.#patched.length = 0;
    this.installed = false;
    this.slots.clear();
    this.ranked.length = 0;
  }

  format() {
    const lines = [`[perf] cpu ${this.cpuMs.toFixed(2)}ms attributed + ${this.otherMs.toFixed(2)}ms gpu/browser`];
    for (const s of this.ranked) {
      if (s.ms < 0.005) continue;
      lines.push(`       ${s.name.padEnd(10)} ${s.ms.toFixed(3).padStart(7)}ms`);
    }
    return lines.join('\n');
  }
}

function byMs(a, b) { return b.ms - a.ms; }
