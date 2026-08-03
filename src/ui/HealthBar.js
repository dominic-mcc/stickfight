import { DANGER_AT } from './theme.js';
import { h, clamp01, damp, setStroked, setText, setVar, setClass, oneShot, fire } from './dom.js';

const CHIP_HOLD = 0.24;     // beat the ghost bar waits before it starts draining
const CHIP_BASE = 0.30;     // floor drain rate, bar-fractions/sec
const CHIP_PROP = 3.4;      // proportional term: bigger hits drain faster

/**
 * Player vitals.
 *
 * The chip bar is the whole trick. The real fill snaps almost immediately (you
 * must know you were hit *now*), while a pale ghost hangs at the old value for
 * a quarter second and then drains after it. The gap between the two is the
 * damage, drawn as an area instead of a number — you read the size of the hit
 * without reading anything.
 *
 * Everything else is legibility work: fat ink border, ticks every 10% so the
 * value is countable at a glance, a bright leading edge that sells motion, and
 * an alarm state under 30% that pulses the frame and the screen vignette
 * together so the danger read exists even when the player is looking at the
 * middle of the screen.
 */
export class HealthBar {
  #root; #frame; #num; #max; #edge;
  #flashAnim; #kickAnim;
  #v = 1;         // smoothed real fill
  #chip = 1;      // ghost
  #hold = 0;
  #last = 1;      // last raw value seen, for hit detection
  #maxHp = 100;
  #shownHp = -1;
  #alive = true;

  constructor(parent) {
    this.#root = h(`
      <div class="hp scrim" style="--sx:24%;--sy:64%">
       <div class="hp-kick">
        <div class="hp-head">
          <span class="hp-name cap">vitals</span>
          <span class="hp-num-wrap">
            <span class="hp-num stk" data-text="100">100</span>
            <span class="hp-max">/100</span>
          </span>
        </div>
        <div class="hp-frame">
          <div class="hp-chip"></div>
          <div class="hp-fill"></div>
          <div class="hp-ticks"></div>
          <div class="hp-gloss"></div>
          <div class="hp-edge"></div>
          <div class="hp-flash"></div>
        </div>
        <div class="hp-danger"></div>
       </div>
      </div>`);
    parent.appendChild(this.#root);

    this.#frame = this.#root.querySelector('.hp-frame');
    this.#num = this.#root.querySelector('.hp-num');
    this.#max = this.#root.querySelector('.hp-max');
    this.#edge = this.#root.querySelector('.hp-edge');

    // Reused one-shots: a hit replays them, it never allocates them.
    this.#flashAnim = oneShot(this.#root.querySelector('.hp-flash'),
      [{ opacity: 0.9 }, { opacity: 0.5, offset: 0.18 }, { opacity: 0 }],
      { duration: 260, easing: 'cubic-bezier(0.16,0.84,0.24,1)' });

    // The cluster itself recoils: a 7px shove that rings out. Driven on an
    // inner wrapper so it never fights the CSS danger-breathe on `.hp`.
    this.#kickAnim = oneShot(this.#root.querySelector('.hp-kick'), [
      { transform: 'translateX(0) scaleX(1) scaleY(1)' },
      { transform: 'translateX(-7px) scaleX(1.045) scaleY(0.9)', offset: 0.16 },
      { transform: 'translateX(3px) scaleX(0.99) scaleY(1.04)', offset: 0.42 },
      { transform: 'translateX(0) scaleX(1) scaleY(1)' },
    ], { duration: 420, easing: 'cubic-bezier(0.16,0.84,0.24,1)' });

    this.resize();
  }

  /** Frame width in px is only needed by the edge marker; measure on resize. */
  resize() {
    const w = this.#frame.clientWidth;
    if (w > 0) this.#edge.style.setProperty('--w', `${w}px`);
  }

  onDamaged() {
    this.#hold = CHIP_HOLD;
    fire(this.#flashAnim);
    fire(this.#kickAnim);
  }

  setDead(dead) { this.#alive = !dead; }

  update(dt, health, maxHealth) {
    const max = maxHealth > 0 ? maxHealth : 1;
    const raw = clamp01(health / max);

    if (raw < this.#last - 0.0001) this.#hold = Math.max(this.#hold, CHIP_HOLD);
    this.#last = raw;

    // Fill catches up hard — 30ms of travel, just enough to avoid a teleport.
    this.#v = damp(this.#v, raw, 34, dt);
    if (Math.abs(this.#v - raw) < 0.0015) this.#v = raw;

    if (this.#chip <= this.#v) {
      this.#chip = this.#v;                       // healing: ghost rides along
    } else if (this.#hold > 0) {
      this.#hold -= dt;
    } else {
      const gap = this.#chip - this.#v;
      this.#chip = Math.max(this.#v, this.#chip - (CHIP_BASE + gap * CHIP_PROP) * dt);
    }

    // --v is read by the fill's clip-path and, by inheritance, the edge marker.
    setVar(this.#frame, '--v', this.#v, 0.002);
    setVar(this.#frame, '--c', this.#chip, 0.002);
    // The marker would sit on the frame's own border at either extreme.
    setVar(this.#edge, '--edge-a', this.#v > 0.004 && this.#v < 0.997 ? 1 : 0, 0.5);

    const hp = Math.ceil(health - 1e-4);
    if (hp !== this.#shownHp) {
      this.#shownHp = hp;
      setStroked(this.#num, String(Math.max(0, hp)));
    }
    if (max !== this.#maxHp) {
      this.#maxHp = max;
      setText(this.#max, `/${Math.round(max)}`);
    }

    setClass(this.#root, 'danger', this.#alive && raw > 0 && raw < DANGER_AT);
  }

  /** 0..1 danger weight for the screen vignette, so both pulse as one thing. */
  get danger01() {
    if (!this.#alive) return 0;
    return this.#v >= DANGER_AT ? 0 : 1 - this.#v / DANGER_AT;
  }

  dispose() { this.#root.remove(); }
}
