/**
 * Per-subsystem allocation attribution.
 *
 * "Zero per-frame allocation in hot paths" is in the architecture contract, and
 * the usual way it gets checked — glance at the heap graph, see a sawtooth,
 * shrug — identifies the symptom and never the culprit. This wraps every
 * registered system's `fixedUpdate` / `update` / `lateUpdate` / `render` and
 * samples the JS heap around each call, accumulating the growth per system.
 *
 * ## Reading the counter correctly
 *
 * `performance.memory` is **not** a live object. Chrome builds and returns a new
 * `MemoryInfo` snapshot on every property access, and the values inside one are
 * frozen at the moment it was created. Hoisting it —
 *
 * ```js
 * const mem = performance.memory;        // wrong: a photograph, not a window
 * ...
 * const delta = mem.usedJSHeapSize - before;   // always exactly 0
 * ```
 *
 * — is the obvious optimisation and it silently reduces the whole watcher to
 * reporting zero bytes forever. This file used to do exactly that, and then
 * blamed the resulting flat line on Chrome quantising the counter, which sent
 * the investigation off after a browser flag that was never the problem. The
 * counter must be re-read through `performance.memory` every single time.
 *
 * ## One read per hook, not two
 *
 * Each access allocates that `MemoryInfo` object, so a naive before/after pair
 * costs two allocations per hook — roughly sixty a frame across ten systems,
 * which would make the allocation watcher a leading source of allocation. So the
 * heap is read **once**, at each hook's exit, and the growth since the previous
 * hook's exit is charged to the system that just ran. The engine's own glue
 * between two hooks is a `for` loop over an array and allocates nothing, so it
 * contributes no error worth correcting for.
 *
 * ## What the numbers mean
 *
 * The counter is coarse even at its best: with `--enable-precise-memory-info`
 * Chrome moves it in steps of a few hundred KB, and without that flag it is
 * bucketed far more heavily still. A single sample is therefore meaningless.
 * Over thousands of calls, though, each step lands on whichever system was
 * running when the allocator crossed a page boundary, which is proportional to
 * how much that system allocates — so the *ranking* is trustworthy long before
 * the absolute figures are, and the ranking is the part you act on. The measured
 * step size is reported alongside the totals so the reader can see how much
 * resolution the numbers actually have.
 *
 * Off by default and never armed in a shipping frame: `perf.watchAllocations()`
 * turns it on, `perf.allocReport()` prints it. Chrome only — `performance.memory`
 * does not exist elsewhere, and the watcher refuses to install rather than
 * pretend it has data.
 */

const PHASES = ['fixedUpdate', 'update', 'lateUpdate', 'render'];

/** Growth per frame at or below this reads as "nothing steady-state". */
const CLEAN_KB_PER_FRAME = 1.0;

/** Read the heap through a fresh snapshot. See the note above — this must not be hoisted. */
function heapBytes() {
  const m = performance.memory;
  return m ? m.usedJSHeapSize : 0;
}

export class AllocWatch {
  active = false;
  /** system name -> { bytes, calls } */
  totals = new Map();
  frames = 0;

  /** Smallest positive heap step observed — the counter's real resolution. */
  stepBytes = Infinity;
  /** Heap growth seen across the whole session, however it was attributed. */
  grossBytes = 0;

  #patched = [];
  #startedAt = 0;
  #prev = 0;
  #total = 0;

  get supported() { return !!performance.memory; }

  /**
   * @param {Map<string,object>} systems the engine's service registry
   */
  install(systems) {
    if (this.active || !this.supported || !systems) return false;

    for (const [name, sys] of systems) {
      for (const phase of PHASES) {
        const fn = sys[phase];
        if (typeof fn !== 'function') continue;
        const rec = this.#bucket(name);
        const self = this;
        // Two named args, never `...args` — a rest array per call would put the
        // watcher's own garbage into the numbers it is reporting.
        const wrapped = function (a, b) {
          const out = fn.call(this, a, b);
          self.#charge(rec);
          return out;
        };
        wrapped.__perfUnwrapped = fn;
        sys[phase] = wrapped;
        this.#patched.push([sys, phase, fn]);
      }
    }
    this.active = this.#patched.length > 0;
    this.#startedAt = performance.now();
    this.#prev = heapBytes();
    return this.active;
  }

  /** Charge everything allocated since the previous hook exit to this bucket. */
  #charge(rec) {
    const now = heapBytes();
    const d = now - this.#prev;
    this.#prev = now;
    rec.calls++;
    // A negative delta is the collector running, not a system freeing memory;
    // it belongs in neither bucket.
    if (d <= 0) return;
    if (d < this.stepBytes) this.stepBytes = d;
    rec.bytes += d;
    this.#total += d;
    this.grossBytes += d;
  }

  #bucket(name) {
    let b = this.totals.get(name);
    if (!b) { b = { bytes: 0, calls: 0 }; this.totals.set(name, b); }
    return b;
  }

  tick() { if (this.active) this.frames++; }

  remove() {
    // Only unwind our own layer: SystemTiming wraps the same methods and
    // restoring blindly would silently uninstall it too.
    for (const [sys, phase, fn] of this.#patched) {
      if (sys[phase]?.__perfUnwrapped === fn) sys[phase] = fn;
    }
    this.#patched.length = 0;
    this.active = false;
  }

  reset() {
    for (const b of this.totals.values()) { b.bytes = 0; b.calls = 0; }
    this.frames = 0;
    this.#total = 0;
    this.grossBytes = 0;
    this.stepBytes = Infinity;
    this.#startedAt = performance.now();
    this.#prev = heapBytes();
  }

  /** Sorted worst-first: bytes attributed per frame. */
  report() {
    const secs = Math.max(0.001, (performance.now() - this.#startedAt) / 1000);
    const frames = Math.max(1, this.frames);
    const rows = [];
    for (const [name, b] of this.totals) {
      rows.push({
        system: name,
        kbPerFrame: b.bytes / 1024 / frames,
        mbPerMin: (b.bytes / 1048576) / secs * 60,
        share: this.#total > 0 ? b.bytes / this.#total : 0,
      });
    }
    rows.sort((a, z) => z.kbPerFrame - a.kbPerFrame);
    return {
      frames,
      seconds: secs,
      totalMB: this.#total / 1048576,
      kbPerFrame: this.#total / 1024 / frames,
      stepKB: this.stepBytes === Infinity ? 0 : this.stepBytes / 1024,
      clean: (this.#total / 1024 / frames) <= CLEAN_KB_PER_FRAME,
      rows,
    };
  }

  format() {
    if (!this.supported) return '[perf] allocation watch needs Chrome (performance.memory)';
    if (!this.active) return '[perf] allocation watch is off — perf.watchAllocations()';
    const r = this.report();

    if (r.totalMB === 0) {
      // Genuinely nothing, or a counter that is not moving at all. Both are
      // worth saying out loud, and they are distinguishable: a real steady state
      // still shows the collector running from time to time.
      return `[perf] no heap growth attributed over ${r.frames} frames.\n` +
        '       Either the update path really is allocation-free, or this build of\n' +
        '       Chrome is not updating performance.memory. Cross-check against the\n' +
        '       gc/min figure on the F3 panel — a live counter with zero growth is\n' +
        '       the good outcome, a frozen one shows gc/min stuck at 0 as well.';
    }

    const lines = [
      `[perf] allocation over ${r.frames} frames (${r.seconds.toFixed(1)}s): ` +
      `${r.kbPerFrame.toFixed(2)} kb/frame, ${r.totalMB.toFixed(1)}MB total` +
      (r.clean ? '  — within budget' : '  — OVER: the contract says zero per-frame allocation'),
      `       heap counter resolution ${r.stepKB.toFixed(0)}kb` +
      (r.stepKB > 64 ? '  (coarse — relaunch Chrome with --enable-precise-memory-info to sharpen)' : ''),
      '       system        kb/frame   share',
    ];
    for (const row of r.rows) {
      if (row.kbPerFrame < 0.001) continue;
      lines.push(`       ${row.system.padEnd(12)} ${row.kbPerFrame.toFixed(2).padStart(8)}   ${(row.share * 100).toFixed(0)}%`);
    }
    return lines.join('\n');
  }
}
