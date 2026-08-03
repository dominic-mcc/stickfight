import { h, clamp01, easeOutExpo, fmtTime, setStroked } from './dom.js';

const COUNT_TIME = 0.9;     // seconds each stat spends ticking up
const COUNT_DELAY = 0.75;   // matches the CSS entrance stagger

/**
 * Death screen.
 *
 * Stats tick up instead of appearing, because a number that counts is a number
 * you watch — it buys three seconds of "how did I do" before the player reaches
 * for restart, which is the only moment a run gets to be evaluated. The order
 * is deliberate: verdict, evidence, exit.
 *
 * Restart is fire-and-forget: the screen emits and never touches another
 * subsystem. If nothing in the build claims the event, `UISystem` falls back to
 * a reload so the control is never a dead button.
 */
export class GameOverScreen {
  #root; #btn;
  #cells = [];
  #t = -1;
  #stats = { kills: 0, best: 0, time: 0, wave: 0 };
  #onRestart;
  #onKey;
  #visible = false;

  constructor(parent, onRestart) {
    this.#onRestart = onRestart;
    this.#root = h(`
      <div class="ov l-over lay">
        <div class="ov-scrim"></div>
        <div class="panel">
          <div class="go-t stk" data-text="FLATTENED">FLATTENED</div>
          <div class="go-sub">the stick has been retired</div>
          <div class="stats">
            <div class="stat" style="--i:0"><div class="stat-v stk" data-text="0">0</div><div class="stat-k cap">monsters flattened</div></div>
            <div class="stat" style="--i:1"><div class="stat-v stk" data-text="0">0</div><div class="stat-k cap">best combo</div></div>
            <div class="stat" style="--i:2"><div class="stat-v stk" data-text="0:00">0:00</div><div class="stat-k cap">time survived</div></div>
            <div class="stat" style="--i:3"><div class="stat-v stk" data-text="0">0</div><div class="stat-k cap">wave reached</div></div>
          </div>
          <div class="go-act"><button class="btn" type="button"><span>Try again</span></button></div>
          <div class="go-hint cap">or press <b>R</b></div>
        </div>
      </div>`);
    parent.appendChild(this.#root);
    this.#cells = Array.from(this.#root.querySelectorAll('.stat-v'));
    this.#btn = this.#root.querySelector('.btn');
    this.#btn.addEventListener('click', () => this.#fire());

    this.#onKey = (e) => {
      if (!this.#visible) return;
      if (e.code === 'KeyR' || e.code === 'Enter' || e.code === 'NumpadEnter') {
        e.preventDefault();
        this.#fire();
      }
    };
    addEventListener('keydown', this.#onKey);
  }

  get visible() { return this.#visible; }

  #fire() {
    if (!this.#visible) return;
    this.hide();
    this.#onRestart?.();
  }

  show(stats) {
    this.#stats.kills = stats?.kills ?? 0;
    this.#stats.best = stats?.best ?? 0;
    this.#stats.time = stats?.time ?? 0;
    this.#stats.wave = stats?.wave ?? 0;
    this.#t = 0;
    this.#visible = true;
    this.#root.classList.add('on');
    // Pointer must be free to click the button; the canvas grabs it back on
    // the next click after restart.
    if (document.pointerLockElement) document.exitPointerLock?.();
  }

  hide() {
    if (!this.#visible) return;
    this.#visible = false;
    this.#t = -1;
    this.#root.classList.remove('on');
  }

  update(dt) {
    if (!this.#visible || this.#t < 0) return;
    this.#t += dt;
    const s = this.#stats;
    const u = (i) => easeOutExpo(clamp01((this.#t - COUNT_DELAY - i * 0.1) / COUNT_TIME));

    setStroked(this.#cells[0], String(Math.round(s.kills * u(0))));
    setStroked(this.#cells[1], String(Math.round(s.best * u(1))));
    setStroked(this.#cells[2], fmtTime(s.time * u(2)));
    setStroked(this.#cells[3], String(Math.round(s.wave * u(3))));

    if (this.#t > COUNT_DELAY + COUNT_TIME + 0.6) this.#t = -1;   // settled: stop writing
  }

  dispose() {
    removeEventListener('keydown', this.#onKey);
    this.#root.remove();
  }
}
