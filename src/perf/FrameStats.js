import { PERF } from './perfConfig.js';

const BYTES_TO_MB = 1 / (1024 * 1024);
const HITCH_MS = 33.3;          // two missed frames — the threshold at which a player says "it stuttered"
/** Frames in the short window. 24 is ~0.4s at 60fps, ~1.1s while collapsing. */
const FAST = 24;
const GC_DROP_MB = 0.75;        // heap shrinking by more than this only happens when the collector ran
const GC_WINDOW_SEC = 20;

/**
 * Rolling frametime statistics.
 *
 * Percentiles, not an average. A 58fps average can be a perfectly smooth 58fps
 * or a solid 60 with a 90ms hitch every second — those feel completely
 * different and only the tail separates them. p95 is what the adaptive quality
 * controller acts on; p99 is what tells you whether the problem is a steady
 * overdraw cost or a periodic spike (GC, texture upload, shader compile).
 *
 * Everything here is backed by preallocated typed arrays. `push` runs every
 * frame and allocates nothing; `sample` runs at 5Hz and only sorts.
 */
export class FrameStats {
  constructor(capacity = PERF.window, budgetMs = PERF.budgetMs) {
    this.capacity = capacity;
    this.budgetMs = budgetMs;
    this.ring = new Float32Array(capacity);
    this.scratch = new Float32Array(capacity);
    this.count = 0;
    this.head = 0;

    // Seeded at budget so the controller never sees a wild p95 on frame two.
    this.p50 = budgetMs;
    this.p95 = budgetMs;
    this.p99 = budgetMs;
    this.min = budgetMs;
    this.max = budgetMs;
    this.mean = budgetMs;
    this.fps = 1000 / budgetMs;
    this.hitches = 0;        // frames over HITCH_MS inside the window
    this.overBudget = 0;     // 0..1 share of frames that missed the budget
    this.spikes = 0;         // discarded frames (alt-tab and friends), cumulative

    // --- short window -------------------------------------------------------
    // The 5-second percentiles above are the right instrument for "is this
    // machine keeping up", and the wrong one for "is it collapsing right now":
    // a median over 300 frames cannot move until 150 of them are bad, and while
    // the game is running at 45ms a frame that takes almost seven seconds of
    // wall clock. An emergency that takes seven seconds to notice is not an
    // emergency response. So a second, much shorter window runs alongside,
    // updated in O(1) per frame, purely for decisions that cannot wait.
    this.fastMean = budgetMs;
    this.fastMax = budgetMs;
    this._fast = new Float32Array(FAST);
    this._fastN = 0;
    this._fastHead = 0;
    this._fastSum = 0;

    // GC pressure proxy — Chrome only, zeroed everywhere else.
    this.heapMB = 0;
    this.heapLimitMB = 0;
    this.allocMBps = 0;
    this.gcPerMin = 0;
    this.lastGcAgo = Infinity;
    this.hasMemory = !!performance.memory;

    this._lastHeap = 0;
    this._lastHeapAt = 0;
    this._gcCount = 0;
    this._gcWindowAt = 0;
    this._lastGcAt = -1e9;
  }

  /** @param {number} ms wall-clock length of the frame just completed */
  push(ms) {
    // A 250ms frame is the tab being descheduled, not the renderer being slow.
    // Letting it into the window would demote quality for the OS's sins.
    if (!(ms > 0) || ms > PERF.spikeMs) { this.spikes++; return; }
    this.ring[this.head] = ms;
    this.head = (this.head + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;

    // Short window: running sum for the mean, one linear pass for the max. FAST
    // is 24, so that pass is two dozen float compares a frame — cheaper than the
    // modulo arithmetic around it, and it keeps `fastMax` exact rather than an
    // envelope that decays and lies about how recent the spike was.
    const f = this._fast;
    this._fastSum += ms - f[this._fastHead];
    f[this._fastHead] = ms;
    this._fastHead = (this._fastHead + 1) % FAST;
    if (this._fastN < FAST) this._fastN++;
    this.fastMean = this._fastSum / this._fastN;
    let hi = 0;
    for (let i = 0; i < this._fastN; i++) if (f[i] > hi) hi = f[i];
    this.fastMax = hi;
  }

  /** Frames in the short window — the sample gate for emergency decisions. */
  get fastCount() { return this._fastN; }

  /** Recompute percentiles. Order in the ring is irrelevant once we sort. */
  sample() {
    const n = this.count;
    if (n === 0) return;

    const s = this.scratch.subarray(0, n);
    s.set(this.ring.subarray(0, n));
    s.sort();   // TypedArray sort is numeric and in-place

    this.min = s[0];
    this.max = s[n - 1];
    this.p50 = s[this._idx(n, 0.50)];
    this.p95 = s[this._idx(n, 0.95)];
    this.p99 = s[this._idx(n, 0.99)];

    // Median-derived fps: an average is dragged around by the tail, and the
    // number on the HUD should describe the frame you are looking at.
    this.fps = 1000 / Math.max(0.001, this.p50);

    let sum = 0;
    let over = 0;
    for (let i = 0; i < n; i++) {
      sum += s[i];
      if (s[i] > this.budgetMs) over++;
    }
    this.mean = sum / n;
    this.overBudget = over / n;

    // Sorted, so hitches are a suffix — walk back from the top.
    let h = 0;
    for (let i = n - 1; i >= 0 && s[i] > HITCH_MS; i--) h++;
    this.hitches = h;
  }

  _idx(n, p) {
    const i = Math.round(p * (n - 1));
    return i < 0 ? 0 : i > n - 1 ? n - 1 : i;
  }

  /**
   * GC proxy. `performance.memory` is Chrome-only and coarse (it updates in
   * steps), but a heap that shrinks tells you exactly one thing: the collector
   * ran. Counting those is a far better "are we allocating per frame?" signal
   * than the heap size itself, which sits high and flat either way.
   */
  sampleMemory(nowSec) {
    const m = performance.memory;
    if (!m) return;

    const used = m.usedJSHeapSize * BYTES_TO_MB;
    this.heapMB = used;
    this.heapLimitMB = m.jsHeapSizeLimit * BYTES_TO_MB;

    if (this._lastHeapAt > 0) {
      const d = used - this._lastHeap;
      const dtSec = nowSec - this._lastHeapAt;
      if (d < -GC_DROP_MB) {
        this._gcCount++;
        this._lastGcAt = nowSec;
      } else if (dtSec > 0) {
        // Smoothed, because heap accounting arrives in lumps rather than
        // continuously; the raw per-sample rate is pure noise.
        this.allocMBps = this.allocMBps * 0.7 + (d / dtSec) * 0.3;
      }
    }
    this._lastHeap = used;
    this._lastHeapAt = nowSec;
    if (this._gcWindowAt === 0) this._gcWindowAt = nowSec;

    const span = nowSec - this._gcWindowAt;
    if (span >= GC_WINDOW_SEC) {
      this.gcPerMin = (this._gcCount / span) * 60;
      this._gcCount = 0;
      this._gcWindowAt = nowSec;
    }
    this.lastGcAgo = nowSec - this._lastGcAt;
  }

  /**
   * Throw away the window. Called after a quality switch: measurements taken
   * across a render-target rebuild describe neither the old tier nor the new
   * one, and keeping them would make the controller chase its own tail.
   */
  reset() {
    this.count = 0;
    this.head = 0;
    this.p50 = this.p95 = this.p99 = this.budgetMs;
    this.mean = this.budgetMs;
    this.fps = 1000 / this.budgetMs;
    this.hitches = 0;
    this.overBudget = 0;
    // The short window describes the tier we just left, same as the long one.
    this._fast.fill(0);
    this._fastN = 0;
    this._fastHead = 0;
    this._fastSum = 0;
    this.fastMean = this.budgetMs;
    this.fastMax = this.budgetMs;
  }

  /** Most recent frame, for the graph's leading edge. */
  get last() {
    if (this.count === 0) return 0;
    return this.ring[(this.head - 1 + this.capacity) % this.capacity];
  }

  /** Walk the window oldest→newest without copying. */
  forEach(fn, arg) {
    const n = this.count;
    const start = this.count < this.capacity ? 0 : this.head;
    for (let i = 0; i < n; i++) fn(this.ring[(start + i) % this.capacity], i, arg);
  }
}
