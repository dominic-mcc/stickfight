/**
 * Every performance threshold in one place, so the watchdog can be re-tuned
 * without reading the controller's logic.
 *
 * The numbers are asymmetric on purpose: dropping quality is cheap and quick,
 * raising it is expensive and slow. A player never notices a demotion that
 * happened two seconds into a heavy wave; they absolutely notice quality
 * flickering up and down every four seconds because the controller sits right
 * on the threshold.
 */

const TARGET_FPS = 60;
const BUDGET_MS = 1000 / TARGET_FPS;   // 16.67ms

export const PERF = {
  targetFps: TARGET_FPS,
  budgetMs: BUDGET_MS,

  /** Frames retained for percentiles: 5 seconds at 60fps. Long enough that one
   *  bad frame can't move p95, short enough to react inside a single wave. */
  window: 300,
  /** Percentile + HUD text refresh rate. Sorting 300 floats 60×/s is silly. */
  sampleHz: 5,
  /** Frames longer than this are alt-tab, a breakpoint, or the OS descheduling
   *  us. Counting them would demote quality for something we didn't cause. */
  spikeMs: 250,
  /** Shader compile, texture upload and the first GC all land here. Measuring
   *  during it is how you end up permanently at 'low' on a 4090. */
  warmupSec: 3.0,

  budget: {
    draws: 150,
    triangles: 400_000,
    /** The contract's reference frame: "60fps at 1080p". Everything in this
     *  game's frame is fill-dominated — draws and triangles barely move the
     *  frametime, and the canvas pixel count moves it almost linearly — so the
     *  pixel budget is the one the HUD has to show next to the other two. */
    pixels: 1920 * 1080,
  },

  adaptive: {
    /** p95 above this is a player-visible stutter, not noise. ~51fps. */
    demoteP95: 19.5,
    demoteFor: 2.0,

    /** Falling apart badly enough that a visible quality pop is the lesser
     *  evil: the typical frame is late AND the tail is catastrophic.
     *
     *  Measured on the *short* window, not the 5-second percentiles. A median
     *  over 300 frames cannot move until 150 of them are bad, and at 45ms a
     *  frame that is 6.8 seconds of wall clock — so keying the emergency path
     *  off p50 made it fire a full second *later* than the ordinary demotion it
     *  is supposed to pre-empt. Off the 24-frame window it lands in ~1.4s. */
    emergencyMean: 22.0,
    emergencyPeak: 38.0,
    emergencyFor: 0.7,
    /** Frames needed in the short window before the emergency test is trusted. */
    minFastSamples: 20,

    /** Promotion needs real headroom, not "just barely made it" — the next tier
     *  up costs more, so passing at exactly 16.6ms guarantees a demotion.
     *
     *  This test only works on an *uncapped* frame stream. Behind vsync every
     *  frame is quantised to a multiple of the refresh interval, so a machine
     *  with 3ms of work to do and one with 15ms both report p95 = 16.67ms and
     *  neither can ever clear a 12ms bar. Using this alone means the first
     *  hitch of a session pins the player at `low` forever — which is exactly
     *  what it did. Hence the second, vsync-aware test below. */
    promoteP95: 12.0,
    promoteP99: 17.5,

    /** Vsync-locked evidence of headroom: the frame stream is pinned to the
     *  refresh interval and *nothing is being missed*. A machine that were near
     *  its limit would show dropped frames as whole-interval doubles in p99 and
     *  as hitches, because that is the only way a missed frame can present
     *  behind vsync. Zero of both, sustained, is as much headroom as this
     *  display will ever let us observe. */
    promoteLockedP95: BUDGET_MS * 1.05,
    promoteLockedP99: BUDGET_MS * 1.22,
    promoteBaseSec: 10.0,
    promoteMaxSec: 60.0,

    /** Measured headroom, when `GpuTimer` can supply it.
     *
     *  The locked test above is inference: "the stream is pinned and nothing is
     *  being missed, so there is probably room." It cannot distinguish a machine
     *  with 13ms to spare from one sitting exactly on the boundary of the next
     *  tier, which is precisely the machine that must not be promoted. A GPU
     *  timer query answers it outright — GPU nanoseconds are not quantised by
     *  vsync — so wherever the extension exists this replaces the inference with
     *  arithmetic: real GPU p95 plus attributed CPU must fit inside this
     *  fraction of the budget, leaving the rest as the margin the next tier will
     *  eat. 0.62 of 16.67ms is 10.3ms of work, i.e. a ~60% step up must still
     *  land inside budget. */
    promoteWorkFrac: 0.62,
    /** Sustained *measured* work above this fraction of budget is over-spending
     *  even if vsync is hiding it — used to abandon a promotion watch early. */
    workOverFrac: 0.94,
    /** GPU samples needed before the measured test is trusted at all. */
    minGpuSamples: 60,

    /** A tier change rebuilds render targets and recompiles shaders; the frames
     *  right after are garbage data. Ignore them or the controller reacts to
     *  its own switch. */
    cooldownSec: 3.0,

    /** How long we tolerate bad frames while combat is hot before conceding
     *  that there is no lull coming and popping anyway. */
    lullGraceSec: 6.0,

    /** After this many demotions from a tier, stop offering it. The machine has
     *  told us three times; believe it. */
    maxDemotionsPerTier: 3,

    /** Minimum samples before any decision. */
    minSamples: 90,

    /** How long after a demotion settles before we judge whether it worked.
     *  Long enough for a full percentile window to refill. */
    verifySec: 5.0,
    /** A step down must buy at least this fraction of p95 back. Anything less
     *  and we paid in pixels for nothing — the bottleneck was elsewhere. */
    verifyGain: 0.08,
    /** How long a tier stays marked "stepping down from here does not help".
     *  Long enough that we don't re-test every few seconds, short enough that a
     *  genuinely changed workload gets re-evaluated. */
    futileSec: 45.0,
    /** Ceiling on that escalation — ten minutes is "effectively never" inside a
     *  session, while still letting a genuinely changed workload be re-tested. */
    futileMaxSec: 600.0,

    /** Uninterrupted stable seconds that forgive one recorded demotion. A
     *  machine that stopped struggling (background tab closed, thermals
     *  recovered) should not be judged forever by its worst minute. */
    strikeDecaySec: 180.0,
  },

  lod: {
    /** Metres. Inside near: full rate. Inside mid: half rate. Beyond: third. */
    nearDist: 11,
    midDist: 20,
    midInterval: 2,
    farInterval: 3,
    culledInterval: 4,

    /** Frustum slack in metres. Covers two things: `perf` runs before the
     *  camera's lateUpdate so the frustum is one frame stale, and a hidden
     *  monster stops casting the shadow it was throwing into frame — the sun
     *  sits at ~34°, so a 3m creature's shadow reaches ~4.5m. */
    cullMargin: 5.0,
    /** Consecutive offscreen frames before hiding. Kills edge-of-screen
     *  flicker when the camera whips. Un-hiding is always immediate. */
    cullFrames: 8,

    /** LightRig fits its shadow box to an 18m half-extent around the player,
     *  so past this a caster contributes literally nothing. */
    shadowDist: 19,
  },

  hash: {
    /** Monsters are 0.4–1.6m radius and neighbour queries run at 2–4m, so a
     *  2.5m cell keeps most queries to a 3×3 block with few empty visits. */
    cellSize: 2.5,
    /** Half-extent of the hashed area: arena radius plus knockback overshoot. */
    extent: 30,
    capacity: 256,
  },

  overlay: {
    graphW: 232,
    graphH: 46,
    graphSpanMs: 40,   // vertical scale ceiling
  },
};
