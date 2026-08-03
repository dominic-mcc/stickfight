import { PERF } from './perfConfig.js';

/**
 * The perf HUD.
 *
 * A profiler overlay is a UI problem, not a data problem — the numbers are
 * useless if you have to read a paragraph of monospace to find the one that
 * moved. The layout is therefore a hierarchy of questions, in the order you
 * actually ask them:
 *
 *  1. *Am I dropping frames?* — one large fps figure, a status dot, and the
 *     frame graph, because the shape of the last two seconds carries
 *     information no single number can.
 *  2. *Where is the time going?* — a stacked CPU bar split by subsystem, with
 *     the unattributed remainder (GPU + browser) as the last segment. This is
 *     the difference between "24ms" and "24ms, 9 of them in `ai`".
 *  3. *Am I over budget, and whose fault is it?* — draw calls and triangles as
 *     meters against their limit, then the live draw-call attribution beneath
 *     them, so "154 / 150" comes with the name of the subsystem to go and see.
 *  4. *What is the system doing about it?* — the quality tier, why, and what it
 *     is waiting for.
 *
 * A verdict line at the bottom states the single most likely problem in words,
 * because the whole point of a diagnostic surface is to end the guessing.
 *
 * Text is rewritten at 5Hz and only where the string actually changed; the
 * canvas graph is the only thing touched every frame.
 */

const W = 292;

const CSS = `
.pf{position:fixed;top:14px;left:14px;z-index:40;width:${W}px;padding:12px 13px 11px;
  border-radius:12px;pointer-events:none;
  font:400 11px/1.35 ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;
  font-variant-numeric:tabular-nums;letter-spacing:.01em;color:#e9e7f2;
  background:linear-gradient(180deg,rgba(21,19,32,.88),rgba(11,10,19,.93));
  border:1px solid rgba(255,255,255,.09);
  box-shadow:0 14px 40px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.06);
  backdrop-filter:blur(10px) saturate(1.15);-webkit-backdrop-filter:blur(10px) saturate(1.15);
  opacity:0;transform:translateY(-6px) scale(.985);
  transition:opacity .16s ease,transform .22s cubic-bezier(.2,.9,.25,1)}
.pf.on{opacity:1;transform:none}

.pf-head{display:flex;align-items:baseline;gap:7px;margin-bottom:8px}
.pf-dot{width:7px;height:7px;border-radius:50%;background:#58e08f;align-self:center;
  box-shadow:0 0 9px currentColor;color:#58e08f;transition:background .2s,color .2s}
.pf-fps{font-size:25px;font-weight:600;line-height:1;letter-spacing:-.025em}
.pf-unit{font-size:9px;color:#8b87a0;text-transform:uppercase;letter-spacing:.12em;margin-left:-2px}
.pf-pcts{margin-left:auto;display:flex;gap:10px;text-align:right}
.pf-pcts div{display:flex;flex-direction:column;align-items:flex-end;line-height:1.15}
.pf-pcts b{font-weight:600;font-size:11px}
.pf-pcts i{font-style:normal;font-size:8px;color:#7d7994;letter-spacing:.09em;text-transform:uppercase}

.pf-graph{display:block;width:${PERF.overlay.graphW}px;height:${PERF.overlay.graphH}px;
  border-radius:5px;background:rgba(0,0,0,.32);margin:0 auto 10px}

.pf-sec{font-size:8.5px;letter-spacing:.15em;text-transform:uppercase;color:#7b7793;
  display:flex;justify-content:space-between;align-items:baseline;margin:0 0 5px}
.pf-sec s{text-decoration:none;color:#b4b0c8;font-size:9.5px;letter-spacing:.02em;
  text-transform:none;font-weight:500}

.pf-stack{display:flex;height:7px;border-radius:4px;overflow:hidden;
  background:rgba(255,255,255,.06);margin-bottom:6px}
/* Named segments keep a 3px floor so a 0.1ms system still registers as a
   colour rather than a sub-pixel nothing; the remainder is flex:1 so the bar
   always adds up exactly regardless of those floors. */
.pf-stack i{display:block;height:100%;transition:width .2s ease;min-width:3px}
.pf-stack i.rest{flex:1 1 auto;min-width:0}
.pf-keys{display:flex;flex-wrap:wrap;gap:2px 10px;margin-bottom:10px;font-size:9.5px}
.pf-keys span{display:inline-flex;align-items:center;gap:4px;color:#b9b5cc}
.pf-keys span u{width:6px;height:6px;border-radius:2px;text-decoration:none;flex:0 0 auto}
.pf-keys span b{font-weight:600;color:#efedf6}

.pf-meter{margin-bottom:8px}
.pf-meter .r{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:3px}
/* Both halves stay on one line, always: a label that wraps under its own value
   turns a scannable column of meters into a ragged paragraph. */
.pf-meter .l{font-size:8.5px;letter-spacing:.14em;text-transform:uppercase;color:#8b87a0;
  white-space:nowrap;flex:0 0 auto}
.pf-meter .v{font-size:10.5px;font-weight:600;white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis;text-align:right}
.pf-meter .l s{text-decoration:none;color:#615d78;letter-spacing:.04em;text-transform:none;font-size:9px}
.pf-bar{height:3px;border-radius:2px;background:rgba(255,255,255,.08);overflow:hidden;position:relative}
.pf-bar>i{display:block;height:100%;width:0;border-radius:2px;background:#58e08f;
  transition:width .18s ease,background .3s ease}
.pf-owners{display:flex;flex-direction:column;gap:1.5px;margin:-2px 0 9px;font-size:9.5px;color:#a29eb8}
.pf-owners span{display:flex;align-items:center;gap:7px}
.pf-owners span u{width:5px;height:5px;border-radius:1.5px;text-decoration:none;flex:0 0 auto}
.pf-owners span em{font-style:normal;flex:1 1 auto}
.pf-owners span b{color:#e2dfee;font-weight:600}

.pf-grid{display:grid;grid-template-columns:1fr 1fr;gap:2px 12px;margin:0 0 9px;
  padding-top:9px;border-top:1px solid rgba(255,255,255,.07)}
.pf-grid span{display:flex;justify-content:space-between;gap:6px}
.pf-grid span em{font-style:normal;color:#8b87a0;font-size:9.5px;letter-spacing:.04em}
.pf-grid span b{font-weight:500;font-size:10px}

.pf-foot{padding-top:8px;border-top:1px solid rgba(255,255,255,.07);
  font-size:9.5px;color:#a9a5bd;display:flex;flex-direction:column;gap:3px}
.pf-verdict{display:flex;gap:6px;align-items:baseline;color:#e9e7f2;font-size:10px}
.pf-verdict u{text-decoration:none;flex:0 0 auto;font-size:8.5px;font-weight:700;letter-spacing:.1em;
  text-transform:uppercase;padding:1px 5px;border-radius:3px;background:rgba(88,224,143,.16);color:#58e08f}
.pf-tier u{text-decoration:none;text-transform:uppercase;letter-spacing:.1em;font-size:9px;
  color:#7cc7ff;font-weight:600}
.pf-gpu{color:#6f6b86;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* Why the work meter is script-only. Wraps: it is a sentence about the driver,
   and an ellipsis would cut off the half that names the reason. */
.pf-note{color:#5f5b76;line-height:1.3}
/* The controller's reasoning is a sentence, not an identifier — it wraps.
   Truncating it with an ellipsis hides the half that says *why*. */
.pf-why{color:#8580a0;line-height:1.3}
.pf-hint{color:#5d596f;font-size:8.5px;letter-spacing:.08em;text-transform:uppercase}
`;

const GOOD = '#58e08f';
const WARN = '#ffcf5c';
const BAD = '#ff6b6b';

/** One stable hue per subsystem, so the stacked bar is readable at a glance. */
const SYSTEM_COLOR = {
  render: '#7cc7ff',
  world: '#5fd6a8',
  ai: '#ff9f6b',
  combat: '#ff6b93',
  anim: '#c79bff',
  vfx: '#ffd166',
  camera: '#6bd8e0',
  ui: '#9aa6ff',
  audio: '#8be08f',
  perf: '#8a86a4',
};
// Deliberately lighter than the panel: at a locked 60fps the remainder *is*
// most of the bar, and a segment the same value as the background makes the
// whole control read as broken rather than as "you have headroom".
const REST_COLOR = '#6e6a8a';
/** The GPU's own band. Deliberately outside the subsystem palette: nobody owns it. */
const GPU_COLOR = '#4f9dd6';

function tone(ratio) { return ratio < 0.75 ? GOOD : ratio < 1 ? WARN : BAD; }
function colorFor(name) { return SYSTEM_COLOR[name] ?? '#8a86a4'; }

/** Megabytes, with a decimal only where the decimal carries information. */
function fmtMB(v) { return v >= 10 ? v.toFixed(0) : v.toFixed(1); }

function fmtCount(v) {
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e4) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v | 0);
}

export class PerfOverlay {
  visible = false;

  #root = null;
  #els = {};
  #last = {};          // last written string per element key — avoids DOM churn
  #ctx2d = null;
  #dpr = 1;
  #segs = [];          // reused DOM nodes for the stacked CPU bar
  #keys = [];
  #ownerRows = [];

  // Own short ring for the graph: the stats window is 5s, the graph shows ~2s.
  #hist;
  #mark;              // 1 where a quality change landed — "did the pop help?"
  #histHead = 0;
  #histCount = 0;

  constructor() {
    const cols = Math.floor(PERF.overlay.graphW / 2);
    this.#hist = new Float32Array(cols);
    this.#mark = new Uint8Array(cols);
  }

  mount() {
    if (this.#root) return;
    if (!document.getElementById('perf-overlay-style')) {
      const style = document.createElement('style');
      style.id = 'perf-overlay-style';
      style.textContent = CSS;
      document.head.appendChild(style);
    }

    const root = document.createElement('div');
    root.className = 'pf';
    root.innerHTML = `
      <div class="pf-head">
        <span class="pf-dot" data-k="dot"></span>
        <span class="pf-fps" data-k="fps">--</span><span class="pf-unit">fps</span>
        <div class="pf-pcts">
          <div><b data-k="p50">--</b><i>p50</i></div>
          <div><b data-k="p95">--</b><i>p95</i></div>
          <div><b data-k="p99">--</b><i>p99</i></div>
        </div>
      </div>
      <canvas class="pf-graph" data-k="graph"></canvas>

      <div class="pf-sec">frame time<s data-k="cpuSplit">--</s></div>
      <div class="pf-stack" data-k="stack"></div>
      <div class="pf-keys" data-k="keys"></div>

      <div class="pf-meter">
        <div class="r"><span class="l">work</span><span class="v" data-k="workV">--</span></div>
        <div class="pf-bar"><i data-k="workB"></i></div>
      </div>

      <div class="pf-meter">
        <div class="r"><span class="l">fill <s data-k="fillSize"></s></span><span class="v" data-k="fillV">--</span></div>
        <div class="pf-bar"><i data-k="fillB"></i></div>
      </div>

      <div class="pf-meter">
        <div class="r"><span class="l">draw calls</span><span class="v" data-k="drawsV">--</span></div>
        <div class="pf-bar"><i data-k="drawsB"></i></div>
      </div>
      <div class="pf-owners" data-k="owners"></div>
      <div class="pf-meter">
        <div class="r"><span class="l">triangles</span><span class="v" data-k="trisV">--</span></div>
        <div class="pf-bar"><i data-k="trisB"></i></div>
      </div>

      <div class="pf-grid">
        <span><em>programs</em><b data-k="prog">--</b></span>
        <span><em>monsters</em><b data-k="mon">--</b></span>
        <span><em>geometry</em><b data-k="geo">--</b></span>
        <span><em>particles</em><b data-k="fx">--</b></span>
        <span><em>textures</em><b data-k="tex">--</b></span>
        <span><em>heap</em><b data-k="heap">--</b></span>
        <span><em>hitches</em><b data-k="hitch">--</b></span>
        <span><em>gc/min</em><b data-k="gc">--</b></span>
      </div>

      <div class="pf-foot">
        <span class="pf-verdict"><u data-k="verdictTag">ok</u><span data-k="verdict">measuring</span></span>
        <span class="pf-tier"><u data-k="tier">--</u> <span data-k="tierWhy"></span></span>
        <span class="pf-why" data-k="tierLast"></span>
        <span class="pf-gpu" data-k="gpu"></span>
        <span class="pf-note" data-k="note"></span>
        <span class="pf-hint">F3 toggles</span>
      </div>`;

    for (const el of root.querySelectorAll('[data-k]')) this.#els[el.dataset.k] = el;

    const c = this.#els.graph;
    this.#dpr = Math.min(2, globalThis.devicePixelRatio || 1);
    c.width = Math.round(PERF.overlay.graphW * this.#dpr);
    c.height = Math.round(PERF.overlay.graphH * this.#dpr);
    this.#ctx2d = c.getContext('2d');
    this.#ctx2d.scale(this.#dpr, this.#dpr);

    // body, not #ui-root: that container belongs to the ui subsystem and this
    // panel must survive whatever it does to its own tree.
    document.body.appendChild(root);
    this.#root = root;
  }

  setVisible(on) {
    this.visible = on;
    if (on) this.mount();
    this.#root?.classList.toggle('on', on);
  }

  toggle() { this.setVisible(!this.visible); }

  /** One entry per frame. `marked` flags the frame a quality switch landed on. */
  pushFrame(ms, marked) {
    const n = this.#hist.length;
    this.#hist[this.#histHead] = ms;
    this.#mark[this.#histHead] = marked ? 1 : 0;
    this.#histHead = (this.#histHead + 1) % n;
    if (this.#histCount < n) this.#histCount++;
  }

  #set(key, value) {
    if (this.#last[key] === value) return;
    this.#last[key] = value;
    const el = this.#els[key];
    if (el) el.textContent = value;
  }

  #bar(key, ratio, color) {
    const pct = `${Math.min(100, ratio * 100).toFixed(0)}%`;
    const el = this.#els[key];
    if (!el) return;
    if (this.#last[key] !== pct) { this.#last[key] = pct; el.style.width = pct; }
    const ck = `${key}c`;
    if (this.#last[ck] !== color) { this.#last[ck] = color; el.style.background = color; }
  }

  /**
   * Text refresh — 5Hz is plenty and keeps the DOM out of the frame budget.
   * @param {object} s the perf stats snapshot
   * @param {import('./DrawCallAudit.js').DrawCallAudit} [audit]
   * @param {import('./SystemTiming.js').SystemTiming} [timing]
   */
  refresh(s, audit, timing) {
    if (!this.visible || !this.#root) return;

    const overBudget = s.p95 > PERF.budgetMs * 1.12;
    const badly = s.p95 > PERF.budgetMs * 1.6;
    const dot = this.#els.dot;
    const dotColor = badly ? BAD : overBudget ? WARN : GOOD;
    if (this.#last.dotc !== dotColor) {
      this.#last.dotc = dotColor;
      dot.style.background = dotColor;
      dot.style.color = dotColor;
    }

    this.#set('fps', String(Math.round(s.fps)));
    this.#set('p50', s.p50.toFixed(1));
    this.#set('p95', s.p95.toFixed(1));
    this.#set('p99', s.p99.toFixed(1));

    this.#stack(s, timing);
    this.#headroom(s);
    this.#fill(s);

    const dRatio = s.draws / s.drawBudget;
    this.#set('drawsV', `${s.draws} / ${s.drawBudget}`);
    this.#bar('drawsB', dRatio, tone(dRatio));
    this.#owners(audit);

    const tRatio = s.triangles / s.triangleBudget;
    this.#set('trisV', `${fmtCount(s.triangles)} / ${fmtCount(s.triangleBudget)}`);
    this.#bar('trisB', tRatio, tone(tRatio));

    this.#set('prog', String(s.programs));
    this.#set('mon', s.monstersCulled > 0
      ? `${s.monsters} · ${s.monstersCulled} cut`
      : String(s.monsters));
    this.#set('geo', `${s.geometries} · ${fmtMB(s.geometryMB)}mb`);
    this.#set('fx', String(s.particles));
    this.#set('tex', `${s.textures} · ${fmtMB(s.textureMB)}mb`);
    this.#set('heap', s.heapMB > 0 ? `${s.heapMB.toFixed(0)}mb` : 'n/a');
    this.#set('hitch', String(s.hitches));
    this.#set('gc', s.heapMB > 0 ? s.gcPerMin.toFixed(1) : 'n/a');

    // The tier's visible effect is almost entirely the render scale, so show the
    // two together — "medium" alone does not tell you what changed.
    this.#set('tier', `${s.quality} ${s.renderScale.toFixed(2).replace(/\.?0+$/, '')}×`);
    this.#set('tierWhy', s.qualityStatus);
    this.#set('tierLast', s.qualityWhy || '');
    this.#set('gpu', s.gpu || 'gpu unidentified');
    this.#set('note', s.gpuTimed ? '' : `no gpu clock — ${s.gpuNote}`);
    this.#verdict(s, audit, timing);
  }

  /**
   * Fill: pixels rasterised per frame, against the contract's 1080p reference.
   *
   * This game is fill-bound and nothing else on the panel says so. Draws and
   * triangles both sit comfortably inside budget while the frame misses by 20%,
   * because the cost is very nearly linear in canvas pixels: the same scene that
   * holds a locked 60 at 1920×1080 runs at 48fps at 2400×1350 with an identical
   * 107 draws and 376k triangles. Without this row the panel shows two green
   * meters next to a red frametime and offers no explanation at all.
   */
  #fill(s) {
    if (!s.pixels) return;
    const ratio = s.pixels / s.pixelBudget;
    this.#set('fillSize', `${s.pixelW}×${s.pixelH}`);
    this.#set('fillV', `${(s.pixels / 1e6).toFixed(2)} / ${(s.pixelBudget / 1e6).toFixed(2)} mpx`);
    // Over 1080p is not automatically wrong — it is only wrong when the frames
    // are not landing — so this meter warns a tier later than the others.
    this.#bar('fillB', ratio, ratio < 1.02 ? GOOD : s.p95 > PERF.budgetMs * 1.12 ? BAD : WARN);
  }

  /**
   * The stacked frame-time bar. Segments are reused DOM nodes keyed by index —
   * rebuilding innerHTML at 5Hz would churn the layout tree for no reason.
   */
  #stack(s, timing) {
    const host = this.#els.stack;
    const keyHost = this.#els.keys;
    if (!host) return;

    const ranked = timing?.ranked ?? [];
    const total = Math.max(0.001, s.p50 > 0 ? s.p50 : (s.cpuMs + s.restMs));
    // With a GPU timer the split is real: script, GPU, and the idle the
    // compositor gives back. Without one, everything outside script is one
    // undifferentiated lump and saying otherwise would be inventing data.
    this.#set('cpuSplit', s.gpuTimed
      ? `${s.cpuMs.toFixed(1)} cpu · ${s.gpuMs.toFixed(1)} gpu · ${Math.max(0, total - s.cpuMs - s.gpuMs).toFixed(1)} idle`
      : `${s.cpuMs.toFixed(1)}ms script · ${s.restMs.toFixed(1)}ms gpu + idle`);

    // Always name the top three, however small their share — when the frame is
    // 35ms of GPU wait, "who is the most expensive script" is still the question
    // being asked, and collapsing all of them into `rest` refuses to answer it.
    // Past three, only segments wide enough to see get their own band.
    let shown = 0;
    let accounted = 0;
    for (let i = 0; i < ranked.length && shown < 5; i++) {
      if (ranked[i].ms <= 0) break;
      if (i >= 3 && ranked[i].ms / total < 0.03) break;
      shown++;
      accounted += ranked[i].ms;
    }

    // The measured GPU band sits between script and idle. It is the segment
    // everyone assumes they are looking at in the "rest" bar and almost never
    // are: at a locked 60fps the rest is mostly the compositor waiting.
    const gpuSeg = s.gpuTimed && s.gpuMs > 0;
    if (gpuSeg) accounted += s.gpuMs;

    const need = shown + (gpuSeg ? 1 : 0) + 1;
    while (this.#segs.length < need) {
      const i = document.createElement('i');
      host.appendChild(i);
      this.#segs.push(i);
      const k = document.createElement('span');
      k.innerHTML = '<u></u><b></b>';
      keyHost.appendChild(k);
      this.#keys.push(k);
    }
    for (let i = 0; i < this.#segs.length; i++) {
      const on = i < need;
      const seg = this.#segs[i];
      const key = this.#keys[i];
      if (!on) {
        if (seg.style.display !== 'none') { seg.style.display = 'none'; key.style.display = 'none'; }
        continue;
      }
      if (seg.style.display === 'none') { seg.style.display = ''; key.style.display = ''; }

      const isGpu = gpuSeg && i === shown;
      const isRest = i === need - 1;
      const name = isRest ? (gpuSeg ? 'idle' : 'gpu + idle') : isGpu ? 'gpu' : ranked[i].name;
      const ms = isRest ? Math.max(0, total - accounted) : isGpu ? s.gpuMs : ranked[i].ms;
      const color = isRest ? REST_COLOR : isGpu ? GPU_COLOR : colorFor(name);

      const rk = `sr${i}`;
      if (this.#last[rk] !== isRest) {
        this.#last[rk] = isRest;
        seg.classList.toggle('rest', isRest);
        if (isRest) seg.style.width = '';
      }
      if (!isRest) {
        const pct = `${Math.max(0, Math.min(100, (ms / total) * 100)).toFixed(1)}%`;
        const wk = `sw${i}`;
        if (this.#last[wk] !== pct) { this.#last[wk] = pct; seg.style.width = pct; }
      }
      const ck = `sc${i}`;
      if (this.#last[ck] !== color) { this.#last[ck] = color; seg.style.background = color; }

      const label = `${name} ${ms.toFixed(ms < 1 ? 2 : 1)}ms`;
      const lk = `sl${i}`;
      if (this.#last[lk] !== label) {
        this.#last[lk] = label;
        key.firstChild.style.background = color;
        key.lastChild.textContent = label;
      }
    }
  }

  /**
   * How much of the 16.67ms budget is actually being spent.
   *
   * This is the one number a locked frame graph cannot give you. At a pinned
   * 60fps p50 reads 16.7ms whether the machine is working flat out or coasting,
   * so "are we fine, or one monster away from dropping frames?" is unanswerable
   * from frametime alone — which is exactly the question worth asking before
   * shipping. GPU query nanoseconds plus attributed script time answer it.
   */
  #headroom(s) {
    if (!s.gpuTimed || s.workMs <= 0) {
      // No usable GPU clock. Show the half of the frame that *is* measurable
      // rather than a blank — script time is the veto the promotion test leans
      // on when the display hides everything else. The reason the other half is
      // missing goes in the footer note, where there is room for a sentence.
      const r = s.cpuMs / PERF.budgetMs;
      this.#set('workV', `${s.cpuMs.toFixed(1)} / ${PERF.budgetMs.toFixed(1)}ms script`);
      this.#bar('workB', r, tone(r));
      return;
    }
    const ratio = s.workMs / PERF.budgetMs;
    this.#set('workV', `${s.workMs.toFixed(1)} / ${PERF.budgetMs.toFixed(1)}ms · ${s.headroomPct.toFixed(0)}% spare`);
    this.#bar('workB', ratio, tone(ratio));
  }

  /** The draw-call attribution rows under the draw meter. */
  #owners(audit) {
    const host = this.#els.owners;
    if (!host) return;
    const top = audit?.top ?? [];
    while (this.#ownerRows.length < 4) {
      const s = document.createElement('span');
      s.innerHTML = '<u></u><em></em><b></b>';
      host.appendChild(s);
      this.#ownerRows.push(s);
    }
    for (let i = 0; i < this.#ownerRows.length; i++) {
      const row = this.#ownerRows[i];
      const item = top[i];
      const text = item ? `${item.key} ${item.draws}` : '';
      if (this.#last[`ow${i}`] === text) continue;
      this.#last[`ow${i}`] = text;
      if (!item) { row.style.display = 'none'; continue; }
      row.style.display = '';
      // Same hue as the frame-time stack, so "who costs draw calls" and "who
      // costs milliseconds" can be compared without re-reading either list.
      row.children[0].style.background = colorFor(item.key.split(':')[0]);
      // The mesh count next to the draw count is the whole diagnosis in two
      // numbers: 62 draws across 47 meshes means nobody is batching.
      row.children[1].textContent = item.objects > 1
        ? `${item.key} · ${item.objects} meshes`
        : item.key;
      row.children[2].textContent = `${item.draws}`;
    }
  }

  /**
   * One sentence naming the most likely problem. Ordered by how much it would
   * hurt: a stutter first, then a blown budget, then GC, then "fine".
   */
  #verdict(s, audit, timing) {
    let tag = 'ok';
    let text = 'holding budget';
    let color = GOOD;

    const worst = timing?.worst?.();
    const spiker = timing?.spiker?.();
    // With a GPU timer, "cpu-bound" stops being a guess derived from
    // frametime-minus-script — which behind vsync mostly measures idle.
    const cpuBound = s.gpuTimed
      ? s.cpuMs > s.gpuMs
      : s.cpuMs > s.restMs && s.cpuMs > PERF.budgetMs * 0.5;
    // Fill-bound: the frame is late, script is nearly free, and neither geometry
    // budget is anywhere near its limit. On this game that is the normal failure
    // and the lever is the render scale, so name both rather than shrugging at
    // "gpu-bound", which tells a reader nothing they can act on.
    const overFill = s.pixels > s.pixelBudget * 1.02;
    const geometryFine = !cpuBound && s.pixels > 0
      && s.draws <= s.drawBudget && s.triangles <= s.triangleBudget;
    const fillBound = overFill && geometryFine;
    const fillText = `fill-bound at ${(s.pixels / 1e6).toFixed(2)}mpx (${s.renderScale.toFixed(2).replace(/\.?0+$/, '')}× scale)`;

    if (s.p99 > 33.3 && s.hitches > 0) {
      tag = 'hitch';
      color = BAD;
      // A hitch is a single bad frame, so blame the system with the worst single
      // frame — not the one with the highest average, which is a different
      // question and usually a different name.
      text = spiker
        ? `${s.hitches} long frames — ${spiker.name} spent ${spiker.worstMs.toFixed(1)}ms in one`
        : worst && cpuBound
          ? `${s.hitches} long frames — ${worst.name} is ${worst.ms.toFixed(1)}ms/frame`
          : fillBound
            // No script spike and the frame is rasterising well past the pixel
            // budget: the cause is above this panel in red, and repeating
            // "check gpu / uploads" would be sending the reader hunting for a
            // problem the meters have already located.
            ? `${s.hitches} long frames — ${fillText}`
            : `${s.hitches} frames over 33ms — no script spike, so gpu / uploads`;
    } else if (s.p95 > PERF.budgetMs * 1.12) {
      tag = 'slow';
      color = WARN;
      text = cpuBound && worst
        ? `cpu-bound in ${worst.name} (${worst.ms.toFixed(1)}ms)`
        : fillBound
          ? `${fillText} — drop the tier or the window`
          : geometryFine
            // Not the CPU, not the draw count, not the triangle count. That
            // leaves shading, and the only lever on shading is how many pixels
            // are being shaded — so say so instead of "gpu-bound", which names
            // a chip rather than a cause.
            ? `shading-bound at ${(s.pixels / 1e6).toFixed(2)}mpx — draws and tris are inside budget`
            : s.gpuTimed
              ? `gpu-bound — ${s.gpuP95.toFixed(1)}ms on the gpu (p95)`
              : `gpu-bound — ${s.restMs.toFixed(1)}ms outside script`;
    } else if (s.draws > s.drawBudget) {
      const owner = audit?.top?.[0];
      tag = 'draws';
      color = WARN;
      text = owner
        ? `${s.draws - s.drawBudget} over budget — ${owner.key} issues ${owner.draws}`
        : `${s.draws - s.drawBudget} draw calls over budget`;
    } else if (s.triangles > s.triangleBudget) {
      tag = 'tris';
      color = WARN;
      text = `${fmtCount(s.triangles - s.triangleBudget)} triangles over budget`;
    } else if (s.gcPerMin > 12) {
      tag = 'gc';
      color = WARN;
      text = `${s.gcPerMin.toFixed(0)} collections/min — per-frame allocation`;
    } else if (s.gpuTimed && s.workMs > PERF.budgetMs * 0.9) {
      // Frames are landing, but only just. Behind vsync this is invisible right
      // up to the moment one more monster spawns and it isn't — which is the
      // whole reason to measure the GPU rather than the clock.
      tag = 'tight';
      color = WARN;
      text = `only ${s.headroomPct.toFixed(0)}% headroom — ${s.workMs.toFixed(1)}ms of ${PERF.budgetMs.toFixed(1)}ms spent`;
    } else if (overFill) {
      // Landing every frame while rasterising more than the reference budget is
      // not a fault — it is headroom being spent well, and worth saying so, so
      // nobody "fixes" a resolution that is paying for itself.
      tag = 'ok';
      text = `holding 60 at ${(s.pixels / 1e6).toFixed(2)}mpx — ${(s.pixels / s.pixelBudget).toFixed(1)}× the 1080p budget`;
    } else if (s.quality !== 'high') {
      tag = 'ok';
      text = `stable at ${s.quality} · ${s.qualityStatus}`;
    }

    this.#set('verdict', text);
    this.#set('verdictTag', tag);
    const el = this.#els.verdictTag;
    if (el && this.#last.vtc !== color) {
      this.#last.vtc = color;
      el.style.color = color;
      el.style.background = `${color}22`;
    }
  }

  /** Frame graph. Runs every frame, but only while the overlay is on screen. */
  draw(p95) {
    if (!this.visible || !this.#ctx2d) return;
    const g = this.#ctx2d;
    const GW = PERF.overlay.graphW;
    const H = PERF.overlay.graphH;
    const span = PERF.overlay.graphSpanMs;
    const n = this.#hist.length;

    g.clearRect(0, 0, GW, H);
    g.fillStyle = 'rgba(255,255,255,0.025)';
    g.fillRect(0, 0, GW, H);

    // Budget line first, so bars read as "over the line" at a glance, and the
    // hitch line above it so a red bar has a reference rather than just a colour.
    const yBudget = H - (PERF.budgetMs / span) * H;
    g.fillStyle = 'rgba(255,255,255,0.16)';
    g.fillRect(0, Math.round(yBudget), GW, 1);
    const yHitch = H - (33.3 / span) * H;
    if (yHitch > 0) {
      g.fillStyle = 'rgba(255,107,107,0.20)';
      for (let x = 0; x < GW; x += 6) g.fillRect(x, Math.round(yHitch), 3, 1);
    }

    const start = this.#histCount < n ? 0 : this.#histHead;
    const count = this.#histCount;
    const first = n - count;   // right-align: newest frame always at the edge

    for (let i = 0; i < count; i++) {
      const idx = (start + i) % n;
      const ms = this.#hist[idx];
      const x = (first + i) * 2;

      if (this.#mark[idx]) {
        // Quality switch: a full-height tick, so you can see whether the step
        // actually bought anything.
        g.fillStyle = 'rgba(124,199,255,0.55)';
        g.fillRect(x, 0, 1, H);
      }

      let h = (ms / span) * H;
      if (h > H) h = H;
      if (h < 1) h = 1;
      g.fillStyle = ms > 33.3 ? BAD : ms > PERF.budgetMs * 1.15 ? WARN : 'rgba(88,224,143,0.8)';
      g.fillRect(x, H - h, 2 - 0.4, h);
    }

    // p95 marker rides on top of the bars.
    if (p95 > 0) {
      const y = Math.max(0.5, H - (Math.min(p95, span) / span) * H);
      g.fillStyle = 'rgba(255,207,92,0.5)';
      for (let x = 0; x < GW; x += 4) g.fillRect(x, Math.round(y), 2, 1);
    }
  }

  dispose() {
    this.#root?.remove();
    this.#root = null;
    this.#els = {};
    this.#last = {};
    this.#segs.length = 0;
    this.#keys.length = 0;
    this.#ownerRows.length = 0;
    this.#ctx2d = null;
  }
}
