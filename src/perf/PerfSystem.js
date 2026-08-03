import { EV } from '../core/events.js';
import { PERF } from './perfConfig.js';
import { FrameStats } from './FrameStats.js';
import { SpatialHash } from './SpatialHash.js';
import { MonsterLOD, sphereVisible } from './Culling.js';
import { AdaptiveQuality, QUALITY_TIER_ORDER as TIER_NAMES } from './AdaptiveQuality.js';
import { PerfOverlay } from './PerfOverlay.js';
import { probeCapabilities, chooseInitialTier } from './Capabilities.js';
import { DrawCallAudit } from './DrawCallAudit.js';
import { AllocWatch } from './AllocWatch.js';
import { SystemTiming } from './SystemTiming.js';
import { GpuTimer } from './GpuTimer.js';

const TEXTURE_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap',
  'alphaMap', 'bumpMap', 'displacementMap', 'envMap', 'lightMap', 'specularMap',
  'gradientMap', 'matcap', 'clearcoatMap', 'sheenColorMap', 'transmissionMap',
];

const HEAT_MEMORY = 1.5;      // seconds a landed hit keeps the fight "hot"
const HEAT_RADIUS = 7.0;      // a monster this close counts as engaged
const MEM_SCAN_SEC = 4.0;     // scene memory walk cadence
const AUDIT_SEC = 1.0;        // draw-call attribution cadence while the HUD is up
const HOT_STATES = { attack: 1, dodge: 1, hit: 1 };

/**
 * The performance subsystem: measure, adapt, cull, and show your work.
 *
 * Five jobs, in the order they matter:
 *
 *  1. **Measure honestly.** Rolling p50/p95/p99 over a 5-second window plus a
 *     GC-pressure proxy. An average frametime is a lie of omission — it hides
 *     precisely the hitches a player feels.
 *  2. **Protect the budget.** When p95 slips for a sustained period, step the
 *     render tier down (`AdaptiveQuality`), preferring a lull so the switch
 *     never pops mid-swing, with enough hysteresis that it cannot oscillate.
 *  3. **Spend less.** Frustum culling with hysteresis, shadow-caster culling
 *     against the shadow box's real extent, and a staggered per-monster tick
 *     budget so distant creatures cost a fraction of near ones.
 *  4. **Say whose fault it is.** In a ten-author project "154 draw calls" is
 *     not a finding; "154 draw calls, 73 of them from `ai` across 59 separate
 *     monster meshes" is. `DrawCallAudit` attributes every draw — main pass,
 *     shadow pass and post quad — to the subsystem that issued it, and
 *     `SystemTiming` does the same for milliseconds. Both feed the F3 panel.
 *
 *  5. **Share structure.** One uniform-grid spatial hash, rebuilt once per
 *     frame, so `ai` and `combat` can stop doing O(n²) proximity scans.
 *
 * Nothing here degrades a machine that is coping. The default experience is the
 * good one; this only intervenes when the frames say it must.
 */
export class PerfSystem {
  static name = 'perf';

  /** Uniform grid over live monsters. `ctx.get('perf').spatialHash` */
  spatialHash = new SpatialHash();

  /** Flat snapshot for the UI. Mutated in place — never reallocated. */
  stats = {
    fps: 60, p50: 16.7, p95: 16.7, p99: 16.7, mean: 16.7, min: 0, max: 0,
    hitches: 0, overBudget: 0, spikes: 0, budgetMs: PERF.budgetMs,
    draws: 0, triangles: 0, programs: 0, geometries: 0, textures: 0,
    drawBudget: PERF.budget.draws, triangleBudget: PERF.budget.triangles,
    geometryMB: 0, textureMB: 0,
    // Fill: the budget this game actually spends. Measured, not assumed —
    // `renderScale` is what the quality tier really changes.
    pixels: 0, pixelW: 0, pixelH: 0, renderScale: 1, pixelBudget: PERF.budget.pixels,
    heapMB: 0, heapLimitMB: 0, allocMBps: 0, gcPerMin: 0,
    monsters: 0, monstersAlive: 0, monstersCulled: 0, monstersNear: 0, monstersFar: 0,
    particles: 0,
    quality: 'high', qualityStatus: 'watching', qualityChanges: 0, qualityWhy: '',
    gpu: '', api: '', gpuClass: '',
    cpuMs: 0, restMs: 0,
    gpuMs: 0, gpuP95: 0, gpuTimed: false, gpuNote: '', workMs: 0, headroomPct: 0,
    hot: false,
  };

  frameStats = new FrameStats();
  lod = new MonsterLOD();
  overlay = new PerfOverlay();
  audit = new DrawCallAudit();
  alloc = new AllocWatch();
  timing = new SystemTiming();
  gpuTimer = new GpuTimer();
  caps = null;

  /** Reused every frame — the controller must not be handed a fresh object 60×/s. */
  #work = { valid: false, gpuP95: 0, gpuMs: 0, cpuMs: 0 };

  #ctx = null;
  #adaptive = null;
  #unsubs = [];
  #onKey = null;
  #restoreAutoReset = null;

  #lastNow = 0;
  #time = 0;            // real (unscaled) seconds since init
  #sampleAcc = 0;
  #memAcc = MEM_SCAN_SEC;
  #lastHeatAt = -1e9;
  #markFrame = false;
  #userTier = 'auto';

  #auditAcc = 0;
  #geoSet = new Set();
  #texSet = new Set();
  #geoBytes = 0;
  #texBytes = 0;
  #visit = null;
  #scratch = [];        // query scratch for neighbours(), reused

  async init(ctx) {
    this.#ctx = ctx;
    this.#visit = (o) => this.#measureObject(o);

    // --- capability probe: be right on frame one -----------------------------
    this.caps = probeCapabilities(ctx.renderer);
    const render = ctx.get('render');
    const current = render?.getQuality?.() ?? 'high';
    const pick = chooseInitialTier(this.caps, current);

    this.stats.gpu = this.caps.gpu;
    this.stats.api = this.caps.api;
    this.stats.gpuClass = this.caps.class;

    this.#adaptive = new AdaptiveQuality((tier, reason) => this.#applyQuality(tier, reason));
    this.#adaptive.tier = current;
    if (pick.ceiling) this.#adaptive.ceiling = pick.ceiling;

    // 'auto' means the player has not pinned a tier, so the watchdog may act.
    // An explicit tier in Config is an instruction, not a suggestion.
    // `?quality=high` pins it from the URL, which is what capture tooling and
    // A/B comparisons need: a screenshot pass must not silently be judging a
    // tier the watchdog stepped down to because the machine was busy elsewhere.
    const urlTier = new URLSearchParams(location.search).get('quality');
    this.#userTier = (urlTier && TIER_NAMES.includes(urlTier) ? urlTier : null)
      ?? ctx.config?.render?.quality ?? 'auto';
    this.#adaptive.enabled = this.#userTier === 'auto';
    if (!this.#adaptive.enabled) this.#adaptive.set(this.#userTier, 'pinned');

    if (this.#adaptive.enabled && pick.tier !== current) {
      this.#adaptive.set(pick.tier, pick.reason);
    } else {
      // Still publish the effective tier so VFX scales its particle caps.
      this.#applyQuality(this.#adaptive.tier, pick.reason);
    }

    // --- renderer.info accounting -------------------------------------------
    // The post stack calls renderer.render() several times a frame, and each
    // call resets the counters when autoReset is on — so anything read from
    // outside would only ever see the last fullscreen pass (1 draw, 2 tris).
    // Take ownership of the reset instead, once per frame, and the numbers
    // describe the whole frame including post.
    const info = ctx.renderer?.info;
    if (info) {
      const prev = info.autoReset;
      info.autoReset = false;
      this.#restoreAutoReset = () => { info.autoReset = prev; };
    }

    // --- real GPU time -------------------------------------------------------
    // Everything else here measures wall clock, which behind vsync cannot tell a
    // machine with 12ms to spare from one with none. A timer query can, and that
    // is what the promotion test needs to stop being guesswork.
    if (this.gpuTimer.init(ctx.renderer)) this.gpuTimer.attach(render);
    this.stats.gpuNote = this.gpuTimer.reason;

    // --- combat heat: never pop quality mid-swing ---------------------------
    const ev = ctx.events;
    const heat = () => { this.#lastHeatAt = this.#time; };
    this.#unsubs.push(ev.on(EV.HIT, heat));
    this.#unsubs.push(ev.on(EV.ATTACK, heat));
    this.#unsubs.push(ev.on(EV.KILL, heat));
    this.#unsubs.push(ev.on(EV.PLAYER_DAMAGED, heat));

    // --- overlay -------------------------------------------------------------
    this.#onKey = (e) => {
      if (e.code !== 'F3') return;
      e.preventDefault();
      this.overlay.toggle();
      // Paint immediately rather than waiting up to 200ms for the next sample —
      // a panel that fades in showing "--" reads as broken.
      this.overlay.refresh(this.stats, this.audit, this.timing);
      if (this.overlay.visible && !this.audit.pending) {
        this.#auditAcc = 0;
        this.auditDraws();
      }
    };
    addEventListener('keydown', this.#onKey);
    if (ctx.config?.debug?.showPerf) this.overlay.setVisible(true);

    // --- per-subsystem CPU attribution ---------------------------------------
    // Installed last, so it wraps everyone's already-initialised hooks. Two
    // clock reads per hook; it stays on for the life of the session because a
    // profiler you have to switch on is one you switch on after the hitch.
    this.timing.install(ctx.engine?.systems);

    if (ctx.config?.debug?.enabled) {
      console.info(
        `[perf] ${this.caps.api} · ${this.caps.gpu || 'gpu hidden'} · ${this.caps.class} · ` +
        `tier ${this.#adaptive.tier} (${pick.reason})`
      );
    }
  }

  // ---------------------------------------------------------------------------
  // frame
  // ---------------------------------------------------------------------------

  update(dt, ctx) {
    const now = performance.now();
    const frameMs = this.#lastNow > 0 ? now - this.#lastNow : 0;
    this.#lastNow = now;

    // Harvest last frame's attribution and arm the next one, before anything
    // else touches renderer.info.
    this.audit.beginFrame(ctx.renderer, ctx.scene);
    // Closes the bracket around the previous frame's rendering and opens the
    // next. `perf` runs before `render`, so one bracket = one full frame of GL.
    this.gpuTimer.frame();
    this.alloc.tick();
    // `perf` runs mid-frame, so the frame we close here is the previous one —
    // the same interval, measured one frame late, which costs nothing at 5Hz.
    this.timing.endFrame();

    if (frameMs > 0) {
      this.frameStats.push(frameMs);
      // Pushed even while hidden: toggling the overlay on should show the two
      // seconds of history that made you press F3, not an empty graph.
      this.overlay.pushFrame(frameMs, this.#markFrame);
      this.#markFrame = false;
    }

    // Real seconds: the controller must not slow down during hitstop, and a
    // 400ms alt-tab gap must not count as 400ms of "quality was fine".
    const rt = Math.min(frameMs, PERF.spikeMs) / 1000;
    this.#time += rt;

    this.#readRendererInfo(ctx);
    this.#buildHash(ctx);

    const combat = ctx.get('combat');
    const player = combat?.player ?? null;
    this.lod.update(ctx.get('ai')?.monsters, ctx.camera, player?.pos ?? null, ctx.clock.frame);

    const hot = this.#isHot(player);
    this.stats.hot = hot;

    // Percentiles, memory and HUD text at 5Hz: sorting 300 floats and writing
    // DOM every frame would make the profiler part of the problem.
    this.#sampleAcc += rt;
    const period = 1 / PERF.sampleHz;
    if (this.#sampleAcc >= period) {
      this.#sampleAcc = 0;
      this.frameStats.sample();
      this.frameStats.sampleMemory(this.#time);
      this.timing.sample(this.frameStats.p50);
      this.gpuTimer.sample(this.frameStats.p50);
      this.#memAcc += period;
      if (this.#memAcc >= MEM_SCAN_SEC) {
        this.#memAcc = 0;
        this.#scanSceneMemory(ctx.scene);
      }
      this.#publish(ctx);
      this.overlay.refresh(this.stats, this.audit, this.timing);

      // Keep the attribution fresh while the panel is up — one instrumented
      // frame every AUDIT_SEC is invisible in a profile and turns "154 draws"
      // into "154 draws, 61 of them world/props".
      this.#auditAcc += period;
      if (this.overlay.visible && this.#auditAcc >= AUDIT_SEC && !this.audit.pending) {
        this.#auditAcc = 0;
        this.audit.request(ctx.renderer, ctx.scene);
      }
    }

    const warm = this.#time > PERF.warmupSec;
    if (this.#adaptive.update(rt, this.frameStats, hot, warm, this.#workSnapshot())) {
      // Mark the exact frame on the graph so the effect of the step is visible.
      this.#markFrame = true;
      this.frameStats.reset();
    }

    this.overlay.draw(this.frameStats.p95);
  }

  /**
   * The measured-cost view handed to the quality controller. Mutated in place;
   * `valid` stays false until enough GPU samples have landed that the number
   * means something, so a driver that returns one lucky reading cannot promote
   * the player into a tier the machine can't hold.
   */
  #workSnapshot() {
    const w = this.#work;
    const g = this.gpuTimer;
    w.valid = g.supported && g.samples >= PERF.adaptive.minGpuSamples;
    w.gpuMs = g.ms;
    w.gpuP95 = g.p95;
    w.cpuMs = this.timing.cpuMs;
    return w;
  }

  #readRendererInfo(ctx) {
    const info = ctx.renderer?.info;
    if (!info) return;
    const s = this.stats;
    s.draws = info.render.calls;
    s.triangles = info.render.triangles;
    s.programs = info.programs?.length ?? 0;
    s.geometries = info.memory.geometries;
    s.textures = info.memory.textures;
    // Counters restart here; everything drawn between now and the next frame's
    // update (post stack included) accumulates into the next reading.
    info.reset();
  }

  #buildHash(ctx) {
    const monsters = ctx.get('ai')?.monsters;
    if (!monsters) { this.spatialHash.clear(); return; }
    // Corpses keep their transform but must not answer neighbour queries, or
    // the crowd steers around bodies that are already fading out.
    this.spatialHash.build(monsters, aliveOnly);
  }

  /**
   * "Would a quality pop be noticed right now?" — recent damage, a committed
   * player action, or a monster in your face all count.
   */
  #isHot(player) {
    if (this.#time - this.#lastHeatAt < HEAT_MEMORY) return true;
    if (player && HOT_STATES[player.state]) return true;
    if (player?.pos && this.spatialHash.count > 0) {
      return this.spatialHash.nearestDistSq(player.pos.x, player.pos.z, HEAT_RADIUS) < HEAT_RADIUS * HEAT_RADIUS;
    }
    return false;
  }

  #publish(ctx) {
    const s = this.stats;
    const f = this.frameStats;
    s.fps = f.fps;
    s.p50 = f.p50; s.p95 = f.p95; s.p99 = f.p99;
    s.mean = f.mean; s.min = f.min; s.max = f.max;
    s.hitches = f.hitches; s.overBudget = f.overBudget; s.spikes = f.spikes;
    s.heapMB = f.heapMB; s.heapLimitMB = f.heapLimitMB;
    s.allocMBps = f.allocMBps; s.gcPerMin = f.gcPerMin;

    s.geometryMB = this.#geoBytes / 1048576;
    s.textureMB = this.#texBytes / 1048576;

    // The drawing buffer, not the CSS size: a 1600×900 window at devicePixelRatio
    // 1.5 rasterises 3.24 million pixels, and that — not the draw count — is what
    // decides whether the frame lands.
    const canvas = ctx.renderer?.domElement;
    if (canvas) {
      s.pixelW = canvas.width;
      s.pixelH = canvas.height;
      s.pixels = canvas.width * canvas.height;
    }
    s.renderScale = ctx.renderer?.getPixelRatio?.() ?? 1;

    const ai = ctx.get('ai');
    s.monsters = ai?.monsters?.length ?? 0;
    s.monstersAlive = ai?.aliveCount ?? 0;
    s.monstersCulled = this.lod.culled;
    s.monstersNear = this.lod.near;
    s.monstersFar = this.lod.far;

    const fx = ctx.get('vfx')?.stats;
    if (fx) {
      let total = 0;
      for (const k in fx) total += fx[k] | 0;
      s.particles = total;
    }

    s.cpuMs = this.timing.cpuMs;
    s.restMs = this.timing.otherMs;

    const g = this.gpuTimer;
    s.gpuTimed = g.supported;
    s.gpuMs = g.ms;
    s.gpuP95 = g.p95;
    s.gpuNote = g.reason;
    // The number the whole subsystem exists to defend: how much of a 16.67ms
    // frame is actually spent, and how much is left. Only meaningful with a GPU
    // timer — without one, `restMs` is frametime minus CPU, which behind vsync
    // is mostly idle waiting and reads as if there were no headroom at all.
    s.workMs = g.supported ? g.p95 + this.timing.cpuMs : 0;
    s.headroomPct = s.workMs > 0
      ? Math.max(0, Math.min(100, (1 - s.workMs / PERF.budgetMs) * 100))
      : 0;

    s.quality = this.#adaptive.tier;
    s.qualityStatus = this.#adaptive.status;
    s.qualityChanges = this.#adaptive.changes;
    const lc = this.#adaptive.lastChange;
    // Why the tier is what it is, not just what it is: "medium" alone leaves
    // you wondering whether the machine is slow or someone pinned it.
    s.qualityWhy = lc.to
      ? `${lc.from} → ${lc.to} ${lc.ago < 90 ? `${lc.ago | 0}s ago` : 'earlier'} · ${lc.reason}`
      : `${this.#userTier === 'auto' ? 'chosen at boot' : 'pinned'} · ${this.caps?.class ?? ''}`;
  }

  // ---------------------------------------------------------------------------
  // quality
  // ---------------------------------------------------------------------------

  #applyQuality(tier, reason) {
    const ctx = this.#ctx;
    if (!ctx) return;
    ctx.get('render')?.setQuality?.(tier);
    // VFX reads the effective tier straight from config every time it emits, so
    // particle caps follow the tier for free. World reads it at build time.
    if (ctx.config?.render) ctx.config.render.quality = tier;
    ctx.get('world')?.setQuality?.(tier);
    this.stats.quality = tier;
    if (ctx.config?.debug?.enabled) console.info(`[perf] quality → ${tier} (${reason})`);
  }

  /** Pin a tier by hand (debug console / options menu). Disables the watchdog. */
  setQuality(tier) {
    this.#adaptive.enabled = false;
    this.#adaptive.set(tier, 'manual');
  }

  /** Hand control back to the frametime watchdog. */
  setAutoQuality() {
    this.#adaptive.enabled = true;
    this.#userTier = 'auto';
  }

  get quality() { return this.#adaptive?.tier ?? 'high'; }
  get qualityStatus() { return this.#adaptive?.describe?.() ?? ''; }

  /**
   * The quality controller itself — read-only in practice, exposed so a console
   * or a measurement harness can inspect `history`, `demotions` and the clocks
   * that decide the next step. Verifying hysteresis by watching pixels is not
   * possible; verifying it by reading the trail is.
   */
  get adaptive() { return this.#adaptive; }

  // ---------------------------------------------------------------------------
  // services for other subsystems
  // ---------------------------------------------------------------------------

  /**
   * Neighbours of a point, as indices into `spatialHash.items`.
   * Pass your own `out` array — the internal one is shared and only valid
   * until the next call.
   */
  neighbours(x, z, radius, out = this.#scratch, padByRadius = false) {
    return this.spatialHash.queryCircle(x, z, radius, out, padByRadius);
  }

  /** Allocation-free neighbour iteration; safe inside fixedUpdate. */
  forEachNear(x, z, radius, fn, arg) {
    return this.spatialHash.forEachInRadius(x, z, radius, fn, arg);
  }

  /** Frustum test against the padded frustum this subsystem already built. */
  isSphereVisible(x, y, z, r) {
    return sphereVisible(this.lod.frustum, x, y, z, r);
  }

  /** True when `object` overlaps the padded frustum. Uses its bounding sphere. */
  isObjectVisible(object, radius = 1) {
    if (!object) return false;
    const p = object.position;
    return sphereVisible(this.lod.frustum, p.x, p.y, p.z, radius);
  }

  /**
   * Whether an entity should run its expensive per-frame work this frame.
   * Honour it in `ai`/`anim` and scale your dt by `entity.tickInterval`.
   */
  shouldTick(entity) {
    return entity?.tickThisFrame !== false;
  }

  /** Show/hide the overlay from code (options menu, screenshot tooling). */
  setOverlay(on) { this.overlay.setVisible(on); }

  // ---------------------------------------------------------------------------
  // diagnostics
  // ---------------------------------------------------------------------------

  /**
   * Attribute the next frame's draw calls to the subsystem that issued them.
   * `await game.get('perf').auditDraws()` in the console, or `printDraws()`.
   */
  auditDraws() {
    const ctx = this.#ctx;
    if (!ctx?.renderer) return Promise.resolve(null);
    return this.audit.request(ctx.renderer, ctx.scene);
  }

  async printDraws() {
    await this.auditDraws();
    console.info(this.audit.format());
    return this.audit.last;
  }

  /** Wrap every system's update hooks and attribute heap growth to each. */
  watchAllocations(on = true) {
    if (!on) { this.alloc.remove(); return false; }
    const ok = this.alloc.install(this.#ctx?.engine?.systems);
    if (!ok) console.warn('[perf] allocation watch unavailable (needs Chrome)');
    return ok;
  }

  allocReport() {
    console.info(this.alloc.format());
    return this.alloc.report();
  }

  /** Everything at once: budgets, attribution, CPU split. `perf.report()`. */
  async report() {
    await this.auditDraws();
    const s = this.stats;
    console.info(
      `[perf] ${s.fps.toFixed(0)}fps · p50 ${s.p50.toFixed(1)} p95 ${s.p95.toFixed(1)} p99 ${s.p99.toFixed(1)}ms · ` +
      `tier ${s.quality} (${s.qualityStatus})`
    );
    console.info(s.gpuTimed
      ? `[perf] measured work ${s.workMs.toFixed(2)}ms of ${PERF.budgetMs.toFixed(2)}ms ` +
        `(gpu p95 ${s.gpuP95.toFixed(2)} + cpu ${s.cpuMs.toFixed(2)}) — ${s.headroomPct.toFixed(0)}% headroom`
      : `[perf] no GPU timer (${s.gpuNote}) — headroom is inferred from frametime only`);
    console.info(this.timing.format());
    console.info(this.audit.format());
    return { stats: s, draws: this.audit.last, timing: this.timing.ranked.map(t => ({ name: t.name, ms: t.ms })) };
  }

  // ---------------------------------------------------------------------------
  // scene memory estimate
  // ---------------------------------------------------------------------------

  /**
   * three reports *counts* of geometries and textures, never bytes, which is
   * the number that actually matters on a 2GB integrated part. Walking the
   * scene for real sizes costs a few hundred property reads; at once every four
   * seconds that is free, and it is the difference between "142 textures" and
   * "142 textures, 780MB" — only one of those tells you what is wrong.
   */
  #scanSceneMemory(scene) {
    if (!scene) return;
    this.#geoSet.clear();
    this.#texSet.clear();
    this.#geoBytes = 0;
    this.#texBytes = 0;
    scene.traverse(this.#visit);
  }

  #measureObject(o) {
    const g = o.geometry;
    if (g && !this.#geoSet.has(g)) {
      this.#geoSet.add(g);
      for (const key in g.attributes) {
        const a = g.attributes[key];
        if (a?.array) this.#geoBytes += a.array.byteLength;
      }
      if (g.index?.array) this.#geoBytes += g.index.array.byteLength;
    }

    const m = o.material;
    if (!m) return;
    if (Array.isArray(m)) for (let i = 0; i < m.length; i++) this.#measureMaterial(m[i]);
    else this.#measureMaterial(m);
  }

  #measureMaterial(mat) {
    if (!mat) return;
    for (let i = 0; i < TEXTURE_SLOTS.length; i++) this.#measureTexture(mat[TEXTURE_SLOTS[i]]);
    // Custom stylized shaders keep their maps in uniforms, not named slots.
    const u = mat.uniforms;
    if (u) for (const key in u) this.#measureTexture(u[key]?.value);
  }

  #measureTexture(t) {
    if (!t?.isTexture || this.#texSet.has(t)) return;
    this.#texSet.add(t);
    const img = t.image ?? t.source?.data;
    const w = img?.width ?? 0;
    const h = img?.height ?? 0;
    if (!w || !h) return;
    // RGBA8 plus the mip chain's extra third. Compressed formats read smaller
    // than this; nothing in this project uses them, and over-reporting is the
    // safer direction for a budget display.
    const mips = t.generateMipmaps === false ? 1 : 4 / 3;
    this.#texBytes += w * h * 4 * mips * (t.isCubeTexture ? 6 : 1);
  }

  // ---------------------------------------------------------------------------

  dispose() {
    for (const un of this.#unsubs) un();
    this.#unsubs.length = 0;
    if (this.#onKey) removeEventListener('keydown', this.#onKey);
    this.#onKey = null;
    this.#restoreAutoReset?.();
    this.#restoreAutoReset = null;
    this.gpuTimer.dispose();
    this.lod.restore(this.#ctx?.get('ai')?.monsters);
    this.audit.dispose();
    this.alloc.remove();
    this.timing.remove();
    this.overlay.dispose();
    this.spatialHash.clear();
    this.#geoSet.clear();
    this.#texSet.clear();
    this.#ctx = null;
  }
}

function aliveOnly(m) { return m?.alive === true; }
