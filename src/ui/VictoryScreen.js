import { h, setStroked, fmtTime } from './dom.js';

/**
 * The payoff.
 *
 * A run that can only end in death gives a player nothing to aim at, and
 * "survive longer than last time" is the weakest goal a game can offer. This
 * screen is the other ending — the one that makes the arc an arc.
 *
 * It has two jobs beyond congratulation:
 *  - report the run as a *record* (kills, best combo, time), so a second run
 *    has something to beat rather than just something to repeat;
 *  - offer ENDLESS, so finishing unlocks more game instead of ending it.
 */
export class VictoryScreen {
  #root; #btnAgain; #btnEndless; #stats;
  #onRestart; #onEndless;
  #visible = false;

  constructor(parent, { onRestart, onEndless }) {
    this.#onRestart = onRestart;
    this.#onEndless = onEndless;

    this.#root = h(`
      <div class="vic" aria-hidden="true">
        <div class="vic-scrim"></div>
        <div class="vic-panel">
          <div class="vic-kicker cap">the stick prevails</div>
          <div class="vic-t stk" data-text="VICTORY">VICTORY</div>
          <div class="vic-sub cap">sir clangworth the enormous has been persuaded</div>
          <div class="vic-stats"></div>
          <div class="vic-btns">
            <button class="btn" type="button" data-a="endless"><span>Keep going</span></button>
            <button class="btn ghost" type="button" data-a="again"><span>New run</span></button>
          </div>
          <div class="vic-foot cap">keep going carries your run into endless waves</div>
          <div class="credit vic-credit">
            <div class="credit-by cap">created by <b>Noureddine Haouari</b></div>
            <a class="credit-link cap" href="https://GPT4AR.com" target="_blank" rel="noopener noreferrer">
              learn more about AI through <b>GPT4AR.com</b>
            </a>
          </div>
        </div>
      </div>`);

    this.#stats = this.#root.querySelector('.vic-stats');
    this.#btnEndless = this.#root.querySelector('[data-a="endless"]');
    this.#btnAgain = this.#root.querySelector('[data-a="again"]');
    this.#btnEndless.addEventListener('click', () => this.#fire(this.#onEndless));
    this.#btnAgain.addEventListener('click', () => this.#fire(this.#onRestart));
    parent.appendChild(this.#root);
  }

  get visible() { return this.#visible; }

  #fire(fn) {
    if (!this.#visible) return;
    this.hide();
    fn?.();
  }

  show(stats = {}) {
    if (this.#visible) return;
    this.#visible = true;

    const rows = [
      ['MONSTERS PERSUADED', String(stats.kills ?? 0)],
      ['BEST COMBO', `${stats.best ?? 0}x`],
      ['TIME', fmtTime(stats.time ?? 0)],
    ];
    this.#stats.innerHTML = rows.map(([k, v], i) => `
      <div class="vic-row" style="--i:${i}">
        <span class="cap">${k}</span><span class="vic-v stk" data-text="${v}">${v}</span>
      </div>`).join('');
    for (const el of this.#stats.querySelectorAll('.vic-v')) setStroked(el, el.textContent);

    this.#root.classList.add('on');
    this.#root.setAttribute('aria-hidden', 'false');
    this.#root.style.pointerEvents = 'auto';
    this.#root.animate([{ opacity: 0 }, { opacity: 1 }],
      { duration: 420, easing: 'ease-out', fill: 'forwards' });
    // Focus the primary action so a keyboard-only player can act without a mouse.
    setTimeout(() => this.#btnEndless.focus({ preventScroll: true }), 480);
  }

  hide() {
    if (!this.#visible) return;
    this.#visible = false;
    this.#root.style.pointerEvents = 'none';
    this.#root.setAttribute('aria-hidden', 'true');
    this.#root.animate([{ opacity: 1 }, { opacity: 0 }],
      { duration: 260, easing: 'ease-in', fill: 'forwards' })
      .onfinish = () => this.#root.classList.remove('on');
  }

  dispose() { this.#root.remove(); }
}
