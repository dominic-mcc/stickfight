import { MANIFEST } from '../core/Assets.js';
import { h, clamp01, damp, easeOutCubic, setText, setVar } from './dom.js';

/**
 * Boot screen.
 *
 * The awkward truth this works around: `Engine.init()` loads every asset
 * *before* it calls `ui.init()`, so by the time the UI could subscribe to
 * `EV.LOAD_PROGRESS` the events have already been and gone. Mounting from the
 * UISystem constructor gets the screen up in time (no flash of raw canvas), and
 * real progress comes from `PerformanceObserver` with `buffered: true`, which
 * replays resource timings that completed before we started watching.
 *
 * `EV.LOAD_PROGRESS` is still wired up and always wins when it fires — if the
 * engine ever streams assets later, this screen already handles it. The two
 * sources are combined with `max()` so neither can make the bar run backwards.
 */

// Rough relative cost per asset type, so the bar tracks perceived time rather
// than file count — the 3MB rig must not be worth the same as a 2KB json.
const WEIGHT = { gltf: 5, tex: 3, json: 0.5 };

// Assets are only ~86% of the wait; the rest is shader compilation and system
// init, which nothing reports on. Holding that back means the bar never sits
// pinned at 100% while the screen is still frozen.
const ASSET_SHARE = 0.86;

const TIPS = [
  'Hold <b>SHIFT</b> to sprint. The stick does not get tired. You might.',
  'Dodging through an attack at the last moment is a <b>perfect dodge</b>. Show off.',
  'Chain hits without pausing to climb the rank ladder: <b>D &rarr; C &rarr; B &rarr; A &rarr; S</b>.',
  'Heavy attacks cost time and buy knockback. Read the room.',
  'Monsters telegraph before they commit. Watch the wind-up, not the monster.',
  'The stick is structurally a stick. It has never once complained.',
];

export class LoadingScreen {
  #root;
  #bar; #pct; #lbl; #tip;
  #po = null;
  #seen = new Set();
  #totalW = 0;
  #doneW = 0;
  #assetT = 0;      // 0..1 from real signals
  #target = 0;      // combined target
  #shown = 0;       // smoothed, what the bar draws
  #ready = false;
  #tail = 0;        // post-asset creep while shaders compile
  #tipT = 0;
  #tipI = 0;
  #done = false;
  #fading = 0;

  constructor(parent) {
    this.#root = h(`
      <div class="load">
        <div class="load-box">
          <div class="load-t stk" data-text="STICK FIGHT">STICK <em>FIGHT</em></div>
          <div class="load-sub cap">a very serious game about a very silly stick</div>
          <div class="load-track"><div class="load-bar"></div></div>
          <div class="load-row">
            <span class="load-lbl cap">booting</span>
            <span class="load-pct">0%</span>
          </div>
          <p class="load-tip"></p>
        </div>
        <div class="credit">
          <div class="credit-by cap">created by <b>Noureddine Haouari</b></div>
          <div class="credit-link cap">learn more about AI through <b>GPT4AR.com</b></div>
        </div>
      </div>`);
    parent.appendChild(this.#root);

    this.#bar = this.#root.querySelector('.load-bar');
    this.#pct = this.#root.querySelector('.load-pct');
    this.#lbl = this.#root.querySelector('.load-lbl');
    this.#tip = this.#root.querySelector('.load-tip');
    this.#tip.innerHTML = TIPS[0];

    for (const spec of Object.values(MANIFEST)) this.#totalW += WEIGHT[spec.type] ?? 1;
    this.#watchNetwork();
  }

  /** Wired to EV.LOAD_PROGRESS — authoritative whenever it actually fires. */
  setProgress(loaded, total, label) {
    if (total > 0) this.#assetT = Math.max(this.#assetT, clamp01(loaded / total));
    if (label) setText(this.#lbl, String(label));
  }

  finish() { this.#ready = true; }

  get finished() { return this.#done; }

  #watchNetwork() {
    if (typeof PerformanceObserver === 'undefined') return;
    try {
      this.#po = new PerformanceObserver((list) => {
        const entries = list.getEntries();
        for (let i = 0; i < entries.length; i++) this.#onResource(entries[i].name);
      });
      this.#po.observe({ type: 'resource', buffered: true });
    } catch {
      // Safari private mode and old Firefox: fall back to the timed creep,
      // which still moves and still finishes on READY.
      this.#po = null;
    }
  }

  #onResource(url) {
    for (const [key, spec] of Object.entries(MANIFEST)) {
      if (this.#seen.has(key)) continue;
      if (!url.endsWith(spec.url)) continue;
      this.#seen.add(key);
      this.#doneW += WEIGHT[spec.type] ?? 1;
      this.#assetT = Math.max(this.#assetT, clamp01(this.#doneW / this.#totalW));
      break;
    }
    this.#refreshLabel();
  }

  /** Show the next thing still in flight; only fall back to "ready" at the end. */
  #refreshLabel() {
    for (const [key, spec] of Object.entries(MANIFEST)) {
      if (this.#seen.has(key)) continue;
      setText(this.#lbl, spec.label ?? key);
      return;
    }
    setText(this.#lbl, this.#ready ? 'ready' : 'compiling shaders');
  }

  /** Driven with unscaled dt — the boot screen predates the game clock. */
  update(dt) {
    if (this.#done) return;

    // Once assets are in, creep through the shader-compile tail on a decaying
    // curve. It never reaches the reserved share, so it can't lie about being
    // finished, but it also never looks hung.
    if (this.#assetT >= 0.999 && !this.#ready) {
      this.#tail = Math.min(1, this.#tail + dt * 0.42);
      this.#refreshLabel();
    }
    const tail = easeOutCubic(this.#tail) * (1 - ASSET_SHARE) * 0.72;
    this.#target = this.#ready ? 1 : Math.max(this.#target, this.#assetT * ASSET_SHARE + tail);

    // Springy catch-up: a bar that snaps looks like a progress lie, a bar that
    // eases in looks like work happening.
    this.#shown = damp(this.#shown, this.#target, this.#ready ? 14 : 6.5, dt);
    if (this.#target - this.#shown < 0.004) this.#shown = this.#target;

    setVar(this.#bar, '--p', this.#shown, 0.004);
    setText(this.#pct, `${Math.round(this.#shown * 100)}%`);

    this.#tipT += dt;
    if (this.#tipT > 5.5) {
      this.#tipT = 0;
      this.#tipI = (this.#tipI + 1) % TIPS.length;
      this.#tip.animate(
        [{ opacity: 1 }, { opacity: 0, offset: 0.35 }, { opacity: 0, offset: 0.45 }, { opacity: 1 }],
        { duration: 900, easing: 'ease-in-out' }
      );
      setTimeout(() => { this.#tip.innerHTML = TIPS[this.#tipI]; }, 340);
    }

    if (this.#ready && this.#shown > 0.995) {
      this.#fading += dt;
      // Beat of held "100%" before the wipe — an instant cut reads as a bug.
      if (this.#fading > 0.28 && !this.#root.classList.contains('out')) {
        setText(this.#lbl, 'ready');
        this.#root.classList.add('out');
      }
      if (this.#fading > 1.0) this.dispose();
    }
  }

  dispose() {
    if (this.#done) return;
    this.#done = true;
    this.#po?.disconnect();
    this.#po = null;
    this.#root.remove();
  }
}
