import { h, clamp01, damp } from './dom.js';

/**
 * The finale's health readout.
 *
 * A boss with nine ordinary health bars and no gauge is indistinguishable from
 * a bug — the player hits it repeatedly, sees no change, and concludes it is
 * invulnerable. This bar is the entire reason the fight reads as winnable.
 *
 * Two fills, as on the player bar: the front one tracks damage immediately so a
 * hit is acknowledged on the frame it lands, and a slower "chip" ghost drains
 * behind it, which is what makes a big hit feel big.
 */
export class BossBar {
  #root; #fill; #chip; #name; #pct;
  #v = 1; #chipV = 1; #visible = false; #flash = 0;

  constructor(parent) {
    this.#root = h(`
      <div class="boss" aria-hidden="true">
        <div class="boss-name stk" data-text="">&nbsp;</div>
        <div class="boss-track">
          <div class="boss-chip"></div>
          <div class="boss-fill"></div>
          <div class="boss-gloss"></div>
        </div>
      </div>`);
    this.#fill = this.#root.querySelector('.boss-fill');
    this.#chip = this.#root.querySelector('.boss-chip');
    this.#name = this.#root.querySelector('.boss-name');
    parent.appendChild(this.#root);
  }

  show(name) {
    this.#visible = true;
    this.#v = this.#chipV = 1;
    this.#pct = 1;
    this.#name.textContent = name ?? 'BOSS';
    this.#name.setAttribute('data-text', name ?? 'BOSS');
    this.#root.classList.add('on');
    this.#root.animate(
      [{ opacity: 0, transform: 'translate(-50%, -1.6vmin) scaleX(0.86)' },
       { opacity: 1, transform: 'translate(-50%, 0) scaleX(1)' }],
      { duration: 620, easing: 'cubic-bezier(0.18,1.3,0.32,1)', fill: 'forwards' }
    );
  }

  hide() {
    if (!this.#visible) return;
    this.#visible = false;
    this.#root.animate(
      [{ opacity: 1 }, { opacity: 0, transform: 'translate(-50%, -1.2vmin)' }],
      { duration: 420, easing: 'ease-out', fill: 'forwards' }
    ).onfinish = () => this.#root.classList.remove('on');
  }

  /** 0..1 */
  set(health01) {
    const next = clamp01(health01);
    if (next < this.#pct - 0.001) this.#flash = 1;
    this.#pct = next;
  }

  update(dt) {
    if (!this.#visible) return;
    // Front fill is fast, chip is slow: the gap between them IS the feedback.
    this.#v = damp(this.#v, this.#pct, 26, dt);
    this.#chipV = damp(this.#chipV, this.#pct, 4.5, dt);
    this.#flash = Math.max(0, this.#flash - dt * 4.5);

    this.#fill.style.transform = `scaleX(${this.#v.toFixed(4)})`;
    this.#chip.style.transform = `scaleX(${Math.max(this.#chipV, this.#v).toFixed(4)})`;
    this.#fill.style.filter = this.#flash > 0.01
      ? `brightness(${(1 + this.#flash * 1.5).toFixed(2)})`
      : '';
    // Below a fifth the bar starts breathing — the fight has a last act.
    this.#root.classList.toggle('low', this.#pct < 0.2);
  }

  dispose() { this.#root.remove(); }
}
