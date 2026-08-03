import { rankFor, RANKS } from './theme.js';
import { h, clamp01, setStroked, setText, setClass, setVar, oneShot, fire } from './dom.js';

const R = 42;
const CIRC = 2 * Math.PI * R;
const SHOW_AT = 2;          // a single hit is not a combo
const OVERSHOOT = 'cubic-bezier(0.18, 1.4, 0.34, 1)';
const EASE_IN = 'cubic-bezier(0.6, 0.02, 0.86, 0.2)';

/**
 * Combo counter.
 *
 * Kinetics carry the whole idea: each landed hit punches the number past its
 * rest size and lets it ring back, alternating the rotation direction so a long
 * chain never settles into a metronome. The number's *rest* scale also creeps
 * up with the count, so a 30-hit chain is physically bigger on screen than a
 * 3-hit one — escalation you feel before you read.
 *
 * The rank badge is the second read: colour, letter and adjective all change
 * together at each threshold, with a spin-and-flash so the promotion has a
 * moment. The ring around it is the timer, which is also the pressure.
 */
export class ComboMeter {
  #root; #num; #numWrap; #word; #letter; #arc; #badge; #x;
  #punchA; #punchB; #enterA; #exitA; #rankA;
  #count = 0;
  #shown = -1;
  #rank = null;
  #visible = false;
  #t01 = 1;
  #fallbackT = 0;
  #fallbackMax = 1.35;
  #flip = false;

  constructor(parent) {
    this.#root = h(`
      <div class="cmb scrim" style="--sx:64%;--sy:50%">
        <div class="cmb-txt">
          <div class="cmb-row">
            <span class="cmb-n-wrap"><span class="cmb-n stk" data-text="0">0</span></span>
            <span class="cmb-x stk" data-text="HITS">HITS</span>
          </div>
          <div class="cmb-word">SCRAPPY</div>
        </div>
        <div class="cmb-badge">
          <svg viewBox="0 0 100 100" aria-hidden="true">
            <circle class="cmb-track" cx="50" cy="50" r="${R}"></circle>
            <circle class="cmb-arc" cx="50" cy="50" r="${R}"
              stroke-dasharray="${CIRC.toFixed(2)}" stroke-dashoffset="0"></circle>
          </svg>
          <div class="cmb-disc"></div>
          <div class="cmb-letter stk" data-text="D">D</div>
        </div>
      </div>`);
    parent.appendChild(this.#root);

    this.#num = this.#root.querySelector('.cmb-n');
    this.#numWrap = this.#root.querySelector('.cmb-n-wrap');
    this.#x = this.#root.querySelector('.cmb-x');
    this.#word = this.#root.querySelector('.cmb-word');
    this.#letter = this.#root.querySelector('.cmb-letter');
    this.#arc = this.#root.querySelector('.cmb-arc');
    this.#badge = this.#root.querySelector('.cmb-badge');

    const punch = (deg) => [
      { transform: `skewX(-10deg) scale(1) rotate(0deg)` },
      { transform: `skewX(-10deg) scale(1.34) rotate(${deg}deg)`, offset: 0.22 },
      { transform: `skewX(-10deg) scale(0.96) rotate(${-deg * 0.34}deg)`, offset: 0.55 },
      { transform: `skewX(-10deg) scale(1) rotate(0deg)` },
    ];
    this.#punchA = oneShot(this.#num, punch(-4.5), { duration: 420, easing: OVERSHOOT });
    this.#punchB = oneShot(this.#num, punch(4.5), { duration: 420, easing: OVERSHOOT });

    this.#rankA = oneShot(this.#badge, [
      { transform: 'scale(1) rotate(0deg)', filter: 'brightness(1)' },
      { transform: 'scale(1.45) rotate(-14deg)', filter: 'brightness(2.6)', offset: 0.22 },
      { transform: 'scale(0.94) rotate(5deg)', filter: 'brightness(1.2)', offset: 0.55 },
      { transform: 'scale(1) rotate(0deg)', filter: 'brightness(1)' },
    ], { duration: 620, easing: OVERSHOOT });

    this.#enterA = oneShot(this.#root, [
      { opacity: 0, transform: 'translateX(4.5vmin) scale(0.55) rotate(6deg)' },
      { opacity: 1, transform: 'translateX(0) scale(1) rotate(0deg)' },
    ], { duration: 460, easing: OVERSHOOT });

    // Exit is a throw, not a fade: it accelerates away and smears.
    this.#exitA = oneShot(this.#root, [
      { opacity: 1, transform: 'translateX(0) scale(1) rotate(0deg)', filter: 'blur(0px)' },
      { opacity: 1, transform: 'translateX(-0.6vmin) scale(1.16) rotate(-2deg)', offset: 0.16 },
      { opacity: 0, transform: 'translateX(7vmin) scale(0.62) rotate(9deg)', filter: 'blur(9px)' },
    ], { duration: 520, easing: EASE_IN });
  }

  /** EV.COMBO — `step` is the landed-hit streak, 0 when it lapses. */
  onCombo(step, timer, timerMax) {
    const next = Math.max(0, step | 0);
    if (typeof timerMax === 'number' && timerMax > 0) this.#fallbackMax = timerMax;
    if (typeof timer === 'number') this.#fallbackT = timer;

    if (next > this.#count && next >= SHOW_AT) {
      if (!this.#visible) { this.#visible = true; fire(this.#enterA); }
      this.#flip = !this.#flip;
      fire(this.#flip ? this.#punchA : this.#punchB);
      this.#fallbackT = this.#fallbackMax;
    } else if (next < SHOW_AT && this.#visible) {
      this.#visible = false;
      fire(this.#exitA);
      setClass(this.#root, 'expiring', false);
    }
    this.#count = next;
    if (next >= SHOW_AT) this.#applyCount(next);
  }

  #applyCount(n) {
    if (n !== this.#shown) {
      this.#shown = n;
      setStroked(this.#num, String(n));
      // Rest size grows with the streak — capped so it never eats the screen.
      setVar(this.#numWrap, '--s', 1 + Math.min(0.36, (n - SHOW_AT) * 0.013), 0.01);
    }
    const r = rankFor(n);
    if (r !== this.#rank) {
      const promoted = this.#rank && RANKS.indexOf(r) > RANKS.indexOf(this.#rank);
      this.#rank = r;
      this.#root.style.setProperty('--rank-col', r.color);
      this.#root.style.setProperty('--rank-glow', r.glow);
      setStroked(this.#letter, r.letter);
      setText(this.#word, r.word);
      setClass(this.#root, 's-rank', r.letter === 'S');
      if (promoted) fire(this.#rankA);
    }
  }

  update(dt, combat) {
    // Prefer combat's own clock; fall back to a local countdown so the ring is
    // never frozen just because the combat system isn't up yet.
    if (combat && typeof combat.comboTimer01 === 'number') {
      this.#t01 = clamp01(combat.comboTimer01);
    } else {
      this.#fallbackT = Math.max(0, this.#fallbackT - dt);
      this.#t01 = clamp01(this.#fallbackT / this.#fallbackMax);
    }
    if (!this.#visible) return;

    setVar(this.#arc, 'stroke-dashoffset', CIRC * (1 - this.#t01), 0.5);
    setClass(this.#root, 'expiring', this.#t01 < 0.26);
  }

  /** Death or a hard reset kills the streak without the earned flourish. */
  clear(instant) {
    if (this.#visible) {
      this.#visible = false;
      // Cancelling drops the enter animation's held fill; an inline opacity
      // would lose to it, since script animations outrank inline styles.
      if (instant) { this.#enterA.cancel(); this.#exitA.cancel(); }
      else fire(this.#exitA);
    }
    this.#count = 0;
    this.#shown = -1;
    setClass(this.#root, 'expiring', false);
  }

  dispose() { this.#root.remove(); }
}
