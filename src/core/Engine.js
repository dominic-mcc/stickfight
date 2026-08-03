import * as THREE from 'three';
import { EventBus } from './EventBus.js';
import { Input } from './Input.js';
import { Assets, MANIFEST } from './Assets.js';
import { Config } from './Config.js';
import { Random } from './Random.js';
import { EV } from './events.js';
import { SYSTEM_ORDER, UPDATE_ORDER, FIXED_ORDER, LATE_ORDER } from './systemOrder.js';

const FIXED_DT = 1 / 60;
const MAX_FRAME_DT = 0.1;   // a 100ms+ frame (tab switch, GC) must not teleport the sim
const MAX_FIXED_STEPS = 5;  // never spiral: drop sim time rather than freeze the page

/**
 * Owns the clock, the subsystem registry, and the run loop.
 *
 * Simulation runs on a fixed 60Hz step so collision and combat timing are
 * frame-rate independent; presentation runs per-frame. `timeScale` drives
 * hitstop — combat requests a freeze and everything downstream slows together,
 * which is why hitstop reads as one deliberate punch instead of a stutter.
 */
export class Engine {
  systems = new Map();
  #order = [];
  #accum = 0;
  #last = 0;
  #raf = 0;
  #running = false;
  #hitstopRemaining = 0;

  clock = { elapsed: 0, dt: 0, frame: 0, timeScale: 1, unscaledDt: 0 };

  constructor(canvas) {
    this.canvas = canvas;
    this.events = new EventBus();
    this.input = new Input();
    this.assets = new Assets(this.events);
    this.rng = new Random(1337);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(Config.camera.fov, 1, 0.1, 300);
    this.renderer = null;

    this.ctx = {
      scene: this.scene,
      camera: this.camera,
      renderer: null,        // populated once rendering.init resolves
      engine: this,
      canvas,
      clock: this.clock,
      input: this.input,
      events: this.events,
      assets: this.assets,
      config: Config,
      rng: this.rng,
      get: (name) => this.systems.get(name),
    };

    this.input.attach(canvas, this.events);

    // Combat asks for freeze-frames; the engine is the only thing that may
    // actually touch timeScale, so requests can't fight each other.
    this.events.on(EV.HITSTOP, ({ duration }) => {
      this.#hitstopRemaining = Math.max(this.#hitstopRemaining, duration);
    });

    addEventListener('resize', () => this.#resize());
    document.addEventListener('visibilitychange', () => {
      // Coming back from a hidden tab, drop the accumulated gap entirely.
      if (!document.hidden) this.#last = performance.now();
    });
  }

  /** Register a subsystem under a key from SYSTEM_ORDER. */
  use(key, system) {
    this.systems.set(key, system);
    return this;
  }

  async init() {
    // rendering must init first: it creates the WebGLRenderer that asset
    // loading needs for anisotropy caps and that everything else draws into.
    const renderSys = this.systems.get('render');
    if (renderSys) {
      await renderSys.init(this.ctx);
      this.renderer = renderSys.renderer;
      this.ctx.renderer = this.renderer;
    }

    await this.assets.loadAll(MANIFEST, this.renderer);

    for (const key of SYSTEM_ORDER) {
      if (key === 'render') continue;
      const s = this.systems.get(key);
      if (s?.init) await s.init(this.ctx);
    }

    this.#order = {
      update: UPDATE_ORDER.map((k) => this.systems.get(k)).filter((s) => s?.update),
      fixed: FIXED_ORDER.map((k) => this.systems.get(k)).filter((s) => s?.fixedUpdate),
      late: LATE_ORDER.map((k) => this.systems.get(k)).filter((s) => s?.lateUpdate),
    };

    this.#resize();
    this.events.emit(EV.READY);
    return this;
  }

  start() {
    if (this.#running) return;
    this.#running = true;
    this.#last = performance.now();
    const tick = (now) => {
      this.#raf = requestAnimationFrame(tick);
      this.#frame(now);
    };
    this.#raf = requestAnimationFrame(tick);
  }

  stop() {
    this.#running = false;
    cancelAnimationFrame(this.#raf);
  }

  #frame(now) {
    const raw = (now - this.#last) / 1000;
    this.#last = now;
    const unscaled = Math.min(raw, MAX_FRAME_DT);

    // Hitstop burns real time, so a freeze always lasts the same wall-clock
    // duration regardless of framerate.
    let scale = 1;
    if (this.#hitstopRemaining > 0) {
      this.#hitstopRemaining -= unscaled;
      // not a hard zero: a sliver of motion keeps the freeze from looking like a crash
      scale = 0.035;
    }
    this.clock.timeScale = scale;
    this.clock.unscaledDt = unscaled;

    const dt = unscaled * scale;
    this.clock.dt = dt;
    this.clock.elapsed += dt;
    this.clock.frame++;

    this.input.update(unscaled);

    this.#accum += dt;
    let steps = 0;
    while (this.#accum >= FIXED_DT && steps < MAX_FIXED_STEPS) {
      for (const s of this.#order.fixed) s.fixedUpdate(FIXED_DT, this.ctx);
      this.#accum -= FIXED_DT;
      steps++;
    }
    if (steps === MAX_FIXED_STEPS) this.#accum = 0;  // shed the backlog, don't spiral

    for (const s of this.#order.update) s.update(dt, this.ctx);
    for (const s of this.#order.late) s.lateUpdate(dt, this.ctx);

    this.systems.get('render')?.render(dt, this.ctx);
    this.input.endFrame();
  }

  #resize() {
    const w = innerWidth, h = innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.systems.get('render')?.resize?.(w, h);
  }

  dispose() {
    this.stop();
    for (const s of this.systems.values()) s.dispose?.();
    this.events.clear();
  }
}
