import { h } from './dom.js';

const STORE_KEY = 'stickfight.hints.v1';
const PAD_POLL = 0.2;       // seconds between gamepad activity checks
const PAD_DEAD = 0.35;      // stick travel that counts as "the player used a pad"

/**
 * Row definitions. `kbd` and `pad` are two spellings of the same action, and the
 * panel re-stamps its caps whenever the player changes hands mid-session.
 *
 * Pad face buttons carry their platform colour (`f`) — X blue, Y yellow, B red —
 * because that is the read a controller player actually uses; a row of six
 * identical grey pills is exactly the "default HTML" failure this HUD exists to
 * avoid. Bindings mirror `core/Input`'s `#pollGamepad` map, which is the only
 * place they are authoritative.
 */
const DEFS = [
  { id: 'move', label: 'move', hold: 0.55, kbd: ['W', 'A', 'S', 'D'], pad: [{ t: 'LS', s: 'stick' }] },
  // Mouse and keyboard alternatives are both shown: mouse attacks are gated
  // behind pointer lock, so a trackpad or no-mouse player needs to see a key.
  { id: 'look', label: 'look around', hold: 0.35, kbd: ['MOUSE', '/', '↑', '↓', '←', '→'], pad: [{ t: 'RS', s: 'stick' }] },
  { id: 'attack', label: 'swing', hold: 0, kbd: ['LMB', '/', 'J'], pad: [{ t: 'X', s: 'face', f: 'sky' }] },
  { id: 'heavy', label: 'heavy swing', hold: 0, kbd: ['RMB', '/', 'K'], pad: [{ t: 'Y', s: 'face', f: 'gold' }, { t: 'RT' }] },
  { id: 'dodge', label: 'dodge', hold: 0, kbd: ['SPACE'], pad: [{ t: 'B', s: 'face', f: 'crimson' }] },
  { id: 'sprint', label: 'sprint', hold: 0.4, kbd: ['SHIFT'], pad: [{ t: 'L3', s: 'stick' }] },
];

const capHtml = (k) => {
  // '/' separates alternative bindings ("LMB / J"); it is punctuation between
  // caps, not a key you can press, so it must not be drawn as one.
  if (k === '/') return '<span class="key-or">/</span>';
  if (typeof k === 'string') return `<kbd class="key">${k}</kbd>`;
  const cls = `key pad${k.s ? ` ${k.s}` : ''}`;
  const face = k.f ? ` style="--face:var(--${k.f})"` : '';
  return `<kbd class="${cls}"${face}>${k.t}</kbd>`;
};

/**
 * First-play control prompts that teach by disappearing.
 *
 * Each row watches for its own action and dismisses itself the moment the
 * player performs it, so the panel shrinks as competence grows and is gone
 * within the first fight — no modal tutorial, no "press any key to continue",
 * nothing to read twice. Once every row has been cleared the fact is stored, so
 * a returning player never sees them again.
 *
 * Continuous actions (move, look, sprint) need a short sustained window before
 * they count; otherwise a single stray mouse jitter would clear "LOOK" before
 * the player noticed it was there.
 *
 * **Input scheme is detected, not assumed.** `core/Input` has had full gamepad
 * support the whole time, and a panel that says LMB to someone holding a pad is
 * worse than no panel — it teaches the wrong thing. Last input wins: any key or
 * click flips back to keyboard, any button or stick past the deadzone flips to
 * pad, and the caps are re-stamped in place. The poll only runs while a pad is
 * actually connected, and only five times a second, so keyboard players never
 * pay for it.
 *
 * **Layout is transform-only.** Rows are absolutely positioned in fixed-pitch
 * slots measured up from the block's bottom edge and moved by `--slot`; when a
 * row clears, the survivors are re-slotted and *slide* down on a spring. The
 * obvious implementation — take the row out of flow and let the column reflow —
 * teleports every remaining row by one row height on the frame the tutorial
 * succeeds, which is exactly the moment the player is looking at it.
 */
export class ControlHints {
  #root;
  #head;
  #rows = [];
  #left = 0;
  #done = false;
  #scheme = 'kbd';
  #pads = 0;
  #pollT = 0;
  #swapT = 0;
  #onPadConnect = null; #onPadDisconnect = null; #onKbd = null;

  static seen() {
    try { return localStorage.getItem(STORE_KEY) === '1'; } catch { return false; }
  }

  constructor(parent) {
    this.#root = h(`
      <div class="hints">
        <div class="hints-hd"><span class="cap">controls</span></div>
      </div>`);
    parent.appendChild(this.#root);
    this.#head = this.#root.querySelector('.hints-hd');
    // The block's height is derived from the row count, not restated as a
    // literal: one number, one place, no way for them to disagree.
    this.#root.style.setProperty('--rows', String(DEFS.length));

    DEFS.forEach((d, i) => {
      const el = h(`
        <div class="hint" style="--i:${i}">
          <div class="hint-slab">
            <span class="keys">${d.kbd.map(capHtml).join('')}</span>
            <span class="hint-l">${d.label}</span>
          </div>
        </div>`);
      this.#root.appendChild(el);
      this.#rows.push({ ...d, el, keys: el.querySelector('.keys'), t: 0, cleared: false, gone: false });
    });
    this.#left = this.#rows.length;
    this.#reslot();

    // A pad already plugged in at boot is a strong hint on its own, but not
    // proof the player is using it — wait for real input before switching.
    this.#pads = (navigator.getGamepads?.() ?? []).filter(Boolean).length;
    this.#onPadConnect = () => { this.#pads++; };
    this.#onPadDisconnect = () => { this.#pads = Math.max(0, this.#pads - 1); this.#setScheme('kbd'); };
    this.#onKbd = () => this.#setScheme('kbd');
    addEventListener('gamepadconnected', this.#onPadConnect);
    addEventListener('gamepaddisconnected', this.#onPadDisconnect);
    addEventListener('keydown', this.#onKbd, { passive: true });
    addEventListener('mousedown', this.#onKbd, { passive: true });
  }

  /** Fired from events (attack / dodge). Plain loop, no closure per swing. */
  mark(id) {
    for (let i = 0; i < this.#rows.length; i++) {
      if (this.#rows[i].id === id) { this.#clear(this.#rows[i]); return; }
    }
  }

  #setScheme(next) {
    if (next === this.#scheme || this.#done) return;
    this.#scheme = next;
    for (let i = 0; i < this.#rows.length; i++) {
      const r = this.#rows[i];
      if (r.gone) continue;
      r.keys.innerHTML = (next === 'pad' ? r.pad : r.kbd).map(capHtml).join('');
    }
    // One shared flip so the swap reads as the panel changing its mind, rather
    // than six rows independently glitching. The class is dropped again as soon
    // as it has played: left on, its `animation` shorthand would outrank the
    // row-exit keyframes and the next cleared row would vanish instead of
    // throwing itself off screen. One forced reflow per hand-change is fine.
    clearTimeout(this.#swapT);
    this.#root.classList.remove('swap');
    void this.#root.offsetWidth;
    this.#root.classList.add('swap');
    this.#swapT = setTimeout(() => this.#root.classList.remove('swap'), 430);
  }

  /** Cheap "is a pad being used" test. Only called while one is connected. */
  #pollPad() {
    const pads = navigator.getGamepads?.();
    if (!pads) return;
    for (let i = 0; i < pads.length; i++) {
      const gp = pads[i];
      if (!gp) continue;
      const b = gp.buttons;
      for (let j = 0; j < b.length; j++) if (b[j]?.pressed) { this.#setScheme('pad'); return; }
      const a = gp.axes;
      for (let j = 0; j < a.length; j++) if (Math.abs(a[j]) > PAD_DEAD) { this.#setScheme('pad'); return; }
    }
  }

  /**
   * Slot 0 is the bottom row, so the stack stays anchored above the vitals bar
   * and collapses *toward* it. `--n` rides the header on top of the pile.
   *
   * Only rows still on screen get a slot, and `--n` counts exactly those — the
   * header's position and the stack height are derived from one number, so they
   * can never disagree and drop the header on top of a row.
   */
  #reslot() {
    let n = 0;
    for (let i = this.#rows.length - 1; i >= 0; i--) {
      const r = this.#rows[i];
      if (r.gone) continue;
      r.el.style.setProperty('--slot', String(n++));
    }
    this.#root.style.setProperty('--n', String(n));
  }

  #clear(r) {
    if (r.cleared) return;
    r.cleared = true;
    r.el.classList.add('done');
    // Re-slot only once the exit has played out. Collapsing the stack *while*
    // the cleared row is still flying gives a frame where two rows share a slot;
    // waiting means the row flashes, kicks and leaves, and only then does the
    // rest of the pile settle down after it.
    setTimeout(() => {
      r.gone = true;
      r.el.style.display = 'none';
      this.#reslot();
    }, 560);
    if (--this.#left <= 0) {
      this.#done = true;
      try { localStorage.setItem(STORE_KEY, '1'); } catch { /* private mode: just re-teach */ }
      setTimeout(() => this.#head.classList.add('done'), 600);
      setTimeout(() => this.dispose(), 1150);
    }
  }

  update(dt, input) {
    if (this.#done || !input) return;

    if (this.#pads > 0) {
      this.#pollT -= dt;
      if (this.#pollT <= 0) { this.#pollT = PAD_POLL; this.#pollPad(); }
    }

    for (let i = 0; i < this.#rows.length; i++) {
      const r = this.#rows[i];
      if (r.cleared) continue;
      let active = false;
      switch (r.id) {
        case 'move': active = input.move.lengthSq() > 0.12; break;
        case 'look': active = Math.abs(input.look.x) + Math.abs(input.look.y) > 0.004; break;
        case 'sprint': active = input.held('sprint') && input.move.lengthSq() > 0.12; break;
        default: continue;   // event-driven rows
      }
      if (active) {
        r.t += dt;
        if (r.t >= r.hold) this.#clear(r);
      } else {
        r.t = Math.max(0, r.t - dt * 0.6);
      }
    }
  }

  dispose() {
    this.#done = true;
    clearTimeout(this.#swapT);
    removeEventListener('gamepadconnected', this.#onPadConnect);
    removeEventListener('gamepaddisconnected', this.#onPadDisconnect);
    removeEventListener('keydown', this.#onKbd);
    removeEventListener('mousedown', this.#onKbd);
    this.#root.remove();
    this.#rows.length = 0;
  }
}
