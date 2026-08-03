import { h, setStroked, setText, setClass, oneShot, fire } from './dom.js';

const MAX_PIPS = 14;

// Timeline landmarks, in ms of the banner's own 2500ms keyframe track.
const SLAM_MS = 640;      // slam-in + double overshoot; never cut inside this
const OUTRO_AT = 0.80;    // offset in the track where the punch-out begins
const YIELD_RATE = 2.4;   // how much faster the punch-out runs when yielding

const CLEAR_LINES = [
  'the stick remains undefeated',
  'nothing personal',
  'they will be missed by no one',
  'structurally, still a stick',
  'flawless. probably.',
];

/**
 * Wave announcement + the persistent wave/enemies readout.
 *
 * The banner is one long keyframe timeline rather than three chained
 * animations: it slams in from 2.6× with a motion-blur, overshoots twice at
 * different amplitudes (the second bounce is what makes it read as *weight*
 * rather than a zoom), holds while the sheen sweeps the slab, then punches out
 * upward. Wave-clear reuses the same timeline with a longer hold and a burst of
 * conic rays behind it, so the two announcements share a rhythm without being
 * the same event.
 *
 * ## Yielding to combat feedback
 *
 * The slab and vfx's in-world impact word ("POW!") both want the upper-centre
 * band, and DOM always wins that fight — nothing drawn inside the WebGL canvas
 * can ever composite above the HUD. So the conflict cannot be solved by
 * layering; it has to be solved by *priority*. The rule this class implements:
 *
 *   an announcement is information the player can miss;
 *   an impact is information the player is acting on. Combat wins, always.
 *
 * On the first landed blow after an announcement the banner does two things,
 * because one is not fast enough on its own:
 *
 *  1. **Ducks** (220ms) — the content wrapper drops to 14% opacity and shrinks
 *     up and away from the fight. This covers the frames where the word is
 *     already on screen and the outro has not started.
 *  2. **Cuts to its own outro** at 2.4× — the same punch-out it was always
 *     going to play, just now. Never mid-slam: a cut inside the first 640ms
 *     would eat the entrance whole and read as a dropped frame, so a yield
 *     arriving that early is held until the slam has landed.
 *
 * The information is not lost — it lives on in the persistent top-right
 * readout, which pulses on the handoff so the eye follows it there.
 */
export class WaveBanner {
  #root; #duck; #title; #sub;
  #status; #statusN; #pips = [];
  #anim; #dockA;
  #wave = 0;
  #total = 0;
  #alive = -1;
  #clearIdx = 0;
  #active = false;
  #ducked = false;
  #pendingCut = false;
  #onBand = null;

  /**
   * @param {HTMLElement} bannerLayer
   * @param {HTMLElement} hudLayer
   * @param {(band:{active:boolean,top:number,bottom:number}|null)=>void} [onBand]
   *   called when the banner claims or releases the upper-centre band
   */
  constructor(bannerLayer, hudLayer, onBand) {
    this.#onBand = onBand ?? null;
    this.#root = h(`
      <div class="wav">
        <div class="wav-rays"></div>
        <div class="wav-duck scrim" style="--sa:0.42">
          <div class="wav-slab"><span class="wav-t stk" data-text="WAVE 01">WAVE 01</span></div>
          <div class="wav-sub">incoming</div>
        </div>
      </div>`);
    bannerLayer.appendChild(this.#root);
    this.#duck = this.#root.querySelector('.wav-duck');
    this.#title = this.#root.querySelector('.wav-t');
    this.#sub = this.#root.querySelector('.wav-sub');

    this.#status = h(`
      <div class="wst scrim" style="--sx:76%;--sy:42%">
        <div class="wst-rule"></div>
        <div class="wst-n stk" data-text="WAVE 01">WAVE 01</div>
        <div class="wst-pips"></div>
      </div>`);
    hudLayer.appendChild(this.#status);
    this.#statusN = this.#status.querySelector('.wst-n');
    const pipHost = this.#status.querySelector('.wst-pips');
    for (let i = 0; i < MAX_PIPS; i++) {
      const p = h('<div class="wst-pip"></div>');
      p.style.display = 'none';
      pipHost.appendChild(p);
      this.#pips.push(p);
    }

    this.#anim = oneShot(this.#root, [
      { offset: 0, opacity: 0, filter: 'blur(16px)', transform: 'translateX(-50%) scale(2.7) rotate(-3.5deg)', easing: 'cubic-bezier(0.2,0.9,0.2,1)' },
      { offset: 0.085, opacity: 1, filter: 'blur(0px)', transform: 'translateX(-50%) scale(0.93) rotate(0.7deg)', easing: 'cubic-bezier(0.16,1.5,0.3,1)' },
      { offset: 0.15, transform: 'translateX(-50%) scale(1.05) rotate(-0.5deg)', easing: 'cubic-bezier(0.3,0.9,0.3,1)' },
      { offset: 0.235, transform: 'translateX(-50%) scale(1) rotate(0deg)' },
      { offset: 0.80, opacity: 1, filter: 'blur(0px)', transform: 'translateX(-50%) scale(1) translateY(0)', easing: 'cubic-bezier(0.6,0.02,0.86,0.2)' },
      { offset: 1, opacity: 0, filter: 'blur(8px)', transform: 'translateX(-50%) scale(1.14) translateY(-2vmin)' },
    ], { duration: 2500, easing: 'linear' });

    // The handoff: when the slab stands down, the readout it feeds flares once
    // so the eye is told where the wave count went.
    this.#dockA = oneShot(this.#status, [
      { transform: 'translateX(0) scale(1)', filter: 'brightness(1)' },
      { transform: 'translateX(-0.5vmin) scale(1.16)', filter: 'brightness(1.9)', offset: 0.28 },
      { transform: 'translateX(0) scale(1)', filter: 'brightness(1)' },
    ], { duration: 520, easing: 'cubic-bezier(0.16,0.84,0.24,1)' });

    this.#anim.onfinish = () => this.#end();
  }

  /** True while the slab is on screen and owns the upper-centre band. */
  get active() { return this.#active; }

  /**
   * EV.WAVE_START
   *
   * `final` is the length of the run, and printing it is the single most
   * important thing on this readout. "WAVE 04" is a number; "WAVE 04 / 10" is
   * a destination, and a player who can see the end has a reason to reach it.
   * Endless mode passes final = 0 and falls back to the bare count.
   */
  announce(wave, count, meta = null) {
    this.#wave = wave;
    this.#total = Math.max(0, count | 0);
    this.#alive = -1;

    const final = meta?.final | 0;
    const isBoss = !!meta?.isBoss;
    const label = isBoss
      ? 'FINAL WAVE'
      : `WAVE ${String(wave).padStart(2, '0')}${final ? ` / ${final}` : ''}`;

    setStroked(this.#title, label);
    setText(this.#sub, meta?.title
      ? meta.title
      : (this.#total > 0
        ? `${this.#total} MONSTER${this.#total === 1 ? '' : 'S'} INBOUND`
        : 'INCOMING'));
    setClass(this.#root, 'clear', false);
    setClass(this.#root, 'boss', isBoss);
    // The finale holds longer: it has a name to read, and it only happens once.
    this.#anim.effect.updateTiming({ duration: isBoss ? 4200 : 2500 });
    this.#play();

    setStroked(this.#statusN, isBoss
      ? 'FINAL'
      : `WAVE ${String(wave).padStart(2, '0')}${final ? `/${final}` : ''}`);
    this.#layoutPips(this.#total);
    this.#status.animate(
      [{ opacity: 0, transform: 'translateX(2vmin)' }, { opacity: 1, transform: 'translateX(0)' }],
      { duration: 520, easing: 'cubic-bezier(0.18,1.4,0.34,1)', fill: 'forwards' }
    );
  }

  /** EV.WAVE_CLEAR */
  celebrate(wave) {
    setStroked(this.#title, 'WAVE CLEAR');
    setText(this.#sub, CLEAR_LINES[this.#clearIdx++ % CLEAR_LINES.length]);
    setClass(this.#root, 'clear', true);
    this.#anim.effect.updateTiming({ duration: 3000 });
    this.#play();
    for (const p of this.#pips) p.classList.add('dead');
  }

  /**
   * Combat feedback needs this screen region. Stand down.
   * Idempotent and cheap — it is called on every landed blow.
   * @returns {boolean} true if the banner was up and is now standing down
   */
  yieldNow() {
    if (!this.#active || this.#ducked) return false;
    this.#ducked = true;
    setClass(this.#root, 'duck', true);
    fire(this.#dockA);
    this.#cut();
    this.#onBand?.(null);
    return true;
  }

  /** Jump the timeline to its punch-out and run it fast. */
  #cut() {
    const a = this.#anim;
    const dur = Number(a.effect.getTiming().duration) || 2500;
    const t = Number(a.currentTime) || 0;
    // Inside the entrance: hold the cut. An announcement that vanishes before
    // it has arrived reads as a bug, not as deference.
    if (t < SLAM_MS) { this.#pendingCut = true; return; }
    this.#pendingCut = false;
    if (t < dur * OUTRO_AT) a.currentTime = dur * OUTRO_AT;
    a.playbackRate = YIELD_RATE;
  }

  #play() {
    // The sheen and ray sweeps are CSS animations gated on `.go`; removing and
    // re-adding in separate frames is what actually restarts them.
    this.#root.classList.remove('go');
    setClass(this.#root, 'duck', false);
    void this.#root.offsetWidth;   // one forced reflow per banner, not per frame
    this.#root.classList.add('go');
    this.#ducked = false;
    this.#pendingCut = false;
    this.#active = true;
    this.#anim.playbackRate = 1;
    fire(this.#anim);
    this.#publishBand();
  }

  #end() {
    this.#root.classList.remove('go');
    setClass(this.#root, 'duck', false);
    this.#anim.playbackRate = 1;
    if (!this.#active) return;
    this.#active = false;
    this.#pendingCut = false;
    this.#onBand?.(null);
  }

  /**
   * Publish the screen band the slab occupies, normalised 0..1, so anything
   * that can move out of the way has the numbers to do it with. One layout read
   * per announcement — not per frame.
   */
  #publishBand() {
    if (!this.#onBand) return;
    const hgt = innerHeight || 1;
    // Layout offsets, not getBoundingClientRect: this runs on the frame the
    // slam-in starts, and the slam starts at scale 2.7 — a measured rect would
    // report a band nearly three times the size of the thing that actually
    // occupies it a tenth of a second later.
    const top = (this.#root.offsetTop + this.#duck.offsetTop) / hgt;
    this.#onBand({
      active: true,
      top,
      bottom: top + this.#duck.offsetHeight / hgt,
    });
  }

  #layoutPips(n) {
    const shown = Math.min(n, MAX_PIPS);
    for (let i = 0; i < MAX_PIPS; i++) {
      const p = this.#pips[i];
      p.style.display = i < shown ? '' : 'none';
      p.classList.toggle('dead', false);
    }
  }

  /** Cheap: monsters are capped at single digits, so this loop is trivial. */
  update(dt, ai) {
    // A yield that arrived mid-slam is applied the moment the entrance lands.
    if (this.#pendingCut) this.#cut();

    const list = ai?.monsters;
    if (!Array.isArray(list)) return;
    let alive = 0;
    for (let i = 0; i < list.length; i++) if (list[i]?.alive) alive++;
    if (alive === this.#alive) return;
    this.#alive = alive;
    const shown = Math.min(this.#total, MAX_PIPS);
    // Pips die from the right, so the surviving cluster stays anchored.
    for (let i = 0; i < shown; i++) this.#pips[i].classList.toggle('dead', i >= alive);
  }

  dispose() {
    this.#anim.cancel();
    this.#dockA.cancel();
    this.#root.remove();
    this.#status.remove();
    this.#pips.length = 0;
  }
}
