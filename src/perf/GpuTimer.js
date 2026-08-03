/**
 * Real GPU time per frame, measured on the GPU.
 *
 * ## Why this exists
 *
 * Everything else in this subsystem measures *wall clock*, and behind vsync wall
 * clock is close to worthless as a headroom signal. A machine doing 3ms of work
 * and a machine doing 15ms of work both present p50 = 16.67ms, because the
 * compositor hands out frames on the refresh interval either way. The adaptive
 * controller had to infer headroom from "the stream is locked and nothing is
 * being missed", which is honest but weak: a machine sitting exactly on a tier
 * boundary looks identical to one with 13ms to spare, so the controller either
 * promotes machines that cannot hold the higher tier, or never promotes at all.
 *
 * `EXT_disjoint_timer_query_webgl2` answers the question directly. It brackets a
 * span of GL commands and reports, in nanoseconds, how long the GPU actually
 * spent on them — unquantised, unaffected by vsync, and unaffected by whatever
 * the compositor is doing. Combined with `SystemTiming`'s CPU number it gives a
 * true frame cost, so "do we have room for the next tier?" becomes arithmetic
 * instead of inference.
 *
 * ## How the bracket is placed
 *
 * The bracket must contain the frame's GL commands and *nothing else*. The
 * obvious placement — open in `perf.update`, close at the top of the next one,
 * the same one-frame-late trick `renderer.info` uses — is wrong here, and
 * measurably so: `TIME_ELAPSED_EXT` reports elapsed time on the **GPU
 * timeline**, so a bracket spanning a whole frame boundary also counts every
 * microsecond the GPU spent idle waiting for the next frame's work. On a
 * vsync-locked stream that is most of the interval, and the query dutifully
 * reports ~47ms for a frame doing perhaps six milliseconds of drawing.
 *
 * So the bracket wraps the render subsystem's own `render` hook instead — one
 * call per frame, containing the main pass, the shadow pass and the entire post
 * stack, and no idle. `SystemTiming` already wraps every system's hooks the same
 * way; this is one more layer on the same method, installed after it so the two
 * measure the same span from the CPU and GPU sides respectively.
 *
 * ## The awkward parts of the extension, and what is done about them
 *
 * - **Only one `TIME_ELAPSED_EXT` query may be open at a time.** The state
 *   machine below opens at most one, ever, and refuses to open another until the
 *   previous one has been closed.
 * - **Results arrive whenever the driver feels like it**, usually 1–3 frames
 *   later. Closed queries go into a small FIFO and are polled; nothing ever
 *   blocks on `QUERY_RESULT`, because a synchronous read would stall the
 *   pipeline and make the profiler the slowest thing in the frame.
 * - **`GPU_DISJOINT_EXT`** means the GPU was preempted or clocked down and every
 *   in-flight timing is garbage. When it trips, all pending results are dropped.
 *   On a laptop sharing a GPU with a browser and a compositor this fires
 *   regularly, and silently keeping those samples would be worse than having no
 *   samples at all.
 * - **Some drivers advertise the extension and then error on use.** Every GL
 *   entry point here is followed by a `getError` check on the first few frames;
 *   one failure disables the timer permanently and the rest of the subsystem
 *   carries on exactly as it did before. A profiler must never be the reason a
 *   frame breaks, and it must never spam the console.
 *
 * - **Some drivers advertise it, accept it, and return nonsense.** ANGLE's Metal
 *   backend — the one this project runs on for macOS capture — is one of them:
 *   it times whole `MTLCommandBuffer` spans, so the vsync wait on the next
 *   drawable lands inside the measurement and a frame doing perhaps 6ms of
 *   drawing reports 47ms, 150ms, whatever the scheduler felt like. Numbers like
 *   that are worse than no numbers: they would feed straight into the quality
 *   controller and pin a fast machine at `low` forever.
 *
 *   So every reading is checked against physics. The bracket sits inside one
 *   frame's render hook, therefore the GPU work inside it cannot meaningfully
 *   exceed that frame's own wall-clock length. `validate()` compares the GPU p95
 *   against measured frametime and, when the driver is clearly reporting
 *   something other than occupancy, switches the timer off for the session with
 *   that stated as the reason. Measuring is not the same as trusting the
 *   measurement, and a profiler that cannot tell the difference is a liability.
 */

const RING = 6;              // queries in flight; 3 is enough, 6 costs nothing
const EMA = 0.15;            // smoothing for the displayed number
const HIST = 120;            // ~2s of GPU samples for a percentile

/** GPU p95 above this multiple of measured frametime is not occupancy. */
const IMPLAUSIBLE = 1.35;
/** Don't judge the driver on the aggregate until there is enough of one. */
const VALIDATE_AFTER = 40;
/** A *single* reading this far past the frame it lived in is impossible, not noisy. */
const ABSURD = 3.0;
/** How many absurd readings before the driver is written off. Two could be luck. */
const ABSURD_LIMIT = 3;

export class GpuTimer {
  /** True once a query has actually returned a result. */
  supported = false;
  /** Why it is off, for the overlay. */
  reason = 'not initialised';

  /** Smoothed GPU milliseconds per frame. 0 while unsupported. */
  ms = 0;
  /** 95th percentile GPU ms over the last ~2 seconds. */
  p95 = 0;
  /** Raw last completed sample. */
  last = 0;
  /** Completed, non-disjoint samples since init. */
  samples = 0;
  /** Frames discarded because the GPU reported a disjoint event. */
  disjoints = 0;

  #gl = null;
  #ext = null;
  #host = null;              // the render system whose hook we bracket
  #hostFn = null;
  #open = null;              // the one query currently between begin and end
  #pending = [];             // closed queries awaiting a result
  #free = [];                // recycled query objects
  #created = 0;
  #hist = new Float32Array(HIST);
  #histN = 0;
  #histHead = 0;
  #scratch = new Float32Array(HIST);
  #checkErrors = 8;          // verify the first few calls, then trust the driver
  #frameRef = 0;             // latest measured frametime, the plausibility yardstick
  #absurd = 0;               // readings that could not physically have happened

  /**
   * @param {import('three').WebGLRenderer|null} renderer
   * @returns {boolean} whether timing is available
   */
  init(renderer) {
    let gl = null;
    try { gl = renderer?.getContext?.() ?? null; } catch { gl = null; }
    if (!gl) { this.reason = 'no GL context'; return false; }
    if (typeof gl.createQuery !== 'function') { this.reason = 'webgl1 — needs WebGL2'; return false; }

    let ext = null;
    try { ext = gl.getExtension('EXT_disjoint_timer_query_webgl2'); } catch { ext = null; }
    if (!ext) { this.reason = 'EXT_disjoint_timer_query_webgl2 unavailable'; return false; }

    this.#gl = gl;
    this.#ext = ext;
    // Optimistic: `supported` only becomes true once a real result comes back,
    // so a driver that advertises the extension and returns nothing reads as
    // unsupported rather than as "0.00ms", which would be a lie on the HUD.
    this.reason = 'waiting for the first result';
    return true;
  }

  get active() { return this.#gl !== null; }

  /**
   * Wrap the render subsystem's `render` hook so the query brackets exactly the
   * frame's GL commands. Call once, after `init`.
   *
   * @param {object|null} renderSystem the system that owns `renderer.render`
   * @returns {boolean} whether the bracket was installed
   */
  attach(renderSystem) {
    if (!this.#gl || !renderSystem || typeof renderSystem.render !== 'function') {
      if (this.#gl) this.reason = 'no render hook to bracket';
      return false;
    }
    const fn = renderSystem.render;
    const self = this;
    // Two named args, never `...args`: a rest array per frame is garbage the
    // profiler would then have to explain.
    const wrapped = function (a, b) {
      self.#begin();
      try {
        return fn.call(this, a, b);
      } finally {
        self.#end();
      }
    };
    wrapped.__perfGpuUnwrapped = fn;
    renderSystem.render = wrapped;
    this.#host = renderSystem;
    this.#hostFn = fn;
    return true;
  }

  /**
   * Harvest whatever the driver has finished. Call once per frame; it never
   * blocks, so a result that is not ready yet simply arrives next frame.
   */
  frame() {
    if (!this.#gl) return;
    this.#poll();
  }

  #begin() {
    const gl = this.#gl;
    // `#disable` nulls the context and unwraps the hook, but a frame already in
    // flight can still reach here; every entry point stays safe after teardown.
    if (!gl || this.#open) return;
    let q = this.#free.pop();
    if (!q) {
      if (this.#created >= RING) return;   // all in flight; skip this frame
      q = gl.createQuery();
      if (!q) { this.#disable('createQuery failed'); return; }
      this.#created++;
    }
    gl.beginQuery(this.#ext.TIME_ELAPSED_EXT, q);
    if (this.#failed()) { this.#disable('beginQuery failed'); return; }
    this.#open = q;
  }

  #end() {
    const gl = this.#gl;
    if (!gl || !this.#open) return;
    gl.endQuery(this.#ext.TIME_ELAPSED_EXT);
    if (this.#failed()) { this.#disable('endQuery failed'); return; }
    this.#pending.push(this.#open);
    this.#open = null;
  }

  #poll() {
    const gl = this.#gl;
    const ext = this.#ext;

    // One disjoint event invalidates every timing that overlapped it. The flag
    // is cleared by reading it, so read it exactly once per frame.
    let disjoint = false;
    try { disjoint = !!gl.getParameter(ext.GPU_DISJOINT_EXT); } catch { disjoint = false; }
    if (disjoint) {
      this.disjoints++;
      for (let i = 0; i < this.#pending.length; i++) this.#free.push(this.#pending[i]);
      this.#pending.length = 0;
      return;
    }

    // Oldest first, and stop at the first one that is not ready: results come
    // back in submission order, so a later query cannot be ready before an
    // earlier one.
    while (this.#pending.length > 0) {
      const q = this.#pending[0];
      let ready = false;
      try { ready = gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE); } catch { ready = false; }
      if (!ready) break;
      this.#pending.shift();
      let ns = 0;
      try { ns = gl.getQueryParameter(q, gl.QUERY_RESULT); } catch { ns = 0; }
      this.#free.push(q);
      if (ns > 0) this.#record(ns / 1e6);
    }
  }

  #record(ms) {
    // Reject before recording. A driver that times swap latency instead of
    // occupancy (ANGLE/Metal) can return hundreds of milliseconds for a frame
    // that plainly took sixteen, and it returns them slowly — sometimes only a
    // handful of results a second — so waiting for a percentile to accumulate
    // would leave nonsense on the HUD for a minute or more. One reading three
    // times longer than the frame that contained it is already impossible.
    if (this.#frameRef > 0 && ms > this.#frameRef * ABSURD && ms > 3) {
      if (++this.#absurd >= ABSURD_LIMIT) {
        this.#disable(
          `driver reported ${ms.toFixed(0)}ms of gpu inside a ${this.#frameRef.toFixed(1)}ms frame ` +
          '— timing swap latency, not occupancy'
        );
      }
      return;
    }

    this.last = ms;
    this.samples++;
    this.ms = this.samples === 1 ? ms : this.ms + (ms - this.ms) * EMA;
    this.#hist[this.#histHead] = ms;
    this.#histHead = (this.#histHead + 1) % HIST;
    if (this.#histN < HIST) this.#histN++;
    if (!this.supported) {
      this.supported = true;
      this.reason = 'ok';
    }
  }

  /**
   * Recompute the GPU percentile and check the driver is telling the truth.
   * Called at the stats sample rate, not per frame.
   *
   * @param {number} frameP50 measured median frametime, ms — the physical
   *        ceiling a single frame's GPU work can plausibly sit under.
   */
  sample(frameP50 = 0) {
    if (frameP50 > 0) this.#frameRef = frameP50;
    const n = this.#histN;
    if (n === 0) return;
    const s = this.#scratch.subarray(0, n);
    s.set(this.#hist.subarray(0, n));
    s.sort();
    this.p95 = s[Math.min(n - 1, Math.round(0.95 * (n - 1)))];

    // One frame's render hook cannot contain more GPU work than the frame it
    // sits in. A driver that says otherwise is timing something else — command
    // buffer lifetimes, swap latency, its own scheduling — and its numbers must
    // not reach the quality controller.
    if (this.supported && this.samples >= VALIDATE_AFTER && frameP50 > 0
        && this.p95 > frameP50 * IMPLAUSIBLE) {
      this.#disable(
        `driver reports ${this.p95.toFixed(0)}ms of gpu inside a ${frameP50.toFixed(1)}ms frame ` +
        '— timing swap latency, not occupancy'
      );
    }
  }

  /**
   * `getError` is not free — it flushes the command queue on some drivers — so
   * it is only used while proving the extension works, then dropped.
   */
  #failed() {
    if (this.#checkErrors <= 0) return false;
    this.#checkErrors--;
    return this.#gl.getError() !== this.#gl.NO_ERROR;
  }

  #disable(why) {
    this.reason = why;
    this.supported = false;
    this.ms = 0;
    this.p95 = 0;
    this.#histN = 0;
    this.#histHead = 0;
    this.#open = null;
    this.#pending.length = 0;
    this.#free.length = 0;
    this.#gl = null;
    this.#ext = null;
    this.#unwrap();
  }

  /** Take our layer back off the render hook, and only ours. */
  #unwrap() {
    if (this.#host && this.#host.render?.__perfGpuUnwrapped === this.#hostFn) {
      this.#host.render = this.#hostFn;
    }
    this.#host = null;
    this.#hostFn = null;
  }

  dispose() {
    const gl = this.#gl;
    this.#unwrap();
    if (!gl) return;
    try {
      if (this.#open) { gl.endQuery(this.#ext.TIME_ELAPSED_EXT); gl.deleteQuery(this.#open); }
      for (const q of this.#pending) gl.deleteQuery(q);
      for (const q of this.#free) gl.deleteQuery(q);
    } catch { /* context already lost — nothing to release */ }
    this.#open = null;
    this.#pending.length = 0;
    this.#free.length = 0;
    this.#gl = null;
    this.#ext = null;
  }
}
